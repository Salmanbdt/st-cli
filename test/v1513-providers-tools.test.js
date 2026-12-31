import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completion, sanitizeToolCalls, normalizeContent, redact, parseRetryAfter, providerChain } from '../src/provider.js';
import { completionStream, listModels } from '../src/tui/transport.js';
import { Agent } from '../src/agent.js';
import { execute, validateCommand, cleanEnvironment } from '../src/executor.js';
import { validateConfig, initConfig } from '../src/config.js';
import { knownModelsFor, PROVIDER_PRESETS } from '../src/features/providers/presets.js';
import { createProviderManager } from '../src/features/providers/index.js';
import { validateUrl } from '../src/features/providers/transport.js';

const cfg = (raw = {}) => validateConfig({ model: 'fake', workspace: process.cwd(), ...raw }, {});
const noSleep = async () => {};
const jsonResponse = (body, init = {}) => new Response(JSON.stringify(body),
  { headers: { 'Content-Type': 'application/json' }, ...init });
const answer = content => ({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] });

test('provider: network error retries same lane, then succeeds', async () => {
  let calls = 0;
  const result = await completion(cfg(), [], {
    sleepFn: noSleep,
    fetchFn: async () => { if (++calls < 3) throw new TypeError('fetch failed'); return jsonResponse(answer('ok')); }
  });
  assert.equal(result.content, 'ok'); assert.equal(calls, 3);
});

test('provider: 429 honours Retry-After date; long Retry-After falls back instead of hammering', async () => {
  assert.ok(parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) > 3000);
  assert.equal(parseRetryAfter('7'), 7000);
  const delays = [];
  let calls = 0;
  const result = await completion(cfg(), [], {
    sleepFn: async ms => { delays.push(ms); },
    fetchFn: async () => ++calls === 1
      ? new Response('slow down', { status: 429, headers: { 'retry-after': '3' } })
      : jsonResponse(answer('ok'))
  });
  assert.equal(result.content, 'ok');
  assert.ok(delays[0] >= 3000 && delays[0] <= 3250);
  // Retry-After beyond the cap: no same-lane retry, fallback answers.
  const seen = [];
  const withFallback = { ...cfg(), fallbacks: [{ name: 'fb', baseUrl: 'https://fb.example/v1', model: 'fb-model', apiKey: 'k2' }] };
  const out = await completion(withFallback, [], {
    sleepFn: noSleep,
    fetchFn: async url => {
      seen.push(url);
      return url.includes('fb.example') ? jsonResponse(answer('from fallback'))
        : new Response('slow', { status: 429, headers: { 'retry-after': '600' } });
    }
  });
  assert.equal(out.content, 'from fallback'); // no [fallback:] marker in history
  assert.equal(seen.length, 2);
});

test('provider: cancel during retry backoff is prompt', async () => {
  const controller = new AbortController();
  const run = completion(cfg(), [], {
    signal: controller.signal,
    fetchFn: async () => new Response('slow', { status: 429 })
  });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(run, /Cancelled/);
});

test('provider: chain dedupes and caps fallbacks', () => {
  const base = cfg();
  const fallbacks = Array.from({ length: 20 }, (_, i) =>
    ({ name: `p${i}`, baseUrl: `https://p${i}.example/v1`, model: 'm', apiKey: 'k' }));
  fallbacks.push({ baseUrl: base.baseUrl, model: base.model, apiKey: base.apiKey });
  assert.equal(providerChain({ ...base, fallbacks }).length, 5);
});

test('provider: 200-with-error body maps code, empty and length responses are classified', async () => {
  let calls = 0;
  const ok = await completion(cfg(), [], {
    sleepFn: noSleep,
    fetchFn: async () => ++calls === 1
      ? jsonResponse({ error: { code: 'rate_limit_exceeded', message: 'secret echo' } })
      : jsonResponse(answer('ok'))
  });
  assert.equal(ok.content, 'ok');
  await assert.rejects(completion(cfg(), [], {
    sleepFn: noSleep, fetchFn: async () => jsonResponse(answer(''))
  }), /empty response/);
  await assert.rejects(completion(cfg(), [], {
    sleepFn: noSleep,
    fetchFn: async () => jsonResponse({ choices: [{ message: { content: 'partial' }, finish_reason: 'length' }] })
  }), /incomplete/);
});

