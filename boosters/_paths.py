#!/usr/bin/env python3
"""Shared portable path resolution for shadibrain zero-token boosters (Python stdlib only)."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any


def claude_dir() -> Path:
    env = os.environ.get("CLAUDE_CONFIG_DIR", "").strip()
    return Path(env).expanduser().resolve() if env else Path.home() / ".claude"


def shadibrain_home() -> Path:
    env = os.environ.get("SHADIBRAIN_HOME", "").strip()
    return Path(env).expanduser().resolve() if env else claude_dir() / "shadibrain"


def runtime_dir() -> Path:
    d = shadibrain_home() / "runtime"
    d.mkdir(parents=True, exist_ok=True)
    return d


def load_config() -> dict[str, Any]:
    cfg_path = Path(os.environ.get("SHADIBRAIN_CONFIG", "").strip() or (shadibrain_home() / "shadibrain.config.json"))
    try:
        if cfg_path.is_file():
            return json.loads(cfg_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}
    return {}


def vault_dir() -> Path | None:
    env = os.environ.get("SHADIBRAIN_VAULT", "").strip()
    if env:
        p = Path(env).expanduser().resolve()
        return p if p.is_dir() else None
    cfg = load_config()
    v = ((cfg.get("memory") or {}).get("vaultDir") or "").strip()
    if v:
        p = Path(v).expanduser().resolve()
        return p if p.is_dir() else None
    return None
