"""Compile an edited copy of a controller program in the structure of its original (no Home Assistant imports).

A sheet generated from a program is a data-flow graph: jumps became conditions on every line they skip. Writing that
graph back line by line repeats those conditions and can need far more bytes than the original. When the original
code is known, this module keeps its text: lines whose blocks were not edited are written exactly as they were, an
edited line is written again from its blocks at the same place, and new writes go at the end of the program.

Nothing is assumed about the result: it is compiled, read back into a graph and compared with the sheet (`prove`).
Any difference raises AnchorError and the caller falls back to the ordinary compiler.
"""
from __future__ import annotations

import hashlib
import re
from typing import Any

from . import panels, t3000_import as imp, t3000_toolchain as toolchain

BIN_BLOCK = {"add": "+", "subtract": "-", "multiply": "*", "divide": "/"}
FN_BLOCK = {"minimum": "MIN", "maximum": "MAX"}
CMP_TEXT = {">": ">", ">=": ">=", "<": "<", "<=": "<=", "==": "=", "!=": "<>"}
FLIP = {">": "<", ">=": "<="}
NEGATED = {"<": ">=", "<=": ">", "==": "!=", "!=": "==", ">": "<=", ">=": "<"}


class AnchorError(Exception):
    """The original structure cannot hold this edit; the message says why."""


def num(value: float) -> str:
    scaled = float(value) * 1000
    if abs(scaled - round(scaled)) > 1e-6:
        raise AnchorError(f"{value} has more than 3 decimals")
    text = f"{round(scaled) / 1000:.3f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


OPS = {imp.GT: ">", imp.GE: ">=", imp.LT: "<", imp.LE: "<=", imp.EQ: "=", imp.NE: "<>", imp.PLUS: "+", imp.MINUS: "-", imp.MUL: "*",
       imp.DIV: "/", imp.AND: "AND", imp.OR: "OR"}
CALLS = {imp.ABS: "ABS", imp.MAX: "MAX", imp.MIN: "MIN", imp.TIME_ON: "TIME-ON", imp.TIME_OFF: "TIME-OFF"}


def expression(e: Any) -> str:
    """Control Basic text of a decoded expression, with every bracket written."""
    k = e[0]
    if k == "point":
        return e[1].removeprefix("L:")
    if k == "const":
        return num(e[1])
    if k == "bin" and e[1] in OPS:
        return f"( {expression(e[2])} {OPS[e[1]]} {expression(e[3])} )"
    if k == "un" and e[1] == imp.NOT:
        return f"( NOT {expression(e[2])} )"
    if k == "un" and e[1] == imp.NEG:
        return f"( - {expression(e[2])} )"
    if (k == "un" or k == "timer") and e[1] in CALLS:
        inner = expression(e[2])
        return f"{CALLS[e[1]]}( {inner[2:-2] if inner.startswith('( ') else inner} )"
    if k == "fn" and e[1] in CALLS:
        return f"{CALLS[e[1]]}( {' , '.join(expression(a) for a in e[2])} )"
    raise AnchorError("The original has an expression that cannot be written with its brackets")


def shape(stmts: list) -> str:
    """What the statements do, without the code positions their jumps hold."""
    return repr([(s.kind, "" if s.kind == "goto" else s.target, s.expr, shape(s.then), shape(s.other)) for s in stmts])


