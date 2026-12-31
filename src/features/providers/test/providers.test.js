import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, writeFile, stat, chmod, mkdir, readdir, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderManager, ProviderError, CONFIG_KEY } from '../index.js';

const KEY = 'fixture-secret-not-a-real-key';
const MODEL = 'fixture-model';
const errorCode = code => error => {
  assert.ok(error instanceof ProviderError);
  assert.equal(error.code, code);
  assert.equal(error.message, code);
  assert.ok(!JSON.stringify(error).includes(KEY));
  assert.ok(!error.stack.includes(KEY));
  return true;
};

async function fixture(t, limits = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'st-cli-provider-test-'));
  const path = join(dir, 'config.json');
  let mode = 'ok';
  const requests = [];
  let incoming;
  const received = new Promise(resolve => { incoming = resolve; });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({
      method: req.method, path: req.url, auth: req.headers.authorization,
      body: Buffer.concat(chunks).toString()
    });
    server.emit('fixture-request', requests.at(-1));
    incoming();
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'no-auth' && req.headers.authorization !== undefined) {
      res.writeHead(401);
      return res.end('Authorization must be absent');
    }
    if (mode === 'hang' || mode === 'hang-chat' && req.url.endsWith('/chat/completions')) return;
    if (mode === 'slow-body') { res.write('{"data":'); return; }
    if (mode === 'redirect') { res.writeHead(307, { Location: '/leak' }); return res.end(KEY); }
    if (mode === 'http-error') { res.writeHead(401); return res.end(KEY); }
    if (mode === 'bad-json') return res.end(KEY);
    if (mode === 'large-body') return res.end(JSON.stringify({ text: KEY.repeat(1000) }));
    if (mode === 'wrong-type') { res.setHeader('Content-Type', 'text/plain'); return res.end(KEY); }
    if (mode === 'compressed') { res.setHeader('Content-Encoding', 'gzip'); return res.end(KEY); }
    if (mode === 'large-header') { res.setHeader('X-Large', KEY.repeat(1000)); return res.end('{}'); }
    if (req.url.endsWith('/models')) {
      if (mode === 'too-many-models') return res.end(JSON.stringify({ data: Array(6).fill({ id: MODEL }) }));
      if (mode === 'echo-key') return res.end(JSON.stringify({ data: [{ id: KEY }] }));
      if (mode === 'control-model') return res.end(JSON.stringify({ data: [{ id: 'bad' + String.fromCharCode(1) + '-model' }] }));
      if (mode === 'bad-models') return res.end(JSON.stringify({ data: [{ id: 1 }] }));
      if (mode === 'empty-models') return res.end(JSON.stringify({ data: [] }));
      return res.end(JSON.stringify({ data: [{ id: MODEL }, { id: 'other-model' }, { id: MODEL }] }));
    }
    if (mode === 'chat-http-error') { res.writeHead(403); return res.end(KEY); }
    if (mode === 'bad-chat') return res.end(JSON.stringify({ error: KEY }));
    // A valid response deliberately echoes a fake secret. Nothing should expose it.
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: KEY } }], secret: KEY }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const fields = { id: 'custom-one', name: 'Custom One', baseUrl, apiKey: KEY, model: MODEL };
  const manager = createProviderManager({ configPath: path, ...limits });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir, path, server, manager, fields, requests, received,
    mode: value => { mode = value; },
    draft: overrides => manager.createDraft({ ...fields, ...overrides })
  };
}

test('happy path: discovery without model, exact test, multiple providers, active switch, unrelated fields', async t => {
  const f = await fixture(t);
  const original = { theme: 'original', remote: { enabled: false }, provider: 'legacy', nested: [1, 2] };
  await writeFile(f.path, JSON.stringify(original), { mode: 0o600 });
  const draft = f.draft({ model: '' });
  assert.deepEqual(await f.manager.listModels(draft), [MODEL, 'other-model']);
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  f.manager.updateDraft(draft, { model: MODEL });
  const tested = await f.manager.testConnection(draft);
  assert.equal(tested.ok, true);
  assert.ok(!JSON.stringify(tested).includes(KEY));
  await f.manager.save(draft, { activate: true });
  const second = f.draft({ id: 'custom-two', name: 'Custom Two', model: 'other-model' });
  await f.manager.testConnection(second);
  await f.manager.save(second);
  assert.equal((await f.manager.list()).activeProviderId, 'custom-one');
  await f.manager.activate('custom-two');
  const active = await f.manager.getActiveProvider();
  assert.equal(active.id, 'custom-two');
  assert.equal(active.apiKey, KEY);
  const publicList = await f.manager.list();
  assert.equal(publicList.providers.length, 2);
  assert.ok(!JSON.stringify(publicList).includes(KEY));
  const stored = JSON.parse(await readFile(f.path, 'utf8'));
  for (const [key, value] of Object.entries(original)) assert.deepEqual(stored[key], value);
  assert.equal(stored[CONFIG_KEY].activeProviderId, 'custom-two');
  assert.equal(stored[CONFIG_KEY].providers[0].apiKey, KEY);
  assert.equal((await stat(f.path)).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(f.dir)).sort(), ['config.json']);
  assert.equal(f.requests.length, 5);
  assert.ok(f.requests.every(r => r.auth === `Bearer ${KEY}`));
  const chat = f.requests.find(r => r.method === 'POST');
  assert.equal(chat.path, '/v1/chat/completions');
  assert.deepEqual(JSON.parse(chat.body), {
    model: MODEL, messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 512, stream: false
  });
});