test('provider: legacy function_call, refusal, trailing-slash baseUrl, empty tools omitted', async () => {
  let body;
  const result = await completion({ ...cfg(), baseUrl: 'https://x.example/v1///' }, [], {
    tools: [],
    fetchFn: async (url, init) => {
      assert.equal(url, 'https://x.example/v1/chat/completions');
      body = JSON.parse(init.body);
      return jsonResponse({ choices: [{ message: { content: null, function_call: { name: 'run_command', arguments: '{"command":"pwd","reason":"x","root":false}' } }, finish_reason: 'function_call' }] });
    }
  });
  assert.equal(body.tools, undefined); assert.equal(body.tool_choice, undefined);
  assert.equal(result.tool_calls[0].function.name, 'run_command');
  const refusal = await completion(cfg(), [], {
    fetchFn: async () => jsonResponse({ choices: [{ message: { content: null, refusal: 'cannot help' }, finish_reason: 'stop' }] })
  });
  assert.equal(refusal.content, 'cannot help');
});

test('sanitizeToolCalls: unique ids, invalid entries dropped, arguments always JSON object', () => {
  const calls = sanitizeToolCalls([
    null, { id: 'dup', function: { name: 'run_command', arguments: '{"a":1}' } },
    { id: 'dup', function: { name: 'run_command', arguments: 'not json' } },
    { function: { name: 'bad name!', arguments: '{}' } },
    { id: 7, function: { name: 'mcp_tool', arguments: { x: 1 } } },
    { function: { name: 'run_command', arguments: '[1,2]' } }
  ]);
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map(c => c.id)).size, 4);
  for (const c of calls) assert.equal(typeof JSON.parse(c.function.arguments), 'object');
  assert.equal(JSON.parse(calls[1].function.arguments)._st_invalid_arguments, true);
});

test('normalizeContent: reasoning summary not doubled, refusal parts kept', () => {
  const norm = normalizeContent([
    { type: 'reasoning', text: 'think', summary: [{ text: 'think' }] },
    { type: 'refusal', refusal: 'no' }, { type: 'output_text', text: 'yes' }
  ]);
  assert.equal(norm.reasoning, 'think');
  assert.equal(norm.text, 'noyes');
});

test('redact: longest secret wins, encoded variants of long secrets redacted', () => {
  assert.equal(redact('abcdef abc', ['abc', 'abcdef']), '[REDACTED] [REDACTED]');
  const secret = 'sk-long-secret-value';
  assert.ok(!redact(`x ${encodeURIComponent(secret)} ${Buffer.from(secret).toString('base64')}`, [secret]).includes('secret'));
});

test('knownModelsFor: exact endpoint only, no prefix accidents', () => {
  assert.deepEqual(knownModelsFor(''), []);
  assert.deepEqual(knownModelsFor('https://a'), []);
  assert.deepEqual(knownModelsFor('https://api.dl.new/v1evil'), []);
  assert.ok(knownModelsFor('https://api.dl.new/v1/').length);
  assert.ok(knownModelsFor('https://dbc-1b571ff9-b03a.cloud.databricks.com/serving-endpoints').length > 1);
  for (const p of PROVIDER_PRESETS) assert.ok(knownModelsFor(p.baseUrl).includes(p.model), p.id);
});

test('stream: BOM, numeric-string tool index, object arguments, refusal delta', async () => {
  const packet = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const wire = '\ufeff' + packet({ refusal: 'no ' }) +
    packet({ tool_calls: [{ index: '0', id: 'c1', type: 'function', function: { name: 'run_command', arguments: { command: 'pwd', reason: 'x', root: false } } }] }, 'tool_calls') +
    'data: [DONE]\n\n';
  const result = await completionStream(cfg(), [], { fetchFn: async () => new Response(wire) });
  assert.equal(result.content, 'no ');
  assert.equal(JSON.parse(result.tool_calls[0].function.arguments).command, 'pwd');
});

test('stream: network failure retries before any text is emitted', async () => {
  let calls = 0;
  const packet = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
  const result = await completionStream(cfg(), [], {
    sleepFn: noSleep,
    fetchFn: async () => { if (++calls === 1) throw new TypeError('fetch failed'); return new Response(packet); }
  });
  assert.equal(result.content, 'ok'); assert.equal(calls, 2);
});

