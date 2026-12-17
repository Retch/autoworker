import { spawn } from "node:child_process";
import readline from "node:readline";

const sessionId = "fake-session";
const configOptions = [
  { id: "model", currentValue: null, options: [{ value: "openai/test-model" }] },
  { id: "effort", currentValue: "default", options: [{ value: "default" }, { value: "high" }] },
];

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

if (process.env.FAKE_ACP_SPAWN_DESCENDANT === "1") {
  const marker = JSON.stringify(process.env.FAKE_DESCENDANT_MARKER ?? "");
  const descendant = spawn(process.execPath, [
    "-e",
    `const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync(${marker}, "stopped"); process.exit(0); }); setInterval(() => {}, 1000);`,
  ], { detached: false, stdio: "ignore" });
  process.stderr.write(`FAKE_DESCENDANT_PID:${descendant.pid}\n`);
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", line => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.exitCode = 2;
    return;
  }
  if (message.method === "initialize") {
    process.stderr.write("fake ACP diagnostic (not protocol traffic)\n");
    respond(message.id, { protocolVersion: 1 });
  } else if (message.method === "session/new") {
    respond(message.id, { sessionId, configOptions });
  } else if (message.method === "session/set_config_option") {
    const option = configOptions.find(value => value.id === message.params.configId);
    if (option) option.currentValue = message.params.value;
    if (option?.id === "model" && process.env.FAKE_ACP_MODEL_OVERRIDE) {
      option.currentValue = process.env.FAKE_ACP_MODEL_OVERRIDE;
    }
    respond(message.id, { configOptions });
  } else if (message.method === "session/prompt") {
    const prompt = message.params?.prompt?.map(item => item.text ?? "").join("\n") ?? "";
    process.stderr.write(`FAKE_PROMPT:${JSON.stringify(prompt)}\n`);
    process.stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fake output" } },
      },
    })}\n`);
    if (process.env.FAKE_ACP_AUTH === "1") {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: "authentication required", data: { status: 401 } },
      })}\n`);
      return;
    }
    if (process.env.FAKE_ACP_PERMISSION === "1") {
      process.stdout.write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: "permission-request",
        method: "session/request_permission",
        params: { sessionId, toolCall: { title: "Test permission" } },
      })}\n`);
      return;
    }
    if (process.env.FAKE_ACP_HANG_PROMPT !== "1") respond(message.id, { stopReason: "end_turn" });
  } else if (message.method === "session/cancel") {
    process.stderr.write("FAKE_CANCEL_RECEIVED\n");
    lines.close();
    if (process.env.FAKE_ACP_SPAWN_DESCENDANT !== "1") process.exit(0);
  }
});
