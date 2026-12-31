import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../client.js';
import { McpRegistry } from '../registry.js';
const server = { transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('../fixtures/server.js', import.meta.url))] };
test('launch callback receives a derived signal aborted by its own timeout', async () => {
  let scope;
  const parent = new AbortController();
  const c = new McpClient({ id: 'x', server, limits: { timeoutMs: 20 },
    confirmLaunch: ({ signal }) => { scope = signal; return new Promise(() => {}); } });
  await assert.rejects(c.connect({ signal: parent.signal }), e => e.code === 'TIMEOUT');
  assert.ok(scope instanceof AbortSignal);
  assert.notEqual(scope, parent.signal);
  assert.equal(scope.aborted, true);
  assert.equal(parent.signal.aborted, false);
});
test('tool callback receives a derived signal aborted by its own timeout', async t => {
  let scope;
  const c = new McpClient({ id: 'x', server, confirmLaunch: () => true,
    limits: { timeoutMs: 300 }, approve: ({ signal }) => { scope = signal; return new Promise(() => {}); } });
  t.after(() => c.close()); await c.connect(); await c.listTools();
  await assert.rejects(c.callTool('echo'), e => e.code === 'TIMEOUT');
  assert.ok(scope instanceof AbortSignal);
  assert.equal(scope.aborted, true);
});
test('registry confirmation deadline rejects promptly; late consent cannot write', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'st-mcp-review-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new McpRegistry(join(dir, 'mcp.json'));
  let decide, scope;
  const result = store.add('late', server, { source: 'human', timeoutMs: 20,
    confirm: ({ signal }) => { scope = signal; return new Promise(resolve => { decide = resolve; }); }
  }).then(() => 'APPROVED', e => e.code);
  let timer;
  const state = await Promise.race([result, new Promise(resolve => { timer = setTimeout(() => resolve('STUCK'), 100); })]);
  clearTimeout(timer);
  decide(true); await result;
  assert.equal(state, 'TIMEOUT');
  assert.equal(scope.aborted, true);
  assert.equal(Object.keys((await store.load()).servers).length, 0);
});
test('registry external cancellation aborts prompt, frees queue, and ignores late approval', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'st-mcp-review-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new McpRegistry(join(dir, 'mcp.json')), parent = new AbortController();
  let decide, scope, reached;
  const ready = new Promise(resolve => { reached = resolve; });
  const pending = store.add('cancelled', server, { source: 'human', signal: parent.signal,
    confirm: ({ signal }) => { scope = signal; reached(); return new Promise(resolve => { decide = resolve; }); }
  });
  const check = assert.rejects(pending, e => e.code === 'CANCELLED');
  await ready; parent.abort('SECRET'); await check;
  assert.equal(scope.aborted, true); assert.equal(scope.reason.code, 'CANCELLED');
  decide(true);
  await store.add('next', server, { source: 'human', confirm: () => true });
  assert.deepEqual(Object.keys((await store.load()).servers), ['next']);
});
test('expired queued registry deadline never opens a stale confirmation prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'st-mcp-review-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new McpRegistry(join(dir, 'mcp.json')); let invoked = false;
  const first = store.add('one', server, { source: 'human', timeoutMs: 30, confirm: () => new Promise(() => {}) });
  const second = store.add('two', server, { source: 'human', deadline: Date.now() + 10, confirm: () => { invoked = true; return true; } });
  await Promise.all([assert.rejects(first, e => e.code === 'TIMEOUT'), assert.rejects(second, e => e.code === 'TIMEOUT')]);
  assert.equal(invoked, false); assert.equal(Object.keys((await store.load()).servers).length, 0);
});
test('launch and tool UI observe safe derived external-abort reason, not raw parent reason', async t => {
  let scope, reached;
  let ready = new Promise(resolve => { reached = resolve; });
  const parent = new AbortController();
  const c = new McpClient({ id: 'x', server, confirmLaunch: ({ signal }) => { scope = signal; reached(); return new Promise(() => {}); } });
  const pending = c.connect({ signal: parent.signal });
  const check = assert.rejects(pending, e => e.code === 'CANCELLED');
  await ready; parent.abort('SECRET'); await check;
  assert.equal(scope.aborted, true); assert.equal(scope.reason.code, 'CANCELLED'); assert.ok(!scope.reason.message.includes('SECRET'));
  const parent2 = new AbortController();
  ready = new Promise(resolve => { reached = resolve; });
  const d = new McpClient({ id: 'x', server, confirmLaunch: () => true,
    approve: ({ signal }) => { scope = signal; reached(); return new Promise(() => {}); } });
  t.after(() => d.close()); await d.connect(); await d.listTools();
  const call = d.callTool('echo', {}, { signal: parent2.signal });
  const checkedCall = assert.rejects(call, e => e.code === 'CANCELLED');
  await ready; parent2.abort('SECRET'); await checkedCall; assert.equal(scope.aborted, true);
});
test('late launch and tool approval after timeout cannot send an operation', async t => {
  let decide;
  const c = new McpClient({ id: 'x', server, limits: { timeoutMs: 10 },
    confirmLaunch: () => new Promise(resolve => { decide = resolve; }) });
  await assert.rejects(c.connect(), e => e.code === 'TIMEOUT'); decide(true);
  await Promise.resolve(); assert.equal(c.pid, undefined);
  const d = new McpClient({ id: 'x', server, limits: { timeoutMs: 300 }, confirmLaunch: () => true,
    approve: () => new Promise(resolve => { decide = resolve; }) });
  t.after(() => d.close()); await d.connect(); await d.listTools();
  await assert.rejects(d.callTool('echo'), e => e.code === 'TIMEOUT'); decide(true);
  await Promise.resolve(); assert.equal(d.state, 'ready');
});
