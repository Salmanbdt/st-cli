import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramBridge, BOT_COMMANDS, chunkText, connectedMessage, fileRoute, groupTriggered, isSensitivePath, stripMention, VERSION } from '../src/telegram.js';
import { LocalRemote, parseRemoteCommand } from '../src/remote.js';
import { transcribe, synthesize, speakableText } from '../src/media.js';

const config = {
  baseUrl: 'https://example.com/v1', model: 'test-model', apiKey: 'k', workspace: '/tmp',
  approvalMode: 'turbo', apiTimeoutMs: 90000,
  media: { provider: 'deepgram', deepgramApiKey: 'dg-key', sttModel: 'nova-3', sttLanguage: 'bn', transcriptionModel: '', ttsModel: 'flux-afsana-bn', ttsVoice: 'alloy', telegramVoiceReplies: false, voiceReplyMode: 'off' },
  telegram: { enabled: true, token: 'bot-token', allowedUserIds: ['42'], allowExec: true }
};
const msg = (text, extra = {}) => ({ message: { text, date: Math.floor(Date.now() / 1000) + 5, chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: false }, ...extra } });

test('bot commands include voice/status/model', () => {
  const names = BOT_COMMANDS.map(c => c.command);
  for (const c of ['start', 'help', 'status', 'model', 'voice', 'reset', 'cancel', 'ping']) assert.ok(names.includes(c), c);
});

test('deepgram STT intercepts voice regardless of chat model', async () => {
  let seen;
  const fetchFn = async (url, opts) => {
    seen = { url, auth: opts.headers.Authorization, type: opts.headers['Content-Type'] };
    return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'আসসালামু আলাইকুম' }] }] } }), { status: 200 });
  };
  const text = await transcribe(config, Buffer.from('oggdata'), 'voice.ogg', { fetchFn });
  assert.equal(text, 'আসসালামু আলাইকুম');
  assert.match(seen.url, /api\.deepgram\.com\/v1\/listen\?model=nova-3/);
  assert.match(seen.url, /language=bn/);
  assert.equal(seen.auth, 'Token dg-key');
});

test('deepgram Flux TTS speaks Bengali reply, markdown stripped', async () => {
  let seen;
  const fetchFn = async (url, opts) => {
    seen = { url, body: JSON.parse(opts.body) };
    return new Response(Buffer.from('mp3bytes'), { status: 200 });
  };
  const audio = await synthesize(config, '**হয়ে গেছে** ✅ `code`', { fetchFn });
  assert.equal(audio.toString(), 'mp3bytes');
  assert.match(seen.url, /v2\/speak\?model=flux-afsana-bn/);
  assert.equal(seen.body.text, 'হয়ে গেছে ✅ code');
  assert.equal(speakableText('```js\nx()\n``` শেষ'), 'কোড ব্লক শেষ');
});

test('voice message flow: STT -> agent -> text + TTS when /voice on', async () => {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    calls.push(String(url));
    if (String(url).includes('api.deepgram.com/v1/listen')) return new Response(JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'কেমন আছো' }] }] } }), { status: 200 });
    if (String(url).includes('api.deepgram.com/v2/speak')) return new Response(Buffer.from('mp3'), { status: 200 });
    if (String(url).includes('/getFile')) return new Response(JSON.stringify({ ok: true, result: { file_path: 'voice/file.ogg', file_size: 10 } }), { status: 200 });
    if (String(url).includes('/file/bot')) return new Response(Buffer.from('oggdata'), { status: 200 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: calls.length } }), { status: 200 });
  };
  let asked = null;
  const bridge = new TelegramBridge(config, { fetchFn, agentFactory: (c, opts) => ({ ask: async prompt => { asked = prompt; opts.onTool({ phase: 'proposal', name: 'run_command', arguments: { command: 'ls' } }); return 'ভালো আছি'; } }) });
  await bridge.handle(msg('/voice on'));
  await bridge.handle({ message: { voice: { file_id: 'v1', file_size: 10, duration: 3 }, date: Math.floor(Date.now() / 1000) + 5, chat: { id: 42, type: 'private' }, from: { id: 42, is_bot: false } } });
  const session = [...bridge.sessions.values()][0];
  await session.task;
  assert.equal(asked, 'কেমন আছো');
  assert.ok(calls.some(u => u.includes('sendChatAction')), 'typing indicator sent');
  assert.ok(calls.some(u => u.includes('sendAudio')), 'TTS audio sent');
});

