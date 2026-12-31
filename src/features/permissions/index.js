import { constants as C } from 'node:fs';
import { open, lstat, mkdir, chmod, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const FILTERS = new Set('head tail grep wc sort uniq cut tr jq column less more nl'.split(' '));
const NEVER = new Set(('sh bash zsh dash fish sudo su doas eval exec env xargs nohup time watch timeout ' +
  'python python3 node deno bun perl ruby php lua curl wget rm rmdir dd mkfs shred chmod chown chgrp ' +
  'ssh scp sftp rsync nc ncat netcat socat kill pkill killall reboot shutdown systemctl crontab').split(' '));
const MAX_BYTES = 256 * 1024, MAX_RULES = 200;
const queues = new Map();
const empty = () => ({ version: 1, workspaces: Object.create(null) });
const copy = value => structuredClone(value);
const blocked = p => !p || p.root === true || p.kind === 'plan' || p.kind === 'registry';

// This is a shell lexer, not an evaluator. Expansions and file writes can only
// receive exact rules; quoting and separators must still be understood here.
export function analyzeCommand(command) {
  command = String(command ?? '');
  const tokens = [];
  let word = '', started = false, quote = '', complex = false;
  const flush = () => {
    if (started) tokens.push({ word });
    word = ''; started = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i], next = command[i + 1];
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
      continue;
    }
    if (c === '\\') {
      if (next === undefined) { complex = true; continue; }
      if (quote === '"' && !['$', '`', '"', '\\', '\n'].includes(next)) { word += c; continue; }
      else { i++; if (next !== '\n') { word += next; started = true; } continue; }
    }
    if (c === '`' || c === '$' && next === '(') complex = true;
    if (quote === '"') {
      if (c === '"') quote = '';
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (c === '#' && !started) {
      while (i < command.length && command[i] !== '\n') i++;
      if (i < command.length) { flush(); tokens.push({ op: '\n' }); }
      continue;
    }
    if ((c === '<' || c === '>') && next === '(') complex = true;
    if (c === '>' || c === '<' || c === '&' && next === '>') {
      // A bare numeric word immediately before a redirect is its fd, not a head.
      if (started && /^\d+$/.test(word)) { word = ''; started = false; }
      flush();
      let op = c;
      if (c === '&') { op += command[++i]; if (command[i + 1] === '>') op += command[++i]; }
      else if (next === c || next === '&' || next === '|') op += command[++i];
      if (op.startsWith('<<')) complex = true;
      tokens.push({ redirect: op });
      continue;
    }
    if (';&|\n'.includes(c)) {
      flush();
      let op = c;
      if ((c === '&' || c === '|') && next === c) op += command[++i];
      tokens.push({ op });
      continue;
    }
    if (/\s/.test(c)) { flush(); continue; }
    started = true; word += c;
  }
  flush();
  if (quote) complex = true;
  const heads = [], main = new Set();
  let afterPipe = false, found = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.op) { afterPipe = t.op === '|'; found = false; continue; }
    if (t.redirect) {
      const target = tokens[i + 1]?.word;
      if (t.redirect.includes('>') &&
          !(t.redirect.endsWith('&') && /^\d+$/.test(target ?? '')) &&
          target !== '/dev/null') complex = true;
      if (target !== undefined) i++;
      else complex = true;
      continue;
    }
    if (found || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.word)) continue;
    const head = t.word.split('/').pop();
    if (!head) { complex = true; continue; }
    heads.push(head);
    if (!afterPipe || !FILTERS.has(head)) main.add(head);
    found = true;
  }
  return { heads, mainHeads: [...main], complex };
}

