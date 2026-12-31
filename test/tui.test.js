import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { validateConfig } from '../src/config.js';
import { Agent } from '../src/agent.js';
import { TuiApp } from '../src/tui/app.js';
import { Terminal, supportsTui } from '../src/tui/terminal.js';
import { Settings } from '../src/tui/settings.js';
import { matches, COMMANDS, layout, inputView } from '../src/tui/layout.js';
import { safe, cellWidth, clip, wrap } from '../src/tui/text.js';

function fixture(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'st-tui-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: 'mock-model', workspace: dir, allowExec: false, ...options.raw }), { mode: 0o600 });
  const config = validateConfig(JSON.parse(readFileSync(path)), {});
  const terminal = new EventEmitter();
  Object.assign(terminal, { width: 79, height: 30, ascii: false, start() {}, stop() {}, draw() {} });
  const settings = new Settings(config, { path, env: {} });
  const remote = { calls: [], async stop() {}, async command(value) { this.calls.push(value); } };
  const app = new TuiApp(config, { terminal, settings, remoteFactory: () => remote,
    runtimeOptions: { home: join(dir, 'home') },
    agentFactory: (c, o) => new Agent(c, { ...o, uid: 1000, run: async () => ({ output: 'ok', exitCode: 0 }) }),
    ...options.dependencies });
  return { app, config, path, settings, remote, dir, dispose() { clearTimeout(app.redraw); clearInterval(app.tick); rmSync(dir, { recursive: true, force: true }); } };
}
async function type(app, text) { for (const char of text) await app.key(char, {}); }
async function press(app, name, extra = {}) { await app.key(undefined, { name, ...extra }); }

