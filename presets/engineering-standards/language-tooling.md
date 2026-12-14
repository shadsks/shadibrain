# Per-Language Tooling Reference (Format, Lint, Types, Test)

On-demand companion referenced by [engineering.md](./engineering.md). The project's own scripts (`package.json`, `Makefile`, `pyproject.toml`, `Cargo.toml`, or CI workflows) always take precedence over these defaults.

- **TypeScript / JavaScript**: Prettier or Biome, ESLint, `tsc --noEmit`, `node --test` / Vitest / Jest, Playwright for E2E. Use explicit types on public exports, `unknown` over `any`, and schema validation (e.g. Zod) at boundaries.
- **React & React Native**: Same as TypeScript, plus React Testing Library; Detox or Maestro for mobile E2E.
- **Vue & Nuxt**: `vue-tsc` or `nuxi typecheck`, ESLint, Vitest, Pinia for state.
- **Angular**: `ng lint`, Prettier, Vitest / Jest / Karma with Jasmine.
- **Web (HTML / CSS)**: Stylelint, Lighthouse for performance and accessibility audits.
- **Python**: `ruff` (or `black` + `isort`), `mypy` or `pyright`, `pytest` (or `unittest`), `bandit`.
- **Go**: `gofmt` and `goimports`, `go vet`, `staticcheck`, `go test -race ./...`, `gosec`.
- **Rust**: `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test`, `cargo audit`, plus `cargo doc --no-deps` for library crates.
- **Java / Kotlin**: Java: Checkstyle, JUnit 5, Mockito. Kotlin: `ktlint`, `detekt`, JUnit or Kotest.
- **C / C++**: `clang-format`, `clang-tidy`, GoogleTest, ASan/UBSan sanitizers.
- **C# / F#**: C#: `dotnet format`, nullable reference types enabled, xUnit. F#: Fantomas, xUnit or Expecto.
- **Dart / Flutter**: `dart format`, `dart analyze`, `flutter test`.
- **Swift**: SwiftFormat, SwiftLint, Swift Testing or XCTest.
- **PHP**: PHP-CS-Fixer, PHPStan or Psalm, PHPUnit or Pest.
- **Ruby**: RuboCop, RSpec, Brakeman.
- **Perl**: `perltidy`, `perlcritic`, `Test2::V0` with `prove`.
- **ArkTS (HarmonyOS)**: `hvigor` build, `ohpm` packages.
