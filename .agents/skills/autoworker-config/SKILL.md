---
name: autoworker-config
description: Author and review Autoworker V1 GitLab configuration in Git. Use for workflow, profile, source and binding changes and offline simulations.
---

# Author Autoworker configuration

1. Start with the issue-only five-file path in the [README](../../../README.md)
   and `examples/config/`: `implement` handles approved issues without
   feedback. Add the example feedback profile/workflow/binding only
   when issue or merge-request comments are in scope. Read the relevant
   documents in `schemas/v1/` before adding fields. For description reruns,
   set `onDescriptionChange: true` on the original implementation binding
   (default off). Its workflow must accept `work_item.updated`; all filters
   still apply. Remove a competing edit-only binding rather than moving its
   `/changes/description` filter onto the approval workflow.
2. Keep the runner pinned to `@opencode/cli@2.5.1`. Reuse IDs and match
   filenames to IDs. Map both the work-item (`issues`) and repository
   (`target`) slots explicitly, even when both use one GitLab project. Verify
   the GitLab origin, project, bot, and authorized actor IDs with the operator.
   Store only references for GitLab secrets; never commit values or the trusted
   PAT origin map. Set `profile.model` to an OpenCode `provider/model` ID.
   V1 checks its syntax only. Authentication belongs to the operator's
   [worker-local OpenCode login](../../../docs/operations/pilot.md#log-in-to-opencode);
   never add model credentials or references to YAML.
3. Keep mandatory instructions in the profile. Do not add a `skills` field.
   OpenCode discovers optional skills in the target repository's
   `.agents/skills/`, `.claude/skills/` and `.opencode/skills/` directories.
   Configuration validation and simulation do not inspect that repository.
4. Make/edit files in the separate configuration checkout. Run CLI commands
   from the application checkout, passing `--config <config-checkout>`; paths
   such as the sanitized event file are relative to that application checkout.
   `config validate` checks the working tree by default. Use:

   ```bash
   npm run --silent autoworker -- config validate --config <config-checkout> --output json --non-interactive
   ```

   Use each diagnostic's `file` and JSON Pointer `fieldPath`. For
   `SOURCE_NOT_FOUND`, inspect the binding's `/slots/...` path and map it to an
   existing `sources/<id>.yaml`.
5. Simulate a sanitized GitLab event from the application checkout:

   ```bash
   npm run --silent autoworker -- workflow simulate --config <config-checkout> --binding <binding-id> --event examples/events/gitlab-issue-opened.json --output json --non-interactive
   ```

   Adapt the payload to the intended project and actor. Check
   `requestedBinding`, then verify the `winner`'s binding, action, explicit
   target and approval delay. For an ignored event, inspect
   `reasonCode`. For description reruns, repeat with
   `examples/events/gitlab-issue-description-changed.json`: the same binding
   should win with `grantsApproval: false`. Simulation does not test live
   approval or branch ownership, or produce GitLab effects.
6. Review `config diff` and the Git diff for all supporting files.
   Explain routing, authorization, target, and which events
   matched or were ignored. Validate/simulate the working tree during authoring,
   but activate only a reviewed committed revision. The deployment operator
   must apply its full commit SHA with compare-and-set against the previous
   full active SHA, or `none` on first activation; never apply a working tree.
