import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { SessionStore, SessionStoreError } from './session-store.js';

const code = expected => error => error instanceof SessionStoreError && error.code === expected;
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'st-session-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, 'store');
  return { root, directory, store: new SessionStore({ directory, ...options }) };
}
const file = (directory, id) => path.join(directory, `${id}.json`);

test('roundtrip: create, save, list names/dates, resume tool calls, update', async t => {
  const { store } = await fixture(t);
  const first = await store.create('研究 العربية 👩‍💻 cafe\u0301');
  assert.equal(first.name, '研究 العربية 👩‍💻 café');
  assert.equal(first.revision, 0);
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: null, tool_calls: [
      { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } },
    ] },
    { role: 'tool', tool_call_id: 'call_1', name: 'read', content: 'read result' },
    { role: 'assistant', content: 'done' },
  ];
  const saved = await store.save(first.id, messages, { expectedRevision: 0 });
  assert.deepEqual(saved.messages, messages);
  const loaded = await store.resume(first.id);
  assert.deepEqual(loaded, saved);
  loaded.messages[0].content[0].text = 'mutated';
  assert.deepEqual(await store.load(first.id), saved);
  const updated = await store.update(first.id, { append: [{ role: 'user', content: 'again' }], name: 'Renamed' });
  assert.equal(updated.revision, 2);
  assert.equal(updated.name, 'Renamed');
  assert.equal(updated.messages.length, 5);
  const { sessions, errors } = await store.list();
  assert.deepEqual(errors, []);
  assert.equal(sessions[0].messageCount, 5);
  assert.equal(sessions[0].name, 'Renamed');
  assert.equal(sessions[0].createdAt, first.createdAt);
  assert.ok(sessions[0].updatedAt >= first.createdAt);
  assert.equal('messages' in sessions[0], false);
});

test('/new and /clear contract: both create fresh sessions and retain previous data', async t => {
  const { store } = await fixture(t);
  const old = await store.create('Old');
  await store.update(old.id, { append: [{ role: 'user', content: 'keep me' }] });
  const newSession = await store.create('New');
  const clearedSession = await store.create('After clear');
  assert.notEqual(newSession.id, old.id);
  assert.equal(clearedSession.messages.length, 0);
  assert.equal((await store.load(old.id)).messages[0].content, 'keep me');
  assert.equal((await store.list()).sessions.length, 3);
});

test('allowlists roles/fields, scrubs explicit secrets recursively and tool JSON arguments', async t => {
  const { store, directory } = await fixture(t, { secrets: ['secret-long', 'secret', '私密🔑'] });
  const session = await store.create('私密🔑 chat');
  const messages = [
    { role: 'system', content: 'never persist system instructions' },
    { role: 'developer', content: 'never persist developer instructions' },
    {
      role: 'user', content: {
        nested: [{ text: 'secret-long 私密🔑 secret', apiKey: 'unknown-value', token: 'private-token' }],
        config: { host: 'private-config' }, system: 'hidden instructions',
        authorization: 'anything', safe: 'Bearer abc.def.zzz',
      }, config: 'discard-config', apiKey: 'discard-key', provider: 'discard-provider',
    },
    { role: 'assistant', content: 'api_key=unknown123 password: hunter2 sk-abcdefghijklmnopqrst',
      tool_calls: [{ id: 'c', type: 'function', function: {
        name: 'tool', arguments: '{"nested":{"token":"unlisted-token","ok":"secret-long"}}',
      }, credentials: 'drop' }] },
    { role: 'tool', tool_call_id: 'c', content: '{"apiKey":"unlisted-secret"}' },
  ];
  const saved = await store.save(session.id, messages, { expectedRevision: 0 });
  assert.equal(saved.messages.length, 3);
  const raw = await fs.readFile(file(directory, session.id), 'utf8');
  for (const forbidden of [
    'secret-long', '私密🔑', 'unknown-value', 'private-token', 'private-config', 'hidden instructions',
    'discard-config', 'discard-key', 'discard-provider', 'hunter2', 'unknown123',
    'abc.def.zzz', 'sk-abcdefghijklmnopqrst', 'unlisted-token', 'unlisted-secret',
    'never persist', 'credentials',
  ]) assert.ok(!raw.includes(forbidden), forbidden);
  assert.ok(raw.includes('[REDACTED]'));
  const args = JSON.parse(saved.messages[1].tool_calls[0].function.arguments);
  assert.deepEqual(args, { nested: { ok: '[REDACTED]' } });
  assert.deepEqual(await store.load(session.id), saved);
});

