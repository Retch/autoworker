# autoworker

## V1 architecture (planned)

```mermaid
flowchart LR
    GL["GitLab"] -->|Webhook| D["Dispatcher"]
    D --> Q["Job queue (pg-boss)"]
    Q -->|Owned attempt| W["Worker admission"]
    W -->|Retry, complete, or dead-letter| Q
    W -->|Pinned job configuration| S["Verified branch selection"]
    S <-->|Linked and pending evidence| DB["Runtime database"]
    S -->|Branch and context| P["Run preparation"]
    P -->|One durable intent| DB
    DB -->|Saved or new intent| R["Publication recovery"]
    R <-->|Publication evidence| DB
    R -->|Read-only armed-effect observation| GL
    R -->|Unarmed next effect| G["Final write guard"]
    G <-->|Attempt, cancellation, binding, approval| DB
    G -->|Push, draft MR, or reply| GL
    W -->|Terminal settlement| DB
    P -->|ACP| A["OpenCode"]
```

OpenCode edits a job-specific Git worktree. The worker checks approval and publishes the draft merge request for human review. A saved publication resumes before preparation; otherwise one owned attempt either settles without publication or records one durable intent before any external write.
Publication effects are ordered push, draft, then reply. The final guard
revalidates cancellation, binding, approval, and queue ownership before each
new write; settled recovery only observes an armed effect and records evidence.

A fresh implementation with no changes finishes without a publication intent or empty draft. A verified pending branch with no new changes still checks its confirmed head and may be adopted for draft creation only after that check passes or is explicitly `not_run`.

See the [V1 implementation plan](docs/plans/2026-12-10-autoworker-v1.md) for configuration, cancellation, and review feedback.

Autoworker V1 routes authorized GitLab issue and review events to a single
OpenCode ACP worker. Changes go to a bot branch and draft merge request for
human review.

`jobs cancel` requests cancellation for only the named job. An unclaimed waiting
job becomes terminal immediately; a claimed or running job becomes
`cancel_requested` until its runner stops and any submitted publication is
reconciled. Approval withdrawal revokes that approval generation, while an
incompatible binding change cancels jobs affected by that binding. Re-approval
creates a new generation and never reactivates an earlier attempt. The first
cancellation cause and request time are retained for operator reporting.
Every write also checks the live approval and local fences immediately before
dispatch; a zero-second delay skips waiting, not authorization. A submitted
request may still reach GitLab after cancellation, so confirmed effects are
recorded and uncertain responses remain fenced for reconciliation.

If a bot push is confirmed but draft merge request creation has not completed,
Autoworker retains the confirmed branch identity. A newly approved implementation
may continue from that branch after verifying its ownership and exact remote
head. Autoworker never automatically overwrites an unexpected branch state.
Before a new push or draft, the worker checks every open review on the exact bot
source branch in the configured project, regardless of target branch or author.
Any match—or multiple distinct matches—blocks publication rather than being
treated as an unused branch.
Linked reviews also retain the confirmed target branch and head SHA independently
of job history. Each observed linked push advances that evidence only from the
exact previously confirmed SHA. Legacy links without stored evidence stay
unverified; the worker never fills their identity from today's remote branch.
Fresh, pending, and linked work share one branch-selection path before context
is loaded. A changed linked head blocks repository writes; reply-only work does
not advance the stored branch evidence.

**Label routing.** A label membership filter describes required current state.
It does not make unrelated label changes implementation triggers. For example,
this individual filter requires the approval label to be present:

```yaml
- path: /workItem/labels
  op: contains
  value: agent:ready
```

To trigger on a particular label addition instead, configure this individual
addition filter:

```yaml
- path: /workItem/labels
  op: added
  value: priority:high
```

These are separate examples; the second does not require the first filter.

**Internal GitLab notes.** Autoworker V1 ignores internal GitLab notes on issues and merge requests. Internal notes never trigger workflows, are excluded from agent context, and receive no automated replies. This also applies to internal notes written by authorized users. Public comments in the same discussion remain eligible for normal processing.

