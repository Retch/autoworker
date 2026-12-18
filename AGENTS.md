## Project language

Use English for all project artifacts, including documentation, agent instructions, plans, configuration examples, code comments, and user-facing messages.

## Project plans

Store approved implementation plans in `docs/plans/` using `YYYY-MM-DD-<topic>.md`. Keep plans under version control.

## Keep it simple and maintainable

Human readability and maintainability are primary design goals.

- Prefer the simplest solution that satisfies the actual requirements (KISS).
- Favor explicit control flow and descriptive names over clever code.
- Keep business rules in one place and avoid duplicated decisions.
- Add abstractions, dependencies or configuration options only to solve
  a current problem (YAGNI).
- Avoid speculative features, unnecessary layers and premature optimization.
- Keep tests readable, with minimal mocking and realistic scenarios.
- Keep changes focused on the requested task. Leave unrelated refactoring for a separate change.
- Prefer small, incremental changes over large rewrites.
- Never sacrifice correctness, security or reliable recovery for simplicity.

Before adding complexity, ask whether a new maintainer could understand,
debug and safely modify the solution without knowing the entire system.

Apply these principles to implementation, planning and code reviews.

## Node.js version

- Before running any `node`, `npm`, or `npx` command in this repository, run
  `nvm use` from the repository root in the same shell.
- If the version in `.nvmrc` is not installed, run `nvm install` first, then
  run `nvm use` before continuing.

## Test execution

- If the required Node.js version is already available, agents may
  run type checks, builds and database-independent tests without
  asking. Always run database-independent tests with:
  `env -u AUTOWORKER_TEST_DATABASE_URL -u DATABASE_URL npm test`
- Never run database-backed tests without explicit user approval,
  including embedded PostgreSQL. Ask first.
- With approval, use `npm run test:db` to run the full suite with a
  temporary local PostgreSQL 19 instance as a non-root user. Use an
  existing disposable test database only when explicitly requested.
- Respect explicit user instructions to skip tests.

## Keep reviews pragmatic

Code reviews must actively prevent overengineering.

- Prioritize concrete, reproducible problems and realistic failure scenarios.
- Consider both the likelihood and impact of a potential failure.
- Distinguish required fixes from optional improvements.
- Do not treat hypothetical edge cases as blockers without a credible
  failure path and meaningful consequences.
- Consider the maintenance cost of every proposed fix.
- Prefer simplifying existing logic over adding another defensive layer.
- Do not introduce complexity solely to satisfy a review finding.
- Preserve essential security, correctness and recovery guarantees.
- Explicitly recommend leaving code unchanged when additional complexity
  outweighs the expected benefit.

A review with no findings is a valid outcome. Do not invent improvements
or repeatedly expand the scope of an already resolved issue.

The goal is a reliable, understandable and maintainable system,
not a system that anticipates every conceivable failure.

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
- Update the Mermaid diagram when a change affects a component or flow it shows.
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

Write all commit messages in English and follow Conventional Commits.
