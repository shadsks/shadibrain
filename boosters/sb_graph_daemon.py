#!/usr/bin/env python3
"""ShadiBrain Booster: Incremental AST File-Watcher & Query Daemon (0 tokens).

Incrementally indexes source-code symbols and import edges across git repositories
into a local SQLite FTS5 database (<shadibrain_home>/runtime/symbols.sqlite) for
sub-10ms zero-token symbol lookups and reverse-dependency queries.

Daemon lifecycle features:
  - Atomic O_CREAT|O_EXCL pidfile lock with stale-PID detection and recovery.
  - Graceful shutdown via SIGINT/SIGTERM or loopback control socket.
  - Strictly localhost (127.0.0.1) JSON control & health-check socket.
"""

from __future__ import annotations

import argparse
import ast
import ctypes
import errno
import json
import os
import re
import shutil
import signal
import socket
import sqlite3
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from _paths import runtime_dir, shadibrain_home

SOURCE_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".rs", ".go"}
SKIP_DIRS = {
    ".git", "node_modules", "dist", "build", ".next", "target", ".venv", "venv",
    "__pycache__", ".cache", ".turbo", "coverage", "backups", "vendor",
}
MAX_FILE_BYTES = 512_000
MAX_SOCKET_LINE = 65_536

SYMBOL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("fn", re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)")),
    ("class", re.compile(r"^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)")),
    ("def", re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)")),
    ("type", re.compile(r"^\s*(?:export\s+)?(?:interface|type)\s+([A-Za-z0-9_$]+)")),
    ("fn", re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)")),
    ("struct", re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)")),
    ("func", re.compile(r"^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)")),
    ("const", re.compile(r"^\s*(?:export\s+)?const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>")),
]

JS_IMPORT_RE = re.compile(r"""(?:import\s+[^;]*?from\s+|require\s*\(\s*)['"]([^'"]+)['"]""")
GO_IMPORT_RE = re.compile(r"""^\s*(?:import\s+)?['"]([^'"]+)['"]""")
RUST_USE_RE = re.compile(r"^\s*use\s+([A-Za-z0-9_:]+)")


class DaemonAlreadyRunningError(RuntimeError):
    """Raised when a live graph daemon already owns the pidfile lock."""

    def __init__(self, pid: int, meta: dict[str, Any] | None = None) -> None:
        self.pid = pid
        self.meta = meta or {}
        super().__init__(f"graph daemon already running (pid={pid})")


def db_path() -> Path:
    return runtime_dir() / "symbols.sqlite"


def pidfile_path(path: Path | None = None) -> Path:
    return path if path is not None else runtime_dir() / "graph-daemon.pid"


def _atomic_write_json(target: Path, data: dict[str, Any]) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f"{target.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    try:
        os.replace(tmp, target)
    except OSError:
        tmp.unlink(missing_ok=True)
        raise


