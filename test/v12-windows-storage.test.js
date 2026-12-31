import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { _createStorageAdapter, getStorageWarnings, drainStorageWarnings } from '../src/features/windows-storage.js';
import { createStore } from '../src/features/providers/store.js';
import { SessionStore } from '../src/features/sessions/session-store.js';

const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' });
function simulated({ run, exists = true, env = {} } = {}) {
  const calls = [], notices = [];
  const adapter = _createStorageAdapter({
    platform: 'win32', paths: path.win32,
    env: { USERPROFILE: 'C:\\Users\\Owner', SystemRoot: 'C:\\Windows', ...env },
    io: { lstat: async target => {
      if (!exists && target.endsWith('.exe')) throw missing();
      return { isFile: () => true, isSymbolicLink: () => false };
    } },
    run: async (...args) => {
      calls.push(args);
      if (run) return run(...args);
      return { stdout: args[0].endsWith('whoami.exe') ? '"owner","S-1-5-21-42"' :
        args[0].endsWith('powershell.exe') ? 'ST_CLI_ACL_VERIFIED' : '' };
    },
    onPermissionWarning: warning => notices.push(warning),
  });
  return { adapter, calls, notices };
}

test('simulated Windows only: absolute OS commands, literal argv, bounded shell:false and DACL verification', async () => {
  const { adapter, calls, notices } = simulated();
  const target = 'C:\\Users\\Owner\\space & quote\'\\file.json';
  await adapter.protect(target);
  assert.equal(calls.length, 3);
  assert.equal(calls[0][0], 'C:\\Windows\\System32\\whoami.exe');
  assert.equal(calls[1][0], 'C:\\Windows\\System32\\icacls.exe');
  assert.deepEqual(calls[1][1], [target, '/inheritance:r', '/grant:r', '*S-1-5-21-42:F', '/q']);
  for (const [, , options] of calls) {
    assert.equal(options.shell, false);
    assert.equal(options.timeout, 2500);
    assert.equal(options.maxBuffer, 65536);
  }
  assert.equal(calls[2][2].env.ST_CLI_ACL_TARGET, target);
  assert.ok(!calls[2][1].at(-1).includes(target));
  assert.deepEqual(notices, []);
});

test('simulated Windows: missing utilities, malformed SystemRoot and timeout warn once without refusing', async () => {
  for (const options of [
    { exists: false }, { env: { SystemRoot: 'Windows' } },
    { env: { SystemRoot: '\\\\server\\Windows' } },
    { run: async () => { throw Object.assign(new Error('timeout'), { killed: true }); } },
    { run: async () => ({ stdout: 'not a verified DACL' }) },
  ]) {
    const { adapter, calls, notices } = simulated(options);
    await adapter.protect('C:\\Users\\Owner\\store', true);
    await adapter.protect('C:\\Users\\Owner\\store\\a.json');
    assert.equal(notices.length, 1);
    assert.match(notices[0], /Native Windows permissions unverified/);
    assert.equal(notices[0].split('\n').length, 1);
    if (options.exists === false || options.env) assert.equal(calls.length, 0);
  }
  assert.ok(getStorageWarnings().some(w => /unverified/.test(w)));
  assert.ok(drainStorageWarnings().length);
  assert.deepEqual(getStorageWarnings(), []);
});

test('simulated Windows: refuse out-of-profile, ADS, UNC, profile root; preserve chosen profile path', () => {
  const { adapter } = simulated();
  for (const target of ['C:\\other\\store', 'C:\\Users\\Owner2\\store', 'C:\\Users\\Owner',
    'C:\\Users\\Owner\\file:secret', '\\\\server\\share\\store',
    'C:\\Users\\Owner\\.. \\outside', 'C:\\Users\\Owner\\NUL.json']) {
    assert.throws(() => adapter.safePath(target), { code: 'UNSAFE_PATH' });
  }
  assert.equal(adapter.safePath('c:\\users\\OWNER\\my store'), 'c:\\users\\OWNER\\my store');
});

test('simulated Windows: OS verification failure is not reported as verified', async () => {
  const { adapter, notices } = simulated({ run: async file => ({
    stdout: file.endsWith('whoami.exe') ? 'S-1-5-21-42' : 'unverified',
  }) });
  await adapter.protect('C:\\Users\\Owner\\store', true);
  assert.equal(notices.length, 1);
});

test('simulated Windows: no-clobber link fallback uses exclusive copy and never retries EEXIST', async () => {
  const calls = [];
  let code = 'ENOTSUP';
  const adapter = _createStorageAdapter({ platform: 'win32', io: {
    link: async () => { throw Object.assign(new Error('link'), { code }); },
    copyFile: async (...args) => calls.push(args),
  } });
  await adapter.noClobber('source', 'target');
  assert.deepEqual(calls, [['source', 'target', constants.COPYFILE_EXCL]]);
  code = 'EEXIST';
  await assert.rejects(adapter.noClobber('source', 'target'), { code: 'EEXIST' });
  assert.equal(calls.length, 1);
  await adapter.syncDirectory('not opened on Windows');
});

