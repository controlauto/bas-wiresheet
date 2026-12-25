// Control Basic text: differences between two listings and the lines that belong to blocks. Text only, nothing is compiled.
const rows = (t) => String(t || "").split(/\r?\n/).map((x) => x.trimEnd()).filter(Boolean);

/** [{t: " " | "+" | "-" | "@", s}] with a few lines around each change. */
export function lineDiff(a, b, around = 2) {
  const x = rows(a), y = rows(b), n = x.length, m = y.length, L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const all = []; let i = 0, j = 0;
  while (i < n || j < m) { if (i < n && j < m && x[i] === y[j]) { all.push({ t: " ", s: x[i] }); i++; j++; } else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) all.push({ t: "-", s: x[i++] }); else all.push({ t: "+", s: y[j++] }); }
  const near = all.map((r, k) => all.slice(Math.max(0, k - around), k + around + 1).some((q) => q.t !== " ")), out = [];
  all.forEach((r, k) => { if (near[k]) out.push(r); else if (k && near[k - 1]) out.push({ t: "@", s: "…" }); });
  return out;
}
export const parseLines = (text) => rows(text).map((s) => { const m = /^\s*(\d+)\s?(.*)$/.exec(s); return m ? { n: Number(m[1]), text: m[2] } : { n: null, text: s }; });