test('save/update preserve latest unrelated config, replace same id, and remain private', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  await f.manager.testConnection(draft);
  await f.manager.save(draft, { activate: true });
  const before = await stat(f.path);
  const config = JSON.parse(await readFile(f.path, 'utf8'));
  config.later = { addition: true };
  await writeFile(f.path, JSON.stringify(config), { mode: 0o600 });
  f.manager.updateDraft(draft, { name: 'Renamed' });
  await f.manager.testConnection(draft);
  await f.manager.save(draft);
  const after = await stat(f.path);
  assert.notEqual(before.ino, after.ino);
  assert.equal(after.mode & 0o777, 0o600);
  const result = JSON.parse(await readFile(f.path, 'utf8'));
  assert.deepEqual(result.later, { addition: true });
  assert.equal(result[CONFIG_KEY].providers.length, 1);
  assert.equal(result[CONFIG_KEY].providers[0].name, 'Renamed');
  assert.equal(result[CONFIG_KEY].activeProviderId, 'custom-one');
});

test('no proof: fresh manager or model-list success cannot save; draft handle is opaque', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  assert.ok(Object.isFrozen(draft));
  assert.deepEqual(Object.keys(draft), []);
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  await f.manager.listModels(draft);
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  const other = createProviderManager({ configPath: f.path });
  await assert.rejects(other.save(draft), errorCode('INVALID_DRAFT'));
  assert.throws(() => f.manager.updateDraft({}, {}), errorCode('INVALID_DRAFT'));
  assert.equal(await f.manager.getActiveProvider(), null);
});

test('every field edit, identical edit, reverted edit and invalid edit invalidate proof', async t => {
  const f = await fixture(t);
  for (const [field, value] of Object.entries({
    id: 'new-id', name: 'new-name', baseUrl: `${f.fields.baseUrl}/`, apiKey: 'different-key', model: 'other-model'
  })) {
    const draft = f.draft();
    await f.manager.testConnection(draft);
    f.manager.updateDraft(draft, { [field]: value });
    f.manager.updateDraft(draft, { [field]: f.fields[field] });
    await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  }
  const draft = f.draft();
  await f.manager.testConnection(draft);
  f.manager.updateDraft(draft, { name: f.fields.name });
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  await f.manager.testConnection(draft);
  assert.throws(() => f.manager.updateDraft(draft, { apiKey: '\n' }), errorCode('INVALID_PROVIDER'));
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
});

test('a failed retest revokes prior success and writes nothing', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  await f.manager.testConnection(draft);
  f.mode('http-error');
  await assert.rejects(f.manager.testConnection(draft), errorCode('HTTP_ERROR'));
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  assert.deepEqual(await readdir(f.dir), []);
});

test('a draft edited while testing never receives proof', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  const pending = f.manager.testConnection(draft);
  await f.received;
  f.manager.updateDraft(draft, { name: 'Edited' });
  await assert.rejects(pending, errorCode('DRAFT_CHANGED'));
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
});

test('missing/unlisted model cannot pass test; empty model discovery is allowed', async t => {
  const f = await fixture(t);
  const missing = f.draft({ model: '' });
  await assert.rejects(f.manager.testConnection(missing), errorCode('INVALID_PROVIDER'));
  assert.equal(f.requests.length, 0);
  const wrong = f.draft({ model: 'not-listed' });
  await assert.rejects(f.manager.testConnection(wrong), errorCode('MODEL_NOT_LISTED'));
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
});

