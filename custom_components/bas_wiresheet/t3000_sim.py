"""Virtual TEMCO controller (T3-BB by default) that runs inside Home Assistant, for tests without hardware.

It answers the same BACnet/IP requests as a real T3 panel (ReadProperty for the identity, TEMCO private transfer
for programs, points, schedules, PID loops, alarms, monitors and settings), so every panel and MCP tool works on it
unchanged: read, upload, start, stop and remove programs, edit points, schedules and PID loops, acknowledge alarms.

Programs really run: the byte code goes to T3000's own interpreter (decode.c, pin e2cc801d, `bin/t3000sim`), which
scans every running slot against one shared OUT/IN/VAR table, like the panel firmware. Points in manual keep
their value. Weekly and annual routines follow the clock, PID controllers compute their output. Inputs read a
simulated sensor value (set from the panel or a service, or bound to a Home Assistant entity); a sensor set to
open or short raises the firmware alarm a real panel raises. Everything is kept in Home Assistant storage, so the
virtual controller keeps its programs and points over a restart, as a real panel keeps them in flash.

It listens on 127.0.0.1 by default and never sends anything to the network on its own.
"""
from __future__ import annotations

import asyncio
import logging
import os
import struct
import time
from pathlib import Path
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from . import t3000_bacnet as tb
from . import t3000_points as tp
from .t3000_policy import MODEL_PROFILES

_LOGGER = logging.getLogger(__name__)

ENGINE = Path(__file__).parent / "bin" / "t3000sim"
DEFAULT_PORT = 47850
STORE_VERSION = 1
SAVE_DELAY_S = 5
CODE_SETTLE_S = 2.0            # a slot's code is loaded into the engine once no packet was written to it for this long
ENGINE_TIMEOUT_S = 5

# command: (record size, record count); writes are command + 100
TABLE_SIZES = {1: (45, 64), 2: (46, 64), 3: (39, 128), 4: (28, 16), 5: (42, 8), 6: (33, 4), 10: (104, 12), 13: (102, 16),
               17: (144, 8), 18: (46, 4), 41: (72, 8), 98: (400, 1)}
KIND_CMD = {"OUT": 1, "IN": 2, "VAR": 3}
POINT_CMD = {1: "OUT", 2: "IN", 3: "VAR"}
VALUE = 30                     # S32 value x 1000, same offset in OUT, IN and VAR
SENSOR_STATES = ("ok", "open", "short")
ERR = lambda invoke, code=4: bytes([0x60, invoke, code])  # noqa: E731  (reject: 4 = parameter out of range, 9 = unknown service)


def _put_text(buf: bytearray, start: int, length: int, text: str) -> None:
    buf[start:start + length] = text.encode("latin-1", "replace")[:length - 1].ljust(length, b"\0")


def _s32(buf: bytes, off: int) -> int:
    return struct.unpack_from("<i", buf, off)[0]


def factory_tables(model: str, instance: int, name: str, bind: str) -> dict[int, list[bytearray]]:
    """Records as a new panel of this model has them: physical inputs 10K Type2 °F, digital and analog outputs per the
    model's IO table, variables unused."""
    prof = MODEL_PROFILES.get(model) or MODEL_PROFILES["T3-BB"]
    t = {cmd: [bytearray(size) for _ in range(count)] for cmd, (size, count) in TABLE_SIZES.items()}
    t[41] = [bytearray([255] * 72) for _ in range(8)]
    o = tp.OFFSETS
    for i, rec in enumerate(t[2]):
        _put_text(rec, 0, 21, f"Input {i + 1}")
        _put_text(rec, 21, 9, f"IN{i + 1}")
        if i < prof["inputs"]:
            rec[o["IN"]["digital_analog"]] = 1
            rec[o["IN"]["range"]] = 4              # 10K Type2 °F
            rec[o["IN"]["filter"]] = 5
            struct.pack_into("<i", rec, VALUE, 70000)
    d0, d1 = prof["out_digital"]
    a0, a1 = prof["out_analog"]
    for i, rec in enumerate(t[1]):
        n = i + 1
        _put_text(rec, 0, 19, f"Output {n}")
        _put_text(rec, 21, 9, f"OUT{n}")
        if d0 <= n <= d1:
            rec[o["OUT"]["range"]] = 1             # Off/On
            rec[o["OUT"]["hw_switch"]] = 1         # HOA switch in AUTO
        elif a0 <= n <= a1:
            rec[o["OUT"]["digital_analog"]] = 1
            rec[o["OUT"]["range"]] = 1             # 0-10 V
            rec[o["OUT"]["hw_switch"]] = 1
    for i, rec in enumerate(t[3]):
        _put_text(rec, 0, 21, f"Variable {i + 1}")
        _put_text(rec, 21, 9, f"VAR{i + 1}")
        rec[o["VAR"]["digital_analog"]] = 1
    for i, rec in enumerate(t[4]):
        rec[22], rec[24], rec[25] = 1, 10, 1       # sample 1 s, proportional band 10, reset 1 repeat/hour
    for i, rec in enumerate(t[5]):
        _put_text(rec, 0, 21, f"Schedule {i + 1}")
        _put_text(rec, 21, 9, f"SCH{i + 1}")
    for i, rec in enumerate(t[6]):
        _put_text(rec, 0, 21, f"Holiday {i + 1}")
        _put_text(rec, 21, 9, f"AR{i + 1}")
    st = t[98][0]
    try:
        st[0:4] = bytes(int(x) for x in bind.split("."))
    except ValueError:
        st[0:4] = bytes([127, 0, 0, 1])
    st[38:41] = bytes([7, 0, 1])                   # COM0 Modbus Master, COM1 unused, COM2 BACnet MS/TP (factory)
    st[44:47] = bytes([9, 9, 9])                   # 115200 bit/s
    _put_text(st, 52, 20, name)
    st[73] = 1                                     # panel number
    return t


