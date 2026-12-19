"""INTERVAL( hh:mm:ss ) and time literals in the write check of edited Control Basic programs."""
import importlib.util
import shutil
import sys
import types
from pathlib import Path

import pytest

PKG = Path(__file__).resolve().parents[1] / "custom_components" / "bas_wiresheet"
_p = types.ModuleType("bwsint")
_p.__path__ = [str(PKG)]
sys.modules["bwsint"] = _p


def _load(name):
    s = importlib.util.spec_from_file_location(f"bwsint.{name}", PKG / f"{name}.py")
    m = importlib.util.module_from_spec(s)
    sys.modules[s.name] = m
    s.loader.exec_module(m)
    return m


imp, tc = _load("t3000_import"), _load("t3000_toolchain")

pytestmark = pytest.mark.skipif(not (PKG / "bin" / "t3000c").exists() and not shutil.which("t3000c"), reason="t3000c not built")


def build(*lines):
    src = "".join(f"{(i + 1) * 10} {x}\r\n" for i, x in enumerate(lines)) + f"{(len(lines) + 1) * 10} END\r\n"
    code = tc.compile_source(src)
    return code, tc.decompile(code)


@pytest.mark.parametrize("lines, targets", [
    (["IF INTERVAL( 00:00:01 ) THEN VAR5 = VAR5 + 1"], ["VAR5"]),
    (["IF INTERVAL( 00:00:01 ) THEN GOTO 30", "GOTO 40", "VAR5 = VAR5 + 1"], ["VAR5"]),
    (["T = 0", "IF INTERVAL( 00:00:10 ) THEN T = 1", "IF T = 1 THEN VAR6 = 2"], ["VAR6"]),
    (["IF INTERVAL( 00:01:00 ) THEN OUT3 = 1"], ["OUT3"]),
    (["IF TIME-ON( IN1 ) > 00:05:00 THEN VAR2 = 1"], ["VAR2"]),
])
def test_interval_lines_are_understood(lines, targets):
    code, listing = build(*lines)
    got = imp.program_targets(code, listing)
    assert got["unknown"] == []
    assert got["targets"] == targets  # an output written under INTERVAL is still reported to the point guard


def test_interval_is_documented_as_unmapped_code():
    code, listing = build("IF INTERVAL( 00:00:01 ) THEN VAR5 = VAR5 + 1", "VAR6 = IN1")
    sheet = imp.code_to_sheet(code, listing, sheet_id="t", name="t", instance=1, slot=1)["sheet"]
    unmapped = [b for b in sheet["blocks"] if b["type"] == "cb_unmapped"]
    assert len(unmapped) == 1
    assert any(b["type"] == "t3_write" and b["params"]["point"] == "VAR6" for b in sheet["blocks"])