class Values:
    """Interned values: two blocks (of any sheet) with the same id always give the same result in a scan.

    Only rewrites that are exact on the controller are applied: AND/OR are order free and flat, NOT of a comparison is
    the opposite comparison, a condition stored as 1/0 and tested again is that condition.
    """

    def __init__(self) -> None:
        self.ids: dict[tuple, int] = {}
        self.nodes: list[tuple] = []

    def make(self, *node: Any) -> int:
        if node not in self.ids:
            self.ids[node] = len(self.nodes)
            self.nodes.append(node)
        return self.ids[node]

    def const(self, v: float) -> int:
        return self.make("const", round(float(v) * 1000))

    def read(self, point: str) -> int:
        return self.make("read", point)

    def compare(self, op: str, a: int, b: int) -> int:
        na, nb = self.nodes[a], self.nodes[b]
        if na[0] == nb[0] == "const":
            x, y = na[1], nb[1]
            return self.const({">": x > y, ">=": x >= y, "<": x < y, "<=": x <= y, "==": x == y, "!=": x != y}[op])
        if na[0] == "select" and nb == ("const", 0) and op in ("!=", ">", "=="):
            if (self.nodes[na[2]], self.nodes[na[3]]) == (("const", 1000), ("const", 0)):
                return self.negate(na[1]) if op == "==" else na[1]
        if op in FLIP:
            op, a, b = FLIP[op], b, a
        if op in ("==", "!=") and b < a:
            a, b = b, a
        return self.make("cmp", op, a, b)

    def negate(self, x: int) -> int:
        n = self.nodes[x]
        if n[0] == "const":
            return self.const(0 if n[1] else 1)
        if n[0] == "not":
            return n[1]
        if n[0] == "cmp":
            return self.compare(NEGATED[n[1]], n[2], n[3])
        return self.make("not", x)

    def group(self, op: str, items: list[int]) -> int:
        flat: set[int] = set()
        for i in items:
            flat |= set(self.nodes[i][1]) if self.nodes[i][0] == op else {i}
        stop = 0 if op == "and" else 1
        for i in list(flat):
            n = self.nodes[i]
            if n[0] == "const":
                if bool(n[1]) == bool(stop):
                    return self.const(stop)
                flat.discard(i)
            elif self.negate(i) in flat:
                return self.const(stop)
        if not flat:
            return self.const(0 if stop else 1)
        return next(iter(flat)) if len(flat) == 1 else self.make(op, tuple(sorted(flat)))

    def select(self, c: int, a: int, b: int) -> int:
        n = self.nodes[c]
        if a == b:
            return a
        if n[0] == "const":
            return a if n[1] else b
        if n[0] == "not" or (n[0] == "cmp" and n[1] in ("!=",)):
            return self.make("select", self.negate(c), b, a)
        return self.make("select", c, a, b)


