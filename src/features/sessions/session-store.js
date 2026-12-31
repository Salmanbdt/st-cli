import { createStorageAdapter } from '../windows-storage.js';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const queues = new Map();
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FORBIDDEN = /^(?:system|developer|config|configuration|headers?|authorization|cookies?|credentials?|password|passwd|secret|secrets|api[-_]?key|access[-_]?token|refresh[-_]?token|token|private[-_]?key)$/i;
const DEFAULTS = Object.freeze({
  maxSessions: 100,
  maxSessionBytes: 2 * 1024 * 1024,
  maxTotalBytes: 100 * 1024 * 1024,
  maxMessages: 2000,
  maxStringBytes: 256 * 1024,
  maxDepth: 20,
  maxNodes: 30000,
});

export class SessionStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SessionStoreError';
    this.code = code;
  }
}

function fail(code, message) { throw new SessionStoreError(code, message); }
function validId(id) {
  if (typeof id !== 'string' || !ID.test(id))
    fail('INVALID_ID', 'Use a session id returned by create() or list(); names and paths are not ids.');
  return id;
}
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function ownPrivate(stat, directory = false) {
  if ((directory ? !stat.isDirectory() : !stat.isFile()) ||
      stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0 ||
      (!directory && stat.nlink !== 1))
    fail('PRIVATE_PATH', 'Storage must be owned by you, not linked, and private (directory 0700 / file 0600). Fix permissions or choose a new dedicated directory.');
}
async function noSymlinkAncestors(target) {
  const { root } = path.parse(target);
  let current = root;
  for (const part of target.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if ((await fs.lstat(current)).isSymbolicLink())
        fail('UNSAFE_PATH', 'Symlink paths are not supported. Choose a real local directory.');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * Standalone local conversation persistence. See INTEGRATION.md before wiring autosave.
 * No providers, configuration, credentials, or UI dependencies belong in this module.
 */
export class SessionStore {
  #directory;
  #storage;
  #limits;
  #secrets;
  #redacted;

  constructor({ directory, secrets = [], limits = {}, onPermissionWarning, _storageAdapter } = {}) {
    if (typeof directory !== 'string' || !path.isAbsolute(directory))
      fail('INVALID_PATH', 'directory must be an explicit absolute local path.');
    if (!Array.isArray(secrets) || secrets.some(s => typeof s !== 'string' || !s.length) ||
        secrets.length > 256 || secrets.some(s => Buffer.byteLength(s) > 65536))
      fail('INVALID_INPUT', 'secrets must be at most 256 nonempty strings, each at most 64 KiB.');
    if (!isObject(limits) || Object.keys(limits).some(k => !(k in DEFAULTS)))
      fail('INVALID_INPUT', 'Unknown storage limit.');
    this.#limits = { ...DEFAULTS, ...limits };
    for (const [key, value] of Object.entries(this.#limits)) {
      if (!Number.isSafeInteger(value) || value < 1 || value > DEFAULTS[key])
        fail('INVALID_INPUT', `Limit ${key} must be a positive integer no larger than ${DEFAULTS[key]}.`);
    }
    this.#storage = _storageAdapter ?? createStorageAdapter({ onPermissionWarning });
    this.#directory = this.#storage.safePath(path.resolve(directory));
    // Longest first prevents a short secret masking only a prefix of a longer one.
    this.#secrets = [...new Set(secrets)].sort((a, b) => b.length - a.length);
    this.#redacted = '[REDACTED]';
    // The marker must not contain a supplied secret; repeated save/load is idempotent.
    for (let codepoint = 0xe000; this.#secrets.some(s => this.#redacted.includes(s)); codepoint++)
      this.#redacted = String.fromCodePoint(codepoint);
  }

  #text(input) {
    if (Buffer.byteLength(input) > this.#limits.maxStringBytes)
      fail('LIMIT', 'A conversation string is too large. Remove or shorten large tool results/attachments.');
    let text = input.replace(/data:image\/[^\s"'<>]+/gi, '[image omitted]');
    for (const secret of this.#secrets) text = text.split(secret).join(this.#redacted);
    // Defense in depth, not a substitute for passing all configured secrets.
    text = text
      .replace(/((?:"|')(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|token|password|secret)(?:"|')\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/gi, `$1"${this.#redacted}"`)
      .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${this.#redacted}`)
      .replace(/\b(api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi, `$1=${this.#redacted}`)
      .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, this.#redacted);
    if (Buffer.byteLength(text) > this.#limits.maxStringBytes)
      fail('LIMIT', 'Redacted text exceeds the string byte limit. Shorten the message.');
    return text;
  }

  #budget(state, text) {
    state.bytes += Buffer.byteLength(text);
    if (state.bytes > this.#limits.maxSessionBytes)
      fail('LIMIT', 'Conversation input exceeds the session byte budget.');
  }

  #scrub(value, state = { nodes: 0, bytes: 0 }, depth = 0) {
    if (++state.nodes > this.#limits.maxNodes || depth > this.#limits.maxDepth)
      fail('LIMIT', 'Conversation structure is too large or deeply nested (or cyclic).');
    if (typeof value === 'string') {
      this.#budget(state, value);
      if (Buffer.byteLength(value) > this.#limits.maxStringBytes)
        fail('LIMIT', 'A conversation string is too large. Shorten tool results/attachments.');
      if (/^\s*[\[{]/.test(value)) {
        try { return JSON.stringify(this.#scrub(JSON.parse(value), state, depth + 1)); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
      return this.#text(value);
    }
    if (value === null || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value))) return value;
    if (Array.isArray(value)) return value.map(v => this.#scrub(v, state, depth + 1));
    if (!isObject(value)) fail('INVALID_INPUT', 'Conversation data must be plain JSON values.');
    const result = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      this.#budget(state, key);
      if (FORBIDDEN.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      result[this.#text(key)] = this.#scrub(item, state, depth + 1);
    }
    return result;
  }

  #name(value) {
    if (typeof value !== 'string') fail('INVALID_INPUT', 'A session needs a nonempty Unicode name.');
    const name = this.#text(value).normalize('NFC').trim();
    if (!name || [...name].length > 120 || Buffer.byteLength(name) > 480 ||
        /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name))
      fail('INVALID_INPUT', 'Use a session name of 1–120 Unicode characters, without control/bidi-override characters.');
    return name;
  }

  #messages(messages) {
    if (!Array.isArray(messages)) fail('INVALID_INPUT', 'messages must be an array.');
    if (messages.length > this.#limits.maxMessages) fail('LIMIT', 'Too many messages. Start a new session; the previous session is retained.');
    const state = { nodes: 0, bytes: 0 };
    const text = input => { this.#budget(state, input); return this.#text(input); };
    return messages.flatMap(message => {
      if (!isObject(message)) fail('INVALID_INPUT', 'Each message must be a plain object.');
      // Never persist system/developer context, even if callers accidentally pass it.
      if (['system', 'developer'].includes(message.role)) return [];
      if (!['user', 'assistant', 'tool'].includes(message.role))
        fail('INVALID_INPUT', 'Only user, assistant, and tool messages may be stored.');
      const result = { role: message.role };
      if (message.content !== undefined) {
        if (Array.isArray(message.content)) {
          if (message.content.length > this.#limits.maxNodes)
            fail('LIMIT', 'Too many content parts.');
          result.content = message.content.map(part => {
            if (++state.nodes > this.#limits.maxNodes) fail('LIMIT', 'Too many content parts.');
            if (!isObject(part)) fail('INVALID_INPUT', 'Content parts must be objects.');
            if (part.type === 'text' && typeof part.text === 'string')
              return { type: 'text', text: this.#scrub(part.text, state) };
            return { type: 'text', text: text('[attachment omitted; reattach to resume]') };
          });
        } else {
          result.content = this.#scrub(message.content, state);
        }
      } else result.content = null;
      if (typeof message.name === 'string') result.name = text(message.name);
      if (message.role === 'tool' && typeof message.tool_call_id === 'string')
        result.tool_call_id = text(message.tool_call_id);
      if (message.role === 'assistant' && message.tool_calls !== undefined) {
        if (!Array.isArray(message.tool_calls) || message.tool_calls.length > 128)
          fail('INVALID_INPUT', 'tool_calls must be an array of at most 128 function calls.');
        result.tool_calls = message.tool_calls.map(call => {
          if (!isObject(call) || !isObject(call.function) || call.type !== 'function' ||
              typeof call.id !== 'string' || typeof call.function.name !== 'string' ||
              typeof call.function.arguments !== 'string')
            fail('INVALID_INPUT', 'Only JSON-compatible function tool calls are supported.');
          let args = call.function.arguments;
          this.#budget(state, args);
          if (Buffer.byteLength(args) > this.#limits.maxStringBytes)
            fail('LIMIT', 'Tool arguments are too large.');
          // Parse valid JSON so credential keys inside a string are redacted too.
          try { args = JSON.stringify(this.#scrub(JSON.parse(args), state)); }
          catch (error) { if (!(error instanceof SyntaxError)) throw error; args = this.#text(args); }
          return {
            id: text(call.id), type: 'function',
            function: { name: text(call.function.name), arguments: args },
          };
        });
      }
      return [result];
    });
  }

  async #initialize() {
    if (!this.#storage.windows && typeof process.getuid !== 'function')
      fail('UNSUPPORTED_PLATFORM', 'Owner-only storage requires POSIX permissions. Use WSL on Windows; native Windows needs an ACL adapter.');
    await noSymlinkAncestors(this.#directory);
    const created = await fs.mkdir(this.#directory, { recursive: true, mode: 0o700 });
    if (created && !this.#storage.windows) await fs.chmod(this.#directory, 0o700);
    await noSymlinkAncestors(this.#directory);
    if (this.#storage.windows) await this.#storage.protect(this.#directory, true);
    else ownPrivate(await fs.lstat(this.#directory), true);
  }

  async #run(operation) {
    // One FIFO for every instance using this absolute directory in this process.
    const key = this.#directory;
    const previous = queues.get(key) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(async () => {
      try {
        await this.#initialize();
        const lock = path.join(key, '.lock');
        let handle;
        try { handle = await fs.open(lock, 'wx', 0o600); }
        catch (error) {
          if (error.code === 'EEXIST')
            fail('BUSY', 'Another process is using this store. Retry after it finishes. If it crashed, remove .lock only after verifying no ST-CLI process is using this directory.');
          throw error;
        }
        try {
          if (!this.#storage.windows) await handle.chmod(0o600);
          else await this.#storage.protect(lock);
          return await operation();
        }
        finally { await handle.close(); await fs.unlink(lock); }
      } catch (error) {
        if (error instanceof SessionStoreError) throw error;
        const code = error.code === 'ENOENT' ? 'NOT_FOUND' :
          error.code === 'EEXIST' ? 'EXISTS' :
          ['EACCES', 'EPERM', 'EROFS'].includes(error.code) ? 'PERMISSION' :
          error.code === 'ELOOP' ? 'UNSAFE_PATH' : 'IO';
        fail(code, `${code}: local session operation failed. Check the path, permissions, available disk space, and active processes; existing data was not intentionally deleted.`);
      }
    });
    const tail = result.catch(() => {});
    queues.set(key, tail);
    void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return result;
  }

  #file(id) { return path.join(this.#directory, `${validId(id)}.json`); }

  async #entries() {
    const entries = [];
    let count = 0;
    const directory = await fs.opendir(this.#directory);
    for await (const entry of directory) {
      if (++count > this.#limits.maxSessions * 3 + 50)
        fail('LIMIT', 'Too many directory entries. Move unrelated files or orphaned .tmp files out of the store.');
      if (entry.name.endsWith('.json') && ID.test(entry.name.slice(0, -5)))
        entries.push(entry.name.slice(0, -5));
    }
    if (entries.length > this.#limits.maxSessions)
      fail('LIMIT', 'Too many stored sessions. Archive some session files outside this directory.');
    return entries;
  }

  async #read(id) {
    const file = this.#file(id);
    const stat = await fs.lstat(file);
    if (this.#storage.windows) {
      await this.#storage.noLinks(file);
      if (!stat.isFile() || stat.nlink !== 1) fail("PRIVATE_PATH", "Storage must be a regular unlinked file.");
      await this.#storage.protect(file);
    } else ownPrivate(stat);
    if (stat.size > this.#limits.maxSessionBytes)
      fail('LIMIT', `Session ${id} is oversized. Move it aside and restore a smaller backup.`);
    const handle = await fs.open(file, constants.O_RDONLY | this.#storage.noFollow);
    let raw;
    try {
      if (!this.#storage.windows) ownPrivate(await handle.stat());
      const buffer = Buffer.alloc(this.#limits.maxSessionBytes + 1);
      let used = 0;
      while (used < buffer.length) {
        const { bytesRead } = await handle.read(buffer, used, buffer.length - used, null);
        if (!bytesRead) break;
        used += bytesRead;
      }
      if (used > this.#limits.maxSessionBytes) fail('LIMIT', `Session ${id} grew beyond the byte limit.`);
      raw = buffer.subarray(0, used).toString('utf8');
    } finally { await handle.close(); }
    try {
      const record = JSON.parse(raw);
      if (!isObject(record) || record.version !== 1 || record.id !== id ||
          !Number.isSafeInteger(record.revision) || record.revision < 0 ||
          ![record.createdAt, record.updatedAt].every(s => typeof s === 'string' &&
            Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s) ||
          record.updatedAt < record.createdAt)
        throw new Error('invalid schema');
      // Re-allowlist on reads too: damaged or externally edited files cannot import config.
      return structuredClone({
        version: 1, id, name: this.#name(record.name),
        createdAt: record.createdAt, updatedAt: record.updatedAt, revision: record.revision,
        messages: this.#messages(record.messages),
      });
    } catch {
      fail('CORRUPT', `Session ${id} is damaged or unsupported. Move ${id}.json aside and restore a backup, or create a new session; other sessions are unaffected.`);
    }
  }

  async #syncDirectory(directory) {
    await this.#storage.syncDirectory(directory);
  }

  async #write(record, creating) {
    // Validate the redacted form too: marker expansion must never create an unreadable record.
    record = { ...record, messages: this.#messages(record.messages) };
    if (!Number.isSafeInteger(record.revision))
      fail('LIMIT', 'Session revision limit reached. Start a new named session.');
    const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
    if (bytes.length > this.#limits.maxSessionBytes)
      fail('LIMIT', 'Session exceeds its byte limit. Shorten tool output or start a new session.');
    const entries = await this.#entries();
    if (creating && entries.length >= this.#limits.maxSessions)
      fail('LIMIT', 'Session count limit reached. Archive session files outside the store; nothing was deleted.');
    let total = bytes.length;
    for (const id of entries) {
      if (id === record.id) continue;
      const stat = await fs.lstat(this.#file(id));
      // Count damaged/unsafe files as occupied; they must never be silently ignored for quotas.
      total += stat.size;
    }
    if (total > this.#limits.maxTotalBytes)
      fail('LIMIT', 'Total session storage limit reached. Archive older sessions outside the store.');
    const target = this.#file(record.id);
    const temporary = path.join(this.#directory, `.${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      try {
        if (this.#storage.windows) await this.#storage.protect(temporary);
        else await handle.chmod(0o600);
        await handle.writeFile(bytes); await handle.sync();
      }
      finally { await handle.close(); }
      if (creating) {
        await this.#storage.noClobber(temporary, target);
        if (this.#storage.windows) await this.#storage.protect(target);
        await fs.unlink(temporary);
      }
      else await fs.rename(temporary, target);
      await this.#syncDirectory(this.#directory);
    } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    return structuredClone(record);
  }

  create(name) {
    return this.#run(async () => {
      const now = new Date().toISOString();
      return this.#write({
        version: 1, id: randomUUID(), name: this.#name(name),
        createdAt: now, updatedAt: now, revision: 0, messages: [],
      }, true);
    });
  }

  save(id, messages, { expectedRevision, name } = {}) {
    // Snapshot inputs immediately: queued autosaves must not observe future caller mutations.
    let snapshot;
    try { validId(id); snapshot = this.#messages(messages); if (name !== undefined) name = this.#name(name); }
    catch (error) { return Promise.reject(error); }
    return this.#run(async () => {
      const old = await this.#read(id);
      if (!Number.isSafeInteger(expectedRevision) || old.revision !== expectedRevision)
        fail('CONFLICT', 'Session revision changed or was omitted. Reload before retrying; do not overwrite a newer autosave.');
      return this.#write({
        ...old, messages: snapshot, name: name ?? old.name,
        revision: old.revision + 1,
        updatedAt: new Date(Math.max(Date.now(), Date.parse(old.updatedAt))).toISOString(),
      }, false);
    });
  }

  update(id, { append = [], name } = {}) {
    let snapshot;
    try { validId(id); snapshot = this.#messages(append); if (name !== undefined) name = this.#name(name); }
    catch (error) { return Promise.reject(error); }
    return this.#run(async () => {
      const old = await this.#read(id);
      return this.#write({
        ...old, messages: this.#messages([...old.messages, ...snapshot]), name: name ?? old.name,
        revision: old.revision + 1,
        updatedAt: new Date(Math.max(Date.now(), Date.parse(old.updatedAt))).toISOString(),
      }, false);
    });
  }

  list() {
    return this.#run(async () => {
      const sessions = [], errors = [];
      for (const id of await this.#entries()) {
        try {
          const { messages, ...metadata } = await this.#read(id);
          sessions.push({ ...metadata, messageCount: messages.length });
        } catch (error) {
          errors.push({
            id, code: error.code ?? 'IO',
            message: error instanceof SessionStoreError ? error.message :
              `Cannot read session ${id}. Check its permissions or move it aside and restore a backup.`,
          });
        }
      }
      sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      return { sessions, errors };
    });
  }

  load(id) { return this.#run(() => this.#read(id)); }
  resume(id) { return this.load(id); }

  export(id, { path: destination, format = 'markdown' } = {}) {
    return this.#run(async () => {
      if (typeof destination !== 'string' || !path.isAbsolute(destination) ||
          !['markdown', 'text'].includes(format))
        fail('INVALID_PATH', 'Choose an explicit absolute output file path and markdown or text format.');
      destination = this.#storage.safePath(path.resolve(destination));
      const relative = path.relative(this.#directory, destination);
      if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)))
        fail('UNSAFE_PATH', 'Export outside the session store to avoid damaging its files.');
      await noSymlinkAncestors(destination);
      const parent = path.dirname(destination);
      if (!(await fs.stat(parent)).isDirectory()) fail('INVALID_PATH', 'Export parent must be an existing local directory.');
      const record = await this.#read(id);
      const display = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
      const lines = [format === 'markdown' ? `# ${record.name.replace(/[\\`*_{}[\]<>()#!|]/g, '\\$&')}` : record.name,
        `Created: ${record.createdAt}`, `Updated: ${record.updatedAt}`, ''];
      for (const message of record.messages) {
        lines.push(format === 'markdown' ? `## ${message.role}` : `${message.role.toUpperCase()}:`, '');
        // Indented code blocks prevent conversation HTML/Markdown from becoming active markup.
        const body = display(message.content) ?? '';
        const tools = message.tool_calls ? `\nTool calls: ${display(message.tool_calls)}` : '';
        const toolId = message.tool_call_id ? `\nTool call id: ${message.tool_call_id}` : '';
        lines.push(...(body + tools + toolId).split('\n').map(line => format === 'markdown' ? `    ${line}` : line), '');
      }
      const text = lines.join('\n');
      if (Buffer.byteLength(text) > this.#limits.maxSessionBytes * 2)
        fail('LIMIT', 'Rendered export is too large.');
      const temporary = path.join(parent, `.st-export-${randomUUID()}.tmp`);
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        try {
          if (this.#storage.windows) await this.#storage.protect(temporary);
          else await handle.chmod(0o600);
          await handle.writeFile(text, 'utf8'); await handle.sync();
        }
        finally { await handle.close(); }
        // link() is atomic no-clobber, including an existing file or symlink destination.
        await this.#storage.noClobber(temporary, destination);
        if (this.#storage.windows) await this.#storage.protect(destination);
        await fs.unlink(temporary);
        await this.#syncDirectory(parent);
      } finally { await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
      return { path: destination, format, bytes: Buffer.byteLength(text) };
    });
  }
}
