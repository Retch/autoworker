import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRequest, AgentResult, StopReason } from "./contracts.js";
import { RunnerError, spawnAgent, stopAgent } from "./process.js";

const maxLine = 4 * 1024 * 1024;
const maxOutput = 256 * 1024;
const reasons: readonly StopReason[] = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RunnerError("ACP_INVALID_MESSAGE");
  return value as Record<string, unknown>;
}

function configOption(response: Record<string, unknown>, id: string): Record<string, unknown> | undefined {
  if (!Array.isArray(response.configOptions)) throw new RunnerError("ACP_INVALID_MESSAGE");
  return response.configOptions.map(record).find(option => option.id === id);
}

function optionValues(option: Record<string, unknown> | undefined): Set<string> {
  if (!Array.isArray(option?.options)) return new Set();
  return new Set(option.options.map(record).flatMap(entry => typeof entry.value === "string" ? [entry.value] : []));
}

function resolveModel(model: string, advertised: Set<string>): { base: string; effort?: string } {
  // Exact IDs win: providers such as OpenRouter offer IDs that contain slashes.
  if (advertised.has(model)) return { base: model };
  const hash = model.lastIndexOf("#");
  const separator = hash === -1 ? model.lastIndexOf("/") : hash;
  const base = model.slice(0, separator);
  const effort = model.slice(separator + 1);
  if (!effort || !advertised.has(base)) throw new RunnerError("ACP_MODEL_NOT_AVAILABLE");
  return { base, effort };
}

