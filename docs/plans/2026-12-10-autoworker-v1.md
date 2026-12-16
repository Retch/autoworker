# Autoworker V1 Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` for inline implementation, or `superpowers:subagent-driven-development` if explicitly authorized. Follow the task checklists in order.

**Goal:** Deliver a GitLab pilot that turns an explicitly approved work item into a draft merge request, handles review feedback, and stops when approval is withdrawn.

**Architecture:** Three persistent rootless Podman containers run PostgreSQL, the Fastify `dispatcher`, and a Fedora 45 Node.js `worker`. The dispatcher and worker exchange jobs through PostgreSQL and pg-boss on the private Podman network. The worker starts OpenCode V2 as an ACP subprocess in a job-specific Git worktree and owns authorization and publication.

**Tech stack:** Node.js 26 LTS, TypeScript, Fastify, PostgreSQL, pg-boss, JSON Schema and Ajv, rootless Podman, `podman-compose`, Fedora 45 for the worker image, and OpenCode V2 via `npx` and ACP over stdio. Provide Podman Quadlet files as an alternate startup path. Use Vitest for automated tests.

**Spec:** The scope, behavior, data contracts, and acceptance criteria below are the V1 design specification.

## Global constraints

- Write all project artifacts, commands' user-facing messages, configuration examples, and documentation in English.
- GitLab is the only production provider in V1. Exercise the shared contract with a local fake provider. GitHub and Azure DevOps Services are V2 providers.
- Support classic GitLab PATs and fine-grained GitLab PATs. Use token authentication for provider integrations; do not implement OAuth.
- Use a single OpenCode V2 ACP runner in V1. Install a pinned `@opencode/cli` version in the Fedora 45 worker image and invoke it with `npx`. Use a local fake ACP process in automated tests; do not require or test Codex.
- The primary startup command is `podman-compose up -d` on Linux. It starts exactly `postgres`, `dispatcher`, and `worker`. Quadlets support the same stack as an alternative. No per-job containers, container engine socket, or Docker installation are required.
- YAML tracked in Git is the only source of configuration. The CLI validates and activates committed revisions. Do not build a REST configuration surface or an Angular app in V1.
- Profiles can reference local, GitHub-hosted, or skills.sh-listed skills. Resolve remote skills before activation and pin their exact content in a committed YAML lock file. Jobs and retries never follow an upstream branch or tag at runtime.
- Keep PostgreSQL limited to the active configuration revision, delivery deduplication, queue and job state, approval versions, and publication references. Retain raw payloads only until event processing reaches a terminal state. Keep repository content, credentials, full prompts, and full agent transcripts out of PostgreSQL.
- Configure the approval delay per workflow with `approval.waitSeconds`. It defaults to 30 seconds; `0` makes the job immediately eligible without bypassing approval checks. Label withdrawal cancels work; an in-flight publication request may already have reached GitLab. Preserve and report confirmed external effects.
- Publish only to a configured target repository and bot branch. Create a draft MR for human review and never merge it from Autoworker.

## V1 behavior

- **Work item:** Start when an authorized person creates an open issue with `agent:ready` or adds that label to an open issue. A move into a label-backed GitLab board column is covered by the label change. Reordering within a column is not an approval event. A separate configured rule can react to relevant edits, such as a changed description; unrelated edits do not create work.
- **Review and mentions:** Accept authorized public comments on a linked, open bot MR and comments starting with `@autoworker` on its linked issue. Ignore system notes, bot comments and edits. One OpenCode session interprets the comment in context, answers questions, asks for clarification or makes a requested change and summarizes it. Words such as `explain` and `fix` express intent, not permissions. Only `handle_feedback` with live implementation approval allows edits; otherwise the agent can only answer. Post the reply in the original discussion after confirming any required push.
- **Internal notes:** Ignore internal GitLab notes on issues and merge requests before workflow normalization. Authoritative API reads must reject internal targets before receipts, approval lookup, job enqueue, prompt construction, and publication; internal notes never enter discussion history or reply-marker reconciliation. Fail closed when visibility is missing or malformed rather than inferring that a note is public; consequently, public notes in GitLab responses without either explicit visibility flag cannot be processed. Public notes with explicit visibility remain eligible, including in a discussion that also contains internal notes.
- **Withdrawal:** Removing the approval label, closing the issue, or disabling or repointing the binding revokes the existing authorization. Reopening or re-adding the label must never resurrect the old job. A newly authorized run gets a new approval generation and its own delay. Answers that do not change code can still be given when otherwise authorized.
- **Scheduling:** Set `notBefore` when an approval-dependent job is enqueued, using the delay in its configuration revision. Retries do not restart the approval delay, and later changes to `approval.waitSeconds` affect new jobs only. Clear authenticated revocations are recorded immediately, outside the coding queue.
- **Publication:** Use a stable bot branch per source issue and target repository. Check the current MR and branch before updating. If a human moved the branch, stop and report a conflict; do not force-push. If there is no diff, report the outcome without creating an empty MR. Record test results as passed, failed, or not run. For the pilot, a failed configured check blocks push; a source with no configured check explicitly reports `not_run`.
- **Cancellation visibility:** Distinguish cancellation requested, runner stopped, and publication already observed. The CLI reports confirmed steps, links to GitLab, and an ambiguous publication outcome without claiming success.
- **Profile skills:** Put required skill instructions into the ACP prompt. Make optional skills available for OpenCode to load on demand. A skill does not grant extra tool or publication permissions. These job skills are separate from the `autoworker-config` authoring skill used to operate Autoworker.
- **Pilot defaults:** One active coding job per worker and one writer per target repository, a 20-minute coding deadline, a 30-second queue heartbeat, and a 30-minute queue expiry. Poll for persisted cancellation every two seconds while a runner is active. Recheck live approval at start and before every write, and every 30 seconds during an approval-dependent run. These are pilot defaults, not guarantees about webhook delivery or queue recovery time.