const cloneConfig = (extra = {}) => ({
  ...config, ...extra,
  media: { ...config.media, ...(extra.media || {}) },
  telegram: { ...config.telegram, ...(extra.telegram || {}) },
  fallbacks: extra.fallbacks || []
});
function captureBridge(cfg = cloneConfig(), agentFactory = () => ({ ask: async () => 'ok', addNote() {} })) {
  const sent = [];
  const bridge = new TelegramBridge(cfg, { agentFactory, sleepFn: async () => {} });
  bridge.send = async (chatId, text) => { sent.push({ chatId, text }); return { message_id: sent.length }; };
  bridge.typing = async () => {}; bridge.edit = async () => {}; bridge.remove = async () => {};
  return { bridge, sent };
}

test('connected confirmation: concise Bengali with model/provider/version, 403 does not kill bridge', async () => {
  const text = connectedMessage(cloneConfig(), 'Stsbxbot');
  assert.match(text, /✅ ST-CLI Telegram connected/);
  assert.match(text, new RegExp(`@Stsbxbot · v${VERSION.replace(/\./g, '\\.')}`));
  assert.match(text, /Provider: example\.com/);
  assert.match(text, /Model: test-model/);
  assert.doesNotMatch(text, /bot-token|dg-key/);
  const calls = [], logs = [];
  const controller = new AbortController();
  const bridge = new TelegramBridge(cloneConfig(), {
    sleepFn: async () => {}, onLog: t => logs.push(t),
    fetchFn: async url => {
      calls.push(String(url).split('/').at(-1));
      if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'Stsbxbot' } });
      if (url.endsWith('/setMyCommands')) return Response.json({ ok: true, result: true });
      if (url.endsWith('/sendMessage')) return Response.json({ ok: false, error_code: 403 }, { status: 403 });
      if (url.endsWith('/getUpdates')) {
        if (!calls.filter(c => c === 'getUpdates').length || calls.filter(c => c === 'getUpdates').length === 1)
          return Response.json({ ok: true, result: [] });
        controller.abort(); return Response.json({ ok: true, result: [] });
      }
      throw new Error('unexpected ' + url);
    }
  });
  await bridge.start(controller.signal);
  assert.equal(calls.filter(c => c === 'sendMessage').length, 1, 'one confirmation attempt');
  assert.ok(logs.some(l => /connected message to 42 failed.*403/.test(l)));
});

test('polling survives transient 500/429 and a failing update handler', async () => {
  const controller = new AbortController();
  let polls = 0; const logs = [];
  const bridge = new TelegramBridge(cloneConfig(), {
    sleepFn: async () => {}, onLog: t => logs.push(t),
    fetchFn: async (url, opts) => {
      if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { username: 'Bot' } });
      if (url.endsWith('/setMyCommands') || url.endsWith('/sendMessage')) return Response.json({ ok: true, result: { message_id: 1 } });
      const body = JSON.parse(opts.body);
      if (body.offset === -1) return Response.json({ ok: true, result: [] });
      polls++;
      if (polls === 1) return Response.json({ ok: false, error_code: 500 }, { status: 500 });
      if (polls === 2) return Response.json({ ok: true, result: [{ update_id: 7, message: { text: '/ping', date: Math.floor(Date.now() / 1000) + 5, chat: { id: 42, type: 'private' }, from: { id: 42 } } }] });
      controller.abort(); return Response.json({ ok: true, result: [] });
    }
  });
  bridge.send = async () => { throw new Error('send exploded'); };
  await bridge.start(controller.signal);
  assert.equal(polls, 3, 'kept polling after 500 and handler failure');
  assert.ok(logs.some(l => /polling retry/.test(l)));
  assert.ok(logs.some(l => /update 7 failed/.test(l)));
});

test('all remote aliases refused in bot; unknown/bad commands never reach model; case-insensitive', async () => {
  const { bridge, sent } = captureBridge(cloneConfig(), () => assert.fail('must not call model'));
  for (const text of ['/remote setup', '/re on', '/rc status', '/telegram setup', '/TELEGRAM on']) await bridge.handle(msg(text));
  assert.equal(sent.filter(s => /only in the local terminal/.test(s.text)).length, 5);
  sent.length = 0;
  await bridge.handle(msg('/bogus hi'));
  await bridge.handle(msg('/status extra'));
  await bridge.handle(msg('/voice loud'));
  await bridge.handle(msg('/STATUS'));
  await bridge.handle(msg('/Voice ON'));
  assert.match(sent[0].text, /অজানা command: \/bogus/);
  assert.match(sent[1].text, /Usage: \/status/);
  assert.match(sent[2].text, /Usage: \/voice/);
  assert.match(sent[3].text, /Model: test-model/);
  assert.match(sent[4].text, /Voice reply mode: on/);
});

