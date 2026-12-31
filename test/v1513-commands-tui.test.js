// v1.5.13-dev audit: one canonical command per function (aliases hidden),
// every palette command actually dispatched, help/keyboard accuracy,
// settings panels (effort/scroll step), and error paths that never crash.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { validateConfig, initConfig } from '../src/config.js';
import { Agent } from '../src/agent.js';
import { TuiApp } from '../src/tui/app.js';
import { Settings } from '../src/tui/settings.js';
import { COMMANDS, COMMAND_ALIASES, resolveCommand, matches } from '../src/tui/layout.js';
import { compactMessages, contextStats, listFiles, searchEntries, KEYBINDINGS } from '../src/tui/workspace-tools.js';

function fixture(raw = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'st-cmd-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: 'mock-model', workspace: dir, allowExec: false, ...raw }), { mode: 0o600 });
  const config = validateConfig(JSON.parse(readFileSync(path)), {});
  const terminal = Object.assign(new EventEmitter(),
    { width: 90, height: 32, ascii: false, start() {}, stop() {}, draw() {}, setMouse() {} });
  const settings = new Settings(config, { path, env: {} });
  const remote = { calls: [], async stop() {}, async command(v) { this.calls.push(v); } };
  const app = new TuiApp(config, { terminal, settings, remoteFactory: () => remote,
    runtimeOptions: { home: join(dir, 'home') },
    agentFactory: (c, o) => new Agent(c, { ...o, uid: 1000, run: async () => ({ output: 'ok', exitCode: 0 }) }) });
  return { app, config, path, settings, remote, dir,
    dispose() { clearTimeout(app.redraw); rmSync(dir, { recursive: true, force: true }); } };
}
const last = f => f.app.entries.at(-1)?.text || '';
const type = async (app, text) => { for (const c of text) await app.key(c, {}); };
const press = (app, name, extra = {}) => app.key(undefined, { name, ...extra });

test('registry: one canonical visible command per function, aliases hidden but working', async () => {
  const ids = COMMANDS.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate palette rows');
  for (const alias of Object.keys(COMMAND_ALIASES)) assert.ok(!ids.includes(alias), `${alias} hidden`);
  for (const canonical of Object.values(COMMAND_ALIASES)) assert.ok(ids.includes(canonical), `${canonical} canonical`);
  assert.equal(resolveCommand('/RE'), '/remote');
  assert.equal(resolveCommand('/telegram'), '/remote');
  assert.equal(resolveCommand('/config'), '/settings');
  assert.equal(resolveCommand('/keys'), '/help');
  // Palette ranking: prefix beats description substring.
  assert.equal(matches(COMMANDS, '/re')[0].id, '/remote');
  assert.equal(matches(COMMANDS, '/s')[0].id, '/search');
  const f = fixture();
  try {
    for (const alias of ['/re', '/rc', '/telegram', '/remote']) {
      await f.app.command(alias); assert.equal(f.app.panel.type, 'remote', alias); f.app.panel = null;
    }
    await f.app.command('/config'); assert.equal(f.app.panel.type, 'config'); f.app.panel = null;
    await f.app.command('/keys'); assert.match(last(f), /Enter — Send message/);
    await f.app.command('/HELP'); assert.match(last(f), /Aliases: \/re = \/remote/);
    assert.doesNotMatch(last(f), /Enter = newline/);
  } finally { f.dispose(); }
});

test('every palette command is dispatched (none falls through to Unknown)', async () => {
  const f = fixture();
  try {
    // Commands needing a question/panel are exercised elsewhere; here each
    // canonical id must at least not report "Unknown command".
    for (const { id } of COMMANDS) {
      if (id === '/exit') continue;
      f.app.panel = null;
      const pending = f.app.command(id === '/search' ? '/search x' : id);
      // /new and /export open a question; cancel it via Esc.
      if (f.app.panel?.type === 'question') await press(f.app, 'escape');
      await pending.catch(() => {});
      assert.doesNotMatch(last(f), /Unknown command/, id);
      f.app.panel = null;
    }
  } finally { f.dispose(); }
});

