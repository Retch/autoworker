import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { EventType, SourceConfig } from "../../config/schema.js";
import {
  DeliveryError,
  type DeliveryHeaders,
  type Normalization,
  type Payload,
  type RawDelivery,
  type VerifiedDelivery,
} from "../contracts.js";
import { isInternalNote } from "./note-visibility.js";

export function record(value: unknown): Payload | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Payload : undefined;
}

export function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function header(headers: DeliveryHeaders, name: string): string | undefined {
  const entries = Object.entries(headers).filter(([key]) => key.toLowerCase() === name);
  if (entries.length !== 1) return;
  const value = entries[0][1];
  return typeof value === "string" ? value : undefined;
}

const deliveryId = /^[a-zA-Z0-9_-]{1,128}$/u;
const signature = /^[A-Za-z0-9+/]{43}=$/u;
const toleranceSeconds = 300;

function equal(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function verifySignature(input: RawDelivery, secret: string, now: Date): string {
  const id = header(input.headers, "webhook-id");
  const timestamp = header(input.headers, "webhook-timestamp");
  const signatures = header(input.headers, "webhook-signature");
  const encoded = secret.slice("whsec_".length);
  if (!secret.startsWith("whsec_") || !signature.test(encoded)) {
    throw new DeliveryError("SECRET_UNAVAILABLE");
  }
  if (
    !id || !deliveryId.test(id) || !timestamp || !/^[0-9]{1,12}$/u.test(timestamp) ||
    Math.abs(now.getTime() / 1000 - Number(timestamp)) > toleranceSeconds || !signatures
  ) {
    throw new DeliveryError("INVALID_AUTH");
  }
  const mac = createHmac("sha256", Buffer.from(encoded, "base64"))
    .update(`${id}.${timestamp}.`).update(input.body).digest();
  if (!signatures.split(" ").some(value =>
    value.startsWith("v1,") && signature.test(value.slice(3)) && equal(mac, Buffer.from(value.slice(3), "base64"))
  )) throw new DeliveryError("INVALID_AUTH");
  return id;
}

function verifyLegacy(input: RawDelivery, secret: string): string {
  const token = header(input.headers, "x-gitlab-token");
  if (!token || !equal(Buffer.from(token), Buffer.from(secret))) throw new DeliveryError("INVALID_AUTH");
  const id = header(input.headers, "webhook-id") ?? header(input.headers, "idempotency-key");
  if (id && deliveryId.test(id)) return id;
  // Older instances predate Idempotency-Key. Recursive events can share an
  // event UUID, so pair the UUID with the body digest.
  const eventUuid = header(input.headers, "x-gitlab-event-uuid");
  if (!id && eventUuid && deliveryId.test(eventUuid)) {
    return `legacy:${eventUuid}:${createHash("sha256").update(input.body).digest("hex")}`;
  }
  throw new DeliveryError("INVALID_DELIVERY");
}

export function verifyDelivery(source: SourceConfig, input: RawDelivery, secret: string, now = new Date()): VerifiedDelivery {
  if (!secret) throw new DeliveryError("SECRET_UNAVAILABLE");
  const deliveryKey = source.webhookVerification === "signing-token"
    ? verifySignature(input, secret, now)
    : verifyLegacy(input, secret);
  let payload: Payload | undefined;
  try {
    payload = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.body)));
  } catch {
    throw new DeliveryError("INVALID_DELIVERY");
  }
  if (!payload) throw new DeliveryError("INVALID_DELIVERY");
  assertProject(source, payload);
  return { deliveryKey, payload };
}

function assertProject(source: SourceConfig, payload: Payload): void {
  const projectIds = [record(payload.project)?.id, payload.project_id, record(payload.object_attributes)?.project_id]
    .filter(id => id !== undefined);
  if (payload.object_kind === "note") {
    projectIds.push(
      ...[record(payload.issue)?.project_id, record(payload.merge_request)?.target_project_id].filter(id => id !== undefined),
    );
  }
  if (projectIds.length === 0 || projectIds.some(id => id !== source.projectId)) {
    throw new DeliveryError("WRONG_PROJECT");
  }
}

function labels(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return;
  const names: string[] = [];
  for (const label of value) {
    const name = typeof label === "string" ? label : record(label)?.title;
    if (typeof name !== "string") throw new DeliveryError("INVALID_DELIVERY");
    names.push(name);
  }
  return [...new Set(names)];
}

type IssueEvent = Extract<EventType, "work_item.created" | "work_item.updated" | "work_item.closed">;

