"""Masks credentials in anything an MCP client receives (results and error texts)."""
from __future__ import annotations

import re
from typing import Any

MASK = "**redacted**"
SECRET_KEY = re.compile(r"(pass(word|wd|phrase)?$|password|secret|(^|_)token$|access_token|refresh_token|api[_-]?key|private[_-]?key|authorization|credential|^username$|^user_name$)", re.I)
PUBLIC_KEYS = {"token_type"}
INLINE = [
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{8,}"), r"\1" + MASK),
    (re.compile(r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"), MASK),
    (re.compile(r"(?i)((?:password|passwd|secret|token|api[_-]?key)[\"']?\s*[:=]\s*[\"']?)[^\s\"',;}&]{3,}"), r"\1" + MASK),
    (re.compile(r"(?i)([a-z][a-z0-9+.-]*://)[^/\s:@\"']+:[^/\s@\"']+@"), r"\1" + MASK + "@"),
]


def text(value: str) -> str:
    for rx, rep in INLINE:
        value = rx.sub(rep, value)
    return value


def redact(value: Any, secret: bool = False) -> Any:
    if isinstance(value, dict):
        named = str(value.get("name") or value.get("key") or "")  # form schemas: {"name": "password", "default": ...}
        out = {}
        for k, x in value.items():
            hit = secret or (str(k) not in PUBLIC_KEYS and bool(SECRET_KEY.search(str(k))))
            if not hit and k in ("default", "value", "suggested_value") and SECRET_KEY.search(named):
                hit = True
            out[k] = redact(x, hit)
        return out
    if isinstance(value, (list, tuple)):
        return [redact(x, secret) for x in value]
    if isinstance(value, str):
        return MASK if secret and value else text(value)
    return MASK if secret and value is not None and not isinstance(value, bool) else value
