"""Non-assert mirror parity checker prototype (T80d).

Checks shared byte equality across the 39 shared engine files and 14 shared JS
pairs, rejecting same-root self-comparison, missing files, non-regular files,
symlinks, reparse points, and hardlinks. Evaluates frozen snapshot hashes
separately from shared equality and reports pin load/parse issues as status
"error" with structured pin_error findings.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import sys
from pathlib import Path
from typing import Any

ENGINE_SHARED_FILES: tuple[str, ...] = (
    "blood/build.cjs",
    "blood/package.blood",
    "blood/policy.wasm",
    "blood/src/policy.blood",
    "policies/approval_gate.bl",
    "policies/bash_safety.bl",
    "policies/budget_governor.bl",
    "policies/design_unslop.bl",
    "policies/loop_breaker.bl",
    "policies/post_tool_audit.bl",
    "policies/prompt_hygiene.bl",
    "policies/quota_shield.bl",
    "policies/session_boot.bl",
    "policies/shadow_sandbox.bl",
    "policies/statusline.bl",
    "policies/verify-blood-policy.ps1",
    "src/activation/mod.rs",
    "src/activation/normalize.rs",
    "src/activation/store.rs",
    "src/activation/stress_tests.rs",
    "src/activation/summary.rs",
    "src/activation/tests.rs",
    "src/activation/types.rs",
    "src/bandit.rs",
    "src/catalog.rs",
    "src/ledger.rs",
    "src/lifecycle.rs",
    "src/security/blood.rs",
    "src/security/guards.rs",
    "src/security/loop_breaker.rs",
    "src/security/policy.rs",
    "src/statusline.rs",
    "src/transport/mcp_proxy.rs",
    "src/transport/mod.rs",
    "src/v11_hotpath/demand.rs",
    "src/v11_hotpath/gotcha.rs",
    "src/v11_hotpath/pipelines.rs",
    "src/v11_hotpath/recovery.rs",
    "src/v11_hotpath/recovery_tests.rs",
)

JS_SHARED_FILES: tuple[str, ...] = (
    "analyze.mjs",
    "context-lib/assemble.js",
    "context-lib/scope.js",
    "context-lib/snapshot.js",
    "context-lib/sources.js",
    "context.js",
    "doctor.cjs",
    "outcomes-config.js",
    "outcomes-health.js",
    "outcomes-io.js",
    "outcomes-records.js",
    "outcomes.js",
    "replay.js",
    "selection.js",
)


_FILE_ATTRIBUTE_REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
_IO_REPARSE_TAG_SYMLINK = getattr(stat, "IO_REPARSE_TAG_SYMLINK", 0xA000000C)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _link_kind(st: os.stat_result) -> str | None:
    reparse_tag = getattr(st, "st_reparse_tag", 0)
    file_attrs = getattr(st, "st_file_attributes", 0)
    if stat.S_ISLNK(st.st_mode) or reparse_tag == _IO_REPARSE_TAG_SYMLINK:
        return "symlink"
    if reparse_tag != 0 or bool(file_attrs & _FILE_ATTRIBUTE_REPARSE_POINT):
        return "reparse_point"
    return None


def _inspect_root(root: Path) -> str | None:
    try:
        st = os.lstat(root)
    except FileNotFoundError:
        return "root_missing"
    except OSError:
        return "root_unreadable"
    if _link_kind(st) is not None:
        return "root_link"
    if not stat.S_ISDIR(st.st_mode):
        return "root_not_directory"
    return None


def _inspect_file(root: Path, rel: str) -> tuple[str | None, str | None, str | None]:
    """Return (sha256, error_kind, detail) for root/rel without following links."""
    parts = Path(rel).parts
    cur = root
    for part in parts[:-1]:
        cur = cur / part
        try:
            st = os.lstat(cur)
        except FileNotFoundError:
            return None, "missing", f"missing parent directory: {cur.relative_to(root).as_posix()}"
        except OSError as exc:
            return None, "read_error", str(exc)
        lk = _link_kind(st)
        if lk is not None:
            return None, "parent_link", f"parent {cur.relative_to(root).as_posix()} is {lk}"
        if not stat.S_ISDIR(st.st_mode):
            return None, "parent_not_directory", f"parent {cur.relative_to(root).as_posix()} is not a directory"

    target = root / rel
    try:
        st = os.lstat(target)
    except FileNotFoundError:
        return None, "missing", "file does not exist"
    except OSError as exc:
        return None, "read_error", str(exc)

    lk = _link_kind(st)
    if lk is not None:
        return None, lk, f"path is a {lk}"
    if not stat.S_ISREG(st.st_mode):
        return None, "not_regular_file", f"mode={oct(st.st_mode)}"
    if st.st_nlink != 1:
        return None, "hardlink", f"nlink={st.st_nlink}"
    try:
        return _sha256_file(target), None, None
    except OSError as exc:
        return None, "read_error", str(exc)


def _check_group(
    group: str,
    left_root: Path,
    right_root: Path,
    relpaths: tuple[str, ...],
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, dict[str, str | None]]]:
    matched = 0
    findings: list[dict[str, Any]] = []
    observed: dict[str, dict[str, str | None]] = {}

    left_root_err = _inspect_root(left_root)
    right_root_err = _inspect_root(right_root)
    if left_root_err is not None:
        findings.append({"group": group, "relpath": ".", "side": "left", "kind": left_root_err, "detail": str(left_root)})
    if right_root_err is not None:
        findings.append({"group": group, "relpath": ".", "side": "right", "kind": right_root_err, "detail": str(right_root)})

    same_root = False
    if left_root_err is None and right_root_err is None:
        try:
            same_root = os.path.samefile(left_root, right_root)
        except OSError as exc:
            findings.append({"group": group, "relpath": ".", "kind": "read_error", "detail": str(exc)})
            same_root = True
        else:
            if same_root:
                findings.append(
                    {
                        "group": group,
                        "relpath": ".",
                        "kind": "same_root",
                        "detail": f"left and right refer to the same directory: {left_root} == {right_root}",
                    }
                )

    if left_root_err is None and right_root_err is None and not same_root:
        for rel in relpaths:
            l_hash, l_err, l_detail = _inspect_file(left_root, rel)
            r_hash, r_err, r_detail = _inspect_file(right_root, rel)
            observed[rel] = {"left": l_hash, "right": r_hash}
            if l_err is not None:
                findings.append({"group": group, "relpath": rel, "side": "left", "kind": l_err, "detail": l_detail})
            if r_err is not None:
                findings.append({"group": group, "relpath": rel, "side": "right", "kind": r_err, "detail": r_detail})
            if l_err is None and r_err is None:
                if l_hash == r_hash:
                    matched += 1
                else:
                    findings.append(
                        {
                            "group": group,
                            "relpath": rel,
                            "kind": "mismatch",
                            "left_sha256": l_hash,
                            "right_sha256": r_hash,
                        }
                    )

    info = {
        "left_root": str(left_root),
        "right_root": str(right_root),
        "matched": matched,
        "total": len(relpaths),
        "ok": len(findings) == 0,
    }
    return info, findings, observed


def _is_hex64(value: Any) -> bool:
    if not isinstance(value, str) or len(value) != 64:
        return False
    return all(ch in "0123456789abcdefABCDEF" for ch in value)


def _validate_pin_file(pin_path: Path) -> str | None:
    try:
        st = os.lstat(pin_path)
    except FileNotFoundError:
        return f"pin file missing: {pin_path}"
    except OSError as exc:
        return f"pin file unreadable: {exc}"
    lk = _link_kind(st)
    if lk is not None:
        return f"pin file is a {lk}: {pin_path}"
    if not stat.S_ISREG(st.st_mode):
        return f"pin file is not regular: {pin_path}"
    if st.st_nlink != 1:
        return f"pin file is hardlinked (nlink={st.st_nlink}): {pin_path}"
    return None


def _no_duplicate_json_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, val in pairs:
        if key in obj:
            raise ValueError(f"duplicate json key: {key!r}")
        obj[key] = val
    return obj


def _load_engine_pin(pin_path: Path) -> tuple[dict[str, tuple[str, str]] | None, str | None]:
    err = _validate_pin_file(pin_path)
    if err is not None:
        return None, err
    raw: dict[str, str] = {}
    try:
        lines = pin_path.read_text(encoding="utf-8").splitlines()
    except (OSError, UnicodeError) as exc:
        return None, f"pin read/decode error: {exc}"
    for lineno, line in enumerate(lines, 1):
        if not line.strip():
            continue
        parts = line.split("  ", 1)
        if len(parts) != 2 or not _is_hex64(parts[0]):
            return None, f"malformed pin line {lineno} in {pin_path}"
        key = parts[1]
        if key in raw:
            return None, f"duplicate pin entry {key!r} at line {lineno} in {pin_path}"
        raw[key] = parts[0].lower()
    mapping: dict[str, tuple[str, str]] = {}
    for rel in ENGINE_SHARED_FILES:
        l_exp = raw.get(f"claude/{rel}")
        r_exp = raw.get(f"shadi/{rel}")
        if l_exp is None or r_exp is None:
            return None, f"engine pin missing shared entry: {rel}"
        mapping[rel] = (l_exp, r_exp)
    return mapping, None


def _load_js_pin(pin_path: Path) -> tuple[dict[str, tuple[str, str]] | None, str | None]:
    err = _validate_pin_file(pin_path)
    if err is not None:
        return None, err
    try:
        payload = json.loads(pin_path.read_text(encoding="utf-8"), object_pairs_hook=_no_duplicate_json_pairs)
    except (OSError, UnicodeError, ValueError) as exc:
        return None, f"js pin parse/decode error: {exc}"
    sha_map = payload.get("sha256") if isinstance(payload, dict) else None
    if not isinstance(sha_map, dict):
        return None, f"js pin missing sha256 object: {pin_path}"
    mapping: dict[str, tuple[str, str]] = {}
    for rel in JS_SHARED_FILES:
        exp = sha_map.get(rel)
        if not _is_hex64(exp):
            return None, f"js pin missing/invalid hash for: {rel}"
        digest = exp.lower()
        mapping[rel] = (digest, digest)
    return mapping, None


def _check_frozen_group(
    group: str,
    relpaths: tuple[str, ...],
    observed: dict[str, dict[str, str | None]],
    pin_path: Path,
    pin_map: dict[str, tuple[str, str]] | None,
    pin_err: str | None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    findings: list[dict[str, Any]] = []
    if pin_err is not None or pin_map is None:
        findings.append({"group": group, "relpath": ".", "kind": "pin_error", "detail": pin_err or "invalid pin"})
        return {"pin_path": str(pin_path), "matched_pairs": 0, "total": len(relpaths), "ok": False}, findings

    matched_pairs = 0
    for rel in relpaths:
        l_exp, r_exp = pin_map[rel]
        obs = observed.get(rel, {"left": None, "right": None})
        pair_ok = True
        for side, expected in (("left", l_exp), ("right", r_exp)):
            actual = obs.get(side)
            if actual is None:
                pair_ok = False
                findings.append(
                    {
                        "group": group,
                        "relpath": rel,
                        "side": side,
                        "kind": "frozen_unverifiable",
                        "expected_sha256": expected,
                    }
                )
            elif actual != expected:
                pair_ok = False
                findings.append(
                    {
                        "group": group,
                        "relpath": rel,
                        "side": side,
                        "kind": "frozen_mismatch",
                        "actual_sha256": actual,
                        "expected_sha256": expected,
                    }
                )
        if pair_ok:
            matched_pairs += 1
    info = {
        "pin_path": str(pin_path),
        "matched_pairs": matched_pairs,
        "total": len(relpaths),
        "ok": len(findings) == 0,
    }
    return info, findings


def check_mirrors(
    *,
    engine_left: Path | None = None,
    engine_right: Path | None = None,
    js_left: Path | None = None,
    js_right: Path | None = None,
    engine_pin: Path | None = None,
    js_pin: Path | None = None,
) -> dict[str, Any]:
    if (engine_left is None) != (engine_right is None):
        raise ValueError("engine_left and engine_right must be provided together")
    if (js_left is None) != (js_right is None):
        raise ValueError("js_left and js_right must be provided together")
    if engine_left is None and js_left is None:
        raise ValueError("at least one mirror pair (engine or js) must be provided")
    if engine_pin is not None and engine_left is None:
        raise ValueError("engine_pin requires engine_left and engine_right")
    if js_pin is not None and js_left is None:
        raise ValueError("js_pin requires js_left and js_right")

    groups: dict[str, Any] = {}
    findings: list[dict[str, Any]] = []
    observed_by_group: dict[str, dict[str, dict[str, str | None]]] = {}

    if engine_left is not None and engine_right is not None:
        g_info, g_findings, g_obs = _check_group("engine", engine_left, engine_right, ENGINE_SHARED_FILES)
        groups["engine"] = g_info
        findings.extend(g_findings)
        observed_by_group["engine"] = g_obs
    if js_left is not None and js_right is not None:
        g_info, g_findings, g_obs = _check_group("js", js_left, js_right, JS_SHARED_FILES)
        groups["js"] = g_info
        findings.extend(g_findings)
        observed_by_group["js"] = g_obs

    frozen_groups: dict[str, Any] = {}
    frozen_findings: list[dict[str, Any]] = []
    if engine_pin is not None and "engine" in observed_by_group:
        pin_map, pin_err = _load_engine_pin(engine_pin)
        f_info, f_findings = _check_frozen_group(
            "engine", ENGINE_SHARED_FILES, observed_by_group["engine"], engine_pin, pin_map, pin_err
        )
        frozen_groups["engine"] = f_info
        frozen_findings.extend(f_findings)
    if js_pin is not None and "js" in observed_by_group:
        pin_map, pin_err = _load_js_pin(js_pin)
        f_info, f_findings = _check_frozen_group(
            "js", JS_SHARED_FILES, observed_by_group["js"], js_pin, pin_map, pin_err
        )
        frozen_groups["js"] = f_info
        frozen_findings.extend(f_findings)

    if not frozen_groups:
        frozen_block: dict[str, Any] = {"status": "not_checked", "ok": None, "groups": {}, "findings": []}
    else:
        has_pin_error = any(f["kind"] == "pin_error" for f in frozen_findings)
        frozen_ok = len(frozen_findings) == 0
        if has_pin_error:
            frozen_status = "error"
        elif frozen_ok:
            frozen_status = "match"
        else:
            frozen_status = "drift"
        frozen_block = {
            "status": frozen_status,
            "ok": frozen_ok,
            "groups": frozen_groups,
            "findings": frozen_findings,
        }

    return {
        "python_optimize": sys.flags.optimize,
        "shared_equality": {
            "ok": bool(groups) and len(findings) == 0,
            "groups": groups,
            "findings": findings,
        },
        "frozen_hashes": frozen_block,
    }


def _format_text(report: dict[str, Any]) -> str:
    eq = report["shared_equality"]
    fr = report["frozen_hashes"]
    eq_parts = [f"{name}={info['matched']}/{info['total']}" for name, info in eq["groups"].items()]
    lines = [
        f"SHARED_EQUALITY: {'PASS' if eq['ok'] else 'FAIL'} (optimize={report['python_optimize']} {' '.join(eq_parts)})"
    ]
    for f in eq["findings"]:
        side = f" [{f['side']}]" if "side" in f else ""
        detail = f.get("detail") or (f"left={f['left_sha256'][:12]} right={f['right_sha256'][:12]}" if "left_sha256" in f else "")
        lines.append(f"  - parity {f['group']}:{f['relpath']}{side} {f['kind']}: {detail}")

    fr_parts = [f"{name}={info['matched_pairs']}/{info['total']}" for name, info in fr["groups"].items()]
    suffix = f" ({' '.join(fr_parts)})" if fr_parts else ""
    lines.append(f"FROZEN_HASHES: {fr['status'].upper()}{suffix}")
    for f in fr["findings"]:
        side = f" [{f['side']}]" if "side" in f else ""
        detail = f.get("detail") or (
            f"actual={str(f.get('actual_sha256'))[:12]} expected={str(f.get('expected_sha256'))[:12]}"
        )
        lines.append(f"  - frozen {f['group']}:{f['relpath']}{side} {f['kind']}: {detail}")
    return "\n".join(lines)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Non-assert mirror parity checker (39 shared engine + 14 JS pairs)")
    parser.add_argument("--engine-left", type=Path, default=None, help="Left engine root (e.g. superbrain/engine)")
    parser.add_argument("--engine-right", type=Path, default=None, help="Right engine root (e.g. shadibrain/engine)")
    parser.add_argument("--js-left", type=Path, default=None, help="Left JS root (e.g. superbrain/bin)")
    parser.add_argument("--js-right", type=Path, default=None, help="Right JS root (e.g. shadibrain/scripts)")
    parser.add_argument("--engine-pin", type=Path, default=None, help="Optional frozen combined.sha256 pin file")
    parser.add_argument("--js-pin", type=Path, default=None, help="Optional frozen manifest.json pin file")
    parser.add_argument(
        "--require-frozen",
        action="store_true",
        help="Also fail exit code if frozen pin hashes differ from live/disposable mirror contents",
    )
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit structured JSON report")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = _build_parser().parse_args(argv)
    if (args.engine_left is None) != (args.engine_right is None):
        print("error: --engine-left and --engine-right must be provided together", file=sys.stderr)
        return 2
    if (args.js_left is None) != (args.js_right is None):
        print("error: --js-left and --js-right must be provided together", file=sys.stderr)
        return 2
    has_engine = args.engine_left is not None
    has_js = args.js_left is not None
    if not has_engine and not has_js:
        print("error: specify at least one mirror pair (--engine-left/--engine-right or --js-left/--js-right)", file=sys.stderr)
        return 2
    if args.engine_pin is not None and not has_engine:
        print("error: --engine-pin requires --engine-left and --engine-right", file=sys.stderr)
        return 2
    if args.js_pin is not None and not has_js:
        print("error: --js-pin requires --js-left and --js-right", file=sys.stderr)
        return 2
    if args.require_frozen and ((has_engine and args.engine_pin is None) or (has_js and args.js_pin is None)):
        print("error: --require-frozen requires a matching pin file for every configured group", file=sys.stderr)
        return 2

    report = check_mirrors(
        engine_left=args.engine_left,
        engine_right=args.engine_right,
        js_left=args.js_left,
        js_right=args.js_right,
        engine_pin=args.engine_pin,
        js_pin=args.js_pin,
    )
    if args.as_json:
        print(json.dumps(report, indent=2))
    else:
        print(_format_text(report))

    if not report["shared_equality"]["ok"]:
        return 1
    if report["frozen_hashes"]["status"] == "error":
        return 1
    if args.require_frozen and report["frozen_hashes"]["ok"] is not True:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
