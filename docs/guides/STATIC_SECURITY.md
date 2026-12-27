# Static Security & AST Rules (`shadibrain scan`)

ShadiBrain pairs its runtime hooks (`bash-guard`, `aep-admit`, `lint-gate`) with an offline static security scanner (`shadibrain scan`) and portable rule packs (`rules/astgrep/`, `rules/semgrep/`) that export **SARIF 2.1.0** for GitHub Code Scanning.

---

## Bundled Rule Packs

| Layer | Location | Dependency | Coverage |
| :--- | :--- | :--- | :--- |
| **DLP Secret Scanner** | `src/core/lib.js` | Zero deps (Node stdlib) | 14 credential families (GitHub PATs, AWS keys, private keys, JWTs, Stripe, Slack, URL credentials, generic secret literals) |
| **Source-to-Sink Taint Heuristics** | `src/guards/scan.js` | Zero deps (Node stdlib) | `eval()` with request/user input, Python `subprocess(..., shell=True)`, disabled TLS (`rejectUnauthorized`) |
| **ast-grep Structural Smells** | `rules/astgrep/*.yml` | Optional `sg` / `ast-grep` | 17 rules across JS, TS, TSX, Python (empty catch/except, `eval()`, `new Function()`, `shell: true`/`shell=True`, `as any`, `dangerouslySetInnerHTML`, `target="_blank"` without `rel`, unsafe `yaml.load()`) |
| **Semgrep Security Pack** | `rules/semgrep/shadibrain-security.yml` | Optional `semgrep` | 6 CWE-mapped rules (CWE-78, CWE-89, CWE-95, CWE-295, CWE-502) |

---

## CLI Usage

```bash
# Scan current repository (DLP + taint + ast-grep when installed)
shadibrain scan .

# Zero-dependency CI scan (skip optional ast-grep/semgrep binaries)
shadibrain scan src --no-astgrep

# Export SARIF 2.1.0 for GitHub Code Scanning
shadibrain scan src --no-astgrep --format sarif --out shadibrain.sarif

# Opt-in Semgrep pass
shadibrain scan src --semgrep --format json
```

### Exit Codes
- `0`: Clean (zero error-level findings, or zero findings under `--fail-on warning`).
- `1`: One or more error-level security findings detected.
- `2`: Usage error (missing or invalid target path).

### Inline Suppressions
Add `// shadibrain-allow: <reason>` or `# shadibrain-allow: <reason>` on a line to suppress an intentional test/documentation match.

---

## GitHub Code Scanning Integration (SARIF)

Upload `shadibrain.sarif` directly in GitHub Actions:

```yaml
- name: Run shadibrain static security scan
  run: node bin/shadibrain.js scan src --no-astgrep --format sarif --out shadibrain.sarif

- name: Upload SARIF to GitHub Code Scanning
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: shadibrain.sarif
```

---

## Cross-Gate Precedence (`bash-guard` + `aep-admit`)

When both `bash-guard.js` and `aep-admit.js` evaluate a `PreToolUse` call, `resolveGatePrecedence()` enforces strict monotonic safety:

1. **Hard Deny (`bash-guard` deny)** wins over everything.
2. **AEP Deny (`aep-admit` deny)** wins over `ask` and `allow`.
3. **Ask (`bash-guard` or `aep-admit` ask)** prompts the user before execution.
4. **Allow** only when every active gate admits the call.