class Graph:
    """A sheet (faceplates expanded) as values, reached from block outputs."""

    def __init__(self, sheet: dict, values: Values) -> None:
        self.v = values
        self.blocks = {b["id"]: b for b in sheet.get("blocks", [])}
        self.incoming = {(w["to"]["block"], w["to"]["port"]): (w["from"]["block"], w["from"]["port"]) for w in sheet.get("wires", [])}
        self.outgoing: dict[tuple, list[tuple]] = {}
        for dst, src in self.incoming.items():
            self.outgoing.setdefault(src, []).append(dst)
        self.memo: dict[tuple, int] = {}
        self.writes: dict[str, str] = {}  # point (L:name for a local) -> block
        for bid, b in self.blocks.items():
            if b["type"] in ("t3_write", "cb_local_write"):
                self.writes[self.point(b)] = bid

    def point(self, b: dict) -> str:
        p = b.get("params") or {}
        return f"L:{str(p.get('name', '')).upper()}" if b["type"].startswith("cb_local") else str(p.get("point", "")).upper()

    def src(self, bid: str, port: str) -> tuple:
        ref = self.incoming.get((bid, port))
        if ref is None:
            raise AnchorError(f"Input {port} of {self.name(bid)} is not connected")
        return ref

    def name(self, bid: str) -> str:
        return str((self.blocks.get(bid) or {}).get("label") or bid)

    def value(self, ref: tuple) -> int:
        ref = (ref[0], ref[1])
        # iterative: a value chain can be longer than Python's recursion limit
        stack = [ref]
        while stack:
            cur = stack[-1]
            if cur in self.memo:
                stack.pop()
                continue
            need = [s for s in self.inputs(cur) if s not in self.memo]
            if need:
                if len(stack) > 20000:
                    raise AnchorError("The sheet has a loop of wires")
                stack.extend(need)
                continue
            self.memo[cur] = self._value(cur)
            stack.pop()
        return self.memo[ref]

    def inputs(self, ref: tuple) -> list[tuple]:
        b = self.blocks.get(ref[0])
        if b is None:
            raise AnchorError(f"Block {ref[0]} is missing")
        ports = {"compare": "ab", "and": "abcd", "or": "abcd", "not": ["in"], "select": "sab", "absolute": ["in"], "on_delay": ["in"],
                 "limit": ["in"], "add": "ab", "subtract": "ab", "multiply": "ab", "divide": "ab", "minimum": "ab", "maximum": "ab"}.get(b["type"], [])
        return [self.incoming[(b["id"], p)] for p in ports if (b["id"], p) in self.incoming]

    def boolean(self, ref: tuple) -> int:
        """The value as a condition (a number is true when it is not 0)."""
        x = self.value(ref)
        return x if self.is_bool(ref) else self.v.compare("!=", x, self.v.const(0))

    def is_bool(self, ref: tuple) -> bool:
        b = self.blocks[ref[0]]
        if b["type"] in ("t3_read", "cb_local_read", "constant"):
            return (b.get("params") or {}).get("value_type") == "boolean"
        return b["type"] in ("compare", "and", "or", "not", "on_delay", "xor", "latch", "off_delay", "alarm", "edge", "range_check", "hysteresis", "toggle")

    def _value(self, ref: tuple) -> int:
        b, v = self.blocks[ref[0]], self.v
        bid, t, p = b["id"], b["type"], b.get("params") or {}
        if t in ("t3_read", "cb_local_read"):
            x = v.read(self.point(b))
            return v.compare("!=", x, v.const(0)) if p.get("value_type") == "boolean" else x
        if t == "constant":
            if isinstance(p.get("value"), (int, float)):
                return v.const(p["value"])
        elif t == "compare":
            return v.compare(p.get("op", ">"), self.value(self.src(bid, "a")), self.value(self.src(bid, "b")))
        elif t in ("and", "or"):
            return v.group(t, [self.boolean(self.incoming[(bid, q)]) for q in "abcd" if q in "ab" and self.src(bid, q) or (bid, q) in self.incoming])
        elif t == "not":
            return v.negate(self.boolean(self.src(bid, "in")))
        elif t == "select":
            return v.select(self.boolean(self.src(bid, "s")), self.value(self.src(bid, "a")), self.value(self.src(bid, "b")))
        elif t == "on_delay":
            return v.make("on_delay", self.boolean(self.src(bid, "in")), round(float(p.get("delay_s", 60)) * 1000))
        elif t == "absolute":
            return v.make("abs", self.value(self.src(bid, "in")))
        elif t == "limit":
            return v.make("maximum", v.const(p.get("low", 0)), v.make("minimum", v.const(p.get("high", 100)), self.value(self.src(bid, "in"))))
        elif t in BIN_BLOCK or t in FN_BLOCK:
            return v.make(t, self.value(self.src(bid, "a")), self.value(self.src(bid, "b")))
        elif t == "cb_unmapped":
            return v.make("code", str(p.get("code")))
        return v.make("block", bid, ref[1])  # any other block is only equal to itself


def _norm(sheet: dict) -> dict:
    return panels.expand(sheet)[0]