## Configuration and trust boundaries

| YAML location | Required decisions |
| --- | --- |
| `autoworker.yaml` | `schemaVersion: 1`, runner with `transport: acp-stdio`, `command: npx` and arguments for the pinned OpenCode V2 package, and configurable pilot limits. |
| `sources/<id>.yaml` | Stable `id`, `provider: gitlab`, trusted `baseUrl`, numeric `projectId`, `webhookSecretRef`, `botTokenRef`, and policy identifying the bot and authorized actors by provider user ID. |
| `profiles/<id>.yaml` | Stable `id`, model reference, instructions, permitted actions, and optional `skills.required` and `skills.optional` lists of skill IDs. V1 profiles share the central runner. |
| `workflows/<id>.yaml` | Stable `id`, event filters, profile reference, named source and target slots, approval rule with optional `approval.waitSeconds` (non-negative integer, default `30`), and typed action. |
| `bindings/<id>.yaml` | Stable `id`, workflow reference, and mapping from slots to source IDs. GitLab usually uses one source for both slots; the target repository is always explicit. |
| `skills/catalog.yaml` | Map stable skill IDs to either `source: local` with a config-repo-relative `path`, `source: github` with `repository`, `path` and `ref`, or `source: skills.sh` with `url` and `ref`. A remote `ref` is a Git tag, full commit SHA, or `latest`. |
| `skills.lock.yaml` | Committed lock entries for remote skills: original source and requested ref, canonical repository and skill directory, resolved commit SHA, and SHA-256 hash of the skill bundle. Local skills are pinned by the configuration commit. |

Store named secret references, not embedded values, in Git. Give the dispatcher the webhook verification secret and its PostgreSQL credentials. Give the trusted worker process the PAT and its PostgreSQL credentials; keep both out of reach of the ACP user. Use `api` for a classic PAT. For a fine-grained PAT, scope it to the target project and document `Project: Read`, `Work Item: Read` and `Create` when issues receive replies, `Merge Request: Read` and `Create`, and `Code: Download` and `Push`. Confirm the exact permissions against the endpoints used. Fine-grained PATs are generally available from GitLab 19.2; support classic PATs for older installations. Never retry with a broader credential or put a token in a clone URL, checkout, or ACP subprocess environment.

Resolve the API origin and repository from the committed binding, never from an event URL. Source IDs namespace work items, deliveries and actors. Repository serialization uses the canonical provider instance and repository ID so two bindings for the same repository cannot bypass the limit. Secret values may rotate without changing YAML.

For a remote skill, `latest` means the tip of the upstream repository's default branch **when the lock is refreshed**, not when a job runs. Refreshing `skills.lock.yaml` creates a reviewable diff; activation only changes after the new Git revision is committed and applied. Stage verified skill bundles outside PostgreSQL and outside the task checkout. Keep each bundle available while jobs still reference it.

## Implementation layout

- `src/config/`, `schemas/v1/`: YAML parsing, schema validation, reference resolution and revision activation.
- `src/skills/`: skill catalog validation, remote resolution, content locking and preparation of job bundles.
- `src/providers/`: provider-neutral contracts and a GitLab implementation; test adapters live under `tests/`.
- `src/webhooks/`, `src/db/`, `src/queue/`, `db/migrations/`: webhook acceptance, minimal durable state, and pg-boss scheduling.
- `src/workflows/`, `src/worker/`: routing, approval, job execution, recovery and publication.
- `src/runner/`: Git worktree creation and cleanup, ACP subprocess launch and stdio transport.
- `containers/`, `deploy/quadlet/`, `compose.yaml`: Podman Containerfiles, alternate Quadlet units, and the primary three-service stack.
- `src/cli/`, `.agents/skills/autoworker-config/`, `examples/config/`: non-interactive CLI, authoring skill and validated examples.

