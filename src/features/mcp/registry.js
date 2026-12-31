import { open, mkdir, rename, unlink, lstat, chmod } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createStorageAdapter } from '../windows-storage.js';

import { McpError, fail } from './errors.js';
import { boundedConfirmation, confirmationDeadline, checkConfirmation } from './confirmation.js';
export { McpError, fail } from './errors.js';
export const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const text = (x, max = 4096) => typeof x === 'string' && x.length > 0 && x.length <= max && !x.includes('\0');
const keys = (x, allowed, where) => {
  if (!object(x) || Object.keys(x).some(k => !allowed.includes(k)))
    throw fail('CONFIG', `Invalid ${where} shape or unknown fields`);
};
export function validateId(id) {
  if (typeof id !== 'string' || !idPattern.test(id)) throw fail('CONFIG', 'Invalid server id');
  return id;
}
export function validateServer(value) {
  if (object(value) && value.transport === 'http') {
    keys(value, ['transport', 'url', 'headers', 'enabled'], 'server');
    let url;
    try { url = new URL(value.url); } catch {}
    if (!text(value.url) || /[\r\n]/.test(value.url) || !url ||
        !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw fail('CONFIG', 'Invalid HTTP server URL');
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw fail('CONFIG', 'Invalid enabled flag');
    if (value.headers !== undefined && (!object(value.headers) || Object.keys(value.headers).length > 32 ||
        Object.entries(value.headers).some(([k, v]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) ||
          typeof v !== 'string' || /[\0\r\n]/.test(v))))
      throw fail('CONFIG', 'Invalid HTTP server headers');
    return structuredClone(value);
  }
  if (object(value) && value.transport !== 'stdio') throw fail('UNSUPPORTED', 'Only stdio or http transport is supported');
  keys(value, ['transport', 'command', 'args', 'env', 'cwd', 'enabled'], 'server');
  if (!text(value.command) || /[\r\n]/.test(value.command)) throw fail('CONFIG', 'Invalid server command');
  if (!Array.isArray(value.args) || value.args.length > 128 || value.args.some(a => typeof a !== 'string' || a.length > 8192 || a.includes('\0')))
    throw fail('CONFIG', 'Invalid server argv');
  if (value.cwd !== undefined && !text(value.cwd)) throw fail('CONFIG', 'Invalid server cwd');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw fail('CONFIG', 'Invalid enabled flag');
  if (value.env !== undefined) {
    if (!object(value.env) || Object.keys(value.env).length > 64 ||
        Object.entries(value.env).some(([k,v]) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(k) ||
          typeof v !== 'string' || v.length > 8192 || v.includes('\0')))
      throw fail('CONFIG', 'Invalid server environment');
    // These variables inject code into runtimes even before the configured program runs.
    if (Object.keys(value.env).some(k => /^(NODE_OPTIONS|NODE_PATH|LD_.+|DYLD_.+|BASH_ENV|ENV|PYTHONPATH|PYTHONSTARTUP)$/i.test(k)))
      throw fail('CONFIG', 'Unsafe runtime injection environment variable');
  }
  return structuredClone(value);
}
function validateRegistry(value) {
  keys(value, ['version', 'servers'], 'registry');
  if (value.version !== 1 || !object(value.servers) || Object.keys(value.servers).length > 32)
    throw fail('CONFIG', 'Expected registry version 1 and at most 32 servers');
  const servers = Object.create(null);
  for (const [id, server] of Object.entries(value.servers)) servers[validateId(id)] = validateServer(server);
  return { version: 1, servers };
}
export const defaultRegistryPath = () => join(homedir(), '.st-cli', 'mcp.json');
async function privateFile(path) {
  const stat = await lstat(path);
  if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077)))
    throw fail('PERMISSIONS', 'Registry must be a private regular file (chmod 600)');
}

