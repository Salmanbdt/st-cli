import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpHttpClient } from '../http-client.js';
import { McpClient, loadMcpClients } from '../client.js';
import { McpError, validateServer } from '../registry.js';
import { startHttpServer } from '../fixtures/http-server.js';

const code = expected => error => error instanceof McpError && error.code === expected && !error.message.includes('SECRET');
const countCalls = f => f.requests.filter(r => r.message?.method === 'tools/call').length;
async function setup(t, fixtureOptions = {}, options = {}) {
  const f = await startHttpServer(fixtureOptions);
  t.after(() => f.close());
  const c = new McpHttpClient({ id: 'fixture', server: { transport: 'http', url: f.url },
    confirmLaunch: () => true, approve: () => true, limits: { timeoutMs: 1000 }, ...options });
  t.after(() => c.close());
  return { f, c };
}
for (const mode of ['json', 'sse']) test(`${mode}: initialize, session, tool list/call and DELETE shutdown`, async t => {
  const { f, c } = await setup(t, { mode, session: true });
  assert.equal(c.pid, undefined); assert.equal(c.cleanupError, undefined);
  await c.connect(); assert.equal(c.state, 'ready');
  assert.equal((await c.listTools())[0].name, 'echo');
  assert.deepEqual(JSON.parse((await c.callTool('echo', { text: 'hello' })).content[0].text), { text: 'hello' });
  const init = f.requests[0];
  assert.equal(init.message.params.protocolVersion, '2025-03-26');
  assert.equal(init.message.params.clientInfo.version, '1.5.11-dev');
  assert.equal(init.headers.accept, 'application/json, text/event-stream');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.equal(init.headers['mcp-session-id'], undefined);
  for (const r of f.requests.slice(1)) {
    assert.equal(r.headers['mcp-session-id'], f.sessionId);
    assert.equal(r.headers['mcp-protocol-version'], '2025-03-26');
  }
  await c.close(); await c.close();
  assert.equal(c.state, 'closed'); assert.equal(f.requests.filter(r => r.method === 'DELETE').length, 1);
});
test('bare path returns safe HTTP_404 instead of exposing response body', async t => {
  const { f } = await setup(t);
  const c = new McpHttpClient({ id: 'bare', server: { transport: 'http', url: f.url.replace('/mcp', '') }, confirmLaunch: () => true });
  await assert.rejects(c.connect(), error => code('HTTP_404')(error) && error.message === 'MCP connection failed (404)');
  assert.equal(c.state, 'closed');
});
test('registry accepts HTTP headers and rejects malformed URL/header/server configurations', () => {
  const server = { transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer SECRET' }, enabled: true };
  assert.deepEqual(validateServer(server), server);
  for (const bad of [
    { url: 'ftp://example.com' }, { url: 'https://user:SECRET@example.com' }, { url: 'https://' }, { url: '/mcp' },
    { url: 'https://example.com/' + 'x'.repeat(4096) }, { url: 3 }, { headers: [] }, { headers: { X: 3 } },
    { headers: { 'bad name': 'SECRET' } }, { headers: { X: 'SECRET\r\nInjected: 1' } },
    { headers: Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['X-' + i, 'SECRET'])) },
    { command: 'node' }, { enabled: 'true' }
  ]) assert.throws(() => validateServer({ transport: 'http', url: server.url, ...bad }), code('CONFIG'));
  assert.throws(() => validateServer({ transport: 'sse', url: server.url }), e => /stdio or http/.test(e.message));
});
test('autoload dispatch constructs enabled HTTP and stdio handles without connecting', async () => {
  const clients = await loadMcpClients({ load: async () => ({ servers: {
    remote: { transport: 'http', url: 'https://example.com/mcp' },
    local: { transport: 'stdio', command: 'node', args: [] },
    disabled: { transport: 'http', url: 'https://example.com/mcp', enabled: false }
  } }) });
  assert.equal(clients.size, 2); assert.ok(clients.get('remote') instanceof McpHttpClient);
  assert.ok(clients.get('local') instanceof McpClient);
  assert.equal(clients.get('remote').state, 'new'); await Promise.all([...clients.values()].map(c => c.close()));
});
test('launch confirmation is exact, bounded and before any network access', async () => {
  for (const [confirmLaunch, expected] of [[() => false, 'DENIED'], [() => 1, 'DENIED'],
    [() => { throw Error('SECRET'); }, 'GATE_FAILED'], [() => new Promise(() => {}), 'TIMEOUT']]) {
    let requests = 0, scope;
    const c = new McpHttpClient({ id: 'x', server: { transport: 'http', url: 'http://localhost/mcp' },
      confirmLaunch: req => { scope = req.signal; return confirmLaunch(); }, limits: { timeoutMs: 15 },
      fetchFn: () => { requests++; throw Error('SECRET'); } });
    await assert.rejects(c.connect(), code(expected)); assert.equal(requests, 0);
    if (expected === 'TIMEOUT') assert.equal(scope.aborted, true);
  }
});
test('disabled and pre-cancelled clients never request or prompt', async () => {
  for (const disabled of [true, false]) {
    const c = new McpHttpClient({ id: 'x', server: { transport: 'http', url: 'http://localhost/mcp', enabled: !disabled },
      confirmLaunch: () => { assert.fail('no prompt'); }, fetchFn: () => { assert.fail('no request'); } });
    await assert.rejects(c.connect({ signal: AbortSignal.abort() }), code(disabled ? 'DISABLED' : 'CANCELLED'));
  }
});
test('approval must be exactly true and no denied tools/call reaches the server', async t => {
  for (const approve of [() => false, () => 'yes', undefined]) {
    const { f, c } = await setup(t, {}, { approve }); await c.connect(); await c.listTools();
    await assert.rejects(c.callTool('echo'), code('DENIED')); assert.equal(countCalls(f), 0);
  }
});
test('plan gate runs before approval and rechecks after it, failing closed', async t => {
  let plan = true, approvals = 0;
  const { f, c } = await setup(t, {}, { isPlanMode: () => plan, approve: () => { approvals++; plan = true; return true; } });
  await c.connect(); await c.listTools();
  await assert.rejects(c.callTool('echo'), code('PLAN')); assert.equal(approvals, 0);
  plan = false; await assert.rejects(c.callTool('echo'), code('PLAN')); assert.equal(approvals, 1); assert.equal(countCalls(f), 0);
  for (const isPlanMode of [() => { throw Error('SECRET'); }, () => Promise.resolve(false), () => undefined]) {
    const { c } = await setup(t, {}, { isPlanMode }); await c.connect(); await c.listTools();
    await assert.rejects(c.callTool('echo'), code('PLAN'));
  }
});
test('approval timeout/cancellation is bounded and cannot mutate request snapshot', async t => {
  const { f, c } = await setup(t, {}, { limits: { timeoutMs: 100 }, approve: () => new Promise(() => {}) });
  await c.connect(); await c.listTools();
  await assert.rejects(c.callTool('echo'), code('TIMEOUT'));
  await assert.rejects(c.callTool('echo', {}, { signal: AbortSignal.timeout(10) }), code('CANCELLED'));
  assert.equal(countCalls(f), 0); assert.equal(c.state, 'ready');
  const { c: d } = await setup(t, {}, { approve: req => { req.arguments.x = 'changed'; return true; } });
  await d.connect(); await d.listTools();
  assert.deepEqual(JSON.parse((await d.callTool('echo', { x: 'original' })).content[0].text), { x: 'original' });
});
for (const action of ['abort', 'close']) test(`${action} mid-request aborts fetch and rejects all in-flight requests`, async t => {
  const { f, c } = await setup(t, { hang: 'tools/list' });
  await c.connect();
  const aborter = new AbortController();
  const a = c.listTools({ signal: aborter.signal }), b = c.listTools();
  const checks = Promise.all([a, b].map(p => assert.rejects(p, code(action === 'abort' ? 'CANCELLED' : 'CLOSED'))));
  await f.waitFor(r => r.message?.method === 'tools/list');
  if (action === 'abort') aborter.abort('SECRET'); else await c.close();
  await checks; await c.close(); assert.equal(c.state, 'closed');
});
test('timeout on hanging initialize is bounded and closes the client', async t => {
  const { c } = await setup(t, { mode: 'hang' }, { limits: { timeoutMs: 30 } });
  await assert.rejects(c.connect(), code('TIMEOUT')); assert.equal(c.state, 'closed');
});
test('injected fetch uses redirect:error and errors never expose URL/header/body secrets', async () => {
  let request;
  const c = new McpHttpClient({ id: 'x', server: { transport: 'http', url: 'https://example.com/SECRET', headers: { Authorization: 'SECRET' } },
    confirmLaunch: () => true, fetchFn: (_url, options) => { request = options; throw Error('SECRET'); } });
  await assert.rejects(c.connect(), code('IO'));
  assert.equal(request.redirect, 'error'); assert.equal(request.headers.get('Authorization'), 'SECRET');
});
test('all three supported protocol versions negotiate; unsupported versions fail safely', async t => {
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18', 'SECRET']) {
    const { c, f } = await setup(t, { protocolVersion });
    if (protocolVersion === 'SECRET') await assert.rejects(c.connect(), code('PROTOCOL'));
    else { await c.connect(); assert.equal(f.requests[1].headers['mcp-protocol-version'], protocolVersion); }
  }
});
test('SSE matching response returns without waiting for stream EOF', async t => {
  const { c } = await setup(t, { respond: ({ res, message, result }) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: message.id + 100, result: {} }) + '\n\n');
    res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n\n');
    return true;
  } });
  await c.connect(); await c.listTools();
});
for (const [fixtureOptions, limits, expected] of [
  [{ respond: ({ res }) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('SECRET'); return true; } }, {}, 'PROTOCOL'],
  [{ respond: ({ res }) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('x'.repeat(2000)); return true; } }, { maxFrameBytes: 1024 }, 'FRAME_LIMIT'],
  [{ respond: ({ res }) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(': ' + 'x'.repeat(2000)); return true; } }, { maxFrameBytes: 1024 }, 'FRAME_LIMIT'],
  [{ respond: ({ res }) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('x'.repeat(2000)); return true; } }, { maxOutputBytes: 1024 }, 'OUTPUT_LIMIT']
]) test(`malformed/oversized response: ${expected}`, async t => {
  const { c } = await setup(t, fixtureOptions, { limits: { timeoutMs: 1000, ...limits } });
  await assert.rejects(c.connect(), code(expected));
});
test('tool/page caps and duplicate tool schemas use shared stdio validation', async t => {
  for (const variant of ['tool-cap', 'duplicate', 'page-cap', 'cursor']) {
    const { c } = await setup(t, { respond: ({ res, message, result }) => {
      if (message.method !== 'tools/list') return false;
      if (variant === 'tool-cap') result.tools.push({ name: 'other', inputSchema: { type: 'object' } });
      if (variant === 'duplicate') result.tools.push(result.tools[0]);
      if (variant === 'page-cap' || variant === 'cursor') { result.tools = []; result.nextCursor = 'same'; }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      return true;
    } }, { limits: { timeoutMs: 1000, maxTools: 1, maxPages: variant === 'page-cap' ? 1 : 2 } });
    await c.connect();
    await assert.rejects(c.listTools(), code(['tool-cap', 'page-cap'].includes(variant) ? 'TOOL_LIMIT' : 'PROTOCOL'));
  }
});
test('close during confirmation aborts the prompt and late consent cannot send a request', async () => {
  let reached, decide, scope, requests = 0;
  const ready = new Promise(resolve => { reached = resolve; });
  const c = new McpHttpClient({ id: 'x', server: { transport: 'http', url: 'https://example.com/mcp' },
    confirmLaunch: ({ signal }) => { scope = signal; reached(); return new Promise(resolve => { decide = resolve; }); },
    fetchFn: () => { requests++; throw Error('SECRET'); } });
  const pending = c.connect(), checked = assert.rejects(pending, code('CLOSED'));
  await ready; await c.close(); await checked; decide(true);
  assert.equal(scope.aborted, true); assert.equal(requests, 0);
});
test('close during approval aborts the prompt and late approval cannot call the tool', async t => {
  let reached, decide;
  const ready = new Promise(resolve => { reached = resolve; });
  const { f, c } = await setup(t, {}, { approve: () => { reached(); return new Promise(resolve => { decide = resolve; }); } });
  await c.connect(); await c.listTools();
  const pending = c.callTool('echo'), checked = assert.rejects(pending, code('CLOSED'));
  await ready; await c.close(); await checked; decide(true); assert.equal(countCalls(f), 0);
});
test('pending cap and outgoing argument limit are enforced before the network', async t => {
  const { f, c } = await setup(t, { hang: 'tools/list' }, { limits: { timeoutMs: 1000, maxPending: 1 } });
  await c.connect();
  const pending = c.listTools(), checked = assert.rejects(pending, code('CLOSED'));
  await f.waitFor(r => r.message?.method === 'tools/list');
  await assert.rejects(c.listTools(), code('PENDING_LIMIT')); await c.close(); await checked;
  const { f: g, c: d } = await setup(t, {}, { limits: { maxFrameBytes: 2048 } });
  await d.connect(); await d.listTools();
  await assert.rejects(d.callTool('echo', { text: 'x'.repeat(2000) }), code('FRAME_LIMIT'));
  assert.equal(countCalls(g), 0);
});
test('cancelling tools/call terminates the HTTP session and performs DELETE', async t => {
  const { f, c } = await setup(t, { hang: 'tools/call', session: true });
  await c.connect(); await c.listTools();
  const controller = new AbortController();
  const pending = c.callTool('echo', {}, { signal: controller.signal });
  const checked = assert.rejects(pending, code('CANCELLED'));
  await f.waitFor(r => r.message?.method === 'tools/call'); controller.abort('SECRET');
  await checked; await c.close();
  assert.equal(c.state, 'closed'); assert.equal(f.requests.at(-1).method, 'DELETE');
});
test('remote JSON-RPC error messages/data and redirect destinations are never exposed', async t => {
  const { c } = await setup(t, { respond: ({ res, message }) => {
    if (message.method !== 'tools/call') return false;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'SECRET', data: 'SECRET' } }));
    return true;
  } });
  await c.connect(); await c.listTools(); await assert.rejects(c.callTool('echo'), code('REMOTE'));
  assert.equal(c.state, 'ready');
  const { c: d } = await setup(t, { respond: ({ res }) => {
    res.writeHead(302, { Location: 'https://SECRET.invalid' }); res.end('SECRET'); return true;
  } });
  await assert.rejects(d.connect(), code('IO'));
});
test('DELETE failure or a fetch ignoring abort cannot prevent bounded close', async t => {
  let deletionSignal;
  const { c } = await setup(t, { session: true }, { limits: { timeoutMs: 50 }, fetchFn: (url, options) => {
    if (options.method === 'DELETE') { deletionSignal = options.signal; return new Promise(() => {}); }
    return fetch(url, options);
  } });
  await c.connect(); const before = Date.now(); await c.close();
  assert.ok(Date.now() - before < 500); assert.equal(deletionSignal.aborted, true);
});
