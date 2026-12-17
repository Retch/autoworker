# Worker isolation and publication boundaries

## Linux worker prerequisites

The Fedora 45 worker image pins `@opencode/cli@2.5.1`. Run the trusted worker
as UID 0 **inside a rootless Podman user namespace**, with UID/GID 12001 mapped
for ACP, 12002 for checks and a private container PID namespace. The container
should terminate if its worker entrypoint dies. Do not share the host PID namespace or mount a
container-engine socket.

The trusted worker parent retains `CAP_KILL` so it can signal the ACP process
group across the UID boundary. This capability belongs only to that parent:
ACP runs as UID/GID 12001 and starts through `setpriv`, which clears
supplementary groups and all capability sets, sets `--bounding-set=-all`, and
prevents further privilege gains. The worker sends `SIGTERM`, then `SIGKILL`
if needed. With all default capabilities dropped, the worker allowlist is
`CAP_SETUID`, `CAP_SETGID`, `CAP_SETPCAP`, `CAP_CHOWN`, `CAP_DAC_OVERRIDE`,
`CAP_FOWNER`, and `CAP_KILL`; the non-`KILL` entries support setting UID/GID,
dropping the capability bounding set, and managing worker-owned checkout
files.

Process-group cleanup is best-effort, not a process-tree guarantee: OpenCode
can detach children into another session, beyond the process group's signals.
If signaling or confirming the direct runner's exit fails, cleanup is
unconfirmed; do not swallow `EPERM` or treat the stop as successful. The
runner reports `ACP_CLEANUP_UNCONFIRMED`; the durable job uses
`RUNNER_STOP_UNCONFIRMED`, leaves `runnerStoppedAt` unset, preserves the
checkout, and requires attention. The worker service logs
`WORKER_REPLACEMENT_REQUIRED` and exits so Compose or Quadlet can replace its
container with a fresh PID namespace. Container replacement also terminates
processes left in that container, including detached sessions.

The container shares its filesystem and `/proc` mount. Keep PostgreSQL and
GitLab credentials in the trusted worker environment or worker-only files;
secrets and the Git cache must be inaccessible to both unprivileged UIDs.
The worker constructs each subprocess environment from scratch.

## OpenCode identity and state

