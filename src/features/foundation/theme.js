// v1.3 ST terminal identity: one purple accent family plus semantic colours
// (green ok, rose permission, cyan labels, amber warnings, gray meta), taken
// from the cmdc study. Rows keep their v1.1 surface; spans carry meaning.
export const palettes = Object.freeze({
  dark: Object.freeze({
    background: '#111418', body: '#f5f7fa', heading: '#ffffff', logo: '#e4ccff',
    muted: '#c7cdd6', warning: '#ffd166', success: '#9de1ac', border: '#aab4c2',
    selectedBackground: '#5b21b6', selectedText: '#ffffff', input: '#f5f7fa'
  }),
  light: Object.freeze({
    background: '#fafbfc', body: '#18212c', heading: '#101820', logo: '#3b0764',
    muted: '#445161', warning: '#8b3000', success: '#145b2f', border: '#445161',
    selectedBackground: '#5b21b6', selectedText: '#ffffff', input: '#18212c'
  })
});
function rgb(hex) {
  return [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
}
export function contrast(foreground, background) {
  function luminance(hex) {
    const [r, g, b] = rgb(hex).map(x => { const n = x / 255; return n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4; });
    return .2126 * r + .7152 * g + .0722 * b;
  }
  const a = luminance(foreground), b = luminance(background);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}
function colors(fg, bg) { return `\x1b[38;2;${rgb(fg).join(';')}m\x1b[48;2;${rgb(bg).join(';')}m`; }
const fgTrue = hex => `\x1b[38;2;${rgb(hex).join(';')}m`;
const bgTrue = hex => `\x1b[48;2;${rgb(hex).join(';')}m`;

// Semantic roles. dark = dark/auto foreground, light = light-theme foreground,
// c256 = xterm-256 index, c16 = ANSI-16 SGR (never 90/dim: palettes vary).
const ROLES = {
  body: {},
  bold: { bold: true },
  italic: { italic: true },
  accent: { dark: '#a599e9', light: '#6d28d9', c256: 147, c16: 95 },
  heading: { dark: '#e4ccff', light: '#5b21b6', c256: 189, c16: 95, bold: true },
  subheading: { dark: '#b1baf9', light: '#4338ca', c256: 147, c16: 95, bold: true },
  logo: { dark: '#e4ccff', light: '#5b21b6', c256: 189, c16: 95, bold: true },
  code: { dark: '#9de1ac', light: '#047857', c256: 151, c16: 32 },
  codeKeyword: { dark: '#c4b5fd', light: '#6d28d9', c256: 183, c16: 35 },
  codeString: { dark: '#86efac', light: '#15803d', c256: 120, c16: 32 },
  codeComment: { dark: '#8a94a8', light: '#4b5563', c256: 245, c16: 37, italic: true },
  label: { dark: '#67e8f9', light: '#0e7490', c256: 116, c16: 36 },
  link: { dark: '#b1baf9', light: '#4338ca', c256: 147, c16: 34, underline: true },
  meta: { dark: '#8a94a8', light: '#4b5563', c256: 245, c16: 37 },
  hint: { dark: '#8a94a8', light: '#4b5563', c256: 245, c16: 37, italic: true },
  quote: { dark: '#c7cdd6', light: '#374151', c256: 252, c16: 37, italic: true },
  rule: { dark: '#4b5563', light: '#9ca3af', c256: 240, c16: 37 },
  border: { dark: '#6d5fb3', light: '#7c6fcf', c256: 97, c16: 35 },
  ok: { dark: '#34d399', light: '#047857', c256: 78, c16: 32 },
  warn: { dark: '#f5b731', light: '#b45309', c256: 221, c16: 33 },
  danger: { dark: '#fb7185', light: '#be123c', c256: 204, c16: 31, bold: true },
  input: {},
  placeholder: { dark: '#8a94a8', light: '#4b5563', c256: 245, c16: 37 },
  // Filled roles: user-message bar, tool chips, permission badge, selected row.
  userBar: { dark: '#f5f3ff', light: '#ffffff', c256: 231, c16: 97, bg: '#3b1d8f', bg256: 54, bg16: 45 },
  userMarker: { dark: '#e4ccff', light: '#e4ccff', c256: 189, c16: 97, bg: '#3b1d8f', bg256: 54, bg16: 45, bold: true },
  chip: { dark: '#ffffff', light: '#ffffff', c256: 231, c16: 97, bg: '#5b21b6', bg256: 55, bg16: 45, bold: true },
  chipMcp: { dark: '#ffffff', light: '#ffffff', c256: 231, c16: 97, bg: '#3730a3', bg256: 61, bg16: 44, bold: true },
  chipRoot: { dark: '#ffffff', light: '#ffffff', c256: 231, c16: 97, bg: '#be123c', bg256: 161, bg16: 41, bold: true },
  chipOk: { dark: '#ffffff', light: '#ffffff', c256: 231, c16: 97, bg: '#047857', bg256: 29, bg16: 42, bold: true },
  badge: { dark: '#ffffff', light: '#ffffff', c256: 231, c16: 97, bg: '#be123c', bg256: 161, bg16: 41, bold: true },
  selected: { dark: '#ffffff', light: '#ffffff', c256: 231, c16: 97, bg: '#5b21b6', bg256: 55, bg16: 45, bold: true }
};
export const spanRoles = Object.freeze(Object.keys(ROLES));
const FILLED = new Set(['userBar', 'userMarker', 'chip', 'chipMcp', 'chipRoot', 'chipOk', 'badge', 'selected']);

/** Colour depth: 'true' | '256' | '16'. 256 covers Termux and most xterm-likes. */
export function colorDepth(env = process.env) {
  if (supportsTrueColor(env)) return 'true';
  return /256|direct/i.test(env.TERM || '') || env.COLORTERM || env.TERMUX_VERSION ? '256' : '16';
}
export function spanStyle(theme = 'auto', role = 'body', { color = true, trueColor = true, depth } = {}) {
  const r = ROLES[role] || ROLES.body;
  const attrs = (r.bold ? '\x1b[1m' : '') + (r.italic ? '\x1b[3m' : '') + (r.underline ? '\x1b[4m' : '');
  if (!color) return (FILLED.has(role) && role !== 'userBar' && role !== 'userMarker' ? '\x1b[7m' : '') + attrs;
  const mode = depth || (trueColor ? 'true' : '16');
  const light = theme === 'light';
  let out = '';
  if (r.dark) {
    if (mode === 'true') out += fgTrue(light ? r.light : r.dark);
    else if (mode === '256') out += `\x1b[38;5;${r.c256}m`;
    else out += `\x1b[${r.c16}m`;
  }
  if (r.bg) {
    if (mode === 'true') out += bgTrue(r.bg);
    else if (mode === '256') out += `\x1b[48;5;${r.bg256}m`;
    else out += `\x1b[${r.bg16}m`;
  }
  return out + attrs;
}
const AUTO = { heading: 'heading', logo: 'logo', muted: 'meta', warning: 'warn', success: 'ok', border: 'border' };
export function rowStyle(theme = 'auto', kind = 'body', { color = true, trueColor = true, depth } = {}) {
  if (!['dark', 'light', 'auto'].includes(theme)) theme = 'auto';
  if (!color) return kind === 'heading' || kind === 'logo' ? '\x1b[1m' : kind === 'selected' ? '\x1b[7;1m' : '';
  if (theme === 'auto') {
    // Terminal's own surface; semantic foreground only. Selection is a purple bar.
    if (kind === 'selected') return '\x1b[39;49m' + spanStyle('auto', 'selected', { trueColor, depth });
    return '\x1b[39;49m' + (AUTO[kind] ? spanStyle('auto', AUTO[kind], { trueColor, depth }) : '') + (kind === 'heading' ? '\x1b[1m' : '');
  }
  const p = palettes[theme];
  const weight = ['heading', 'logo', 'selected'].includes(kind) ? '\x1b[1m' : '';
  if (trueColor) return colors(kind === 'selected' ? p.selectedText : p[kind] || p.body, kind === 'selected' ? p.selectedBackground : p.background) + weight;
  const base = theme === 'light' ? '\x1b[30;107m' : '\x1b[97;40m';
  if (kind === 'selected') return base + (depth === '256' ? '\x1b[38;5;231;48;5;55m\x1b[1m' : '\x1b[7;1m');
  // Never use ANSI dim/bright-black for semantic text: terminal palettes vary.
  const status = kind === 'warning' ? (theme === 'light' ? '\x1b[31m' : '\x1b[93m') :
    kind === 'success' ? (theme === 'light' ? '\x1b[32m' : '\x1b[92m') : '';
  return base + status + weight;
}
/** Span style on top of a themed row: dark/light keep their surface background. */
export function themedSpan(theme, role, options = {}) {
  if (theme === 'auto' || !options.color && options.color !== undefined) return spanStyle(theme, role, options);
  if (role === 'body' || role === 'input') return rowStyle(theme, 'body', options);
  return spanStyle(theme, role, options);
}
export function supportsTrueColor(env = process.env) {
  return /^(truecolor|24bit)$/i.test(env.COLORTERM || '') || !!env.WT_SESSION;
}
