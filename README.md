# autoworker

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

- **Task 9 CLI:** Construct `GitLabTokenTrust` from deployment-controlled data
  and pass it to `ConfigRepository.applyRevision`, including on first
  activation. The CLI needs the map to apply a revision; it only needs PAT
  values when running provider access probes. A missing map or unmatched
  source prevents activation.
- **Task 10 worker:** Construct the registry with
  `createProviderRegistry({ trust, readSecret })`. The client checks the map
  before looking up or sending the PAT, including for previously accepted
  revisions. The dispatcher can use `createProviderRegistry()` for webhook
  verification without bot PAT access. Task 6's Git integration must scope its
  credential helper to the returned remote URL and disable redirects.
- **GitLab permissions:** Use `api` for a classic PAT. Fine-grained PATs need
  `User: Read` for `GET /user` so Autoworker can verify the configured bot.
  Also grant the project-scoped permissions needed by the configured workflow:
  `Project: Read`, `Work Item: Read` and issue-reply `Create`,
  `Merge Request: Read` and draft/reply `Create`, and `Code: Download` and
  `Push` for Git. Read-only diagnostics cannot prove write permissions.

### Run reconciliation

After runtime and pg-boss migrations, register the coding worker with
`registerRunConsumer(store, handle)`. The consumer holds a PostgreSQL session
lease until the handler and its cancellation cleanup return. Size the runtime
pool to leave connections available for state writes while the lease is held,
and connect directly to PostgreSQL or through session pooling. The worker must
honor the supplied abort signal and record publication intent before writing.

Task 10 should schedule `reconcileRuns(store, cursor)` on the dispatcher after
queue setup and periodically thereafter. Follow `nextCursor` until absent,
even on pages with no repairs, and restart from the beginning next time. The
sweep skips live leases and created, retrying, or active pg-boss jobs. Missing
or terminal queue records settle stranded runtime jobs. Publication intent
and confirmed effects remain available when a job moves to `needs_attention`;
ordinary history retention excludes that state until it is resolved.