## Review focus

1. A signed event for the wrong project is rejected and creates no queue entry (Task 3).
2. Brief withdrawal and re-approval invalidate the old generation even if the old runner returns after the new approval (Task 4).
3. A delayed or missing revocation event cannot authorize publication against a live ticket that no longer has the approval label (Tasks 4 and 7).
4. A worker dies after a remote write but before recording success; recovery neither duplicates the MR nor overwrites a human commit (Task 7).
5. A YAML edit silently broadens access or routes a queued write to a different project; activation and publication reject the unsafe transition (Tasks 1 and 4).
6. Upstream updates a `latest` skill or the target checkout contains a same-named skill; the job uses the exact approved content, or fails explicitly if it cannot be prepared (Tasks 5 and 6).
7. Cancel a stuck ACP process and its descendants without stopping the worker; verify that the next job gets a clean worktree and that the ACP user cannot read worker secrets (Tasks 6 and 10).
8. Internal GitLab notes on issues and merge requests never trigger work, enter agent context, or receive replies, including notes written by authorized users. Verify ingress redaction, authoritative API checks after a public webhook, mixed public/internal discussions, reply-marker handling, queued-job revalidation, and final publication preflight.

## Task 1: Versioned configuration and repository foundation

**Files:** `package.json`, `package-lock.json`, `tsconfig.json`, `src/config/schema.ts`, `src/config/resolve.ts`, `src/config/revisions.ts`, `schemas/v1/{autoworker,source,profile,workflow,binding}.schema.json`, `tests/config/config.test.ts`.

**Contracts:** `loadConfig(revision: string): Promise<ConfigSnapshot>` reads a reachable committed Git revision. `validateConfig(snapshot: ConfigSnapshot): ConfigDiagnostic[]` returns stable error codes, file paths and field paths. `resolveBinding(snapshot: ConfigSnapshot, bindingId: string): ResolvedBinding` resolves both endpoint roles. Activation takes a revision pointer store, tested with a local substitute here and backed by PostgreSQL in Task 3; it stores only the commit SHA after complete validation.

- [ ] Bootstrap a locked Node.js 26 TypeScript project. Set `npm test` to `vitest run` and provide `npm run typecheck`.
- [ ] Write `rejects_duplicate_keys_unknown_fields_and_inline_credentials`, `reports_unknown_source_at_binding_slot`, `rejects_duplicate_ids_and_unsupported_schema_versions`, `validates_non_negative_integer_wait_seconds`, and `keeps_previous_revision_when_activation_fails`. Assert that `0` is valid, negative and fractional values are rejected, and an omitted delay defaults to `30`. Assert missing source diagnostic `SOURCE_NOT_FOUND`; a rejected activation must not change the active revision.
- [ ] Run `npm test -- tests/config/config.test.ts` and confirm the tests fail for missing behavior.
- [ ] Parse YAML before schema validation and reject duplicate YAML keys, unknown properties and unsupported versions. Validate references, required provider capabilities and runnable actions across the whole snapshot. Keep the revision pointer update atomic and require the expected active SHA on apply (`none` for first activation) so simultaneous changes do not silently overwrite each other. Keep activated revisions reachable in Git while jobs reference them; fail visibly rather than using a newer revision if an old one cannot be loaded.
- [ ] Rerun the focused tests and type checking; verify the valid configuration resolves `workItems` and `repository` independently. Commit this task after review during implementation.

## Task 2: Provider contract and GitLab adapter

**Files:** `src/providers/{contracts,registry}.ts`, `src/providers/gitlab/{webhook,client,adapter}.ts`, `tests/providers/{gitlab,gitlab-internal-notes}.test.ts`, `tests/support/fake-provider.ts`.

**Contracts:** `WorkItemProvider` exposes `verifyDelivery`, `normalizeEvent` and `loadWorkItem`. `ReviewProvider` exposes `loadReview`, `findOpenReviewByBranch`, `createDraftReview` and `findOrReplyToThread`. Shared `NormalizedEvent` variants include `work_item.created`, `work_item.updated`, `work_item.closed`, `work_item.comment.created` and `review.comment.created`; carry actor, stable provider refs, and fields needed for policy. Unknown or unsupported event actions produce an ignored outcome.