test('redacts names, keys, exports and rescrubs disk files with newly supplied secrets', async t => {
  const { root, store, directory } = await fixture(t);
  const session = await store.create('later-known name');
  await store.update(session.id, { append: [
    { role: 'tool', content: { 'later-known': ['later-known'] } },
  ] });
  const reopened = new SessionStore({ directory, secrets: ['later-known'] });
  const loaded = await reopened.load(session.id);
  assert.equal(loaded.name, '[REDACTED] name');
  assert.ok(!JSON.stringify(loaded).includes('later-known'));
  const destination = path.join(root, 'redacted.txt');
  await reopened.export(session.id, { path: destination, format: 'text' });
  assert.ok(!(await fs.readFile(destination, 'utf8')).includes('later-known'));
});

test('attachments and image data URLs omitted; oversized data rejected without persisting', async t => {
  const { store, directory } = await fixture(t, { limits: { maxStringBytes: 512 } });
  const session = await store.create('images');
  const saved = await store.update(session.id, { append: [
    { role: 'user', content: [
      { type: 'text', text: 'see data:image/png;base64,abcdef' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'x'.repeat(1000000) } },
      { type: 'input_audio', input_audio: { data: 'y'.repeat(1000000) } },
    ] },
  ] });
  assert.ok(!JSON.stringify(saved).includes('base64'));
  assert.ok((await fs.stat(file(directory, session.id))).size < 2048);
  await assert.rejects(store.update(session.id, { append: [
    { role: 'user', content: 'data:image/png;base64,' + 'x'.repeat(1000) },
  ] }), code('LIMIT'));
  assert.equal((await store.load(session.id)).revision, 1);
});