test('listModels: 401 surfaces for preset lane; empty live list falls back to preset', async () => {
  const presetCfg = { ...cfg(), baseUrl: 'https://api.megaseek.dev/v1', model: 'deepseek-v4.1-flash' };
  await assert.rejects(listModels(presetCfg, {
    fetchFn: async () => new Response('bad key', { status: 401 })
  }), /HTTP 401/);
  assert.deepEqual(await listModels(presetCfg, {
    fetchFn: async () => jsonResponse({ data: [] })
  }), ['deepseek-v4.1-flash']);
  assert.deepEqual(await listModels(presetCfg, {
    fetchFn: async () => new Response('nope', { status: 403 })
  }), ['deepseek-v4.1-flash']);
});

const toolCall = (name, args, id = 'call-1') => ({
  role: 'assistant', content: null,
  tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
});
const sequence = (...messages) => async () => messages.shift() || { role: 'assistant', content: 'Done' };

test('agent: throwing onStatus cannot wedge the agent busy', async () => {
  const a = new Agent(cfg(), {
    complete: sequence({ role: 'assistant', content: 'hi' }, { role: 'assistant', content: 'again' }),
    onStatus: () => { throw new Error('display broke'); }
  });
  assert.equal(await a.ask('one'), 'hi');
  assert.equal(a.busy, false);
  assert.equal(await a.ask('two'), 'again');
});

test('agent: malformed completion and duplicate tool ids cannot poison history', async () => {
  const bad = new Agent(cfg(), { complete: async () => null });
  await assert.rejects(bad.ask('x'), /no assistant message/);
  assert.equal(bad.messages.length, 1);
  const dup = {
    role: 'assistant', content: null,
    tool_calls: [
      { id: 'same', type: 'function', function: { name: 'run_command', arguments: '{"command":"pwd","reason":"x","root":false}' } },
      { id: 'same', type: 'function', function: { name: 'run_command', arguments: '{"command":"ls","reason":"x","root":false}' } }
    ]
  };
  const a = new Agent(cfg({ allowExec: true }), {
    uid: 1000, approvalMode: () => 'turbo', complete: sequence(dup, { role: 'assistant', content: 'Done' }),
    run: async () => ({ output: 'ok' })
  });
  await a.ask('x');
  const ids = a.messages.filter(m => m.role === 'tool').map(m => m.tool_call_id);
  assert.equal(new Set(ids).size, 2);
});

test('agent: non-object args never dispatch; circular/huge tool results are capped, turn survives', async () => {
  let dispatched = 0;
  const circular = { output: 'x'.repeat(50000) }; circular.self = circular;
  const a = new Agent(cfg(), {
    extraTools: () => [
      { type: 'function', function: { name: 'mcp_tool', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'mcp_tool', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'bad name', parameters: {} } },
      { type: 'function', function: { name: 'no_schema' } }
    ],
    complete: sequence(
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'mcp_tool', arguments: '[1]' } }] },
      toolCall('mcp_tool', {}, 'b'),
      { role: 'assistant', content: 'Done' }),
    callTool: async () => { dispatched++; return circular; }
  });
  assert.deepEqual(a.currentExtraTools().map(t => t.function.name), ['mcp_tool', 'no_schema']);
  assert.equal(await a.ask('x'), 'Done');
  assert.equal(dispatched, 1); // only the valid-object call
  const toolMessages = a.messages.filter(m => m.role === 'tool');
  assert.match(toolMessages[0].content, /JSON object/);
  assert.ok(toolMessages[1].content.length <= 24050);
});

test('agent: pending note survives a turn that failed before the model saw it', async () => {
  let fail = true;
  const a = new Agent(cfg(), {
    complete: async () => { if (fail) throw new Error('provider down'); return { role: 'assistant', content: 'ok' }; }
  });
  a.addNote('SKILL NOTE');
  await assert.rejects(a.ask('x'), /provider down/);
  fail = false;
  let seenSystem = '';
  a.complete = async (_, messages) => { seenSystem = messages[0].content; return { role: 'assistant', content: 'ok' }; };
  await a.ask('y');
  assert.match(seenSystem, /SKILL NOTE/);
});

