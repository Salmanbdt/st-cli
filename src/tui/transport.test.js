import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { completionStream, listModels } from './transport.js';
import { completion, commandTool } from '../provider.js';
import { Agent } from '../agent.js';

const config = {
  baseUrl: 'https://provider.invalid/v1', model: 'live-model',
  apiKey: 'sk-super-private', apiTimeoutMs: 1000,
  telegram: { token: 'bot-super-private' }
};
const encoder = new TextEncoder();
const packet = (delta, finish_reason = null, index = 0) =>
  `data: ${JSON.stringify({ choices: [{ index, delta, finish_reason }] })}\n\n`;
const end = 'data: [DONE]\n\n';
const answer = content => ({ choices: [{ message: { role: 'assistant', content } }] });
function response(text, { split = 0, type = 'text/event-stream', hang = false, onCancel = () => {} } = {}) {
  const bytes = typeof text === 'string' ? encoder.encode(text) : text;
  const chunks = split ? Array.from({ length: Math.ceil(bytes.length / split) }, (_, i) => bytes.slice(i * split, (i + 1) * split)) : [bytes];
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (!hang) controller.close();
    },
    cancel: onCancel
  }), { headers: { 'Content-Type': type } });
}
const mock = (text, options) => async () => response(text, options);
const stream = (text, options = {}, cfg = config) => completionStream(cfg, [], { fetchFn: mock(text, options), ...options });
async function server(handler, run) {
  const instance = createServer(handler);
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  try { return await run(`http://127.0.0.1:${instance.address().port}`); }
  finally { instance.closeAllConnections(); await new Promise(resolve => instance.close(resolve)); }
}

