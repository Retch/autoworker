# autoworker

## V1 architecture (implemented; deployment validation pending)

```mermaid
flowchart LR
    GL["GitLab"] -->|"signed or secret-authenticated webhook"| IN["Dispatcher ingress"]
    IN -->|"authenticate, deduplicate, persist delivery + event job atomically"| DB[("PostgreSQL: inbox, queues, approvals, jobs, publication")]
    IN -->|"authenticated withdrawal in the ingress transaction"| DB
    DB -->|"event queue"| EVT["Dispatcher: normalize, route, check live approval"]
    EVT -->|"description edit: check branch owner and active approval"| DB
    EVT -->|"grant or reuse approval + queue one run transactionally"| DB
    EVT -->|"read-only approval and comment lookup"| API["GitLab provider boundary<br/>REST + Git HTTPS"]
    API -->|"current provider state"| EVT
    DB -->|"run queue"| W["Worker: claim, authorize, select verified branch"]
    W -->|"before linked coding: verify MR and source branch against stored head"| API
    W -->|"fresh ACP session over stdio; permissions set by workflow and approval"| ACP["OpenCode (only V1 agent)"]
    LOGIN["Operator: opencode auth login"] -->|"before first start"| OC[("Worker OpenCode home: config, accounts, session history")]
    ACP <-->|"native OpenCode state"| OC
    REPO["Target repository checkout"] -->|"AGENTS.md and native project skills"| ACP
    ACP -->|"implementation or one feedback reply with optional edits"| W
    W -->|"freeze candidate; run optional check"| CHECK["Separate check user and checkout"]
    CHECK -->|"candidate and passed / failed / not_run"| W
    W -->|"save one publication intent before writes"| DB
    DB -->|"intent, cancellation state and verified branch owner before draft submission"| W
    W -->|"live withdrawal: revoke the observed generation even during manual cancellation"| DB
    W -->|"check required live approval before and after remote preflight"| API
    W -->|"guard each write; confirm any required push before draft or thread reply"| API
    W -->|"unavailable or inconclusive read: keep the marker and retry via the run queue"| DB
    CANCEL["jobs cancel"] --> DB
    DB -->|"poll cancellation; deny new writes after withdrawal"| W
    W -->|"startup / periodic settled recovery"| REC["Worker reconciliation"]
    REC -->|"read-only observation of an armed effect"| API
    API -->|"observed effect or unavailable / unknown"| REC
    REC -->|"verify ownership and record evidence atomically; retain unresolved markers"| DB
```

The implemented path authenticates GitLab webhooks, records deliveries and event
jobs transactionally, routes and checks approval, then queues work for the
worker. The worker owns Git and publication; OpenCode runs in a job-specific
worktree without the GitLab PAT or database credentials. Publication effects
are ordered push, draft, then reply. Each new write passes a final guard for
cancellation, binding, approval, and queue ownership. A submitted request may
still reach GitLab after cancellation; settled recovery only observes an
already-armed effect and records evidence. Autoworker creates draft merge
requests for human review and never merges them.

**Autoworker V1** runs only OpenCode via ACP over stdio. GitLab is the only
production work-item and repository provider.

