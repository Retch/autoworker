# Run the Autoworker V1 GitLab pilot

Use a dedicated GitLab project with sanitized issues, a protected default
branch, and known CI. Give the worker bot Developer access only to the project
or projects listed in the configuration. Permit the `autoworker/*` branches
needed for the pilot; protect other branch patterns and require human review
to merge. Configure an explicit target repository and a check command that
can run with the worker image's tooling, if the pilot requires a check.

## Quick startup path

1. Verify the supported host, subordinate UID/GID ranges, and container ID
   mappings in [host and user-namespace requirements](#host-and-user-namespace-requirements).
2. Prepare persistent state and the three distinct named database secrets in
   [persistent inputs and credentials](#prepare-persistent-inputs-and-credentials).
3. [Log in to OpenCode](#log-in-to-opencode) on the worker before first start.
4. Choose exactly one launcher. Start with [Podman Compose](#compose); use
   [Quadlet](#quadlet) as the alternate. Never run both against the same state.
5. Wait for [dispatcher readiness and worker registration](#readiness-and-startup-ownership).
   Launcher dependency ordering does not replace the services' database and
   schema retry loops. `/readyz` can be healthy before configuration is active;
   webhook requests still receive `NO_ACTIVE_REVISION` until activation.
6. Import and activate a reviewed, committed configuration revision using the
   [compare-and-set activation procedure](#activate-a-reviewed-config-revision).
7. Only then [connect GitLab webhooks](#connect-gitlab).

## Host and user-namespace requirements

Use a dedicated, unprivileged Linux account with rootless Podman and
`podman-compose` 1.5.0 or newer. For Quadlet, use cgroup v2 and a Podman
version whose user generator supports `Notify=healthy` and `UserNS=keep-id`.
See [worker boundaries](worker-boundaries.md) for the worker's best-effort
process cleanup behavior.

Before provisioning, inspect the host as the service account:

```bash
uname -r
podman info --format '{{.Host.Security.Rootless}} {{.Host.CgroupsVersion}}'
getsubids "$(id -un)"
getsubids -g "$(id -un)"
podman unshare cat /proc/self/uid_map /proc/self/gid_map
sysctl user.max_user_namespaces
```

Subordinate UID and GID allocations must be large enough to map container IDs
999 (PostgreSQL), 12001 (ACP) and 12002 (checks); a normal 65,536-ID allocation suffices. Start
Podman without `sudo`. Both deployments map the service account to container
UID/GID 0 with `keep-id:uid=0,gid=0`. The worker has a private container PID
namespace and a read-only image root. Do not mount an engine socket or switch
to rootful or privileged operation.

## Prepare persistent inputs and credentials

Run these commands from this application's checkout, as the deployment
account. Keep application source, deployment secrets, and the configuration
checkout separate.

```bash
state="$HOME/.local/share/autoworker"
umask 077
mkdir -p "$state"/{trust,secrets/{dispatcher-gitlab,worker-gitlab,webhooks}}
git init --bare "$state/config.git"
```

Use `git init --bare` only for first setup. The bare repository is mounted
read-only into both services. The activation operator uses that **same**
repository read-write so `refs/autoworker/revisions/<sha>` pins and the Git
objects behind them are immediately visible to both services. Do not replace
the mounted directory, use independent clones, or prune these refs while
the runtime database can refer to them.

Create these three external Podman secrets with distinct single-line
passwords from the deployment secret manager. The `.initial-*` paths below
denote private input files provisioned by that manager. Neither the files nor
secret values go into Git or command arguments:

```bash
podman secret create autoworker-postgres-db "$state/.initial-postgres-password"
podman secret create autoworker-dispatcher-db "$state/.initial-dispatcher-password"
podman secret create autoworker-worker-db "$state/.initial-worker-password"
```

Both launchers and the operator commands mount these secrets under their
original names in `/run/secrets/`. PostgreSQL initializes the non-superuser
`autoworker_dispatcher` and `autoworker_worker` logins from those secrets on its
first start. The dispatcher role owns runtime and pg-boss schema setup and
migrations. It grants the worker only the required runtime table/column access
and pg-boss table, sequence, and function access; the worker cannot create
schemas or change the active revision. Its `UPDATE(singleton)` grant on the
active-revision table is only for PostgreSQL row locking, not the revision
column.
Replacing secret files alone does not rotate passwords stored by PostgreSQL.
Coordinate role password rotation in PostgreSQL with replacing the relevant
Podman secret and recreating containers. On an existing cluster, provision
these roles and ensure the dispatcher role owns both app schemas before
starting the stack; the PostgreSQL init hook does not rerun on an existing
volume.

Install the files below with mode `0600` in the private directories above.
One file holds one secret value; use the precise reference as its basename:

- `trust/gitlab.json`: Deployment-controlled JSON such as
  `{"PILOT_GITLAB_BOT_PAT":"https://gitlab.example.com"}`. Use the actual
  HTTPS base including any GitLab installation subpath. The dispatcher,
  worker and privileged activation command use this same map.
- `secrets/dispatcher-gitlab/PILOT_GITLAB_BOT_PAT`: Read-only GitLab API PAT
  for approval and comment verification; use a reader identity with project
  access and scope such as `read_api`. The filename matches the reference in
  YAML, while the value is distinct from the worker PAT. Dispatcher also
  enforces API reads in its GitLab client and receives no model or worker DB
  credentials.
- `secrets/worker-gitlab/PILOT_GITLAB_BOT_PAT`: PAT of the configured GitLab
  bot, kept out of the ACP subprocess. Classic PATs use `api`. For fine-grained
  PATs, provision `User: Read`, project read, work item and merge request read
  and required create permissions, plus `Code: Download` on every target
  and `Code: Push` for code publication as
  described in the [README](../../README.md#gitlab-pat-trust).
- `secrets/webhooks/PILOT_GITLAB_WEBHOOK`: GitLab project webhook secret.
  Dispatcher verifies it before recording a delivery. Worker does not mount it.

Keep PostgreSQL and GitLab clocks synchronized. Rotate credentials in their
private stores. For file-backed PATs and webhook secrets, atomic file
replacement inside the mounted directories is visible without changing YAML.
Restart the dispatcher and replace the worker when the trusted-origin map
changes; services load that policy at process startup. A new GitLab instance
requires a new reference and a new trust map entry.

## Log in to OpenCode

Before starting **either** launcher, build the worker and run the pinned
OpenCode CLI as the ACP user. Use the same rootless deployment account for all
commands. This one-off container mounts only the named OpenCode home. It needs
outbound access but no running stack, checkout, GitLab PAT or DB secret.

```bash
podman build -t localhost/autoworker-worker:v1 -f containers/worker.Containerfile .

worker_opencode() {
  podman run --rm -it --userns=keep-id:uid=0,gid=0 --user 12001:12001 \
    --read-only --cap-drop=ALL --security-opt no-new-privileges \
    -e HOME=/var/lib/opencode/home \
    -v autoworker-opencode:/var/lib/opencode/home \
    --entrypoint /usr/local/bin/opencode localhost/autoworker-worker:v1 \
    --standalone "$@"
}
worker_opencode auth login openai
worker_opencode auth list
```

Replace `openai` with the integration you need, or omit it to choose
interactively. Use a device/headless method when offered: a browser on your
workstation cannot reach a callback on container loopback. Enter credentials
only in OpenCode's prompts. Repeat for other accounts. Check the listing in
the second container, then use `worker_opencode models` to find the exact
`provider/model` ID for the profile. A listing does not prove generation
access. For rotation or account changes, drain work and stop the worker, use
the same function with `auth logout`, `auth login` or `auth switch`, then
restart it. `--standalone` avoids a shared background service.

Podman creates `autoworker-opencode` on first use. Both launchers mount it
writable at the same path. OpenCode 2.5.1 uses `~/.config/opencode` and
`~/.local/share/opencode` (including `opencode.db` for native credentials
and sessions). Keep the **whole** home, mode `0700`, owned by container
UID/GID `12001:12001`; leave XDG overrides unset. Do not mount your personal
home, edit SQLite, export credentials into YAML or delete volumes on restart.
Treat this state and its backups as secrets. Back it up with all users of the
volume stopped. Autoworker's job retention does not prune native history.
Use one worker per [trust domain](worker-boundaries.md#opencode-identity-and-state).

## Start one stack

Compose and Quadlet are alternative launchers for exactly `postgres`,
`dispatcher`, and `worker`. Compose disables the shared pod so each container
uses the same explicit UID/GID mapping as its Quadlet counterpart. Both
launchers use the same local resource names and state paths. Never start
both stacks against those resources.
PostgreSQL is on the internal `autoworker-private` network with no published
port. Dispatcher and worker also have an egress bridge for GitLab and model
API access. Only the dispatcher publishes a port, on host loopback.

### Compose

From the application's checkout:

```bash
podman-compose up -d
podman-compose ps
podman-compose logs dispatcher worker
```

The command builds the application images when needed. Use
`podman-compose up -d --build` when changing the application images.

### Quadlet

Install the same app images and the user units, then start the worker unit
which pulls in dispatcher and PostgreSQL:

```bash
podman build -t localhost/autoworker-dispatcher:v1 -f containers/dispatcher.Containerfile .
install -m 0644 deploy/postgres-init.sh "$state/postgres-init.sh"
quadlets="${XDG_CONFIG_HOME:-$HOME/.config}/containers/systemd"
install -d "$quadlets"
install -m 0644 deploy/quadlet/* "$quadlets/"
systemctl --user daemon-reload
systemctl --user start autoworker-worker.service
journalctl --user -u autoworker-dispatcher.service -u autoworker-worker.service
```

For boot startup, set `[Install] WantedBy=default.target` in a drop-in for
`autoworker-worker.container`, reload the user generator, and enable user
lingering if your host policy permits it. The shipped units start on demand.

### Readiness and startup ownership

Dispatcher retries the database connection, applies runtime migrations
001–008 under the runtime migration lock, starts pg-boss as its migration owner,
configures the event/dead-letter/run queues, and grants worker access,
including access to the pending bot-branch ownership table. These grants are
established before the dispatcher starts event consumers or binds HTTP.
Migration 005 retains branch identity independently of job and
publication history. It backfills only unique, confirmed implementation pushes
with a known target, no linked review, and no unresolved dispatch. It does not
infer ownership from branch names or timestamps. A recorded push in an intent
publication may be backfilled; adoption remains fenced until that publication
is settled. It reconciles pending inbox deliveries and registers
both event consumers before binding HTTP. `GET /readyz` on `127.0.0.1:8080`
probes the runtime migrations and queue configuration. Readiness can be
healthy before first config activation; webhook POSTs then return
`NO_ACTIVE_REVISION`. The worker retries until the runtime migrations and
required queue policies are visible, then starts pg-boss with migrations and
supervision disabled. Worker readiness does not independently test every
database grant; the dispatcher creates the worker grants during its startup.

Migration 006 stores the verified target branch and confirmed head on each
linked review. Existing links remain with both evidence fields null; migration
does not infer their history from the current GitLab branch or job rows.

Migration 007 drops `jobs.reply_template` and its check, which could reject
implementation and follow-up jobs even when no template was set. Existing
jobs keep their actions and approvals. Queued `reply` and `clarify` jobs
without a prepared publication now use a read-only OpenCode session.

Migration 008 adds `jobs.cancel_reason_code`. It copies known cancellation
reasons from `reason_code` for `cancel_requested` and `cancelled` jobs with
a recorded request time. If an earlier version already replaced the reason
with a terminal diagnostic, `cancelReasonCode` remains null.

### Coordinated runtime upgrade

Pause webhook intake. If upgrading from profile-managed skills, drain pending
deliveries and jobs on the previous version. Move mandatory instructions to
the profile and optional skills to the [target repository](worker-boundaries.md#repository-skills).
Remove `skills` from profiles and retire `skills/catalog.yaml` and
`skills.lock.yaml`. **Activate the cleaned configuration with the previous
version before upgrading**: activation also reads the previous active revision
to check binding compatibility. The new schema rejects `/skills`.
The new worker needs no skill-store mount or `AUTOWORKER_SKILL_STORE`.

Stop the worker before changing versions. Resolve or record every armed
publication, then back up PostgreSQL, the worker runtime and OpenCode volumes
and the config repository together.

When migrating from per-provider key files, install the updated Compose file
or Quadlets (including `autoworker-opencode.volume`). Remove custom
`AUTOWORKER_MODEL_SECRETS` settings and `secrets/models` mounts. Perform the
[native login](#log-in-to-opencode) for every required integration before
restarting the worker. There is no automatic import. Keep existing profile
model IDs if available; retire obsolete keys according to your rotation policy.

Deploy matching dispatcher and worker versions. The
dispatcher is the sole runtime migration owner: start it to apply migrations
001–008 and pg-boss changes, verify `/readyz`, then start the matching worker.
Do not run a second migration owner or start an older worker against the new
schema.

If rollback is required, restore the coordinated backup and reconcile GitLab
branches, reviews, and submitted writes before resuming the old version. Do not
roll back by dropping the new columns in place; their confirmed values may be
the only durable evidence of a published branch head.

At startup the worker locks and binds its runtime volume, performs a safe
worktree cleanup pass for terminal or orphaned jobs, then reconciles settled
queue runs through the final cursor and performs cleanup again before
registering the run consumer. Periodic maintenance also reconciles every page
before cleaning settled worktrees. Worker health requires a registered worker
and readable runtime queues. This confirms worker registration and queue
health, not ACP launch, model access, or successful model execution. ACP launch
and model use are separate from routine health;
the `doctor` diagnostic below can check an isolated ACP handshake,
but cannot prove that the model service accepts generation requests.

## Activate a reviewed config revision

V1 does not automatically load configuration updates. Fetching a new commit
or restarting the services leaves the active revision unchanged. Run
`config apply` explicitly for each update. If the command rejects the
revision, the current configuration stays active.

In the separate authoring checkout, start with [the example](../../examples/config/)
and [authoring skill](../../.agents/skills/autoworker-config/SKILL.md).
Review the diff, target project and actor IDs before committing.
Import the reviewed branch from a local trusted checkout or fetch it into the
service's bare Git repository. The example below imports a local `main`;
set `config_checkout` to that checkout's absolute path:

```bash
git --git-dir="$state/config.git" fetch "$config_checkout" refs/heads/main:refs/heads/main
revision=$(git --git-dir="$state/config.git" rev-parse refs/heads/main)
```

Use this operator command wrapper from the rootless deployment account. It is
an on-demand CLI invocation; it mounts no worker runtime or provider tokens.
Keep the deployment account and this DB-owner invocation privileged.

```bash
aw_admin() {
  podman run --rm --userns=keep-id:uid=0,gid=0 --user 0:0 \
    --cap-drop=ALL --security-opt no-new-privileges --read-only \
    --network autoworker-egress --network autoworker-private --entrypoint /usr/local/bin/autoworker \
    --secret autoworker-dispatcher-db,mode=0400 \
    -e PGHOST=postgres -e PGDATABASE=autoworker -e PGUSER=autoworker_dispatcher \
    -e AUTOWORKER_PG_PASSWORD_FILE=/run/secrets/autoworker-dispatcher-db \
    -e AUTOWORKER_CONFIG_DIR=/config \
    -e AUTOWORKER_GITLAB_TRUST_FILE=/run/autoworker-trust/gitlab.json \
    -v "$state/config.git:/config:rw,z" \
    -v "$state/trust:/run/autoworker-trust:ro,z" \
    localhost/autoworker-dispatcher:v1 "$@"
}
aw_admin config apply --revision "$revision" --expect-revision none --output json
```

Use the full previous active commit SHA as the compare-and-set expectation on
subsequent applies. Roll back only to a previously reviewed committed SHA,
using the same expected-revision check; never activate a working tree. A
conflicting activation reports `ACTIVE_REVISION_CONFLICT`. Activation validates
PAT origin trust, pins the commit, and atomically changes
the pointer and revokes incompatible bindings. Already accepted jobs continue
to reference their original committed revisions, subject to the live
binding/approval fences.

## Connect GitLab

On the host's HTTPS reverse proxy, forward only the intended
`POST /webhooks/<source-id>` routes to `http://127.0.0.1:8080`. Preserve the
exact request body and authentication/ID headers. Restrict ingress to GitLab
where possible and avoid logging webhook credentials or request bodies.
Configure a project webhook such as `https://autoworker.example.net/webhooks/pilot`
with Issue and Comment (Note) events enabled. Match `webhookVerification`:

- `signing-token`: configure a supported signing token (`whsec_…`) and pass
  `webhook-id`, `webhook-timestamp`, and `webhook-signature`.
- `legacy-secret`: configure the webhook secret token and pass
  `X-Gitlab-Token` plus GitLab's delivery ID headers. The example uses this mode.

Keep TLS verification enabled. Set up `agent:ready` as the pilot approval
label or label-backed board column. Only explicitly authorized GitLab user IDs
can authorize jobs. Authenticated withdrawals or closures revoke immediately
in the ingress transaction, even if a run is busy. The worker also checks
live approval before starting approved work and on both sides of the remote
preflight for each approval-dependent write. If either issue read fails,
the worker does not submit the write.

## Diagnose jobs and recover

Use `aw_admin jobs list --output json` and `jobs get <id>` through the same
wrapper. List returns up to 50 job records without publication details; pass
its `nextCursor` as `--before`. `jobs get` returns `{ job, publication }` from
one repeatable-read snapshot; `publication` is null before an intent exists.
Inspect `job.state`, `reasonCode`, `cancelReasonCode`,
`cancelRequestedAt`, `runnerStartedAt`, `runnerStoppedAt`, `completedSteps`,
and `checkResult` (`passed`, `failed`, or `not_run`) separately from the
publication fields `branch`, `target`, `expectedSha`, `candidateSha`,
`pushedSha`, `reviewIid`, `reviewHeadSha`, `replyNoteId`, `dispatching`, and
`outcome`. `dispatching` is `push`, `draft`, `reply`, or null; `outcome` is
`intent`, `confirmed`, `ambiguous`, `conflict`, or `abandoned`. A null
`dispatching` means no effect is currently armed, not that no external write
occurred; a non-null value is a fence, not a cleanup instruction.

`jobs wait <id> --timeout <seconds>` accepts whole seconds from 0 through
86400, returns status 3 if unfinished at the deadline, and does not request
cancellation. `jobs cancel <id>` records cancellation for that job only. An
unclaimed waiting job becomes terminal immediately; a claimed or running job
remains `cancel_requested` while the worker checks runner shutdown and any
submitted publication.
Approval withdrawal revokes a generation; an incompatible binding change
cancels jobs affected by that binding. Re-approval creates a distinct
generation and does not resume a cancelled attempt.

Use `cancelRequestedAt` and `cancelReasonCode` to see when and why cancellation
was first requested. Later requests do not change either field. `reasonCode`
reports the cancellation reason while the job is `cancel_requested` or settles
as `cancelled`. For `needs_attention`, it identifies the problem to investigate.
For example, if the worker cannot confirm shutdown after a manual cancellation,
`jobs get` shows `cancelReasonCode: MANUAL_CANCEL` alongside
`reasonCode: RUNNER_STOP_UNCONFIRMED`.

If a job settles as `cancelled` after a confirmed push but before draft
submission, `jobs get` shows the confirmed `publication.pushedSha`,
no `publication.reviewIid`, and no
armed `publication.dispatching`, with `publication.outcome` set to
`confirmed`; do not infer that the push failed or resume that cancelled job.
A newly authorized implementation may adopt the retained branch only through
the verification and ownership checks below.

For definitive provider rejections, use the reason code to guide correction:

- `PROVIDER_AUTHENTICATION_REJECTED`: check that the worker PAT reference is
  available and that the token is valid for this GitLab instance.
- `PROVIDER_AUTHORIZATION_REJECTED`: check the bot's project membership and
  permissions for the rejected operation.
- `PROVIDER_VALIDATION_REJECTED`: check the configured branch, title, note
  content, and other operation inputs.

These codes describe definitive GitLab API rejections of draft or reply
creation, not a generic Git transport failure. They clear only the matching
rejected effect marker. A confirmed push remains recorded; a rejected draft or
follow-up reply after that push needs attention rather than being reported as a
complete publication. Unknown responses remain ambiguous and keep the
repository fenced. Never clear an unresolved marker without checking the
authoritative GitLab branch, MR, or reply state and using an authorized
administrative repair.

While `publication.dispatching` is set, the worker checks GitLab again if a
read fails or the write is not yet visible. With the full pg-boss retry budget,
the first check can be followed by three more, with backoff delays of 5–10,
10–20 and 20–40 seconds plus queue and processing time. Earlier retries for
the same job reduce that budget. The worker never resubmits the uncertain
write. If the last check is inconclusive, the job enters `needs_attention`
with the marker intact. Cancellation and settled recovery skip further retries.

| Durable evidence or reason | Next action | Operator reason |
| --- | --- | --- |
| `PUBLICATION_NOT_DISPATCHED`; candidate exists but no push is confirmed | Verify the expected branch state and job evidence before authorizing any new attempt. | A settled job cannot start its queued push. |
| `PUBLICATION_INCOMPLETE`; a push, draft, or reply is confirmed but a required later effect is absent | Inspect the recorded SHA, MR IID/head, and reply marker. Continue only through a newly authorized active attempt or an approved repair. | Settled reconciliation records evidence but never performs the missing write; a confirmed push without its draft is not complete. |
| `GIT_PUSH_HTTP_403`; Git reported HTTP 403 and a successful read could not confirm the push | Check the fine-grained PAT's `Code: Push`, bot membership, branch protections and proxy policy. Compare the authoritative bot branch with `publication.candidateSha` in `jobs get <id>`. Keep the repository fenced pending reconciliation; do not repeat the push. | This is an access hint, not a definitive API rejection. `doctor` does not test write access. Without a recognizable, readable hint the same inconclusive read yields `PUSH_NOT_CONFIRMED`. |
| `PUSH_NOT_CONFIRMED`; the armed push has no provable candidate at the remote | Inspect the exact bot branch and expected/candidate SHAs. Keep the repository fenced until the submitted request is reconciled. | A successful read did not prove whether the push took effect. |
| `PUBLICATION_RESULT_UNKNOWN`; an armed draft or reply was not found | Search the authoritative MR or discussion, including the deterministic reply marker, then use an authorized repair if unresolved. | A missing result is not proof that the submitted request was rejected. |
| `PUBLICATION_READ_UNAVAILABLE`; provider observation failed | Restore read access. Compare `jobs get <id>` with the GitLab branch, MR or reply. Keep the marker and use an authorized administrative repair; do not repeat the write. | The job is terminal (`needs_attention`). Periodic reconciliation skips it, and the failed read does not establish whether the write took effect. |
| `REMOTE_BRANCH_CHANGED`; the observed branch/review head differs from its confirmed SHA, or worker-owned pre-push evidence proves the expected ref was rejected | Preserve the remote commit and inspect who changed the branch; do not reset or force-push. | The exact expected head is no longer current, or the Git hook proved the push did not update the remote. |
| `DRAFT_HEAD_CHANGED`; a draft MR was observed at a head other than the confirmed push | Inspect `reviewIid` and `reviewHeadSha`; leave the review unlinked and do not repeat draft creation. | The MR exists, but its head did not match the confirmed push SHA. |
| Matching MR or reply marker found after a lost response | Confirm the observed IID/head or note ID in `jobs get`; do not repeat the write. | Read-only observation is durable confirmation of the already submitted effect. |
| `APPROVAL_LABEL_REMOVED`, `WORK_ITEM_CLOSED`, or `APPROVAL_NOT_LIVE` before a write | Confirm the live item and cancellation fields; start new work only after a new approval generation. | Withdrawal revokes the old generation; re-approval never resumes its job. |
| `BINDING_CHANGED` | Review the active and accepted binding revisions; re-approve only after the binding is compatible. | A disabled, repointed, or otherwise incompatible binding cancels the affected generation. |
| `PENDING_BRANCH_TARGET_CHANGED` or `REMOTE_BRANCH_CHANGED` | Compare the stored target/head with the authoritative repository and branch; preserve any human commit. | Pending-branch adoption requires the same default target and exact confirmed SHA. |
| `LINKED_BRANCH_UNVERIFIED` | Prove historical Autoworker target and head from independent records or leave the review blocked. | A legacy link has no stored branch evidence; today's HEAD cannot establish its history. |
| `RUNNER_STOP_UNCONFIRMED` | Replace the worker container, then inspect the retained checkout and job evidence. | The runner stop was not confirmed; the job has no reliable `runnerStoppedAt` and cleanup is not safe in the old container. |

### Diagnose an ignored description edit

Simulate the original approval and the edit. If different bindings win,
disable the competing description rule and set `onDescriptionChange: true`
on the original implementation binding. Simulation cannot check ownership or
active grants. At dispatch, `IMPLEMENTATION_BINDING_MISMATCH` means the
winning binding or issue source differs from the recorded branch owner.
`NO_ACTIVE_APPROVAL` means the edit cannot reuse a grant. For
`PENDING_BRANCH_REQUIRES_REAPPROVAL`, follow the recovery procedure below;
an edit cannot reauthorize a confirmed push without a draft.

### Recover a confirmed branch without a draft MR

A confirmed bot push can remain without a draft MR after a definitive draft
rejection or cancellation. Autoworker retains its repository, branch, work-item,
implementation-binding, target, approval-generation, confirmed-SHA, and audit
job identity. A newly approved implementation may continue only after the
normal approval delay and live checks succeed, the pending owner matches the
new job, and GitLab still reports the exact confirmed branch head and recorded
default target.

The original publication is incomplete until its required draft is confirmed.
Settled reconciliation may observe and persist the push, but never creates the
draft or any other missing effect. A non-cancelled settled job reports
`PUBLICATION_INCOMPLETE`; a candidate with no confirmed push reports
`PUBLICATION_NOT_DISPATCHED`. For a `cancelled` job, inspect the publication
object for evidence of a confirmed push and a missing review.

- `PENDING_BRANCH_MISSING` means the recorded bot branch is absent. Do not
  recreate it from a name or old checkout.
- `REMOTE_BRANCH_CHANGED` means the remote head no longer equals the confirmed
  head. Preserve the remote commit and investigate; Autoworker will not reset,
  delete, or force-push over it.
- `PENDING_BRANCH_TARGET_CHANGED` means the repository's current default target
  no longer matches the recorded target. Resolve the target transition
  explicitly before any continuation.
- `PENDING_BRANCH_OWNERSHIP_CONFLICT` means stored ownership or an existing
  merge request does not match the repository, work item, implementation
  binding, author, source branch, target, or exact head. Before draft submission,
  an ownership conflict stops the write without setting a marker. If draft recovery
  cannot verify the pending owner, `dispatching: draft` stays set even with
  `outcome: conflict`. Inspect the existing MR and the original push evidence
  before resolving the repository fence; do not submit another draft.
- `PENDING_BRANCH_PUBLICATION_UNRESOLVED` means an earlier publication is still
  unsettled, including an intent with no armed dispatch or an ambiguous write.
  Reconcile its authoritative remote effect before allowing any new job to
  adopt or write to that repository.
- `REVIEW_ALREADY_EXISTS` means an unlinked push or new draft would reuse a
  branch with one or more open local reviews, regardless of target or author.
  A linked push instead requires the unique recorded bot review.
  `REVIEW_BRANCH_CONFLICT` is a provider-level error, not a separate persisted
  job reason.
- `LINKED_BRANCH_UNVERIFIED` means a legacy linked review has no stored
  confirmed target/head. `WORK_LINK_CONFLICT` means the durable linked identity
  or target does not match. `REMOTE_BRANCH_CHANGED` means the current remote or
  review head differs from the exact confirmed SHA. Do not fill missing
  evidence from today's remote HEAD. Independently prove the historical bot
  push and target, or leave it blocked and use a newly approved work item.

For these outcomes, inspect `jobs get <id>`, the durable publication and
completed-step details, and the authoritative GitLab branch/MR. A linked
`work_links` review continues through the normal follow-up path and is not
treated as an unlinked pending branch. A no-change adoption still runs the
current configured check against the confirmed commit; a failed check blocks
draft creation. Cancellation and approval withdrawal stop new writes, while an
already submitted push may still be observed and recorded.

If migration 005 could not backfill an old push because job history was
expired, ownership was duplicated, target history was absent, or a dispatch
was unresolved, do not infer ownership from the branch name or the newest
timestamp. Verify the source item, repository, implementation binding,
independent approval, target, and exact GitLab head from authoritative records.
If any part cannot be proved, leave the branch untouched and use the project's
manual review process; do not delete pending records or clear an ambiguity
marker merely to unblock the queue.

Legacy linked reviews are also left unverified by migration 006. If historical
Autoworker evidence cannot independently prove their target and confirmed head,
preserve the review and branch, keep the old job terminal, and use the project's
manual review process before starting a new approved work item. Human changes
are never reset or force-pushed, and cancellation never resumes the cancelled
job.

Run `doctor` in a fresh worker-image container on the same networks. Stop
the worker first. Use scratch runtime storage, a private system policy mount
and the **same writable OpenCode home**. The probe creates native sessions
and can update OpenCode state. Restart the worker after the diagnostic.

```bash
podman run --rm --userns=keep-id:uid=0,gid=0 --user 0:0 --pid=private \
  --read-only --tmpfs /var/lib/autoworker:rw,exec,nosuid,nodev,mode=0755 \
  --tmpfs /etc/opencode:rw,noexec,nosuid,nodev,mode=0755 \
  --cap-drop=ALL --cap-add=SETUID,SETGID,SETPCAP,CHOWN,DAC_OVERRIDE,FOWNER,KILL \
  --security-opt no-new-privileges \
  --network autoworker-egress --network autoworker-private \
  --entrypoint /usr/local/bin/autoworker --secret autoworker-worker-db,mode=0400 \
  -e PGHOST=postgres -e PGDATABASE=autoworker -e PGUSER=autoworker_worker \
  -e AUTOWORKER_PG_PASSWORD_FILE=/run/secrets/autoworker-worker-db -e AUTOWORKER_CONFIG_DIR=/config \
  -e AUTOWORKER_GITLAB_TRUST_FILE=/run/autoworker-trust/gitlab.json \
  -e AUTOWORKER_GITLAB_SECRETS=/run/autoworker-gitlab \
  -e AUTOWORKER_WEBHOOK_SECRETS=/run/autoworker-webhooks \
  -v "$state/config.git:/config:ro,z" -v "$state/trust:/run/autoworker-trust:ro,z" \
  -v "$state/secrets/worker-gitlab:/run/autoworker-gitlab:ro,z" \
  -v "$state/secrets/webhooks:/run/autoworker-webhooks:ro,z" \
  -v autoworker-opencode:/var/lib/opencode/home \
  localhost/autoworker-worker:v1 doctor --non-interactive --output json
```

`doctor` uses the active configuration unless given `--revision`. It checks
configuration, DB connection, webhook and GitLab secret references, trusted GitLab
read access using the worker PAT, and the isolated ACP handshake and model
selection. It sends no prompt, so it cannot establish that the model service
accepts generation requests. It does not check the dispatcher PAT, actual
webhook delivery, or the GitLab permissions that require writes; inspect
`not_verified` diagnostics. It logs no secret values.

`GITLAB_READ_ACCESS` for `<source>:repository` includes the Git HTTPS
`git-upload-pack` advertisement, even for `reply` workflows. If REST works
but Git returns HTTP 403, check `Code: Download` and proxy access to
`<project>.git/info/refs`. The `workItems` role checks REST only. Reply-only
targets need no draft creation or push permissions.

For `ACP_HOME_NOT_PRIVATE`, verify the named volume, owner and mode. For
`ACP_AUTH_REQUIRED` or `ACP_MODEL_NOT_AVAILABLE`, check `worker_opencode auth list`
and `worker_opencode models` with the worker stopped. Refresh the login or
correct the profile. V1 does not check the model catalog during configuration;
the runner requires ACP to confirm the selection before prompting.

Keep the same rootless account and both `autoworker-opencode` and
`autoworker-runtime` when replacing the whole worker container. Do not copy
the runtime identity file to another volume.
The database compares the volume identity at startup; a process-lifetime
`flock` prevents workers from using the same volume concurrently. Use direct
PostgreSQL or a session-affine pool and reserve connections for the job and
repository leases, independent polling, and both pg-boss instances.

The worker calls `reconcile(queue, cursor)` on startup and each sweep, through
the final cursor even when a page repairs nothing, then cleans worktrees.
Reconciliation can observe and record a remote effect; it never replays an
ambiguous write. The dispatcher periodically reconciles pending events and
removes expired history. Defaults are 60 seconds between sweeps, seven days
for pending and terminal pg-boss data, seven days for terminal-delivery
deduplication and 30 days for resolved job history. To override them, add
positive integer seconds to the service's environment:
`AUTOWORKER_SWEEP_SECONDS` (both, maximum 86400), and
`AUTOWORKER_QUEUE_PENDING_SECONDS`, `AUTOWORKER_QUEUE_TERMINAL_SECONDS`,
`AUTOWORKER_DELIVERY_DEDUP_SECONDS`, `AUTOWORKER_JOB_HISTORY_SECONDS`
(dispatcher). Pending raw payloads are scrubbed at terminal processing.
`needs_attention` and work links survive routine history cleanup.

An unconfirmed runner stop forces the whole worker container to exit within
35 seconds, even if its queue and database have already closed. The deadline
also covers teardown failures during a signal-driven shutdown. The service
restarts the worker with a fresh container PID namespace. If the failure
persists, pause intake, inspect the rootless host and volume, and replace the
container using the same mounts. In Compose use
`podman-compose up -d --no-deps --force-recreate worker`; in Quadlet use
`systemctl --user restart autoworker-worker.service`. An unresolved publication
fences the repository. Inspect its durable record and the authoritative
GitLab branch, MR or reply before any authorized administrative repair.
Do not delete the intent or force-restore its pg-boss job. See
[worker boundaries](worker-boundaries.md) for the failure cases.

## Stop and retain state

Disable the GitLab webhook or pause the proxy route before a planned shutdown.
`podman-compose down` stops and removes the services; do not pass `-v`.
For Quadlet, stop `autoworker-worker.service`,
`autoworker-dispatcher.service`, and `autoworker-postgres.service` with
`systemctl --user stop`. Back up PostgreSQL, the runtime volume and the config
Git repository with its pins together. Treat the runtime
volume as sensitive: it contains repository data and pending artifacts. Delete
these only when intentionally retiring the pilot and after resolving pending
publication records.