- [ ] Write `normalizes_label_change_and_review_comment`, `handles_inline_thread_and_issue_mention`, `rejects_wrong_project_despite_valid_signature`, and `authenticates_with_either_pat_type_without_using_payload_urls`. Use recorded or sanitized representative GitLab fixtures and verify the actual HTTP headers, paths and HTTPS Git credential handoff.
- [ ] Run `npm test -- tests/providers/gitlab.test.ts` and confirm the expected failures.
- [ ] Implement GitLab request verification against the raw body: documented signing-token verification when configured, or the legacy secret header for older installations. Keep verification mode explicit. Normalize issue actions and new notes, keep source-specific data available for configured filters, and resolve an inline note to the correct discussion on read. Use the same PAT path for classic and fine-grained credentials, respecting token failures; never fall back to another token. Validate provider identity and permissions using the configured source and target.
- [ ] Rerun the tests. Confirm the local fake provider implements the same contracts independently of GitLab payload shapes. Commit after review.

## Task 3: Durable ingress and pg-boss

**Files:** `db/migrations/001_runtime.sql`, `src/db/{migrate,store}.ts`, `src/queue/pg-boss.ts`, `src/webhooks/{server,accept}.ts`, `tests/integration/ingress.test.ts`.

**Contracts:** `acceptDelivery(input: RawDelivery): Promise<Acceptance>` verifies and stores a delivery. `enqueueEvent(tx, deliveryId)` and `enqueueRun(tx, jobId, notBefore, repositoryKey)` create jobs in the caller's PostgreSQL transaction. Queue payloads carry only `deliveryId` or `jobId`.

- [ ] Write `deduplicates_redelivery_by_source_and_delivery_id`, `acknowledges_only_after_delivery_and_queue_commit`, `rejects_invalid_auth_and_wrong_project_before_enqueue`, and `drops_raw_payload_after_terminal_event_processing`. A simulated enqueue failure must leave neither an accepted delivery nor a job.
- [ ] Start a dedicated PostgreSQL test database; run `npm test -- tests/integration/ingress.test.ts` and confirm the expected failures.
- [ ] Add the delivery, job, approval, publication, and active revision records. Persist the accepted revision on the delivery and carry it into the job. Keep stable issue, target repository, branch and review references so a later comment can locate the original work. Verify `POST /webhooks/:sourceId` before acceptance, then write the inbox record and enqueue via pg-boss using the same transaction. Use a database uniqueness constraint for delivery deduplication. Retain only the delivery metadata after processing; make deduplication and compact history retention explicit in deployment settings. The dispatcher and worker share `postgres:5432` on the private Podman network; only the dispatcher exposes a webhook port. Register a pg-boss consumer for coding jobs with `localConcurrency: 1` and `groupConcurrency: 1` by target repository. Process events separately so revocations are never queued behind coding.
- [ ] Rerun the tests against PostgreSQL. Verify the queue has a delayed start, heartbeat, expiry and bounded retry policy. Commit after review.

## Task 4: Routing, approval generations and cancellation

**Files:** `src/workflows/{filters,route,approval}.ts`, `src/worker/control.ts`, `tests/integration/approval.test.ts`, `tests/workflows/routing.test.ts`.

**Contracts:** `routeEvent(snapshot, event): RoutingDecision` gives a deterministic rule, profile, action and target or an ignored reason. `applyRevocation(tx, observation)` invalidates the affected approval generation. `assertWriteAllowed(input: WriteGuardInput): Promise<WritePermit>` verifies the current attempt, approval generation, current binding identity and live provider state.

- [ ] Write `uses_default_custom_and_zero_approval_delays`, `preserves_scheduled_delay_after_config_activation`, `does_not_start_after_label_removed_at_five_seconds`, `cancels_running_generation_on_withdrawal`, `rejects_late_result_after_reapproval`, `does_not_enqueue_from_stale_add_when_live_label_is_absent`, `revokes_pending_write_if_binding_is_disabled_or_repointed`, and `routes_the_same_workflow_with_gitlab_and_fake_provider`. With an injected clock, assert `30_000` ms for the default, `60_000` ms for a `60`-second override, and immediate eligibility with live approval checked for `0`.
- [ ] Run `npm test -- tests/integration/approval.test.ts tests/workflows/routing.test.ts` and confirm the expected failures.
- [ ] Route by normalized events with equality, existence, contains and added-value filters; allow explicit raw payload paths for provider-specific conditions. Require explicit priority and a stable tie break; select at most one write action. Verify actor identity before routing, and ignore bot and system events. Re-read GitLab before accepting an approval and serialize approval updates per item. Store clear, authenticated revocations before acknowledgement, independently of the coding queue. On contradictory delivery order, invalidate affected old runs and reconcile against live state; a delayed event must not reuse a revoked generation.
- [ ] Persist `notBefore` with the job and pass it to pg-boss as `startAfter`. Calculate it from the resolved workflow's delay when accepting a new approval. Keep it unchanged across retries and config activations; a fresh approval generation gets a new value.
- [ ] Implement cancellation polling and live-state checks. A revoked or closed item cancels writes for that generation; a failed provider check blocks the next write until revalidated. `jobs cancel` affects only the named job. Cancel unclaimed waiting jobs immediately; mark active attempts `cancel_requested` during shutdown and publication reconciliation. Never apply a delayed negative read to a newer approval. An entirely missed remove-and-readd transition cannot be reconstructed from current label state alone; cover immediate revocation events and live reconciliation in the pilot.
- [x] Store the first cancellation reason and request time together. Migration 008 adds `jobs.cancel_reason_code` and backfills known causes only. Expose `cancelReasonCode` and `cancelRequestedAt` alongside `reasonCode` so `needs_attention` can report a terminal diagnostic without losing the cancellation cause.
- [ ] Rerun the tests, including a late result from an old job after a newer approval and a compatible workflow switching providers through YAML binding alone. Commit after review.

