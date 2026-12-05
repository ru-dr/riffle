"""Structured progress events: one JSON line per emit() to the file RIFFLE_EVENTS names; a no-op when unset."""
from __future__ import annotations

import json
import os
import threading
import time

_LOCK = threading.Lock()
_FH = None
_PATH = os.getenv("RIFFLE_EVENTS")


def emit(ev: str, **fields) -> None:
    global _FH
    if not _PATH:
        return
    line = json.dumps({"t": round(time.time(), 3), "ev": ev, **fields}, default=str)
    with _LOCK:
        try:
            if _FH is None:
                _FH = open(_PATH, "a", encoding="utf-8", buffering=1, newline="\n")   # never CRLF: the TUI tracks a byte offset
            _FH.write(line + "\n")
            _FH.flush()
        except OSError:
            pass