class _Writer:
    def __init__(self, sheet: dict, code: bytes, listing: str) -> None:
        self.trace: list[dict] = []
        first = imp.code_to_sheet(code, listing, sheet_id="origin", name="origin", instance=0, slot=1, trace=self.trace)
        if not first["report"]["complete"]:
            raise AnchorError("The original program has lines that have no block")
        raw = {int(m.group(1)): m.group(2) for m in re.finditer(r"^\s*(\d+) ([^\r\n]*)", listing, re.M)}
        for r in self.trace:
            r["raw"] = raw.get(r["num"], r["text"])  # comments keep their exact text
        self.line_at = {str(r["start"]): r["num"] for r in self.trace}  # a jump holds a position in the code
        # T3000's listing leaves out the brackets of a mixed AND/OR group: such lines are written from the code instead
        self.bracketed: set[int] = set()
        again: list[dict] = []
        recompiled = toolchain.compile_source(listing)
        imp.code_to_sheet(recompiled, toolchain.decompile(recompiled), sheet_id="again", name="again", instance=0, slot=1, trace=again)
        # (by position: the compiler numbers a program by tens when a line number is not a multiple of ten)
        self.lossy = {r["num"] for i, r in enumerate(self.trace) if r["kind"] == "code"
                      and (i >= len(again) or again[i]["kind"] != "code" or shape(again[i]["stmts"]) != shape(r["stmts"]))}
        self.v = Values()
        self.old = Graph(first["sheet"], self.v)
        self.new = Graph(_norm(sheet), self.v)
        self.changed: list[int] = []
        self.local_names = {p[2:] for p in [*self.old.writes, *(self.old.point(b) for b in self.old.blocks.values() if b["type"] == "cb_local_read")] if p.startswith("L:")}
        self.temps = 0
        self.pre: list[str] = []

    # -- which block output of the edited sheet took the place of one of the original
    def end_key(self, g: Graph, dst: tuple) -> tuple:
        b = g.blocks[dst[0]]
        return ("write", g.point(b)) if b["type"] in ("t3_write", "cb_local_write") else dst

    def moved(self, ref: tuple) -> tuple:
        """The output now wired where `ref` was. Readers that disagree were edited one by one: ref itself stays."""
        ref, found = (ref[0], ref[1]), set()
        for dst in self.old.outgoing.get(ref, []):
            key = self.end_key(self.old, dst)
            at = (self.new.writes.get(key[1]), "in") if key[0] == "write" else key
            src = self.new.incoming.get(at) if at[0] in self.new.blocks else None
            if src is not None:
                found.add((self.new.value(src), src))
        values = {f[0] for f in found}
        if len(values) == 1:
            return sorted(found)[0][1]
        if ref in self.new.memo or ref[0] in self.new.blocks:
            return ref
        old = self.old.value(ref)  # a point drawn on a faceplate: same value, other block
        for _, src in sorted(found):
            if self.new.value(src) == old:
                return src
        if not found and self.old.blocks[ref[0]]["type"] in ("t3_read", "constant"):
            # nothing on the sheet uses it (a value the program writes over before anyone reads it): the original stays
            self.new.blocks[ref[0]] = self.old.blocks[ref[0]]
            return ref
        raise AnchorError(f"{self.old.name(ref[0])} was removed and its readers were wired to different blocks")

    # -- does an original expression still say what the sheet says?
    def says(self, e: Any, ref: tuple, env: dict[str, int], as_bool: bool = False) -> bool:
        """The value of the original expression with the point values of the new program, compared with the sheet."""
        got = self.eval(e, env)
        want = self.new.boolean(ref) if as_bool else self.new.value(ref)
        return got is not None and (self.truth(e, got) if as_bool else self.number(e, got)) == want

    def raw_bool(self, e: Any) -> bool:
        return (e[0] == "bin" and (e[1] in imp.COMPARE or e[1] in (imp.AND, imp.OR))) or (e[0] == "un" and e[1] == imp.NOT)

    def truth(self, e: Any, x: int) -> int:
        return x if self.raw_bool(e) else self.v.compare("!=", x, self.v.const(0))

    def number(self, e: Any, x: int) -> int:
        return self.v.select(x, self.v.const(1), self.v.const(0)) if self.raw_bool(e) else x

    def eval(self, e: Any, env: dict[str, int]) -> int | None:
        v, k = self.v, e[0]
        if k == "point":
            return env.get(e[1], v.read(e[1].upper()))
        if k == "const":
            return v.const(e[1])
        if k == "un":
            x = self.eval(e[2], env)
            if x is None:
                return None
            if e[1] == imp.NOT:
                return v.negate(self.truth(e[2], x))
            x = self.number(e[2], x)
            return v.make("abs", x) if e[1] == imp.ABS else v.make("subtract", v.const(0), x)
        if k == "fn":
            xs = [self.eval(a, env) for a in e[2]]
            if None in xs:
                return None
            cur = self.number(e[2][0], xs[0])
            for a, x in zip(e[2][1:], xs[1:]):
                cur = v.make("maximum" if e[1] == imp.MAX else "minimum", cur, self.number(a, x))
            return cur
        if k != "bin":
            return None
        op, left, right = e[1], e[2], e[3]
        if left[0] == "timer" and op in (imp.GE, imp.GT) and right[0] == "const":
            x = self.eval(left[2], env)
            if x is None:
                return None
            x = self.truth(left[2], x)
            return v.make("on_delay", v.negate(x) if left[1] == imp.TIME_OFF else x, round(right[1] * 1000))
        a, b = self.eval(left, env), self.eval(right, env)
        if a is None or b is None:
            return None
        if op in (imp.AND, imp.OR):
            return v.group("and" if op == imp.AND else "or", [self.truth(left, a), self.truth(right, b)])
        a, b = self.number(left, a), self.number(right, b)
        return v.compare(imp.COMPARE[op], a, b) if op in imp.COMPARE else v.make(imp.BINARY[op], a, b)

    # -- text of an edited expression
    def held(self, x: int, env: dict[str, int]) -> str | None:
        """The point or constant that has value x where the line runs."""
        n = self.v.nodes[x]
        if n[0] == "const":
            return num(n[1] / 1000)
        if n[0] == "read" and n[1] not in env:
            return n[1].removeprefix("L:")
        return next((p.removeprefix("L:") for p in sorted(env) if env[p] == x), None)

    def text(self, ref: tuple, env: dict[str, int], cond: bool = False) -> str:
        x, b = self.new.value(ref), self.new.blocks[ref[0]]
        t, bid, p = b["type"], b["id"], b.get("params") or {}
        name = None if self.new.is_bool(ref) and self.v.nodes[x][0] != "const" else self.held(x, env)
        if name is not None:
            return f"( {name} <> 0 )" if cond and not self.new.is_bool(ref) else name
        if t in ("t3_read", "cb_local_read"):
            if p.get("value_type") == "boolean" and self.new.point(b) not in env:
                return f"( {self.new.point(b).removeprefix('L:')} <> 0 )"
            raise AnchorError(f"{self.new.name(bid)} needs the value from the start of the scan, but an earlier line changes it")
        num_in = lambda q: self.text(self.new.src(bid, q), env)  # noqa: E731
        bool_in = lambda q: self.text(self.new.src(bid, q), env, cond=True)  # noqa: E731
        out = None
        if t == "compare":
            return f"( {num_in('a')} {CMP_TEXT[p.get('op', '>')]} {num_in('b')} )"
        if t in ("and", "or"):
            parts = []
            for q in "abcd":
                if q in "ab" or (bid, q) in self.new.incoming:
                    s = bool_in(q)
                    inner = self.new.blocks[self.new.src(bid, q)[0]]["type"]
                    # T3000's listing drops the brackets of a mixed group: store it in a local first
                    parts.append(self.store(s) if inner in ("and", "or") and inner != t else s[2:-2] if inner == t else s)
            return "( " + f" {t.upper()} ".join(parts) + " )"
        if t == "not":
            s = bool_in("in")
            return f"( NOT {self.store(s) if ' AND ' in s or ' OR ' in s else s} )"
        if t in ("add", "subtract"):
            out = f"( {num_in('a')} {BIN_BLOCK[t]} {num_in('b')} )"
        elif t in ("multiply", "divide"):
            a, c = num_in("a"), num_in("b")
            out = f"( {a} {BIN_BLOCK[t]} {self.store(c, flag=False) if c.startswith('(') else c} )"
        elif t in FN_BLOCK:
            out = f"{FN_BLOCK[t]}( {num_in('a')} , {num_in('b')} )"
        elif t == "limit":
            out = f"MAX( {num(p.get('low', 0))} , MIN( {num(p.get('high', 100))} , {num_in('in')} ) )"
        elif t == "absolute":
            out = f"ABS( {num_in('in')} )"
        elif t == "on_delay":
            src = self.new.blocks[self.new.src(bid, "in")[0]]
            inv = src["type"] == "not"
            s = self.text(self.new.src(src["id"], "in"), env, cond=True) if inv else bool_in("in")
            point = re.fullmatch(r"\( ([A-Z]+\d+) <> 0 \)", s)
            return f"( TIME-{'OFF' if inv else 'ON'}( {point.group(1) if point else s[2:-2]} ) >= {num(p.get('delay_s', 60))} )"
        if out is None:
            raise AnchorError(f"{self.new.name(bid)} cannot be written inside an original line")
        return f"( {out} <> 0 )" if cond else out

    def store(self, expr: str, flag: bool = True) -> str:
        self.temps += 1
        name = f"EX{self.temps}"
        while name in self.local_names:
            self.temps += 1
            name = f"EX{self.temps}"
        self.pre.append(f"IF {expr} THEN {name} = 1 ELSE {name} = 0" if flag else f"{name} = {expr}")
        return f"( {name} > 0 )" if flag else name

    # -- one line
    def line(self, rec: dict, env: dict[str, int]) -> tuple[str, dict[str, int]]:
        """(text, point values after the line). Follows the original statements with the values of the edited sheet."""
        events, same = [*rec["events"]], True
        now = dict(env)

        def assign_text(target: str, ref: tuple, e: Any) -> str:
            nonlocal same
            ok = self.says(e, ref, now)
            same = same and ok
            return f"{target.removeprefix('L:')} = {self.text(ref, now)}" if not ok else ""

        texts: list[Any] = []

        def walk(stmts: list) -> list:
            nonlocal now, same
            out = []
            for s in stmts:
                if s.kind in ("goto", "end"):
                    out.append(("raw", f"GOTO {self.line_at[s.target]}" if s.kind == "goto" else "END"))
                    continue
                kind, *data = events.pop(0)
                if s.kind == "assign":
                    ref = self.moved(data[1])
                    t = assign_text(data[0], ref, s.expr)
                    out.append(("assign", data[0], ref, t))
                    now[data[0]] = self.new.value(ref)
                else:
                    ref = self.moved(data[0])
                    ok = self.says(s.expr, ref, now, as_bool=True)
                    same = same and ok
                    base = dict(now)
                    then = walk(s.then)
                    now = dict(base)
                    other = walk(s.other)
                    now = dict(base)
                    out.append(("if", ref, then, other, base))
            return out

        env_in = dict(env)
        texts = walk(rec["stmts"])
        text = rec["text"]
        if not same:
            if len(texts) != 1:
                raise AnchorError(f"Line {rec['num']} has several statements; edit them in the original text")
            text = self.compose(texts[0], env_in, rec)
        after = {p: self.new.value(self.moved(ref)) for p, ref in rec["env"].items()}
        return text, after

    def verbatim(self, stmts: list, line: int) -> str:
        def one(s: Any) -> str:
            if s.kind == "goto":
                return f"GOTO {self.line_at[s.target]}"
            if s.kind == "end":
                return "END"
            if s.kind == "assign":
                x = expression(s.expr)
                return f"{s.target.removeprefix('L:')} = {x[2:-2] if x.startswith('( ') else x}"
            if len(s.then) != 1 or len(s.other) > 1:
                raise AnchorError(f"Line {line} has several statements whose brackets T3000 does not list")
            c = expression(s.expr)
            return f"IF {c[2:-2] if c.startswith('( ') else c} THEN {one(s.then[0])}" + (f" ELSE {one(s.other[0])}" if s.other else "")
        if len(stmts) != 1:
            raise AnchorError(f"Line {line} has several statements whose brackets T3000 does not list")
        return one(stmts[0])

    def compose(self, node: tuple, env: dict[str, int], rec: dict) -> str:
        def plain(n: tuple) -> str:
            if n[0] == "raw":
                return n[1]
            if n[0] != "assign":
                raise AnchorError(f"Line {rec['num']} has nested IF statements; it cannot be written again from blocks")
            return f"{n[1].removeprefix('L:')} = {self.text(n[2], env)}"
        if node[0] in ("raw", "assign"):
            return plain(node)
        _, ref, then, other, _ = node
        if len(then) != 1 or len(other) > 1:
            raise AnchorError(f"Line {rec['num']} has several statements after THEN; it cannot be written again from blocks")
        cond = self.text(ref, env, cond=True)
        return f"IF {cond} THEN {plain(then[0])}" + (f" ELSE {plain(other[0])}" if other else "")

    def run(self, rems: bool = True) -> tuple[list[tuple[int | None, str]], dict]:
        """[(original line number or None, text)] and what was changed."""
        gone = set(self.old.writes) - set(self.new.writes)
        if gone:
            raise AnchorError("The sheet no longer writes " + ", ".join(sorted(p.removeprefix("L:") for p in gone)))
        lines: list[tuple[int | None, str]] = []
        env: dict[str, int] = {}
        for rec in self.trace:
            if rec["kind"] != "code":
                if rec["kind"] == "dead" or rems or rec["text"].upper().startswith("REM "):
                    lines.append((rec["num"], rec["raw"] if rec["kind"] == "dead" or rems else "REM"))
                continue
            self.pre = []
            text, env = self.line(rec, env)
            if text != rec["text"]:
                self.changed.append(rec["num"])
            elif rec["num"] in self.lossy:
                text = self.verbatim(rec["stmts"], rec["num"])
                self.bracketed.add(rec["num"])
            else:
                text = rec["raw"]
            first = True
            for t in [*self.pre, text]:
                lines.append((rec["num"] if first else None, t))
                first = False
        self.final = env
        return lines, {"changed": self.changed}


