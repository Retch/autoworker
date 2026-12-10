# autoworker

## V1 architecture (planned)

```mermaid
flowchart LR
    GL["GitLab"] -->|Webhook| D["Dispatcher"]
    D --> Q["Job queue (pg-boss)"]
    Q --> W["Worker"]
    W -->|ACP| A["OpenCode"]
    W -->|Draft MR| GL
```

OpenCode edits a job-specific Git worktree. The worker checks approval and publishes the draft merge request for human review.

See the [V1 implementation plan](docs/plans/2026-12-10-autoworker-v1.md) for configuration, cancellation, and review feedback.
