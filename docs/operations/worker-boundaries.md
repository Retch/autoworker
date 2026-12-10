# Worker isolation and publication boundaries

## Linux worker prerequisites

The Fedora 45 worker image pins `@opencode/cli@2.5.1`. Run the trusted worker
as UID 0 **inside a rootless Podman user namespace**, with UID/GID 12001 mapped
for ACP and a private container PID namespace. The container should terminate
if its worker entrypoint dies. Do not share the host PID namespace or mount a
container-engine socket.

The trusted supervisor needs Linux 5.3 or later for `pidfd_open`, and
`CAP_SYS_ADMIN` **inside the container's user namespace** for
`unshare(CLONE_NEWPID)`. The host's namespace policy and the worker's OCI
seccomp profile must allow that call and `pidfd_open`. The trusted process also
needs the normal capabilities for setting UID/GID, dropping the capability
bounding set (`CAP_SETPCAP`), and managing worker-owned checkout files. Keep
seccomp enabled; if the host or runtime disallows nested PID namespaces, the
runner fails rather than falling back to process-group cleanup. Compose and
Quadlet need to meet these prerequisites when wired in Task 10.

`containers/agent-supervisor.c` forks a trusted PID 1 into a fresh namespace.
It closes the worker's stop pipe before launching `setpriv`, which clears
supplementary groups and all capability sets, prevents further privilege gains,
and runs `npx` as UID/GID 12001. OpenCode and its descendants can call `setsid`
and `setpgid`. In the pinned source, the private server calls `setsid` in
[`crates/service/src/spawn.rs`](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/cli-rs/crates/service/src/spawn.rs#L108-L133).
Linux [kills all namespace members on PID 1 exit](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html).
On cancellation the worker sends ACP `session/cancel`, then closes the stop
pipe. The outer supervisor kills and reaps namespace PID 1; the worker waits
up to three seconds for confirmation. On unconfirmed cleanup, preserve the
checkout and stop launching further ACP runs in that worker process.

The nested namespace shares the container's filesystem and `/proc` mount. Keep
PostgreSQL and GitLab credentials in the trusted worker environment or
worker-only files; secrets and the Git cache must be inaccessible to UID 12001.
Pass only the selected model's credential to ACP and allow its bare provider
ID in both `provider.use` and `integration.use`. The [pinned ACP catalog](https://github.com/anomalyco/opencode/blob/d98c6c183c72d0f9aa66108721b2a27c04936df2/packages/cli-rs/crates/acp/src/config_option.rs)
advertises base model IDs in `model.currentValue` and variants separately in
`effort.currentValue`. Rootless support, confinement, and behavior of the
pinned package are pending runtime verification.

## Task 7 and Task 8 integration

- Construct `RuntimeQueue` with the same database schema as pg-boss (default
  `pgboss`). The run consumer takes the session advisory lease, locks the active
  pg-boss row, and claims the application attempt on that same database
  connection. Use a direct PostgreSQL connection or session-affine pooling for
  that lease. Use `attempt.ownership` for `RunControl` and for attempt-owned
  publication state transitions. Recheck the attempt ID while updating rows.
  Do not force-restore active Autoworker jobs through pg-boss administration.
- Use `assertWriteAllowed` for admission and polling. Commit publication intent
  first, then use `guardedDispatch` for every push, draft creation, and reply.
  Prepare remote refs, Git credentials, and request data before entering the
  callback. The callback must start `fetch` or spawn Git synchronously before
  its first `await`. The guard holds the queue claim, active configuration,
  item, and job locks through that call and releases them before waiting for
  the remote response. The GitLab mutation adapter requires this dispatch
  callback. A submitted request can outlive cancellation or connection loss;
  reconcile from committed intent before retrying.
- For a review fix, enqueue the matched comment binding as `NewJob.bindingId`
  and pass the live implementation generation as `NewJob.approvalId`. Use
  `approvalScope` and `findApproval` on the linked implementation binding
  under the item lock, using the accepted event timestamp to reject comments
  older than that approval. Load the runner profile from the accepted comment
  binding. The worker independently checks both bindings and uses the
  implementation binding's label for live approval checks.
- Provider event timestamps are compared with the database activation fence.
  After a binding is invalidated, events with unknown occurrence time cannot
  authorize jobs for it. Keep GitLab and PostgreSQL clocks synchronized.