def prove(sheet: dict, code: bytes, listing: str, only: set[str] | None = None) -> list[str]:
    """Points whose value at the end of a scan differs between the sheet and the program. Empty: the program computes
    exactly what the sheet shows for every point (or for `only`)."""
    res = imp.code_to_sheet(code, listing, sheet_id="check", name="check", instance=0, slot=1)
    v = Values()
    a, b = Graph(_norm(sheet), v), Graph(res["sheet"], v)

    def final(g: Graph, point: str) -> int:
        bid = g.writes.get(point)
        if bid is None:
            return v.read(point)
        ref = g.src(bid, "in")
        x = g.value(ref)
        flag = (g.blocks[bid].get("params") or {}).get("value_type") == "boolean" or g.is_bool(ref)
        return v.select(g.boolean(ref), v.const(1), v.const(0)) if flag else x

    names = only if only is not None else set(a.writes) | {p for p in b.writes if not re.match(r"L:(WK|EX)\d+$", p)}
    bad = [p for p in sorted(names) if final(a, p) != final(b, p)]
    return bad + [f"line {u['line']}" for u in res["report"]["unmapped"]] if only is None else bad


def numbers(lines: list[tuple[int | None, str]]) -> list[int]:
    """Line numbers: the original ones, with new lines in the gaps; by tens again when a gap is too small or a number is
    not a multiple of ten (T3000's compiler would number the program again by itself)."""
    out, i, last = [], 0, 0
    while i < len(lines):
        if lines[i][0] is not None:
            last = lines[i][0]
            out.append(last)
            i += 1
            continue
        j = i
        while j < len(lines) and lines[j][0] is None:
            j += 1
        gap = (lines[j][0] - last) if j < len(lines) else (j - i + 1) * 10
        step = gap // (j - i + 1) // 10 * 10
        if step < 10:
            return [(k + 1) * 10 for k in range(len(lines))]
        out += [last + step * (k + 1) for k in range(j - i)]
        last = out[-1]
        i = j
    good = not any(n % 10 for n in out) and all(x < y for x, y in zip(out, out[1:])) and out[-1:] < [32000]
    return out if good else [(k + 1) * 10 for k in range(len(lines))]