test('request uses original tool contract, streaming, bearer auth and no redirect following', async () => {
  let calls = 0;
  const messages = [{ role: 'user', content: 'hi' }];
  const result = await completionStream(config, messages, { fetchFn: async (url, options) => {
    calls++;
    assert.equal(url, `${config.baseUrl}/chat/completions`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${config.apiKey}`);
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(options.body), {
      model: config.model, messages, tools: [commandTool], tool_choice: 'auto', stream: true, max_tokens: 8192
    });
    return response(packet({ content: 'hello' }, 'stop') + end);
  } });
  assert.deepEqual(result, { role: 'assistant', content: 'hello' });
  assert.equal(calls, 1);
});

test('UTF-8, CRLF boundaries and data frames may be fragmented at every byte', async () => {
  const deltas = [];
  const wire = ': heartbeat\r\n\r\n' +
    packet({ role: 'assistant', content: 'বাংলা 🙂' }).replaceAll('\n', '\r\n') +
    packet({ content: ' world' }, 'stop').replaceAll('\n', '\r\n') + end;
  const result = await stream(wire, { split: 1, onDelta: x => deltas.push(x) });
  assert.equal(result.content, 'বাংলা 🙂 world');
  assert.equal(deltas.join(''), result.content);
});

test('SSE multiline data fields, CR-only records, metadata and usage-only packets', async () => {
  const wire = 'event: message\rid: 1\rretry: 1000\r: comment\r' +
    'data: {"choices":[{"index":0,\rdata: "delta":{"content":"ok"},"finish_reason":"stop"}]}\r\r' +
    'data: {"choices":[],"usage":{"total_tokens":9}}\r\r' + end.replaceAll('\n', '\r');
  assert.equal((await stream(wire, { split: 3 })).content, 'ok');
});

test('interleaved fragmented tool calls are assembled in index order, never displayed', async () => {
  const displayed = [];
  const wire = packet({
    reasoning_content: config.apiKey, reasoning: 'never show thinking',
    tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'run_', arguments: '{"command":' } },
      { index: 0, id: 'call_1', type: 'function', function: { name: 'run_command', arguments: '{"command":"pwd",' } }]
  }) + packet({
    content: 'Proposed.',
    tool_calls: [{ index: 0, function: { arguments: '"reason":"inspect","root":false}' } },
      { index: 1, function: { name: 'command', arguments: '"ls","reason":"inspect","root":false}' } }]
  }, 'tool_calls') + end;
  const result = await stream(wire, { split: 7, onDelta: s => displayed.push(s) });
  assert.equal(displayed.join(''), 'Proposed.');
  assert.deepEqual(result.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'run_command', arguments: '{"command":"pwd","reason":"inspect","root":false}' } },
    { id: 'call_2', type: 'function', function: { name: 'run_command', arguments: '{"command":"ls","reason":"inspect","root":false}' } }
  ]);
});

test('up to eight complete tools accepted; tool-only content normalizes to null', async () => {
  const tool_calls = Array.from({ length: 8 }, (_, index) => ({
    index, id: `call_${index}`, type: 'function', function: { name: 'run_command', arguments: '{}' }
  }));
  const result = await stream(packet({ tool_calls }, 'tool_calls') + end);
  assert.equal(result.content, null);
  assert.equal(result.tool_calls.length, 8);
});

test('redacts both known secrets across every delta split without exposing arguments/reasoning', async () => {
  for (const secret of [config.apiKey, config.telegram.token]) {
    for (let cut = 1; cut < secret.length; cut++) {
      const deltas = [];
      await stream(packet({ content: `before ${secret.slice(0, cut)}` }) +
        packet({ content: `${secret.slice(cut)} after` }, 'stop') + end,
      { onDelta: s => deltas.push(s) });
      assert.equal(deltas.join(''), 'before [REDACTED] after');
    }
  }
});

test('secret prefixes are held during streaming; incomplete prefixes are hidden at end', async () => {
  const deltas = [];
  const wire = packet({ content: `safe ${config.apiKey.slice(0, 7)}` }, 'stop') + end;
  const result = await stream(wire, { onDelta: s => deltas.push(s) });
  assert.equal(deltas.join(''), 'safe [REDACTED]');
  assert.equal(result.content, `safe ${config.apiKey.slice(0, 7)}`);
  assert.equal((await stream(packet({ content: 'sk-else' }, 'stop') + end)).content, 'sk-else');
});

test('overlapping secrets and single-character secrets are safely buffered', async () => {
  const displayed = [];
  const cfg = { ...config, apiKey: 'abc', telegram: { token: 'abcdef' } };
  await stream(packet({ content: 'abc' }) + packet({ content: 'def!' }, 'stop') + end,
    { onDelta: s => displayed.push(s) }, cfg);
  assert.equal(displayed.join(''), '[REDACTED]!');
  const one = [];
  await stream(packet({ content: 'x-x' }, 'stop') + end, { onDelta: s => one.push(s) },
    { ...config, apiKey: 'x' });
  assert.equal(one.join(''), '[REDACTED]-[REDACTED]');
});

test('safe text is emitted before stream ends, not buffered until completion', async () => {
  let finished = false;
  const displayed = [];
  const result = await completionStream(config, [], { onDelta: s => {
    assert.equal(finished, false); displayed.push(s);
  }, fetchFn: async () => {
    let step = 0;
    return new Response(new ReadableStream({ pull(controller) {
      step++;
      if (step === 1) controller.enqueue(encoder.encode(packet({ content: 'hello ' })));
      else {
        assert.equal(displayed.join(''), 'hello ');
        controller.enqueue(encoder.encode(packet({}, 'stop') + end)); controller.close();
      }
    } }, { highWaterMark: 0 }));
  } });
  finished = true;
  assert.equal(result.content, 'hello ');
});

test('JSON fallback matches completion() and never repeats a request', async () => {
  const message = {
    role: 'assistant', content: `hello ${config.apiKey}`,
    reasoning_content: 'hidden',
    tool_calls: [{ id: 'c', type: 'function', function: { name: 'run_command', arguments: '{}' } }]
  };
  const json = JSON.stringify({ choices: [{ message }] });
  const expected = await completion(config, [], { fetchFn: mock(json) });
  for (const type of ['application/json', 'text/event-stream', '']) {
    const displayed = []; let calls = 0;
    const result = await completionStream(config, [], { onDelta: x => displayed.push(x), fetchFn: async () => {
      calls++; return response(json, { split: 1, type });
    } });
    assert.deepEqual(result, expected);
    assert.equal(calls, 1);
    assert.equal(displayed.join(''), 'hello [REDACTED]');
  }
});

test('accepts finish_reason without DONE; DONE cancels an otherwise never-ending reader', async () => {
  assert.equal((await stream(packet({ content: 'ok' }, 'stop'))).content, 'ok');
  let cancelled = false;
  assert.equal((await stream(packet({ content: 'ok' }) + end, {
    hang: true, onCancel: () => { cancelled = true; }
  })).content, 'ok');
  assert.equal(cancelled, true);
});

const tool = (extra = {}) => ({ index: 0, id: 'call', type: 'function', function: { name: 'run_command', arguments: '{}' }, ...extra });
const badStreams = [
  ['invalid JSON', 'data: {broken}\n\n'],
  ['provider error', `data: ${JSON.stringify({ error: { message: config.apiKey } })}\n\n`],
  ['missing choices', 'data: {"unexpected":true}\n\n'],
  ['invalid delta', 'data: {"choices":[{"index":0,"delta":"bad"}]}\n\n'],
  ['nontext content', packet({ content: { reasoning: 'hidden' } })],
  ['truncated JSON event', 'data: {"choices":'],
  ['unterminated last frame', packet({ content: 'hello' }) + packet({}, 'stop').trimEnd()],
  ['no finish marker', packet({ content: 'partial' })],
  ['DONE only', end],
  ['empty', ''],
  ['length-limited completion', packet({ content: 'partial' }, 'length') + end],
  ['filtered completion', packet({}, 'content_filter') + end],
  ['extra delta after finish', packet({}, 'stop') + packet({ content: 'extra' }) + end],
  ['ninth tool', packet({ tool_calls: [tool({ index: 8 })] }, 'tool_calls') + end],
  ['negative tool index', packet({ tool_calls: [tool({ index: -1 })] }) + end],
  ['missing tool index', packet({ tool_calls: [tool({ index: undefined })] }) + end],
  ['sparse tool index', packet({ tool_calls: [tool({ index: 1 })] }, 'tool_calls') + end],
  ['missing tool id', packet({ tool_calls: [tool({ id: '' })] }, 'tool_calls') + end],
  ['missing tool name', packet({ tool_calls: [tool({ function: { arguments: '{}' } })] }, 'tool_calls') + end],
  ['invalid tool type', packet({ tool_calls: [tool({ type: 'computer' })] }) + end],
  ['truncated tool arguments', packet({ tool_calls: [tool({ function: { name: 'run_command', arguments: '{"command":' } })] }, 'tool_calls') + end],
  ['nonarray tools', packet({ tool_calls: {} }) + end],
  ['invalid UTF-8', new Uint8Array([100, 97, 116, 97, 58, 32, 0xc3, 0x28])]
];
for (const [label, wire] of badStreams) {
  test(`rejects ${label} without echoing provider data or retrying`, async () => {
    let calls = 0;
    await assert.rejects(completionStream(config, [], { fetchFn: async () => {
      calls++; return response(wire, { split: 3 });
    } }), error => {
      assert.ok(!error.message.includes(config.apiKey)); return true;
    });
    assert.equal(calls, 1);
  });
}

test('only choice zero is rendered, reasoning-only fields never appear', async () => {
  const displayed = [];
  const result = await stream(packet({ content: 'other choice' }, null, 1) +
    packet({ reasoning: 'hidden', reasoning_content: config.apiKey, content: 'visible' }, 'stop') + end,
  { onDelta: x => displayed.push(x) });
  assert.equal(result.content, 'visible');
  assert.equal(displayed.join(''), 'visible');
});

test('malformed JSON fallback and excessive tools are rejected', async () => {
  for (const body of ['{bad', '{}', '{"error":{"message":"private"}}',
    JSON.stringify({ choices: [{ message: { content: 'ok', tool_calls: Array(9).fill({}) } }] }),
    JSON.stringify({ choices: [{ message: { content: null } }] })]) {
    await assert.rejects(stream(body, { type: 'application/json' }));
  }
});

test('2 MB byte limit covers JSON, SSE and live model lists; reader is cancelled', async () => {
  for (const [operation, body] of [
    [completionStream, packet({ content: '🙂'.repeat(500_001) }, 'stop') + end],
    [completionStream, JSON.stringify(answer('a'.repeat(2_000_001)))],
    [listModels, JSON.stringify({ data: [{ id: 'a'.repeat(2_000_001) }] })]
  ]) {
    let cancelled = false;
    await assert.rejects(operation(config, ...(operation === completionStream ? [[]] : []), {
      fetchFn: mock(body, { hang: true, onCancel: () => { cancelled = true; } })
    }), /too large/);
    assert.equal(cancelled, true);
  }
});

test('HTTP errors do not read or echo error bodies and never retry', async () => {
  for (const operation of [completionStream, listModels]) {
    let reads = 0, cancelled = false, calls = 0;
    await assert.rejects(operation(config, ...(operation === completionStream ? [[]] : []), {
      fetchFn: async () => {
        calls++;
        return { ok: false, status: 401, body: {
          getReader() { reads++; throw new Error(config.apiKey); },
          async cancel() { cancelled = true; }
        } };
      }
    }), error => error.message.includes('HTTP 401') && !error.message.includes(config.apiKey));
    assert.equal(reads, 0); assert.equal(calls, 1); assert.equal(cancelled, true);
  }
});

test('network and stream exceptions never echo credentials or private prompts', async () => {
  for (const fetchFn of [
    async () => { throw new Error(`${config.apiKey} private prompt`); },
    async () => new Response(new ReadableStream({ start(c) { c.error(new Error(config.apiKey)); } }))
  ]) {
    await assert.rejects(completionStream(config, [], { fetchFn }), error =>
      !error.message.includes(config.apiKey) && !error.message.includes('private prompt'));
  }
});

test('already-aborted requests never fetch', async () => {
  const controller = new AbortController(); controller.abort(new Error(config.apiKey));
  let calls = 0;
  await assert.rejects(completionStream(config, [], {
    signal: controller.signal, fetchFn: async () => { calls++; }
  }), /Cancelled/);
  assert.equal(calls, 0);
});

test('abort from a display callback still invalidates a completed turn', async () => {
  const controller = new AbortController();
  await assert.rejects(completionStream(config, [], {
    signal: controller.signal, onDelta: () => controller.abort(),
    fetchFn: mock(packet({ content: 'visible' }, 'stop') + end)
  }), /Cancelled/);
});

test('truncated UTF-8 at EOF and broken readers discard unflushed secret prefixes', async () => {
  const prefix = encoder.encode(packet({ content: `safe ${config.apiKey.slice(0, 8)}` }));
  const displayed = [];
  await assert.rejects(stream(new Uint8Array([...prefix, 0xf0, 0x9f]), {
    onDelta: text => displayed.push(text)
  }));
  assert.equal(displayed.join(''), 'safe ');
});

test('cancellation during fetch/read is prompt even if injected transport ignores signal', async () => {
  for (const duringRead of [false, true]) {
    const controller = new AbortController();
    let cancelled = false, started;
    const ready = new Promise(resolve => { started = resolve; });
    const run = completionStream(config, [], {
      signal: controller.signal,
      fetchFn: async () => {
        if (!duringRead) { started(); return new Promise(() => {}); }
        return new Response(new ReadableStream({
          pull() { started(); return new Promise(() => {}); },
          cancel() { cancelled = true; }
        }, { highWaterMark: 0 }));
      }
    });
    await ready; controller.abort();
    await assert.rejects(run, /Cancelled/);
    if (duringRead) assert.equal(cancelled, true);
  }
});

test('API timeout covers both fetch and body reads, even a hanging cancel hook', async () => {
  for (const fetchFn of [
    async () => new Promise(() => {}),
    async () => new Response(new ReadableStream({ cancel: () => new Promise(() => {}) }))
  ]) {
    await assert.rejects(completionStream({ ...config, apiTimeoutMs: 20 }, [], { fetchFn }), /timeout/);
  }
});

test('listModels fetches live /models, deduplicates, omits auth when no key', async () => {
  let calls = 0;
  for (let n = 0; n < 2; n++) {
    const result = await listModels({ ...config, apiKey: '' }, { fetchFn: async (url, options) => {
      calls++;
      assert.equal(url, `${config.baseUrl}/models`);
      assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, undefined);
      assert.equal(options.body, undefined);
      return response(JSON.stringify({ data: [{ id: `model-${n}` }, { id: 'shared' }, { id: 'shared' }] }), { split: 1 });
    } });
    assert.deepEqual(result, [`model-${n}`, 'shared']);
  }
  assert.equal(calls, 2);
  assert.deepEqual(await listModels(config, { fetchFn: mock('{"data":[]}') }), []);
});

test('listModels rejects malformed/truncated/error lists, supports cancellation and timeout', async () => {
  for (const body of ['{bad', '{}', 'null', '{"data":[null]}', '{"data":[{"id":9}]}',
    '{"data":[{"id":""}]}', '{"data":[],"error":{"message":"secret"}}']) {
    await assert.rejects(listModels(config, { fetchFn: mock(body) }));
  }
  const controller = new AbortController(); controller.abort();
  await assert.rejects(listModels(config, { signal: controller.signal, fetchFn: mock('{"data":[]}') }), /Cancelled/);
  await assert.rejects(listModels({ ...config, apiTimeoutMs: 20 }, { fetchFn: async () => new Promise(() => {}) }), /timeout/);
});

test('real HTTP JSON and SSE responses work; redirects never forward credentials', async () => {
  let redirected = 0;
  await server((_req, res) => { redirected++; res.end('{}'); }, async target => {
    await server(async (req, res) => {
      if (req.url === '/redirect/chat/completions' || req.url === '/redirect/models') {
        res.writeHead(307, { Location: target }); res.end(config.apiKey); return;
      }
      assert.equal(req.headers.authorization, `Bearer ${config.apiKey}`);
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json'); res.end('{"data":[{"id":"real-model"}]}'); return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.equal(JSON.parse(Buffer.concat(chunks)).stream, true);
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(packet({ content: 'real ' }));
      res.end(packet({ content: 'stream' }, 'stop') + end);
    }, async baseUrl => {
      assert.equal((await completionStream({ ...config, baseUrl: `${baseUrl}/v1` }, [])).content, 'real stream');
      assert.deepEqual(await listModels({ ...config, baseUrl: `${baseUrl}/v1` }), ['real-model']);
      await assert.rejects(completionStream({ ...config, baseUrl: `${baseUrl}/redirect` }, []));
      await assert.rejects(listModels({ ...config, baseUrl: `${baseUrl}/redirect` }));
    });
  });
  assert.equal(redirected, 0);
});

test('existing Agent injection accepts transport without core edits and rolls back malformed turns', async () => {
  const cfg = { ...config, workspace: '/tmp', maxSteps: 2, maxHistoryChars: 100000, allowExec: false };
  const agent = new Agent(cfg, {
    complete: (c, m, options) => completionStream(c, m, {
      ...options, fetchFn: mock(packet({ content: 'hello' }, 'stop') + end)
    })
  });
  assert.equal(await agent.ask('hi'), 'hello');
  const before = agent.messages.length;
  agent.complete = (c, m, options) => completionStream(c, m, {
    ...options, fetchFn: mock(packet({ content: 'partial' }))
  });
  await assert.rejects(agent.ask('bad'), /Truncated/);
  assert.equal(agent.messages.length, before);
});