def pid_is_alive(pid: int) -> bool:
    """Return True if process `pid` currently exists on Windows or POSIX."""
    if not isinstance(pid, int) or pid <= 0:
        return False
    if pid == os.getpid():
        return True
    if os.name == "nt":
        process_query_limited = 0x1000
        still_active = 259
        error_access_denied = 5
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(process_query_limited, False, pid)
        if not handle:
            return ctypes.GetLastError() == error_access_denied
        try:
            exit_code = ctypes.c_ulong(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == still_active
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError as exc:
        return exc.errno != errno.ESRCH


def read_pidfile(path: Path | None = None) -> dict[str, Any] | None:
    p = pidfile_path(path)
    if not p.is_file():
        return None
    try:
        raw = p.read_text(encoding="utf-8").strip()
        if not raw:
            return None
        data = json.loads(raw)
        if isinstance(data, dict) and isinstance(data.get("pid"), int):
            return data
        if isinstance(data, int):
            return {"pid": data}
    except (OSError, ValueError):
        return None
    return None


def acquire_pidfile(
    path: Path | None = None,
    *,
    port: int = 0,
    db_file: Path | None = None,
    repos: list[Path] | None = None,
    alive_fn: Callable[[int], bool] = pid_is_alive,
) -> dict[str, Any]:
    """Claim an exclusive pidfile lock, automatically recovering stale PID files."""
    p = pidfile_path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    meta: dict[str, Any] = {
        "pid": os.getpid(),
        "port": int(port),
        "startedAt": time.time(),
        "dbPath": str(db_file or db_path()),
        "repos": [str(Path(r).resolve()) for r in (repos or [])],
    }
    recovered_from: int | None = None

    for _ in range(3):
        try:
            fd = os.open(str(p), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            try:
                os.write(fd, (json.dumps(meta, indent=2) + "\n").encode("utf-8"))
            finally:
                os.close(fd)
            return {"pidfile": str(p), "meta": meta, "recoveredStalePid": recovered_from}
        except FileExistsError:
            existing = read_pidfile(p)
            existing_pid = existing.get("pid") if isinstance(existing, dict) else None
            if isinstance(existing_pid, int) and alive_fn(existing_pid):
                raise DaemonAlreadyRunningError(existing_pid, existing)
            recovered_from = existing_pid if isinstance(existing_pid, int) else -1
            try:
                p.unlink(missing_ok=True)
            except OSError as exc:
                raise DaemonAlreadyRunningError(existing_pid or -1, {"error": str(exc)}) from exc

    raise DaemonAlreadyRunningError(-1, {"error": "unable to acquire pidfile after stale cleanup"})


def release_pidfile(path: Path | None = None, owner_pid: int | None = None) -> bool:
    """Remove pidfile only when owned by `owner_pid` (defaults to current PID)."""
    p = pidfile_path(path)
    expected = os.getpid() if owner_pid is None else owner_pid
    existing = read_pidfile(p)
    if existing is not None and existing.get("pid") != expected:
        return False
    try:
        p.unlink(missing_ok=True)
        return True
    except OSError:
        return False


def open_db(path: Path | None = None) -> sqlite3.Connection:
    p = path or db_path()
    p.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(p), timeout=10.0)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("""
        CREATE TABLE IF NOT EXISTS file_meta (
            repo TEXT NOT NULL,
            relpath TEXT NOT NULL,
            mtime REAL NOT NULL,
            size INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (repo, relpath)
        )
    """)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(file_meta)").fetchall()}
    if "size" not in cols:
        conn.execute("ALTER TABLE file_meta ADD COLUMN size INTEGER NOT NULL DEFAULT 0")
    conn.execute("""
        CREATE VIRTUAL TABLE IF NOT EXISTS symbols USING fts5(
            repo,
            relpath,
            line UNINDEXED,
            kind,
            name,
            sig
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS edges (
            repo TEXT NOT NULL,
            src_file TEXT NOT NULL,
            target_ref TEXT NOT NULL,
            PRIMARY KEY (repo, src_file, target_ref)
        )
    """)
    return conn


def _extract_python_ast(text: str) -> tuple[list[tuple[int, str, str, str]], list[str]] | None:
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return None
    lines = text.splitlines()
    syms: list[tuple[int, str, str, str]] = []
    edges: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            ln = getattr(node, "lineno", 1)
            raw = lines[ln - 1] if 1 <= ln <= len(lines) else f"def {node.name}"
            syms.append((ln, "def", node.name, re.sub(r"\s+", " ", raw.strip())[:160]))
        elif isinstance(node, ast.ClassDef):
            ln = getattr(node, "lineno", 1)
            raw = lines[ln - 1] if 1 <= ln <= len(lines) else f"class {node.name}"
            syms.append((ln, "class", node.name, re.sub(r"\s+", " ", raw.strip())[:160]))
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name:
                    edges.append(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            edges.append(node.module)
    syms.sort(key=lambda item: (item[0], item[2]))
    return syms, sorted(set(edges))


def extract_file_symbols_and_edges(fpath: Path) -> tuple[list[tuple[int, str, str, str]], list[str]]:
    try:
        if fpath.stat().st_size > MAX_FILE_BYTES:
            return [], []
        text = fpath.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return [], []

    suf = fpath.suffix.lower()
    if suf == ".py":
        parsed = _extract_python_ast(text)
        if parsed is not None:
            return parsed

    syms: list[tuple[int, str, str, str]] = []
    edges: set[str] = set()
    for idx, raw in enumerate(text.splitlines(), start=1):
        if len(raw) > 260:
            continue
        for kind, pat in SYMBOL_PATTERNS:
            m = pat.match(raw)
            if m:
                sig = re.sub(r"\s+", " ", raw.strip())[:160]
                syms.append((idx, kind, m.group(1), sig))
                break
        if suf in {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"}:
            for im in JS_IMPORT_RE.finditer(raw):
                edges.add(im.group(1))
        elif suf == ".go":
            gm = GO_IMPORT_RE.match(raw)
            if gm:
                edges.add(gm.group(1))
        elif suf == ".rs":
            rm = RUST_USE_RE.match(raw)
            if rm:
                edges.add(rm.group(1))
    return syms, sorted(edges)


def extract_file_symbols(fpath: Path) -> list[tuple[int, str, str, str]]:
    syms, _ = extract_file_symbols_and_edges(fpath)
    return syms


def index_repo(repo_dir: Path, conn: sqlite3.Connection, run_graphify: bool = False) -> dict[str, Any]:
    root = repo_dir.resolve()
    repo_name = root.name
    existing = {
        row[0]: (row[1], row[2])
        for row in conn.execute(
            "SELECT relpath, mtime, size FROM file_meta WHERE repo = ?", (repo_name,)
        ).fetchall()
    }
    seen_files: set[str] = set()
    updated = 0
    total_syms = 0
    total_edges = 0

    for cur_root, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS and not d.startswith(".")]
        for fname in files:
            fpath = Path(cur_root) / fname
            if fpath.suffix.lower() not in SOURCE_EXTS:
                continue
            try:
                st = fpath.stat()
                mtime = st.st_mtime
                fsize = st.st_size
                rel = fpath.relative_to(root).as_posix()
            except (OSError, ValueError):
                continue
            seen_files.add(rel)
            prev = existing.get(rel)
            if prev is not None and prev[0] == mtime and prev[1] == fsize:
                continue
            syms, edges = extract_file_symbols_and_edges(fpath)
            conn.execute("DELETE FROM symbols WHERE repo = ? AND relpath = ?", (repo_name, rel))
            conn.execute("DELETE FROM edges WHERE repo = ? AND src_file = ?", (repo_name, rel))
            if syms:
                conn.executemany(
                    "INSERT INTO symbols(repo, relpath, line, kind, name, sig) VALUES (?, ?, ?, ?, ?, ?)",
                    [(repo_name, rel, ln, kind, name, sig) for ln, kind, name, sig in syms],
                )
                total_syms += len(syms)
            if edges:
                conn.executemany(
                    "INSERT OR IGNORE INTO edges(repo, src_file, target_ref) VALUES (?, ?, ?)",
                    [(repo_name, rel, tgt) for tgt in edges],
                )
                total_edges += len(edges)
            conn.execute(
                "INSERT OR REPLACE INTO file_meta(repo, relpath, mtime, size) VALUES (?, ?, ?, ?)",
                (repo_name, rel, mtime, fsize),
            )
            updated += 1

    removed = 0
    for old_rel in set(existing.keys()) - seen_files:
        conn.execute("DELETE FROM symbols WHERE repo = ? AND relpath = ?", (repo_name, old_rel))
        conn.execute("DELETE FROM edges WHERE repo = ? AND src_file = ?", (repo_name, old_rel))
        conn.execute("DELETE FROM file_meta WHERE repo = ? AND relpath = ?", (repo_name, old_rel))
        removed += 1

    conn.commit()

    graph_refreshed = False
    if run_graphify and (updated > 0 or removed > 0) and (root / "graphify-out").is_dir():
        gbin = shutil.which("graphify")
        if gbin:
            r = subprocess.run(
                [gbin, "update", "."],
                cwd=str(root),
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            graph_refreshed = r.returncode == 0

    symbols_total = conn.execute(
        "SELECT COUNT(*) FROM symbols WHERE repo = ?", (repo_name,)
    ).fetchone()[0]
    return {
        "repo": repo_name,
        "path": str(root),
        "filesSeen": len(seen_files),
        "filesUpdated": updated,
        "filesRemoved": removed,
        "symbolsAdded": total_syms,
        "symbolsTotal": symbols_total,
        "edgesAdded": total_edges,
        "graphRefreshed": graph_refreshed,
    }


def query_symbols(
    term: str,
    repo: str = "",
    limit: int = 15,
    path: Path | None = None,
) -> list[dict[str, Any]]:
    cleaned = re.sub(r"[^A-Za-z0-9_$]+", " ", term or "").strip()
    if not cleaned:
        return []
    fts_expr = " ".join(f"{tok}*" for tok in cleaned.split())
    conn = open_db(path)
    try:
        if repo:
            cur = conn.execute(
                "SELECT repo, relpath, line, kind, name, sig FROM symbols "
                "WHERE symbols MATCH ? AND repo = ? ORDER BY bm25(symbols) LIMIT ?",
                (fts_expr, repo, limit),
            )
        else:
            cur = conn.execute(
                "SELECT repo, relpath, line, kind, name, sig FROM symbols "
                "WHERE symbols MATCH ? ORDER BY bm25(symbols) LIMIT ?",
                (fts_expr, limit),
            )
        return [
            {
                "repo": r[0],
                "relpath": r[1],
                "line": r[2],
                "kind": r[3],
                "name": r[4],
                "sig": r[5],
            }
            for r in cur.fetchall()
        ]
    finally:
        conn.close()


def query_dependents(
    target: str,
    repo: str = "",
    path: Path | None = None,
) -> list[dict[str, str]]:
    needle = (target or "").strip()
    if not needle:
        return []
    conn = open_db(path)
    try:
        like_pat = f"%{needle}%"
        if repo:
            cur = conn.execute(
                "SELECT repo, src_file, target_ref FROM edges "
                "WHERE target_ref LIKE ? AND repo = ? ORDER BY src_file",
                (like_pat, repo),
            )
        else:
            cur = conn.execute(
                "SELECT repo, src_file, target_ref FROM edges "
                "WHERE target_ref LIKE ? ORDER BY repo, src_file",
                (like_pat,),
            )
        return [{"repo": r[0], "file": r[1], "ref": r[2]} for r in cur.fetchall()]
    finally:
        conn.close()


def index_stats(path: Path | None = None) -> dict[str, Any]:
    p = path or db_path()
    if not p.is_file():
        return {"dbExists": False, "repos": 0, "files": 0, "symbols": 0, "edges": 0}
    conn = open_db(p)
    try:
        repos = conn.execute("SELECT COUNT(DISTINCT repo) FROM file_meta").fetchone()[0]
        files = conn.execute("SELECT COUNT(*) FROM file_meta").fetchone()[0]
        syms = conn.execute("SELECT COUNT(*) FROM symbols").fetchone()[0]
        edges = conn.execute("SELECT COUNT(*) FROM edges").fetchone()[0]
        return {
            "dbExists": True,
            "dbPath": str(p),
            "repos": repos,
            "files": files,
            "symbols": syms,
            "edges": edges,
        }
    finally:
        conn.close()


def discover_repos(base_dir: Path | None = None) -> list[Path]:
    repos: list[Path] = []
    seen: set[Path] = set()
    root = (base_dir or Path.cwd()).resolve()
    if (root / ".git").exists():
        repos.append(root)
        seen.add(root)
    sb_home = shadibrain_home()
    if sb_home.is_dir() and sb_home.resolve() not in seen and (sb_home / ".git").exists():
        repos.append(sb_home.resolve())
    return repos


class _ControlServer:
    """Strictly localhost (127.0.0.1) line-delimited JSON health and query control server."""

    def __init__(
        self,
        port: int,
        stop_event: threading.Event,
        handler: Callable[[dict[str, Any]], dict[str, Any]],
    ) -> None:
        self._stop = stop_event
        self._handler = handler
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", int(port)))
        self._sock.listen(8)
        self._sock.settimeout(0.2)
        self.port: int = int(self._sock.getsockname()[1])
        self._thread = threading.Thread(target=self._serve, name="sb-graph-control", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            self._handle_conn(conn)

    def _handle_conn(self, conn: socket.socket) -> None:
        with conn:
            conn.settimeout(2.0)
            chunks: list[bytes] = []
            total = 0
            while total < MAX_SOCKET_LINE:
                try:
                    data = conn.recv(4096)
                except OSError:
                    break
                if not data:
                    break
                chunks.append(data)
                total += len(data)
                if b"\n" in data:
                    break
            raw = b"".join(chunks).split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
            try:
                req = json.loads(raw) if raw else {"op": "health"}
                if not isinstance(req, dict):
                    req = {"op": "invalid"}
            except ValueError:
                req = {"op": "invalid"}
            try:
                resp = self._handler(req)
            except Exception as exc:  # noqa: BLE001
                resp = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
            try:
                conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
            except OSError:
                return

    def close(self) -> None:
        try:
            self._sock.close()
        except OSError:
            return
        if self._thread.is_alive():
            self._thread.join(timeout=1.5)


def send_control_request(
    port: int,
    payload: dict[str, Any],
    timeout: float = 1.5,
) -> dict[str, Any]:
    """Send a single JSON request to the localhost control socket."""
    with socket.create_connection(("127.0.0.1", int(port)), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        chunks: list[bytes] = []
        total = 0
        while total < MAX_SOCKET_LINE:
            buf = sock.recv(4096)
            if not buf:
                break
            chunks.append(buf)
            total += len(buf)
            if b"\n" in buf:
                break
    raw = b"".join(chunks).decode("utf-8", errors="replace").strip()
    if not raw:
        return {"ok": False, "error": "empty response"}
    obj = json.loads(raw)
    return obj if isinstance(obj, dict) else {"ok": False, "error": "non-object response"}


def health_check(
    pid_path: Path | None = None,
    timeout: float = 1.0,
    alive_fn: Callable[[int], bool] = pid_is_alive,
) -> dict[str, Any]:
    """Inspect pidfile liveness and probe the localhost control socket."""
    p = pidfile_path(pid_path)
    meta = read_pidfile(p)
    if meta is None:
        return {"ok": False, "running": False, "stalePid": False, "pidfile": str(p)}

    pid = int(meta.get("pid") or 0)
    port = int(meta.get("port") or 0)
    if not alive_fn(pid):
        return {
            "ok": False,
            "running": False,
            "stalePid": True,
            "pid": pid,
            "port": port,
            "pidfile": str(p),
        }

    if port > 0:
        try:
            probe = send_control_request(port, {"op": "health"}, timeout=timeout)
            return {
                "ok": bool(probe.get("ok")),
                "running": True,
                "stalePid": False,
                "pid": pid,
                "port": port,
                "pidfile": str(p),
                "health": probe,
            }
        except (OSError, ValueError) as exc:
            return {
                "ok": False,
                "running": True,
                "stalePid": False,
                "pid": pid,
                "port": port,
                "pidfile": str(p),
                "error": f"control socket unreachable: {exc}",
            }

    return {"ok": True, "running": True, "stalePid": False, "pid": pid, "port": 0, "pidfile": str(p)}


def stop_daemon(
    pid_path: Path | None = None,
    timeout: float = 3.0,
    alive_fn: Callable[[int], bool] = pid_is_alive,
) -> dict[str, Any]:
    """Gracefully stop a running daemon via control socket or SIGTERM, or clean a stale pidfile."""
    p = pidfile_path(pid_path)
    meta = read_pidfile(p)
    if meta is None:
        return {"ok": True, "stopped": False, "reason": "not running"}

    pid = int(meta.get("pid") or 0)
    port = int(meta.get("port") or 0)
    if not alive_fn(pid):
        p.unlink(missing_ok=True)
        return {"ok": True, "stopped": False, "staleCleaned": True, "pid": pid}

    via = "signal"
    if port > 0:
        try:
            resp = send_control_request(port, {"op": "shutdown"}, timeout=min(1.5, timeout))
            if resp.get("ok"):
                via = "socket"
        except (OSError, ValueError):
            via = "signal"

    if via != "socket" and pid != os.getpid():
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError as exc:
            return {"ok": False, "stopped": False, "pid": pid, "error": str(exc)}

    deadline = time.monotonic() + max(0.2, timeout)
    while time.monotonic() < deadline:
        if not p.exists():
            return {"ok": True, "stopped": True, "pid": pid, "via": via}
        if pid != os.getpid() and not alive_fn(pid):
            p.unlink(missing_ok=True)
            return {"ok": True, "stopped": True, "pid": pid, "via": via}
        time.sleep(0.05)

    return {"ok": False, "stopped": False, "pid": pid, "via": via, "error": "shutdown timed out"}


def _install_signal_handlers(stop_event: threading.Event) -> list[tuple[int, Any]]:
    if threading.current_thread() is not threading.main_thread():
        return []
    saved: list[tuple[int, Any]] = []

    def _on_signal(_signum: int, _frame: Any) -> None:
        stop_event.set()

    for sig_name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, sig_name, None)
        if sig is None:
            continue
        try:
            prev = signal.getsignal(sig)
            signal.signal(sig, _on_signal)
            saved.append((sig, prev))
        except (ValueError, OSError):
            continue
    return saved


def _restore_signal_handlers(saved: list[tuple[int, Any]]) -> None:
    for sig, prev in saved:
        try:
            signal.signal(sig, prev)
        except (ValueError, OSError):
            continue


def watch_repos(
    repos: list[Path],
    interval: float = 2.0,
    max_cycles: int = 0,
    db_file: Path | None = None,
    run_graphify: bool = False,
    stop_event: threading.Event | None = None,
    on_cycle: Callable[[int, list[dict[str, Any]]], None] | None = None,
) -> list[list[dict[str, Any]]]:
    """Run an incremental AST indexing loop until max_cycles or stop_event."""
    stopper = stop_event or threading.Event()
    targets = [Path(r).resolve() for r in repos if Path(r).is_dir()]
    history: list[list[dict[str, Any]]] = []
    cycle = 0
    conn = open_db(db_file)
    try:
        while not stopper.is_set():
            cycle += 1
            results = [index_repo(t, conn, run_graphify=run_graphify) for t in targets]
            history.append(results)
            if on_cycle is not None:
                on_cycle(cycle, results)
            if max_cycles > 0 and cycle >= max_cycles:
                break
            stopper.wait(max(0.05, float(interval)))
    finally:
        conn.close()
    return history


def run_daemon(
    repos: list[Path],
    *,
    interval: float = 2.0,
    max_cycles: int = 0,
    db_file: Path | None = None,
    pid_path: Path | None = None,
    port: int = 0,
    run_graphify: bool = False,
    stop_event: threading.Event | None = None,
    on_ready: Callable[[dict[str, Any]], None] | None = None,
    on_cycle: Callable[[int, list[dict[str, Any]]], None] | None = None,
    alive_fn: Callable[[int], bool] = pid_is_alive,
) -> dict[str, Any]:
    """Run the graph daemon with exclusive pidfile lock, control socket, and graceful shutdown."""
    stopper = stop_event or threading.Event()
    wake = threading.Event()
    targets = [Path(r).resolve() for r in repos if Path(r).is_dir()]
    resolved_db = db_file or db_path()
    lock_info = acquire_pidfile(
        pid_path,
        port=port,
        db_file=resolved_db,
        repos=targets,
        alive_fn=alive_fn,
    )
    started_at = time.time()
    state = {"cycles": 0, "last": []}
    state_lock = threading.Lock()
    saved_signals = _install_signal_handlers(stopper)

    def _handle_control(req: dict[str, Any]) -> dict[str, Any]:
        op = str(req.get("op") or "health")
        if op in ("ping", "health"):
            with state_lock:
                cycles = state["cycles"]
            return {
                "ok": True,
                "pid": os.getpid(),
                "uptimeSec": round(time.time() - started_at, 3),
                "cycles": cycles,
                "repos": [str(t) for t in targets],
                "dbPath": str(resolved_db),
            }
        if op == "query":
            hits = query_symbols(
                str(req.get("term") or ""),
                repo=str(req.get("repo") or ""),
                limit=int(req.get("limit") or 15),
                path=resolved_db,
            )
            return {"ok": True, "hits": hits}
        if op == "reindex":
            wake.set()
            return {"ok": True, "scheduled": True}
        if op == "shutdown":
            stopper.set()
            wake.set()
            return {"ok": True, "stopping": True}
        return {"ok": False, "error": f"unknown op: {op}"}

    server = _ControlServer(port, stopper, _handle_control)
    meta = dict(lock_info["meta"])
    meta["port"] = server.port
    _atomic_write_json(pidfile_path(pid_path), meta)
    server.start()

    history: list[list[dict[str, Any]]] = []
    conn = open_db(resolved_db)
    try:
        if on_ready is not None:
            on_ready(meta)
        while not stopper.is_set():
            wake.clear()
            results = [index_repo(t, conn, run_graphify=run_graphify) for t in targets]
            with state_lock:
                state["cycles"] += 1
                state["last"] = results
                cur_cycle = state["cycles"]
            history.append(results)
            if on_cycle is not None:
                on_cycle(cur_cycle, results)
            if max_cycles > 0 and cur_cycle >= max_cycles:
                break
            deadline = time.monotonic() + max(0.05, float(interval))
            while not stopper.is_set() and not wake.is_set():
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                stopper.wait(min(0.1, rem))
    finally:
        stopper.set()
        conn.close()
        server.close()
        release_pidfile(pid_path)
        _restore_signal_handlers(saved_signals)

    return {
        "ok": True,
        "pid": os.getpid(),
        "port": server.port,
        "cycles": len(history),
        "recoveredStalePid": lock_info["recoveredStalePid"],
        "last": history[-1] if history else [],
    }


def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="sb_graph_daemon.py",
        description="ShadiBrain zero-token incremental AST file-watcher and FTS5 symbol daemon",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_idx = sub.add_parser("index", help="Index one or more repos (default: auto-discover)")
    p_idx.add_argument("repos", nargs="*")
    p_idx.add_argument("--graphify", action="store_true")
    p_idx.add_argument("--db", default="")
    p_idx.add_argument("--json", action="store_true", dest="as_json")

    p_q = sub.add_parser("query", help="Sub-10ms FTS5 symbol lookup")
    p_q.add_argument("term")
    p_q.add_argument("--repo", default="")
    p_q.add_argument("--limit", type=int, default=15)
    p_q.add_argument("--db", default="")
    p_q.add_argument("--json", action="store_true", dest="as_json")

    p_dep = sub.add_parser("dependents", help="List files importing a target module or symbol")
    p_dep.add_argument("target")
    p_dep.add_argument("--repo", default="")
    p_dep.add_argument("--db", default="")
    p_dep.add_argument("--json", action="store_true", dest="as_json")

    for name, help_text in (
        ("watch", "Watch repos and incrementally refresh symbols on change"),
        ("serve", "Run graph daemon with pidfile lock and localhost health socket"),
    ):
        pw = sub.add_parser(name, help=help_text)
        pw.add_argument("repos", nargs="*")
        pw.add_argument("--interval", type=float, default=2.0)
        pw.add_argument("--max-cycles", type=int, default=0)
        pw.add_argument("--port", type=int, default=0)
        pw.add_argument("--pidfile", default="")
        pw.add_argument("--graphify", action="store_true")
        pw.add_argument("--db", default="")
        pw.add_argument("--json", action="store_true", dest="as_json")

    p_st = sub.add_parser("status", help="Check daemon pidfile and localhost socket health")
    p_st.add_argument("--pidfile", default="")
    p_st.add_argument("--timeout", type=float, default=1.0)
    p_st.add_argument("--json", action="store_true", dest="as_json")

    p_stop = sub.add_parser("stop", help="Gracefully stop the running graph daemon")
    p_stop.add_argument("--pidfile", default="")
    p_stop.add_argument("--timeout", type=float, default=3.0)
    p_stop.add_argument("--json", action="store_true", dest="as_json")

    return ap


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    db_file = Path(args.db) if getattr(args, "db", "") else None
    pid_file = Path(args.pidfile) if getattr(args, "pidfile", "") else None

    if args.cmd == "index":
        targets = [Path(r) for r in args.repos] if args.repos else discover_repos()
        conn = open_db(db_file)
        try:
            results = [index_repo(t, conn, run_graphify=args.graphify) for t in targets if t.is_dir()]
        finally:
            conn.close()
        if args.as_json:
            print(json.dumps(results, indent=2))
        else:
            for res in results:
                print(
                    f"[{res['repo']}] seen={res['filesSeen']} updated={res['filesUpdated']} "
                    f"removed={res['filesRemoved']} syms={res['symbolsTotal']} graph={res['graphRefreshed']}"
                )
        return 0

    if args.cmd == "query":
        rows = query_symbols(args.term, repo=args.repo, limit=args.limit, path=db_file)
        if args.as_json:
            print(json.dumps(rows, indent=2))
        else:
            for r in rows:
                print(f"[{r['repo']}] {r['relpath']}:{r['line']} ({r['kind']}) {r['sig']}")
        return 0

    if args.cmd == "dependents":
        rows = query_dependents(args.target, repo=args.repo, path=db_file)
        if args.as_json:
            print(json.dumps(rows, indent=2))
        else:
            for r in rows:
                print(f"[{r['repo']}] {r['file']} -> {r['ref']}")
        return 0

    if args.cmd in ("watch", "serve"):
        targets = [Path(r) for r in args.repos] if args.repos else discover_repos()
        try:
            res = run_daemon(
                targets,
                interval=args.interval,
                max_cycles=args.max_cycles,
                db_file=db_file,
                pid_path=pid_file,
                port=args.port,
                run_graphify=args.graphify,
            )
        except DaemonAlreadyRunningError as exc:
            if args.as_json:
                print(json.dumps({"ok": False, "error": str(exc), "pid": exc.pid}))
            else:
                print(f"Error: {exc}")
            return 1
        if args.as_json:
            print(json.dumps(res, indent=2))
        return 0

    if args.cmd == "status":
        res = health_check(pid_path=pid_file, timeout=args.timeout)
        if args.as_json:
            print(json.dumps(res, indent=2))
        else:
            state = "RUNNING" if res["running"] else ("STALE_PID" if res["stalePid"] else "STOPPED")
            print(f"graph-daemon: {state} (pid={res.get('pid', '-')}, port={res.get('port', '-')})")
        return 0 if res["ok"] else 1

    if args.cmd == "stop":
        res = stop_daemon(pid_path=pid_file, timeout=args.timeout)
        if args.as_json:
            print(json.dumps(res, indent=2))
        else:
            print(f"graph-daemon stop: ok={res['ok']} stopped={res.get('stopped', False)}")
        return 0 if res["ok"] else 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