test('URL validation rejects credentials, query, fragment, non-loopback HTTP and other schemes', async t => {
  const f = await fixture(t);
  for (const baseUrl of [
    'http://example.com/v1', 'http://127.0.0.1.evil.test', 'https://u:p@example.com/v1', 'https://@example.com/v1',
    'https://example.com/v1?key=x', 'https://example.com/v1?', 'https://example.com/v1#',
    'file:///tmp/config', 'ftp://example.com', ' https://example.com', 'https://example.com\\evil',
    'https://example.com/a b', 'not-a-url'
  ]) assert.throws(() => f.draft({ baseUrl }), error => {
    assert.ok(error instanceof ProviderError);
    assert.ok(['INVALID_URL', 'HTTPS_REQUIRED'].includes(error.code));
    return true;
  });
  assert.ok(f.draft({ baseUrl: 'https://example.invalid/v1' }));
  assert.ok(f.draft({ baseUrl: 'http://[::1]:123/v1' }));
  assert.equal(f.requests.length, 0);
});

test('localhost HTTP pinned to loopback works with trailing slash path', async t => {
  const f = await fixture(t);
  const draft = f.draft({ baseUrl: f.fields.baseUrl.replace('127.0.0.1', 'localhost') + '/' });
  await f.manager.testConnection(draft);
  assert.deepEqual(f.requests.map(r => r.path), ['/v1/models', '/v1/chat/completions']);
});

for (const [mode, code] of [
  ['redirect', 'REDIRECT_REFUSED'], ['http-error', 'HTTP_ERROR'], ['bad-json', 'INVALID_RESPONSE'],
  ['wrong-type', 'INVALID_RESPONSE'], ['compressed', 'INVALID_RESPONSE'],
  ['large-body', 'RESPONSE_TOO_LARGE'],
  ['echo-key', 'INVALID_MODELS'], ['bad-models', 'INVALID_MODELS'],
  ['bad-chat', 'INVALID_CHAT'], ['chat-http-error', 'HTTP_ERROR'], ['large-header', 'NETWORK_ERROR']
]) {
  test(`${mode} fails safely without remote body/key leakage or save proof`, async t => {
    const f = await fixture(t, { maxResponseBytes: 1024, maxModels: 5 });
    f.mode(mode);
    const draft = f.draft();
    await assert.rejects(f.manager.testConnection(draft), errorCode(code));
    await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
    assert.ok(f.requests.length <= 2);
    assert.ok(!f.requests.some(r => r.path === '/leak'));
    assert.deepEqual(await readdir(f.dir), []);
  });
}

for (const mode of ['hang', 'slow-body', 'hang-chat']) {
  test(`total timeout bounds ${mode} and leaves no proof`, async t => {
    const f = await fixture(t, { timeoutMs: 50 });
    f.mode(mode);
    const draft = f.draft();
    await assert.rejects(f.manager.testConnection(draft), errorCode('TIMEOUT'));
    await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  });
}

test('abort before and during request; aborting a retest revokes existing proof', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  await f.manager.testConnection(draft);
  const before = AbortSignal.abort();
  await assert.rejects(f.manager.testConnection(draft, { signal: before }), errorCode('ABORTED'));
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  f.mode('hang');
  const controller = new AbortController();
  const listing = f.manager.listModels(draft, { signal: controller.signal });
  controller.abort(KEY);
  await assert.rejects(listing, errorCode('ABORTED'));
});

test('private directory/file requirements fail closed without modifying existing data', async t => {
  const f = await fixture(t);
  await writeFile(f.path, '{"unrelated":true}', { mode: 0o644 });
  await chmod(f.path, 0o644); // Explicit even under Termux umask 077.
  await assert.rejects(f.manager.list(), errorCode('UNSAFE_PERMISSIONS'));
  const draft = f.draft();
  await f.manager.testConnection(draft);
  await assert.rejects(f.manager.save(draft), errorCode('UNSAFE_PERMISSIONS'));
  assert.equal(await readFile(f.path, 'utf8'), '{"unrelated":true}');
  await chmod(f.path, 0o600);
  await chmod(f.dir, 0o755);
  await assert.rejects(f.manager.save(draft), errorCode('UNSAFE_PERMISSIONS'));
  await chmod(f.dir, 0o700);
  await f.manager.save(draft);
});

test('symlink config is refused, target unchanged and no temp file left', async t => {
  const f = await fixture(t);
  const target = join(f.dir, 'target.json');
  await writeFile(target, '{"unrelated":true}', { mode: 0o600 });
  await symlink(target, f.path);
  const draft = f.draft();
  await f.manager.testConnection(draft);
  await assert.rejects(f.manager.save(draft), errorCode('CONFIG_READ_FAILED'));
  assert.equal(await readFile(target, 'utf8'), '{"unrelated":true}');
  assert.deepEqual((await readdir(f.dir)).sort(), ['config.json', 'target.json']);
});