## Author configuration

Start with this small issue-only configuration in a separate configuration
checkout. Run the copy commands from the application checkout; retain the
subdirectories and copy only these five files:

```bash
config_checkout=/absolute/path/to/config-checkout
mkdir -p "$config_checkout"/{sources,profiles,workflows,bindings}
cp examples/config/autoworker.yaml "$config_checkout/autoworker.yaml"
cp examples/config/sources/pilot.yaml "$config_checkout/sources/pilot.yaml"
cp examples/config/workflows/implement.yaml "$config_checkout/workflows/implement.yaml"
cp examples/config/bindings/pilot-implement.yaml "$config_checkout/bindings/pilot-implement.yaml"
```

Create `profiles/pilot.yaml` in that checkout with the issue-only profile:

```yaml
id: pilot
model: openai/gpt-5.2
instructions: Make the smallest change that solves the issue. Leave merging to the reviewers.
permittedActions: [implement]
```

The runner is pinned to `@opencode/cli@2.5.1`; keep that pin. The example
source, project, webhook mode, bot, actor, secret references, and model are
illustrative. Replace the GitLab origin and project, webhook mode, bot and
authorized actor IDs, secret references, and model with values provisioned for
your pilot before review and activation. Example IDs route only the included
sanitized event. Keep the issue/work-item source role (`issues`) and target
repository role (`target`) mapped explicitly in the binding, even when both
roles point to the same GitLab project.

See [the full GitLab example](examples/config/), [configuration schemas](schemas/v1/),
and [the authoring skill](.agents/skills/autoworker-config/SKILL.md). Add
feedback handling only when the pilot needs issue or merge-request comments:
reuse the example's full profile and add its feedback workflow and binding.
Likewise, add skills only when a workflow needs them. A local skill needs both
a catalog entry and its own directory containing `SKILL.md`; a remote skill
needs a reviewed, committed `skills.lock.yaml`. Do not copy the whole example
tree just to start an issue-only pilot.

Attach a project-specific check as `action.check` (an argv array) when the
pilot requires one. If no check is configured, the job reports `not_run`.

The dispatcher and worker images use Node.js 26 and install `autoworker`.
To develop locally with Node.js 26 and Git,
install dependencies with `npm ci`. `npm run typecheck` checks application and
test TypeScript (`src/**/*.ts` and `tests/**/*.ts`) using `tsconfig.json`.
`npm run build` compiles production TypeScript with `tsconfig.build.json` and
rejects type errors; tests are excluded from production output. It copies the
runtime schemas and database migrations only after compilation succeeds.
Run the automated test suite with `npm test`. Launch the CLI from the
application checkout with `npm run --silent autoworker -- <command>`. The
authoring commands can run without a database or credentials:

```text
autoworker config validate --config examples/config --output json --non-interactive
autoworker workflow simulate --config examples/config --binding pilot-implement --event examples/events/gitlab-issue-opened.json --output json
```

Pass `--config <config-checkout>` to point those CLI commands at the separate
configuration repository. `config validate` and `workflow simulate` read its
working tree unless given `--revision <ref>`. `config diff` compares the YAML
in the working tree with `HEAD`; use `--revision <ref>` for a committed
candidate and `--base-revision <ref|none>` for a different baseline. Review
supporting files, including local skill files, in Git as well. Only activate a
reviewed commit by its full SHA with an expected active revision (the previous
full SHA, or `none` for first activation); never activate a working tree.
In simulation, `requestedBinding` identifies the binding used to select the
source for the sanitized payload. The production router can select a different binding.
`winner` reports the selected workflow's filters, target, action (including
any check command), approval delay, and required and optional skills. An
ignored event has `winner: null` and a reason code. Simulation performs no
network, live approval, enqueue, or runner operations.

