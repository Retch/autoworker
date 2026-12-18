import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

interface ComposeService {
  cap_add?: unknown;
  cap_drop?: unknown;
  environment?: Record<string, unknown> | string[];
  networks?: string[] | Record<string, unknown>;
  pid?: string;
  ports?: unknown;
  read_only?: boolean;
  secrets?: unknown[];
  tmpfs?: string[];
  volumes?: unknown[];
}

interface ComposeFile {
  networks?: Record<string, { internal?: boolean }>;
  services?: Record<string, ComposeService>;
  volumes?: Record<string, { name?: string }>;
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

function quadletContainerDirectives(content: string, key: string): string[] {
  let inContainer = false;
  const values: string[] = [];

  for (const line of content.split(/\r?\n/u)) {
    const heading = line.match(/^\[([^\]]+)\]$/u);
    if (heading) {
      inContainer = heading[1] === "Container";
    } else if (inContainer && line.startsWith(`${key}=`)) {
      values.push(line.slice(key.length + 1));
    }
  }

  return values;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function secretSources(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (typeof entry === "string") return [entry];
    if (entry && typeof entry === "object" && typeof (entry as { source?: unknown }).source === "string") {
      return [(entry as { source: string }).source];
    }
    return [];
  });
}

function quadletEnvironment(content: string): string[] {
  return quadletContainerDirectives(content, "Environment").flatMap(value => value.split(/\s+/u));
}

function doctorCommand(markdown: string): string | undefined {
  const commands = [...markdown.matchAll(/```bash\r?\n([\s\S]*?)```/gu)].map(match => match[1]);
  return commands.find(command =>
    command.includes("localhost/autoworker-worker:v1 doctor --non-interactive --output json"));
}