test('malformed/oversized config and reserved namespace fail closed', async t => {
  const f = await fixture(t);
  for (const content of ['bad json', '[]', 'null', '{"stCliProviders":{"version":99}}']) {
    await writeFile(f.path, content, { mode: 0o600 });
    await assert.rejects(f.manager.list(), errorCode('INVALID_CONFIG'));
    assert.equal(await readFile(f.path, 'utf8'), content);
  }
  await writeFile(f.path, ' '.repeat(1024 * 1024 + 1), { mode: 0o600 });
  await assert.rejects(f.manager.list(), errorCode('CONFIG_TOO_LARGE'));
});

test('exclusive writer lock is fail-fast, unknown activation preserves data', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  await f.manager.testConnection(draft);
  await mkdir(`${f.path}.providers-lock`, { mode: 0o700 });
  await assert.rejects(f.manager.save(draft), errorCode('CONFIG_BUSY'));
  await rm(`${f.path}.providers-lock`, { recursive: true });
  await f.manager.save(draft);
  const original = await readFile(f.path, 'utf8');
  await assert.rejects(f.manager.activate('unknown'), errorCode('PROVIDER_NOT_FOUND'));
  assert.equal(await readFile(f.path, 'utf8'), original);
});

test('public summaries mask the key even when echoed by local fields', async t => {
  const f = await fixture(t);
  const draft = f.draft({ name: `Name ${KEY}`, baseUrl: `${f.fields.baseUrl}/${KEY}` });
  const summary = f.manager.summarizeDraft(draft);
  assert.equal(summary.apiKey, '********');
  assert.ok(!JSON.stringify(summary).includes(KEY));
  assert.ok(Object.isFrozen(summary));
});

test('invalid provider fields and limits are rejected without network', async t => {
  const f = await fixture(t);
  for (const patch of [
    { id: '../bad' }, { name: '' }, { apiKey: 'key with space' },
    { apiKey: 'key\ninjection' }, { model: 2 }, { model: 'x'.repeat(257) }, { unexpected: true }
  ]) assert.throws(() => f.draft(patch), errorCode('INVALID_PROVIDER'));
  for (const limits of [{ timeoutMs: 30001 }, { maxModels: 0 }, { maxResponseBytes: Infinity }]) {
    assert.throws(() => createProviderManager({ configPath: f.path, ...limits }), errorCode('INVALID_LIMITS'));
  }
});

test('save holds exact tested draft immutable during I/O and releases it afterwards', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  await f.manager.testConnection(draft);
  const pending = f.manager.save(draft, { activate: true });
  assert.throws(() => f.manager.updateDraft(draft, { name: 'Concurrent edit' }), errorCode('SAVE_IN_PROGRESS'));
  await assert.rejects(f.manager.testConnection(draft), errorCode('SAVE_IN_PROGRESS'));
  await assert.rejects(f.manager.save(draft), errorCode('SAVE_IN_PROGRESS'));
  await pending;
  assert.equal((await f.manager.getActiveProvider()).name, f.fields.name);
  f.manager.updateDraft(draft, { name: 'Edit after save' });
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
});

test('filesystem errors are fixed codes, not raw paths or OS exception text', async t => {
  const f = await fixture(t);
  const parentFile = join(f.dir, KEY);
  await writeFile(parentFile, 'not a directory', { mode: 0o600 });
  const manager = createProviderManager({ configPath: join(parentFile, 'config.json') });
  await assert.rejects(manager.list(), errorCode('CONFIG_READ_FAILED'));
});

test('loadDraft edits an inactive saved provider without exposing its key or silently reusing proof', async t => {
  const f = await fixture(t);
  const first = f.draft();
  await f.manager.testConnection(first);
  await f.manager.save(first);
  const editing = await f.manager.loadDraft(f.fields.id);
  assert.equal((await f.manager.list()).activeProviderId, null);
  assert.ok(!JSON.stringify(f.manager.summarizeDraft(editing)).includes(KEY));
  await assert.rejects(f.manager.save(editing), errorCode('TEST_REQUIRED'));
  f.manager.updateDraft(editing, { name: 'Edited inactive provider' });
  await f.manager.testConnection(editing);
  await f.manager.save(editing);
  assert.equal((await f.manager.list()).providers[0].name, 'Edited inactive provider');
  await assert.rejects(f.manager.loadDraft('unknown'), errorCode('PROVIDER_NOT_FOUND'));
});