## Task 5: Resolve and lock profile skills

**Files:** `schemas/v1/{profile,skill-catalog,skill-lock}.schema.json`, `src/config/{resolve,revisions}.ts`, `src/skills/{catalog,resolver,lock,bundle}.ts`, `examples/config/skills/`, `tests/skills/skills.test.ts`.

**Contracts:** `resolveSkillLock(catalog: SkillCatalog, previousLock: SkillLock, options: SkillLockOptions): Promise<SkillLock>` returns the lock proposal without changing the active revision. `prepareProfileSkills(snapshot: ConfigSnapshot, profileId: string): Promise<PreparedSkills>` returns ordered required instructions, optional skill directories, and the resolved skill identities for that revision.

- [ ] Write `resolves_local_github_and_skills_sh_sources`, `preserves_locked_latest_until_explicit_refresh`, `retry_uses_original_skill_after_new_revision_is_activated`, and `rejects_unknown_skill_missing_lock_and_bundle_hash_mismatch`. Use a local Git fixture or a stubbed remote resolver, with different content at two commits. Assert that refreshing the lock alone does not affect the active revision, that old and new jobs get the expected content after activation, and that retries perform no remote skill fetch.
- [ ] Run `npm test -- tests/skills/skills.test.ts` and confirm the expected failures.
- [ ] Validate unique catalog IDs, profile references and readable `SKILL.md` entries. Reject IDs listed as both required and optional. Resolve local paths within the committed config checkout. Resolve GitHub and skills.sh references to a single canonical repository and skill directory; fail explicitly if the selected skill is missing or ambiguous. Resolve tags and `latest` to a full commit SHA and hash the skill directory, including its supporting files in a stable path order. Reject bundle paths or links that escape the skill directory. Fetch and inspect files without executing bundled code.
- [ ] Validate the lock against the catalog and verify and stage each referenced remote bundle before activating the revision. Reuse verified bundles by hash on persistent runtime storage. Prepare jobs and retries exclusively from the committed local directories and staged locked bundles; if a bundle is unavailable or changed, report a configuration or preparation error instead of fetching a newer version.
- [ ] Rerun the focused tests; verify that two profiles can select different skill sets without selecting a different runner. Commit after review.

## Task 6: OpenCode V2 ACP runner

**Files:** `src/runner/{contracts,acp-stdio,process,worktree}.ts`, `containers/worker.Containerfile`, `tests/support/fake-acp.mjs`, `tests/runner/{acp,worktree}.test.ts`.

**Contracts:** `prepareWorktree(repository: RepositoryRef, baseSha: string, jobId: string): Promise<JobWorktree>` creates a detached worktree that can be removed after the attempt. `runAgent(request: AgentRequest, signal: AbortSignal): Promise<AgentResult>` consumes its path and `PreparedSkills`, and returns output and a completion reason. The worker inspects the Git diff and runs configured checks before publication.

