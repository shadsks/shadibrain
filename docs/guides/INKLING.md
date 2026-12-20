# Optional Inkling Local Job Queue, Triage & HTTP API

ShadiBrain's Inkling modules are **100% optional** and run entirely offline with zero external dependencies. They let you queue background housekeeping tasks, classify incoming issues/tasks into `P0`-`P3` priorities, run deterministic diff pre-reviews and fuzz matrices, and inspect or manage the local queue over a loopback-only HTTP API.

## Components

| Module | Runtime | What It Does |
| :--- | :--- | :--- |
| `boosters/sb_inkling_jobs.py` | Python 3.11+ stdlib (`sqlite3`) | Priority-ordered SQLite job queue (`enqueue`, `list`, `cancel`, `drain`) with RAM-load guard (`<75%`) and optional local OpenAI-compatible Inkling endpoint (`compile-clips`, `commit-draft`). |
| `boosters/sb_inkling_triage.py` | Python 3.11+ stdlib (`ast`, `sqlite3`) | Deterministic `P0`-`P3` issue/task classifier (`classify --enqueue`), diff pre-review (`pre-review`), Python/JS boundary fuzz matrix (`fuzz`), and git-tree-keyed semantic Q&A cache (`qcache`). |
| `src/server/inkling-server.js` | Node.js 18+ built-ins (`http`) | Lightweight zero-dep local HTTP status and queue API bound strictly to loopback (`127.0.0.1` / `::1`) with optional timing-safe Bearer token auth. |

---

## 1. Local Priority Job Queue (`sb_inkling_jobs.py`)

Jobs are persisted in `$SHADIBRAIN_HOME/runtime/inkling-queue.sqlite` (or any custom `--db` path) and drained in ascending numeric priority order (`0` = highest, `100` = lowest).

```bash
# Check queue counts, system memory load, and optional local Inkling reachability
python boosters/sb_inkling_jobs.py status

# Enqueue a high-priority task
python boosters/sb_inkling_jobs.py enqueue --kind echo --priority 10 --payload '{"task":"audit"}'

# List pending jobs
python boosters/sb_inkling_jobs.py list --status pending

# Drain up to 3 pending jobs (refuses automatically if memory load >= 75% unless --force)
python boosters/sb_inkling_jobs.py drain --max-jobs 3

# Cancel a pending job by ID
python boosters/sb_inkling_jobs.py cancel 1
```

### Optional Local LLM Housekeeping

If you run a local OpenAI-compatible server (such as `llama-server` on `http://127.0.0.1:18931`), set `SHADIBRAIN_INKLING_URL` (and optionally `SHADIBRAIN_INKLING_KEY` or store the key in `runtime/inkling-state/api-key`):

```bash
# Preview uncompiled Markdown clippings in your configured SHADIBRAIN_VAULT
python boosters/sb_inkling_jobs.py compile-clips --dry-run

# Draft a conventional commit message from your staged/unstaged git diff
python boosters/sb_inkling_jobs.py commit-draft --cwd .
```

---

## 2. Automated Triage, Fuzz Matrix & Q&A Cache (`sb_inkling_triage.py`)

### Issue & Task Priority Classifier

Classifies tasks deterministically into four tiers and maps each tier to a queue priority and recommended route:

| Priority | Queue Weight | Recommended Route | Example Signals |
| :--- | :---: | :--- | :--- |
| **`P0`** | `10` | `audit` | Security vulnerability, CVE, secret leak, data loss, production outage |
| **`P1`** | `30` | `debug` | Broken CI/build, regression, exception/traceback, deadlock, race condition |
| **`P2`** | `50` | `build` | New feature, enhancement, refactor, performance optimization |
| **`P3`** | `80` | `small-edit` | Docs update, README typo, formatting, changelog, lint nit |

```bash
# Classify an issue and enqueue it directly into the local SQLite queue
python boosters/sb_inkling_triage.py classify \
  --title "Fix secret leak in webhook handler" \
  --label security \
  --enqueue --json

# Run deterministic diff pre-review before paid cloud review
python boosters/sb_inkling_triage.py pre-review --cwd .

# Generate boundary/edge-case test vectors for a Python or JS/TS file
python boosters/sb_inkling_triage.py fuzz src/core/budget.js --json

# Store and query git-tree-scoped repo Q&A answers (invalidates automatically when HEAD tree changes)
python boosters/sb_inkling_triage.py qcache put --cwd . --query "how does bash firewall work" --answer "Iterative shell lexer + wrapper unwrapper."
python boosters/sb_inkling_triage.py qcache get --cwd . --query "how does bash firewall work?"
```

---

## 3. Local HTTP Status & Queue API (`src/server/inkling-server.js`)

Start the optional local HTTP server on `127.0.0.1` (default port `18931`):

```bash
# Start without auth (loopback-only)
node src/server/inkling-server.js --port 18931

# Start with an auto-generated user-only 64-hex Bearer token file
node src/server/inkling-server.js --port 18931 --require-auth
```

### Security Model

- **Strict loopback binding:** `assertLoopbackHost()` rejects `0.0.0.0`, `::`, and LAN IP addresses before `server.listen()` is called.
- **Timing-safe Bearer auth:** When `--require-auth`, `--token-file`, or `SHADIBRAIN_INKLING_TOKEN` is set, every `/status` and `/jobs` endpoint verifies `Authorization: Bearer <token>` using `crypto.timingSafeEqual` on SHA-256 digests and returns `401 Unauthorized` otherwise.
- **Minimal liveness probe:** When auth is enabled, `GET /health` omits queue counts so unauthenticated probes reveal no job data.
- **Bounded input & headers:** JSON request bodies are capped at 64 KB (`413` on overflow), state transitions are validated (`409` on illegal transitions), and all responses set `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

### Endpoints

| Method & Path | Auth (when enabled) | Purpose |
| :--- | :---: | :--- |
| `GET /health` | Optional | Minimal liveness check (`{ ok, service, uptimeSec }`) |
| `GET /status` | Bearer | Server host/port, uptime, and job counts by status |
| `GET /jobs` | Bearer | List jobs sorted by `(priority ASC, id ASC)` (`?status=&limit=`) |
| `GET /jobs/:id` | Bearer | Fetch one job by numeric ID |
| `POST /jobs` | Bearer | Enqueue `{ kind, title?, priority?, payload? }` (`201 Created`) |
| `PATCH /jobs/:id` | Bearer | Transition job `status` (`pending -> running -> done|failed|cancelled`) and `result` |
| `DELETE /jobs/:id` | Bearer | Remove a job by numeric ID |

```bash
# Example HTTP calls (add -H "Authorization: Bearer $TOKEN" when auth is enabled)
curl -s http://127.0.0.1:18931/health
curl -s -X POST http://127.0.0.1:18931/jobs \
  -H "Content-Type: application/json" \
  -d '{"kind":"pre-review","title":"Check PR diff","priority":20}'
curl -s http://127.0.0.1:18931/jobs?status=pending
```