def factory_programs() -> list[bytearray]:
    out = []
    for i in range(16):
        p = bytearray(tb.PROGRAM_POINT_SIZE)
        _put_text(p, 0, 21, f"Program {i + 1}")
        _put_text(p, 21, 9, f"PRG{i + 1}")
        out.append(p)
    return out


class _Udp(asyncio.DatagramProtocol):
    def __init__(self, sim: "VirtualController") -> None:
        self.sim = sim
        self.transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport) -> None:
        self.transport = transport

    def datagram_received(self, frame: bytes, addr) -> None:
        try:
            reply = self.sim.handle_frame(frame)
        except Exception:  # a malformed request must never stop the controller
            _LOGGER.debug("Virtual controller %s: bad request %s", self.sim.instance, frame.hex(), exc_info=True)
            return
        if reply is not None and self.transport is not None:
            self.transport.sendto(reply, addr)


class Engine:
    """T3000's interpreter as a long-running process (bin/t3000sim)."""

    def __init__(self) -> None:
        self.proc: asyncio.subprocess.Process | None = None
        self.error: str | None = None
        self.lock = asyncio.Lock()

    async def start(self) -> bool:
        if not ENGINE.is_file():
            self.error = "T3000 engine bin/t3000sim is not installed: programs are stored but do not run"
            return False
        if not os.access(ENGINE, os.X_OK):
            ENGINE.chmod(0o755)
        try:
            self.proc = await asyncio.create_subprocess_exec(str(ENGINE), stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                             stderr=asyncio.subprocess.DEVNULL)
            await self.cmd("dump")
        except (OSError, asyncio.TimeoutError, ConnectionError) as err:
            self.error = f"T3000 engine cannot run on this host ({err}): programs are stored but do not run"
            await self.stop()
            return False
        self.error = None
        return True

    async def cmd(self, *lines: str) -> list[str]:
        """Send commands; returns every answer line (each command ends with '.')."""
        if self.proc is None or self.proc.stdin is None or self.proc.stdout is None:
            raise ConnectionError("engine not running")
        async with self.lock:
            self.proc.stdin.write(("\n".join(lines) + "\n").encode())
            await self.proc.stdin.drain()
            out: list[str] = []
            left = len(lines)
            while left:
                raw = await asyncio.wait_for(self.proc.stdout.readline(), ENGINE_TIMEOUT_S)
                if not raw:
                    raise ConnectionError("engine stopped")
                text = raw.decode("latin-1").rstrip("\n")
                if text == ".":
                    left -= 1
                else:
                    out.append(text)
            return out

    async def stop(self) -> None:
        if self.proc is not None:
            try:
                self.proc.kill()
                await self.proc.wait()
            except ProcessLookupError:
                pass
            self.proc = None


