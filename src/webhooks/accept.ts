import { resolveConfig, type ResolvedConfig } from "../config/resolve.js";
import type { ConfigRepository } from "../config/revisions.js";
import type { InboxDelivery, RuntimeStore, RuntimeTransaction } from "../db/store.js";
import {
  DeliveryError,
  type Normalization,
  type NormalizedEvent,
  type Payload,
  type RawDelivery,
  type ReadSecret,
} from "../providers/contracts.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { RuntimeQueue } from "../queue/pg-boss.js";
import { revokeFromAuthenticatedEvent } from "../workflows/approval.js";

export type { RawDelivery } from "../providers/contracts.js";

export type Acceptance =
  | { kind: "accepted" | "ignored"; deliveryId: string }
  | { kind: "duplicate" }
  | {
      kind: "rejected";
      code: DeliveryError["code"] | "NO_ACTIVE_REVISION" | "UNKNOWN_SOURCE";
      status: 400 | 401 | 403 | 404 | 503;
    };

const rejectionStatus = {
  INVALID_AUTH: 401,
  INVALID_DELIVERY: 400,
  WRONG_PROJECT: 403,
  SECRET_UNAVAILABLE: 503,
} as const;

interface DeliveryDependencies {
  config: ConfigRepository;
  store: RuntimeStore;
  queue: RuntimeQueue;
  providers: ProviderRegistry;
  readWebhookSecret: ReadSecret;
  /**
   * Optional additional hook, inside the inbox transaction and before acknowledgement.
   */
  onAuthenticatedEvent?: (tx: RuntimeTransaction, event: NormalizedEvent, config: ResolvedConfig) => Promise<void>;
}

export class DeliveryAcceptor {
  constructor(private readonly dependencies: DeliveryDependencies) {}

  acceptDelivery(input: RawDelivery): Promise<Acceptance> {
    const {
      config, store, queue, providers, readWebhookSecret,
      onAuthenticatedEvent,
    } = this.dependencies;
    return store.transaction(async tx => {
      // Take a shared lock on the active pointer so apply cannot interleave with
      // an inbox insert or the synchronous revocation hook.
      const revision = await store.getActiveRevision(tx);
      if (!revision) return { kind: "rejected", code: "NO_ACTIVE_REVISION", status: 503 };
      const resolved = resolveConfig(await config.loadConfig(revision));
      const source = resolved.sources.get(input.sourceId);
      if (!source) return { kind: "rejected", code: "UNKNOWN_SOURCE", status: 404 };
      const secret = await readWebhookSecret(source.webhookSecretRef);
      if (!secret) return { kind: "rejected", code: "SECRET_UNAVAILABLE", status: 503 };

      const provider = providers.get(source.provider);
      let verified;
      let normalized;
      try {
        verified = provider.verifyDelivery(source, input, secret);
        normalized = provider.normalizeEvent(source, verified.payload);
      } catch (error) {
        if (!(error instanceof DeliveryError)) throw error;
        return { kind: "rejected", code: error.code, status: rejectionStatus[error.code] };
      }

      const metadata = { sourceId: source.id, providerDeliveryId: verified.deliveryKey, configRevision: revision };
      if (normalized.kind === "ignored") {
        const deliveryId = await store.insertDelivery(tx, { ...metadata, ignoredReason: normalized.reason });
        return deliveryId ? { kind: "ignored", deliveryId } : { kind: "duplicate" };
      }
      const deliveryId = await store.insertDelivery(tx, { ...metadata, eventType: normalized.event.type, body: input.body });
      if (!deliveryId) return { kind: "duplicate" };
      await revokeFromAuthenticatedEvent(tx, normalized.event, resolved);
      await onAuthenticatedEvent?.(tx, normalized.event, resolved);
      await queue.enqueueEvent(tx, deliveryId);
      return { kind: "accepted", deliveryId };
    });
  }
}

/** Rehydrate an inbox delivery for routing. Authentication already happened at ingress. */
export async function loadAcceptedEvent(
  config: ConfigRepository,
  providers: ProviderRegistry,
  delivery: InboxDelivery & { rawPayload: Buffer },
): Promise<{ config: ResolvedConfig; normalization: Normalization }> {
  const resolved = resolveConfig(await config.loadConfig(delivery.configRevision));
  const source = resolved.sources.get(delivery.sourceId);
  if (!source) throw new Error("The accepted source is missing from its committed configuration.");
  const payload = JSON.parse(delivery.rawPayload.toString("utf8")) as Payload;
  const normalization = providers.get(source.provider).normalizeEvent(source, payload);
  return { config: resolved, normalization };
}