class AcpConnection {
  private nextId = 0;
  private partial = Buffer.alloc(0);
  private failure?: RunnerError;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: RunnerError) => void }>();

  constructor(private readonly child: ChildProcessWithoutNullStreams, onUpdate: (params: unknown) => void) {
    child.on("error", () => this.fail(new RunnerError("ACP_SPAWN_FAILED")));
    child.on("exit", code => this.fail(new RunnerError(code === 126 ? "ACP_LAUNCH_ISOLATION_FAILED" : "ACP_PROCESS_EXITED")));
    child.stdin.on("error", () => this.fail(new RunnerError("ACP_STDIN_CLOSED")));
    child.stdout.on("error", () => this.fail(new RunnerError("ACP_STDOUT_CLOSED")));
    child.stderr.on("error", () => this.fail(new RunnerError("ACP_STDERR_CLOSED")));
    child.stderr.resume(); // Diagnostics can contain credentials or task context; never parse or persist them.
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.failure) return;
      try {
        let start = 0;
        while (start < chunk.length && !this.failure) {
          const newline = chunk.indexOf(10, start);
          const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
          if (this.partial.length + part.length > maxLine) throw new RunnerError("ACP_MESSAGE_TOO_LARGE");
          this.partial = Buffer.concat([this.partial, part]);
          if (newline === -1) return;
          const text = new TextDecoder("utf-8", { fatal: true }).decode(this.partial);
          this.partial = Buffer.alloc(0);
          this.receive(record(JSON.parse(text)), onUpdate);
          start = newline + 1;
        }
      } catch (error) {
        this.fail(error instanceof RunnerError ? error : new RunnerError("ACP_INVALID_MESSAGE"));
      }
    });
  }

  private fail(error: RunnerError): void {
    this.failure ??= error;
    for (const waiter of this.pending.values()) waiter.reject(this.failure);
    this.pending.clear();
  }

  private send(message: Record<string, unknown>): void {
    const data = `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
    if (Buffer.byteLength(data) > maxLine) throw new RunnerError("ACP_MESSAGE_TOO_LARGE");
    this.child.stdin.write(data);
  }

  private receive(message: Record<string, unknown>, onUpdate: (params: unknown) => void): void {
    if (message.jsonrpc !== "2.0") throw new RunnerError("ACP_INVALID_MESSAGE");
    if (typeof message.method === "string") {
      if (!Object.hasOwn(message, "id")) {
        if (message.method === "session/update") onUpdate(message.params);
        return;
      }
      if (typeof message.id !== "string" && typeof message.id !== "number") throw new RunnerError("ACP_INVALID_MESSAGE");
      if (message.method === "session/request_permission") {
        this.send({ id: message.id, result: { outcome: { outcome: "cancelled" } } });
        this.fail(new RunnerError("ACP_PERMISSION_REQUIRED"));
      } else {
        this.send({ id: message.id, error: { code: -32601, message: "Client method not supported" } });
        this.fail(new RunnerError("ACP_INTERACTION_UNSUPPORTED"));
      }
      return;
    }
    if (typeof message.id !== "number") throw new RunnerError("ACP_INVALID_MESSAGE");
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    const isError = Object.hasOwn(message, "error");
    if (isError === Object.hasOwn(message, "result")) throw new RunnerError("ACP_INVALID_MESSAGE");
    if (isError) {
      const { code, data } = record(message.error);
      const unauthorized = typeof data === "object" && data !== null &&
        ("status" in data && (data.status === 401 || data.status === 403));
      waiter.reject(new RunnerError(code === -32000 || unauthorized ? "ACP_AUTH_REQUIRED" : "ACP_REQUEST_FAILED"));
    } else {
      waiter.resolve(message.result);
    }
    this.pending.delete(message.id);
  }

  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    let abort: (() => void) | undefined;
    const result = new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
    return result.finally(() => {
      if (abort) signal.removeEventListener("abort", abort);
      this.pending.delete(id);
    });
  }

  cancel(sessionId: string): void {
    if (this.child.stdin.writable) this.send({ method: "session/cancel", params: { sessionId } });
  }
}

let runnerActive = false;
let cleanupUnconfirmed = false;

export async function runAgent(request: AgentRequest, signal: AbortSignal): Promise<AgentResult> {
  return runSession(request, signal, false);
}

/** Exercise the real isolated launch and model selection without prompting or using a repository. */
export async function probeAgent(request: AgentRequest, signal: AbortSignal): Promise<void> {
  await runSession(request, signal, true);
  signal.throwIfAborted();
}

async function runSession(request: AgentRequest, signal: AbortSignal, initializeOnly: boolean): Promise<AgentResult> {
  if (cleanupUnconfirmed) throw new RunnerError("ACP_CLEANUP_UNCONFIRMED");
  if (runnerActive) throw new RunnerError("ACP_RUNNER_BUSY");
  if (!Number.isSafeInteger(request.deadlineSeconds) || request.deadlineSeconds < 1 || request.deadlineSeconds > 86400) {
    throw new RunnerError("ACP_INVALID_DEADLINE");
  }
  runnerActive = true;
  const deadline = AbortSignal.timeout(request.deadlineSeconds * 1000);
  const active = AbortSignal.any([signal, deadline]);
  let process: Awaited<ReturnType<typeof spawnAgent>> | undefined;
  let connection: AcpConnection | undefined;
  let sessionId: string | undefined;
  let completed = false;
  const chunks: string[] = [];
  let outputBytes = 0;
  try {
    active.throwIfAborted();
    process = await spawnAgent(request, active);
    connection = new AcpConnection(process.subprocess, params => {
      const message = record(params);
      if (sessionId === undefined || message.sessionId !== sessionId) return;
      const update = record(message.update);
      if (update.sessionUpdate !== "agent_message_chunk") return;
      const content = record(update.content);
      if (content.type !== "text" || typeof content.text !== "string") return;
      outputBytes += Buffer.byteLength(content.text);
      if (outputBytes > maxOutput || chunks.length >= maxOutput) throw new RunnerError("ACP_OUTPUT_TOO_LARGE");
      chunks.push(content.text);
    });
    const startup = AbortSignal.any([active, AbortSignal.timeout(30_000)]);
    const initialized = record(await connection.request("initialize", {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "autoworker", version: "1.0.0" },
    }, startup));
    if (initialized.protocolVersion !== 1) throw new RunnerError("ACP_UNSUPPORTED_PROTOCOL");
    const session = record(await connection.request("session/new", {
      cwd: request.worktree.path,
      mcpServers: [],
      additionalDirectories: [process.managed],
    }, startup));
    if (typeof session.sessionId !== "string" || !session.sessionId) throw new RunnerError("ACP_INVALID_SESSION");
    sessionId = session.sessionId;
    const model = resolveModel(request.model, optionValues(configOption(session, "model")));
    const selected = record(await connection.request("session/set_config_option", {
      sessionId, configId: "model", value: model.base,
    }, startup));
    if (configOption(selected, "model")?.currentValue !== model.base) throw new RunnerError("ACP_MODEL_NOT_SELECTED");
    const effortOption = configOption(selected, "effort");
    const effort = model.effort ?? (effortOption ? "default" : undefined);
    if (effort !== undefined) {
      if (!optionValues(effortOption).has(effort)) throw new RunnerError("ACP_EFFORT_NOT_AVAILABLE");
      const updated = record(await connection.request("session/set_config_option", {
        sessionId, configId: "effort", value: effort,
      }, startup));
      if (configOption(updated, "model")?.currentValue !== model.base || configOption(updated, "effort")?.currentValue !== effort) {
        throw new RunnerError("ACP_EFFORT_NOT_SELECTED");
      }
    }
    if (initializeOnly) {
      completed = true;
      return { stopReason: "end_turn", output: "" };
    }
    const requiredDirectory = process.required;
    const required = request.skills.required.map(skill =>
      `Required skill: ${skill.name}\nSupporting files: ${join(requiredDirectory, skill.name)}\n${skill.bundle.instructions}`);
    const prompt = [{ type: "text", text: ["Profile instructions:", request.instructions, ...required, "Task:", request.task].join("\n\n") }];
    const response = record(await connection.request("session/prompt", { sessionId, prompt }, active));
    active.throwIfAborted();
    const stopReason = reasons.find(reason => reason === response.stopReason);
    if (!stopReason) throw new RunnerError("ACP_INVALID_STOP_REASON");
    completed = true;
    return { stopReason, output: chunks.join("") };
  } catch (error) {
    if (signal.aborted) return { stopReason: "cancelled", output: chunks.join("") };
    if (deadline.aborted) throw new RunnerError("ACP_DEADLINE_EXCEEDED");
    if (error instanceof DOMException && error.name === "TimeoutError") throw new RunnerError("ACP_STARTUP_TIMEOUT");
    throw error;
  } finally {
    try {
      if (process) {
        try {
          if ((!completed || active.aborted) && sessionId && connection) {
            connection.cancel(sessionId);
            await delay(500);
          }
        } finally {
          await stopAgent(process.subprocess);
        }
      }
    } catch (error) {
      cleanupUnconfirmed = true;
      throw error;
    } finally {
      runnerActive = false;
    }
  }
}