test('/diff /files /search /compact /effort /fav work end to end', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.dir, 'sub')); writeFileSync(join(f.dir, 'sub', 'a.txt'), 'hello');
    await f.app.command('/files'); assert.match(last(f), /sub\//);
    await f.app.command('/files sub'); assert.match(last(f), /a\.txt · 5 B/);
    await f.app.command('/files ../outside'); assert.match(last(f), /escapes the workspace/);
    await f.app.command('/files sub/a.txt'); assert.match(last(f), /Not a folder/);
    await f.app.command('/diff'); assert.match(last(f), /Not a git work tree/);
    f.app.add('the needle is here', 'answer');
    await f.app.command('/search needle'); assert.match(last(f), /1 hit\(s\) for "needle"/);
    await f.app.command('/search'); assert.match(last(f), /Usage: \/search/);

    await f.app.command('/effort high');
    assert.equal(f.settings.effort, 'high'); assert.equal(f.config.effort, 'high');
    assert.equal(JSON.parse(readFileSync(f.path)).effort, 'high');
    await f.app.command('/effort bogus'); assert.match(last(f), /Usage: \/effort/);
    assert.equal(f.settings.effort, 'high', 'invalid effort keeps previous value');
    await f.app.command('/effort'); assert.equal(f.app.panel.type, 'effort'); f.app.panel = null;

    await f.app.command('/fav'); assert.match(last(f), /No favourite models yet/);
    await f.app.command('/fav add'); assert.match(last(f), /Favourite added: mock-model/);
    await f.app.command('/fav add other/model'); assert.match(last(f), /Favourite added: other\/model/);
    await f.app.command('/fav add other/model'); assert.match(last(f), /Already a favourite/);
    await f.app.command('/fav other/model');
    assert.equal(f.config.model, 'other/model');
    await f.app.command('/fav nope'); assert.match(last(f), /Not a favourite: nope/);
    await f.app.command('/fav remove other/model'); assert.match(last(f), /Favourite removed/);
    assert.deepEqual(JSON.parse(readFileSync(f.path)).favouriteModels, ['mock-model']);

    for (let i = 0; i < 20; i++) f.app.agent.messages.push({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` });
    await f.app.command('/compact'); assert.match(last(f), /Context compacted: \d+ earlier/);
    assert.ok(f.app.agent.messages.length <= 14);
    await f.app.command('/compact'); assert.match(last(f), /Nothing to compact/);
  } finally { f.dispose(); }
});

test('compactMessages/contextStats/searchEntries pure helpers', () => {
  const msgs = [{ role: 'system', content: 'sys' },
    ...Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }))];
  const { messages, removed } = compactMessages(msgs);
  assert.ok(removed > 0); assert.equal(messages[0].content, 'sys');
  assert.match(messages[1].content, /Context compacted/);
  assert.equal(compactMessages(msgs.slice(0, 3)).removed, 0);
  const stats = contextStats([{ role: 'user', content: 'abcd' }, { role: 'assistant', content: [{ type: 'text', text: 'efgh' }] }]);
  assert.deepEqual(stats, { messages: 2, chars: 8, approxTokens: 2 });
  const many = Array.from({ length: 30 }, (_, i) => ({ kind: 'answer', text: `hit ${i}` }));
  assert.match(searchEntries(many, 'hit'), /30 hit\(s\).*showing latest 20/);
});

test('arguments are honoured or rejected, never silently ignored', async () => {
  const f = fixture();
  try {
    await f.app.command('/exit now'); assert.equal(f.app.closed, false); assert.match(last(f), /Usage: \/exit/);
    await f.app.command('/reset please'); assert.match(last(f), /Usage: \/reset/);
    await f.app.command('/theme Dark'); assert.equal(f.settings.theme, 'dark');
    await f.app.command('/theme bogus'); assert.match(last(f), /Usage: \/theme/);
    assert.equal(f.settings.theme, 'dark');
    await f.app.command('/new Named Chat');
    assert.equal(f.app.runtime.current.name, 'Named Chat');
    await f.app.command('/resume Named');
    assert.equal(f.app.panel.type, 'sessions'); assert.equal(f.app.panel.query, 'Named');
    f.app.panel = null;
    await f.app.command('/bogus'); assert.match(last(f), /Unknown command: \/bogus/);
    await f.app.command('/remot'); assert.match(last(f), /Did you mean \/remote/);
    await f.app.command('/status');
    assert.match(last(f), /Context: \d+ messages · \d+ chars · ~\d+ tokens \(estimate/);
    assert.match(last(f), /Fallback providers: none/);
  } finally { f.dispose(); }
});

test('settings panel: effort + scroll step rows, unknown item is not the exec toggle', async () => {
  const f = fixture();
  try {
    f.app.showConfig();
    const ids = f.app.panel.items.map(i => i.id);
    for (const id of ['Reasoning effort', 'Scroll step', 'Approval mode', 'Mouse scroll']) assert.ok(ids.includes(id), id);
    assert.match(f.app.panel.items.find(i => i.id === 'Approval mode').description, /TURBO \(default\)/);
    await f.app.select(f.app.panel.items.find(i => i.id === 'Reasoning effort'));
    assert.equal(f.app.panel.type, 'effort');
    await f.app.select(f.app.panel.items.find(i => i.id === 'low'));
    assert.equal(f.settings.effort, 'low'); assert.equal(f.app.panel.type, 'config');
    const step = f.app.select(f.app.panel.items.find(i => i.id === 'Scroll step'));
    assert.equal(f.app.panel.type, 'question');
    f.app.panel.value = '7'; await press(f.app, 'return'); await step;
    assert.equal(f.settings.scrollStep, 7);
    const bad = f.app.select(f.app.panel.items.find(i => i.id === 'Scroll step'));
    f.app.panel.value = '99'; await press(f.app, 'return'); await bad;
    assert.equal(f.settings.scrollStep, 7); assert.match(last(f), /must be an integer 1-20/);
    await f.app.select({ id: 'No such setting' });
    assert.match(last(f), /Unknown setting/); assert.equal(f.app.panel.type, 'config');
    assert.throws(() => f.settings.save({ allowExec: 'yes' }), /allowExec must be true or false/);
  } finally { f.dispose(); }
});

test('approval default is Turbo everywhere; explicit ask persists', async () => {
  const f = fixture();
  try {
    assert.equal(f.config.approvalMode, 'turbo');
    assert.equal(f.app.runtime.approvalMode, 'turbo');
    f.settings.save({ theme: 'dark' });
    assert.equal(f.config.approvalMode, 'turbo', 'unrelated save must not flip to Ask');
    f.settings.save({ approvalMode: 'ask' });
    assert.equal(f.config.approvalMode, 'ask');
    f.settings.save({ theme: 'light' });
    assert.equal(f.config.approvalMode, 'ask', 'explicit Ask survives unrelated saves');
  } finally { f.dispose(); }
});

test('keyboard: Esc keeps draft, Ctrl+D scrolls then exits, word ops, panel Tab/Home/End', async () => {
  const f = fixture();
  try {
    await type(f.app, 'hello world');
    await press(f.app, 'w', { ctrl: true }); assert.equal(f.app.input, 'hello ');
    await press(f.app, 'left', { ctrl: true }); assert.equal(f.app.cursor, 0);
    await press(f.app, 'right', { ctrl: true }); assert.equal(f.app.cursor, 5);
    f.app.input = '/re'; f.app.cursor = 3; f.app.paletteDismissed = false;
    assert.ok(f.app.palette().length);
    await press(f.app, 'escape');
    assert.equal(f.app.input, '/re'); assert.equal(f.app.palette(), null);
    f.app.scroll = 20;
    await press(f.app, 'd', { ctrl: true });
    assert.ok(f.app.scroll < 20); assert.equal(f.app.closed, false);
    f.app.scroll = 5;
    await press(f.app, 'down', { shift: true }); assert.equal(f.app.scroll, 2);
    await press(f.app, 'up', { shift: true }); assert.equal(f.app.scroll, 5);
    f.app.showConfig();
    await press(f.app, 'tab'); assert.equal(f.app.panel.index, 1);
    await press(f.app, 'tab', { shift: true }); assert.equal(f.app.panel.index, 0);
    await press(f.app, 'end'); assert.equal(f.app.panel.index, f.app.panelItems().length - 1);
    await press(f.app, 'home'); assert.equal(f.app.panel.index, 0);
    await type(f.app, 'exec'); assert.ok(f.app.panel.query);
    await press(f.app, 'u', { ctrl: true }); assert.equal(f.app.panel.query, '');
    // Remote number shortcut must not fire while a search query is active.
    await f.app.command('/remote'); f.app.panel.query = 'stop';
    await f.app.key('1', {}); assert.deepEqual(f.remote.calls, []);
    f.app.panel.query = ''; await f.app.key('2', {});
    assert.deepEqual(f.remote.calls, ['/remote status']);
  } finally { f.dispose(); }
});

test('toggle question: arrows choose ON/OFF directionally', async () => {
  const f = fixture();
  try {
    const answer = f.app.question('pick', 'Toggle', { toggle: true });
    await press(f.app, 'left'); assert.equal(f.app.panel.toggle, true, 'Left keeps ON');
    await press(f.app, 'right'); assert.equal(f.app.panel.toggle, false);
    await press(f.app, 'right'); assert.equal(f.app.panel.toggle, false, 'Right keeps OFF');
    await press(f.app, 'return'); assert.equal(await answer, false);
  } finally { f.dispose(); }
});

test('help/keybindings match the real keys; initConfig works', async () => {
  assert.deepEqual(KEYBINDINGS[0], ['Enter', 'Send message (in a picker/form: select/continue)']);
  assert.match(KEYBINDINGS[1][1], /New line/);
  const dir = mkdtempSync(join(tmpdir(), 'st-init-'));
  try {
    const path = initConfig(join(dir, 'config.json'));
    const raw = JSON.parse(readFileSync(path));
    assert.equal(raw.model, 'REPLACE_WITH_YOUR_MODEL');
    assert.equal(raw.fallbacks, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const files = await listFiles(dir).catch(e => e.message);
  assert.match(String(files), /No such folder/);
});