test('abort an in-flight POST drops all proof and performs at most two requests', async t => {
  const f = await fixture(t);
  f.mode('hang-chat');
  const draft = f.draft();
  const controller = new AbortController();
  // Deterministic fixture event, not a timer/poll.
  const posted = new Promise(resolve => {
    f.server.on('fixture-request', req => {
      if (req.method === 'POST') resolve();
    });
  });
  const pending = f.manager.testConnection(draft, { signal: controller.signal });
  await posted;
  controller.abort();
  await assert.rejects(pending, errorCode('ABORTED'));
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  assert.equal(f.requests.length, 2);
});

test('concurrent tests: only latest unchanged test can grant proof', async t => {
  const f = await fixture(t);
  const draft = f.draft();
  const older = f.manager.testConnection(draft);
  const newer = f.manager.testConnection(draft);
  await assert.rejects(older, errorCode('DRAFT_CHANGED'));
  await newer;
  await f.manager.save(draft);
});

test('directory symlink and wrong-owner config are refused', async t => {
  const f = await fixture(t);
  const target = join(f.dir, 'real');
  const alias = join(f.dir, 'alias');
  await mkdir(target, { mode: 0o700 });
  await symlink(target, alias);
  const manager = createProviderManager({ configPath: join(alias, 'config.json') });
  await assert.rejects(manager.list(), errorCode('UNSAFE_PERMISSIONS'));
  // Ownership mutation requires root; the worker is root. Other runners skip only this branch.
  if (process.getuid() === 0) {
    const { chown } = await import('node:fs/promises');
    await writeFile(f.path, '{}', { mode: 0o600 });
    await chown(f.path, 12345, 12345);
    await assert.rejects(f.manager.list(), errorCode('UNSAFE_PERMISSIONS'));
  }
});


test('keyless loopback provider: discover, test, save and reload without Authorization', async t => {
  const f = await fixture(t);
  f.mode('no-auth');
  const draft = f.draft({ apiKey: '', model: '' });
  const initial = f.manager.summarizeDraft(draft);
  assert.equal(initial.apiKey, 'notset');
  assert.equal(initial.name, f.fields.name);
  assert.equal(initial.baseUrl, f.fields.baseUrl);
  const models = await f.manager.listModels(draft);
  assert.deepEqual(models, [MODEL, 'other-model']);
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  f.manager.updateDraft(draft, { model: models[0] });
  const tested = await f.manager.testConnection(draft);
  assert.equal(tested.provider.apiKey, 'notset');
  assert.equal(tested.provider.model, MODEL);
  await f.manager.save(draft, { activate: true });
  assert.equal(f.requests.length, 3);
  assert.ok(f.requests.every(r => r.auth === undefined));
  assert.equal((await f.manager.getActiveProvider()).apiKey, '');
  const publicList = await f.manager.list();
  assert.equal(publicList.providers[0].apiKey, 'notset');
  assert.equal(publicList.providers[0].name, f.fields.name);
  const stored = JSON.parse(await readFile(f.path, 'utf8'));
  assert.equal(stored[CONFIG_KEY].providers[0].apiKey, '');
  const editing = await f.manager.loadDraft(f.fields.id);
  assert.equal(f.manager.summarizeDraft(editing).apiKey, 'notset');
  await assert.rejects(f.manager.save(editing), errorCode('TEST_REQUIRED'));
  // HTTPS is also allowed with no application-level key requirement; no network.
  assert.ok(f.draft({ apiKey: '', baseUrl: 'https://example.invalid/v1' }));
});

test('keyless-to-keyed-to-keyless edit invalidates exact-value proof', async t => {
  const f = await fixture(t);
  const draft = f.draft({ apiKey: '' });
  await f.manager.testConnection(draft);
  f.manager.updateDraft(draft, { apiKey: KEY });
  assert.equal(f.manager.summarizeDraft(draft).apiKey, '********');
  f.manager.updateDraft(draft, { apiKey: '' });
  await assert.rejects(f.manager.save(draft), errorCode('TEST_REQUIRED'));
  await f.manager.testConnection(draft);
  await f.manager.save(draft);
});

test('control/hyphen regression: printable hyphens accepted, every ASCII control refused', async t => {
  const f = await fixture(t);
  const draft = f.draft({ name: 'A-hyphenated-provider' });
  await f.manager.testConnection(draft);
  assert.equal(f.manager.summarizeDraft(draft).name, 'A-hyphenated-provider');
  for (const code of [...Array(32).keys(), 127]) {
    for (const field of ['name', 'model', 'apiKey']) {
      assert.throws(() => f.draft({ [field]: `before-${String.fromCharCode(code)}-after` }),
        errorCode('INVALID_PROVIDER'));
    }
  }
  f.mode('control-model');
  await assert.rejects(f.manager.listModels(draft), errorCode('INVALID_MODELS'));
});
