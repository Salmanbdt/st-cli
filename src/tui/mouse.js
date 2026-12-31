// SGR mouse reporting (DECSET 1000 + 1006). The TUI runs on the alternate
// screen, which disables the terminal's own scrollback, so the wheel only
// works if the app asks for mouse events and scrolls its transcript itself.
// Parser shape drafted with AMD Token Lab Qwen4-35B-A3B, then tightened here.
// 1002 = button-event tracking: press/release PLUS drag motion (button+32),
// which is how a Termux touch swipe arrives. 1000 alone never reports motion.
export const enableMouse = '\x1b[?1000h\x1b[?1002h\x1b[?1006h';
export const disableMouse = '\x1b[?1006l\x1b[?1002l\x1b[?1000l';
const SGR = /^\x1b\[<(\d{1,7});(\d{1,7});(\d{1,7})([Mm])$/;
export function decodeMouse(sequence) {
  if (typeof sequence !== 'string') return null;
  const m = SGR.exec(sequence);
  if (!m) return null;
  const raw = Number(m[1]), x = Number(m[2]), y = Number(m[3]);
  if (raw > 100000 || x > 100000 || y > 100000) return null;
  const base = raw & ~28; // strip shift(4) meta(8) ctrl(16)
  const mods = { shift: !!(raw & 4), meta: !!(raw & 8), ctrl: !!(raw & 16) };
  if (base === 64 || base === 65) return { type: 'wheel', direction: base === 64 ? 'up' : 'down', x, y, ...mods };
  const motion = !!(base & 32);
  return { type: 'button', button: base & ~32, motion, x, y, release: m[4] === 'm', ...mods };
}
// scroll > 0 means "scrolled back into history" in this app.
export function scrollDelta(event, step = 3) {
  if (!event || event.type !== 'wheel') return 0;
  const s = Number.isFinite(step) && step > 0 ? Math.round(step) : 3;
  return event.direction === 'up' ? s : -s;
}