test('group commands for another bot are ignored; ours and mentions work', async () => {
  const cfg = cloneConfig({ telegram: { allowedChatIds: ['-100'], groupUserIds: [] } });
  const { bridge, sent } = captureBridge(cfg, () => assert.fail('no model'));
  bridge.botUsername = 'Stsbxbot';
  const group = text => ({ message: { text, date: Math.floor(Date.now() / 1000) + 5, chat: { id: -100, type: 'supergroup' }, from: { id: 42 } } });
  assert.equal(groupTriggered(group('/status@OtherBot').message, 'Stsbxbot'), false);
  assert.equal(stripMention('/status@Stsbxbot', 'Stsbxbot'), '/status');
  await bridge.handle(group('/status@OtherBot'));
  assert.equal(sent.length, 0);
  await bridge.handle(group('/status@Stsbxbot'));
  assert.match(sent[0].text, /Model: test-model/);
});

test('/model and /provider switch only this chat session', async () => {
  const cfg = cloneConfig({ fallbacks: [{ name: 'Lane B', baseUrl: 'https://b.example/v1', model: 'b-model', apiKey: 'b-secret' }] });
  const seenConfigs = [];
  const { bridge, sent } = captureBridge(cfg, c => { seenConfigs.push(c); return { ask: async () => 'ok', addNote() {} }; });
  await bridge.handle(msg('/provider'));
  assert.match(sent.at(-1).text, /1\. example\.com · test-model ✅ চলতি \(default\)/);
  assert.match(sent.at(-1).text, /2\. Lane B · b-model/);
  await bridge.handle(msg('/provider Lane B'));
  assert.match(sent.at(-1).text, /provider: Lane B · Model: b-model/);
  assert.doesNotMatch(sent.map(s => s.text).join('\n'), /b-secret/);
  await bridge.handle(msg('/model custom-x'));
  assert.match(sent.at(-1).text, /model: custom-x/);
  await bridge.handle(msg('hello'));
  await bridge.sessions.get('42:42').task;
  assert.equal(seenConfigs[0].model, 'custom-x');
  assert.equal(seenConfigs[0].baseUrl, 'https://b.example/v1');
  assert.equal(cfg.model, 'test-model', 'global config untouched');
  await bridge.handle(msg('/model default'));
  assert.match(sent.at(-1).text, /default-এ ফিরল/);
  assert.equal(bridge.sessions.get('42:42').config.model, 'test-model');
  await bridge.handle(msg('/provider 99'));
  assert.match(sent.at(-1).text, /পাওয়া যায়নি/);
});

test('read-only commands work during a turn; reset/switch blocked; idle cancel is honest', async () => {
  let release;
  const { bridge, sent } = captureBridge(cloneConfig(), () => ({
    ask: () => new Promise(r => { release = () => r('done'); }), addNote() {}
  }));
  await bridge.handle(msg('/cancel'));
  assert.match(sent.at(-1).text, /কিছু চলছে না/);
  await bridge.handle(msg('long task'));
  await new Promise(r => setTimeout(r, 20));
  await bridge.handle(msg('/status'));
  assert.match(sent.at(-1).text, /turn চলছে/);
  await bridge.handle(msg('/reset'));
  assert.match(sent.at(-1).text, /reset করতে আগে \/cancel/);
  await bridge.handle(msg('/model other'));
  assert.match(sent.at(-1).text, /model বদলাতে আগে \/cancel/);
  release();
  await bridge.sessions.get('42:42').task;
  assert.ok(sent.some(s => s.text === 'done'));
});

test('chunking is surrogate-safe with truncation notice; send retries Telegram 429', async () => {
  const chunks = chunkText('😀'.repeat(4000));
  assert.equal(chunks.join(''), '😀'.repeat(4000));
  assert.ok(chunks.every(c => [...c].length <= 3500));
  assert.match(chunkText('x'.repeat(30000)).join(''), /কাটা হয়েছে/);
  assert.deepEqual(chunkText(''), ['(খালি reply)']);
  let attempts = 0; const sleeps = [];
  const bridge = new TelegramBridge(cloneConfig(), {
    sleepFn: async ms => { sleeps.push(ms); },
    fetchFn: async () => (++attempts === 1
      ? Response.json({ ok: false, error_code: 429, parameters: { retry_after: 2 } }, { status: 429 })
      : Response.json({ ok: true, result: { message_id: 9 } }))
  });
  assert.equal((await bridge.send(42, 'hi')).message_id, 9);
  assert.deepEqual(sleeps, [2000]);
  const errBridge = new TelegramBridge(cloneConfig(), {
    fetchFn: async () => Response.json({ ok: false, error_code: 409 }, { status: 409 })
  });
  await assert.rejects(errBridge.api('getUpdates', {}), e => e.code === 409 && e.transient && /আরেকটা poller/.test(e.message));
});

