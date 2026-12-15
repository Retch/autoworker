import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface ComposeService {
  cap_add?: unknown;
  cap_drop?: unknown;
}

interface ComposeFile {
  services?: Record<string, ComposeService>;
}

const expectedWorkerCapabilities = new Set([
  "SETUID", "SETGID", "SETPCAP", "CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL",
]);

function normalizeCapabilities(value: unknown): Set<string> {
  const entries = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  return new Set(entries
    .filter((entry): entry is string => typeof entry === "string")
    .flatMap(entry => entry.split(/[,\s]+/u))
    .map(token => token.trim().toUpperCase().replace(/^CAP_/u, ""))
    .filter(Boolean));
}

function quadletContainerCapabilities(content: string): Set<string> {
  let inContainer = false;
  const section: string[] = [];

  for (const line of content.split(/\r?\n/u)) {
    const heading = line.match(/^\[([^\]]+)\]$/u);
    if (heading) {
      if (inContainer) break;
      inContainer = heading[1] === "Container";
    } else if (inContainer) {
      section.push(line);
    }
  }

  const capabilityLine = section.find(line => line.startsWith("AddCapability="));
  return normalizeCapabilities(capabilityLine?.slice("AddCapability=".length));
}

function doctorCommand(markdown: string): string | undefined {
  const commands = [...markdown.matchAll(/```bash\r?\n([\s\S]*?)```/gu)].map(match => match[1]);
  return commands.find(command =>
    command.includes("localhost/autoworker-worker:v1 doctor --non-interactive --output json"));
}

describe("worker deployment capabilities", () => {
  it("keeps the worker capability allowlist aligned across Compose, Quadlet, and doctor", async () => {
    const [composeText, workerQuadlet, dispatcherQuadlet, pilot] = await Promise.all([
      readFile(new URL("../../compose.yaml", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-worker.container", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-dispatcher.container", import.meta.url), "utf8"),
      readFile(new URL("../../docs/operations/pilot.md", import.meta.url), "utf8"),
    ]);

    const compose = parse(composeText) as ComposeFile;
    const worker = compose.services?.worker;
    const dispatcher = compose.services?.dispatcher;
    const command = doctorCommand(pilot);
    const doctorCapAdd = command?.match(/(?:^|\s)--cap-add=([^\s\\]+)/u)?.[1];

    expect(worker).toBeDefined();
    expect(dispatcher).toBeDefined();
    expect(worker?.cap_drop).toEqual(["ALL"]);
    expect(normalizeCapabilities(worker?.cap_add)).toEqual(expectedWorkerCapabilities);
    expect(quadletContainerCapabilities(workerQuadlet)).toEqual(expectedWorkerCapabilities);
    expect(normalizeCapabilities(doctorCapAdd)).toEqual(expectedWorkerCapabilities);

    expect(normalizeCapabilities(dispatcher?.cap_add).has("KILL")).toBe(false);
    expect(quadletContainerCapabilities(dispatcherQuadlet).has("KILL")).toBe(false);
  });
});