- [ ] Write `initializes_starts_session_and_collects_prompt_updates`, `reports_auth_or_permission_request_without_interactive_wait`, `sends_cancel_then_stops_child_process_group`, `does_not_treat_stderr_as_protocol_traffic`, `sends_required_skills_and_stages_only_selected_optional_skills`, `checks_out_target_or_mr_head_as_requested`, and `removes_worktree_after_cancel_and_recovers_stale_worktree`. The fake ACP process must exercise stdio and spawn a descendant in the cancellation case. Check that the prompt includes required skill instructions in profile order and excludes optional skill bodies, that checkout skills cannot shadow managed skills, and that the next job starts after cancellation.
- [ ] Run `npm test -- tests/runner/acp.test.ts tests/runner/worktree.test.ts` and confirm the expected failures.
- [ ] Maintain a worker-owned repository cache per canonical target. For fresh work, start at the target head. For linked coding, verify the unique open bot MR, fetched MR ref and live source branch against the stored target and confirmed SHA before starting ACP. For an unlinked pending branch, verify ownership and the exact head under a new approval. Give the ACP user write access to its detached worktree, not the shared Git configuration, hooks, or worker state. Let the worker inspect, stage, commit, and publish changes. Remove the worktree on completion or cancellation and reconcile abandoned worktrees on restart after recovering any pending publication.
- [ ] Build `containers/worker.Containerfile` from `registry.fedoraproject.org/fedora:45`. Install Node.js 26 and the pinned OpenCode V2 package, and prewarm the npm cache at build time for the account running OpenCode. In the persistent worker container, spawn `npx --yes --package=@opencode/cli@<pinned-v2-version> -- opencode acp` as a child without a shell. Set its process working directory and ACP `session/new` working directory to the job worktree. Exchange newline-delimited JSON-RPC over stdin/stdout; keep stderr separate. Implement initialization, `session/new`, `session/prompt`, updates and `session/cancel`. Report missing model authentication or unsupported permission requests as explicit errors.
- [ ] Launch the ACP child as an unprivileged user distinct from the trusted worker. Pass only the required model credentials and job environment; verify the child cannot read database or GitLab credentials, including through shared repository metadata. Use a process group for best-effort cancellation; if the direct runner does not exit, preserve its checkout and replace the worker container. Document that detached descendants may escape process-group signals. Use the pilot limit of one active coding job per worker and the documented [worker prerequisites](../operations/worker-boundaries.md).
- [ ] Include required instructions in the ACP prompt and expose the selected skill bundles and supporting files from a trusted read-only directory. Use OpenCode's skill discovery for optional skills. Ensure an identically named skill in the target checkout cannot replace a managed skill; reject the job if the configured discovery setup cannot guarantee that. The runner receives no remote skill-fetch credentials.
- [ ] Rerun the fake tests and run a real OpenCode V2 handshake and model smoke check from a worktree in the Fedora 45 worker image. Record the pinned version and smoke result during implementation. Commit after review.

## Task 7: Publish safely and recover after an interrupted write

**Files:** `src/worker/{run,branch,pending-branch,prepare,publish,git}.ts`, `src/db/publication.ts`, `tests/integration/{pending-branch-recovery,linked-branch-evidence,work-link-migration}.test.ts`, `tests/worker/publication-rejections.test.ts`.

**Contracts:** `runJob(jobId: string, attempt: AttemptRef): Promise<JobOutcome>` orchestrates a single attempt. `resumePublication(jobId: string, attempt: AttemptRef): Promise<PublicationResult>` resumes from recorded intent. States include `waiting`, `running`, `publishing`, `succeeded`, `cancel_requested`, `cancelled`, `failed`, and `needs_attention`; retain reason and completed steps separately.

- [ ] Write `no_diff_creates_no_review`, `failed_check_blocks_push`, `lost_response_after_mr_creation_does_not_duplicate_mr`, `worker_killed_after_push_recovers_one_draft_mr`, `stale_attempt_cannot_publish_new_effect`, `changed_remote_head_is_not_overwritten`, and `cancel_after_push_reports_push_without_creating_mr`. Simulate failures after external effects but before database writes; use a child worker process for the interruption case.
- [ ] Run `npm test -- tests/integration/pending-branch-recovery.test.ts tests/integration/linked-branch-evidence.test.ts tests/integration/work-link-migration.test.ts tests/worker/publication-rejections.test.ts` with the dedicated test database configured.
- [ ] Record publication intent before side effects: stable bot branch, target, expected head, candidate SHA, MR identifier and deterministic reply marker where applicable. Keep prepared artifacts in bounded persistent worker storage outside PostgreSQL. Discover open MRs across all pages by local source branch without filtering by target or author. Reject any match for an unlinked push or new draft; require one verified bot MR for linked work or MR adoption.
- [ ] Persist pending ownership after a confirmed push (migration 005). Lock and verify the owner against the pushed SHA before arming a draft and again before comparing the observed MR head. An ownership conflict prevents submission or preserves an existing dispatch marker. Link the draft, retire ownership and clear the marker atomically. Migration 006 stores `target_branch` and `confirmed_sha` on work links. Never infer missing evidence from live state. Advance the head only on confirmation of a push from the exact stored SHA with matching identity.
- [ ] Use `guardedDispatch` for each push, draft and reply. For approval-dependent writes, read live approval before and after remote preflight, with a fresh observation time for each read. Arm only after both pass. Recheck the attempt, binding, applicable approval generation, queue claim and cancellation before submitting. Use a non-forced push with an exact old-OID check. Observe armed effects before starting new writes; settled recovery only observes. Record effects completed despite cancellation. Retain the marker and enter `needs_attention` for unresolved writes once observation retries are exhausted.
- [ ] Rerun the publication tests including the forced restart and one-MR assertions. Commit after review.

