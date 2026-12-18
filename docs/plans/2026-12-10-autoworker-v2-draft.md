# Autoworker V2 Plan

> **Status: Draft — non-final.** Review after the V1 GitLab pilot. This draft records the intended scope and open decisions; it is not an approved implementation plan.

**Goal:** Add a multi-user Angular operations interface with project-scoped access, support GitHub and Azure DevOps Services alongside GitLab, and add both Codex CLI and Claude Code as ACP agents alongside OpenCode.

**Baseline:** [Autoworker V1 Implementation Plan](2026-12-10-autoworker-v1.md). V2 builds on the provider contracts, explicit source and target bindings, approval and cancellation rules, PostgreSQL and pg-boss job lifecycle, and OpenCode V2 ACP runner from V1.

## Shared constraints

- YAML in Git remains the configuration source of truth. The CLI, agent skill, and browser use the same schema and validation rules. Draft edits in the browser do not affect the active Git revision.
- Use PATs for GitLab, GitHub and Azure DevOps access. Do not add OAuth to those adapters. Verify incoming webhooks separately from authenticating outgoing provider requests.
- Before first start, use each configured agent's native login on the worker, following V1's [OpenCode pattern](../operations/pilot.md#log-in-to-opencode). Give each agent its own persistent home for accounts, configuration and session history. Keep agent and model credentials out of YAML, the web UI and Autoworker's database. Separate trust domains require separate workers and homes; project roles do not isolate jobs on one worker.
- The new adapters reuse the shared routing, scheduling, approval, cancellation, and publication recovery logic. Their job is to translate provider events and perform authorized provider operations.
- Keep provider credentials on the server. Do not expose secrets, full prompts, or raw provider payloads in the browser.
- Plan one shared Autoworker installation with multiple users and project-scoped roles. Browser identities are separate from provider PATs and webhook actor identities.

## Project configuration and access

Assign configuration to stable internal Autoworker project IDs rather than to individuals. Project IDs are independent of GitLab project IDs, GitHub repository IDs and Azure DevOps project IDs. Keep sources, profiles, workflows and bindings under `projects/<project-id>/`; put reusable definitions in `shared/`. A project can reference its own definitions and approved shared definitions, not another project's private configuration. A shared definition does not grant access to any project's inputs, credentials, or jobs.

Keep project membership and roles in the approved configuration repository. `access.yaml` references stable authenticated user IDs, not emails or display names. Browser accounts and sessions are managed separately from YAML. Browser authentication must not require OAuth.

```yaml
# access.yaml
projects:
  shop:
    members:
      - userId: user-alice
        role: admin
      - userId: user-ben
        role: operator
  billing:
    members:
      - userId: user-ben
        role: viewer
```

| Project role | Permissions within that project |
| --- | --- |
| `viewer` | View permitted jobs, their status, and provider links. |
| `operator` | Viewer permissions, plus rule simulation and cancellation of waiting or running jobs. |
| `admin` | Operator permissions, plus viewing project configuration and preparing YAML drafts for definitions and membership changes. Changes still require the approved Git activation process. |

Use the **currently active** access policy for every user request, including requests about jobs created under older configuration revisions. Running jobs still use their original workflow revision. Derive job ownership from its binding on the server, not from a submitted project ID. The API authorizes lists, direct job and config reads, simulation, cancellation, and exports; Angular reflects those permissions.

For the pilot, restrict direct access to the shared configuration repository to maintainers. Autoworker roles do not restrict what someone can see in a Git clone. Use separate configuration repositories if teams need isolation at the Git level.

## Workstreams

### 1. Multi-user access and project configuration

- [ ] Validate `access.yaml`, project ownership and permitted shared references as part of config activation. Reject cross-project references and role grants for undefined projects. Scope existing V1 jobs to a project through validated bindings before exposing them in the browser.
- [ ] Authenticate users without OAuth and authorize all project operations server-side. Check current membership after config activation, including for previously opened pages and direct requests using a known job ID.
- [ ] Record the authenticated user ID, project ID, job ID, action and timestamp for user-initiated cancellation. Record the actor and old/new revision for configuration activation. Use the same authorization for operation endpoints regardless of whether a client is Angular or the CLI.

**Acceptance:** Two users with different project memberships cannot see each other's jobs or private configuration, even by direct ID, through lists or via exports. A viewer cannot cancel a job. An operator can cancel a job in an authorized project and appears in its audit trail. Removing an operator's membership takes effect on the next request after activating the updated `access.yaml`, without requiring the user to sign out.

### 2. Angular operations interface

- [ ] Start with job search and details: filter by project and status; show the trigger, workflow, approval state, publication steps, and provider links.
- [ ] Add authorized cancellation through the same job controls as the CLI. Show whether the runner stopped before publication or an external effect had already occurred.
- [ ] Add guided webhook setup, delivery diagnostics, YAML draft editing for sources, bindings, profiles and workflows, and event simulation. Show the matched rule, action and target without running an agent.
- [ ] Export drafts in the same versioned YAML format as the CLI. Keep activation tied to an approved Git revision. Use the same backend validation for both interfaces.

**Acceptance:** A project admin can prepare a source and binding in Angular. An operator in that project can simulate a representative event and follow or cancel an actual job. A draft YAML edit has no effect on a subsequent delivery until the revision is activated.

### 3. GitHub adapter

- [ ] Support fine-grained PATs scoped to the intended repositories. Confirm the smallest permissions needed for issue reads, Git operations, pull requests and comments.
- [ ] Verify webhook signatures and normalize issue changes, labels, and new issue or PR comments. Use an issue label for the first approval and revocation path.
- [ ] Publish a draft pull request, reply to review feedback, and push follow-up changes to that same pull request. Confirm discussion context for inline review comments.

**Acceptance:** An issue label starts a draft PR workflow; removing it stops a running write job. A follow-up comment updates the existing PR, and redelivery does not duplicate a write. GitHub Projects board events are a separate scope decision.

### 4. Azure DevOps Services adapter

- [ ] Support an organization-scoped PAT where the organization's policy permits it. Confirm the required Azure Boards and Azure Repos permissions with the pilot organization.
- [ ] Validate Azure DevOps Service Hook deliveries and normalize work-item events and pull request comments. Confirm the approval field and its update events on the actual pilot board.
- [ ] Bind the Azure Boards source to an explicit Azure Repos target in YAML. Create a draft PR in that repository and apply requested follow-up changes in the original review.

**Acceptance:** An approved work item creates a draft PR in the configured repository even when the Azure DevOps project has multiple repositories. Withdrawing approval stops a running write job; review feedback updates the same PR.

### 5. ACP agents

- [ ] Support OpenCode, Codex CLI and Claude Code via ACP over stdio. All three are required for V2. Keep workflow permissions, cancellation, Git operations and publication under worker control.
- [ ] Select the agent and model separately in each profile. Never infer the agent from the model provider. Extend V1's syntax-only configuration check to verify that the intended worker supports the selected agent and that the model is available to that agent. Report an unreachable worker separately from an unsupported agent or unavailable model.
- [ ] Start each attempt with a fresh ACP session, Git worktree and temporary files. Use the selected agent's native login and require model confirmation before prompting. Never silently substitute another agent or model.

**Acceptance:** Run the same workflow with each of the three agents. Verify the selected agent and model, then replace the worker and confirm that each login and prior history survive while the next run uses a new session and worktree. Reject an unsupported agent and a model available only to a different agent. If the model becomes unavailable after validation, fail before prompting.

## Finalize after the V1 pilot

1. Review the V1 contract against real GitHub and Azure DevOps payloads, especially actor identities, approval changes, and threaded comments.
2. Select browser authentication and session management without OAuth. Confirm who can approve membership changes and activate configuration revisions in the pilot.
3. Decide whether GitHub Projects events belong in V2 or a later release.
4. Choose the Azure Boards approval field and verify that the pilot organization allows the necessary PAT.
5. Decide whether Angular only exports YAML or also offers to open a merge or pull request in the configuration repository.

## Release gate

Pass the [ACP agent acceptance criteria](#5-acp-agents) for OpenCode, Codex CLI and Claude Code. Verify that neither YAML exports nor the web UI contain agent or model credentials.

Once a second production adapter is available, switch a compatible workflow from GitLab to that provider by changing only its YAML binding to use preconfigured sources. Verify that equivalent events select the same action and the target specified by each binding.

Run the same end-to-end scenarios on all three providers: approve a work item, publish a reviewable MR or PR, apply a follow-up from a comment, and stop a write job by withdrawing approval. Interrupt a worker after its push and verify that recovery does not create a duplicate review. Confirm that GitLab's V1 behavior and the agent-facing CLI still pass their acceptance scenarios.

Run the browser and API access checks with different project memberships, mixed roles, and a membership revoked while a session is active. Verify that only authorized users see project data and that cancellations are attributable to the authenticated user.
