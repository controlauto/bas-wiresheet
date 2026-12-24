// Runs the cards of the Steps view as a program (each point is read by its name, in card order), so tests can compare
// what the words say with what the sheet's own runtime calculates.
export function runSteps(steps, points) {
  const env = { ...points }, start = { ...points }, names = {}, OPS = { ">": (a, b) => a > b, ">=": (a, b) => a >= b, "<": (a, b) => a < b, "<=": (a, b) => a <= b, "==": (a, b) => a === b, "!=": (a, b) => a !== b };
  const num = (x) => {
    switch (x.k) {
      case "num": return x.v === "On" ? 1 : x.v === "Off" ? 0 : Number(x.v);
      case "pt": if (x.old !== undefined) { if (x.old === 0) return start[x.name] ?? 0; throw new Error(`${x.name} as set at line ${x.old}`); } return Number(env[x.name] ?? 0);
      case "ref": if (!(x.id in names)) throw new Error(`${x.id} used before it is worked out`); return names[x.id];
      case "op": { const a = num(x.a), b = num(x.b); return x.op === "+" ? a + b : x.op === "−" ? a - b : x.op === "×" ? a * b : a / b; }
      case "fn": { const v = x.args.map(num); return x.fn === "min" ? Math.min(...v) : x.fn === "max" ? Math.max(...v) : x.fn === "abs" ? Math.abs(v[0]) : Math.max(v[1], Math.min(v[2], v[0])); }
      case "if": return bool(x.when) ? num(x.a) : num(x.b);
      default: return bool(x) ? 1 : 0;
    }
  };
  const bool = (x) => {
    switch (x.k) {
      case "bool": return x.v;
      case "and": return x.xs.every(bool);
      case "or": return x.xs.some(bool);
      case "cmp": return OPS[x.op](num(x.a), num(x.b)) !== !!x.neg;
      case "xor": return (bool(x.a) !== bool(x.b)) !== !!x.neg;
      case "is": return (num({ ...x, k: "pt" }) !== 0) !== !!x.neg;
      case "ref": return !!num(x) !== !!x.neg;
      default: throw new Error(`cannot run ${x.k}`);
    }
  };
  steps.cards.forEach((c) => {
    if (c.kind === "name") { names[c.id] = c.bool ? bool(c.def) : num(c.def); return; }
    if (c.kind !== "set") return;
    if (c.when && !bool(c.when)) return;
    c.entries.forEach((e) => { const b = e.branches.find((q) => q.otherwise || !q.when || bool(q.when)); if (b) env[e.point] = num(b.value); else if (!e.keeps) throw new Error(`${e.point}: no branch applies`); });
  });
  return env;
}