Run `skills lock` from the application checkout with
`--config <config-checkout>` to resolve new and changed remote skills.
`--update` also refreshes unchanged movable references. Review and commit
`skills.lock.yaml`; neither command activates a revision.
`workflow export --revision <sha> <workflow-id>` emits a versioned manifest
containing the workflow, its profile, and selected skill dependencies. Restore
each `files` entry at its `path` using its `encoding` and Git `mode`. Add
your own sources and bindings in the destination configuration repository.
Use dedicated directories for local skills: export rejects directories that
would include installation bindings, sources, or other configuration.
Keep credentials out of profiles and skills as well as out of workflow YAML.

## Operate the pilot

Follow the [Podman deployment and GitLab setup guide](docs/operations/pilot.md)
for startup, secret provisioning, initial `config apply`, runtime diagnostics
and recovery. `autoworker --help` lists the commands. All support `--non-interactive`
and `--output json`; they never prompt. JSON responses use stable IDs and
diagnostic codes. Exit statuses are `0` for success, `1` for failure, `2` for
usage errors, and `3` for an expired `jobs wait` (the job keeps running).
For details on creating and rotating Podman secrets, see
[Prepare persistent inputs and credentials](docs/operations/pilot.md#prepare-persistent-inputs-and-credentials).

## Tests

Use `npm test` as the standard test-suite entry point, then run type checking
separately:

```bash
npm test
npm run typecheck
```

The unit/provider suites use sanitized payloads, the local fake provider, and
controlled HTTP responses. They do not call a live GitLab instance, use real
credentials, or make real model requests. The review integration suite is also
database-independent.

The PostgreSQL integration suites use the real runtime migrations and
transactions. At Vitest collection time they are skipped only when
`AUTOWORKER_TEST_DATABASE_URL` is unset or empty; skipping does not attempt a
database connection. A non-empty value opts those suites in. Malformed or
whitespace values, unsupported protocols, unapproved database names, connection
or authentication failures, and lost database identity or advisory locks fail
the tests instead of skipping them. The direct database helper is stricter:
calling it with an unset or empty explicit test URL throws, and it never falls
back to `DATABASE_URL`.

To run all four PostgreSQL suites, provide the explicit URL of a disposable
database named `autoworker_test` or `autoworker_test_<suffix>`:

```bash
export AUTOWORKER_TEST_DATABASE_URL='postgresql://<test-user>:<test-password>@127.0.0.1:5432/autoworker_test'
```

The database test harness verifies the connected database identity and holds a
session advisory lock to serialize cooperating test processes. Fixtures use
unique identifiers, clean up only rows they created, and do not truncate or
reset a shared schema. Repeated test runs can use the same explicitly
disposable database. Approval fixtures use a fresh `approval-<uuid>` binding
per scenario, remove jobs and approval fences by those owned bindings, remove
deliveries by their exact IDs, verify fixture rows are gone, and restore the
previous active revision while holding the lock.

For the database-backed repeatability check, keep the same disposable URL set
and run the full suite twice without resetting the database:

```bash
npm test
npm test
```

When no disposable database is available, run the full suite with the explicit
URL unset. The four PostgreSQL files will skip at collection; this run is
separate from a real database-backed result:

```bash
env -u AUTOWORKER_TEST_DATABASE_URL npm test
```

The fake ACP process tests rely on POSIX process-group signals. Run them on
Linux (or another compatible POSIX host); they do not launch a real model.

The runner suites cover fake-ACP protocol/cancellation behavior, target-branch
and exact MR-head worktree selection, blocked checkout skill discovery, and
cleanup/reconciliation decisions. Git process calls are stubbed in the
worktree suite. The PostgreSQL pending-branch suite covers recovery after an
accepted push and cancellation before draft creation, but it does not kill a
child worker process at the external-write boundary.

The trusted worker parent needs `CAP_KILL` to signal the ACP process group
across the UID boundary; `setpriv` gives ACP no capabilities. Process-group
cleanup cannot reach ACP children that detach into another session, so
`ACP_CLEANUP_UNCONFIRMED` requires replacing the worker container. See
[worker prerequisites and trust boundaries](docs/operations/worker-boundaries.md).

These automated and mocked tests do not prove Linux user separation, filesystem
access controls, process-group behavior, or container isolation. Those checks
require a supported Linux host with the documented worker prerequisites and an
isolated Fedora worker environment; report them separately from automated
mock coverage.

## Contributing

When contributing, update affected documentation with each change. See
[AGENTS.md](AGENTS.md) for repository guidance and the
[Autoworker configuration skill](.agents/skills/autoworker-config/SKILL.md)
for V1 configuration work.

## V1 foundation handoff

### GitLab PAT trust

The deployment owner must provision a trusted GitLab base URL for each bot PAT
reference, outside the Git configuration repository. For example, mount this
JSON map read-only for the worker and make the same policy available to the
privileged config CLI:

```json
{
  "PILOT_GITLAB_BOT_PAT": "https://gitlab.example.com",
  "INTERNAL_GITLAB_BOT_PAT": "https://git.example.net/gitlab"
}
```

The map contains references and exact HTTPS base URLs, including any GitLab
installation subpath. Keep the PAT values in the worker's secret store. To use
a different GitLab instance, provision a separate PAT reference and policy
entry there. Rotate a PAT under its existing reference only for the same
instance.

- **Config apply:** The CLI loads deployment-controlled trust and checks it
  on every apply, including first activation. Activation needs the map;
  only `doctor` needs PAT values for its provider read probes.
- **Service access:** The dispatcher and worker check trusted origins before
  looking up or sending a PAT, including for previously accepted revisions.
  Webhook authentication uses only its webhook secret. The dispatcher
  event consumer uses a separate read-only GitLab token for approval and
  comment verification.
- **GitLab permissions:** Use `api` for a classic PAT. Fine-grained PATs need
  `User: Read` for `GET /user` so Autoworker can verify the configured bot.
  Also grant the project-scoped permissions needed by the configured workflow:
  `Project: Read`, `Work Item: Read` and issue-reply `Create`,
  `Merge Request: Read` and draft/reply `Create`, and `Code: Download` and
  `Push` for Git. Read-only diagnostics cannot prove write permissions.

### Run reconciliation

After runtime and pg-boss migrations, start exactly one worker service with
`worker.register(queue)` and its existing worker-owned persistent volume. The
runtime database is bound to that volume's identity. Replace the whole worker
container on restart and remount the same volume; a new empty volume cannot
recover prepared writes. Use a direct PostgreSQL connection or session-affine
pooling and leave connections available alongside the run and repository leases.

Schedule `worker.reconcile(queue, cursor)` in the credentialed worker. Follow
`nextCursor` until absent, even on pages with no repairs, then call
`worker.cleanupWorktrees()`. The sweep skips live leases and queue claims
that can still be retried. It checks GitLab for effects left by expired or
settled jobs without dispatching more writes. The dispatcher can sweep pending
webhook events independently.

A confirmed push without its required draft merge request is incomplete, not
successful: active work may proceed to the draft only while still authorized;
settled recovery reports `PUBLICATION_INCOMPLETE` and never writes. A settled
candidate with no confirmed push reports `PUBLICATION_NOT_DISPATCHED`.
`PUBLICATION_READ_UNAVAILABLE` means the provider could not be read;
`PUSH_NOT_CONFIRMED` and `PUBLICATION_RESULT_UNKNOWN` mean a successful
observation did not prove the armed effect. These distinct outcomes retain
their evidence and are never replayed automatically.

A `needs_attention` job with an unresolved dispatch retains its publication
record and blocks other runs for the same repository. See
[worker boundaries](docs/operations/worker-boundaries.md) for what to inspect
before resolving one. A proven GitLab write rejection is settled against only
the matching in-flight effect, so it no longer fences unrelated jobs; a job
with a confirmed push remains `needs_attention` if a later draft or reply is
rejected. Uncertain responses are never replayed or cleared automatically:
they remain ambiguous and fenced until GitLab state is reconciled. The pilot
guide maps definitive rejection reason codes to credential, permission, and
operation-configuration checks.
