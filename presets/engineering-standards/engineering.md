# Engineering Standards (ShadiBrain Preset)

Opt-in coding, security, git, and approval-gate ruleset. Loaded on demand when `presets.engineeringStandards` is enabled; ShadiBrain deterministic hooks (`bash-guard`, `lint-gate`, `lifecycle-guards`) enforce the hard security and verification boundaries at runtime.

Tests stay proportional to risk. Coordinator mode with one worker per task replaces ad-hoc agent delegation. Research-first runs before adding any new dependency.

## Security (check before every commit)
- Keep secrets out of source. Read them from environment variables or a secret manager. Validate required secrets at startup. Rotate any secret that leaked.
- Validate all input at system boundaries (user input, API responses, file content). Use the stack's schema validator and fail fast with a clear message.
- Use parameterized queries. Sanitize output against XSS. Add CSRF protection to state-changing routes. Enforce authentication and authorization checks. Rate-limit all endpoints (stricter on public routes).
- User-facing errors hold no internals. Log diagnostic detail server-side only.
- Least privilege: grant each process, user, token, role, and service account only the access its job requires.
- Encrypt sensitive data at rest and in transit. Use TLS for network traffic and vetted standard libraries for cryptography.
- On any security issue: stop, fix critical findings first, then search the codebase for the same class of vulnerability before closing.

## Code
- Immutable updates: return a new object or collection and keep the input unchanged.
- Handle every error explicitly. Never swallow an error silently.
- Keep functions under 50 lines, files under 800 lines (200-400 typical), and nesting to 4 levels max. Prefer early returns.
- Use named constants for thresholds and limits. Remove debug prints before commit.
- Naming: `camelCase` for values and functions, `PascalCase` for types and components, `UPPER_SNAKE_CASE` for constants, and `is`/`has`/`should`/`can` prefixes for booleans.

## Git
- Commit message format: `<type>(<scope>): <description>` (or `<type>: <description>`). Allowed types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `perf`, `ci`.
- Pull requests: review the full commit history and `git diff <base>...HEAD`, include a concise summary and concrete test plan, and push a dedicated branch with `-u`.

## Approval Gate
A generic go-ahead does not cover high-impact actions. Get explicit user approval naming the change first; delegated workers stop and report instead of proceeding:
- Schema or data migrations
- Public API or contract breaking changes
- New runtime dependencies
- Authentication or permission changes
- Deleting data or files outside the active task scope
- Force-pushing or rewriting published git history
- Infrastructure or production configuration changes

## Per-Language Tooling
Before choosing format, lint, type, or test tools for a repository, consult [language-tooling.md](./language-tooling.md). A repository's own scripts (`package.json`, `Makefile`, `pyproject.toml`, CI config) always take precedence.
