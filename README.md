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
  revisions. Webhook verification itself needs only the configured webhook
  secret; the dispatcher event consumer also needs trusted provider read
  access for approvals and comment verification.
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

A `needs_attention` job with an unresolved dispatch retains its publication
record and blocks other runs for the same repository. See
[worker boundaries](docs/operations/worker-boundaries.md) for what to inspect
before resolving one.
