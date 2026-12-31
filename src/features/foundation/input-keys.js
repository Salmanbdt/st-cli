// Request disambiguated keyboard reports (Kitty/CSI-u) and xterm modifyOtherKeys.
// Level 1 only: level 2 reports EVERY shifted printable (Shift+D arrives as
// ESC[27;2;68~), which readline garbles into "68~" — VM bug 2026-12-28.
// Unsupported terminals ignore these; Ctrl+J is always the portable submit key.
export const enableExtendedKeys = '\x1b[>1u\x1b[>4;1m';
export const disableExtendedKeys = '\x1b[<u\x1b[>4m';
export function decodeEnhancedKey(sequence) {
  // Kitty/CSI-u: Unicode key ; modifiers[:event-type] u
  let m = /^\x1b\[(\d+);(\d+)(?::([123]))?u$/.exec(sequence);
  if (m) {
    const modifiers = Number(m[2]) - 1;
    if (!Number.isSafeInteger(modifiers) || modifiers < 0 || modifiers > 255) return null;
    const code = Number(m[1]);
    const letter = code >= 65 && code <= 90 || code >= 97 && code <= 122;
    if (m[3] === '3') return { ignored: true, sequence }; // release, never insert/submit
    if ([13, 10, 57345].includes(code) || letter && !!(modifiers & 4)) {
      if (m[3] === '2' && !!(modifiers & 4)) return { ignored: true, sequence }; // repeated submit
      return { name: letter ? String.fromCodePoint(code).toLowerCase() : code === 10 ? 'j' : 'return', ctrl: !!(modifiers & 4), shift: !!(modifiers & 1), meta: !!(modifiers & 2), sequence };
    }
    // Printable key reported in enhanced form (e.g. Shift+D = ESC[100;2u on
    // Kitty, ESC[68;2u elsewhere): decode to the typed character instead of
    // leaking the raw sequence to readline, which garbles it ("68~").
    return printableKey(code, modifiers, sequence, true);
  }
  // xterm modifyOtherKeys v2: ESC[27;modifiers;codepoint~ — codepoint is the
  // resulting character (Shift+D = 68 = 'D').
  m = /^\x1b\[27;(\d+);(\d+)~$/.exec(sequence);
  if (m) {
    const modifiers = Number(m[1]) - 1;
    if (!Number.isSafeInteger(modifiers) || modifiers < 0 || modifiers > 255) return null;
    const code = Number(m[2]);
    const letter = code >= 65 && code <= 90 || code >= 97 && code <= 122;
    if ([13, 10].includes(code) || letter && !!(modifiers & 4))
      return { name: letter ? String.fromCodePoint(code).toLowerCase() : code === 10 ? 'j' : 'return', ctrl: !!(modifiers & 4), shift: !!(modifiers & 1), meta: !!(modifiers & 2), sequence };
    return printableKey(code, modifiers, sequence, false);
  }
  return null;
}
function printableKey(code, modifiers, sequence, kittyBase) {
  if (code < 32 || code === 127 || code > 0x10ffff) return null;
  if (modifiers & 6) return null; // ctrl/meta combos stay with readline
  let text = String.fromCodePoint(code);
  // Kitty reports the unshifted base key: Shift+d arrives as code 100.
  if (kittyBase && (modifiers & 1) && code >= 97 && code <= 122) text = text.toUpperCase();
  return { name: text.toLowerCase(), text, ctrl: false, shift: !!(modifiers & 1), meta: false, sequence };
}
export function inputAction(text, key = {}, context = 'composer') {
  if (key.ignored) return 'ignore';
  const enterKey = ['return', 'enter'].includes(key.name);
  // The raw byte discriminates first: LF is the Ctrl+J byte, CR is Enter —
  // readline reports both with name 'enter'/'return' and no ctrl flag.
  const lfByte = text === '\n' || key.sequence === '\n';
  const submit = !lfByte && ((enterKey && !key.ctrl) || text === '\r');
  const newlineKey = lfByte || (key.ctrl && (enterKey || key.name === 'j'));
  if (context !== 'composer') return enterKey || submit || newlineKey ? 'select' : 'edit';
  if (submit) return 'submit';
  return newlineKey ? 'newline' : 'edit';
}
function pasteText(value, limit) {
  // Preserve real newlines, never hidden terminal instructions or bidi controls.
  return value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, limit);
}
// Use upstream of readline.emitKeypressEvents. Normal chunks remain readline's job.
// The existing Terminal owns the 40ms escape timer and calls flushIncomplete().
export class InputParser {
  constructor({ onData = () => {}, onKey = () => {}, onPaste = () => {}, onMouse = null, maxPasteChars = 16000 } = {}) {
    this.onMouse = onMouse;
    if (!Number.isInteger(maxPasteChars) || maxPasteChars < 1 || maxPasteChars > 100000) throw new Error('Invalid paste bound');
    this.onData = onData; this.onKey = onKey; this.onPaste = onPaste;
    this.maxPasteChars = maxPasteChars; this.pending = ''; this.paste = null;
  }
  get waiting() { return this.pending.length > 0 && this.paste === null; }
  feed(chunk) {
    if (typeof chunk !== 'string') throw new Error('Decode UTF-8 before key parsing');
    // Scan chunks incrementally so persistent pending state stays bounded even for hostile input.
    for (let i = 0; i < chunk.length; i += 4096) {
      this.pending += chunk.slice(i, i + 4096);
      this.#drain();
    }
  }
  #drain() {
    const open = '\x1b[200~', close = '\x1b[201~';
    while (this.pending) {
      if (this.paste !== null) {
        const end = this.pending.indexOf(close);
        if (end >= 0) {
          const value = (this.paste + this.pending.slice(0, end)).slice(0, this.maxPasteChars);
          this.pending = this.pending.slice(end + close.length); this.paste = null;
          this.onPaste(pasteText(value, this.maxPasteChars)); continue;
        }
        const keep = Math.min(close.length - 1, this.pending.length);
        this.paste = (this.paste + this.pending.slice(0, this.pending.length - keep)).slice(0, this.maxPasteChars);
        this.pending = this.pending.slice(-keep); return;
      }
      if (this.pending.startsWith(open)) { this.pending = this.pending.slice(open.length); this.paste = ''; continue; }
      if (this.pending[0] !== '\x1b') {
        const index = this.pending.indexOf('\x1b');
        const count = index < 0 ? this.pending.length : index;
        this.onData(this.pending.slice(0, count)); this.pending = this.pending.slice(count); continue;
      }
      if (open.startsWith(this.pending)) return;
      if (this.pending.startsWith('\x1b[')) {
        const end = this.pending.slice(2).search(/[@-~]/);
        if (end < 0 && this.pending.length < 64) return;
        if (end >= 0) {
          const sequence = this.pending.slice(0, end + 3);
          if (this.onMouse && sequence.startsWith('\x1b[<')) { this.pending = this.pending.slice(sequence.length); this.onMouse(sequence); continue; }
          const key = decodeEnhancedKey(sequence);
          this.pending = this.pending.slice(sequence.length);
          if (key) this.onKey(key); else this.onData(sequence);
          continue;
        }
      }
      // Other ANSI/Alt keys go to readline unchanged, not discarded.
      this.onData(this.pending[0]); this.pending = this.pending.slice(1);
    }
  }
  flushIncomplete() {
    if (this.paste !== null) return;
    if (this.pending) this.onData(this.pending);
    this.pending = '';
  }
  reset() { this.pending = ''; this.paste = null; }
}
export function submitHint({ enhanced = false, ascii = false } = {}) {
  if (ascii) return enhanced ? 'Enter send | Ctrl+J / Ctrl+Enter newline' : 'Enter send | Ctrl+J newline';
  return enhanced ? 'Enter send · Ctrl+J / Ctrl+Enter newline' : 'Enter send · Ctrl+J newline';
}