class VirtualController:
    def __init__(self, hass: HomeAssistant, instance: int, cfg: dict) -> None:
        self.hass = hass
        self.instance = int(instance)
        self.name = cfg.get("name") or f"Virtual {cfg.get('model', 'T3-BB')} {instance}"
        self.model = cfg.get("model") or "T3-BB"
        self.bind = cfg.get("bind") or "127.0.0.1"
        self.port = int(cfg.get("port") or DEFAULT_PORT)
        self.scan_ms = int(cfg.get("scan_ms") or 1000)
        self.bindings: dict[int, str] = {int(k): v for k, v in (cfg.get("inputs") or {}).items()}
        self.store: Store = Store(hass, STORE_VERSION, f"bas_wiresheet.simulator_{self.instance}")
        self.tables: dict[int, list[bytearray]] = {}
        self.code = [bytearray(tb.CODE_SIZE) for _ in range(16)]
        self.programs = factory_programs()
        self.sensors: list[dict] = []
        self.engine = Engine()
        self.udp: asyncio.DatagramTransport | None = None
        self._task: asyncio.Task | None = None
        self._loaded: dict[int, bytes] = {}           # slot -> code image running in the engine
        self._live: dict[int, bytes] = {}             # slot -> code area as the engine holds it after the last scan (timers, locals)
        self._code_written: dict[int, float] = {}     # slot -> time of the last code packet written
        self._bad: dict[int, bytes] = {}              # slot -> image that stopped the engine (not loaded again)
        self._new_loads: list[int] = []
        self._pushed: dict[tuple[str, int], tuple[int, int]] = {}
        self.scans = 0
        self.requests = 0
        self.last_scan_ms = 0.0
        self.program_errors: dict[int, str] = {}
        self.started_at: float | None = None
        self.last_error: str | None = None

    # ---------------- lifecycle ----------------

    @property
    def address(self) -> str:
        host = "127.0.0.1" if self.bind in ("0.0.0.0", "") else self.bind
        return f"{host}:{self.port}"

    async def start(self) -> None:
        saved = await self.store.async_load()
        self._restore(saved)
        loop = asyncio.get_running_loop()
        self.udp, _ = await loop.create_datagram_endpoint(lambda: _Udp(self), local_addr=(self.bind, self.port))
        await self.engine.start()
        if self.engine.error:
            _LOGGER.warning("Virtual controller %s: %s", self.instance, self.engine.error)
        self.started_at = time.time()
        self._task = asyncio.create_task(self._scan_loop(), name=f"bas_wiresheet simulator {self.instance}")
        _LOGGER.info("BAS Wire Sheet: virtual %s %s listening on %s", self.model, self.instance, self.address)

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        if self.udp:
            self.udp.close()
            self.udp = None
        await self.engine.stop()
        self._loaded.clear()
        self._live.clear()
        self._pushed.clear()
        await self.store.async_save(self._snapshot())

    async def power_cycle(self) -> None:
        """Like switching the panel off and on: programs restart from their first scan, values are kept."""
        await self.engine.stop()
        self._loaded.clear()
        self._live.clear()
        self._pushed.clear()
        await self.engine.start()

    async def factory_reset(self) -> None:
        await self.engine.stop()
        self._restore(None)
        self._loaded.clear()
        self._live.clear()
        self._pushed.clear()
        await self.engine.start()
        await self.store.async_save(self._snapshot())

    def _restore(self, saved: dict | None) -> None:
        self.tables = factory_tables(self.model, self.instance, self.name, self.bind)
        self.code = [bytearray(tb.CODE_SIZE) for _ in range(16)]
        self.programs = factory_programs()
        n_in = TABLE_SIZES[2][1]
        self.sensors = [{"value": _s32(self.tables[2][i], VALUE) / 1000, "status": "ok"} for i in range(n_in)]
        if not saved or saved.get("model") != self.model:
            return
        for cmd, recs in (saved.get("tables") or {}).items():
            cmd = int(cmd)
            if cmd in self.tables:
                size, count = TABLE_SIZES[cmd]
                for i, h in enumerate(recs[:count]):
                    raw = bytes.fromhex(h)
                    if len(raw) == size:
                        self.tables[cmd][i] = bytearray(raw)
        for i, h in enumerate((saved.get("code") or [])[:16]):
            raw = bytes.fromhex(h)
            if len(raw) == tb.CODE_SIZE:
                self.code[i] = bytearray(raw)
        for i, h in enumerate((saved.get("programs") or [])[:16]):
            raw = bytes.fromhex(h)
            if len(raw) == tb.PROGRAM_POINT_SIZE:
                self.programs[i] = bytearray(raw)
        for i, s in enumerate((saved.get("sensors") or [])[:n_in]):
            if s.get("status") in SENSOR_STATES:
                self.sensors[i] = {"value": float(s.get("value") or 0), "status": s["status"]}

    def _snapshot(self) -> dict:
        return {"model": self.model, "tables": {str(c): [r.hex() for r in recs] for c, recs in self.tables.items()},
                "code": [c.hex() for c in self.code], "programs": [p.hex() for p in self.programs], "sensors": self.sensors}

    def _changed(self) -> None:
        self.store.async_delay_save(self._snapshot, SAVE_DELAY_S)

    # ---------------- BACnet ----------------

    def handle_frame(self, frame: bytes) -> bytes | None:
        if len(frame) < 6 or frame[0] != 0x81:
            return None
        if frame[5] & 0x20:   # addressed to a remote network: not this station
            return None
        if frame[1] == 0x0B:  # broadcast: same layout as unicast
            frame = bytes([0x81, 0x0A]) + frame[2:]
        apdu = tb.strip_bvll(frame)
        if not apdu:
            return None
        if apdu[0] >> 4 == 1 and len(apdu) > 1 and apdu[1] == 8:      # Who-Is
            return self._i_am(apdu[2:])
        if apdu[0] >> 4 != 0 or len(apdu) < 4:
            return None
        self.requests += 1
        reply = self.handle(apdu[2], apdu[3], apdu[4:])
        return None if reply is None else tb.bvll(reply, expect_reply=False)

    def _i_am(self, body: bytes) -> bytes | None:
        if body:      # Who-Is with a range: answer only inside it
            try:
                lo, i = _ctx_uint(body, 0, 0)
                hi, _ = _ctx_uint(body, i, 1)
            except ValueError:
                return None
            if not lo <= self.instance <= hi:
                return None
        oid = struct.pack(">I", (8 << 22) | self.instance)
        apdu = bytes([0x10, 0x00, 0xC4]) + oid + bytes([0x22, 0x05, 0xC4, 0x91, 0x03, 0x22]) + tb.VENDOR_ID.to_bytes(2, "big")
        return bytes([0x81, 0x0B]) + (len(apdu) + 6).to_bytes(2, "big") + bytes([0x01, 0x00]) + apdu

    def _read_property(self, invoke: int, service: int, body: bytes) -> bytes:
        if len(body) < 7 or body[0] != 0x0C:
            return ERR(invoke, 9)
        otype_inst = struct.unpack(">I", body[1:5])[0]
        if otype_inst >> 22 != 8 or (otype_inst & 0x3FFFFF) not in (self.instance, 4194303):
            return bytes([0x50, invoke, service, 0x91, 0x01, 0x91, 0x1F])      # error: object, unknown-object
        prop = body[6]
        oid = struct.pack(">I", (8 << 22) | self.instance)
        head = bytes([0x30, invoke, service, 0x0C]) + oid + bytes([0x19, prop, 0x3E])

        def text(s: str) -> bytes:
            data = b"\0" + s.encode("latin-1", "replace")
            return bytes([0x75, len(data)]) + data if len(data) < 254 else bytes([0x75, 0xFE]) + len(data).to_bytes(2, "big") + data
        values = {75: bytes([0xC4]) + oid, 77: text(self.name), 70: text(self.model), 121: text("Temco Controls"),
                  120: bytes([0x22]) + tb.VENDOR_ID.to_bytes(2, "big"), 44: text("BAS Wire Sheet virtual controller"),
                  12: text("virtual"), 112: bytes([0x91, 0x00])}
        if prop not in values:
            return bytes([0x50, invoke, service, 0x91, 0x02, 0x91, 0x20])      # error: property, unknown-property
        return head + values[prop] + bytes([0x3F])

    def write_ack(self, invoke: int, service: int) -> bytes:
        """As T3 firmware answers a write: a ComplexACK whose result block is not an octet string."""
        return bytes([0x30, invoke, service, 0x0A, 0x01, 0x04, 0x19, 0x01, 0x2E, 0x21, 0x01, 0x2F])

    def handle(self, invoke: int, service: int, body: bytes) -> bytes | None:
        if service == tb.SERVICE_READ_PROPERTY:
            return self._read_property(invoke, service, body)
        if service != tb.SERVICE_PRIVATE_TRANSFER:
            return ERR(invoke, 9)
        data = tb.parse_private(body)
        if len(data) < 7:
            return ERR(invoke)
        total, command, start, end, entity = tb.HEADER.unpack(data[:7])
        ack = lambda payload: bytes([0x30, invoke, service]) + tb.private_params(payload)  # noqa: E731
        base = command % 100
        if base in self.tables and command not in (tb.READPROGRAMCODE, tb.WRITEPROGRAMCODE, tb.READPROGRAM, tb.WRITEPROGRAM):
            table = self.tables[base]
            size = len(table[0])
            if command < 100:                  # range read start..end, as T3 firmware answers
                if end < start or end >= len(table) or entity != size:
                    return ERR(invoke)
                payload = b"".join(bytes(table[k]) for k in range(start, end + 1))
                return ack(tb.HEADER.pack(7 + len(payload), command, start, end, entity) + payload)
            if start != end or start >= len(table) or entity != size or total != 7 + size or len(data) != 7 + size:
                return ERR(invoke)
            self._write_record(base, start, bytearray(data[7:]))
            return self.write_ack(invoke, service)
        if start != end or start > 15:
            return ERR(invoke)
        if command == tb.READPROGRAM:
            return ack(tb.header(7 + tb.PROGRAM_POINT_SIZE, command, start, entity) + bytes(self.programs[start]))
        if command == tb.WRITEPROGRAM:
            if total != 7 + tb.PROGRAM_POINT_SIZE or len(data) != total or entity != tb.PROGRAM_POINT_SIZE:
                return ERR(invoke)
            rec = bytearray(data[7:])
            rec[35] = self.programs[start][35]        # the error byte belongs to the firmware
            self.programs[start] = rec
            self._changed()
            return self.write_ack(invoke, service)
        packet = entity >> 9
        if entity & 0x1FF != tb.PACKET or packet > 4:
            return ERR(invoke)
        if command == tb.READPROGRAMCODE:
            return ack(tb.header(7 + tb.PACKET, command, start, entity) + self._code_area(start)[packet * tb.PACKET:(packet + 1) * tb.PACKET])
        if command == tb.WRITEPROGRAMCODE:
            if total != 7 + tb.PACKET or len(data) != total:
                return ERR(invoke)
            self.code[start][packet * tb.PACKET:(packet + 1) * tb.PACKET] = data[7:]
            self._code_written[start] = time.monotonic()
            self._changed()
            return self.write_ack(invoke, service)
        return ERR(invoke, 9)

    def _code_area(self, slot: int) -> bytes:
        """What a read of the program code returns. Like a real panel, a running program keeps its timers and local
        variables inside its code area; new code that is still arriving reads back exactly as written."""
        image = bytes(self.code[slot])
        if slot in self._live and self._loaded.get(slot) == image:
            return self._live[slot]
        return image

    def _write_record(self, base: int, index: int, rec: bytearray) -> None:
        old = self.tables[base][index]
        if base == 2:
            o = tp.OFFSETS["IN"]
            # the firmware owns the sensor status bits and, in auto, the value
            rec[o["decom"]] = (rec[o["decom"]] & 0xF0) | (old[o["decom"]] & 0x0F)
            if not rec[o["auto_manual"]]:
                rec[VALUE:VALUE + 4] = old[VALUE:VALUE + 4]
        elif base == 13:
            if rec[10]:                    # a deleted alarm frees its entry
                rec = bytearray(len(rec))
        elif base == 98:
            rec[0:4] = old[0:4]            # the IP address is the host's, not the record's
        self.tables[base][index] = rec
        self._changed()

    # ---------------- simulated field devices ----------------

    def set_sensor(self, index: int, value: float | None = None, status: str | None = None) -> dict:
        if not 1 <= index <= len(self.sensors):
            raise ValueError(f"IN{index} does not exist (1-{len(self.sensors)})")
        if status is not None and status not in SENSOR_STATES:
            raise ValueError("status must be ok, open or short")
        s = self.sensors[index - 1]
        if value is not None:
            s["value"] = float(value)
        if status is not None:
            s["status"] = status
        self._apply_inputs()
        self._changed()
        return {"index": index, **s}

    def _apply_inputs(self) -> None:
        o = tp.OFFSETS["IN"]
        prof = MODEL_PROFILES.get(self.model) or MODEL_PROFILES["T3-BB"]
        now = int(time.time())
        for i, rec in enumerate(self.tables[2]):
            s = self.sensors[i]
            ent = self.bindings.get(i + 1)
            if ent:
                st = self.hass.states.get(ent)
                if st is None or st.state in ("unknown", "unavailable"):
                    s["status"] = "open"
                else:
                    try:
                        s["value"] = float(st.state) if st.state not in ("on", "off") else (1.0 if st.state == "on" else 0.0)
                        s["status"] = "ok"
                    except ValueError:
                        s["status"] = "open"
            old = rec[o["decom"]] & 0x0F
            new = SENSOR_STATES.index(s["status"]) if i < prof["inputs"] and rec[o["range"]] else 0
            if new != old:
                rec[o["decom"]] = (rec[o["decom"]] & 0xF0) | new
                if new:
                    self._raise_alarm(f"{'Open' if new == 1 else 'Short'} circuit on IN{i + 1},", i, now)
            if rec[o["auto_manual"]]:
                continue
            if new:
                continue                                    # a failed sensor keeps the last good value
            cal = (rec[o["calibration_h"]] * 256 + rec[o["calibration_l"]]) / 10.0
            cal = -cal if rec[o["calibration_sign"]] else cal
            v = s["value"] + cal
            if not rec[o["digital_analog"]]:
                v = 1.0 if v else 0.0
            struct.pack_into("<i", rec, VALUE, int(round(v * 1000)))

    def _raise_alarm(self, message: str, input_index: int, now: int) -> None:
        alarms = self.tables[13]
        for rec in alarms:
            if rec[7] and not rec[10] and rec[19:78].split(b"\0")[0].decode("latin-1") == message:
                return                                       # already active
        slot = next((i for i, r in enumerate(alarms) if not any(r)), None)
        if slot is None:
            slot = min(range(len(alarms)), key=lambda i: struct.unpack_from("<I", alarms[i], 14)[0])
        rec = bytearray(TABLE_SIZES[13][0])
        rec[0], rec[1], rec[2] = input_index & 0xFF, 2, self.tables[98][0][73]
        rec[7], rec[11], rec[13] = 1, 2, 1
        struct.pack_into("<I", rec, 14, now)
        data = message.encode("latin-1")[:58]
        rec[18] = len(data)
        rec[19:19 + len(data)] = data
        struct.pack_into("<H", rec, 85, (max((struct.unpack_from("<H", r, 85)[0] for r in alarms), default=0) + 1) & 0xFFFF)
        rec[87], rec[88] = 255, self.tables[98][0][73]
        alarms[slot] = rec

    # ---------------- scan ----------------

    async def _scan_loop(self) -> None:
        last = time.monotonic()
        while True:
            await asyncio.sleep(self.scan_ms / 1000)
            now = time.monotonic()
            dt_ms = int(round((now - last) * 1000))
            last = now
            try:
                await self.scan(dt_ms)
            except asyncio.CancelledError:
                raise
            except Exception as err:  # keep scanning; report the fault in the status
                self.last_error = str(err)
                _LOGGER.warning("Virtual controller %s scan failed: %s", self.instance, err)
                if isinstance(err, ConnectionError | asyncio.TimeoutError):
                    await self.recover_engine()

    async def recover_engine(self) -> None:
        """The interpreter stopped or hung: restart it without the program that was loaded in that scan."""
        for slot in self._new_loads:
            self._bad[slot] = self._loaded.get(slot, b"")
            self.program_errors[slot + 1] = "stopped the interpreter; not run again until its code changes"
            self.programs[slot][35] = 1
        self._new_loads = []
        await self.engine.stop()
        self._loaded.clear()
        self._live.clear()
        self._pushed.clear()
        await self.engine.start()

    async def scan(self, dt_ms: int) -> None:
        t0 = time.monotonic()
        self._apply_inputs()
        self._schedules()
        self._pid(dt_ms / 1000)
        if self.engine.proc is not None:
            await self._engine_scan(dt_ms)
        self.scans += 1
        self.last_scan_ms = round((time.monotonic() - t0) * 1000, 1)

    async def _engine_scan(self, dt_ms: int) -> None:
        lines: list[str] = []
        self._new_loads = []
        mono = time.monotonic()
        # programs: load the ones switched on (again when their code changed), unload the ones switched off
        for slot in range(16):
            on = self.programs[slot][tb.ON_OFF_OFFSET] != 0
            used = tb.code_used_length(bytes(self.code[slot])) if any(self.code[slot]) else 0
            image = bytes(self.code[slot])
            if self._bad.get(slot) not in (None, image):
                del self._bad[slot]                       # new code: try again
                self.program_errors.pop(slot + 1, None)
            if on and used and self._bad.get(slot) is None:
                if mono - self._code_written.get(slot, 0.0) < CODE_SETTLE_S:
                    continue                              # packets still arriving: keep running the previous code
                if self._loaded.get(slot) != image:
                    lines.append(f"load {slot + 1} {image.hex()}")
                    self._loaded[slot] = image
                    self._live.pop(slot, None)
                    self._new_loads.append(slot)
                    self.program_errors.pop(slot + 1, None)
            elif slot in self._loaded:
                lines.append(f"unload {slot + 1}")
                del self._loaded[slot]
                self._live.pop(slot, None)
        for kind, cmd in KIND_CMD.items():
            am = tp.OFFSETS[kind]["auto_manual"]
            for i, rec in enumerate(self.tables[cmd]):
                state = (_s32(rec, VALUE), rec[am])
                if self._pushed.get((kind, i)) != state:
                    lines.append(f"set {kind} {i + 1} {state[0]}")
                    lines.append(f"man {kind} {i + 1} {1 if state[1] else 0}")
                    self._pushed[(kind, i)] = state
        now = dt_util.now()
        lines.append(f"clock {now.year} {now.month} {now.day} {now.hour} {now.minute} {now.second} {now.isoweekday() % 7} {now.timetuple().tm_yday}")
        lines.append(f"tick {dt_ms}")
        lines.append("dump")
        out = await self.engine.cmd(*lines)
        rows: dict[str, list[str]] = {}
        for text in out:
            if text.startswith("err "):
                what = text[4:]
                if what.isdigit():
                    slot = int(what)
                    self.program_errors[slot] = "runtime error"
                    self.programs[slot - 1][35] = 1
                continue
            head, _, rest = text.partition(" ")
            rows[head] = rest.split()
        changed = False
        for kind, cmd in KIND_CMD.items():
            if kind == "IN":
                continue
            values = rows.get(kind) or []
            o = tp.OFFSETS[kind]
            for n in rows.get(f"W{kind}") or []:
                i = int(n) - 1
                rec = self.tables[cmd][i]
                if rec[o["auto_manual"]] or i >= len(values):
                    continue
                raw = int(values[i])
                if not rec[o["digital_analog"]]:
                    raw = 1000 if raw else 0
                if _s32(rec, VALUE) != raw:
                    struct.pack_into("<i", rec, VALUE, raw)
                    changed = True
                self._pushed[(kind, i)] = (raw, rec[o["auto_manual"]])
        self._new_loads = []
        running = list(self._loaded)
        if running:
            images = await self.engine.cmd(*(f"code {slot + 1}" for slot in running))
            self._live.update({slot: bytes.fromhex(text).ljust(tb.CODE_SIZE, b"\0") for slot, text in zip(running, images, strict=True)})
        for slot in self._loaded:
            if slot + 1 not in self.program_errors:
                self.programs[slot][35] = 0
        if changed:
            self._changed()

    def _point_value(self, raw: bytes) -> int | None:
        cmd = {1: 1, 2: 2, 3: 3}.get(raw[1])
        if cmd is None or raw[0] >= len(self.tables[cmd]):
            return None
        return _s32(self.tables[cmd][raw[0]], VALUE)

    def _schedules(self) -> None:
        now = dt_util.now()
        doy = now.timetuple().tm_yday
        holiday = None
        for i, rec in enumerate(self.tables[6]):
            days = self.tables[18][i]
            today = bool(days[doy // 8] & (1 << (doy % 8)))
            if not rec[31]:            # auto: the annual routine follows its calendar
                rec[30] = 1 if today else 0
            if rec[30] and holiday is None:
                holiday = 7
        minute = now.hour * 60 + now.minute
        for i, rec in enumerate(self.tables[5]):
            if rec[31]:                # manual: the operator owns the value
                continue
            times, flags = self.tables[17][i], self.tables[41][i]
            day = holiday if holiday is not None else now.weekday()
            state, best = 0, -1
            for row in range(8):
                flag = flags[day * 8 + row]
                if flag not in (0, 1):
                    continue
                m, h = times[day * 16 + row * 2], times[day * 16 + row * 2 + 1]
                at = h * 60 + m
                if at <= minute and at >= best:
                    best, state = at, flag
            for ov in (rec[36:39], rec[39:42]):        # override points force the schedule on
                v = self._point_value(ov)
                if v:
                    state = 1
            if rec[30] != state:
                rec[30] = state
                self._changed()

    def _pid(self, dt_s: float) -> None:
        if not hasattr(self, "_pid_state"):
            self._pid_state: dict[int, dict] = {}
        for i, rec in enumerate(self.tables[4]):
            if rec[1] not in (1, 2, 3) or rec[19]:          # unused, or manual (the operator owns the output)
                continue
            pv = self._point_value(rec[0:3])
            if pv is None:
                continue
            sp = self._point_value(rec[11:14])
            if sp is None:
                sp = _s32(rec, 14)
            struct.pack_into("<i", rec, 3, pv)
            if rec[11:14] != b"\0\0\0" and rec[12] in (1, 2, 3):
                struct.pack_into("<i", rec, 14, sp)
            st = self._pid_state.setdefault(i, {"i": 0.0, "t": 0.0})
            st["t"] += dt_s
            sample = max(1, rec[22])
            if st["t"] < sample:
                continue
            step, st["t"] = st["t"], 0.0
            band = max(1, rec[24])
            err = (pv - sp) / 1000 if rec[20] else (sp - pv) / 1000      # '+' direct acting, '-' reverse acting
            p = 100.0 * err / band
            per_s = rec[25] / (60.0 if rec[21] else 3600.0)
            st["i"] = max(-100.0, min(100.0, st["i"] + p * per_s * step))
            out = max(0.0, min(100.0, rec[26] + p + st["i"]))
            struct.pack_into("<i", rec, 7, int(round(out * 1000)))

    # ---------------- status for the panel ----------------

    def status(self) -> dict[str, Any]:
        def pts(kind: str) -> list[dict]:
            rows = []
            for i, rec in enumerate(self.tables[KIND_CMD[kind]]):
                d = tp.decode(kind, bytes(rec))
                if kind == "VAR" and not d["range"] and not d["value_raw"]:
                    continue
                row = {"index": i + 1, "label": d["label"], "description": d["description"], "value": d["value"],
                       "auto_manual": d["auto_manual"], "digital": d["digital_analog"] == "digital", "units": d.get("units", "")}
                if kind == "IN":
                    row["sensor"] = self.sensors[i]
                    row["sensor_status"] = d["sensor_status"]
                    row["bound_to"] = self.bindings.get(i + 1)
                rows.append(row)
            return rows
        progs = []
        for i, p in enumerate(self.programs):
            used = tb.code_used_length(bytes(self.code[i])) if any(self.code[i]) else 0
            progs.append({"slot": i + 1, "label": p[21:30].split(b"\0")[0].decode("latin-1"), "on": p[tb.ON_OFF_OFFSET] != 0,
                          "bytes": used, "running": i in self._loaded, "error": self.program_errors.get(i + 1)})
        prof = MODEL_PROFILES.get(self.model) or MODEL_PROFILES["T3-BB"]
        return {"instance": self.instance, "name": self.name, "model": self.model, "address": self.address, "scan_ms": self.scan_ms,
                "scans": self.scans, "last_scan_ms": self.last_scan_ms, "requests": self.requests, "engine": self.engine.proc is not None,
                "engine_error": self.engine.error, "last_error": self.last_error, "started_at": self.started_at,
                "physical_inputs": prof["inputs"], "inputs": pts("IN")[:prof["inputs"]], "outputs": pts("OUT")[:prof["out_analog"][1]],
                "variables": pts("VAR"), "programs": progs}


def _ctx_uint(body: bytes, i: int, tag: int) -> tuple[int, int]:
    b = body[i]
    if b >> 4 != tag or not b & 0x08:
        raise ValueError("bad tag")
    n = b & 0x07
    return int.from_bytes(body[i + 1:i + 1 + n], "big"), i + 1 + n


class SimulatorManager:
    """Starts the configured virtual controllers and keeps them in step with the configuration."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self.sims: dict[int, VirtualController] = {}
        self._cfg: dict[int, dict] = {}

    async def apply(self, sims_conf: dict) -> None:
        wanted = {int(k): dict(v) for k, v in (sims_conf or {}).items()}
        for inst in list(self.sims):
            if inst not in wanted or wanted[inst] != self._cfg.get(inst):
                await self.sims.pop(inst).stop()
                self._cfg.pop(inst, None)
        for inst, cfg in wanted.items():
            if inst in self.sims:
                continue
            sim = VirtualController(self.hass, inst, cfg)
            try:
                await sim.start()
            except OSError as err:
                _LOGGER.error("BAS Wire Sheet: virtual controller %s cannot listen on %s: %s", inst, sim.address, err)
                await sim.engine.stop()
                continue
            self.sims[inst] = sim
            self._cfg[inst] = cfg

    async def stop(self) -> None:
        for inst in list(self.sims):
            await self.sims.pop(inst).stop()
        self._cfg.clear()

    def get(self, instance: int) -> VirtualController:
        sim = self.sims.get(int(instance))
        if sim is None:
            raise ValueError(f"No virtual controller {instance} is running")
        return sim


def device_entries(sims_conf: dict) -> dict[int, dict]:
    """`t3000: devices` entries for the virtual controllers: reached by address, every slot and point may be changed.
    Safety and Commissioning Pending locks still apply by name, as on any controller."""
    out = {}
    for inst, cfg in (sims_conf or {}).items():
        host = cfg.get("bind") or "127.0.0.1"
        host = "127.0.0.1" if host == "0.0.0.0" else host
        out[int(inst)] = {"model": cfg.get("model") or "T3-BB", "name": cfg.get("name") or f"Virtual {cfg.get('model') or 'T3-BB'} {inst}",
                          "address": f"{host}:{int(cfg.get('port') or DEFAULT_PORT)}", "access": cfg.get("access", "full"),
                          "allow_program_read": True, "program_write_slots": list(range(1, 17)), "allow_point_writes": True,
                          "allow_editing_physical_outputs": True, "locked": list(cfg.get("locked") or []),
                          "sandbox": list(cfg.get("sandbox") or []), "simulated": True}
    return out


def merge_devices(t3conf: dict) -> dict:
    """Configuration with the virtual controllers added to `devices` (a device configured by hand under the same
    instance keeps its own settings, but gets the simulator's address)."""
    sims = t3conf.get("simulators") or {}
    if not sims:
        return t3conf
    devices = dict(t3conf.get("devices") or {})
    for inst, entry in device_entries(sims).items():
        if inst in devices:
            devices[inst] = {**devices[inst], "address": entry["address"], "simulated": True}
        else:
            devices[inst] = entry
    return {**t3conf, "devices": devices}


