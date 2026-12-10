import { randomUUID } from "node:crypto";
import { repositoryKey, resolveConfig, type ResolvedBinding, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import type { ActiveRevisionChange, RuntimeTransaction } from "../db/store.js";
import type { NormalizedEvent, WorkItem, WorkItemRef } from "../providers/contracts.js";
import { compatibleBinding } from "./route.js";

export interface ApprovalScope {
  bindingId: string;
  workItemSourceId: string;
  workItemProjectKey: string;
  workItemIid: number;
  repositoryKey: string;
}

export function approvalScope(binding: ResolvedBinding, iid: number): ApprovalScope {
  return {
    bindingId: binding.binding.id,
    workItemSourceId: binding.workItems.id,
    workItemProjectKey: repositoryKey(binding.workItems),
    workItemIid: iid,
    repositoryKey: binding.repositoryKey,
  };
}

export function liveApproval(item: WorkItem, expected: WorkItemRef, label: string): boolean {
  if (item.ref.sourceId !== expected.sourceId || item.ref.projectId !== expected.projectId || item.ref.iid !== expected.iid) {
    throw new Error("The provider returned an unexpected work item.");
  }
  return item.state === "open" && item.labels.includes(label);
}

export async function lockApprovalItem(tx: RuntimeTransaction, scope: ApprovalScope): Promise<void> {
  // Serialize all bindings and source aliases for a physical work item.
  await tx.executeSql("SELECT pg_advisory_xact_lock(hashtextextended($1, 52499715))", [
    JSON.stringify([scope.workItemProjectKey, scope.workItemIid]),
  ]);
}

interface RevocationObservation {
  scope: ApprovalScope;
  reason: "WORK_ITEM_CLOSED" | "APPROVAL_LABEL_REMOVED" | "APPROVAL_NOT_LIVE";
  occurredAt?: string;
  /** DB time captured before starting a live read, never the later persistence time. */
  observedAt?: string;
  approvalId?: string;
}

export async function beginApprovalObservation(tx: RuntimeTransaction): Promise<string> {
  const { rows: [row] } = await tx.executeSql<{ observedAt: string }>(
    'SELECT clock_timestamp()::text AS "observedAt"',
  );
  return row.observedAt;
}

export async function applyRevocation(tx: RuntimeTransaction, observation: RevocationObservation): Promise<void> {
  const { scope, reason, occurredAt, observedAt, approvalId } = observation;
  await lockApprovalItem(tx, scope);
  const time = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? new Date(occurredAt) : null;
  await tx.executeSql(`
    INSERT INTO autoworker.approval_withdrawals
      (binding_id, work_item_project_key, work_item_iid, observed_at, occurred_at, untimed_at)
    VALUES ($1, $2, $3, COALESCE($5::timestamptz, clock_timestamp()), $4,
      CASE WHEN $4::timestamptz IS NULL THEN COALESCE($5::timestamptz, clock_timestamp()) END)
    ON CONFLICT (binding_id, work_item_project_key, work_item_iid) DO UPDATE
      SET observed_at = GREATEST(approval_withdrawals.observed_at, EXCLUDED.observed_at),
          occurred_at = GREATEST(approval_withdrawals.occurred_at, EXCLUDED.occurred_at),
          untimed_at = GREATEST(approval_withdrawals.untimed_at, EXCLUDED.untimed_at)
  `, [scope.bindingId, scope.workItemProjectKey, scope.workItemIid, time, observedAt ?? null]);
  await revokeGenerations(tx, scope.bindingId, reason, scope, approvalId ? null : time, observedAt, approvalId);
}

async function revokeGenerations(
  tx: RuntimeTransaction,
  bindingId: string,
  reason: string,
  scope?: ApprovalScope,
  through?: Date | null,
  observedAt?: string,
  approvalId?: string,
): Promise<void> {
  await tx.executeSql(`
    WITH revoked AS (
      UPDATE autoworker.approval_generations
      SET revoked_at = clock_timestamp(), revocation_reason = $2
      WHERE binding_id = $1 AND revoked_at IS NULL
        AND ($3::text IS NULL OR (work_item_project_key = $3 AND work_item_iid = $4))
        AND ($5::timestamptz IS NULL OR grant_occurred_at IS NULL OR grant_occurred_at <= $5)
        AND ($6::timestamptz IS NULL OR granted_at <= $6)
        AND ($7::uuid IS NULL OR id = $7)
      RETURNING id
    )
    UPDATE autoworker.jobs
    SET state = CASE WHEN state = 'waiting' AND attempt_id IS NULL THEN 'cancelled' ELSE 'cancel_requested' END,
        terminal_at = CASE WHEN state = 'waiting' AND attempt_id IS NULL THEN clock_timestamp() ELSE NULL END,
        cancel_requested_at = COALESCE(cancel_requested_at, clock_timestamp()),
        reason_code = COALESCE(CASE WHEN state = 'cancel_requested' THEN reason_code END, $2)
    WHERE approval_id IN (SELECT id FROM revoked) AND terminal_at IS NULL
  `, [bindingId, reason, scope?.workItemProjectKey ?? null, scope?.workItemIid ?? null,
    through ?? null, observedAt ?? null, approvalId ?? null]);
}

export async function revokeFromAuthenticatedEvent(
  tx: RuntimeTransaction, event: NormalizedEvent, config: ResolvedConfig,
): Promise<void> {
  if (!("changes" in event)) return;
  const source = config.sources.get(event.sourceId);
  if (!source || source.projectId !== event.projectId || event.workItem.ref.sourceId !== source.id ||
      event.workItem.ref.projectId !== source.projectId) return;
  const projectKey = repositoryKey(source);
  for (const binding of config.bindings.values()) {
    if (!binding.enabled || repositoryKey(binding.workItems) !== projectKey) continue;
    const closed = event.workItem.state === "closed";
    if (closed || event.labelsRemoved.includes(binding.workflow.approval.label)) {
      await applyRevocation(tx, {
        scope: approvalScope(binding, event.workItem.ref.iid),
        reason: closed ? "WORK_ITEM_CLOSED" : "APPROVAL_LABEL_REMOVED",
        occurredAt: event.occurredAt,
      });
    }
  }
}

export function revokeOnRevisionChange(config: ConfigRepository): ActiveRevisionChange {
  return async (tx, previous, next) => {
    if (!previous) return;
    const original = resolveConfig(await config.loadConfig(previous));
    const active = resolveConfig(await config.loadConfig(next));
    for (const [id, binding] of active.bindings) {
      if (!binding.enabled || original.bindings.get(id)?.enabled) continue;
      // Extend an existing fence through the disabled/deleted interval.
      await tx.executeSql(`
        UPDATE autoworker.binding_invalidations SET invalidated_at = clock_timestamp() WHERE binding_id = $1
      `, [id]);
    }
    for (const binding of original.bindings.values()) {
      const id = binding.binding.id;
      if (!binding.enabled || compatibleBinding(binding, active.bindings.get(id))) continue;
      await tx.executeSql(`
        INSERT INTO autoworker.binding_invalidations (binding_id, invalidated_at) VALUES ($1, clock_timestamp())
        ON CONFLICT (binding_id) DO UPDATE SET invalidated_at = EXCLUDED.invalidated_at
      `, [id]);
      await revokeGenerations(tx, id, "BINDING_CHANGED");
      await tx.executeSql(`
        UPDATE autoworker.jobs
        SET state = CASE WHEN state = 'waiting' AND attempt_id IS NULL THEN 'cancelled' ELSE 'cancel_requested' END,
            terminal_at = CASE WHEN state = 'waiting' AND attempt_id IS NULL THEN clock_timestamp() END,
            cancel_requested_at = clock_timestamp(), reason_code = 'BINDING_CHANGED'
        WHERE binding_id = $1 AND terminal_at IS NULL AND state <> 'cancel_requested'
      `, [id]);
    }
  };
}

export async function bindingDeliveryIsCurrent(
  tx: RuntimeTransaction, deliveryId: string, bindingId: string, occurredAt?: string,
): Promise<boolean> {
  const time = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? new Date(occurredAt) : null;
  const { rows } = await tx.executeSql(`
    SELECT 1 FROM autoworker.deliveries d WHERE d.id = $1
      AND NOT EXISTS (
        SELECT 1 FROM autoworker.binding_invalidations b
        WHERE b.binding_id = $2 AND ($3::timestamptz IS NULL
          OR b.invalidated_at >= $3 OR b.invalidated_at >= d.received_at)
      )
  `, [deliveryId, bindingId, time]);
  return rows.length === 1;
}

export async function deliveryIsCurrent(
  tx: RuntimeTransaction, deliveryId: string, scope: ApprovalScope, occurredAt?: string,
): Promise<boolean> {
  const time = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? new Date(occurredAt) : null;
  const { rows } = await tx.executeSql(`
    SELECT 1 FROM autoworker.deliveries d WHERE d.id = $1 AND NOT EXISTS (
        SELECT 1 FROM autoworker.approval_withdrawals a
        WHERE a.binding_id = $2 AND a.work_item_project_key = $3 AND a.work_item_iid = $4
          AND (a.untimed_at >= d.received_at
            OR COALESCE(a.occurred_at >= $5::timestamptz, a.observed_at >= d.received_at))
    )
  `, [deliveryId, scope.bindingId, scope.workItemProjectKey, scope.workItemIid, time]);
  return rows.length === 1;
}

export async function findApproval(
  tx: RuntimeTransaction, scope: ApprovalScope, id?: string, eventTime?: string,
): Promise<string | undefined> {
  const time = eventTime && Number.isFinite(Date.parse(eventTime)) ? new Date(eventTime) : null;
  const { rows } = await tx.executeSql<{ id: string }>(`
    SELECT id FROM autoworker.approval_generations
    WHERE binding_id = $1 AND work_item_source_id = $2 AND work_item_project_key = $3
      AND work_item_iid = $4 AND repository_key = $5 AND revoked_at IS NULL
      AND ($6::uuid IS NULL OR id = $6)
      AND ($7::timestamptz IS NULL OR grant_occurred_at IS NULL OR grant_occurred_at <= $7)
  `, [scope.bindingId, scope.workItemSourceId, scope.workItemProjectKey, scope.workItemIid,
    scope.repositoryKey, id ?? null, time]);
  return rows[0]?.id;
}

/** Call under the item lock, after checking the withdrawal fence and live provider state. */
export async function grantApproval(
  tx: RuntimeTransaction, scope: ApprovalScope, revision: string, occurredAt?: string,
): Promise<string | undefined> {
  const providerTime = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? new Date(occurredAt) : null;
  const { rows } = await tx.executeSql<{ newer: boolean | null }>(`
    SELECT $5::timestamptz > grant_occurred_at AS newer FROM autoworker.approval_generations
    WHERE binding_id = $1 AND work_item_source_id = $2 AND work_item_project_key = $3
      AND work_item_iid = $4 AND revoked_at IS NULL
  `, [scope.bindingId, scope.workItemSourceId, scope.workItemProjectKey, scope.workItemIid, providerTime]);
  if (rows[0]) {
    if (!rows[0].newer) return;
    await revokeGenerations(tx, scope.bindingId, "APPROVAL_SUPERSEDED", scope);
  }
  const id = randomUUID();
  await tx.executeSql(`
    INSERT INTO autoworker.approval_generations
      (id, binding_id, work_item_source_id, work_item_project_key, work_item_iid, repository_key,
       config_revision, granted_at, grant_occurred_at, generation)
    SELECT $1, $2, $3, $4, $5, $6, $7, clock_timestamp(), $8, COALESCE(MAX(generation), 0) + 1
      FROM autoworker.approval_generations
      WHERE binding_id = $2 AND work_item_source_id = $3 AND work_item_project_key = $4 AND work_item_iid = $5
  `, [id, scope.bindingId, scope.workItemSourceId, scope.workItemProjectKey, scope.workItemIid,
    scope.repositoryKey, revision, providerTime]);
  return id;
}
