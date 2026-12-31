import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { Terminal, supportsTui } from '../src/tui/terminal.js';
import { enableExtendedKeys, disableExtendedKeys, submitHint } from '../src/features/foundation/input-keys.js';
import { rowStyle } from '../src/features/foundation/theme.js';

function fixture(env = {}) {
  const input = new PassThrough(), output = new PassThrough();
  const raw = [], chunks = [], keys = [], pastes = [];
  input.isTTY = output.isTTY = true; input.isRaw = false;
  input.setRawMode = value => { raw.push(value); input.isRaw = value; };
  output.columns = 100; output.rows = 12;
  output.on('data', chunk => chunks.push(String(chunk)));
  const terminal = new Terminal({ input, output, env });
  terminal.on('key', (text, key) => keys.push({ text, key }));
  terminal.on('paste', text => pastes.push(text));
  return { terminal, input, output, raw, chunks, keys, pastes };
}

test('enhanced CSI-u and modifyOtherKeys survive every byte boundary and advertise only decoded support', () => {
  for (const report of ['\x1b[13;5u', '\x1b[27;5;13~', '\x1b[13;5:3u']) {
    for (let split = 1; split < report.length; split++) {
      const f = fixture();
      try {
        assert.equal(f.terminal.enhancedKeys, false);
        assert.doesNotMatch(submitHint({ enhanced: f.terminal.enhancedKeys }), /Ctrl\+Enter/);
        f.terminal.feed(report.slice(0, split));
        assert.equal(f.keys.length, 0);
        f.terminal.feed(report.slice(split));
        assert.equal(f.keys.length, 1);
        assert.equal(f.keys[0].text, '');
        assert.equal(f.keys[0].key.sequence, report);
        assert.equal(f.terminal.enhancedKeys, true);
        assert.match(submitHint({ enhanced: f.terminal.enhancedKeys }), /Ctrl\+Enter/);
        if (report.includes(':3')) assert.equal(f.keys[0].key.ignored, true);
        else assert.equal(f.keys[0].key.ctrl, true);
      } finally { f.terminal.stop(); }
    }
  }
});

test('mixed normal UTF-8, arrows, controls, Alt and enhanced reports retain readline contract', () => {
  const f = fixture();
  try {
    const bytes = Buffer.from('界a\x1b[A\x1b[B\x1b[C\x1b[D\x03\x1bx\r\n\x1b[13;5uZ');
    for (const byte of bytes) f.terminal.onData(Buffer.from([byte]));
    assert.deepEqual(f.keys.map(x => x.key.name), [
      undefined, 'a', 'up', 'down', 'right', 'left', 'c', 'x', 'return', 'enter', 'return', 'z'
    ]);
    assert.equal(f.keys[0].text, '界');
    assert.equal(f.keys[6].key.ctrl, true);
    assert.equal(f.keys[7].key.meta, true);
    assert.equal(f.keys[10].text, '');
    assert.equal(f.keys[10].key.ctrl, true);
  } finally { f.terminal.stop(); }
});

test('40ms parser timeout resets on fragments and never flushes unfinished paste', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  try {
    f.terminal.feed('\x1b['); t.mock.timers.tick(39);
    assert.equal(f.keys.length, 0);
    f.terminal.feed('13;'); t.mock.timers.tick(39);
    assert.equal(f.keys.length, 0);
    f.terminal.feed('5u');
    assert.equal(f.keys.length, 1);
    f.terminal.feed('\x1b[200~y\r\n/approve\x03\x1b[13;5u');
    t.mock.timers.tick(400);
    assert.equal(f.keys.length, 1); assert.deepEqual(f.pastes, []);
    f.terminal.feed('\x1b[201~');
    assert.deepEqual(f.pastes, ['y\n/approve[13;5u']);
    assert.equal(f.keys.length, 1);
    f.terminal.feed('\x1b'); t.mock.timers.tick(40);
    assert.equal(f.terminal.parser.pending, '');
  } finally { f.terminal.stop(); }
});

test('byte-fragmented multiline paste sanitizes controls without activation, then ordinary keys resume', () => {
  const f = fixture();
  try {
    const pasted = 'y\r\n/approve\n界\x03\x00\u202e\x1b[13;5u';
    for (const byte of Buffer.from('\x1b[200~' + pasted + '\x1b[201~')) {
      f.terminal.onData(Buffer.from([byte]));
    }
    assert.deepEqual(f.pastes, ['y\n/approve\n界[13;5u']);
    assert.equal(f.keys.length, 0);
    assert.equal(f.terminal.enhancedKeys, false);
    f.terminal.feed('n');
    assert.equal(f.keys[0].text, 'n');
  } finally { f.terminal.stop(); }
});