test('executor: background daemon survives normal command exit; spoof controls rejected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-exec-'));
  const pidFile = join(dir, 'pid');
  try {
    const result = await execute({ ...cfg(), workspace: dir, allowExec: true },
      { command: `nohup sleep 30 >/dev/null 2>&1 & echo $! > ${pidFile}; printf started`, reason: 'test', root: false },
      { uid: 1000 });
    assert.equal(result.output, 'started');
    const { readFileSync } = await import('node:fs');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    process.kill(pid, 0); // still alive: normal close must not SIGKILL the group
    process.kill(pid, 'SIGKILL');
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => validateCommand({ command: 'ls', reason: 'x\u202ey', root: false }), /reason/);
  assert.throws(() => validateCommand({ command: 'ls \u2066x', reason: 'x', root: false }), /Invalid command/);
  await assert.rejects(execute({ ...cfg(), workspace: '/no-such-dir-xyz', allowExec: true },
    { command: 'pwd', reason: 'x', root: false }, { uid: 1000 }), /Workspace directory does not exist/);
  assert.match(cleanEnvironment({ PREFIX: '/data/data/com.termux/files/usr' }).PATH, /termux.*\/bin/);
});

test('config: init works, raw shape/workspace/maxTokens validated, fallbacks filtered+capped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-config-'));
  try {
    const path = join(dir, 'config.json');
    initConfig(path);
    assert.throws(() => validateConfig(null, {}), /JSON object/);
    assert.throws(() => validateConfig({ model: 'm', workspace: '/nope-xyz' }, {}), /existing directory/);
    assert.throws(() => validateConfig({ model: 'm', workspace: process.cwd(), maxTokens: 0 }, {}), /maxTokens/);
    const providers = [
      { id: 'active', baseUrl: 'https://a.example/v1', model: 'm1', apiKey: 'k' },
      { id: 'bad', baseUrl: 'http://evil.example/v1', model: 'm2', apiKey: 'k' },
      { id: 'empty', baseUrl: 'https://b.example/v1', model: '  ', apiKey: 'k' },
      ...Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, baseUrl: `https://p${i}.example/v1`, model: 'm', apiKey: 'k' }))
    ];
    const c = validateConfig({ workspace: process.cwd(), stCliProviders: { version: 1, activeProviderId: 'active', providers } }, {});
    assert.equal(c.fallbacks.length, 4);
    assert.ok(c.fallbacks.every(f => f.baseUrl.startsWith('https://')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('provider discovery: huge catalog truncates, empty list falls back, 401 surfaces, stale lock stolen', async t => {
  const { createServer } = await import('node:http');
  let mode = 'many';
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'unauthorized') { res.writeHead(401); return res.end('{}'); }
    if (req.url.endsWith('/models')) {
      if (mode === 'empty') return res.end(JSON.stringify({ data: [] }));
      if (mode === 'shapes') return res.end(JSON.stringify({ models: ['a-model', { name: 'b-model' }, { id: 9 }, null] }));
      return res.end(JSON.stringify({ data: Array.from({ length: 50 }, (_, i) => ({ id: `model-${i}` })) }));
    }
    // Reasoning lane: ping budget spent thinking, content null.
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, reasoning_content: 'thinking' }, finish_reason: 'length' }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections(); server.close(r); }));
  const dir = mkdtempSync(join(tmpdir(), 'st-provider-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  const manager = createProviderManager({ configPath: path, maxModels: 5 });
  const base = { id: 'custom', name: 'Custom', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'fixture', model: 'model-49' };
  const draft = manager.createDraft(base);
  assert.equal((await manager.listModels(draft)).length, 5); // truncated, not failed
  await manager.testConnection(draft); // model-49 present beyond the cap; null-content proof accepted
  mode = 'shapes';
  assert.deepEqual(await manager.listModels(manager.createDraft({ ...base, model: 'a-model' })), ['a-model', 'b-model']);
  mode = 'empty';
  assert.deepEqual(await manager.listModels(manager.createDraft(base)), ['model-49']);
  mode = 'unauthorized';
  await assert.rejects(manager.listModels(manager.createDraft(base)),
    e => e.code === 'HTTP_ERROR' && e.status === 401);
  // Stale lock from a crashed writer does not brick saves.
  mode = 'many';
  const lock = `${path}.providers-lock`;
  mkdirSync(lock, { mode: 0o700 });
  const old = new Date(Date.now() - 60000);
  utimesSync(lock, old, old);
  await manager.save(draft, { activate: true });
  assert.equal((await manager.getActiveProvider()).id, 'custom');
  assert.ok(validateUrl('http://0.0.0.0:11434/v1'));
  assert.ok(validateUrl('http://ollama.localhost:11434/v1'));
  writeFileSync(join(dir, 'x'), 'x'); // keep imports honest
});
