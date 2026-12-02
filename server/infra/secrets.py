"""Where the Axiom testdata / account key comes from.

The key is the ``veyronToken`` inside slot-core's ``TestDataPlugin.js``. Only the *path* of that file travels
through the harness (tool params, execution records, logs); the token itself is read by the engine scripts
(engines/pcpv) at the moment they call Axiom and is never stored or echoed by the harness.

Lookup order — the same as the standalone PCPV tool, so testers keep the key they imported there:
  1. the file given explicitly (tool param ``key_file``)
  2. env ``PCPV_KEY_FILE``
  3. per-user key ``%APPDATA%\\PlayCheck-Portugal-Verification-Tool\\TestDataPlugin.js`` (the tool's "Import key…")
  4. ``engines/pcpv/keys/TestDataPlugin.js`` (internal builds only; git-ignored)
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path

from server.infra import pcpv_runtime

_TOKEN_RE = re.compile(r"veyronToken:\s*'[^']+'")


def user_key_file() -> Path:
    base = os.environ.get("APPDATA") or str(Path.home() / ".config")
    return Path(base) / "PlayCheck-Portugal-Verification-Tool" / "TestDataPlugin.js"


@dataclass
class KeyFile:
    path: Path | None
    source: str          # explicit | PCPV_KEY_FILE | user key | keys folder | "" (none found)
    problem: str = ""    # why there is no usable key ("" when path is usable)

    @property
    def ok(self) -> bool:
        return self.path is not None and not self.problem


def has_veyron_token(path: Path) -> bool:
    try:
        return bool(_TOKEN_RE.search(path.read_text(encoding="utf-8", errors="replace")))
    except OSError:
        return False


def find_testdata_plugin_file(explicit: str | os.PathLike | None = None) -> KeyFile:
    candidates = [
        ("explicit", explicit),
        ("PCPV_KEY_FILE", os.environ.get("PCPV_KEY_FILE")),
        ("user key", user_key_file()),
        ("keys folder", pcpv_runtime.engine_dir() / "keys" / "TestDataPlugin.js"),
    ]
    for source, value in candidates:
        if not value:
            continue
        p = Path(value)
        if not p.is_file():
            if source == "explicit":  # a path the tester typed must exist; no silent fallback
                return KeyFile(None, source, f"key file not found: {p}")
            continue
        if not has_veyron_token(p):
            return KeyFile(p, source, f"{p.name} ({source}) has no veyronToken - use slot-core's TestDataPlugin.js")
        return KeyFile(p, source)
    return KeyFile(None, "", "no TestDataPlugin.js found - import it in the PCPV tool or set PCPV_KEY_FILE")
