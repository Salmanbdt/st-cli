import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { PlanMode, exitPlanModeTool } from '../plan-mode.js';
import { InputParser, inputAction, decodeEnhancedKey, enableExtendedKeys, disableExtendedKeys, submitHint } from '../input-keys.js';
import { palettes, contrast, rowStyle, supportsTrueColor } from '../theme.js';

test('plan entry is validated, snapshots immutable, normal tools preserved outside plan', () => {
  const p = new PlanMode(); const tools = [{ function: { name: 'run_command' } }];
  assert.equal(p.active, false); assert.deepEqual(p.tools(tools), tools); assert.notEqual(p.tools(tools), tools);
  p.enter(' Fix the bug '); assert.equal(p.task, 'Fix the bug');
  assert.equal(p.snapshot().active, true); assert.ok(Object.isFrozen(p.snapshot()));
  assert.match(p.instruction(), /Only explicit local human approval/);
  assert.deepEqual(p.tools(tools), [exitPlanModeTool]);
  const returned = p.tools(); returned[0].function.name = 'changed';
  assert.equal(p.tools()[0].function.name, 'ExitPlanMode');
  for (const value of [null, 1, 'x'.repeat(16001)]) assert.throws(() => p.enter(value));
  for (const value of [0, -1, NaN, 300001]) assert.throws(() => new PlanMode({ approvalTimeoutMs: value }));
});
test('plan fail-closed gate blocks every command and MCP tool even when not advertised', () => {
  const p = new PlanMode(); p.enter();
  for (const name of ['run_command', 'mcp__server__tool', '', undefined, 'exitplanmode']) assert.match(p.denial(name), /blocked/);
  assert.equal(p.denial('ExitPlanMode'), null); p.reset();
  assert.equal(p.denial('run_command'), null); assert.equal(p.instruction(), '');
});
test('exit is local explicit approval and does not itself approve a command', async () => {
  const p = new PlanMode(); p.enter();
  let calls = 0;
  const approve = async proposal => { calls++; assert.equal(proposal.kind, 'ExitPlanMode'); return true; };
  assert.match((await p.requestExit({ plan: 'A' }, { remote: true, approve })).denied, /local only/);
  assert.equal(calls, 0); assert.equal(p.active, true);
  for (const args of [{}, { plan: '' }, { plan: 'x', extra: true }, { plan: 'x'.repeat(16001) }, [], null])
    assert.ok((await p.requestExit(args, { approve })).denied);
  assert.ok((await p.requestExit({ plan: 'A' })).denied); assert.equal(calls, 0);
  for (const answer of [false, 'yes', 1, undefined]) {
    assert.ok((await p.requestExit({ plan: 'A' }, { approve: async () => answer })).denied);
    assert.equal(p.active, true);
  }
  const result = await p.requestExit({ plan: 'A' }, { approve });
  assert.equal(result.approved, true); assert.match(result.message, /their own approval/);
  assert.equal(p.active, false); assert.equal(p.pending, false);
  assert.ok((await p.requestExit({ plan: 'A' }, { approve })).denied);
});
test('exit times out when the approval callback ignores cancellation', async () => {
  const p = new PlanMode({ approvalTimeoutMs: 10 }); p.enter();
  const result = await p.requestExit({ plan: 'A' }, { approve: () => new Promise(() => {}) });
  assert.ok(result.denied); assert.equal(p.active, true); assert.equal(p.pending, false);
});
test('abort fails closed before or during approval and errors never leak callback text', async () => {
  const p = new PlanMode(); p.enter(); const a = new AbortController(); a.abort();
  let calls = 0;
  assert.ok((await p.requestExit({ plan: 'A' }, { signal: a.signal, approve: () => { calls++; return true; } })).denied);
  assert.equal(calls, 0);
  const b = new AbortController();
  const pending = p.requestExit({ plan: 'A' }, { signal: b.signal, approve: () => new Promise(() => {}) });
  b.abort(); assert.ok((await pending).denied); assert.equal(p.active, true);
  const result = await p.requestExit({ plan: 'A' }, { approve: () => { throw new Error('secret'); } });
  assert.ok(result.denied); assert.ok(!JSON.stringify(result).includes('secret'));
});
test('pending exits reject duplicates and stale approval cannot leave a newer plan', async () => {
  const p = new PlanMode(); p.enter(); let accept;
  const pending = p.requestExit({ plan: 'A' }, { approve: () => new Promise(r => { accept = r; }) });
  await delay(0);
  assert.ok((await p.requestExit({ plan: 'B' }, { approve: async () => true })).denied);
  p.enter('new task'); accept(true);
  assert.match((await pending).denied, /changed|cancelled/); assert.equal(p.active, true); assert.equal(p.task, 'new task');
});
test('reset while approval pending invalidates any subsequent acceptance', async () => {
  const p = new PlanMode(); p.enter(); let accept;
  const pending = p.requestExit({ plan: 'A' }, { approve: () => new Promise(r => { accept = r; }) });
  await delay(0); p.reset(); p.enter('another session'); accept(true);
  assert.ok((await pending).denied); assert.equal(p.active, true);
});
test('Enter submits composer; Ctrl+J and Ctrl+Enter create newline', () => {
  assert.equal(inputAction('\r', { name: 'return' }), 'submit');
  assert.equal(inputAction('\r', { name: 'return', shift: true }), 'submit');
  assert.equal(inputAction('\n', { name: 'enter' }), 'newline');
  assert.equal(inputAction('', { name: 'j', ctrl: true }), 'newline');
  assert.equal(inputAction('', { name: 'return', ctrl: true }), 'newline');
  assert.equal(inputAction('j', { name: 'j' }), 'edit');
  for (const context of ['palette', 'form', 'approval']) assert.equal(inputAction('\r', { name: 'return' }, context), 'select');
});
test('extended key decoder supports CSI-u and modifyOtherKeys without release resubmission', () => {
  for (const sequence of ['\x1b[13;5u', '\x1b[27;5;13~', '\x1b[13;5:1u'])
    assert.equal(inputAction('', decodeEnhancedKey(sequence)), 'newline');
  assert.equal(inputAction('', decodeEnhancedKey('\x1b[13;2u')), 'submit');
  assert.equal(inputAction('', decodeEnhancedKey('\x1b[13;5:3u')), 'ignore');
  assert.equal(inputAction('', decodeEnhancedKey('\x1b[13;5:2u')), 'ignore');
  for (const sequence of ['\x1b[106;5u', '\x1b[27;5;106~'])
    assert.equal(inputAction('', decodeEnhancedKey(sequence)), 'newline');
  for (const sequence of ['\x1b[99;5u', '\x1b[27;5;99~']) {
    const k = decodeEnhancedKey(sequence); assert.equal(k.name, 'c'); assert.equal(k.ctrl, true);
  }
  for (const s of ['\x1b[A', '\x1b[13;9999u', '\x1b[13;0u', 'text', '\x1b[27;5;12~']) assert.equal(decodeEnhancedKey(s), null);
  // VM bug 2026-12-28: Shift+D in modifyOtherKeys/Kitty form must
  // decode to 'D', never leak to readline as "68~".
  assert.equal(decodeEnhancedKey('\x1b[27;2;68~').text, 'D');
  assert.equal(decodeEnhancedKey('\x1b[100;2u').text, 'D');
  assert.equal(decodeEnhancedKey('\x1b[68;2u').text, 'D');
  assert.equal(decodeEnhancedKey('\x1b[27;2;33~').text, '!');
  assert.equal(decodeEnhancedKey('\x1b[100;2:3u').ignored, true);
  assert.ok(!enableExtendedKeys.includes('4;2m'), 'modifyOtherKeys level 2 garbles shifted printables');
  assert.match(enableExtendedKeys, /\x1b/); assert.match(disableExtendedKeys, /\x1b/);
  assert.match(submitHint(), /Ctrl\+J/); assert.ok(!submitHint().includes('Ctrl+Enter'));
  assert.match(submitHint({ enhanced: true }), /Ctrl\+Enter/);
});
test('parser handles enhanced key fragmentation at every boundary', () => {
  const sequence = '\x1b[13;5u';
  for (let split = 1; split < sequence.length; split++) {
    const keys = [], data = [];
    const p = new InputParser({ onData: x => data.push(x), onKey: k => keys.push(k) });
    p.feed(sequence.slice(0, split)); assert.equal(keys.length, 0);
    p.feed(sequence.slice(split)); assert.equal(keys.length, 1); assert.equal(keys[0].ctrl, true);
    assert.deepEqual(data, []); assert.equal(p.waiting, false);
  }
});
test('parser preserves normal text/arrow sequences for readline', () => {
  const data = []; const p = new InputParser({ onData: x => data.push(x) });
  p.feed('abc\x1b[A\r\n'); assert.equal(data.join(''), 'abc\x1b[A\r\n');
  p.feed('\x1b'); assert.equal(p.waiting, true); p.flushIncomplete(); assert.equal(data.at(-1), '\x1b');
  p.feed('\x1b['); p.reset(); assert.equal(p.waiting, false);
});
test('bracketed multiline paste is text only, safely bounded, even with embedded control submissions', () => {
  const pasted = [], keys = [], data = [];
  const p = new InputParser({ onPaste: x => pasted.push(x), onKey: k => keys.push(k), onData: x => data.push(x) });
  const value = '\x1b[200~one\r\ntwo\rthree\n\x1b[13;5u\x00\u202eEND\x1b[201~';
  for (const c of value) p.feed(c);
  assert.equal(pasted.length, 1); assert.ok(pasted[0].startsWith('one\ntwo\nthree\n'));
  assert.ok(!pasted[0].includes('\x1b')); assert.ok(!pasted[0].includes('\u202e'));
  assert.deepEqual(keys, []); assert.deepEqual(data, []);
  const q = new InputParser({ maxPasteChars: 10, onPaste: x => pasted.push(x) });
  q.feed('\x1b[200~' + 'x'.repeat(1000000)); assert.ok(q.paste.length <= 10); assert.ok(q.pending.length <= 5);
  q.flushIncomplete(); assert.equal(pasted.length, 1);
  q.feed('\x1b[201~tail'); assert.equal(pasted[1].length, 10);
});
test('unknown fragmented CSI stays bounded and never becomes an enhanced key', () => {
  const keys = [], data = []; const p = new InputParser({ onData: x => data.push(x), onKey: x => keys.push(x) });
  p.feed('\x1b[' + ';'.repeat(1000000));
  assert.ok(p.pending.length < 64); assert.equal(keys.length, 0);
  p.flushIncomplete(); assert.equal(data.join('').length, 1000002);
});
test('every explicit theme text/selection pair exceeds 7:1 contrast', () => {
  for (const [name, p] of Object.entries(palettes)) {
    for (const role of ['body', 'heading', 'logo', 'muted', 'warning', 'success', 'border', 'input'])
      assert.ok(contrast(p[role], p.background) >= 7, `${name} ${role} ${contrast(p[role], p.background)}`);
    assert.ok(contrast(p.selectedText, p.selectedBackground) >= 7);
  }
});
test('logo, body and hints receive theme-aware colors; no faint styling, ANSI fallback or NO_COLOR', () => {
  for (const theme of ['dark', 'light']) {
    assert.notEqual(rowStyle(theme, 'logo'), rowStyle(theme === 'dark' ? 'light' : 'dark', 'logo'));
    for (const kind of ['body', 'muted', 'logo', 'heading', 'warning', 'selected', 'input']) {
      assert.ok(!rowStyle(theme, kind).includes('\x1b[2m'));
      assert.ok(!rowStyle(theme, kind, { trueColor: false }).includes('\x1b[90m'));
    }
    assert.equal(rowStyle(theme, 'body', { color: false }), '');
    assert.ok(!rowStyle(theme, 'logo', { color: false }).includes('38;'));
  }
  assert.equal(rowStyle('auto', 'body'), '\x1b[39;49m');
  assert.equal(supportsTrueColor({ COLORTERM: 'truecolor' }), true);
  assert.equal(supportsTrueColor({ WT_SESSION: 'id' }), true); assert.equal(supportsTrueColor({ TERM: 'xterm' }), false);
});
