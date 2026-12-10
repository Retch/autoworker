import Fastify, { type FastifyInstance } from "fastify";
import type { DeliveryAcceptor } from "./accept.js";

/**
 * Create the dispatcher HTTP surface. Bind only after the runtime migration
 * and queue configuration are ready, under the deployment's lifecycle.
 */
export function createWebhookServer(
  acceptor: Pick<DeliveryAcceptor, "acceptDelivery">,
  options: { bodyLimit?: number; isReady?: () => Promise<boolean> } = {},
): FastifyInstance {
  const server = Fastify({ bodyLimit: options.bodyLimit ?? 1024 * 1024 });
  server.removeAllContentTypeParsers();
  server.addContentTypeParser<Buffer>("application/json", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  if (options.isReady) {
    const isReady = options.isReady;
    server.get("/readyz", async (_request, reply) => {
      if (!await isReady().catch(() => false)) return reply.code(503).send({ code: "RUNTIME_NOT_READY" });
      return { status: "ready" };
    });
  }

  server.post<{ Params: { sourceId: string }; Body: Buffer }>("/webhooks/:sourceId", async (request, reply) => {
    if (!Buffer.isBuffer(request.body)) return reply.code(400).send({ code: "INVALID_DELIVERY" });
    const headers = Object.fromEntries(Object.entries(request.raw.headersDistinct).map(([name, values]) => [
      name, values?.length === 1 ? values[0] : values,
    ]));
    try {
      const outcome = await acceptor.acceptDelivery({ sourceId: request.params.sourceId, headers, body: request.body });
      if (outcome.kind === "rejected") return reply.code(outcome.status).send({ code: outcome.code });
      return reply.code(outcome.kind === "accepted" ? 202 : 200).send(outcome);
    } catch {
      // Fail retryably without reflecting database messages, the request, or secrets.
      return reply.code(503).send({ code: "DELIVERY_UNAVAILABLE" });
    }
  });
  return server;
}
