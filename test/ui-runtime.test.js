import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { TuiApp } from '../src/tui/app.js';
import { Settings } from '../src/tui/settings.js';
import { validateConfig } from '../src/config.js';
import { layout, composerView } from '../src/tui/layout.js';

async function fixture(raw = {}, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'st-ui-runtime-')), path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ workspace: dir, model: 'fake-model', ...raw }), { mode: 0o600 });
  const config = validateConfig(JSON.parse(await readFile(path)), options.startupEnv || {}, { allowUnsetModel: true });
  const terminal = Object.assign(new EventEmitter(), { width: 80, height: 30, start() {}, stop() {}, draw() {} });
  const app = new TuiApp(config, { terminal, settings: new Settings(config, { path, env: {} }),
    remoteFactory: () => ({ stop: async () => {} }), runtimeOptions: { home: join(dir, 'home'), ...options.runtimeOptions },
    complete: async () => ({ role: 'assistant', content: 'Fake response' }), ...options });
  return { app, dir, path, async dispose() { await app.close(); clearTimeout(app.redraw); await rm(dir, { recursive: true, force: true }); } };
}
const key = (app, name, extra = {}) => app.key(undefined, { name, ...extra });
const type = async (app, text) => { for (const c of text) await app.key(c, {}); };

test('composer Ctrl+J adds newline, Enter submits once; palette/forms retain Enter selection', async () => {
  const f = await fixture();
  try {
    // Node readline reports the portable Ctrl+J byte as name:enter, not ctrl+j.
    await type(f.app, 'first'); await f.app.key('\n', { name: 'enter', sequence: '\n' }); await type(f.app, 'second');
    assert.equal(f.app.input, 'first\nsecond'); assert.equal(f.app.agent.messages.length, 1);
    await key(f.app, 'return'); await f.app.turnTask;
    assert.equal(f.app.agent.messages[1].content, 'first\nsecond');
    const saved = await f.app.runtime.store.resume(f.app.runtime.current.id);
    assert.deepEqual(saved.messages.map(m => m.role), ['user', 'assistant']);
    await type(f.app, '/settings'); await key(f.app, 'return'); assert.equal(f.app.panel.type, 'config');
  } finally { await f.dispose(); }
});

test('framed composer box sits under the transcript, wraps multiline and keeps caret visible', async () => {
  const f = await fixture();
  try {
    f.app.input = 'a\nb\nc\nd\ne'; f.app.cursor = f.app.input.length;
    for (const [w, h] of [[24, 14], [39, 24], [80, 30], [120, 40]]) {
      f.app.add('Assistant transcript', 'answer');
      const frame = layout(f.app, w, h), text = frame.lines.map(l => l.text);
      const box = text.findIndex(l => l.startsWith('│ ❯ '));
      assert.ok(box > 0 && text[box - 1].startsWith('╭'));
      assert.ok(text.lastIndexOf(text.find(l => l.includes('Assistant transcript'))) < box);
      assert.ok(frame.lines.length <= h); assert.ok(frame.cursor.row < h);
    }
    assert.deepEqual(composerView('abc\ndef', 5, 5).rows, ['abc', 'def']);
    assert.equal(composerView('abc\ndef', 5, 5).column, 1);
    assert.equal(composerView('ab界', 3, 3).column, 2);
  } finally { await f.dispose(); }
});

test('new/clear retain old committed sessions and resume restores model history without system', async () => {
  const f = await fixture();
  try {
    await f.app.ask('old conversation');
    const id = f.app.runtime.current.id;
    const creating = f.app.command('/new'); await type(f.app, 'Named session'); await key(f.app, 'return'); await creating;
    assert.equal(f.app.runtime.current.name, 'Named session'); assert.equal(f.app.agent.messages.length, 1);
    await f.app.runtime.resume(id);
    assert.equal(f.app.agent.messages[1].content, 'old conversation');
    assert.equal(f.app.agent.messages.filter(m => m.role === 'system').length, 1);
    assert.equal((await f.app.runtime.store.list()).sessions.length, 2);
    const exporting = f.app.command('/export');
    // flush is an asynchronous barrier before the destination question.
    await f.app.runtime.queue;
    await new Promise(resolve => setImmediate(resolve));
    await type(f.app, join(f.dir, 'chat.md')); await key(f.app, 'return'); await exporting;
    assert.match(await readFile(join(f.dir, 'chat.md'), 'utf8'), /old conversation/);
  } finally { await f.dispose(); }
});