## Task 8: Review feedback and mentions

**Approach:** Use one fresh ACP session per feedback attempt. Keyword routing misses context; a separate read-only classifier would require a second session for edits. Accept that even a question can run with editing tools when approved. Autoworker selects capabilities, owns Git and publishes based on the actual diff.

- [x] In `tests/workflows/{review,internal-notes}.test.ts`, cover issue mention boundaries, ordinary MR comments, `explain` with approval and `fix` without it. Preserve duplicate, visibility, actor and link checks. Run `env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test -- tests/workflows` and confirm the old routing fails.
- [x] In `src/workflows/review.ts`, remove intent classification. Queue `follow_up` only with the linked implementation approval and `handle_feedback`, otherwise `reply`. Remove obsolete template writes in `src/db/store.ts`; keep existing queued clarifications read-only. Rerun the workflow tests.
- [x] Register migration 007 to remove `jobs.reply_template` and its check so implementation and follow-up jobs can be inserted without templates. Add a PostgreSQL regression case for approved review questions in `tests/integration/approval.test.ts`.
- [x] In `tests/integration/review.test.ts`, cover a single run, a question with no diff, a contextual clarification, a read-only change request and a checked change with a safely quoted summary. Run `env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test -- tests/integration/review.test.ts` and confirm the old templates fail.
- [x] Update `taskPrompt` in `src/worker/context.ts` and `prepareRun` in `src/worker/prepare.ts`. Use the latest MR checkout, issue, public thread and diff position. Stage a bounded, quoted model reply for both modes. With no candidate, reply directly. With a candidate, require configured checks and a confirmed push before the reply. Reuse publication recovery and duplicate protection. Rerun the worker tests.
- [x] Update the README diagram and `docs/operations/worker-boundaries.md`. Verify with `npm run typecheck`, `npm run build`, `env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test` and `git diff --check`.

## Task 9: Agent-first CLI, skill and examples

**Files:** `src/cli/{main,config,skills,simulate,jobs,doctor}.ts`, `.agents/skills/autoworker-config/SKILL.md`, `examples/config/`, `README.md`, `tests/cli/cli.test.ts`, `tests/cli/authoring.test.ts`.

**Commands:** `autoworker config validate`, `config diff`, `config apply --revision <sha> --expect-revision <sha>`, `skills lock [--update]`, `workflow simulate --binding <id> --event <file>`, `workflow export --revision <sha> <workflow-id>`, `jobs list`, `jobs get <id>`, `jobs wait <id> --timeout <seconds>`, `jobs cancel <id>`, and `doctor`. Support `--output json` and `--non-interactive`. Use stable IDs and diagnostics in machine output. An expired wait does not cancel the underlying job.

- [ ] Write `invalid_binding_returns_machine_readable_path`, `simulation_never_starts_runner_or_writes_to_provider`, `export_excludes_credentials_and_local_bindings`, `export_includes_referenced_skill_dependencies`, `skills_lock_refresh_does_not_activate`, `wait_timeout_leaves_job_running`, and `example_configuration_validates_against_shipped_schemas`. Test the authoring scenario with a deliberately incorrect source reference and without activating any config.
- [ ] Run `npm test -- tests/cli/cli.test.ts tests/cli/authoring.test.ts` and confirm the expected failures.
- [ ] Implement CLI commands reusing existing config, skill and job services. `skills lock` resolves new or changed entries; `--update` also refreshes unchanged movable refs, then writes a reviewable lock file without activation. Export only the workflow and referenced profiles, catalog and lock entries, and any local skill directories they require. Reuse the production validator for simulation and examples; report matched rules, resolved target, effective approval delay and skill IDs without starting a job. Keep activation separate, privileged, and pinned to a committed revision. `doctor` checks readable configuration, required secret references, database connectivity, provider read access and the configured ACP launch without printing secret values. Provide explicit diagnostics for operations that cannot be checked without writes.
- [ ] Create one portable Agent Skills-format skill under `.agents/skills/` and link it from the README and `AGENTS.md` during implementation. It explains how to select examples, reuse IDs, correct validation errors, simulate an event, and present a diff for review. Point to schemas rather than copying all fields. Exercise the authoring scenario before and after the skill against the same criteria; run any agent-based trial only through an authorized execution method.
- [ ] Rerun all CLI tests and validate the shipped examples. Confirm a fresh consumer can prepare a GitLab test binding from the README and skill without using REST or triggering work. Commit after review.

## Task 10: Podman deployment and GitLab pilot

**Files:** `compose.yaml`, `containers/dispatcher.Containerfile`, `deploy/quadlet/`, `docs/operations/pilot.md`, `tests/integration/pilot.test.ts`.