test('default non-TTY CLI remains plain help, with no alternate screen or API/config needed', () => {
  const result = spawnSync(process.execPath, ['bin/st-cli.js'], { encoding: 'utf8', env: { ...process.env, ST_CLI_CONFIG: '/missing/tui/config' } });
  assert.equal(result.status, 0); assert.match(result.stdout, /Full-screen TUI/); assert.doesNotMatch(result.stdout + result.stderr, /\x1b/);
});
test('supportsTui requires both TTYs, raw mode and a capable TERM', () => {
  const input = { isTTY: true, setRawMode() {} }, output = { isTTY: true };
  assert.equal(supportsTui(input, output, {}), true);
  assert.equal(supportsTui(input, output, { TERM: 'dumb' }), false);
  assert.equal(supportsTui(input, { isTTY: false }, {}), false);
  assert.equal(supportsTui({ isTTY: true }, output, {}), false);
});
test('terminal strips controls and preserves Unicode; width accounts for emoji and CJK', () => {
  assert.equal(safe('\x1b[2Jabc\x07'), '[2Jabc');
  assert.equal(cellWidth('a界🙂'), 5); assert.equal(clip('a界b', 3), 'a界');
  assert.deepEqual(wrap('abcdef', 3), ['abc', 'def']);
  assert.equal(inputView('abcdef', 6, 4).text, 'def');
});
test('terminal lifecycle restores raw mode, bracketed paste, alternate screen and cursor', () => {
  const input = new PassThrough(), output = new PassThrough(); const chunks = []; const raw = [];
  input.isTTY = true; input.isRaw = false; input.setRawMode = v => raw.push(v);
  output.rows = 14; output.columns = 32; output.on('data', x => chunks.push(String(x)));
  const term = new Terminal({ input, output, env: { NO_COLOR: '1' } });
  term.start(); term.draw([{ text: 'hello\x1b[2J', kind: 'selected' }], { cursor: { row: 2, column: 4 } }); term.stop(); term.stop();
  assert.deepEqual(raw, [true, false]); const text = chunks.join('');
  assert.match(text, /\x1b\[\?1049h/); assert.match(text, /\x1b\[\?1049l/); assert.match(text, /\x1b\[\?2004l/);
  assert.match(text, /\x1b\[7;1m/); assert.match(text, /hello\[2J/);
  assert.equal(input.isPaused(), true); assert.equal(input.listenerCount('data'), 0); assert.equal(output.listenerCount('resize'), 0);
  const light = new Terminal({ input, output, env: {} });
  light.start(); light.draw([{ text: 'contrast', kind: 'muted' }], { theme: 'light' }); light.stop();
  const colored = chunks.join('').slice(text.length);
  assert.ok(colored.includes('\x1b[30;107m')); assert.ok(!colored.includes('\x1b[90m'));
});
test('fragmented bracketed paste is emitted as one safe text event, never approval keys', () => {
  const input = new PassThrough(), output = new PassThrough();
  input.setRawMode = () => {}; const term = new Terminal({ input, output, env: {} });
  const keys = [], pasted = [];
  term.on('key', (s, k) => keys.push(k.name)); term.on('paste', x => pasted.push(x));
  term.feed('\x1b[20'); term.feed('0~y\n\x1b[2J'); term.feed('unsafe\x1b[20'); term.feed('1~');
  assert.deepEqual(pasted, ['y\n[2Junsafe']); assert.deepEqual(keys, []); clearTimeout(term.escapeTimer); term.keys.destroy();
});
test('settings save atomically, retain unrelated config and never copy environment secrets', () => {
  const f = fixture({ raw: { customSetting: 'keep' } });
  try {
    f.settings.env = { OPENAI_MODEL: 'environment-model', OPENAI_API_KEY: 'secret' };
    assert.match(f.settings.save({ model: 'chosen-model' }), /OPENAI_MODEL/);
    f.settings.save({ theme: 'dark' });
    assert.equal(f.config.model, 'chosen-model'); assert.equal(f.settings.theme, 'dark');
    const raw = JSON.parse(readFileSync(f.path)); assert.equal(raw.customSetting, 'keep');
    assert.equal(raw.model, 'chosen-model'); assert.equal(raw.theme, 'dark');
    assert.doesNotMatch(readFileSync(f.path, 'utf8'), /secret|apiKey/);
    assert.throws(() => f.settings.save({ theme: 'wrong' })); f.settings.save({ allowRoot: true }); assert.equal(f.config.allowRoot, true); assert.throws(() => f.settings.save({ allowRoot: 'yes' }));
    assert.throws(() => f.settings.save({ model: 'escape\x1b' }));
  } finally { f.dispose(); }
});
test('slash palette live filtering, arrows, Enter selection and Esc cancellation', async () => {
  const f = fixture();
  try {
    await type(f.app, '/th'); assert.deepEqual(f.app.palette().map(x => x.id), ['/theme']);
    await press(f.app, 'return'); assert.equal(f.app.panel.type, 'theme');
    await press(f.app, 'escape'); await type(f.app, '/');
    const before = f.app.paletteIndex; await press(f.app, 'down'); assert.equal(f.app.paletteIndex, before + 1);
    // Esc dismisses the palette only; the draft survives.
    await press(f.app, 'escape'); assert.equal(f.app.input, '/'); assert.equal(f.app.palette(), null); assert.equal(f.app.panel, null);
    // Aliases are hidden from the palette: no duplicate /rc, /telegram, /config rows.
    assert.deepEqual(matches(COMMANDS, '/rc'), []);
    assert.deepEqual(matches(COMMANDS, '/telegram'), []);
    assert.deepEqual(matches(COMMANDS, '/re').map(x => x.id), ['/remote', '/reset', '/resume']);
  } finally { f.dispose(); }
});
test('model picker uses live loader, filters, saves and switches the actual config', async () => {
  let calls = 0;
  const f = fixture({ dependencies: { modelLoader: async () => { calls++; return ['alpha/a', 'beta/b']; } } });
  try {
    await f.app.command('/model'); await f.app.modelsTask;
    assert.equal(calls, 1); await type(f.app, 'beta'); assert.equal(f.app.panelItems().length, 1);
    await press(f.app, 'return'); assert.equal(f.config.model, 'beta/b');
    assert.equal(JSON.parse(readFileSync(f.path)).model, 'beta/b');
    assert.equal(f.app.agent.config.model, 'beta/b'); assert.equal(f.app.panel, null);
  } finally { f.dispose(); }
});
test('model picker cancellation aborts pending fetch and never reopens stale panel', async () => {
  let aborted = false;
  const f = fixture({ dependencies: { modelLoader: (c, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')); });
  }) } });
  try {
    await f.app.command('/model'); await press(f.app, 'escape'); await f.app.modelsTask;
    assert.equal(aborted, true); assert.equal(f.app.panel, null);
  } finally { f.dispose(); }
});
test('settings allowExec ON/OFF toggle with arrows', async () => {
  const f = fixture();
  try {
    await f.app.command('/config'); await type(f.app, 'exec');
    const change = f.app.select(f.app.panelItems()[0]);
    assert.equal(f.app.panel.type, 'question');
    // ON is left, OFF is right: Right chooses OFF (arrows choose, not flip).
    await press(f.app, 'right'); await press(f.app, 'return'); await change;
    assert.equal(f.config.allowExec, false);
    f.app.showConfig(); f.app.panel.query = 'exec';
    const enable = f.app.select(f.app.panelItems()[0]); await press(f.app, 'return'); await enable;
    assert.equal(f.config.allowExec, true); assert.match(f.app.agent.messages[0].content, /Execution enabled: true/);
    const off = f.app.select(f.app.panel.items.find(x => x.id === 'Allow execution')); await press(f.app, 'return'); await off; assert.equal(f.config.allowExec, false);
    await f.app.command('/theme light'); assert.equal(f.settings.theme, 'light');
  } finally { f.dispose(); }
});
test('in-TUI approvals are explicit, cancellable, root-specific and fail closed for hidden secrets', async () => {
  const f = fixture();
  const proposal = { command: 'printf ok', reason: 'test', root: false };
  try {
    const no = f.app.approve(proposal); await type(f.app, 'n'); assert.equal(await no, false);
    const yes = f.app.approve(proposal); await type(f.app, 'y'); assert.equal(f.app.panel.type, 'approval');
    await press(f.app, 'return'); assert.equal(await yes, true);
    const rootNo = f.app.approve({ ...proposal, root: true }); await type(f.app, 'y'); await press(f.app, 'return'); assert.equal(await rootNo, false);
    const rootYes = f.app.approve({ ...proposal, root: true }); await type(f.app, 'ROOT'); await press(f.app, 'return'); assert.equal(await rootYes, true);
    const c = new AbortController(), cancelled = f.app.approve(proposal, { signal: c.signal }); c.abort(); assert.equal(await cancelled, false);
    f.config.apiKey = 'dont-echo'; assert.equal(await f.app.approve({ ...proposal, command: 'echo dont-echo' }), false);
  } finally { f.dispose(); }
});
test('stream rendering updates before completion, shows activity and does not duplicate final answer', async () => {
  let finish, streamStarted;
  const started = new Promise(resolve => { streamStarted = resolve; });
  const f = fixture({ dependencies: { complete: async (c, m, { onDelta }) => {
    onDelta('Hello '); streamStarted(); await new Promise(resolve => { finish = resolve; }); onDelta('world');
    return { role: 'assistant', content: 'Hello world' };
  } } });
  try {
    const turn = f.app.ask('hello'); await started;
    assert.equal(f.app.busy, true); assert.equal(f.app.entries.at(-1).text, 'Hello '); assert.equal(f.app.status, 'Thinking');
    finish(); await turn;
    assert.equal(f.app.entries.filter(x => x.text === 'Hello world').length, 1); assert.equal(f.app.busy, false);
  } finally { f.dispose(); }
});
test('execution-disabled agent never opens approval even when provider proposes command', async () => {
  let step = 0;
  const f = fixture({ dependencies: { complete: async () => ++step === 1
    ? { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'id', reason: 'test', root: false }) } }] }
    : { role: 'assistant', content: 'Execution disabled.' } } });
  try { await f.app.ask('inspect'); assert.equal(f.app.panel, null); assert.match(f.app.agent.messages.find(x => x.role === 'tool').content, /disabled/); }
  finally { f.dispose(); }
});
test('prompt history, grapheme editing, clear vs reset and scrollback work', async () => {
  const f = fixture();
  try {
    f.app.history = ['first', 'second']; f.app.historyIndex = 2; await type(f.app, 'draft');
    await press(f.app, 'up'); assert.equal(f.app.input, 'second'); await press(f.app, 'down'); assert.equal(f.app.input, 'draft');
    f.app.input = ''; f.app.cursor = 0; await type(f.app, 'a🙂'); await press(f.app, 'left'); await press(f.app, 'delete'); assert.equal(f.app.input, 'a');
    f.app.agent.messages.push({ role: 'user', content: 'keep' });
    const clearing = f.app.command('/clear');
    assert.equal(f.app.panel.type, 'question'); assert.equal(f.app.agent.messages.length, 2);
    await type(f.app, 'Fresh session'); await press(f.app, 'return'); await clearing;
    assert.equal(f.app.agent.messages.length, 1);
    const saved = await f.app.runtime.store.list();
    assert.equal(saved.sessions.length, 2); assert.ok(saved.sessions.some(s => s.messageCount === 1));
    for (let i = 0; i < 50; i++) f.app.add(`line ${i}`);
    await press(f.app, 'pageup'); assert.ok(f.app.scroll > 0); layout(f.app, 79, 30);
    await press(f.app, 'end'); assert.equal(f.app.scroll, 0);
    await f.app.command('/reset'); assert.equal(f.app.agent.messages.length, 1);
  } finally { f.dispose(); }
});
test('all screens fit narrow/wide layouts; model lists paginate and tiny terminals explain minimum', async () => {
  const f = fixture();
  try {
    for (const [width, height] of [[39, 24], [79, 30], [119, 40], [24, 12]]) {
      for (const screen of ['normal', 'config', 'theme', 'remote', 'approval']) {
        f.app.panel = null;
        if (screen === 'config') f.app.showConfig();
        if (screen === 'theme') f.app.showThemes();
        if (screen === 'remote') await f.app.command('/remote');
        if (screen === 'approval') f.app.panel = { type: 'approval', title: 'Command approval', proposal: { command: 'echo '.repeat(200), reason: 'test', root: false }, value: '' };
        const frame = layout(f.app, width, height);
        assert.ok(frame.lines.length <= height, `${screen} ${width}x${height}: ${frame.lines.length}`);
      }
    }
    f.app.panelOpen('model', 'Select model', Array.from({ length: 111 }, (_, n) => ({ id: `model-${n}` })));
    f.app.panel.index = 80; const frame = layout(f.app, 79, 30);
    assert.match(frame.lines.map(x => x.text).join('\n'), /model-80/);
    assert.match(layout(f.app, 10, 5).lines[0].text, /enlarge/);
  } finally { f.dispose(); }
});
test('local Telegram aliases open menu and dispatch only literal local commands', async () => {
  const f = fixture();
  try {
    for (const alias of ['/telegram', '/remote', '/rc', '/re', '/REMOTE']) {
      await f.app.command(alias); assert.equal(f.app.panel.type, 'remote');
      await f.app.key('2', {}); assert.equal(f.remote.calls.at(-1), '/remote status');
    }
    await f.app.command('/rc off'); assert.equal(f.remote.calls.at(-1), '/remote off');
  } finally { f.dispose(); }
});
test('run/close removes process and terminal listeners and shuts remote bridge down', async () => {
  const f = fixture(), before = process.listenerCount('SIGTERM');
  try {
    const running = f.app.run(); assert.equal(process.listenerCount('SIGTERM'), before + 1);
    await f.app.close(); await running;
    assert.equal(process.listenerCount('SIGTERM'), before);
    assert.equal(f.app.terminal.listenerCount('key'), 0);
  } finally { f.dispose(); }
});

test('Unicode direction controls are made visible and hidden-command approvals fail closed', async () => {
  const f = fixture();
  try {
    assert.match(safe('abc\u202edef'), /<U\+202E>/);
    assert.equal(await f.app.approve({ command: 'echo \u202edef', reason: 'test', root: false }), false);
  } finally { f.dispose(); }
});

test('palette selection is visible without color; footer status line always exposes execution state', async () => {
  const f = fixture();
  try {
    await type(f.app, '/'); const frame = layout(f.app, 39, 24);
    assert.match(frame.lines.find(x => x.kind === 'selected').text, /^❯ /);
    assert.ok(frame.lines.some(x => /ASK|TURBO/.test(x.text)));
    f.app.terminal.ascii = true;
    assert.match(layout(f.app, 39, 24).lines.find(x => x.kind === 'selected').text, /^> /);
  } finally { f.dispose(); }
});