The [operator login](pilot.md#log-in-to-opencode) and ACP use the same pinned
binary version, UID/GID 12001 and `HOME=/var/lib/opencode/home`. Leave XDG
overrides unset. The `autoworker-opencode` volume persists global config,
accounts, session history, state and caches. The worker checks that the mount
root is a private directory (`12001:12001`, mode `0700`); it never recursively
changes ownership of native state. The image's root-owned parent directory
allows traversal by group 12001 only. Checks run as 12002 with no extra groups.

Each job starts a new ACP process and `session/new` in its own worktree.
`TMPDIR` and the writable copy of the offline npm seed are job-local. Before
each launch the trusted worker writes `/etc/opencode/opencode.json` on a
container-private tmpfs. Only root can write there. Run one ACP session at a
time; keep this mount empty at startup. OpenCode [system settings and policies](https://opencode.ai/docs/config/#locations)
take precedence over native global and project config. Answer jobs hard-deny
shell and edits. The worker filters project discovery paths as described below.

**One worker is one trust domain.** A coding shell and anything it executes
run as the owner of all OpenCode accounts, config and prior sessions. They can
read or change that state, including what future jobs see. A fresh session,
tool policies and a clean Git diff are not a sandbox for hostile code. Use
dedicated accounts, trusted projects and separate deployments for different
trust domains. Protect backups like credentials; session data may include
source code and issue text.

Autoworker passes no model keys and does not choose a provider from a list.
The [pinned ACP catalog](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/cli-rs/crates/acp/src/config_option.rs)
advertises base model IDs in `model.currentValue` and variants separately in
`effort.currentValue`. Verify Linux confinement and live model access on the
target Fedora deployment during the pilot.

## Repository skills

OpenCode discovers skills in `.agents/skills/`, `.claude/skills/` and
`.opencode/skills/` at the root of the job checkout. `AGENTS.md` remains
available. Use a directory per skill with a `SKILL.md` description and any
supporting files. [OpenCode](https://opencode.ai/docs/skills/) handles
discovery and selection. A project without skills needs no setup.

Treat project instructions as part of the code under review. A review job
uses the fetched MR head, including any changes to its skills. A fresh
checkout on retry can see different skills if the selected commit changes.
Skills do not change tool permissions, approval checks or publication rules.

Before ACP starts, the worker moves the three discovery directories and
root `opencode.json` / `opencode.jsonc` into a worker-only directory. It
exposes only the skill subtrees in worker-owned directories and supplies
empty project config files. Symlinks in skill trees or in place of a
discovery directory fail preparation. Project plugins, agent definitions,
MCP settings and permission overrides stay hidden. The runner also denies
plugins and MCP by policy. Before computing a candidate diff, the worker
restores the original paths so filtering cannot publish deletions.

## Task 7 and Task 8 integration

- Construct `RuntimeQueue` with the same database schema as pg-boss (default
  `pgboss`). The run consumer acquires repository and job session leases, locks
  the active pg-boss row, and claims the application attempt on that same
  connection. Queue expiry does not release the session leases; settlement
  can still record proved effects and runner shutdown. A durable armed effect
  also blocks other claims for its repository if the original worker dies.
  Use a direct PostgreSQL connection or session-affine pooling. Use
  `attempt.ownership` for `RunControl` and attempt-owned transitions, and
  recheck the attempt ID when recording effects or outcomes.
  Do not force-restore active Autoworker jobs through pg-boss administration.
- Use `assertWriteAllowed` for admission, coding context and polling. Use the
  returned `approvedItem` for the coding prompt, including for follow-ups.
  Stopping the monitor cancels its timers and waits for an in-flight approval
  read to settle under the original attempt signal. Commit publication intent
  first, then use `guardedDispatch` for every push, draft creation, and reply.
  A zero-second approval delay changes scheduling only; it never skips the
  live check. For approval-dependent writes, require a positive live read
  before provider preflight and another after it, before arming the write.
  Capture a fresh database `observedAt` before each read and perform the
  provider request outside the transaction. An unavailable read blocks
  submission without revoking the approval. Independent replies need no
  approval read.
- Independent admission without preflight uses the initial locked local check.
  After a positive live read or preflight, rerun `checkLocal` in a final
  transaction, requiring the exact initial revision only if preflight ran.
  A negative first observation skips preflight. Either negative observation
  blocks arming and dispatch. Under the revision, item and job
  locks, verify the attempt and revoke only the original, still-active generation.
  A compatible revision change or manual cancellation during the read does not
  discard the observation. Commit before raising `APPROVAL_REVOKED` or, if
  cancellation won, `RUN_CANCELLED`. Cancel other jobs sharing the approval
  without overwriting an earlier cancellation request's time or reason.
  For an allowed write, reassert the pg-boss claim and abort signal and invoke the prepared callback
  immediately. The callback starts `fetch` or spawns Git synchronously. Do not
  await its response promise inside the final transaction: the queue and
  application row locks release before waiting for the remote response, while
  the repository session lease remains held.
- The final check narrows but cannot eliminate the race between authorization
  and GitLab handling a submitted request. Once the callback is entered, a
  cancellation or withdrawal cannot claim that request was prevented; observe
  and record confirmed effects, and leave an unconfirmed response fenced for
  reconciliation. Job reason codes are fixed diagnostic identifiers only:
  never put note bodies, prompts, credentials, or provider response payloads
  in them.
- For every eligible `handle_feedback` comment, check whether the linked
  implementation has a live approval. Enqueue the matched comment binding as
  `NewJob.bindingId`. With approval, queue `follow_up` with that generation as
  `NewJob.approvalId`; the configured approval delay and cancellation rules
  apply even to questions. Without approval, queue a read-only `reply`.
  A `reply` workflow always queues read-only work and skips this lookup. Use
  `approvalScope` and `findApproval` on the linked implementation binding
  under the item lock, using the accepted event timestamp to reject comments
  older than that approval. Load the runner profile from the accepted comment
  binding. The worker independently checks both bindings and uses the
  implementation binding's label for live approval checks.
- Provider event timestamps are compared with the database activation fence.
  After a binding is invalidated, events with unknown occurrence time cannot
  authorize jobs for it. Keep GitLab and PostgreSQL clocks synchronized.
- The worker uses one ordinary HTTPS Git push per branch update. The
  image-installed, root-owned `pre-push` hook compares the receive-pack
  advertisement with the intended old SHA (or requires a nonexistent ref).
  Git also uses that advertised old SHA in the server-side ref update. A
  fast-forward from an unexpected rewind, or a new ref after an unexpected
  deletion, is therefore rejected. The hook records its own proven
  pre-submission head rejection in a worker-owned file; recovery reports that
  conflict without treating it as an unknown push. For this single-ref push,
  empty hook input means Git omitted the update (local non-fast-forward or
  already up to date). The hook refuses it before submission rather than
  claiming ownership of the remote head. The worktree cannot
  configure or replace the hook.
- For a failed HTTPS push, `workerGit` checks exit status 128 and Git's final
  `fatal: unable to access` line for the configured URL and HTTP 403. It
  discards the raw error and saves only `GIT_PUSH_HTTP_403` in the private
  `push-diagnostic` file beside the hook marker. The hint survives retries on
  the worker volume and is removed with the job directory. Missing, invalid
  or unreadable hints fall back to `PUSH_NOT_CONFIRMED` after an inconclusive
  successful read. A confirmed candidate (including an ancestor of the remote
  head), a proven hook conflict or a failed read always takes precedence.
  The hint never clears `dispatching`, releases the repository or changes
  the retry budget.
- Freeze the candidate before running checks. Launch the configured argv in
  its own process group as UID/GID 12002, without OpenCode state, GitLab PAT,
  or database credentials. After the ACP process exits, erase its job scratch
  before creating a fresh check home and XDG paths.
  Checks run from a clean checkout of the candidate; the old checkout is
  inaccessible to their UID, and changes made by the check are not published.
- An armed write whose response was lost is never replayed just because a read
  finds no effect. Check the authoritative branch, matching bot MR, or
  bot-authored reply marker. If the read fails or cannot confirm the effect,
  keep `dispatching` set and return `retry` while the run has retries left.
  Recheck cancellation after the read: a pending cancellation or settled
  queue job requires immediate settlement instead. Persist anything observed
  even if cancellation is pending. If ownership is verified but the matching MR has a different
  head than the confirmed push, record its IID and observed head,
  report `DRAFT_HEAD_CHANGED`, and leave the MR unlinked. GitLab has no atomic
  operation spanning approval, MR state, note state, and Git ref state.
  State can change between the late preflight and request handling; only the
  Git ref update has an exact old-OID comparison at the server. An unprovable
  submitted result remains `needs_attention` and keeps the repository fenced.
- Separate failures before dispatch from the response to the submitted write.
  A guard or preflight failure is not a provider rejection; it may clear only
  the effect marker armed by that same attempt before dispatch. At the GitLab
  POST boundary, treat HTTP 401 as `AUTHENTICATION_REJECTED` and HTTP 403 as
  `AUTHORIZATION_REJECTED`: GitLab documents 401 for invalid or missing
  authentication and 403 for requests that are not allowed (including
  insufficient scope), so this policy treats those denials as unable to
  authorize the mutation.
  Treat HTTP 400 or 422 as
  `VALIDATION_REJECTED` only for `POST /projects/:id/merge_requests`,
  `POST /projects/:id/{issues,merge_requests}/:iid/notes`, or
  `POST /projects/:id/{issues,merge_requests}/:iid/discussions/:discussion_id/notes`,
  and only when the JSON response passes the worker's narrow field-error
  predicate: `message` is an object whose values are non-empty arrays of
  strings. GitLab documents 400 validation errors with a machine-readable
  `message` field map, describes 422 as unprocessable, and identifies 422
  validation failures in its merge request API; the REST API overview says
  successful POST creation returns 201. This is the basis for treating only
  that narrow combination as a rejected creation. The exact body contract is
  not documented uniformly for these endpoints, and GitLab's API docs do not
  provide a blanket transaction/rollback guarantee for arbitrary 400/422
  responses. A validation-shaped body on another endpoint or an unstructured
  error on an allowlisted endpoint is therefore ambiguous. Field messages
  that indicate an existing resource, duplicate, or conflict also remain
  ambiguous.
  HTTP 409, other 4xx, 5xx, unrecognized gateway responses, timeouts, resets,
  and malformed or otherwise unusable responses remain ambiguous. Do not log
  or persist the provider body. The documented status and endpoint semantics
  are described in GitLab's [REST authentication](https://docs.gitlab.com/api/rest/authentication/),
  [REST troubleshooting](https://docs.gitlab.com/api/rest/troubleshooting/),
  [merge request](https://docs.gitlab.com/api/merge_requests/),
  [notes](https://docs.gitlab.com/api/notes/), and
  [discussion](https://docs.gitlab.com/api/discussions/) APIs.
- Settle a typed rejection in one attempt-owned settlement transaction. Lock
  the job and publication, require the active `intent` and exact matching
  `dispatching` effect, then clear that marker and set the publication to
  `abandoned` while finishing the job. A mismatch or any failed update rolls
  back the whole settlement. Without a confirmed push, the rejection marks
  the job `failed` unless cancellation takes precedence. After a confirmed
  push, the job ends as `needs_attention` even if cancellation was requested.
  Keep confirmed SHAs, review/reply IDs, completed steps, `cancelRequestedAt`
  and `cancelReasonCode`. An ambiguous
  result keeps its marker and `ambiguous` outcome, so unrelated jobs remain
  fenced until reconciliation or authorized repair.
- Pin a checked candidate under a private per-job Git ref and store reply
  content in a worker-owned artifact on the same volume before committing
  intent. If a necessary local artifact cannot be read before dispatch, report
  its absence separately. A stopped attempt with no armed write has no unknown
  remote effect. Report an unconfirmed runner shutdown separately from either.
- Only linked issue comments require a leading `@autoworker` token
  (case-insensitive, followed by whitespace or end of text). Linked open bot
  MRs accept feedback without a mention. The event consumer and worker verify
  the note author and body; edited notes do not grant consent. No keyword,
  including `explain` or `fix`, selects the agent's permissions.
- One fresh ACP session uses the checkout, work item, comment position and
  public thread to answer, request clarification or make a clear requested
  change. Read-only sessions have no edit or shell tools. Previously queued
  `clarify` jobs run read-only; migration 007 removes `reply_template` and its check.
  Recovery resumes a saved publication without starting another session.
- The worker quotes the model reply, suppresses mentions and stages it for
  the original discussion. Without a diff, only the reply is published.
  With edits, the worker appends the candidate SHA and sends the reply only
  after configured checks pass and the push is confirmed. A failed check
  stages no reply. An unconfirmed push blocks the reply during recovery too.

## Worker attempt lifecycle and cleanup

`worker.register()` first acquires and binds the persistent volume and performs
a safe `cleanupWorktrees()` pass that removes only terminal or orphan job
directories. The startup recovery callback then sweeps settled runs through
the final cursor, observes armed publication effects, cleans worktrees again,
and only then registers the queue consumer. Do not start a replacement against
the same volume until the old worker container has exited; its private PID
namespace must be gone before the replacement is allowed to clean files left
by an unconfirmed runner.

For each delivery, `runJob()` verifies the job/attempt identity and reads the
job and publication in the active attempt transaction. A terminal job returns
without loading configuration or invoking the publisher. A cancelled job with
no publication settles as cancelled. Otherwise the worker loads only the job's
accepted configuration revision and resolves its pinned binding. In owned
execution, a saved publication is resumed before worktree preparation; a job
marked `publishing` without an intent settles as
`PUBLICATION_INTENT_MISSING`.

The run handler returns the durable application outcome to the queue adapter.
The adapter alone maps `retry` to a retryable pg-boss failure, `succeeded` and
`cancelled` to completion, and `failed` or `needs_attention` to terminal
dead-letter settlement. A missing/stale queue claim or an unexpected handler
exception remains retryable; queue status mapping does not change the durable
application reason code.

Without a saved intent, the worker checks authorization and runner availability,
removes stale preparation artifacts for that job, and starts the cancellation
and approval monitor. It selects one verified branch and loads context, then
starts ACP only when the action needs an answer or code change. Coding work is
committed and checked before it is eligible for publication. The worker records
at most one publication intent transactionally, after preparation is complete,
and only then resumes publication. Publication recovery owns errors after an
intent exists: database, lease, or provider-read failures must not be
reclassified as preparation failures or cause an external write to be replayed.

Preparation returns either a terminal finish decision or one publication
intent; it never publishes. A fresh implementation with no commit and no
prepared reply finishes as `NO_CHANGES` without an intent or empty draft. A
verified pending branch is different: if ACP makes no change, the configured
check still runs against that exact confirmed SHA. A passing or `not_run` check
can return an adoption intent so publication may create a draft from the
confirmed branch; a failed check returns `CHECK_FAILED` without pinning a
candidate, staging a reply, or creating an intent.

The attempt wrapper applies typed preparation-error mapping and preserves
abort, durable-intent, and `ACP_CLEANUP_UNCONFIRMED` precedence. It removes
final artifacts only after a non-retry terminal outcome is durable, the same
attempt still owns the job, and any started runner has a confirmed stop marker.
An aborted attempt, retry, lost ownership, or uncertain runner stop leaves its
artifacts in place. Unconfirmed cleanup requests worker replacement and does
not mark the runner stopped.

Periodically sweep all pages with `worker.reconcile(queue, cursor)` first, so
settled queue rows and publication effects are reconciled under their leases.
Then call `worker.cleanupWorktrees()`: it removes only terminal or orphaned job
directories under the job lease. Active jobs and pending publication artifacts
survive the sweep. After container replacement has terminated old processes,
the new worker's startup sweep can safely remove files left by the old
instance.

Active publication resumes choose exactly one next effect in order: candidate
push, missing draft for a confirmed push, then an outstanding marked reply.
Settled reconciliation uses the same ordering only to determine completion; it
never invokes a write callback. A candidate with no confirmed push is
`PUBLICATION_NOT_DISPATCHED`; any confirmed push, draft, or reply with a
required later effect on a non-cancelled job remains
`PUBLICATION_INCOMPLETE` and needs attention. If cancellation already won and
the runner stop is known, the job settles as `cancelled` with its first
cancellation reason while its publication record retains the confirmed effect
and missing later effect. Cancellation does not create the draft.

## Source-branch review discovery

Before a new push or draft creation, the worker scans every page of open merge
requests for the exact source branch in the configured target project. The
lookup deliberately does not filter by target branch or author. Fork-originating
and unrelated-project reviews are ignored. Any local match blocks an unlinked
push or new draft with `REVIEW_ALREADY_EXISTS`. Linked work instead requires
exactly the recorded open bot MR. Multiple distinct local matches raise
`REVIEW_BRANCH_CONFLICT` in the adapter: the unlinked write preflight reports
`REVIEW_ALREADY_EXISTS`, while linked verification reports `WORK_LINK_CONFLICT`.

An unlinked pending branch can adopt a review only when branch discovery is
unique and the review author, target branch, project, branch, open state, and
head all match its durable owner. A wrong target or author, an ambiguous
result, or a head mismatch is not confirmation; the pending owner remains
stored and the job needs attention. Provider errors remain errors and are
never interpreted as an empty result.

## Confirmed bot branches awaiting a draft MR

- Migration 005 adds `autoworker.pending_bot_branches`, independent of job and
  publication retention. It records the canonical target repository and bot
  branch, work-item source/project/IID, implementation binding, the approval
  generation that confirmed the push, target branch, confirmed head SHA, and
  the confirming job ID/time. The audit job and approval IDs have no cascading
  foreign keys; deleting an expired job or its publication does not erase the
  branch owner.
- A confirmed first push creates the owner row in the same transaction that
  records `pushed_sha` and the `pushed` step. A later confirmed push advances
  that row only when the owner is unchanged and the stored head equals the
  publication's expected old SHA. Repeated evidence of the identical confirmed
  SHA is idempotent and preserves the confirming job and timestamp. Conflicting
  owners or unexpected old SHAs are not overwritten; the submitted publication
  remains fenced for operator reconciliation.
- Only a newly claimed implementation job can adopt an unlinked pending
  branch. The current binding, work-item identity and target repository
  must match the recorded owner. Its approval must be
  independent of the generation recorded with the previous push; normal queue
  delay, live-label checks, current binding checks, and queue-claim checks still
  apply. A cancelled job is terminal and is never resumed as the adopter.
- Existing `work_links` take precedence, so follow-up work remains on its
  already linked review. For an unlinked owner, the worker verifies the
  repository's current default target, the exact confirmed remote head, and
  any open bot MR's project, author, source branch, target, state, and head. It
  fetches the bot branch and checks the fetched SHA and remote head again before
  making a fresh worktree from that SHA. Provider outages remain retryable;
  a missing branch, changed head, changed target, owner mismatch, or unresolved
  submission stops adoption.
- The new job uses its accepted configuration, profile, credentials and
  work-item context, with skills from the verified pending commit.
  A candidate must have the verified pending SHA as its
  parent. Publication uses the existing ordinary non-forced push and exact
  old-OID hook. A no-change adoption still runs the current configured check
  against the confirmed commit; a failed check prevents draft creation. A
  successful draft is linked only when its head equals the recorded push.
  Before arming a draft, lock and verify the pending owner against the stored
  branch, target and pushed SHA. A mismatch stops submission without setting
  a marker. Repeat the check on confirmation or recovery before comparing the
  MR head. An ownership conflict then keeps the `draft` marker and blocks the
  repository even if the MR head also changed. On success the work link,
  ownership retirement and publication evidence commit together.
- An unsettled publication intent blocks adoption even if its dispatch marker
  is clear: the original attempt may still need reconciliation. Ambiguous
  outcomes and armed dispatches also fence adoption.
- A cancellation or approval withdrawal blocks new writes. If a push had
  already been submitted, recovery may observe and durably record that
  confirmed effect, but it does not create the draft under the cancelled job.
  A later independently approved job may adopt the branch. An ambiguous
  publication is never adopted or replayed; its dispatch marker fences the
  repository until the effect is reconciled or repaired by an authorized
  operator.
- Migration 005 backfills only a unique recorded implementation push with a
  known target, no linked review, and no unresolved dispatch. It does not infer
  ownership from branch names or timestamps. If history is missing, duplicated,
  ambiguous, or lacks a confirmed push/target, do not manufacture a pending
  owner. Inspect the authoritative GitLab branch and MR state and resolve it
  manually; never reset or delete unexpected remote state.

## Linked review branch evidence

Migration 006 adds nullable `target_branch` and `confirmed_sha` to durable work
links. The columns must be both null or both present; targets must be trimmed
and non-empty, and SHA values must be lowercase 40- or 64-character hex. The
migration deliberately does not backfill old links from current GitLab state,
publication history, or branch names.

New review links persist the target and head that were verified when the bot
review was adopted or observed after draft creation. A later confirmed push to
a linked branch advances the stored head in the same transaction as the
publication evidence, conditional on repository, branch, work item, review,
target, and the exact prior SHA. An intent, candidate, reply, provider rejection,
or stale observation cannot advance it. The implementation binding recorded on
the link is retained when feedback jobs publish.

Fresh, pending, and linked jobs use one branch-selection path before loading
their work-item and review context. The durable link is checked first; a bad
link never falls back to fresh or pending ownership. Before linked coding, the
worker checks the unique open bot review against the stored target and SHA,
fetches the MR ref, then checks `refs/heads/<bot-branch>` separately. A stale
MR ref cannot authorize coding on a changed or deleted branch. Immediately
before a linked push it reloads the durable link, verifies the implementation
binding (via the approval for follow-ups), and rechecks the review and remote
branch against the expected previous SHA.

`LINKED_BRANCH_UNVERIFIED` means the legacy link has no confirmed target/head;
`WORK_LINK_CONFLICT` means the durable identity or expected previous head did
not match; `REMOTE_BRANCH_CHANGED` means the remote head differs from the
confirmed one. Do not repair these by copying today's GitLab HEAD into the
database. Independently prove the historical Autoworker push and its target
from authoritative records, or leave the link blocked and use a newly approved
work item. Preserve human commits; never reset or force-push them to make the
stored head match. Reply-only work does not advance linked branch evidence.
Cancelling a job is terminal; reapproval creates new work and never resumes the
cancelled job.

## Internal GitLab notes

- At ingress, inspect note-level `object_attributes.internal` and the legacy
  `confidential` flag. Either positive flag makes the note internal. Ignore
  internal notes before constructing a normalized comment. Store only delivery
  metadata and the ignored reason: do not retain the payload body or enqueue an
  event. Keep authentication, project, system-note, and bot checks in force.
- Treat the GitLab API note visibility as authoritative when an accepted
  comment is loaded. Accept only explicit boolean visibility (`internal` or
  legacy `confidential`); reject notes with no explicit visibility flag or
  malformed supplied flags rather than inferring that the note is public. This
  fails closed: public notes in GitLab responses without either explicit flag
  cannot be processed. Recheck before writing a comment receipt, looking up
  follow-up approval, or enqueueing a job. This catches a public webhook whose
  live API note is internal.
- Discussion history contains public notes only, in their original order.
  Remove internal notes before constructing agent context and before applying
  the twelve-note history limit. Never serialize an unfiltered discussion.
- The worker reloads and authorizes the primary comment before prompt creation.
  Publication preflight reloads it again before a push or reply. An internal
  target blocks the job; it is not eligible for an automated reply. Internal
  bot notes also cannot satisfy reply-marker reconciliation.

## CLI and deployment handoff

- The migration owner applies `migrateRuntime`, including migrations 003–006,
  and configures the pg-boss queues before registering consumers.
  Register `createEventHandler` with `registerEventConsumer`, along with
  `registerFailedEventConsumer`. The dispatcher needs provider read access
  for approval and comment verification.
- Construct `RunWorker` with `RuntimeStore`, `ConfigRepository`,
  `ProviderRegistry` and a worker-owned persistent runtime directory. Mount
  the private OpenCode home separately. Run one worker service with a private,
  root-owned named local volume mounted at the same path on replacement.
  `worker.register(queue)` acquires a process-lifetime Linux `flock` on that
  volume and binds its ID to the runtime database before registering the
  consumer. Keep `/usr/bin/flock` in the worker image. Replace the whole
  container and reuse the volume. Do not copy the volume identity into another
  volume, delete the files used for ownership, or run Compose and Quadlet
  against the same deployment. Leave database connections available alongside
  the run lease.
- Sweep `worker.reconcile(queue, cursor)` through its final page periodically.
  It reads remote state for publications whose queue jobs can no longer be
  claimed and never dispatches new writes. Then call
  `worker.cleanupWorktrees()` to clear settled job directories. Keep pending
  job artifacts across restarts. Stop or restart the container if runner
  cleanup is unconfirmed; only the replacement process should clean its files.
- `jobs cancel` uses the shared cancellation transition for only the named
  job, then reads the job and publication as one snapshot. An unclaimed
  waiting job becomes terminal immediately; a claimed or running job enters
  `cancel_requested` while the worker checks shutdown and publication.
  The shared transition records `cancelRequestedAt` and `cancelReasonCode`
  together on the first request. Settlement and queue recovery preserve both.
  `reasonCode` reports the cancellation reason for `cancel_requested` and
  `cancelled`, or the terminal diagnostic for `needs_attention`.
  Approval withdrawal instead revokes its generation, and an
  incompatible binding change affects jobs under that binding; neither scope
  is merged with manual cancellation. Show cancellation and runner start/stop
  timestamps, check result, completed steps, recorded push and observed MR
  SHAs, review/reply IDs, and any unresolved dispatch separately. Retain
  `needs_attention` records for operator reconciliation. An unresolved
  terminal dispatch is a stop for that repository: verify its effect in
  GitLab before clearing the fence through an authorized administrative
  repair. Do not force-restore its pg-boss job or delete its intent to make
  the queue move.
