#!/usr/bin/env node
import { parseArgs } from "node:util";
import { stringify } from "yaml";
import { ConfigValidationError } from "../config/resolve.js";
import { ActiveRevisionConflict } from "../config/revisions.js";
import { RuntimeStore } from "../db/store.js";
import { DeliveryError } from "../providers/contracts.js";
import { configRepository, databasePool } from "../runtime/settings.js";
import { apply, diff, validate } from "./config.js";
import { doctor } from "./doctor.js";
import { CliError } from "./errors.js";
import { cancelJob, getJob, listJobs, waitForJob } from "./jobs.js";
import { exportWorkflow, simulate } from "./simulate.js";
import { lockSkills } from "./skills.js";

const help = `Usage: autoworker <command> [options]

  config validate [--revision <ref>]
  config diff [--revision <ref>] [--base-revision <ref|none>]
  config apply --revision <sha> --expect-revision <sha|none>
  skills lock [--update]
  workflow simulate --binding <id> --event <file> [--revision <ref>]
  workflow export --revision <sha> <workflow-id>
  jobs list [--before <id>]
  jobs get <id>
  jobs wait <id> --timeout <seconds>
  jobs cancel <id>
  doctor [--revision <ref>]

Global options: --config <directory>, --output json|text, --non-interactive, --help.`;

const usage = (message: string) => new CliError("INVALID_ARGUMENTS", message, 2);

async function main(args: string[]): Promise<void> {
  let json = args.some((arg, index) => arg === "--output=json" || (arg === "--output" && args[index + 1] === "json"));
  try {
    const { values, positionals } = (() => {
      try {
        return parseArgs({
          args, allowPositionals: true, strict: true,
          options: {
            output: { type: "string" }, config: { type: "string" }, "non-interactive": { type: "boolean" },
            help: { type: "boolean", short: "h" }, revision: { type: "string" }, "base-revision": { type: "string" },
            "expect-revision": { type: "string" }, update: { type: "boolean" }, binding: { type: "string" },
            event: { type: "string" }, before: { type: "string" }, timeout: { type: "string" },
          },
        });
      } catch {
        throw usage("Unrecognized option or missing option value. See --help.");
      }
    })();
    json = values.output === "json";
    if (values.output !== undefined && !["json", "text"].includes(values.output)) throw usage("Use --output json or text.");
    if (values.help || positionals[0] === "help") {
      process.stdout.write(json ? `${JSON.stringify({ ok: true, help })}\n` : `${help}\n`);
      return;
    }

    const [group, verb, ...operands] = positionals;
    const repo = configRepository(values.config);
    const withJobs = async <T>(action: (store: RuntimeStore) => Promise<T>): Promise<T> => {
      const pool = await databasePool();
      try {
        return await action(new RuntimeStore(pool));
      } finally {
        await pool.end();
      }
    };
    const required = (value: string | undefined, flag: string) => {
      if (!value) throw usage(`Pass ${flag}.`);
      return value;
    };
    const check = (count: number, ...allowed: string[]) => {
      const global = ["output", "config", "non-interactive"];
      if (Object.keys(values).some(option => !global.includes(option) && !allowed.includes(option))) {
        throw usage("This command does not accept one of the specified options. See --help.");
      }
      if (operands.length !== count) throw usage("Incorrect number of arguments. See --help.");
    };

    let data: object;
    switch (group === "doctor" && verb === undefined ? "doctor" : `${group} ${verb}`) {
      case "config validate":
        check(0, "revision");
        data = await validate(repo, values.revision);
        break;
      case "config diff":
        check(0, "revision", "base-revision");
        data = await diff(repo, values.revision, values["base-revision"]);
        break;
      case "config apply":
        check(0, "revision", "expect-revision");
        data = await apply(repo, required(values.revision, "--revision"), required(values["expect-revision"], "--expect-revision"));
        break;
      case "skills lock":
        check(0, "update");
        data = await lockSkills(repo.directory, values.update ?? false);
        break;
      case "workflow simulate":
        check(0, "binding", "event", "revision");
        data = await simulate(repo, required(values.binding, "--binding"), required(values.event, "--event"), values.revision);
        break;
      case "workflow export":
        check(1, "revision");
        json = values.output !== "text";
        data = await exportWorkflow(repo, required(values.revision, "--revision"), operands[0]);
        break;
      case "jobs list":
        check(0, "before");
        data = await withJobs(store => listJobs(store, values.before));
        break;
      case "jobs get":
        check(1);
        data = await withJobs(store => getJob(store, operands[0]));
        break;
      case "jobs wait": {
        check(1, "timeout");
        const timeout = required(values.timeout, "--timeout");
        if (!/^\d+$/u.test(timeout)) throw usage("Pass a whole number of seconds to --timeout.");
        const result = await withJobs(store => waitForJob(store, operands[0], Number(timeout)));
        if (result.timedOut) process.exitCode = 3;
        data = result.timedOut ? { ...result, code: "WAIT_TIMEOUT" } : result;
        break;
      }
      case "jobs cancel":
        check(1);
        data = await withJobs(store => cancelJob(store, repo, operands[0]));
        break;
      case "doctor": {
        check(0, "revision");
        const result = await doctor(repo, values.revision);
        if (result.checks.some(entry => entry.status === "failed")) process.exitCode = 1;
        data = result;
        break;
      }
      default:
        throw usage("An Autoworker command is required. See --help.");
    }
    const response = { ok: !process.exitCode, ...data };
    process.stdout.write(json ? `${JSON.stringify(response)}\n` : stringify(response));
  } catch (error) {
    const safe = error instanceof CliError || error instanceof DeliveryError || error instanceof ActiveRevisionConflict ||
      error instanceof ConfigValidationError;
    const code = error instanceof ActiveRevisionConflict ? "ACTIVE_REVISION_CONFLICT"
      : error instanceof ConfigValidationError ? "CONFIG_INVALID"
      : error instanceof CliError || error instanceof DeliveryError ? error.code : "OPERATION_FAILED";
    const response = { ok: false, code, message: safe ? error.message
      : "The operation failed. Check configuration access, credentials, and service availability.",
    ...(error instanceof ConfigValidationError ? { diagnostics: error.diagnostics } : {}) };
    if (json) process.stdout.write(`${JSON.stringify(response)}\n`);
    else process.stderr.write(stringify(response));
    process.exitCode = error instanceof CliError ? error.status : 1;
  }
}

await main(process.argv.slice(2));
