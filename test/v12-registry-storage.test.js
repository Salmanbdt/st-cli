import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { McpRegistry } from '../src/features/mcp/registry.js';
const server = { transport: 'stdio', command: process.execPath, args: [], enabled: true };
test('MCP registry uses shared Windows permission-warning adapter without refusing private writes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'st-registry-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const adapter = {
    windows: true, noFollow: 0, nonBlock: 0,
    safePath: p => { calls.push(['safePath', p]); return resolve(p); },
    noLinks: async p => calls.push(['noLinks', p]),
    protect: async (p, directory = false) => calls.push(['protect', p, directory]),
    syncDirectory: async p => calls.push(['syncDirectory', p])
  };
  const file = join(dir, 'mcp.json');
  const registry = new McpRegistry(file, { _storageAdapter: adapter });
  await registry.add('local', server, { source: 'human', confirm: async () => true });
  assert.ok(calls.some(([action, p, isDirectory]) => action === 'protect' && p === dir && isDirectory));
  assert.ok(calls.some(([action, p]) => action === 'protect' && p.endsWith('.tmp')));
  assert.ok(calls.some(([action]) => action === 'syncDirectory'));
  assert.equal(JSON.parse(await readFile(file, 'utf8')).servers.local.command, process.execPath);
  assert.equal((await registry.load()).servers.local.enabled, true);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});
test('MCP registry storage path selection is delegated to production adapter before any IO', () => {
  assert.throws(() => new McpRegistry('/outside-profile', { _storageAdapter: {
    safePath: () => { throw Object.assign(new Error('Choose a user-profile path'), { code: 'UNSAFE_PATH' }); }
  }}), { code: 'UNSAFE_PATH' });
});