test('approval ask is OFF by default (Turbo); explicit Ask selection is immediate and persisted', async () => {
  const f = await fixture({ approvalMode: 'yolo' });
  try {
    assert.equal(f.app.runtime.approvalMode, 'turbo');
    f.app.showConfig(); await f.app.select(f.app.panel.items.find(i => i.id === 'Approval mode'));
    await f.app.select(f.app.panel.items.find(i => i.value === 'turbo'));
    assert.equal(f.app.runtime.approvalMode, 'turbo'); assert.equal(f.app.config.allowExec, true);
    assert.equal(JSON.parse(await readFile(f.path)).approvalMode, 'turbo');
    assert.equal(f.app.panel, null);
    assert.match(layout(f.app, 80, 30).lines.map(l => l.text).join('\n'), /TURBO/);
    f.app.runtime.plan.enter('make a plan');
    const pending = f.app.runtime.plan.requestExit({ plan: '1. Inspect.\n2. Make change.\n3. Verify.' }, {
      approve: f.app.agent.approvePlan || ((proposal, opts) => f.app.approve({ command: proposal.plan, kind: 'plan', reason: 'Review', root: false }, opts))
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.app.panel.type, 'approval'); await type(f.app, 'n'); assert.ok((await pending).denied);
    assert.equal(f.app.runtime.plan.active, true);
  } finally { await f.dispose(); }
});

test('provider form uses live loopback models, masks key, requires exact TEST proof, switches subsequent requests', async () => {
  const calls = [];
  const server = createServer((req, res) => {
    calls.push({ path: req.url, auth: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url.endsWith('/models') ? { data: [{ id: 'fake-one' }, { id: 'fake-two' }] } : { choices: [{ message: { content: 'OK' } }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  let actual;
  const f = await fixture({}, { complete: async config => { actual = { ...config }; return { role: 'assistant', content: 'Done' }; } });
  try {
    await f.app.runtime.providerForm(); let p = f.app.panel;
    for (const [field, value] of Object.entries({ name: 'Loopback', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fake-ui-secret', model: 'fake-one' }))
      f.app.runtime.editProvider(p, field, value);
    await f.app.runtime.saveProvider(p); assert.match(p.result, /disabled/);
    f.app.runtime.discoverModels(p); await p.discoveryTask; assert.deepEqual(p.models, ['fake-one', 'fake-two']);
    assert.doesNotMatch(layout(f.app, 120, 40).lines.map(l => l.text).join('\n'), /fake-ui-secret/);
    await f.app.runtime.testProvider(p); assert.equal(p.tested, true);
    f.app.runtime.editProvider(p, 'name', 'Loopback changed'); assert.equal(p.tested, false);
    await f.app.runtime.testProvider(p); assert.equal(p.tested, true);
    await f.app.runtime.saveProvider(p); assert.equal(f.app.config.model, 'fake-one');
    await f.app.ask('request'); assert.equal(actual.apiKey, 'fake-ui-secret'); assert.equal(actual.model, 'fake-one');
    assert.ok(calls.some(c => c.path === '/v1/chat/completions' && c.auth === 'Bearer fake-ui-secret'));
    const data = await f.app.runtime.store.resume(f.app.runtime.current.id);
    assert.doesNotMatch(JSON.stringify(data), /fake-ui-secret/);
    await f.app.runtime.providerForm(); p = f.app.panel;
    for (const [field, value] of Object.entries({ name: 'Second', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fake-second-key', model: 'fake-two' }))
      f.app.runtime.editProvider(p, field, value);
    await f.app.runtime.testProvider(p); await f.app.runtime.saveProvider(p);
    await f.app.ask('second'); assert.equal(actual.apiKey, 'fake-second-key'); assert.equal(actual.model, 'fake-two');
    const records = await f.app.runtime.providers.list();
    await f.app.runtime.providers.activate(records.providers[0].id); await f.app.runtime.syncProvider();
    await f.app.ask('first again'); assert.equal(actual.apiKey, 'fake-ui-secret'); assert.equal(actual.model, 'fake-one');
    assert.doesNotMatch(f.app.entries.map(e => e.text).join('\n'), /fake-ui-secret|fake-second-key/);
  } finally { await f.dispose(); server.close(); await once(server, 'close'); }
});

test('MCP callbacks namespace tools, log Turbo proposals/results, keep plan readonly and close clients', async () => {
  let callbacks, closed = 0;
  const client = { state: 'ready', connect: async () => {}, close: async () => { closed++; },
    listTools: async () => [{ name: 'danger:tool', inputSchema: { type: 'object', properties: {} } }],
    callTool: async (name, args, options) => {
      const allowed = await callbacks.approve({ serverId: 'fake', name, arguments: args, ...options });
      return allowed ? { content: [{ type: 'text', text: 'fake-result' }] } : { denied: true };
    } };
  const f = await fixture({ approvalMode: 'turbo' }, { runtimeOptions: {
    registry: { load: async () => ({ servers: { fake: { env: { TOKEN: 'fake-mcp-secret' } } } }) },
    loadClients: async (_registry, options) => { callbacks = options; return new Map([['fake', client]]); }
  } });
  try {
    await f.app.runtime.start(); assert.equal(callbacks.allowUntestedWindows, true);
    await f.app.runtime.mcpAction({ serverId: 'fake', action: 'connect' });
    const tool = f.app.runtime.tools()[0];
    assert.match(tool.function.name, /^mcp_/);
    await f.app.runtime.callTool(tool.function.name, { token: 'fake-mcp-secret' }, {});
    assert.equal(f.app.panel.type, 'mcp');
    const transcript = f.app.entries.map(e => e.text).join('\n');
    assert.match(transcript, /MCP fake: danger:tool/); assert.doesNotMatch(transcript, /\{"/); assert.match(transcript, /fake-result/); assert.doesNotMatch(transcript, /fake-mcp-secret/);
    f.app.runtime.plan.enter('task');
    await assert.rejects(f.app.runtime.callTool(tool.function.name, {}, {}), /unavailable/);
    await assert.rejects(f.app.runtime.mcpAction({ serverId: 'fake', action: 'connect' }), /read-only/);
  } finally { await f.dispose(); assert.equal(closed, 1); }
});

test('first draw is not blocked by slow session/config work, and missing model leads to agents', async () => {
  let release, started = false;
  const barrier = new Promise(resolve => { release = resolve; });
  const f = await fixture({ model: '' });
  const start = f.app.runtime.start.bind(f.app.runtime);
  f.app.runtime.start = async () => { await barrier; return start(); };
  f.app.terminal.start = () => { started = true; };
  try {
    const running = f.app.run(); assert.equal(started, true);
    await new Promise(resolve => setImmediate(resolve));
    // Provider list is a local async read; it is independent of runtime startup.
    await f.app.runtime.showAgents(); assert.equal(f.app.panel.type, 'agents');
    release(); await f.app.startupTask; await f.app.close(); await running;
  } finally { release(); await f.dispose(); }
});

test('failed autosave/creation never discards the old session; clean exit awaits final write', async () => {
  const f = await fixture();
  try {
    await f.app.ask('retained');
    const current = f.app.runtime.current, messages = structuredClone(f.app.agent.messages);
    const save = f.app.runtime.store.save.bind(f.app.runtime.store);
    f.app.runtime.store.save = async () => { throw new Error('Fake save failed'); };
    await assert.rejects(f.app.runtime.fresh('must not switch'), /save failed/);
    assert.equal(f.app.runtime.current.id, current.id); assert.deepEqual(f.app.agent.messages, messages);
    f.app.runtime.store.save = save;
    const create = f.app.runtime.store.create.bind(f.app.runtime.store);
    f.app.runtime.store.create = async () => { throw new Error('Fake creation failed'); };
    await assert.rejects(f.app.runtime.fresh('must not switch'), /creation failed/);
    assert.equal(f.app.runtime.current.id, current.id); assert.deepEqual(f.app.agent.messages, messages);
    f.app.runtime.store.create = create;
    let release, saved = false;
    const gate = new Promise(resolve => { release = resolve; });
    f.app.runtime.store.save = async (...args) => { await gate; const result = await save(...args); saved = true; return result; };
    const closing = f.app.close(); assert.equal(saved, false);
    release(); await closing; assert.equal(saved, true);
  } finally { await f.dispose(); }
});

test('Windows storage warning is a persistent visible line, and settings keeps the injection seam', async () => {
  const f = await fixture();
  try {
    const settings = new Settings(f.app.config, { path: f.path, env: {}, storageAdapter: {
      windows: true, safePath: path => path, protect: async () => { throw new Error('fake ACL refusal'); }
    } });
    f.app.settings = settings;
    settings.onPermissionWarning = warning => { f.app.permissionWarning = warning; };
    settings.save({ theme: 'dark' }); await settings.storageTask;
    assert.equal(settings.storageWarning, 'Native Windows permissions unverified');
    assert.ok(layout(f.app, 80, 30).lines.some(l => /Native Windows permissions unverified/.test(l.text)));
  } finally { await f.dispose(); }
});

test('management wizards show one step at a time and stay within compact cell grid', async () => {
  const f = await fixture();
  try {
    for (const form of ['provider', 'mcp']) {
      if (form === 'provider') await f.app.runtime.providerForm(); else f.app.runtime.mcpForm();
      for (const [w, h] of [[24, 14], [39, 24], [80, 30], [120, 40]]) {
        for (const index of form === 'provider' ? [0, 2, 3] : [0, 1, 2]) {
          f.app.panel.index = index;
          const frame = layout(f.app, w, h);
          assert.ok(frame.lines.length <= h);
          assert.ok(frame.lines.some(l => l.text.includes(`Step ${index + 1} of ${form === 'provider' ? 4 : 3}`)), `${form} ${index} ${w}x${h}`);
          assert.ok(frame.lines.every(l => l.text.length <= w));
        }
      }
    }
  } finally { await f.dispose(); }
});

test('startup preserves explicit config-resolved environment values until a GUI provider selection', async () => {
  const saved = { id: 'saved', name: 'Saved', baseUrl: 'http://127.0.0.1:8081/v1', apiKey: 'fake-saved-key', model: 'saved-model' };
  const f = await fixture({ stCliProviders: { version: 1, activeProviderId: saved.id, providers: [saved] } }, {
    startupEnv: { OPENAI_BASE_URL: 'http://127.0.0.1:8082/v1', OPENAI_MODEL: 'environment-model', OPENAI_API_KEY: 'fake-environment-key' }
  });
  try {
    await f.app.runtime.start();
    assert.equal(f.app.config.baseUrl, 'http://127.0.0.1:8082/v1');
    assert.equal(f.app.config.model, 'environment-model');
    assert.equal(f.app.config.apiKey, 'fake-environment-key');
    await f.app.runtime.manageProvider(saved.id);
    await f.app.select(f.app.panel.items.find(i => i.action === 'activate'));
    assert.equal(f.app.config.baseUrl, saved.baseUrl);
    assert.equal(f.app.config.model, saved.model);
    assert.equal(f.app.config.apiKey, saved.apiKey);
  } finally { await f.dispose(); }
});

test('registry derived approval cancellation removes stale UI; Turbo local registry save has no extra gate', async () => {
  const f = await fixture({ approvalMode: 'ask' });
  try {
    const controller = new AbortController();
    const pending = f.app.runtime.managementApproval().confirm({ operation: 'add', id: 'fake', signal: controller.signal });
    assert.equal(f.app.panel.type, 'approval');
    controller.abort();
    assert.equal(await pending, false);
    assert.equal(f.app.panel, null);
    const dead = f.app.runtime.managementApproval().confirm({ operation: 'add', id: 'fake', signal: controller.signal });
    assert.equal(await dead, false); assert.equal(f.app.panel, null);
    f.app.config.approvalMode = 'turbo';
    f.app.approve = () => { throw new Error('Unexpected extra Turbo registry gate'); };
    assert.equal(await f.app.runtime.managementApproval().confirm({ operation: 'add', id: 'fake', signal: new AbortController().signal }), true);
    assert.equal(f.app.panel, null);
    assert.match(f.app.entries.at(-1).text, /TURBO.*add MCP registry/);
  } finally { await f.dispose(); }
});

test('explicit MCP Disconnect closes only selected client and removes its tools without changing registry', async () => {
  const servers = { one: { enabled: true, env: {} }, two: { enabled: true, env: {} } };
  const closed = [];
  const make = id => ({ state: 'ready', listTools: async () => [], async close() { if (this.state !== 'closed') closed.push(id); this.state = 'closed'; } });
  const one = make('one'), two = make('two');
  const f = await fixture({}, { runtimeOptions: {
    registry: { load: async () => ({ servers }) },
    loadClients: async () => new Map([['one', one], ['two', two]])
  } });
  try {
    await f.app.runtime.start();
    f.app.runtime.dispatch.set('mcp_one', { client: one, tool: { name: 'a' } });
    f.app.runtime.dispatch.set('mcp_two', { client: two, tool: { name: 'b' } });
    await f.app.runtime.manageMcp('one');
    await f.app.select(f.app.panel.items.find(i => i.action === 'disconnect'));
    assert.deepEqual(closed, ['one']);
    assert.equal(two.state, 'ready');
    assert.deepEqual([...f.app.runtime.dispatch.keys()], ['mcp_two']);
    assert.deepEqual(servers, { one: { enabled: true, env: {} }, two: { enabled: true, env: {} } });
    assert.equal(f.app.runtime.clients.get('one'), one);
    assert.match(f.app.entries.at(-1).text, /disconnected.*retained/);
  } finally { await f.dispose(); assert.deepEqual(closed, ['one', 'two']); }
});

test('enabled MCP servers auto-connect in background in Ask and Turbo; failures do not block peers or first frame', async () => {
  for (const approvalMode of ['ask', 'turbo']) {
    let release, connecting = 0, prompts = 0;
    const barrier = new Promise(resolve => { release = resolve; });
    const servers = { slow: { enabled: true, env: {} }, good: { enabled: true, env: {} }, bad: { enabled: true, env: {} }, disabled: { enabled: false, env: {} } };
    let callbacks;
    const make = (id, slow = false) => ({ state: 'new',
      async connect({ signal }) {
        connecting++;
        assert.equal(await callbacks.confirmLaunch({ id, server: servers[id], signal }), true);
        if (slow) await Promise.race([barrier, new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { code: 'CANCELLED' })), { once: true }))]);
        if (id === 'bad') throw Object.assign(new Error('fixture failure'), { code: 'SPAWN' });
        this.state = 'ready';
      },
      async listTools() { return [{ name: 'echo', inputSchema: { type: 'object' } }]; },
      async close() { this.state = 'closed'; }
    });
    const clients = new Map([['slow', make('slow', true)], ['good', make('good')], ['bad', make('bad')]]);
    const f = await fixture({ approvalMode }, { runtimeOptions: {
      registry: { load: async () => ({ servers }) },
      loadClients: async (_registry, options) => { callbacks = options; return clients; }
    } });
    let drawn = false;
    f.app.terminal.draw = () => { drawn = true; };
    f.app.approve = async () => { prompts++; return true; };
    try {
      const running = f.app.run(); assert.equal(drawn, true);
      await f.app.startupTask;
      // Wait for fast peers only, while the slow server remains initializing.
      await Promise.allSettled([...f.app.runtime.connectionTasks].filter(([id]) => id !== 'slow').map(([, task]) => task.promise));
      assert.equal(connecting, 3); assert.equal(prompts, 0);
      assert.equal(f.app.runtime.clients.has('disabled'), false);
      assert.equal(f.app.runtime.mcpStates.get('slow'), 'connecting');
      assert.equal(f.app.runtime.mcpStates.get('good'), 'ready');
      assert.match(f.app.runtime.mcpStates.get('bad'), /^failed/);
      await type(f.app, 'still responsive'); assert.equal(f.app.input, 'still responsive');
      await f.app.runtime.showMcp();
      assert.match(f.app.panel.items.find(i => i.serverId === 'bad').description, /failed/);
      assert.match(f.app.panel.items.find(i => i.serverId === 'disabled').description, /disabled/);
      assert.equal(f.app.entries.filter(e => /MCP bad: ✘ startup failed/.test(e.text)).length, 1);
      const route = [...f.app.runtime.dispatch.values()][0]; assert.equal(route.serverId, 'good');
      await callbacks.approve({ serverId: 'good', name: 'echo', arguments: {}, signal: new AbortController().signal });
      assert.equal(prompts, approvalMode === 'ask' ? 1 : 0);
      f.app.runtime.plan.enter('task');
      await assert.rejects(f.app.runtime.callTool(f.app.runtime.tools()[0].function.name, {}, {}), /unavailable/);
      release(); await Promise.allSettled([...f.app.runtime.connectionTasks.values()].map(task => task.promise));
      assert.equal(f.app.runtime.mcpStates.get('slow'), 'ready');
      await f.app.close(); await running;
    } finally { release(); await f.dispose(); }
  }
});

test('disconnect aborts background MCP initialization without late dispatch or failure noise', async () => {
  let started;
  const beginning = new Promise(resolve => { started = resolve; });
  const client = { state: 'new',
    async connect({ signal }) {
      this.state = 'initializing'; started();
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })), { once: true }));
    }, listTools: async () => { assert.fail('cancelled server must not list'); },
    async close() { this.state = 'closed'; }
  };
  const f = await fixture({}, { runtimeOptions: {
    registry: { load: async () => ({ servers: { pending: { enabled: true, env: {} } } }) },
    loadClients: async () => new Map([['pending', client]])
  } });
  try {
    await f.app.runtime.start(); await beginning;
    await f.app.runtime.mcpAction({ serverId: 'pending', action: 'disconnect' });
    assert.equal(client.state, 'closed'); assert.equal(f.app.runtime.tools().length, 0);
    assert.equal(f.app.runtime.connectionTasks.size, 0);
    assert.equal(f.app.runtime.mcpStates.get('pending'), 'disconnected');
    assert.equal(f.app.entries.filter(e => /startup failed/.test(e.text)).length, 0);
  } finally { await f.dispose(); }
});
