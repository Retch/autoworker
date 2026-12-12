---
name: autoworker-config
description: Author and review Autoworker V1 GitLab configuration in Git. Use for workflow, profile, source, binding, or skill catalog changes and offline simulations.
---

# Author Autoworker configuration

1. Choose the closest workflow in `examples/config/`: `implement` for
   issue approval, `feedback` for issue mentions and merge request comments.
   Read the corresponding documents in `schemas/v1/` for the supported fields
   and [the README](../../../README.md) for the CLI.
2. Reuse an existing source, profile, or workflow ID when it represents the
   same thing. Match filenames to IDs. Map the work-item and repository slots
   explicitly in the binding, even when both refer to the same GitLab project.
   Verify project, bot, and actor IDs with the operator. Reference secret names
   only; keep values and the trusted PAT origin map out of Git.
3. Use `skills lock` when you add or change a remote skill and `skills lock
   --update` for a deliberate refresh. Review the resolved commit and bundle
   hash. Local skills should each have their own directory and `SKILL.md`.
4. Run `autoworker config validate --config <directory> --output json
   --non-interactive`. Use each diagnostic's `file` and JSON Pointer
   `fieldPath`. For `SOURCE_NOT_FOUND`, open the binding at the reported
   `/slots/...` pointer and map it to an existing `sources/<id>.yaml`.
5. Simulate a sanitized GitLab event with `autoworker workflow simulate --config
   <directory> --binding <binding-id> --event <file> --output json
   --non-interactive`. Adapt `examples/events/gitlab-issue-opened.json` to the
   intended project and actor. Read `requestedBinding` to confirm which
   binding seeded the simulation; verify the `winner` separately, including
   its action, explicit target, approval delay and skill IDs. For an ignored
   event, read `reasonCode`. Simulation cannot verify live approval or
   produce GitLab effects.
6. Present `autoworker config diff` and the Git diff for supporting skill files
   to the reviewer. Explain changed routing, who can authorize it, the target,
   and which events matched or were ignored. Leave activation to a deployment
   operator after review of a committed revision.
