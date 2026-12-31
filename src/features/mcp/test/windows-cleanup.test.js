import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { prepareWindowsCleanup, terminateWindowsChild } from '../windows-cleanup.js';
const valid = { isFile: () => true, isSymbolicLink: () => false };
const base = { enabled: true, platform: 'win32', systemRoot: 'C:\\Windows', statFile: async () => valid, timeoutMs: 50 };
const code = expected => e => e.code === expected && !e.message.includes('SECRET');
test('Windows path is default-disabled before any utility/filesystem execution', async () => {
  let touched = false;
  await assert.rejects(prepareWindowsCleanup({ ...base, enabled: false, statFile: () => { touched = true; } }), code('UNSUPPORTED'));
  assert.equal(touched, false);
  assert.equal(await prepareWindowsCleanup({ platform: 'linux' }), undefined);
});
test('taskkill uses absolute trusted SystemRoot executable, argv, shell:false and sanitized env', async () => {
  let invocation, checked;
  const cleanup = await prepareWindowsCleanup({ ...base,
    statFile: async path => { checked = path; return valid; },
    spawnProcess: (...args) => {
      invocation = args; const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0)); return child;
    }
  });
  await cleanup.terminate(123);
  assert.equal(checked, 'C:\\Windows\\System32\\taskkill.exe');
  assert.equal(invocation[0], checked);
  assert.deepEqual(invocation[1], ['/PID', '123', '/T', '/F']);
  assert.equal(invocation[2].shell, false); assert.equal(invocation[2].stdio, 'ignore');
  assert.deepEqual(invocation[2].env, { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows' });
});
test('taskkill preflight rejects missing utility and nonregular/symlink paths', async () => {
  for (const statFile of [async () => { throw Error('SECRET'); }, async () => ({ ...valid, isFile: () => false }),
    async () => ({ ...valid, isSymbolicLink: () => true })])
    await assert.rejects(prepareWindowsCleanup({ ...base, statFile }), code('WINDOWS_PREFLIGHT'));
});
test('taskkill rejects noncanonical, relative, UNC, PATH and injected SystemRoot values', async () => {
  for (const systemRoot of [undefined, 'Windows', '\\\\host\\Windows', 'C:\\Windows\\..\\SECRET',
    'C:\\Windows\\', 'C:/Windows', 'C:\\Windows\nSECRET'])
    await assert.rejects(prepareWindowsCleanup({ ...base, systemRoot }), code('WINDOWS_PREFLIGHT'));
});
test('taskkill rejects invalid PIDs without invocation', async () => {
  let invoked = false;
  const cleanup = await prepareWindowsCleanup({ ...base, spawnProcess: () => { invoked = true; } });
  for (const pid of [0, -1, '1', 1.2, Infinity])
    await assert.rejects(cleanup.terminate(pid), code('TREE_CLEANUP'));
  assert.equal(invoked, false);
});
test('taskkill timeout kills utility and reports safe diagnostic for direct-child fallback', async () => {
  const child = new EventEmitter(); let signal;
  child.kill = value => { signal = value; };
  const cleanup = await prepareWindowsCleanup({ ...base, timeoutMs: 10, spawnProcess: () => child });
  await assert.rejects(cleanup.terminate(123), code('TREE_CLEANUP_TIMEOUT'));
  assert.equal(signal, 'SIGKILL');
  // Late utility failure is handled, not an uncaught error or second completion.
  child.emit('error', Error('SECRET')); child.emit('exit', 0);
});
test('taskkill spawn failures/nonzero exits are safe fallback diagnostics', async () => {
  for (const mode of ['throw', 'error', 'nonzero']) {
    const cleanup = await prepareWindowsCleanup({ ...base, spawnProcess: () => {
      if (mode === 'throw') throw Error('SECRET');
      const child = new EventEmitter();
      queueMicrotask(() => mode === 'error' ? child.emit('error', Error('SECRET')) : child.emit('exit', 128));
      return child;
    } });
    await assert.rejects(cleanup.terminate(123), code('TREE_CLEANUP'));
  }
});
test('Windows direct-child fallback runs after utility success, failure and timeout', async () => {
  for (const mode of ['success', 'failure', 'timeout']) {
    const calls = [];
    const error = Object.assign(new Error('safe cleanup diagnostic'), { code: mode === 'timeout' ? 'TREE_CLEANUP_TIMEOUT' : 'TREE_CLEANUP' });
    const diagnostic = await terminateWindowsChild({
      terminate: async pid => { calls.push(pid); if (mode !== 'success') throw error; }
    }, { pid: 123, kill: signal => { calls.push(signal); } });
    assert.deepEqual(calls, [123, 'SIGKILL']);
    assert.equal(diagnostic, mode === 'success' ? undefined : error);
  }
});