function issueEventType(action: unknown): IssueEvent | undefined {
  switch (action) {
    case "open": return "work_item.created";
    case "close": return "work_item.closed";
    case "reopen":
    case "update": return "work_item.updated";
  }
}

export function normalizeEvent(source: SourceConfig, payload: Payload): Normalization {
  assertProject(source, payload);
  const attributes = record(payload.object_attributes);
  if (payload.object_kind !== "issue" && payload.object_kind !== "note") {
    return { kind: "ignored", reason: "UNSUPPORTED_EVENT" };
  }
  if (!attributes) throw new DeliveryError("INVALID_DELIVERY");

  const user = record(payload.user);
  const userId = user?.id;
  const type = payload.object_kind === "issue" ? issueEventType(attributes.action) : undefined;
  if (payload.object_kind === "issue") {
    if (!type || (attributes.type !== undefined && attributes.type !== "Issue")) {
      return { kind: "ignored", reason: "UNSUPPORTED_ACTION" };
    }
  } else {
    if (attributes.action !== "create") return { kind: "ignored", reason: "UNSUPPORTED_ACTION" };
    if (attributes.system === true) return { kind: "ignored", reason: "SYSTEM_NOTE" };
    if (userId === source.policy.botUserId) return { kind: "ignored", reason: "BOT_COMMENT" };
    if (attributes.noteable_type !== "Issue" && attributes.noteable_type !== "MergeRequest") {
      return { kind: "ignored", reason: "UNSUPPORTED_EVENT" };
    }
    if (attributes.author_id !== userId) throw new DeliveryError("INVALID_DELIVERY");
  }
  if (!positiveId(userId)) throw new DeliveryError("INVALID_DELIVERY");
  if (payload.object_kind === "note") {
    try {
      if (isInternalNote(attributes)) return { kind: "ignored", reason: "INTERNAL_NOTE" };
    } catch {
      throw new DeliveryError("INVALID_DELIVERY");
    }
  }
  const project = { sourceId: source.id, projectId: source.projectId };
  const occurredAt = type
    ? attributes.actioned_at ?? attributes.updated_at ?? attributes.created_at
    : attributes.created_at;
  const base = {
    ...project,
    actor: { sourceId: source.id, userId, username: typeof user?.username === "string" ? user.username : undefined },
    raw: payload,
    occurredAt: typeof occurredAt === "string" ? occurredAt : undefined,
    system: attributes.system === true,
  };
  if (type) {
    const iid = attributes.iid;
    const state = attributes.state;
    if (!positiveId(iid) || (state !== "opened" && state !== "closed") || typeof attributes.title !== "string") {
      throw new DeliveryError("INVALID_DELIVERY");
    }
    const changes = record(payload.changes) ?? {};
    const labelChange = record(changes.labels);
    const previous = labels(labelChange?.previous);
    const current = labels(labelChange?.current);
    const currentLabels = current ?? labels(payload.labels) ?? labels(attributes.labels) ?? [];
    return {
      kind: "event",
      event: {
        ...base,
        type,
        workItem: {
          ref: { ...project, kind: "work_item", iid },
          state: state === "opened" ? "open" : "closed",
          labels: currentLabels,
          title: attributes.title,
          description: typeof attributes.description === "string" ? attributes.description : "",
          url: typeof attributes.url === "string" ? attributes.url : undefined,
        },
        changes,
        labelsAdded: type === "work_item.created" ? currentLabels : previous && current
          ? current.filter(label => !previous.includes(label)) : [],
        labelsRemoved: previous && current ? previous.filter(label => !current.includes(label)) : [],
      },
    };
  }

  const isIssue = attributes.noteable_type === "Issue";
  const subject = record(isIssue ? payload.issue : payload.merge_request);
  const iid = subject?.iid;
  const noteId = attributes.id;
  if (
    !positiveId(iid) || !positiveId(noteId) || typeof attributes.note !== "string" ||
    (subject?.id !== undefined && attributes.noteable_id !== undefined && subject.id !== attributes.noteable_id)
  ) {
    throw new DeliveryError("INVALID_DELIVERY");
  }
  const comment = { id: noteId, body: attributes.note };
  if (isIssue) return {
    kind: "event",
    event: { ...base, type: "work_item.comment.created", workItem: { ...project, kind: "work_item", iid }, comment },
  };
  return {
    kind: "event",
    event: {
      ...base,
      type: "review.comment.created",
      review: { ...project, kind: "review", iid },
      comment: { ...comment, position: record(attributes.position) },
    },
  };
}