// File operations are intentionally not exposed as model tools. The trusted CLI supplies
// source:"human" and its local confirmation prompt, never values from model messages.
export class McpRegistry {
  #path;
  #storage;
  #queue = Promise.resolve();
  constructor(path = defaultRegistryPath(), { _storageAdapter = createStorageAdapter() } = {}) {
    this.#storage = _storageAdapter;
    this.#path = this.#storage.safePath(path);
  }
  async load() {
    let handle;
    try {
      try { await this.#storage.noLinks(this.#path); }
      catch { throw fail('PERMISSIONS', 'Registry path must not use symlinks or junctions'); }
      await privateFile(this.#path);
      if (this.#storage.windows) await this.#storage.protect(this.#path);
      handle = await open(this.#path, constants.O_RDONLY | this.#storage.noFollow | this.#storage.nonBlock);
      const stat = await handle.stat();
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077)))
        throw fail('PERMISSIONS', 'Registry must be a private regular file (chmod 600)');
      if (stat.size > 256 * 1024) throw fail('CONFIG', 'Registry exceeds 256 KiB');
      const buffer = Buffer.alloc(256 * 1024 + 1);
      let total = 0;
      while (total < buffer.length) {
        const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
        if (!bytesRead) break;
        total += bytesRead;
      }
      if (total > 256 * 1024) throw fail('CONFIG', 'Registry exceeds 256 KiB');
      let data;
      try { data = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total)); }
      catch { throw fail('CONFIG', 'Registry must contain valid UTF-8'); }
      try { return validateRegistry(JSON.parse(data)); }
      catch (e) { if (e instanceof McpError) throw e; throw fail('CONFIG', 'Registry contains invalid JSON'); }
    } catch (e) {
      if (e.code === 'ENOENT') return { version: 1, servers: Object.create(null) };
      if (e instanceof McpError) throw e;
      throw fail('REGISTRY_IO', 'Cannot read registry; check path and permissions');
    } finally { await handle?.close(); }
  }
  async #write(value, guard) {
    guard();
    const serialized = JSON.stringify(value, null, 2) + '\n';
    if (Buffer.byteLength(serialized) > 256 * 1024) throw fail('CONFIG', 'Registry exceeds 256 KiB');
    const dir = dirname(this.#path);
    let stat;
    try {
      const created = await mkdir(dir, { recursive: true, mode: 0o700 });
      if (created && !this.#storage.windows) await chmod(dir, 0o700);
      stat = await lstat(dir);
    }
    catch { throw fail('REGISTRY_IO', 'Cannot access registry directory; check path and permissions'); }
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077)))
      throw fail('PERMISSIONS', 'Registry directory must be private (chmod 700)');
    await this.#storage.noLinks(dir);
    if (this.#storage.windows) await this.#storage.protect(dir, true);
    const tmp = join(dir, `.mcp-${randomUUID()}.tmp`);
    let handle;
    try {
      handle = await open(tmp, 'wx', 0o600);
      if (this.#storage.windows) await this.#storage.protect(tmp);
      else await handle.chmod(0o600);
      await handle.writeFile(serialized);
      await handle.sync();
      await handle.close(); handle = undefined;
      guard();
      await rename(tmp, this.#path);
      await this.#storage.syncDirectory(dir);
    } catch (error) { if (error instanceof McpError) throw error; throw fail('REGISTRY_IO', 'Cannot atomically write registry; check path and permissions'); }
    finally { await handle?.close(); await unlink(tmp).catch(() => {}); }
  }
  #mutate(operation, id, server, { source, confirm, signal, timeoutMs = 30000, deadline: requestedDeadline } = {}) {
    let deadline;
    try { deadline = confirmationDeadline({ timeoutMs, deadline: requestedDeadline }); }
    catch (error) { return Promise.reject(error); }
    const work = async () => {
      if (source !== 'human' || typeof confirm !== 'function') throw fail('HUMAN_REQUIRED', 'Registry management requires a local human confirmation');
      validateId(id);
      const checked = operation === 'remove' ? undefined : validateServer(server);
      const value = await this.load();
      const exists = Object.hasOwn(value.servers, id);
      if (operation === 'add' && exists) throw fail('EXISTS', 'Server id already exists');
      if (operation !== 'add' && !exists) throw fail('NOT_FOUND', 'Server id not found');
      const confirmed = await boundedConfirmation((scopeSignal, scopeDeadline) => confirm(Object.freeze({
        operation, id, server: checked && structuredClone(checked), signal: scopeSignal, deadline: scopeDeadline
      })), { signal, timeoutMs, deadline });
      if (confirmed !== true) throw fail('DENIED', 'Registry change was not confirmed');
      if (operation === 'remove') delete value.servers[id]; else value.servers[id] = checked;
      const validated = validateRegistry(value);
      await this.#write(validated, () => checkConfirmation({ signal, deadline }));
      return validated;
    };
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => {});
    return result;
  }
  add(id, server, authorization) { return this.#mutate('add', id, server, authorization); }
  update(id, server, authorization) { return this.#mutate('update', id, server, authorization); }
  remove(id, authorization) { return this.#mutate('remove', id, undefined, authorization); }
}