test('lifecycle restores raw mode, all three readableFlowing states, listeners and VT modes', () => {
  for (const flowing of [null, false, true]) {
    for (const oldRaw of [false, true]) {
      const f = fixture();
      f.input.isRaw = oldRaw;
      if (flowing === false) f.input.pause();
      if (flowing === true) f.input.resume();
      assert.equal(f.input.readableFlowing, flowing);
      f.terminal.start(); f.terminal.start();
      assert.equal(f.terminal.enhancedKeys, false);
      assert.equal(f.input.listenerCount('data'), 1);
      f.terminal.stop(); f.terminal.stop();
      assert.deepEqual(f.raw, [true, oldRaw]);
      assert.equal(f.input.readableFlowing, flowing);
      assert.equal(f.input.listenerCount('data'), 0);
      assert.equal(f.output.listenerCount('resize'), 0);
      const text = f.chunks.join('');
      assert.ok(text.includes('\x1b[?1049h\x1b[?2004h' + enableExtendedKeys));
      assert.ok(text.includes(disableExtendedKeys + '\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1049l'));
      f.terminal.start(); f.terminal.feed('a'); f.terminal.stop();
      assert.equal(f.keys.at(-1).text, 'a');
      assert.equal(f.input.readableFlowing, flowing);
    }
  }
});

test('partial start failures and failed raw restoration still disable extended keys', () => {
  for (const failure of ['raw-start', 'screen-start', 'raw-stop']) {
    const f = fixture();
    const write = f.output.write.bind(f.output);
    f.output.write = text => {
      if (failure === 'screen-start' && text.includes(enableExtendedKeys)) throw new Error('screen closed');
      return write(text);
    };
    f.input.setRawMode = value => {
      if (failure === 'raw-start' && value || failure === 'raw-stop' && !value) throw new Error('raw closed');
      f.input.isRaw = value;
    };
    if (failure === 'raw-stop') { f.terminal.start(); f.terminal.stop(); }
    else assert.throws(() => f.terminal.start(), /closed/);
    assert.equal(f.terminal.active, false);
    assert.ok(f.chunks.join('').includes(disableExtendedKeys));
    assert.equal(f.input.listenerCount('data'), 0);
    assert.equal(f.output.listenerCount('resize'), 0);
    assert.equal(f.input.readableFlowing, null);
  }
});

test('Windows Terminal environment requests VT extended modes (simulated, not native Windows coverage)', () => {
  const f = fixture({ WT_SESSION: 'fake-windows-terminal', TERM: 'xterm-256color' });
  try {
    assert.equal(supportsTui(f.input, f.output, f.terminal.env), true);
    f.terminal.start(); f.terminal.draw([{ text: 'VT', kind: 'body' }], { theme: 'dark' });
    assert.ok(f.chunks.join('').includes(enableExtendedKeys));
    assert.ok(f.chunks.join('').includes('\x1b[38;2;'));
    assert.equal(f.terminal.ascii, false);
  } finally { f.terminal.stop(); }
});

test('all semantic roles and blank rows use foundation colors and erase-EOL background in both themes', () => {
  const roles = ['heading', 'logo', 'body', 'input', 'muted', 'warning', 'selected', 'success', 'border'];
  for (const theme of ['dark', 'light', 'auto']) {
    for (const trueColor of [false, true]) {
      const f = fixture(trueColor ? { COLORTERM: 'truecolor' } : {});
      try {
        f.terminal.start();
        const lines = roles.map(kind => ({ text: kind === 'selected' ? '> chosen' : kind, kind }));
        f.terminal.draw(lines, { theme });
        const base = rowStyle(theme, 'body', { trueColor });
        for (let i = 0; i < f.output.rows; i++) {
          const kind = roles[i] || 'body', text = lines[i]?.text || '';
          assert.equal(f.terminal.previous[i],
            '\x1b[0m' + rowStyle(theme, kind, { trueColor }) + text + '\x1b[0m' + base + '\x1b[K');
        }
        assert.doesNotMatch(f.chunks.join(''), /\x1b\[(?:90|2)m/);
        if (theme !== 'auto') {
          assert.equal(f.chunks.join('').includes('\x1b[38;2;'), trueColor);
          assert.equal(f.chunks.join('').includes('\x1b[48;2;'), trueColor);
        }
      } finally { f.terminal.stop(); }
    }
  }
});

test('NO_COLOR retains reverse selection, explicit marker and heading weight without color codes', () => {
  for (const theme of ['dark', 'light']) {
    const f = fixture({ NO_COLOR: '', COLORTERM: '24bit' });
    try {
      f.terminal.start();
      f.terminal.draw([{ text: '> chosen', kind: 'selected' }, { text: 'heading', kind: 'heading' }], { theme });
      const frame = f.terminal.previous.join('');
      assert.match(frame, /\x1b\[7;1m> chosen/);
      assert.match(frame, /\x1b\[1mheading/);
      assert.doesNotMatch(frame, /\x1b\[(?:3[0-9]|4[0-9]|9[0-9]|10[0-7])(?:;|m)/);
    } finally { f.terminal.stop(); }
  }
});

test('resize invalidates cached rows, cursor clamps and frame sanitization remains intact', () => {
  const f = fixture();
  try {
    let resized = 0;
    f.terminal.on('resize', () => resized++);
    f.terminal.start();
    const lines = [{ text: 'safe\x1b[2J\ntext', kind: 'input' }];
    f.terminal.draw(lines, { cursor: { row: 500, column: 500 } });
    assert.match(f.chunks.at(-1), /\x1b\[12;99H\x1b\[\?25h$/);
    assert.ok(f.terminal.previous[0].includes('safe[2J text'));
    f.output.emit('resize');
    assert.equal(resized, 1); assert.deepEqual(f.terminal.previous, []);
    f.terminal.draw(lines);
    assert.ok(f.chunks.at(-1).includes('\x1b[1;1H'));
  } finally { f.terminal.stop(); }
});
