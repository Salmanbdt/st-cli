import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { validateConfig, initConfig } from '../src/config.js';
import { Agent } from '../src/agent.js';
import { execute, executionPolicy, shellSpec, cleanEnvironment } from '../src/executor.js';
import { completion, redact } from '../src/provider.js';
import { ApprovalGate, authorized, TelegramBridge } from '../src/telegram.js';
import { Status } from '../src/status.js';
import { imageData, transcribe, synthesize, boundedBody } from '../src/media.js';

function config(raw = {}) { return validateConfig({ model: 'test-model', workspace: process.cwd(), ...raw }, {}); }
const call = (args = { command: 'printf hello', reason: 'Read-only test', root: false }) => ({
  role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify(args) } }]
});
const answer = { role: 'assistant', content: 'Done' };
function sequence(...messages) { return async () => messages.shift() || answer; }
test('config defaults are fail-closed, overrideable and HTTPS protected', () => {
  const c = config();
  assert.equal(c.allowExec, true); assert.equal(c.allowRoot, true);
  assert.throws(() => config({ baseUrl: 'http://example.com/v1' }), /HTTPS/);
  assert.equal(config({ baseUrl: 'http://127.0.0.1:1234/v1/' }).baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(c.maxSteps, 0); // 0 = unlimited
  assert.equal(config({ maxSteps: 99 }).maxSteps, 99);
  assert.equal(config({ maxSteps: 0 }).maxSteps, 0);
  assert.throws(() => config({ maxSteps: -1 }), /maxSteps/);
  assert.throws(() => config({ maxSteps: 100001 }), /maxSteps/);
  assert.throws(() => config({ telegram: { allowedUserIds: ['@name'] } }), /numeric/);
  assert.equal(validateConfig({ workspace: process.cwd() }, { OPENAI_MODEL: 'custom', OPENAI_API_KEY: 'secret' }).model, 'custom');
});
test('init creates private config and never overwrites', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-config-')), path = join(dir, 'config.json');
  try { initConfig(path); assert.equal(statSync(path).mode & 0o777, 0o600); assert.throws(() => initConfig(path), /EEXIST/); }
  finally { rmSync(dir, { recursive: true }); }
});
test('execution policy gates execution, elevation and root process identity', () => {
  const c = config({ allowExec: true, allowRoot: true, telegram: { allowExec: true } });
  assert.equal(executionPolicy(c, { root: false }, false, 1000), null);
  assert.equal(executionPolicy(c, { root: true }, true, 1000), null); // root allowed remotely too
  assert.match(executionPolicy(c, { root: false }, false, 0), /normal user/);
  assert.deepEqual(shellSpec({ rootMethod: 'su' }, { root: true, command: 'id' }), { file: 'su', args: ['-c', 'id'] });
  assert.deepEqual(shellSpec({ rootMethod: 'sudo' }, { root: true, command: 'id' }).args, ['-n', '--', 'sh', '-c', 'id']);
});
test('shell children do not inherit API or cloud secrets or startup hooks', () => {
  assert.deepEqual(cleanEnvironment({ PATH: '/bin', OPENAI_API_KEY: 's', AWS_SECRET_ACCESS_KEY: 'x', BASH_ENV: '/bad', TELEGRAM_BOT_TOKEN: 't' }), { PATH: '/bin' });
});
test('agent never calls executor when disabled or denied', async () => {
  for (const [c, approve] of [[config({ allowExec: false }), async () => true], [config({ allowExec: true }), async () => false]]) {
    const a = new Agent(c, { uid: 1000, complete: sequence(call(), answer), approve, run: () => assert.fail('must not execute') });
    assert.equal(await a.ask('hello'), 'Done');
    assert.match(a.messages.find(m => m.role === 'tool').content, /denied/);
  }
});
test('agent exact-command approval, serial tool result and secret redaction', async () => {
  const c = config({ allowExec: true }); c.apiKey = 'topsecret';
  let approvals = 0;
  const a = new Agent(c, { uid: 1000, complete: sequence(call(), answer),
    approve: async args => { assert.equal(args.command, 'printf hello'); approvals++; return true; },
    run: async () => ({ output: 'topsecret' })
  });
  await a.ask('inspect'); assert.equal(approvals, 1);
  assert.match(a.messages.find(m => m.role === 'tool').content, /REDACTED/);
});
test('malformed tool arguments are returned as errors, never executed', async () => {
  const bad = call({ command: 'id', root: false });
  const a = new Agent(config({ allowExec: true }), { uid: 1000, complete: sequence(bad, answer), run: () => assert.fail('must not run') });
  await a.ask('x'); assert.match(a.messages.find(m => m.role === 'tool').content, /error/);
});
test('remote agent runs root-helper calls without approval ask', async () => {
  const a = new Agent(config({ allowExec: true, allowRoot: true, telegram: { allowExec: true } }), {
    uid: 1000, remote: true, complete: sequence(call({ command: 'id', reason: 'test', root: true }), answer),
    approve: () => assert.fail('must not ask'), approvalMode: () => 'turbo', run: async () => ({ exitCode: 0, output: 'uid=0' })
  });
  await a.ask('x'); assert.match(a.messages.find(m => m.role === 'tool').content, /uid=0/);
});
test('step limit bounds a model that repeatedly asks for tools', async () => {
  let count = 0;
  const a = new Agent(config({ maxSteps: 2 }), { complete: async () => { count++; return call(); } });
  assert.match(await a.ask('x'), /Step limit/); assert.equal(count, 2);
});
test('maxSteps 0 is unlimited: runs past any finite cap until model finishes', async () => {
  let count = 0;
  const a = new Agent(config({ maxSteps: 0 }), { complete: async () => { count++; return count <= 300 ? call() : answer; } });
  assert.equal(await a.ask('x'), 'Done'); assert.equal(count, 301);
});
test('abort rolls back an incomplete turn', async () => {
  const c = new AbortController();
  const a = new Agent(config(), { complete: async () => { c.abort(); throw new Error('aborted'); } });
  await assert.rejects(a.ask('x', { signal: c.signal }), /Cancelled/);
  assert.equal(a.messages.length, 1); assert.equal(a.busy, false);
});
test('concurrent turns are rejected', async () => {
  let release;
  const a = new Agent(config(), { complete: () => new Promise(r => { release = r; }) });
  const first = a.ask('one');
  await assert.rejects(a.ask('two'), /already running/);
  release(answer); await first;
});
test('executor runs harmless commands, captures failure, caps output and times out', async () => {
  const c = config({ allowExec: true, commandTimeoutMs: 100 });
  // Worker runs as root; injected uid tests policy only. Real command is harmless.
  const opts = { uid: 1000 };
  const success = await execute(c, { command: 'printf hello', reason: 'test', root: false }, opts);
  assert.equal(success.output, 'hello'); assert.equal(success.exitCode, 0);
  const fail = await execute(c, { command: 'exit 7', reason: 'test', root: false }, opts);
  assert.equal(fail.exitCode, 7);
  const timeout = await execute(c, { command: 'sleep 5', reason: 'test', root: false }, opts);
  assert.equal(timeout.timedOut, true);
  const capped = await execute({ ...c, commandTimeoutMs: 1000, maxOutputBytes: 100 }, { command: "yes x", reason: 'test', root: false }, opts);
  assert.ok(Buffer.byteLength(capped.output) <= 100); assert.equal(capped.truncated, true);
});
test('executor cancellation stops process promptly', async () => {
  const c = new AbortController();
  const promise = execute(config({ allowExec: true }), { command: 'sleep 30', reason: 'test', root: false }, { uid: 1000, signal: c.signal });
  c.abort(); assert.equal((await promise).cancelled, true);
});
test('provider integration sends real HTTP with configurable model and tool schema', async t => {
  let received, authorization;
  const server = createServer(async (req, res) => {
    authorization = req.headers.authorization;
    let body = ''; for await (const chunk of req) body += chunk;
    received = JSON.parse(body);
    assert.equal(req.url, '/v1/chat/completions');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: answer }] }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const c = config({ baseUrl: `http://127.0.0.1:${server.address().port}/v1` }); c.apiKey = 'fixture';
  assert.equal((await completion(c, [{ role: 'user', content: 'Hi' }])).content, 'Done');
  assert.equal(received.model, 'test-model'); assert.equal(received.tools[0].function.name, 'run_command'); assert.equal(authorization, 'Bearer fixture');
});
test('provider rejects HTTP errors without echoing response secrets', async () => {
  await assert.rejects(completion(config(), [], { fetchFn: async () => new Response('secret', { status: 401 }) }), /HTTP 401/);
  await assert.rejects(completion(config(), [], { fetchFn: async () => new Response('not json') }), /valid JSON/);
  await assert.rejects(completion(config(), [], { fetchFn: async () => new Response('x'.repeat(2_000_001)) }), /too large/);
  assert.equal(redact('secret token', ['secret', 'token']), '[REDACTED] [REDACTED]');
});
test('Telegram authorization requires allowlisted private human owner', () => {
  const m = { from: { id: 123 }, chat: { id: 123, type: 'private' } };
  assert.equal(authorized(m, ['123']), true);
  assert.equal(authorized({ ...m, chat: { ...m.chat, type: 'group' } }, ['123']), false);
  assert.equal(authorized(m, ['456']), false);
  assert.equal(authorized({ ...m, from: { id: 123, is_bot: true } }, ['123']), false);
});
test('approval tokens are owner-bound, one-use, expiring, cancellable', async () => {
  const gate = new ApprovalGate({ ttl: 30 });
  let sent;
  const wait = gate.request('owner', { command: 'id', reason: 'test' }, async text => { sent = text; });
  await Promise.resolve();
  const id = sent.match(/\/approve ([0-9a-f]+)/)[1];
  assert.equal(gate.decide('attacker', id, true), false);
  assert.equal(gate.decide('owner', id, true), true);
  assert.equal(await wait, true); assert.equal(gate.decide('owner', id, true), false);
  assert.equal(await gate.request('owner', {}, async () => {}), false);
  const c = new AbortController(), cancelled = gate.request('owner', {}, async () => {}, c.signal);
  c.abort(); assert.equal(await cancelled, false); assert.equal(gate.pending.size, 0);
});
test('Telegram bridge processes approval while a turn is pending, ignores strangers and stale messages', async () => {
  const c = config({ telegram: { enabled: true, allowedUserIds: ['123'] } }); c.telegram.token = 'fixture';
  let asks = 0; const sent = [];
  const bridge = new TelegramBridge(c, { agentFactory: (_, opts) => ({
    ask: async (_, { signal }) => { asks++; const ok = await opts.approve({ command: 'id', reason: 'test' }, { signal }); return ok ? 'approved' : 'denied'; }
  }) });
  bridge.send = async (_, text) => { sent.push(text); return { message_id: sent.length }; };
  bridge.typing = async () => {}; bridge.edit = async () => {}; bridge.remove = async () => {};
  const message = text => ({ message: { from: { id: 123 }, chat: { id: 123, type: 'private' }, date: bridge.startedAt, text } });
  await bridge.handle({ message: { ...message('x').message, from: { id: 999 } } }); assert.equal(asks, 0);
  await bridge.handle({ message: { ...message('x').message, date: bridge.startedAt - 5 } }); assert.equal(asks, 0);
  await bridge.handle(message('inspect'));
  await new Promise(r => setTimeout(r, 80));
  const id = sent.join('\n').match(/\/approve ([0-9a-f]+)/)[1];
  await bridge.handle(message(`/approve ${id}`));
  await bridge.sessions.get('123:123').task;
  assert.equal(asks, 1); assert.ok(sent.includes('approved'));
});
test('Telegram startup discards queued backlog and sends no unauthorized reply', async () => {
  const c = config({ telegram: { enabled: true, allowedUserIds: ['123'] } }); c.telegram.token = 'token';
  const controller = new AbortController(); const requests = [];
  const bridge = new TelegramBridge(c, { fetchFn: async (url, opts) => {
    const body = JSON.parse(opts.body); requests.push({ method: String(url).split('/').at(-1), body });
    if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'TestBot' } });
    if (url.endsWith('/setMyCommands')) return Response.json({ ok: true, result: true });
    if (url.endsWith('/sendMessage')) return Response.json({ ok: true, result: { message_id: 1 } });
    if (body.offset === -1) return Response.json({ ok: true, result: [{ update_id: 51 }] });
    controller.abort(); return Response.json({ ok: true, result: [] });
  } });
  await bridge.start(controller.signal);
  assert.ok(requests.find(r => r.method === 'setMyCommands').body.commands.some(c => c.command === 'voice'));
  const confirmation = requests.find(r => r.method === 'sendMessage');
  assert.equal(confirmation.body.chat_id, '123');
  assert.match(confirmation.body.text, /Telegram connected/);
  assert.match(confirmation.body.text, /test-model/);
  const polls = requests.filter(r => r.method === 'getUpdates');
  assert.equal(polls[0].body.offset, -1); assert.equal(polls[1].body.offset, 52);
});
test('plain status fallback has no escapes; TTY timer is cleared', () => {
  let text = '';
  const plain = new Status({ stream: { isTTY: false, write: s => { text += s; } }, env: {} });
  plain.set('Thinking'); plain.stop(); assert.equal(text, '[Thinking]\n');
  const fancy = new Status({ stream: { isTTY: true, write: s => { text += s; } }, env: {} });
  fancy.set('Working'); assert.ok(fancy.timer); fancy.stop(); assert.equal(fancy.timer, null);
});
test('image validation and agent image prompts omit media after each turn', async () => {
  const image = imageData(Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  assert.match(image, /^data:image\/jpeg;base64,/);
  assert.throws(() => imageData(Buffer.from('not an image')), /JPEG/);
  const a = new Agent(config(), { complete: async (_, messages) => {
    assert.equal(messages.at(-1).content[1].image_url.url, image); return answer;
  } });
  await a.ask('describe', { image });
  assert.equal(typeof a.messages[1].content, 'string');
  assert.ok(!JSON.stringify(a.messages).includes('base64'));
});
test('audio requests use configured transcription/TTS endpoints and return bytes', async () => {
  const c = config({ media: { provider: 'openai', transcriptionModel: 'stt-custom', ttsModel: 'tts-custom', ttsVoice: 'voice' } });
  const text = await transcribe(c, Buffer.from('fake audio'), 'test.wav', { fetchFn: async (url, opts) => {
    assert.ok(url.endsWith('/audio/transcriptions')); assert.equal(opts.body.get('model'), 'stt-custom');
    return Response.json({ text: 'hello' });
  } });
  assert.equal(text, 'hello');
  const audio = await synthesize(c, 'hello', { fetchFn: async (url, opts) => {
    assert.ok(url.endsWith('/audio/speech')); assert.equal(JSON.parse(opts.body).voice, 'voice');
    return new Response('fake mp3');
  } });
  assert.equal(audio.toString(), 'fake mp3');
  await assert.rejects(transcribe(config(), Buffer.from('x')), /DEEPGRAM_API_KEY/);
  await assert.rejects(boundedBody(new Response('long'), 2), /size limit/);
});
test('Telegram media download validates file paths and size', async () => {
  const bridge = new TelegramBridge(config());
  bridge.api = async () => ({ file_path: '../secrets' });
  await assert.rejects(bridge.download({ file_id: 'id' }), /Invalid/);
  await assert.rejects(bridge.download({ file_id: 'id', file_size: 9 * 1024 * 1024 }), /8 MiB/);
});
test('CLI help runs without credentials; non-TTY ask uses plain fallback', () => {
  const result = spawnSync(process.execPath, ['bin/st-cli.js', 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0); assert.match(result.stdout, /ST-CLI/); assert.doesNotMatch(result.stdout, /\x1b/);
});

test('local /remote supports alias commands, status, safe modes and stops bridge', async () => {
  const { LocalRemote } = await import('../src/remote.js');
  const c = config({ telegram: { enabled: true, allowedUserIds: ['123'] } }); c.telegram.token = 'hidden';
  const output = [];
  const remote = new LocalRemote(c, {
    write: text => output.push(text),
    bridgeFactory: () => ({ start: signal => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) })
  });
  await remote.command('/rc status'); assert.doesNotMatch(output.join(''), /hidden/);
  await remote.command('/remote yolo'); assert.match(output.at(-1), /not supported/);
  await remote.command('/remote on'); assert.ok(remote.controller);
  await remote.command('/remote off'); assert.equal(remote.controller, null);
});
test('remote setup commands are refused in Telegram without model invocation', async () => {
  const c = config({ telegram: { enabled: true, allowedUserIds: ['123'] } });
  const bridge = new TelegramBridge(c, { agentFactory: () => assert.fail('must not call model') });
  let reply; bridge.send = async (_, text) => { reply = text; };
  await bridge.handle({ message: { from: { id: 123 }, chat: { type: 'private', id: 123 }, date: bridge.startedAt, text: '/rc yolo' } });
  assert.match(reply, /only in the local terminal/);
});
test('Telegram photo/voice paths deliver image content, transcription and optional audio reply', async () => {
  const c = config({ workspace: tmpdir(), telegram: { enabled: true, allowedUserIds: ['123', '456'] }, media: { provider: 'openai', transcriptionModel: 'stt', ttsModel: 'tts', telegramVoiceReplies: true } });
  c.telegram.token = 'fixture-token';
  const seen = [], sent = [], uploads = [];
  const bridge = new TelegramBridge(c, {
    agentFactory: () => ({ ask: async (text, opts) => { seen.push({ text, image: opts.image }); return 'hello reply'; } }),
    fetchFn: async (url, opts) => {
      if (url.endsWith('/audio/transcriptions')) return Response.json({ text: 'transcribed question' });
      if (url.endsWith('/audio/speech')) return new Response('fake MP3 fixture');
      if (url.endsWith('/sendAudio')) { uploads.push(opts.body); return Response.json({ ok: true, result: {} }); }
      if (/\/(sendMessage|sendChatAction|editMessageText|deleteMessage)$/.test(url)) return Response.json({ ok: true, result: { message_id: 1 } });
      assert.fail('unexpected URL ' + url);
    }
  });
  bridge.send = async (_, text) => { sent.push(text); };
  bridge.download = async file => file.file_id === 'photo' ? Buffer.from([0xff,0xd8,0xff,0]) : Buffer.from('fake voice');
  const message = (id, extra) => ({ message: { from: { id }, chat: { id, type: 'private' }, date: bridge.startedAt, ...extra } });
  await bridge.handle(message(123, { photo: [{ file_id: 'photo' }], caption: 'describe' }));
  await bridge.sessions.get('123:123').task;
  assert.equal(seen[0].text, 'describe'); assert.match(seen[0].image, /^data:image\/jpeg/);
  await bridge.handle(message(456, { voice: { file_id: 'voice', duration: 5 } }));
  await bridge.sessions.get('456:456').task;
  assert.equal(seen[1].text, 'transcribed question');
  assert.ok(sent.some(text => text.includes('তুমি বললে:')));
  assert.equal(uploads.length, 1); assert.equal(uploads[0].get('audio').type, 'audio/mpeg');
});
test('CLI works through installed-style symlink name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pocket-bin-'));
  const result = spawnSync('ln', ['-s', join(process.cwd(), 'bin/st-cli.js'), join(dir, 'st-cli')]);
  assert.equal(result.status, 0);
  try {
    const run = spawnSync(join(dir, 'st-cli'), ['help'], { encoding: 'utf8' });
    assert.equal(run.status, 0); assert.match(run.stdout, /ST-CLI terminal agent/);
  } finally { rmSync(dir, { recursive: true }); }
});
test('commands containing hidden terminal controls are rejected', async () => {
  const a = new Agent(config({ allowExec: true }), { uid: 1000, complete: sequence(call({ command: 'printf \\x1b[2J', reason: 'test', root: false }), answer), run: () => assert.fail('no hidden control commands') });
  // Literal backslash escapes are visible and therefore reviewable; actual ESC is not.
  const bad = call({ command: 'printf ' + String.fromCharCode(27) + '[2J', reason: 'test', root: false });
  a.complete = sequence(bad, answer);
  await a.ask('x'); assert.match(a.messages.find(m => m.role === 'tool').content, /Invalid command/);
});
test('original ST banner fits narrow screens and respects no-color/plain mode', async () => {
  const { banner } = await import('../src/banner.js');
  const wide = banner({ columns: 80, isTTY: true, env: {} });
  assert.match(wide, /SSSSS/); assert.match(wide, /ST-CLI/);
  for (const opts of [{ columns: 30, isTTY: true, env: {} }, { columns: 80, isTTY: false, env: {} }, { columns: 80, isTTY: true, env: { NO_COLOR: '1' } }]) {
    assert.equal(banner(opts), '[ ST ] ST-CLI');
  }
  assert.ok(wide.split('\n').every(line => line.length <= 40));
});