test('send_file routes by type, falls back to document, blocks secrets and >50MiB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-tg-send-'));
  try {
    const calls = [];
    let failVideo = true;
    const bridge = new TelegramBridge(cloneConfig(), {
      fetchFn: async (url, opts) => {
        const method = String(url).split('/').at(-1);
        calls.push({ method, fields: [...opts.body.keys()] });
        if (method === 'sendVideo' && failVideo) { failVideo = false; return Response.json({ ok: false, error_code: 400 }, { status: 400 }); }
        return Response.json({ ok: true, result: {} });
      }
    });
    for (const [name, method, field] of [['a.jpg', 'sendPhoto', 'photo'], ['b.mp4', 'sendDocument', 'document'], ['c.mp3', 'sendAudio', 'audio'], ['d.pdf', 'sendDocument', 'document'], ['e.xyz', 'sendDocument', 'document']]) {
      writeFileSync(join(dir, name), 'data');
      const result = await bridge.sendFile(42, join(dir, name), 'cap');
      assert.equal(result.method, method, name);
      assert.ok(calls.at(-1).fields.includes(field), name);
    }
    assert.equal(fileRoute('big.jpg', 11 * 1024 * 1024).method, 'sendDocument');
    writeFileSync(join(dir, '.env'), 'SECRET=1');
    await assert.rejects(bridge.sendFile(42, join(dir, '.env')), /credential\/config/);
    symlinkSync(join(dir, '.env'), join(dir, 'innocent.txt'));
    await assert.rejects(bridge.sendFile(42, join(dir, 'innocent.txt')), /credential\/config/);
    assert.equal(isSensitivePath(join(dir, '.ssh', 'id_rsa')), true);
    writeFileSync(join(dir, 'big.bin'), '');
    truncateSync(join(dir, 'big.bin'), 50 * 1024 * 1024 + 1);
    const before = calls.length;
    await assert.rejects(bridge.sendFile(42, join(dir, 'big.bin')), /50 MiB/);
    assert.equal(calls.length, before, 'oversize rejected before upload');
    await assert.rejects(bridge.sendFile(42, join(dir, 'missing.png')), /File not found/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('receive document/video/photo: saved to workspace inbox and passed to agent; send_file tool exposed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-tg-recv-'));
  try {
    const cfg = cloneConfig({ workspace: dir });
    const prompts = [], images = [];
    let toolOpts;
    const fetchFn = async url => {
      if (url.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'files/x', file_size: 4 } });
      if (url.includes('/file/bot')) return new Response(Buffer.from([0xff, 0xd8, 0xff, 0x00]));
      return Response.json({ ok: true, result: { message_id: 1 } });
    };
    const bridge = new TelegramBridge(cfg, {
      fetchFn, sleepFn: async () => {},
      agentFactory: (c, opts) => { toolOpts = opts; return { ask: async (p, o) => { prompts.push(p); images.push(o.image); return 'পেয়েছি'; }, addNote() {} }; }
    });
    bridge.typing = async () => {}; bridge.edit = async () => {}; bridge.remove = async () => {};
    const at = Math.floor(Date.now() / 1000) + 5;
    await bridge.handle({ message: { date: at, chat: { id: 42, type: 'private' }, from: { id: 42 }, caption: 'এটা দেখো', document: { file_id: 'd1', file_unique_id: 'u1', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 4 } } });
    await bridge.sessions.get('42:42').task;
    assert.match(prompts[0], /এটা দেখো/);
    const savedPath = prompts[0].match(/saved: (\S+telegram-inbox\/\S+-report\.pdf)/)[1];
    assert.ok(existsSync(savedPath));
    assert.equal(readFileSync(savedPath).length, 4);
    bridge.lastMessageAt.clear();
    await bridge.handle({ message: { date: at, chat: { id: 42, type: 'private' }, from: { id: 42 }, video: { file_id: 'v1', file_unique_id: 'u2', file_name: 'clip.mp4', mime_type: 'video/mp4', file_size: 4, duration: 3 } } });
    await bridge.sessions.get('42:42').task;
    assert.match(prompts[1], /Telegram video file saved: .*clip\.mp4/);
    bridge.lastMessageAt.clear();
    await bridge.handle({ message: { date: at, chat: { id: 42, type: 'private' }, from: { id: 42 }, photo: [{ file_id: 'p1', file_unique_id: 'u3', file_size: 4 }] } });
    await bridge.sessions.get('42:42').task;
    assert.match(images[2], /^data:image\/jpeg/);
    const tools = toolOpts.extraTools();
    assert.deepEqual(tools.map(t => t.function.name), ['send_file']);
    bridge.sessions.get('42:42').chatId = 42;
    const out = join(dir, 'out.png'); writeFileSync(out, 'png');
    assert.equal((await toolOpts.callTool('send_file', { path: out })).method, 'sendPhoto');
    assert.equal((await toolOpts.callTool('send_telegram_file', { path: out })).method, 'sendPhoto');
    await assert.rejects(toolOpts.callTool('nope', {}), /Unknown tool/);
    // Unsupported private message gets a clear reply, not silence/model.
    const sent = [];
    bridge.send = async (chatId, text) => { sent.push(text); return { message_id: 1 }; };
    await bridge.handle({ message: { date: at, chat: { id: 42, type: 'private' }, from: { id: 42 }, location: { latitude: 1, longitude: 2 } } });
    assert.match(sent[0], /support করে না/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('agent 429 error in bot carries provider/model switch hint', async () => {
  const { bridge, sent } = captureBridge(cloneConfig(), () => ({
    ask: async () => { throw new Error('Provider rate-limit (429)'); }, addNote() {}
  }));
  await bridge.handle(msg('hello'));
  await bridge.sessions.get('42:42').task;
  assert.ok(sent.some(s => /⚠️ Error:.*429/.test(s.text) && /\/provider/.test(s.text)));
});

test('remote parser: aliases unified, case-insensitive, dead default mode and extra args rejected', async () => {
  assert.deepEqual(parseRemoteCommand('/re STATUS'), { alias: 're', mode: 'status', args: [] });
  assert.equal(parseRemoteCommand('/bogus status'), null);
  const output = [];
  const cfg = { approvalMode: 'turbo', allowExec: true, allowRoot: true, model: 'm', baseUrl: 'https://example.com/v1', telegram: { enabled: true, token: 'x', allowedUserIds: ['42'], allowedChatIds: [], allowExec: true } };
  const remote = new LocalRemote(cfg, {
    write: t => output.push(t),
    bridgeFactory: () => ({ start: signal => new Promise(r => signal.addEventListener('abort', r, { once: true })) })
  });
  await remote.command('/telegram');
  assert.match(output.at(-1), /Approval mode: turbo/);
  assert.doesNotMatch(output.at(-1), /every command confirmed|Discord/);
  await remote.command('/remote default');
  assert.match(output.at(-1), /Supported: setup, on, status, off/);
  assert.equal(remote.controller, null, 'dead default mode must not start bridge');
  await remote.command('/remote on extra');
  assert.match(output.at(-1), /Usage: \/remote on/);
  assert.equal(remote.controller, null);
  await remote.command('/RE on');
  assert.ok(remote.controller);
  await remote.command('/rc OFF');
  assert.equal(remote.controller, null);
  await remote.command('/remote off');
  assert.match(output.at(-1), /already off/);
});

test('remote setup validates before writing; token injection blocked; env preserved', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-remote-'));
  const path = join(dir, 'config.json');
  const savedEnv = process.env.TELEGRAM_BOT_TOKEN;
  try {
    writeFileSync(path, JSON.stringify({ model: 'm', workspace: dir, telegram: {} }));
    writeFileSync(join(dir, '.env'), 'EXISTING=1'); // no trailing newline
    const cfg = { approvalMode: 'turbo', allowExec: true, allowRoot: true, model: 'm', baseUrl: 'https://api.openai.com/v1', telegram: { enabled: false, token: '', allowedUserIds: [], allowExec: true } };
    const answers = ['not-a-number', '42', '123:bad\nOPENAI_API_KEY=evil', '42, 42, 43', '123456:' + 'B'.repeat(30)];
    const remote = new LocalRemote(cfg, { path, write: () => {} });
    const question = async () => answers.shift();
    await assert.rejects(remote.command('/remote setup', question), /numeric/);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'EXISTING=1', 'bad IDs wrote nothing');
    await assert.rejects(remote.command('/remote setup', question), /token format invalid/);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'EXISTING=1', 'injected token wrote nothing');
    await remote.command('/remote setup', question);
    const env = readFileSync(join(dir, '.env'), 'utf8');
    assert.match(env, /^EXISTING=1\nTELEGRAM_BOT_TOKEN=123456:B+\n$/);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).telegram.allowedUserIds, ['42', '43']);
    assert.deepEqual(cfg.telegram.allowedUserIds, ['42', '43']);
  } finally {
    if (savedEnv === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = savedEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});
