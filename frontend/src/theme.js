// The light colors are made from the dark ones, rule by rule, so that both themes always have the same parts.
const hsl = (r, g, b) => { r /= 255; g /= 255; b /= 255; const M = Math.max(r, g, b), m = Math.min(r, g, b), l = (M + m) / 2, d = M - m; if (!d) return [0, 0, l]; const s = d / (1 - Math.abs(2 * l - 1)), h = M === r ? ((g - b) / d + 6) % 6 : M === g ? (b - r) / d + 2 : (r - g) / d + 4; return [h * 60, s, l]; };
const rgb = (h, s, l) => { const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2, [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]; return [r, g, b].map((v) => Math.round((v + m) * 255)); };
/** One color for a light background: greys are turned around, colors keep their hue and get dark enough to read. */
export function lightColor(hex) {
  const f = hex.length < 6 ? [...hex].map((c) => c + c).join("") : hex, [h, s, l] = hsl(...[0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16))), tail = f.slice(6);
  const strong = s > 0.42 && l > 0.3; const out = strong ? rgb(h, Math.min(0.85, s), l > 0.5 ? (h > 35 && h < 175 ? 0.29 : 0.38) : 0.4) : rgb(h, Math.min(s, 0.3), Math.max(0.1, Math.min(1, l < 0.16 ? 0.995 - l * 0.55 : 1 - l * 0.92)));
  return `#${out.map((v) => v.toString(16).padStart(2, "0")).join("")}${tail}`;
}
/** Rules on a colored ground (a primary button, an error badge) keep their text color. The picture of the controller stays as the controller is. */
export const lightCss = (css) => css.replace(/([^{}]*)\{([^{}]*)\}/g, (all, sel, body) => { if (/\.fp\b|\.fp-/.test(sel)) return all; const solid = /background(?:-color)?:\s*(?:var\(--(?:accent|bad|ok|cat|comm|sim|live|dq|unk)\)|#[ef5][0-9a-f]{2,5}\b)/i.test(body); return `${sel}{${body.replace(/(^|[;\s])((?:--)?[a-z0-9-]+)(\s*:\s*)([^;]*)/gi, (d, a, prop, c, val) => (solid && prop === "color" ? d : `${a}${prop}${c}${val.replace(/#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})\b/gi, (_, x) => lightColor(x)).replace(/rgba\(255,\s*255,\s*255,/g, "rgba(0,0,0,")}`))}}`; });
