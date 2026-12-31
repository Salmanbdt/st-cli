const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function safe(text) {
  return String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\t/g, '  ').replace(/\p{Bidi_Control}/gu, c => `<U+${c.codePointAt(0).toString(16).toUpperCase()}>`);
}
export function graphemes(text) { return [...segmenter.segment(text)].map(x => x.segment); }
export function cellWidth(text) {
  return graphemes(text).reduce((sum, cluster) => sum + clusterWidth(cluster), 0);
}
function clusterWidth(cluster) {
  const visible = [...cluster].filter(c => !/[\p{Mark}\p{Cf}]/u.test(c));
  if (!visible.length) return 0;
  return visible.some(c => {
    const n = c.codePointAt(0);
    return /\p{Extended_Pictographic}/u.test(c) || n >= 0x1100 &&
      (n <= 0x115f || n >= 0x2e80 && n <= 0xa4cf || n >= 0xac00 && n <= 0xd7a3 ||
       n >= 0xf900 && n <= 0xfaff || n >= 0xfe10 && n <= 0xfe6f ||
       n >= 0xff00 && n <= 0xff60 || n >= 0x1f1e6 && n <= 0x1faff || n >= 0x20000);
  }) ? 2 : 1;
}
export function clip(text, width) {
  let out = '', size = 0;
  for (const g of graphemes(text)) {
    const n = clusterWidth(g);
    if (size + n > width) break;
    out += g; size += n;
  }
  return out;
}
export function pad(text, width) { const s = clip(text, width); return s + ' '.repeat(Math.max(0, width - cellWidth(s))); }
export function wrap(text, width) {
  const result = [];
  for (const line of safe(text).split('\n')) {
    let current = '', size = 0;
    for (const g of graphemes(line)) {
      const n = clusterWidth(g);
      if (size + n > width && current) { result.push(current); current = ''; size = 0; }
      current += g; size += n;
    }
    result.push(current);
  }
  return result;
}