describe("worker deployment capabilities", () => {
  it("keeps database and runner private in both launchers", async () => {
    const [composeText, postgresQuadlet, dispatcherQuadlet, workerQuadlet, privateNetwork, runtimeVolume] = await Promise.all([
      readFile(new URL("../../compose.yaml", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-postgres.container", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-dispatcher.container", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-worker.container", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-private.network", import.meta.url), "utf8"),
      readFile(new URL("../../deploy/quadlet/autoworker-runtime.volume", import.meta.url), "utf8"),
    ]);

    const compose = parse(composeText) as ComposeFile;
    const services = compose.services ?? {};
    const postgres = services.postgres;
    const dispatcher = services.dispatcher;
    const worker = services.worker;
    expect(Object.keys(services).sort()).toEqual(["dispatcher", "postgres", "worker"]);

    expect(compose.networks?.private?.internal).toBe(true);
    expect(strings(postgres?.networks)).toEqual(["private"]);
    expect(strings(dispatcher?.networks)).toContain("private");
    expect(strings(worker?.networks)).toContain("private");
    expect(postgres?.ports ?? []).toEqual([]);
    expect(dispatcher?.ports).toEqual(["127.0.0.1:8080:8080"]);
    expect(worker?.ports ?? []).toEqual([]);

    const composeVolumes = (service: ComposeService | undefined) => strings(service?.volumes);
    expect(composeVolumes(worker)).toContain("autoworker-runtime:/var/lib/autoworker");
    expect(compose.volumes?.["autoworker-runtime"]?.name).toBe("autoworker-runtime");
    expect(composeVolumes(dispatcher)).toContain("${HOME}/.local/share/autoworker/config.git:/config:ro,z");
    expect(composeVolumes(worker)).toContain("${HOME}/.local/share/autoworker/config.git:/config:ro,z");
    expect(composeVolumes(dispatcher).some(volume => volume.includes("/secrets/webhooks:/run/autoworker-webhooks:ro"))).toBe(true);
    expect(composeText).not.toMatch(/secrets\/models|autoworker-models|AUTOWORKER_MODEL_SECRETS/);
    expect(composeVolumes(worker)).toContain("autoworker-opencode:/var/lib/opencode/home");
    expect(compose.volumes?.["autoworker-opencode"]?.name).toBe("autoworker-opencode");
    expect(composeVolumes(dispatcher).join()).not.toContain("autoworker-opencode");
    expect(worker.tmpfs).toContain("/etc/opencode:rw,noexec,nosuid,nodev,mode=0755");
    expect(composeVolumes(worker).some(volume => volume.includes("/secrets/webhooks:"))).toBe(false);

    expect(postgres?.read_only).not.toBe(true);
    expect(dispatcher?.read_only).toBe(true);
    expect(worker?.read_only).toBe(true);
    expect(worker?.pid).toBe("private");
    const composeEnvironment = (service: ComposeService | undefined) =>
      service?.environment as Record<string, unknown>;
    expect(composeEnvironment(postgres)?.POSTGRES_USER).toBe("postgres");
    expect(composeEnvironment(dispatcher)?.PGUSER).toBe("autoworker_dispatcher");
    expect(composeEnvironment(worker)?.PGUSER).toBe("autoworker_worker");
    expect(secretSources(postgres?.secrets)).toEqual([
      "autoworker-postgres-db", "autoworker-dispatcher-db", "autoworker-worker-db",
    ]);
    expect(secretSources(dispatcher?.secrets)).toEqual(["autoworker-dispatcher-db"]);
    expect(secretSources(worker?.secrets)).toEqual(["autoworker-worker-db"]);

    expect(quadletContainerDirectives(postgresQuadlet, "Network")).toEqual(["autoworker-private.network"]);
    expect(quadletContainerDirectives(dispatcherQuadlet, "Network")).toEqual([
      "autoworker-egress.network", "autoworker-private.network",
    ]);
    expect(quadletContainerDirectives(workerQuadlet, "Network")).toEqual([
      "autoworker-egress.network", "autoworker-private.network",
    ]);
    expect(privateNetwork).toContain("Internal=true");
    expect(quadletContainerDirectives(postgresQuadlet, "PublishPort")).toEqual([]);
    expect(quadletContainerDirectives(dispatcherQuadlet, "PublishPort")).toEqual(["127.0.0.1:8080:8080"]);
    expect(quadletContainerDirectives(workerQuadlet, "PublishPort")).toEqual([]);

    expect(quadletContainerDirectives(dispatcherQuadlet, "Volume")).toContain("%h/.local/share/autoworker/config.git:/config:ro,z");
    expect(quadletContainerDirectives(workerQuadlet, "Volume")).toContain("%h/.local/share/autoworker/config.git:/config:ro,z");
    expect(quadletContainerDirectives(workerQuadlet, "Volume")).toContain("autoworker-runtime.volume:/var/lib/autoworker");
    expect(runtimeVolume).toContain("VolumeName=autoworker-runtime");
    expect(quadletContainerDirectives(dispatcherQuadlet, "Volume").some(volume => volume.includes("/secrets/webhooks:/run/autoworker-webhooks:ro"))).toBe(true);
    expect(workerQuadlet + dispatcherQuadlet).not.toMatch(/secrets\/models|autoworker-models|AUTOWORKER_MODEL_SECRETS/);
    expect(dispatcherQuadlet).not.toContain("autoworker-opencode");
    expect(quadletContainerDirectives(workerQuadlet, "Volume")).toContain("autoworker-opencode.volume:/var/lib/opencode/home");
    expect(await readFile(new URL("../../deploy/quadlet/autoworker-opencode.volume", import.meta.url), "utf8"))
      .toContain("VolumeName=autoworker-opencode");
    expect(quadletContainerDirectives(workerQuadlet, "Tmpfs")).toEqual(worker.tmpfs);
    expect(quadletContainerDirectives(workerQuadlet, "Volume").some(volume => volume.includes("/secrets/webhooks:"))).toBe(false);
    expect(quadletContainerDirectives(workerQuadlet, "ReadOnly")).toEqual(["true"]);
    expect(quadletContainerDirectives(dispatcherQuadlet, "ReadOnly")).toEqual(["true"]);
    expect(quadletContainerDirectives(workerQuadlet, "PodmanArgs")).toContain("--pid=private");

    const postgresEnvironment = quadletEnvironment(postgresQuadlet);
    const dispatcherEnvironment = quadletEnvironment(dispatcherQuadlet);
    const workerEnvironment = quadletEnvironment(workerQuadlet);
    expect(postgresEnvironment).toContain("POSTGRES_USER=postgres");
    expect(dispatcherEnvironment).toContain("PGUSER=autoworker_dispatcher");
    expect(workerEnvironment).toContain("PGUSER=autoworker_worker");
    expect(quadletContainerDirectives(postgresQuadlet, "Secret").map(value => value.split(",")[0]))
      .toEqual(["autoworker-postgres-db", "autoworker-dispatcher-db", "autoworker-worker-db"]);
    expect(quadletContainerDirectives(dispatcherQuadlet, "Secret")).toEqual(["autoworker-dispatcher-db,mode=0400"]);
    expect(quadletContainerDirectives(workerQuadlet, "Secret")).toEqual(["autoworker-worker-db,mode=0400"]);
  });

  it("uses the ACP identity for login and mounts the same state and policy paths for doctor", async () => {
    const pilot = await readFile(new URL("../../docs/operations/pilot.md", import.meta.url), "utf8");
    const login = pilot.match(/worker_opencode\(\) \{[\s\S]+?\n\}/u)?.[0];
    const doctor = doctorCommand(pilot);
    expect(login).toContain("--user 12001:12001");
    expect(login).toContain("HOME=/var/lib/opencode/home");
    expect(login).toContain("--entrypoint /usr/local/bin/opencode");
    expect(login).not.toMatch(/--secret|autoworker-gitlab|autoworker-runtime/);
    for (const command of [login, doctor]) {
      expect(command).toContain("-v autoworker-opencode:/var/lib/opencode/home");
      expect(command).not.toMatch(/autoworker-models|AUTOWORKER_MODEL_SECRETS/);
    }
    expect(doctor).toContain("--tmpfs /etc/opencode:rw,noexec,nosuid,nodev,mode=0755");
  });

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