**Planned for Autoworker V2:** The [draft V2 plan](docs/plans/2026-12-10-autoworker-v2-draft.md#5-acp-agents)
requires both Codex CLI and Claude Code via ACP alongside OpenCode. V2 will
select the agent separately from its model and validate that pairing on the
worker. Neither additional agent is available in V1. GitHub and Azure DevOps
Services adapters are also planned for V2.

Automated tests exercise fakes and controlled responses; they do not establish that the
documented Podman host, UID mappings, filesystem isolation, provider
permissions, or live model execution have been verified.

A fresh implementation with no changes finishes without a publication intent or empty draft. A verified pending branch with no new changes still checks its confirmed head and may be adopted for draft creation only after that check passes or is explicitly `not_run`.

### Review feedback

With a matching feedback workflow, authorized users can comment directly on an
open merge request created and linked by Autoworker. On the linked issue, start
the comment with `@autoworker` followed by whitespace or the end of the comment.
Internal, edited, system and bot notes do not trigger work.

Use the same issue source ID in the feedback binding that the implementation
used to create the link. The dispatcher ignores a different ID with
`WORK_LINK_MISMATCH`, even if both IDs point to the same GitLab project.

One OpenCode session reads the comment, public discussion and checkout. It
answers questions, asks for clarification or makes a requested change and
summarizes it. For example, “Why do we use a loop?” calls for an explanation;
“Please handle empty input here” asks for an edit. `explain` and `fix` are
ordinary words, not commands or permission controls.

`handle_feedback` enables editing only with live implementation approval on
the linked issue. This applies even to questions. Without that approval, or
with a `reply` workflow, the agent can only read and respond. With no diff,
the worker posts the answer directly. With a diff, it runs any configured
check, pushes to the same MR branch and confirms the push before posting the
summary and commit SHA in the original discussion.

Migration 007 removes the old reply template column and its constraint.
Migration 008 adds `jobs.cancel_reason_code` and backfills known cancellation reasons.
Use the [coordinated upgrade procedure](docs/operations/pilot.md#coordinated-runtime-upgrade)
when updating an existing deployment.

See the [V1 implementation plan](docs/plans/2026-12-10-autoworker-v1.md) for configuration, cancellation, and review feedback.

### Execution and cancellation

Autoworker V1 routes authorized GitLab issue and review events to a single
OpenCode ACP worker. Changes go to a bot branch and draft merge request for
human review.

`jobs cancel` requests cancellation for only the named job. An unclaimed waiting
job becomes terminal immediately; a claimed or running job enters
`cancel_requested` while the worker checks runner shutdown and any submitted
publication. `cancelRequestedAt` and `cancelReasonCode` retain the time and
reason of the first cancellation request. `reasonCode` describes the current
state. If the job ends in `needs_attention`, `jobs get` shows both the
original cancellation reason and the problem requiring intervention.

A live check that finds approval withdrawn revokes that generation
even if a compatible configuration activates or the job is manually cancelled
during the read. For coding jobs, the worker checks the issue snapshot used
for the agent prompt and finishes any in-flight approval poll before ending
preparation. Other jobs sharing the approval are cancelled by the withdrawal.
An incompatible binding change cancels jobs affected by that binding. Re-approval
creates a new generation and never reactivates an earlier attempt.
Every write checks local authorization. For approval-dependent pushes, draft
creation and replies, the worker reads the issue before and after checking
remote state. A missing approval or failed read blocks submission even if the
withdrawal webhook has not arrived. A zero-second delay skips waiting, not
authorization. A submitted
request may still reach GitLab after cancellation, so confirmed effects are
recorded and uncertain responses remain fenced for reconciliation.

If a bot push is confirmed but draft merge request creation has not completed,
Autoworker retains the confirmed branch identity. A newly approved implementation
may continue from that branch after verifying its ownership and exact remote
head. Before submitting a draft, the worker verifies the stored branch owner,
target and confirmed push SHA, including after a restart. Autoworker never
automatically overwrites an unexpected branch state. If Git rejects a
non-fast-forward locally, the worker reports a branch conflict without
blocking unrelated jobs for the repository.
Before a new push or draft, the worker checks every open review on the exact bot
source branch in the configured project, regardless of target branch or author.
Any match blocks a push that expects an unused branch or the creation of a new
draft. A pending branch may adopt one verified bot MR. A linked push requires
exactly the recorded MR, with the expected owner, target and head.
Linked reviews also retain the confirmed target branch and head SHA independently
of job history. Each observed linked push advances that evidence only from the
exact previously confirmed SHA. Legacy links without stored evidence stay
unverified; the worker never fills their identity from today's remote branch.
Before linked coding, both the fetched MR ref and the live source branch must
match the stored SHA. The worker rechecks the link and remote state before
pushing. Reply-only work does not advance the stored branch evidence.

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

**Description edits.** To rerun an approved implementation when an authorized
person edits the issue description, opt in on the **same binding** that handles
the initial approval. For example, in `bindings/pilot-implement.yaml`:

```yaml
id: pilot-implement
workflow: implement
onDescriptionChange: true
slots:
  issues: pilot
  target: pilot
```

The option defaults to `false` and requires an `implement` workflow with
`work_item.updated`. All workflow filters still apply. The trigger requires
different previous and current descriptions, an open issue with the live
approval label, and an active approval for this binding. Each edit gets its
own delay and reuses the verified draft MR branch when linked. Adding the
approval label and editing together creates at most one job.

If a separate `/changes/description` filter was meant to update the same MR,
disable that binding and enable the option on the original binding. Keep its
ID and workflow. Moving the filter itself would make the description change
mandatory even for initial approval. Existing standalone filters still work
for unowned branches. A competing winner cannot take over a linked or pending
branch; the dispatcher ignores the edit without trying a lower priority rule.
Simulate both [approval](examples/events/gitlab-issue-opened.json) and
[edit](examples/events/gitlab-issue-description-changed.json) and check that
the same binding wins.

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
your pilot before review and activation. Example IDs match the included
sanitized events. Keep the issue/work-item source role (`issues`) and target
repository role (`target`) mapped explicitly in the binding, even when both
roles point to the same GitLab project.

`model` selects a `provider/model` ID within OpenCode. For example,
`openai/gpt-5.2` still runs OpenCode, not Codex CLI. V1 checks its shape offline;
it has no model-provider list, credential field or availability check during
configuration. ACP must advertise and confirm the requested model at runtime.
An unavailable model fails the run rather than falling back to a default.

See [the full GitLab example](examples/config/), [configuration schemas](schemas/v1/),
and [the authoring skill](.agents/skills/autoworker-config/SKILL.md). Add
feedback handling only when the pilot needs issue or merge-request comments:
reuse the example's full profile and add its feedback workflow and binding.

**Editor help.** Open the application checkout in VS Code with the Red Hat
YAML extension. The [workspace settings](.vscode/settings.json) associate
each file in `examples/config/` with its V1 schema for completion, hover
descriptions and validation.

For a separate configuration checkout, open it as the workspace root and
merge the following into its `.vscode/settings.json`. Adjust `../autoworker`
to the relative path of the application checkout matching your deployment.

```json
{
  "yaml.schemas": {
    "../autoworker/schemas/v1/autoworker.schema.json": "autoworker.yaml",
    "../autoworker/schemas/v1/source.schema.json": "sources/*.yaml",
    "../autoworker/schemas/v1/profile.schema.json": "profiles/*.yaml",
    "../autoworker/schemas/v1/workflow.schema.json": "workflows/*.yaml",
    "../autoworker/schemas/v1/binding.schema.json": "bindings/*.yaml"
  }
}
```

Run `config validate` to check references across files, such as whether a
workflow's profile exists and permits its action.

Put project instructions in `AGENTS.md` and optional skills in the **target
repository**, for example `.agents/skills/code-review/SKILL.md`. OpenCode
discovers `.agents/skills/`, `.claude/skills/` and `.opencode/skills/` at the
checkout root and decides which skills to load. Give each skill a clear
`description`. No skills are required. Profiles contain the model, instructions
and permitted actions; they do not select skills.

The worker uses the same commit for code and skills, including the MR head
for review work. Review changes to instructions and skills accordingly.
Project plugins, MCP servers and runner settings are excluded from discovery.
See [worker isolation](docs/operations/worker-boundaries.md#repository-skills)
and the [upgrade procedure](docs/operations/pilot.md#coordinated-runtime-upgrade).

Attach a project-specific check as `action.check` (an argv array) when the
pilot requires one. If no check is configured, the job reports `not_run`.
`approval.waitSeconds` accepts a non-negative integer, defaults to `30` when
omitted, and accepts `0` for immediate eligibility; zero skips only the delay,
not the live approval checks. Changing the delay affects new jobs, not retries
or already accepted jobs.

The dispatcher and worker images use Node.js 26 and install `autoworker`.
To develop locally with Node.js 26 and Git, run `nvm use` from the repository
root to select the version in `.nvmrc`, then install dependencies with
`npm ci`. `npm run typecheck` checks application and
test TypeScript (`src/**/*.ts` and `tests/**/*.ts`) using `tsconfig.json`.
`npm run build` compiles production TypeScript with `tsconfig.build.json` and
rejects type errors; tests are excluded from production output. It copies the
runtime schemas and database migrations only after compilation succeeds.
`npm test` runs `npm run build` before `vitest run` so CLI tests use the
current code and schemas. The `autoworker` npm script runs the built
`dist/src/cli/main.js`, so run `npm run build` first in a fresh checkout. Then
launch the CLI from the application checkout with
`npm run --silent autoworker -- <command>`. The authoring commands can run
without a database or credentials:

```text
autoworker config validate --config examples/config --output json --non-interactive
autoworker workflow simulate --config examples/config --binding pilot-implement --event examples/events/gitlab-issue-opened.json --output json
```

The CLI accepts global `--config <directory>`, `--output json|text`,
`--non-interactive`, and `--help` (also `-h`). `config validate` accepts
`--revision`; `config diff` accepts `--revision` and `--base-revision`;
`config apply` requires `--revision` and `--expect-revision`;
`workflow simulate` requires `--binding` and `--event` and
accepts `--revision`; `workflow export` requires a full `--revision` SHA and a
workflow ID; `jobs list` accepts `--before`, `jobs get` and `jobs cancel`
require a job ID, and `jobs wait` requires a job ID and whole-number
`--timeout` from 0 through 86400 seconds. A timeout of `0` checks the job once.
An expired wait reports `WAIT_TIMEOUT` and exits with status 3 without
cancelling the job. `doctor` accepts `--revision`.

Pass `--config <config-checkout>` to point configuration commands at the
separate configuration repository. `config validate` and `workflow simulate` read its
working tree unless given `--revision <ref>`. `config diff` compares the YAML
in the working tree with `HEAD`; use `--revision <ref>` for a committed
candidate and `--base-revision <ref|none>` for a different baseline.

**V1 requires manual configuration activation.** Editing YAML, committing or
pushing changes, and running `config validate` do not change the active
configuration. Only a successful [`autoworker config apply`](docs/operations/pilot.md#activate-a-reviewed-config-revision)
activates a reviewed commit. Supply its full SHA and the expected active SHA
(`none` for first activation). If validation fails, the current revision stays active.

In simulation, `requestedBinding` identifies the binding used to select the
source for the sanitized payload. The production router can select a different binding.
`winner` reports the selected workflow's filters, target, action (including
any check command), and approval delay. An
ignored event has `winner: null` and a reason code. Simulation performs no
network, live approval, enqueue, or runner operations; its `liveChecks` field
is always `not_run`.

`workflow export --revision <sha> <workflow-id>` emits a versioned manifest
containing only the workflow and its profile. Restore
each `files` entry at its `path` using its `encoding` and Git `mode`. Add
your own sources and bindings in the destination configuration repository.
Keep credentials out of profiles and skills as well as out of workflow YAML.

## Operate the pilot

**Before first startup**, [log in with OpenCode on the worker](docs/operations/pilot.md#log-in-to-opencode).
Compose and Quadlet reuse the writable `autoworker-opencode` volume across
container replacements. It holds native configuration, accounts and session
history. Jobs start fresh sessions in separate Git worktrees with private
temporary files. Configured checks use a separate user without access to the
OpenCode home. A coding shell runs as the account owner: use one worker only
for projects that can trust each other with that state.

Follow the [Podman deployment and GitLab setup guide](docs/operations/pilot.md)
for startup, secret provisioning, initial `config apply`, runtime diagnostics
and recovery. `autoworker --help` lists the commands. All support `--non-interactive`
and `--output json`; they never prompt. JSON responses use stable IDs and
diagnostic codes. Exit statuses are `0` for success, `1` for failure, `2` for
usage errors, and `3` for an expired `jobs wait` (the job keeps running).
For details on creating and rotating Podman secrets, see
[Prepare persistent inputs and credentials](docs/operations/pilot.md#prepare-persistent-inputs-and-credentials).

## Tests

For the full suite in a fresh checkout, use Node.js 26 and Git as a non-root
user on a supported POSIX host:

```bash
npm ci
npm run test:db
```

`test:db` builds the project and starts one temporary PostgreSQL 19 server
from `embedded-postgres` on a free loopback port. It creates `autoworker_test`
and passes its URL to Vitest, ignoring inherited `AUTOWORKER_TEST_DATABASE_URL`
and `DATABASE_URL` values. A startup failure fails the command. The runner
stops PostgreSQL and removes its temporary files after the run, including on
test failure, SIGINT or SIGTERM. To run a subset, pass a Vitest filter, e.g.
`npm run test:db -- tests/integration/ingress.test.ts`.

CI and sandboxes need the platform-specific optional npm package, permission
to run native child processes, a writable temporary directory and loopback TCP.
No separate database service or container runtime is required. If install
scripts are disabled, the runner recreates missing library symlinks in
`node_modules` and needs write access there.

Run the database-independent suite (including the production build) and
type check with both database environment variables explicitly unset:

```bash
env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test
env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm run typecheck
```

To run just the CLI tests, use
`env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test -- tests/cli`.
The authoring and configuration tests launch the compiled CLI as a separate
process and check exit statuses, JSON on stdout and empty stderr.
Validation and simulation run with Node.js
permissions denying network access, writes and child processes. Diff and
export use temporary local Git repositories. The `jobs wait` tests run the CLI
in Vitest with a mocked database pool and fake timers. They check timeouts
without writes, job completion and invalid arguments without PostgreSQL.

The unit/provider suites use sanitized payloads, the local fake provider, and
controlled HTTP responses. They do not call a live GitLab instance, use real
credentials, or make real model requests. `tests/workflows/routing.test.ts`
compares GitLab and fake-provider routing for approval and unrelated label
additions using the same workflow. `tests/worker/branch.test.ts` routes an
approval and a later description edit through linked branch selection.
`tests/providers/gitlab.test.ts` checks that successful REST reads cannot
mask a failed Git download probe. The fake is available only in tests.
The `tests/integration/review.test.ts` regression suite is also database-independent
and remains active without a test database URL.

The six PostgreSQL-backed test files use the real runtime migrations and
transactions: `tests/integration/ingress.test.ts`,
`tests/integration/approval.test.ts`,
`tests/integration/pending-branch-recovery.test.ts`,
`tests/integration/publication-recovery.test.ts`,
`tests/integration/linked-branch-evidence.test.ts`, and
`tests/integration/work-link-migration.test.ts`. Their suites are skipped only
when `AUTOWORKER_TEST_DATABASE_URL` is unset or empty; skipping does not attempt
a database connection. The original Plan 02 set was four files: ingress,
approval, pending-branch recovery, and publication recovery. Plan 03's
linked-branch-evidence migration added `linked-branch-evidence.test.ts` and
`work-link-migration.test.ts`, bringing the current count to six.

A non-empty `AUTOWORKER_TEST_DATABASE_URL` opts the six PostgreSQL-backed
files in. Malformed or whitespace values, unsupported protocols, unapproved
database names, connection or authentication failures, and lost database
identity or advisory locks fail the tests instead of skipping them.
`DATABASE_URL` is never a fallback. The direct database helper is stricter:
calling it with an unset or empty explicit test URL throws.

To use an existing server instead (for example, to test against the deployment's
PostgreSQL 17), run `npm test` with the explicit URL of a disposable database
named `autoworker_test` or `autoworker_test_<suffix>`:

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
and run the full suite twice without resetting the database. Each `test:db`
invocation creates a fresh cluster, so use `npm test` for this check:

```bash
npm test
npm test
```

When no disposable database is available, run the full suite with both URLs
explicitly unset. The six PostgreSQL-backed files skip at collection; this run
is separate from a real database-backed result:

```bash
env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test
```

The fake ACP process tests rely on POSIX process-group signals. Run them on
Linux (or another compatible POSIX host); they do not launch a real model.

The runner suites cover fake-ACP selection failures and cancellation, shared
home and disposable scratch paths, separate check identity, target-branch
and exact MR-head worktree selection, native skill visibility, isolation and
restoration of project settings, and cleanup/reconciliation decisions.
The worktree suite stubs Git to test HTTP 403 recognition and redaction.
The publication tests verify that this hint survives retries without replaying
the push. The PostgreSQL pending-branch suite covers recovery after an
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
  `Merge Request: Read` and draft/reply `Create`. Every repository needs
  `Code: Download`, including `reply` targets that only read the checkout.
  Grant `Code: Push` for code publication. `doctor` checks Git download for
  repository roles only and makes no writes.

### Run reconciliation

After runtime and pg-boss migrations, start exactly one worker service with
`worker.register(queue)` and its existing worker-owned persistent volume. The
runtime database is bound to that volume's identity. Replace the whole worker
container on restart and remount the same volume; a new empty volume cannot
recover prepared writes. Use a direct PostgreSQL connection or session-affine
pooling and leave connections available alongside the run and repository leases.

At startup the worker acquires and binds its runtime volume, safely removes
only terminal or orphan worktrees, reconciles settled runs through the final
cursor, cleans worktrees again, and only then registers the run consumer.
Schedule `worker.reconcile(queue, cursor)` in the credentialed worker and follow
`nextCursor` until absent, even on pages with no repairs, before calling
`worker.cleanupWorktrees()`. Reconciliation skips live leases and queue claims
that can still be retried. It checks GitLab for effects left by expired or
settled jobs without dispatching more writes. The dispatcher sweeps pending
webhook events independently.

If a push, draft or reply has an uncertain outcome, the worker checks GitLab
without repeating the write. A failed read or a result that is not yet visible
uses the run's remaining pg-boss retries (up to three). The repository stays
blocked until the worker confirms the effect or an operator resolves it.
Cancellation and settled recovery do not schedule more attempts.

A confirmed push without its required draft merge request is incomplete, not
successful: active work may proceed to the draft only while still authorized;
settled recovery never writes. A non-cancelled settled job reports
`PUBLICATION_INCOMPLETE`, while a settled candidate with no confirmed push
reports `PUBLICATION_NOT_DISPATCHED`. If the job settles as `cancelled`,
the publication record still shows the confirmed push without a review.
`PUBLICATION_READ_UNAVAILABLE` means the provider could not be read. A terminal
job requires manual verification; periodic reconciliation skips it.
`PUSH_NOT_CONFIRMED` and `PUBLICATION_RESULT_UNKNOWN` mean a successful
observation did not prove the armed effect. These distinct outcomes retain
their evidence and are never replayed automatically.

If Git reported HTTP 403 during the push and a successful branch read still
cannot confirm the commit, `jobs get <id>` shows `GIT_PUSH_HTTP_403` in
`job.reasonCode` instead of `PUSH_NOT_CONFIRMED`. Check the token's `Code: Push`
permission, bot membership, branch rules and proxy policy. The code does not
prove which permission is missing or whether the ref changed. Verify the
remote branch before any repair.

A `needs_attention` job with an unresolved dispatch retains its publication
record and blocks other runs for the same repository. If a recovered draft
lacks a matching pending owner, the worker keeps the dispatch marker and
does not create a work link. See
[worker boundaries](docs/operations/worker-boundaries.md) for what to inspect
before resolving one. A proven GitLab write rejection is settled against only
the matching in-flight effect, so it no longer fences unrelated jobs; a job
with a confirmed push remains `needs_attention` if a later draft or reply is
rejected. Uncertain responses are never replayed or cleared automatically:
they remain ambiguous and fenced until GitLab state is reconciled. The pilot
guide maps definitive rejection reason codes to credential, permission, and
operation-configuration checks.
