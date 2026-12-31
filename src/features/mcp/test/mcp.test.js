import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, chmod, stat, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpRegistry, validateServer } from '../registry.js';
import { McpClient, loadMcpClients } from '../client.js';

const fixture = fileURLToPath(new URL('../fixtures/server.js', import.meta.url));
const auth = { source: 'human', confirm: async () => true };
const config = (mode = 'normal', marker) => ({ transport: 'stdio', command: process.execPath,
  args: [fixture, mode, ...(marker ? [marker] : [])] });
const code = expected => e => { assert.ok([expected].flat().includes(e.code), `Expected ${expected}, received ${e.code}`); assert.ok(!e.message.includes('SECRET')); return true; };
const gone = pid => assert.throws(() => process.kill(pid, 0), e => e.code === 'ESRCH');
async function client(t, mode = 'normal', extra = {}) {
  const c = new McpClient({ id: 'fixture', server: config(mode), confirmLaunch: async () => true,
    approve: async () => true, limits: { timeoutMs: 1000, killGraceMs: 40 }, ...extra });
  t.after(() => c.close());
  await c.connect();
  return c;
}
async function directory(t) {
  const d = await mkdtemp(join(tmpdir(), 'st-mcp-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}
test('initialize, initialized notification, list, approved call, close', async t => {
  const c = await client(t);
  const tools = await c.listTools();
  assert.equal(tools[0].name, 'echo');
  const result = await c.callTool('echo', { text: 'hello' });
  assert.equal(JSON.parse(result.content[0].text).text, 'hello');
  const pid = c.pid; await c.close(); gone(pid); assert.equal(c.state, 'closed');
  await c.close();
});
test('registry absent is empty; add/update/remove atomic private writes', async t => {
  const dir = await directory(t), path = join(dir, 'mcp.json'), store = new McpRegistry(path);
  assert.deepEqual(Object.keys((await store.load()).servers), []);
  await store.add('test', config(), auth);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  await store.update('test', { ...config(), enabled: false }, auth);
  assert.equal((await store.load()).servers.test.enabled, false);
  await store.remove('test', auth);
  assert.deepEqual(Object.keys((await store.load()).servers), []);
});
test('management is human-only, explicit confirmation, no command execution', async t => {
  const dir = await directory(t), store = new McpRegistry(join(dir, 'mcp.json'));
  await assert.rejects(store.add('test', config()), code('HUMAN_REQUIRED'));
  await assert.rejects(store.add('test', config(), { ...auth, source: 'model' }), code('HUMAN_REQUIRED'));
  await assert.rejects(store.add('test', config(), { ...auth, confirm: () => false }), code('DENIED'));
  assert.deepEqual(Object.keys((await store.load()).servers), []);
  await store.add('test', config(), auth);
  await assert.rejects(store.add('test', config(), auth), code('EXISTS'));
  await assert.rejects(store.remove('missing', auth), code('NOT_FOUND'));
});
test('autoload discovers enabled entries without launch', async t => {
  const dir = await directory(t), store = new McpRegistry(join(dir, 'mcp.json'));
  await store.add('one', config(), auth);
  await store.add('off', { ...config(), enabled: false }, auth);
  const clients = await loadMcpClients(store);
  assert.equal(clients.size, 1); assert.equal(clients.get('one').state, 'new');
  await assert.rejects(clients.get('one').connect(), code('DENIED'));
});
test('registry rejects malformed shapes, ids, env, HTTP and oversize', async t => {
  const dir = await directory(t), path = join(dir, 'mcp.json'), store = new McpRegistry(path);
  for (const value of ['{', '{"version":2,"servers":{}}', '{"version":1,"servers":[]}', '{"version":1,"servers":{},"secret":"SECRET"}']) {
    await writeFile(path, value, { mode: 0o600 }); await assert.rejects(store.load(), code('CONFIG'));
  }
  await writeFile(path, ' '.repeat(256 * 1024 + 1)); await assert.rejects(store.load(), code('CONFIG'));
  await rm(path);
  await assert.rejects(store.add('../bad', config(), auth), code('CONFIG'));
  for (const bad of [{ ...config(), transport: 'http' }, { ...config(), args: 'shell' },
    { ...config(), env: { 'BAD=KEY': 'SECRET' } }, { ...config(), env: { NODE_OPTIONS: '--require SECRET' } }])
    assert.throws(() => validateServer(bad));
});
test('registry rejects permissive and symlink files', async t => {
  const dir = await directory(t), path = join(dir, 'mcp.json'), store = new McpRegistry(path);
  await writeFile(path, '{"version":1,"servers":{}}', { mode: 0o644 });
  await chmod(path, 0o644); // Explicit even under Termux umask 077.
  await assert.rejects(store.load(), code('PERMISSIONS'));
  await chmod(path, 0o600); await store.load(); await rm(path);
  await symlink(join(dir, 'missing'), path); await assert.rejects(store.load(), code('PERMISSIONS'));
});
test('serialized same-instance writes retain both entries', async t => {
  const dir = await directory(t), store = new McpRegistry(join(dir, 'mcp.json'));
  await Promise.all([store.add('one', config(), auth), store.add('two', config(), auth)]);
  assert.equal(Object.keys((await store.load()).servers).length, 2);
});
test('launch denial, cancellation, callback failure and timeout never spawn', async () => {
  for (const [confirmLaunch, expected] of [[() => false, 'DENIED'], [() => { throw Error('SECRET'); }, 'GATE_FAILED'], [() => new Promise(() => {}), 'TIMEOUT']]) {
    const c = new McpClient({ id: 'x', server: config(), confirmLaunch, limits: { timeoutMs: 40 } });
    await assert.rejects(c.connect(), code(expected)); assert.equal(c.pid, undefined);
  }
  const signal = AbortSignal.abort();
  const c = new McpClient({ id: 'x', server: config(), confirmLaunch: () => true });
  await assert.rejects(c.connect({ signal }), code('CANCELLED')); assert.equal(c.pid, undefined);
});
test('tools/call always requires fresh approval; denies without callback', async t => {
  let calls = 0;
  const c = await client(t, 'normal', { approve: () => { calls++; return false; } });
  await c.listTools();
  await assert.rejects(c.callTool('echo'), code('DENIED'));
  await assert.rejects(c.callTool('echo'), code('DENIED')); assert.equal(calls, 2);
  const d = await client(t, 'normal', { approve: undefined }); await d.listTools();
  await assert.rejects(d.callTool('echo'), code('DENIED'));
});
test('plan gate precedes approval and rechecks after approval', async t => {
  let plan = true, approvals = 0;
  const c = await client(t, 'normal', { isPlanMode: () => plan, approve: () => { approvals++; plan = true; return true; } });
  await c.listTools();
  await assert.rejects(c.callTool('echo'), code('PLAN')); assert.equal(approvals, 0);
  plan = false; await assert.rejects(c.callTool('echo'), code('PLAN')); assert.equal(approvals, 1);
});
test('plan callback failure/non-boolean fails closed', async t => {
  for (const isPlanMode of [() => { throw Error('SECRET'); }, () => Promise.resolve(false)])
    { const c = await client(t, 'normal', { isPlanMode }); await c.listTools(); await assert.rejects(c.callTool('echo'), code('PLAN')); }
});
test('approval cancellation and timeout never send tools/call', async t => {
  const c = await client(t, 'normal', { approve: () => new Promise(() => {}), limits: { timeoutMs: 300, killGraceMs: 30 } });
  await c.listTools();
  await assert.rejects(c.callTool('echo', {}, { signal: AbortSignal.timeout(20) }), code('CANCELLED'));
  await assert.rejects(c.callTool('echo'), code('TIMEOUT'));
  assert.equal(c.state, 'ready');
});
test('approval argument mutation cannot change the approved request snapshot', async t => {
  const c = await client(t, 'normal', { approve: req => { req.arguments.value = 'changed'; return true; } });
  await c.listTools();
  assert.equal(JSON.parse((await c.callTool('echo', { value: 'original' })).content[0].text).value, 'original');
});
test('safe child environment inherits no arbitrary parent secret', async t => {
  process.env.ST_TEST_SECRET = 'SECRET';
  t.after(() => { delete process.env.ST_TEST_SECRET; });
  const c = await client(t, 'normal', { server: { ...config(), env: { FIXTURE_VALUE: 'explicit' } } });
  await c.listTools(); const value = JSON.parse((await c.callTool('echo')).content[0].text);
  assert.equal(value.inherited, null); assert.equal(value.explicit, 'explicit');
});
for (const [mode, expected] of [['badjson','PROTOCOL'], ['badresponse','PROTOCOL'], ['version','PROTOCOL'],
  ['frame','FRAME_LIMIT'], ['stderr','OUTPUT_LIMIT'], ['unknown','PROTOCOL'], ['exit',['EOF','EXIT']], ['hang','TIMEOUT'], ['stubborn','TIMEOUT']]) {
  test(`fixture ${mode}: bounded failure, redacted error and child cleanup`, async () => {
    const c = new McpClient({ id: 'x', server: config(mode), confirmLaunch: () => true,
      limits: { timeoutMs: 400, killGraceMs: 30, maxFrameBytes: 2048, maxOutputBytes: mode === 'frame' ? 20000 : 4096 } });
    await assert.rejects(c.connect(), code(expected)); await c.close(); gone(c.pid);
  });
}
test('single unknown response does not consume pending request', async t => {
  const c = await client(t, 'unknown-one'); await c.listTools();
});
test('missing executable yields safe spawn diagnostic', async () => {
  const c = new McpClient({ id: 'x', server: { ...config(), command: '/missing-SECRET-command' }, confirmLaunch: () => true });
  await assert.rejects(c.connect(), code('SPAWN')); await c.close();
});
test('cancel pending request terminates server and rejects all pending', async t => {
  const c = await client(t, 'list-hang');
  const a = c.listTools({ signal: AbortSignal.timeout(30) }), b = c.listTools();
  await Promise.all([assert.rejects(a, code('CANCELLED')), assert.rejects(b, code('CANCELLED'))]);
  const pid = c.pid; await c.close(); gone(pid);
});
test('pending request cap enforced', async t => {
  const c = await client(t, 'list-hang', { limits: { timeoutMs: 1000, maxPending: 1 } });
  const pending = c.listTools();
  const check = assert.rejects(pending, code('CLOSED'));
  await assert.rejects(c.listTools(), code('PENDING_LIMIT'));
  await c.close(); await check;
});
for (const [mode, expected] of [['tools','TOOL_LIMIT'], ['duplicate','PROTOCOL'], ['cursor','PROTOCOL']])
  test(`tool enumeration ${mode} is bounded and validated`, async t => {
    const c = await client(t, mode, { limits: { maxTools: 1, timeoutMs: 1000 } });
    await assert.rejects(c.listTools(), code(expected));
  });
test('tool call remote errors never expose remote text/data', async t => {
  const c = await client(t, 'remote-error'); await c.listTools();
  await assert.rejects(c.callTool('echo'), code('REMOTE'));
});
test('call cancellation kills child', async t => {
  const c = await client(t, 'call-hang'); await c.listTools();
  await assert.rejects(c.callTool('echo', {}, { signal: AbortSignal.timeout(20) }), code('CANCELLED'));
  await c.close(); gone(c.pid);
});
test('oversize outgoing arguments and invalid options fail before request', async t => {
  assert.throws(() => new McpClient({ id: 'x', server: config(), limits: { timeoutMs: 0 } }), code('CONFIG'));
  const c = await client(t, 'normal', { limits: { maxFrameBytes: 2048 } }); await c.listTools();
  await assert.rejects(c.callTool('echo', { x: 'x'.repeat(2000) }), code('FRAME_LIMIT'));
});
test('argv is passed literally without shell expansion', async t => {
  const c = await client(t, 'normal', { server: { ...config(), args: [fixture, 'normal', '', ';echo SECRET', '$(false)'] } });
  await c.listTools();
});
test('registry confirmation callback failure is redacted', async t => {
  const dir = await directory(t), store = new McpRegistry(join(dir, 'mcp.json'));
  await assert.rejects(store.add('x', config(), { source: 'human', confirm: () => { throw Error('SECRET'); } }), code('GATE_FAILED'));
});
test('registry oversized write is rejected without corrupting prior file', async t => {
  const dir = await directory(t), path = join(dir, 'mcp.json'), store = new McpRegistry(path);
  await store.add('one', config(), auth);
  const before = await readFile(path, 'utf8');
  const env = Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['VALUE_' + i, 'x'.repeat(8192)]));
  await assert.rejects(store.add('huge', { ...config(), env }, auth), code('CONFIG'));
  assert.equal(await readFile(path, 'utf8'), before);
});
test('invalid UTF-8 is rejected in registry', async t => {
  const dir = await directory(t), path = join(dir, 'mcp.json'), store = new McpRegistry(path);
  await writeFile(path, Buffer.from([0xff]), { mode: 0o600 });
  await assert.rejects(store.load(), code('CONFIG'));
});
test('server-initiated unsupported requests are refused without model callbacks', async t => {
  const c = await client(t, 'server-request'); await c.listTools(); await c.callTool('echo');
});
for (const [mode, expected] of [['eof', 'EOF'], ['badutf8', 'PROTOCOL']])
  test(`fixture ${mode}: stream failure cleans up`, async () => {
    const c = new McpClient({ id: 'x', server: config(mode), confirmLaunch: () => true, limits: { timeoutMs: 500 } });
    await assert.rejects(c.connect(), code(expected)); gone(c.pid);
  });
test('close terminates ordinary same-process-group descendant and reaps direct child', async t => {
  const dir = await directory(t), marker = join(dir, 'pid');
  const c = await client(t, 'descendant', { server: config('descendant', marker) });
  await c.close(); gone(c.pid);
  assert.equal(await readFile(marker + '.child-exited', 'utf8'), 'yes');
});
test('close during approval prevents late launch', async () => {
  let settle, reached;
  const gate = new Promise(resolve => { reached = resolve; });
  const c = new McpClient({ id: 'x', server: config(), confirmLaunch: () => new Promise(resolve => { settle = resolve; reached(); }) });
  const pending = c.connect(); await gate; await c.close(); settle(true);
  await assert.rejects(pending, code('CLOSED')); assert.equal(c.pid, undefined);
});
