import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { emitKeypressEvents } from 'node:readline';
import { safe, clip, cellWidth } from './text.js';
import { InputParser, enableExtendedKeys, disableExtendedKeys } from '../features/foundation/input-keys.js';
import { decodeMouse, enableMouse, disableMouse } from './mouse.js';
import { rowStyle, spanStyle, supportsTrueColor, colorDepth } from '../features/foundation/theme.js';

export function supportsTui(input = process.stdin, output = process.stdout, env = process.env) {
  return !!input.isTTY && !!output.isTTY && typeof input.setRawMode === 'function' && env.TERM !== 'dumb';
}
// Node/libuv provides VT output on modern Windows consoles; unsupported consoles
// can still use plain chat. Extended keyboard requests are safe to ignore.
export class Terminal extends EventEmitter {
  constructor({ input = process.stdin, output = process.stdout, env = process.env, mouse = true } = {}) {
    super();
    this.mouse = mouse !== false; this.input = input; this.output = output; this.env = env;
    this.ascii = env.ST_CLI_ASCII === '1' || process.platform === 'win32' && !env.WT_SESSION;
    this.previous = []; this.active = false; this.enhancedKeys = false;
    this.decoder = new StringDecoder('utf8');
    this.createKeys();
    this.parser = new InputParser({
      onData: text => this.keys.write(text),
      onKey: key => { this.enhancedKeys = true; this.emit('key', key.text || '', key); },
      onPaste: text => this.emit('paste', text),
      onMouse: sequence => { const event = decodeMouse(sequence); if (event) this.emit('mouse', event); }
    });
    this.onData = chunk => this.feed(this.decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    this.onResize = () => { this.previous = []; this.emit('resize'); };
  }
  createKeys() {
    this.keys = new PassThrough();
    emitKeypressEvents(this.keys, { escapeCodeTimeout: 40 });
    this.keys.on('keypress', (text, key) => this.emit('key', text, key || {}));
  }
  get width() { return Math.max(1, (this.output.columns || 80) - 1); }
  get height() { return Math.max(1, this.output.rows || 24); }
  start() {
    if (this.active) return;
    this.oldRaw = !!this.input.isRaw; this.oldFlowing = this.input.readableFlowing;
    if (this.keys.destroyed) this.createKeys();
    this.decoder = new StringDecoder('utf8'); this.parser.reset();
    this.previous = []; this.enhancedKeys = false; this.active = true;
    try {
      this.input.setRawMode(true); this.input.on('data', this.onData); this.input.resume();
      this.output.on('resize', this.onResize);
      const win=process.platform==='win32'; this.output.write('\x1b[?1049h\x1b[?2004h' + (win?'':enableExtendedKeys) + (this.mouse&&!win ? enableMouse : '') + '\x1b[2J\x1b[H');
    } catch (error) {
      this.stop(); throw error;
    }
  }
  setMouse(on) {
    const next = on !== false;
    if (next === this.mouse) return;
    this.mouse = next;
    if (this.active && process.platform !== 'win32') this.output.write(next ? enableMouse : disableMouse);
  }
  feed(text) {
    clearTimeout(this.escapeTimer);
    this.parser.feed(text);
    // Never flush an unfinished paste: it cannot become shortcuts or approval.
    if (this.parser.waiting) this.escapeTimer = setTimeout(() => {
      this.parser.flushIncomplete();
    }, 40);
  }
  draw(lines, { theme = 'auto', cursor } = {}) {
    if (!this.active) return;
    const options = { color: this.env.NO_COLOR === undefined, trueColor: supportsTrueColor(this.env), depth: colorDepth(this.env) };
    const base = rowStyle(theme, 'body', options);
    const frame = [];
    const output = ['\x1b[?25l'];
    for (let i = 0; i < this.height; i++) {
      const row = lines[i] || { text: '' };
      const style = rowStyle(theme, row.kind || 'body', options);
      let rendered;
      if (row.spans) {
        // Span-level styling: every span restarts from the row surface, so a
        // colour can never bleed into the next span or the unfilled area.
        let used = 0, body = '';
        for (const span of row.spans) {
          const text = clip(safe(span.text || '').replace(/\n/g, ' '), this.width - used);
          if (!text) continue;
          body += '\x1b[0m' + style + spanStyle(theme, span.style, options) + text;
          used += cellWidth(text);
        }
        if (row.fill && used < this.width) body += '\x1b[0m' + style + spanStyle(theme, row.fill, options) + ' '.repeat(this.width - used);
        rendered = body + '\x1b[0m' + base + '\x1b[K';
        if (!body) rendered = '\x1b[0m' + style + '\x1b[0m' + base + '\x1b[K';
      } else {
        const text = clip(safe(row.text || '').replace(/\n/g, ' '), this.width);
        // Reapply both foreground and background before erase-EOL, even on empty
        // rows. Selection/semantic colors must not bleed into the unfilled area.
        rendered = '\x1b[0m' + style + text + '\x1b[0m' + base + '\x1b[K';
      }
      frame.push(rendered);
      if (this.previous[i] !== rendered) output.push(`\x1b[${i + 1};1H${rendered}`);
    }
    this.previous = frame;
    if (cursor) {
      const r = Math.max(1, Math.min(this.height, cursor.row + 1));
      const c = Math.max(1, Math.min(this.width, cursor.column + 1));
      output.push(`\x1b[${r};${c}H\x1b[?25h`);
    } else output.push(`\x1b[${this.height};1H`);
    this.output.write(output.join(''));
  }
  stop() {
    clearTimeout(this.escapeTimer); this.parser.reset(); this.keys.destroy();
    if (!this.active) return;
    this.active = false;
    this.input.removeListener('data', this.onData); this.output.removeListener('resize', this.onResize);
    try { this.input.setRawMode(this.oldRaw); } catch { /* stream already closed */ }
    try {
      if (this.oldFlowing === true) this.input.resume();
      else {
        this.input.pause();
        // pause() changes null (never consumed) into false. Preserve all three
        // states, not merely isPaused(), for embedders sharing stdin.
        this.input.readableFlowing = this.oldFlowing;
      }
    } catch { /* stream already closed */ }
    try {
      this.output.write((this.mouse ? disableMouse : '') + disableExtendedKeys + '\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1049l');
    } catch { /* console closed */ }
  }
}