**Inputs:** A Linux host with rootless Podman and `podman-compose`, a supported GitLab installation, a dedicated test project, a user with Developer access, PAT and webhook secret references, and a working OpenCode model credential. The pilot uses sanitized test data and a known CI configuration.

- [ ] Add deployment smoke checks for the three expected services, database and queue readiness, secret isolation in the worker, and persistent state. Assert that an active job does not add a Podman container. Run `npm test -- tests/integration/pilot.test.ts` and confirm the expected failures before wiring the deployment.
- [ ] Make `podman-compose up -d` build or start `postgres`, `dispatcher`, and `worker`. Use persistent Podman volumes for PostgreSQL and worker runtime data, and a private service network. Gate webhook readiness on database and queue migrations, make migration ownership explicit, and retry database connections at startup. Expose only the dispatcher to GitLab. Document secrets, webhook setup, initial config activation, retention, worker restart behavior, and cleanup. Keep writes limited to the test project and bot branches.
- [ ] Ship equivalent Quadlets for the same three services, network, volumes, and credential boundaries. Smoke-test them separately from Compose; do not start both stacks against the same state concurrently.
- [ ] On a host without Docker, run `podman-compose up -d` and verify exactly the three services are healthy. Run the full `npm test` suite and `npm run typecheck`. Run the following pilot checks on supported GitLab and record outcomes without credentials:
  - Move a work item into the label-backed board column and back within five seconds: no OpenCode prompt, push or MR.
  - Start a run in a Fedora 45 worker worktree, remove approval while OpenCode is working, and confirm the ACP process and its descendants stop without stopping the worker. Verify worktree cleanup, then re-add approval and confirm one new run starts after its configured delay.
  - Verify the default `30`-second delay, an explicit `60`-second delay, and immediate eligibility with `approval.waitSeconds: 0`. In all cases a withdrawn approval prevents publication.
  - With a fine-grained PAT, create one draft MR, answer a question and push a correction to the same MR. Repeat the provider smoke checks with a classic PAT. A fine-grained token missing `Code: Push` must fail explicitly.
  - Run a profile with one local required skill and one remote optional skill. Change the remote skill upstream and verify that the active revision and a retry still receive the original bundle. Refresh and activate the lock and verify that a new job receives the updated bundle.
  - Redeliver an accepted webhook and interrupt the worker just after push. Recovery creates or discovers exactly one draft MR and leaves accurate publication state.
  - Change the remote MR branch between checkout and publication. Autoworker preserves the human commit and reports a conflict.
  - Create internal notes on an issue and an MR, including one by an authorized user. Confirm ingress stores no note body and queues nothing; confirm an internal note found after a public webhook blocks receipts, approval lookup, agent context, and publication. In a mixed discussion, public notes remain ordered and eligible, while internal originals and reply markers receive no automated response.
- [ ] Keep live acceptance pending when credentials or a suitable GitLab instance are unavailable; automated tests do not substitute for that result. Commit deployment work after review.

## V2 boundary

V2 adds an Angular operations interface and real GitHub and Azure DevOps Services adapters. Use repository-bound fine-grained PATs for GitHub and organization-scoped PATs for Azure DevOps where allowed by organizational policy. Implement provider-specific webhook verification, read and publish operations, and live integration tests. Support GitHub issue labels first; treat organization-level GitHub Projects board events as a separate feature. Bind Azure Boards work-item sources to explicitly selected Azure Repos repositories.

Angular can read and diagnose jobs, request cancellation, preview routing, and prepare YAML changes for export or review. Activation still uses the approved Git revision. The interface does not add a competing configuration store. Run the V1 approval, interruption and review scenarios through the same job engine for each supported provider before claiming V2 support.

## References for implementation

- [pg-boss transaction adapters](https://pgboss.io/api/adapters), [job options](https://pgboss.io/api/jobs), [worker concurrency](https://pgboss.io/api/workers), and [queue heartbeats](https://pgboss.io/api/queues)
- [OpenCode V2 ACP](https://opencode.ai/docs/cli/acp/), [ACP initialization](https://agentclientprotocol.com/protocol/initialization), and [prompt turns and cancellation](https://agentclientprotocol.com/protocol/prompt-turn)
- [GitLab webhook events](https://docs.gitlab.com/user/project/integrations/webhook_events/), [GitLab webhook verification](https://docs.gitlab.com/user/project/integrations/webhooks/#signing-tokens), [fine-grained REST permissions](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_rest/) and [Git permissions](https://docs.gitlab.com/auth/tokens/fine_grained_access_tokens_other/)
- [Agent Skills specification](https://agentskills.io/specification)
- [OpenCode V2 skill discovery and permissions](https://opencode.ai/docs/skills) and [skills.sh documentation](https://skills.sh/docs)
- [podman-compose](https://github.com/containers/podman-compose) and [Podman Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html)
