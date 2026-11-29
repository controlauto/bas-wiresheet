// T3000 templates (HVAC package): validation of what the operator typed and the program sheets it creates. Everything is
// checked before the first draft is saved.

const POINT_RE = /^(IN|OUT|VAR)([1-9]\d{0,2})$/;
const LIMITS = { IN: 64, OUT: 64, VAR: 128 };

// categories an input accepts, from what its default is (the server applies the same rule: mapping.py)
export function inputTypes(i) {
  const d = String(i.default);
  if (i.exclusive || d.startsWith("VAR")) return ["VAR"];
  return d.startsWith("IN") ? ["IN", "VAR"] : ["OUT", "VAR"];
}

// what a field holds: the typed text, or the default when it was never touched (an emptied field is not the default)
export const templateValue = (input, values) => String(values[input.key] === undefined ? input.default : values[input.key]).trim();

function workVars(tpl) {
  const used = new Set();
  for (const item of tpl.sheets || []) {
    for (const range of (item.sheet.t3000 && item.sheet.t3000.work_vars) || []) {
      const m = /^VAR(\d+)(?:-(?:VAR)?(\d+))?$/i.exec(String(range).replace(/\s/g, ""));
      if (m) for (let n = Number(m[1]); n <= Number(m[2] || m[1]); n++) used.add(`VAR${n}`);
    }
  }
  return used;
}

/** {input key: message} for every problem; empty when the sheets can be created. */
export function templateIssues(tpl, values) {
  const out = {};
  const inputs = tpl.template.inputs;
  const slots = inputs.filter((i) => i.key.startsWith("program_"));
  for (const i of inputs) {
    const v = templateValue(i, values);
    if (slots.includes(i)) {
      if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 16) out[i.key] = "A program slot from 1 to 16";
    } else if (i.kind === "integer") {
      if (!/^\d+$/.test(v) || Number(v) < 1) out[i.key] = "A number";
    } else {
      const m = POINT_RE.exec(v.toUpperCase());
      if (!m) out[i.key] = "IN, OUT or VAR and its number";
      else if (!inputTypes(i).includes(m[1])) out[i.key] = `${inputTypes(i).join(" or ")} only`;
      else if (Number(m[2]) > LIMITS[m[1]]) out[i.key] = `${m[1]} goes from ${m[1]}1-${LIMITS[m[1]]}`;
    }
  }
  // two programs of one template run on the same controller: each needs its own slot
  const numbers = slots.filter((i) => !out[i.key]).map((i) => [i.key, Number(templateValue(i, values))]);
  for (const [key, n] of numbers) {
    if (numbers.some(([other, m]) => other !== key && m === n)) out[key] = "Each program of this template needs its own slot on the controller";
  }
  const work = workVars(tpl);
  const points = inputs.filter((i) => i.kind === "point" && !out[i.key]);
  for (const i of points) {
    const v = templateValue(i, values).toUpperCase();
    if (work.has(v)) out[i.key] = `${v} is a work variable of this template's programs`;
    else if (points.some((o) => o !== i && (i.exclusive || o.exclusive) && templateValue(o, values).toUpperCase() === v)) {
      out[i.key] = `${v} is used twice; ${(i.exclusive ? i : points.find((o) => o.exclusive && templateValue(o, values).toUpperCase() === v)).label} needs a variable of its own`;
    }
  }
  // one writer per point across every program of the set (any number of readers)
  const writers = {};
  for (const item of tpl.sheets || []) {
    for (const b of item.sheet.blocks || []) {
      const m = b.type === "t3_write" && /^\{\{(\w+)\}\}$/.exec(String((b.params || {}).point));
      const i = m && points.find((x) => x.key === m[1]);
      if (i) (writers[templateValue(i, values).toUpperCase()] ||= []).push(i.key);
    }
  }
  for (const [point, keys] of Object.entries(writers)) {
    if (keys.length < 2) continue;
    const names = [...new Set(keys.map((k) => inputs.find((x) => x.key === k).label))].join(" and ");
    for (const k of keys) out[k] ||= `${point} would be written twice: ${names}`;
  }
  return out;
}

/** One or more program sheets with the operator's points. Throws when templateIssues() finds anything. */
export function templateSheets(tpl, id, name, values) {
  const issues = templateIssues(tpl, values);
  if (Object.keys(issues).length) throw new Error(Object.values(issues)[0]);
  return tpl.sheets.map((item) => {
    let txt = JSON.stringify(item.sheet).split("{{set}}").join(id);
    for (const i of tpl.template.inputs) {
      const v = templateValue(i, values);
      txt = i.kind === "integer" ? txt.split(`"{{${i.key}}}"`).join(String(Number(v))) : txt.split(`{{${i.key}}}`).join(v.toUpperCase());
    }
    const s = JSON.parse(txt);
    const many = tpl.sheets.length > 1;
    return { ...s, id: `${id}${item.suffix}`, name: many ? `${name} - ${item.title}` : name,
      description: `${tpl.template.description} ${item.note || ""} Created from template "${tpl.template.name}".`.replace(/  +/g, " ") };
  });
}
