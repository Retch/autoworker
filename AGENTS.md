## Project language

Use English for all project artifacts, including documentation, agent instructions, plans, configuration examples, code comments, and user-facing messages.

## Project plans

Store approved implementation plans in `docs/plans/` using `YYYY-MM-DD-<topic>.md`. Keep plans under version control.

## Preserve the provider abstraction

GitLab is the only production provider in V1. Preserve the provider abstraction
during refactoring so GitHub and Azure DevOps Services can be added as adapters
in [V2](docs/plans/2026-12-10-autoworker-v2-draft.md).

Use `ProviderRegistry` and the shared `WorkItemProvider`, `ReviewProvider`, and
`RepositoryProvider` contracts in workflows and workers. Keep provider-specific
API calls and payload handling inside adapters. Update the fake provider
alongside any contract changes.

## Keep documentation current

- For every change, update affected documentation in the same change.
- Update `README.md` for changes to behavior, setup, development, tests, or architecture.
- Update the Mermaid diagram when components or flows change.
- Update operations documentation for deployment, diagnostics, or recovery changes.
- Update existing plans in place when decisions change.
- Keep schemas, examples, and configuration-authoring skills aligned.
- Document internal behavior where maintainers will look.
- Remove obsolete documentation.
- Avoid unrelated documentation churn.

## Authoring Autoworker configuration

Use the [Autoworker configuration skill](.agents/skills/autoworker-config/SKILL.md)
when writing or reviewing V1 configuration.

## Commit messages

Use Conventional Commits for all commit messages.