def renumber(lines: list[tuple[int | None, str]]) -> str:
    """Program text with every GOTO following the line it pointed to. GOTO @n is line n of the text, counted from 0."""
    nums = numbers(lines)
    new_of = {old: nums[i] for i, (old, _) in enumerate(lines) if old is not None}

    def target(m: re.Match) -> str:
        if m.group(1):
            at = int(m.group(2))
            if at >= len(nums):
                raise AnchorError("A GOTO points past the end of the program")
            return f"GOTO {nums[at]}"
        want = int(m.group(2))
        at = next((n for n in sorted(new_of) if n >= want), None)
        if at is None:
            raise AnchorError(f"GOTO {want} points past the end of the program")
        return f"GOTO {new_of[at]}"

    out = [f"{n} " + (t if t.upper().startswith("REM") else re.sub(r"\bGOTO (@?)(\d+)", target, t)) for n, (_, t) in zip(nums, lines)]
    return "\r\n".join(out) + "\r\n"


def _tail(w: _Writer, sheet: dict, guard) -> tuple[list[str], dict]:
    """Writes added to the sheet, compiled by the ordinary compiler as lines after the original program."""
    from . import t3000_basic
    added = sorted(set(w.new.writes) - set(w.old.writes))
    others = [b["id"] for b in w.new.blocks.values() if b["type"] in ("modbus_write",)]
    if not added and not others:
        return [], {}
    blocks: dict[str, dict] = {}
    wires: list[dict] = []
    todo = [w.new.writes[p] for p in added] + others
    held = {}
    while todo:
        bid = todo.pop()
        if bid in blocks:
            continue
        b = {k: x for k, x in w.new.blocks[bid].items() if k not in ("assign", "keep", "seq")}
        if b["type"] == "t3_read" and w.new.point(b) in w.final and w.final[w.new.point(b)] != w.v.read(w.new.point(b)):
            raise AnchorError(f"{w.new.name(bid)} needs the value from the start of the scan, but the program changes it")
        blocks[bid] = b
        for (dst, port), src in w.new.incoming.items():
            if dst != bid:
                continue
            x = w.new.value(src)
            name = None if w.new.is_bool(src) else w.held(x, w.final)
            if name and not re.match(r"^-?[\d.]+$", name) and w.new.blocks[src[0]]["type"] not in ("t3_read", "cb_local_read"):
                rid = held.setdefault(name, f"held_{len(held) + 1}")
                kind = {"type": "t3_read", "params": {"point": name, "value_type": "number"}} if re.match(r"^(IN|OUT|VAR)\d+$", name) else \
                    {"type": "cb_local_read", "params": {"name": name}}
                blocks[rid] = {"id": rid, "label": name, **kind}
                src = (rid, "value")
            else:
                todo.append(src[0])
            wires.append({"from": {"block": src[0], "port": src[1]}, "to": {"block": dst, "port": port}})
    names = [{"id": f"name_{i}", "type": "cb_local_read", "params": {"name": n}} for i, n in enumerate(sorted(w.local_names))]
    part = {**sheet, "blocks": [*blocks.values(), *names], "wires": wires, "t3000": {**sheet["t3000"], "rems": []}}
    gen = t3000_basic._Gen(part, guard)
    gen.run()
    errors = [i["message"] for i in gen.issues if i["severity"] == "error"]
    if errors:
        raise AnchorError("; ".join(errors))
    return gen.lines, {"state_map": gen.state_map, "work_vars": gen.work_used, "points": added, "modbus_reads": sorted(gen.modbus_reads)}


