import { createStorageAdapter } from '../windows-storage.js';
import { constants as C } from 'node:fs';
import { open, mkdir, lstat, rename, unlink, rmdir, chmod, stat } from 'node:fs/promises';
import { dirname, basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail, ProviderError, validateProvider } from './transport.js';

export const CONFIG_KEY = 'stCliProviders';
const MAX_CONFIG_BYTES = 1024 * 1024;

function privateOwned(stat, directory = false) {
  if (process.platform === 'win32' || typeof process.getuid !== 'function') fail('UNSUPPORTED_PERMISSIONS');
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) ||
      (directory ? !stat.isDirectory() : !stat.isFile())) fail('UNSAFE_PERMISSIONS');
}

function stateOf(config) {
  const state = config[CONFIG_KEY];
  if (state === undefined) return { version: 1, activeProviderId: null, providers: [] };
  if (!state || state.version !== 1 || !Array.isArray(state.providers) ||
      state.providers.length > 100 ||
      !(state.activeProviderId === null || typeof state.activeProviderId === 'string')) fail('INVALID_CONFIG');
  let providers;
  try { providers = state.providers.map(p => validateProvider(p, true)); }
  catch { fail('INVALID_CONFIG'); }
  if (new Set(providers.map(p => p.id)).size !== providers.length ||
      state.activeProviderId !== null && !providers.some(p => p.id === state.activeProviderId)) fail('INVALID_CONFIG');
  return { version: 1, activeProviderId: state.activeProviderId, providers };
}

export function createStore(configPath, { onPermissionWarning, _storageAdapter } = {}) {
  const storage = _storageAdapter ?? createStorageAdapter({ onPermissionWarning });
  if (typeof configPath !== 'string' || !configPath) fail('INVALID_PATH');
  const path = storage.safePath(resolve(configPath));
  const dir = dirname(path);
  const lockPath = `${path}.providers-lock`;
  async function checkDir() {
    if (storage.windows) await storage.noLinks(dir);
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (created && !storage.windows) await chmod(dir, 0o700);
    if (storage.windows) {
      await storage.noLinks(dir);
      await storage.protect(dir, true);
    } else privateOwned(await lstat(dir), true);
  }
  async function read() {
    let file;
    try {
      await checkDir();
      if (storage.windows) {
        await storage.noLinks(path);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.nlink !== 1) fail("UNSAFE_PERMISSIONS");
        await storage.protect(path);
      }
      file = await open(path, C.O_RDONLY | storage.noFollow | storage.nonBlock);
      if (!storage.windows) privateOwned(await file.stat());
      if ((await file.stat()).size > MAX_CONFIG_BYTES) fail('CONFIG_TOO_LARGE');
      // Bound even a file concurrently grown by another writer.
      const buf = Buffer.alloc(MAX_CONFIG_BYTES + 1);
      let offset = 0;
      while (offset < buf.length) {
        const { bytesRead } = await file.read(buf, offset, buf.length - offset, null);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > MAX_CONFIG_BYTES) fail('CONFIG_TOO_LARGE');
      let config;
      try { config = JSON.parse(buf.subarray(0, offset).toString('utf8')); }
      catch { fail('INVALID_CONFIG'); }
      if (!config || typeof config !== 'object' || Array.isArray(config)) fail('INVALID_CONFIG');
      return { config, state: stateOf(config) };
    } catch (error) {
      if (error.code === 'ENOENT') return { config: {}, state: stateOf({}) };
      if (error instanceof ProviderError) throw error;
      fail('CONFIG_READ_FAILED');
    } finally {
      await file?.close();
    }
  }
  async function update(mutate) {
    let locked = false, temp;
    try {
      await checkDir();
      try {
        await mkdir(lockPath, { mode: 0o700 }); locked = true;
        if (!storage.windows) await chmod(lockPath, 0o700);
      }
      catch (error) {
        if (error.code !== 'EEXIST') fail('CONFIG_WRITE_FAILED');
        // A crashed writer must not brick provider saves forever: steal a
        // lock older than any legitimate update, then race mkdir once.
        const age = Date.now() - (await stat(lockPath).catch(() => null))?.mtimeMs;
        if (!(age > 30000)) fail('CONFIG_BUSY');
        await rmdir(lockPath).catch(() => {});
        try {
          await mkdir(lockPath, { mode: 0o700 }); locked = true;
          if (!storage.windows) await chmod(lockPath, 0o700);
        } catch (retryError) { fail(retryError.code === 'EEXIST' ? 'CONFIG_BUSY' : 'CONFIG_WRITE_FAILED'); }
      }
      const { config, state } = await read();
      // Synchronous mutator: proof check happens inside lock immediately before write.
      const next = mutate(state);
      config[CONFIG_KEY] = next;
      const text = JSON.stringify(config, null, 2) + '\n';
      if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) fail('CONFIG_TOO_LARGE');
      temp = `${dir}/.${basename(path)}.${randomUUID()}.tmp`;
      const file = await open(temp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | storage.noFollow, 0o600);
      try {
        if (!storage.windows) await file.chmod(0o600);
        else await storage.protect(temp);
        await file.writeFile(text, 'utf8');
        await file.sync();
      } finally { await file.close(); }
      await rename(temp, path);
      temp = undefined;
      await storage.syncDirectory(dir);
      return next;
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      fail('CONFIG_WRITE_FAILED');
    } finally {
      if (temp) await unlink(temp).catch(() => {});
      if (locked) await rmdir(lockPath).catch(() => {});
    }
  }
  return { read, update };
}