test('private directory/session/export modes; no lingering lock or temporary file', async t => {
  const { store, directory, root } = await fixture(t);
  const session = await store.create('private');
  await store.update(session.id, { append: [{ role: 'user', content: 'hi' }] });
  const destination = path.join(root, 'private.md');
  await store.export(session.id, { path: destination });
  assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
  for (const p of [file(directory, session.id), destination])
    assert.equal((await fs.stat(p)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(directory), [`${session.id}.json`]);
});

test('refuses permissive existing directory or file without silently changing it', async t => {
  const { store, directory } = await fixture(t);
  const session = await store.create('private');
  await fs.chmod(file(directory, session.id), 0o644);
  await assert.rejects(store.load(session.id), code('PRIVATE_PATH'));
  assert.equal((await store.list()).errors[0].code, 'PRIVATE_PATH');
  await fs.chmod(file(directory, session.id), 0o600);
  await fs.chmod(directory, 0o755);
  await assert.rejects(store.list(), code('PRIVATE_PATH'));
});

test('traversal and invalid ids rejected across all id-taking methods', async t => {
  const { store, root } = await fixture(t);
  for (const id of ['../escape', '/tmp/foo', '..\\escape', 'x.json', '', null, '%2e%2e', 'A'.repeat(36)]) {
    for (const call of [
      () => store.load(id), () => store.resume(id),
      () => store.save(id, [], { expectedRevision: 0 }),
      () => store.update(id), () => store.export(id, { path: path.join(root, 'x') }),
    ]) await assert.rejects(call(), code('INVALID_ID'));
  }
  assert.throws(() => new SessionStore({ directory: 'relative/path' }), code('INVALID_PATH'));
});

test('symlink ancestors, session symlinks, hardlinked sessions refused', async t => {
  const { store, root, directory } = await fixture(t);
  const session = await store.create('safe');
  const external = path.join(root, 'elsewhere');
  await fs.mkdir(external, { mode: 0o700 });
  await fs.symlink(external, path.join(root, 'linked'));
  const linked = new SessionStore({ directory: path.join(root, 'linked', 'store') });
  await assert.rejects(linked.create('unsafe'), code('UNSAFE_PATH'));
  const backup = path.join(root, 'backup');
  await fs.rename(file(directory, session.id), backup);
  await fs.symlink(backup, file(directory, session.id));
  await assert.rejects(store.load(session.id), code('PRIVATE_PATH'));
  await fs.unlink(file(directory, session.id));
  await fs.link(backup, file(directory, session.id));
  await assert.rejects(store.load(session.id), code('PRIVATE_PATH'));
});

test('damaged/truncated/unsupported schema files do not block healthy sessions', async t => {
  const { store, directory } = await fixture(t);
  const healthy = await store.create('healthy');
  const damaged = await store.create('damaged');
  for (const content of ['{"messages":', '{}', JSON.stringify({ ...damaged, version: 2 }),
    JSON.stringify({ ...damaged, id: healthy.id }), JSON.stringify({ ...damaged, messages: 'wrong' }),
    JSON.stringify({ ...damaged, createdAt: 'not a date' }),
  ]) {
    await fs.writeFile(file(directory, damaged.id), content);
    await assert.rejects(store.load(damaged.id), error =>
      code('CORRUPT')(error) && /restore a backup/.test(error.message) && !error.message.includes(content));
    await assert.rejects(store.update(damaged.id), code('CORRUPT'));
    const result = await store.list();
    assert.deepEqual(result.sessions.map(s => s.id), [healthy.id]);
    assert.equal(result.errors[0].id, damaged.id);
    assert.equal(result.errors[0].code, 'CORRUPT');
  }
  assert.equal((await store.load(healthy.id)).name, 'healthy');
});

test('missing file actionable and queue remains usable after errors', async t => {
  const { store } = await fixture(t);
  await assert.rejects(store.load('11111111-1111-4111-8111-111111111111'), code('NOT_FOUND'));
  const session = await store.create('okay');
  await assert.rejects(store.save(session.id, []), code('CONFLICT'));
  assert.equal((await store.load(session.id)).revision, 0);
});

test('exports markdown/text only to explicit paths, safely and without overwrite', async t => {
  const { store, root, directory } = await fixture(t);
  const session = await store.create('Title <html>');
  await store.update(session.id, { append: [
    { role: 'user', content: '<script>alert(1)</script>\n# heading' },
    { role: 'tool', tool_call_id: 't1', content: 'result' },
  ] });
  const md = path.join(root, 'chat.md');
  const txt = path.join(root, 'chat.txt');
  await store.export(session.id, { path: md });
  await store.export(session.id, { path: txt, format: 'text' });
  assert.match(await fs.readFile(md, 'utf8'), /    <script>/);
  assert.match(await fs.readFile(txt, 'utf8'), /USER:\n\n<script>/);
  assert.match(await fs.readFile(txt, 'utf8'), /Tool call id: t1/);
  const before = await fs.readFile(txt, 'utf8');
  await assert.rejects(store.export(session.id, { path: txt, format: 'text' }), code('EXISTS'));
  assert.equal(await fs.readFile(txt, 'utf8'), before);
  await fs.symlink(txt, path.join(root, 'linked-export'));
  await assert.rejects(store.export(session.id, { path: path.join(root, 'linked-export') }), code('UNSAFE_PATH'));
  for (const options of [{}, { path: 'relative.md' }, { path: txt, format: 'html' }])
    await assert.rejects(store.export(session.id, options), code('INVALID_PATH'));
  await assert.rejects(store.export(session.id, { path: path.join(directory, 'bad.md') }), code('UNSAFE_PATH'));
  await assert.rejects(store.export(session.id, { path: path.join(root, 'missing', 'bad.md') }), code('NOT_FOUND'));
  assert.ok(!(await fs.readdir(root)).some(name => name.startsWith('.st-export-')));
});

test('concurrent same-process instances serialize append operations with no lost data', async t => {
  const { store, directory } = await fixture(t);
  const session = await store.create('concurrent');
  const other = new SessionStore({ directory });
  await Promise.all(Array.from({ length: 40 }, (_, i) =>
    (i % 2 ? store : other).update(session.id, { append: [{ role: 'user', content: `message-${i}` }] })));
  const loaded = await other.load(session.id);
  assert.equal(loaded.revision, 40);
  assert.equal(loaded.messages.length, 40);
  assert.deepEqual(loaded.messages.map(m => m.content),
    Array.from({ length: 40 }, (_, i) => `message-${i}`));
});

test('concurrent full saves require matching revision; snapshots captured at invocation', async t => {
  const { store } = await fixture(t);
  const session = await store.create('snapshots');
  const messages = [{ role: 'user', content: 'original' }];
  const one = store.save(session.id, messages, { expectedRevision: 0 });
  messages[0].content = 'changed after call';
  const two = store.save(session.id, messages, { expectedRevision: 0 });
  const results = await Promise.allSettled([one, two]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, 'CONFLICT');
  assert.equal((await store.load(session.id)).messages[0].content, 'original');
});

test('atomic replacement visible to unlocked readers: only complete old/new JSON', async t => {
  const { store, directory } = await fixture(t);
  const session = await store.create('atomic');
  const writes = Promise.all(Array.from({ length: 20 }, (_, i) =>
    store.save(session.id, [{ role: 'user', content: 'x'.repeat(10000) }], { expectedRevision: i })));
  const reads = Promise.all(Array.from({ length: 100 }, async () =>
    JSON.parse(await fs.readFile(file(directory, session.id), 'utf8'))));
  const [, observed] = await Promise.all([writes, reads]);
  assert.ok(observed.every(record => record.id === session.id && Array.isArray(record.messages)));
  assert.equal((await store.load(session.id)).revision, 20);
});

test('cross-process lock fails closed, never removes another owner lock', async t => {
  const { store, directory } = await fixture(t);
  const session = await store.create('locked');
  const script = `
    import * as fs from 'node:fs/promises';
    const handle = await fs.open(process.argv[1], 'wx', 0o600);
    process.stdout.write('locked\\n');
    process.stdin.resume();
    process.stdin.once('data', async () => { await handle.close(); await fs.unlink(process.argv[1]); process.exit(0); });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, path.join(directory, '.lock')],
    { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const [ready] = await once(child.stdout, 'data');
  assert.match(ready.toString(), /locked/);
  await assert.rejects(store.update(session.id), code('BUSY'));
  assert.equal((await fs.stat(path.join(directory, '.lock'))).mode & 0o777, 0o600);
  const ended = once(child, 'exit');
  child.stdin.write('release');
  const [exit] = await ended;
  assert.equal(exit, 0);
  assert.equal((await store.load(session.id)).revision, 0);
});

test('stale lock and orphaned temp files are not silently removed', async t => {
  const { store, directory } = await fixture(t);
  await store.create('stale');
  await fs.writeFile(path.join(directory, '.orphan.tmp'), 'old partial', { mode: 0o600 });
  await fs.writeFile(path.join(directory, '.lock'), '', { mode: 0o600 });
  await assert.rejects(store.list(), error => code('BUSY')(error) && /crashed/.test(error.message));
  await fs.unlink(path.join(directory, '.lock'));
  assert.equal((await store.list()).sessions.length, 1);
  assert.equal(await fs.readFile(path.join(directory, '.orphan.tmp'), 'utf8'), 'old partial');
});

test('count, total bytes, message count, string size, and structural limits preserve old data', async t => {
  const { root } = await fixture(t);
  const countStore = new SessionStore({ directory: path.join(root, 'count'), limits: { maxSessions: 1 } });
  await countStore.create('one');
  await assert.rejects(countStore.create('two'), code('LIMIT'));
  const sizeStore = new SessionStore({ directory: path.join(root, 'size'),
    limits: { maxSessionBytes: 500, maxTotalBytes: 400, maxMessages: 2, maxStringBytes: 200, maxDepth: 3 } });
  const session = await sizeStore.create('small');
  await assert.rejects(sizeStore.create('total too large'), code('LIMIT'));
  const base = await fs.readFile(file(path.join(root, 'size'), session.id), 'utf8');
  for (const messages of [
    Array.from({ length: 3 }, () => ({ role: 'user', content: 'x' })),
    [{ role: 'tool', content: 'x'.repeat(201) }],
    [{ role: 'tool', content: { a: { b: { c: { d: true } } } } }],
    [{ role: 'user', content: 'x'.repeat(190) }, { role: 'user', content: 'y'.repeat(190) }],
  ]) {
    await assert.rejects(sizeStore.save(session.id, messages, { expectedRevision: 0 }), code('LIMIT'));
    assert.equal(await fs.readFile(file(path.join(root, 'size'), session.id), 'utf8'), base);
  }
});

test('oversized on-disk sessions are isolated and counted, not silently deleted', async t => {
  const { store, directory } = await fixture(t, { limits: { maxSessionBytes: 400 } });
  const session = await store.create('oversized');
  await fs.writeFile(file(directory, session.id), 'x'.repeat(401));
  await assert.rejects(store.load(session.id), code('LIMIT'));
  assert.equal((await store.list()).errors[0].code, 'LIMIT');
  assert.equal((await fs.stat(file(directory, session.id))).size, 401);
});

test('invalid inputs, cyclic values, prototype objects and invalid tool calls rejected', async t => {
  const { store } = await fixture(t);
  const session = await store.create('inputs');
  for (const name of ['', '  ', 'x'.repeat(121), 'bad\nname', '\u202eevil', null])
    await assert.rejects(store.create(name), code('INVALID_INPUT'));
  const cyclic = {}; cyclic.self = cyclic;
  await assert.rejects(store.update(session.id, { append: [{ role: 'user', content: cyclic }] }), code('LIMIT'));
  for (const messages of [
    'wrong', [null], [{ role: 'unknown', content: 'x' }], [{ role: 'user', content: new Date() }],
    [{ role: 'assistant', tool_calls: [{}] }], [{ role: 'user', content: [null] }],
    [{ role: 'user', content: Infinity }], [{ role: 'user', content: undefined, name: 1, role2: 'system' },
      { role: 'tool', content: () => {} }],
  ]) await assert.rejects(store.save(session.id, messages, { expectedRevision: 0 }), code('INVALID_INPUT'));
  for (const options of [{ limits: { nope: 1 } }, { limits: { maxMessages: 0 } },
    { limits: { maxMessages: 2001 } }, { secrets: [''] }, { secrets: 'secret' }])
    assert.throws(() => new SessionStore({ directory: '/unused', ...options }), code('INVALID_INPUT'));
});

test('redaction is stable even when explicit secrets overlap the normal marker', async t => {
  const { store, directory } = await fixture(t, { secrets: ['REDACTED', 'alpha-secret'] });
  const session = await store.create('marker');
  const saved = await store.update(session.id, { append: [
    { role: 'user', content: 'alpha-secret REDACTED api_key=unknown' },
  ] });
  const loaded = await store.load(session.id);
  assert.deepEqual(loaded, saved);
  assert.ok(!(await fs.readFile(file(directory, session.id), 'utf8')).includes('REDACTED'));
});

test('malformed JSON content still scrubs common quoted credential assignments', async t => {
  const { store, directory } = await fixture(t);
  const session = await store.create('malformed tool result');
  await store.update(session.id, { append: [
    { role: 'tool', content: '{"apiKey":"do-not-store-this","truncated":' },
  ] });
  assert.ok(!(await fs.readFile(file(directory, session.id), 'utf8')).includes('do-not-store-this'));
});

test('bounded node count, aggregate input bytes, and content-part count', async t => {
  const { root } = await fixture(t);
  const store = new SessionStore({ directory: path.join(root, 'bounded'),
    limits: { maxNodes: 5, maxSessionBytes: 1000 } });
  const session = await store.create('bounds');
  await assert.rejects(store.update(session.id, { append: [
    { role: 'tool', content: [1, 2, 3, 4, 5, 6].map(n => ({ type: 'text', text: `${n}` })) },
  ] }), code('LIMIT'));
  await assert.rejects(store.update(session.id, { append: [
    { role: 'tool', content: { a: { b: [1, 2, 3, 4, 5, 6] } } },
  ] }), code('LIMIT'));
  await assert.rejects(store.update(session.id, { append: [
    { role: 'tool', content: 'a'.repeat(600) }, { role: 'tool', content: 'b'.repeat(600) },
  ] }), code('LIMIT'));
  assert.equal((await store.load(session.id)).revision, 0);
});

test('concurrent stores publishing the same export produce exactly one complete output', async t => {
  const { store, root } = await fixture(t);
  const other = new SessionStore({ directory: path.join(root, 'other-store') });
  const [one, two] = await Promise.all([store.create('one'), other.create('two')]);
  const destination = path.join(root, 'shared-output.txt');
  const results = await Promise.allSettled([
    store.export(one.id, { path: destination, format: 'text' }),
    other.export(two.id, { path: destination, format: 'text' }),
  ]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'EXISTS');
  const content = await fs.readFile(destination, 'utf8');
  assert.ok(content.startsWith('one\nCreated:') || content.startsWith('two\nCreated:'));
  assert.ok(content.includes('Updated:'));
  assert.ok(!(await fs.readdir(root)).some(n => n.startsWith('.st-export-')));
});

test('concurrent creation obeys count limit and leaves existing sessions intact', async t => {
  const { store } = await fixture(t, { limits: { maxSessions: 1 } });
  const results = await Promise.allSettled([store.create('one'), store.create('two')]);
  assert.equal(results[0].status, 'fulfilled');
  assert.equal(results[1].reason.code, 'LIMIT');
  assert.equal((await store.list()).sessions.length, 1);
});