test('simulated Windows stores: failed ACLs still save/read/update/export without POSIX directory semantics', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-win-sim-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const notices = [];
  // Real Linux files exercise the Windows store branches. This is not native ACL proof.
  const adapter = _createStorageAdapter({
    platform: 'win32', env: { USERPROFILE: dir, SystemRoot: 'invalid' },
    io: { ...fs, link: async () => { throw Object.assign(new Error('unsupported link'), { code: 'ENOTSUP' }); } },
    onPermissionWarning: warning => notices.push(warning),
  });
  const config = path.join(dir, 'config.json');
  const store = createStore(config, { _storageAdapter: adapter });
  await store.update(state => state);
  assert.equal((await store.read()).state.version, 1);
  const sessions = new SessionStore({ directory: path.join(dir, 'sessions'), _storageAdapter: adapter });
  const record = await sessions.create('Windows simulation');
  await sessions.update(record.id, { append: [{ role: 'user', content: 'hello' }] });
  assert.equal((await sessions.load(record.id)).messages[0].content, 'hello');
  const output = path.join(dir, 'export.txt');
  await sessions.export(record.id, { path: output, format: 'text' });
  await assert.rejects(sessions.export(record.id, { path: output, format: 'text' }), { code: 'EXISTS' });
  assert.match(await fs.readFile(output, 'utf8'), /hello/);
  assert.equal(notices.length, 1);
  assert.throws(() => createStore(path.join(path.dirname(dir), 'outside.json'), { _storageAdapter: adapter }), { code: 'UNSAFE_PATH' });
});

test('simulated Windows: junction-like symlinks are refused, callback exceptions do not block ACL fallback', async () => {
  const adapter = _createStorageAdapter({
    platform: 'win32', paths: path.win32,
    env: { USERPROFILE: 'C:\\Users\\Owner', SystemRoot: 'bad' },
    io: { lstat: async () => ({ isSymbolicLink: () => true }) },
  });
  await assert.rejects(adapter.protect('C:\\Users\\Owner\\linked\\a'), { code: 'UNSAFE_PATH' });
  const notifyThrows = _createStorageAdapter({
    platform: 'win32', paths: path.win32,
    env: { USERPROFILE: 'C:\\Users\\Owner', SystemRoot: 'bad' },
    io: { lstat: async () => ({ isSymbolicLink: () => false }) },
    onPermissionWarning: () => { throw new Error('broken UI'); },
  });
  await notifyThrows.protect('C:\\Users\\Owner\\safe\\a');
});

test('POSIX stores retain strict private mode rejection', { skip: process.platform === 'win32' }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-posix-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configDir = path.join(dir, 'providers');
  await fs.mkdir(configDir, { mode: 0o755 });
  await fs.chmod(configDir, 0o755);
  await assert.rejects(createStore(path.join(configDir, 'config.json')).update(s => s), { code: 'UNSAFE_PERMISSIONS' });
  const sessionDir = path.join(dir, 'sessions');
  await fs.mkdir(sessionDir, { mode: 0o755 });
  await fs.chmod(sessionDir, 0o755);
  await assert.rejects(new SessionStore({ directory: sessionDir }).create('private'), { code: 'PRIVATE_PATH' });
});

test('real provider manager TEST/save/activate/list on fake win32 routes around privateOwned and survives failed ACLs', async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const { createProviderManager } = await import('../src/features/providers/index.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'st-win-manager-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    req.resume();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: 'fake-model' }] } : { choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  const profile = process.env.USERPROFILE, root = process.env.SystemRoot;
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
    process.env.USERPROFILE = dir; process.env.SystemRoot = 'invalid';
    const notices = [];
    // No injected store or adapter: use the same manager factory and default
    // platform routing as /agents. POSIX filesystem is only a Windows stand-in.
    const manager = createProviderManager({ configPath: path.join(dir, 'providers', 'config.json'), onPermissionWarning: warning => notices.push(warning) });
    const draft = manager.createDraft({ id: 'windows-provider', name: 'Windows provider', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: '', model: 'fake-model' });
    await manager.testConnection(draft); await manager.save(draft, { activate: true });
    const saved = await manager.getActiveProvider();
    assert.equal(saved.name, 'Windows provider'); assert.equal(saved.model, 'fake-model');
    const listed = await manager.list(); assert.equal(listed.providers.length, 1);
    await manager.activate(saved.id);
    assert.equal((await manager.loadDraft(saved.id)) instanceof Object, true);
    // A real write happened even though ACL helpers were deliberately unavailable.
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'providers', 'config.json'), 'utf8')).stCliProviders.providers[0].name, 'Windows provider');
    notices.push(...getStorageWarnings());
    assert.ok(notices.some(w => /Native Windows permissions unverified/.test(w)));
  } finally {
    Object.defineProperty(process, 'platform', descriptor);
    if (profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = profile;
    if (root === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = root;
  }
});
