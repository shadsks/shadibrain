#!/usr/bin/env sh
# ShadiBrain AEP Cross-Platform Policy Apply Script (POSIX sh).
# Compiles lattice.base.yaml + tools.txt into <AEP_DIR>/policy.json, lattice.yaml,
# and caw-claude-code.gap using zero-dependency Node.js, then verifies policy.json.
#
# Usage:
#   sh src/aep/aep-apply-policy.sh [outDir]
#
# Environment:
#   SHADIBRAIN_AEP_DIR   Target AEP data directory (default: $HOME/.claude/shadibrain/aep)
#   SHADIBRAIN_AEP_MODE  Optional mode to set after compile (enforce|audit|off)

set -eu

SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
OUT_DIR="${1:-${SHADIBRAIN_AEP_DIR:-${HOME}/.claude/shadibrain/aep}}"
NODE_BIN="${NODE_BIN:-node}"

if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  printf 'aep-apply-policy: node binary not found (%s)\n' "$NODE_BIN" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"
"$NODE_BIN" "$SCRIPT_DIR/aep-build-policy.js" "$OUT_DIR"

if [ ! -f "$OUT_DIR/policy.json" ]; then
  printf 'aep-apply-policy: expected %s/policy.json after compile\n' "$OUT_DIR" >&2
  exit 1
fi

if [ -n "${SHADIBRAIN_AEP_MODE:-}" ]; then
  "$NODE_BIN" "$SCRIPT_DIR/aep-switch.js" "$SHADIBRAIN_AEP_MODE" --aep-dir "$OUT_DIR" --reason "aep-apply-policy"
fi

printf 'aep-apply-policy: applied policy to %s\n' "$OUT_DIR"