def generate(sheet: dict, code: bytes, guard, rems: bool = True) -> dict:
    """{'source', 'code', 'listing', 'reads', 'writes', 'work_vars', 'state_map', 'changed', 'unproven'} or AnchorError."""
    try:
        listing = toolchain.decompile(code)
        w = _Writer(sheet, code, listing)
        for p in w.new.writes:
            m = re.match(r"^(OUT|VAR|IN)(\d+)$", p)
            if m:
                allowed, reason = (False, "inputs cannot be written") if m.group(1) == "IN" else guard(m.group(1), int(m.group(2)))
                if not allowed:
                    raise AnchorError(f"{p} is not writable: {reason}")
        lines, info = w.run(rems)
        tail, extra = _tail(w, sheet, guard)
        ends = bool(lines) and lines[-1][1].upper() == "END"
        if tail:
            while lines and lines[-1][1].upper() == "END":
                last = lines.pop()
                lines.append((last[0], "REM"))
            base = len(lines)
            for t in tail:
                lines.append((None, re.sub(r"GOTO @(\d+)", lambda m: f"GOTO @{int(m.group(1)) + base}", t)))
        if ends and lines[-1][1].upper() != "END":
            lines.append((None, "END"))
        source = renumber(lines)
        if w.bracketed:  # its listing cannot be compiled back, as that of the original could not
            made = toolchain.compile_source(source)
            built = {"code": made, "code_hex": made.hex(), "length": len(made), "sha256": hashlib.sha256(made).hexdigest(), "listing": toolchain.decompile(made)}
        else:
            built = toolchain.build(source)
        bad = prove(sheet, built["code"], built["listing"], only=set(w.old.writes))
    except toolchain.ToolchainError as err:
        raise AnchorError(str(err)) from err
    except (KeyError, IndexError, RecursionError, StopIteration) as err:
        raise AnchorError(f"The original structure could not be followed ({type(err).__name__}: {err})") from err
    if bad:
        raise AnchorError("The result would not match the sheet for " + ", ".join(p.removeprefix("L:") for p in bad))
    reads = sorted({w.new.point(b) for b in w.new.blocks.values() if b["type"] == "t3_read"})
    return {"source": source, **{k: built[k] for k in ("code", "code_hex", "length", "sha256", "listing")}, "reads": reads,
            "writes": sorted(p for p in w.new.writes if not p.startswith("L:")), "work_vars": extra.get("work_vars", []),
            "state_map": extra.get("state_map", {}), "modbus_reads": extra.get("modbus_reads", []), "changed": info["changed"],
            "bracketed": sorted(w.bracketed), "unproven": extra.get("points", []), "identical": imp.logic_digest(built["code"]) == imp.logic_digest(code)}