export function scopeFor(proposal) {
  if (blocked(proposal)) return null;
  if (proposal.kind === 'mcp') return {
    type: 'tool', value: `${proposal.serverId}:${proposal.tool}`,
    label: `${proposal.serverId}: ${proposal.tool}`,
  };
  const { command } = proposal;
  if (typeof command !== 'string') return null;
  const { mainHeads, complex } = analyzeCommand(command);
  if (!complex && mainHeads.length && mainHeads.every(h => !NEVER.has(h))) {
    if (mainHeads.length === 1) return {
      type: 'prefix', value: mainHeads[0], label: `\`${mainHeads[0]}\` commands`,
    };
    if (mainHeads.length <= 4) {
      const value = [...mainHeads].sort();
      return { type: 'set', value, label: `these commands (${value.map(h => `\`${h}\``).join(', ')})` };
    }
  }
  return { type: 'exact', value: command, label: 'this exact command' };
}

export function matches(rule, proposal) {
  if (blocked(proposal) || !rule) return false;
  if (proposal.kind === 'mcp') {
    return rule.type === 'tool' && rule.value === `${proposal.serverId}:${proposal.tool}`;
  }
  if (typeof proposal.command !== 'string') return false;
  if (rule.type === 'exact') return rule.value === proposal.command;
  if (rule.type !== 'prefix' && rule.type !== 'set') return false;
  const { mainHeads, complex } = analyzeCommand(proposal.command);
  if (complex || !mainHeads.length) return false;
  if (rule.type === 'prefix') return mainHeads.length === 1 && mainHeads[0] === rule.value;
  return Array.isArray(rule.value) && mainHeads.every(h => rule.value.includes(h));
}

function validScope(rule) {
  return rule && typeof rule.label === 'string' &&
    (['exact', 'prefix', 'tool'].includes(rule.type) && typeof rule.value === 'string' ||
     rule.type === 'set' && Array.isArray(rule.value) && rule.value.length > 0 &&
       rule.value.length <= 4 && rule.value.every(v => typeof v === 'string' && v.length > 0));
}
function validate(data) {
  if (!data || data.version !== 1 || !data.workspaces ||
      typeof data.workspaces !== 'object' || Array.isArray(data.workspaces)) throw Error('invalid format');
  const state = empty();
  for (const [workspace, rules] of Object.entries(data.workspaces)) {
    if (resolve(workspace) !== workspace || !Array.isArray(rules) || rules.length > MAX_RULES ||
        rules.some(r => !validScope(r) || typeof r.added !== 'string' || !Number.isFinite(Date.parse(r.added)))) {
      throw Error('invalid workspace rules');
    }
    state.workspaces[workspace] = rules.map(({ type, value, label, added }) => ({ type, value, label, added }));
  }
  return state;
}

export class PermissionStore {
  constructor(path = join(homedir(), '.st-cli', 'permissions.json')) {
    this.path = resolve(path);
    this.warning = null;
    this._state = empty();
  }
  _queue(action) {
    const next = (queues.get(this.path) ?? Promise.resolve()).then(action);
    const settled = next.catch(() => {});
    queues.set(this.path, settled);
    settled.then(() => { if (queues.get(this.path) === settled) queues.delete(this.path); });
    return next;
  }
  async _read() {
    this._state = empty(); this.warning = null;
    let file;
    try {
      const stat = await lstat(this.path);
      if (stat.isSymbolicLink() || !stat.isFile()) throw Error('not a regular file (symlinks are refused)');
      if (process.platform !== 'win32' && stat.mode & 0o077) throw Error('group/world permissions are not private (expected 0600)');
      file = await open(this.path, C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0));
      const opened = await file.stat();
      if (!opened.isFile() || process.platform !== 'win32' && opened.mode & 0o077) throw Error('unsafe file permissions');
      if (opened.size > MAX_BYTES) throw Error('file exceeds 256 KiB limit');
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await file.read(buffer, size, buffer.length - size, null);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > MAX_BYTES) throw Error('file exceeds 256 KiB limit');
      this._state = validate(JSON.parse(buffer.subarray(0, size).toString('utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') this.warning = `Permission rules ignored: ${error.message}`;
    } finally { await file?.close().catch(() => {}); }
    return copy(this._state);
  }
  async _write(state) {
    const text = JSON.stringify(state, null, 2) + '\n';
    if (Buffer.byteLength(text) > MAX_BYTES) throw Error('Permission rules exceed 256 KiB limit');
    const dir = dirname(this.path);
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    if (created && process.platform !== 'win32') await chmod(dir, 0o700);
    // Never follow or replace a symlink supplied as the rules file.
    try {
      if ((await lstat(this.path)).isSymbolicLink()) throw Error('Refusing permission rules symlink');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const temp = join(dir, `.${basename(this.path)}.${randomUUID()}.tmp`);
    let file;
    try {
      file = await open(temp, 'wx', 0o600);
      if (process.platform !== 'win32') await file.chmod(0o600);
      await file.writeFile(text);
      await file.sync();
      await file.close(); file = null;
      await rename(temp, this.path);
      this._state = state;
      this.warning = null;
    } finally {
      await file?.close().catch(() => {});
      await unlink(temp).catch(() => {});
    }
  }
  async load() { return this._queue(() => this._read()); }
  async allows(workspace, proposal) {
    const rules = await this.list(workspace);
    return rules.find(rule => matches(rule, proposal)) ?? null;
  }
  async remember(workspace, scope) {
    if (!validScope(scope)) throw Error('Invalid permission scope');
    const saved = copy(scope), key = resolve(workspace);
    if (saved.type === 'set') saved.value = [...new Set(saved.value)].sort();
    return this._queue(async () => {
      await this._read();
      const state = copy(this._state);
      const rules = state.workspaces[key] ??= [];
      const previous = rules.find(r => r.type === saved.type && JSON.stringify(r.value) === JSON.stringify(saved.value));
      if (previous) return copy(previous);
      if (rules.length >= MAX_RULES) throw Error('Permission rules exceed 200 rules per workspace');
      const rule = { type: saved.type, value: saved.value, label: saved.label, added: new Date().toISOString() };
      rules.push(rule);
      await this._write(state);
      return copy(rule);
    });
  }
  async list(workspace) {
    return this._queue(async () => {
      await this._read();
      return copy(workspace === undefined ? this._state.workspaces : this._state.workspaces[resolve(workspace)] ?? []);
    });
  }
  // Indices are zero-based. With no workspace, clear every workspace.
  async clear(workspace, index) {
    return this._queue(async () => {
      await this._read();
      const state = copy(this._state);
      if (workspace === undefined) state.workspaces = Object.create(null);
      else {
        const key = resolve(workspace);
        if (index === undefined) delete state.workspaces[key];
        else {
          if (!Number.isInteger(index) || index < 0) throw Error('Invalid permission rule index');
          state.workspaces[key]?.splice(index, 1);
          if (!state.workspaces[key]?.length) delete state.workspaces[key];
        }
      }
      await this._write(state);
    });
  }
}
