import { boundedConfirmation } from './confirmation.js';
import { terminateChild } from './lifecycle.js';
import { prepareWindowsCleanup } from './windows-cleanup.js';
import { spawn } from 'node:child_process';
import { fail, object, validateId, validateServer } from './registry.js';

const defaults = Object.freeze({ timeoutMs: 30000, maxFrameBytes: 1024 * 1024,
  maxOutputBytes: 16 * 1024 * 1024, maxPending: 32, maxTools: 128, maxPages: 16,
  maxUnknownResponses: 32, killGraceMs: 300, exitWaitMs: 1000 });
export function limitsFor(overrides) {
  if (!object(overrides) || Object.keys(overrides).some(k => !Object.hasOwn(defaults, k)))
    throw fail('CONFIG', 'Unknown client limit');
  const limits = { ...defaults, ...overrides };
  for (const [key, value] of Object.entries(limits))
    if (!Number.isSafeInteger(value) || value < 1 || value > defaults[key] * 4)
      throw fail('CONFIG', `Invalid client limit: ${key}`);
  return limits;
}
// Shared protocol validation for both local and HTTP peers.
export function addTools(tools, result, limits) {
  if (!object(result) || !Array.isArray(result.tools)) throw fail('PROTOCOL', 'Invalid tools/list result');
  for (const tool of result.tools) {
    if (!object(tool) || typeof tool.name !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(tool.name) ||
        !object(tool.inputSchema) || tool.inputSchema.type !== 'object' ||
        (tool.description !== undefined && typeof tool.description !== 'string') || tools.has(tool.name))
      throw fail('PROTOCOL', 'Invalid or duplicate tool definition');
    tools.set(tool.name, tool);
    if (tools.size > limits.maxTools) throw fail('TOOL_LIMIT', 'MCP tool limit exceeded');
  }
}
export function planGate(check) {
  let mode;
  try { mode = check(); } catch { throw fail('PLAN', 'Plan-mode gate failed closed'); }
  if (mode && typeof mode.then === 'function') Promise.resolve(mode).catch(() => {});
  if (mode !== false) throw fail('PLAN', 'MCP tools/call is disabled in plan mode');
}
export function toolArguments(tools, name, args, limits) {
  if (!tools.has(name) || !object(args)) throw fail('TOOL', 'Unknown tool or invalid arguments');
  let snapshot;
  try { snapshot = JSON.parse(JSON.stringify(args)); }
  catch { throw fail('TOOL', 'Tool arguments must be JSON'); }
  // Models send null for omitted optional fields; MCP servers reject
  // null where the schema says number/string. Drop null-valued keys.
  for (const key of Object.keys(snapshot))
    if (snapshot[key] === null) delete snapshot[key];
  if (Buffer.byteLength(JSON.stringify(snapshot)) > limits.maxFrameBytes / 2) throw fail('FRAME_LIMIT', 'Tool arguments exceed limit');
  return snapshot;
}
export function callResult(result) {
  if (!object(result) || !Array.isArray(result.content) || (result.isError !== undefined && typeof result.isError !== 'boolean'))
    throw fail('PROTOCOL', 'Invalid tools/call result');
  return result;
}
// No parent secrets or runtime injection variables are inherited.
function environment(extra) {
  const env = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LANG', 'TERM'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
}
export class McpClient {
  #id; #server; #limits; #confirm; #approve; #plan; #child; #exit;
  #state = 'new'; #pending = new Map(); #seq = 0; #buffer = Buffer.alloc(0);
  #output = 0; #unknown = 0; #closing; #windowsCleanup; #allowWindows; #cleanupError; #tools = new Map();
  constructor({ id, server, confirmLaunch, approve, isPlanMode = () => false, limits = {}, allowUntestedWindows = false }) {
    if (typeof allowUntestedWindows !== 'boolean') throw fail('CONFIG', 'allowUntestedWindows must be boolean');
    this.#allowWindows = allowUntestedWindows;
    this.#id = validateId(id); this.#server = validateServer(server);
    this.#limits = limitsFor(limits); this.#confirm = confirmLaunch;
    this.#approve = approve; this.#plan = isPlanMode;
    if (typeof isPlanMode !== 'function') throw fail('CONFIG', 'isPlanMode must be a function');
  }
  get state() { return this.#state; }
  get pid() { return this.#child?.pid; }
  get cleanupError() { return this.#cleanupError; }
  #options(signal) { return { signal, timeoutMs: this.#limits.timeoutMs }; }
  async connect({ signal } = {}) {
    if (this.#state !== 'new') throw fail('STATE', 'Client can only connect once');
    this.#state = 'confirming';
    try {
      this.#windowsCleanup = await prepareWindowsCleanup({ enabled: this.#allowWindows });
      if (this.#server.enabled === false) throw fail('DISABLED', 'Server is disabled');
      if (typeof this.#confirm !== 'function' || await boundedConfirmation((scopeSignal, deadline) => this.#confirm({
        id: this.#id, server: structuredClone(this.#server), signal: scopeSignal, deadline, warning: 'Launching a server executes arbitrary local code'
      }), this.#options(signal)) !== true) throw fail('DENIED', 'Server launch was not confirmed');
      if (signal?.aborted) throw fail('CANCELLED', 'Operation cancelled');
      if (this.#state !== 'confirming') throw fail('CLOSED', 'Client is closed');
      this.#state = 'initializing';
      this.#child = spawn(this.#server.command, this.#server.args, {
        shell: false, cwd: this.#server.cwd, env: environment(this.#server.env),
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32'
      });
      this.#exit = new Promise(resolve => {
        this.#child.once('exit', resolve);
        this.#child.once('error', resolve);
      });
      this.#child.on('error', () => this.#fatal(fail('SPAWN', 'Cannot start MCP server')));
      this.#child.on('exit', () => this.#fatal(fail('EXIT', 'MCP server exited')));
      this.#child.stdin.on('error', () => this.#fatal(fail('IO', 'MCP input failed')));
      this.#child.stdout.on('data', chunk => this.#receive(chunk));
      this.#child.stderr.on('data', chunk => this.#count(chunk.length));
      this.#child.stdout.on('end', () => this.#fatal(fail('EOF', 'MCP output closed')));
      this.#child.stdout.on('error', () => this.#fatal(fail('IO', 'MCP output failed')));
      this.#child.stderr.on('error', () => this.#fatal(fail('IO', 'MCP diagnostics failed')));
      const result = await this.#request('initialize', {
        protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'st-cli', version: '1.5.21-dev' }
      }, signal);
      if (!object(result) || result.protocolVersion !== '2024-11-05' || !object(result.capabilities) ||
          !object(result.serverInfo) || typeof result.serverInfo.name !== 'string' || typeof result.serverInfo.version !== 'string')
        throw fail('PROTOCOL', 'Invalid or unsupported initialize result');
      this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      this.#state = 'ready';
      return this;
    } catch (e) { await this.close(); throw e; }
  }
  #count(bytes) {
    this.#output += bytes;
    if (this.#output > this.#limits.maxOutputBytes) { this.#fatal(fail('OUTPUT_LIMIT', 'MCP output limit exceeded')); return false; }
    return true;
  }
  #receive(chunk) {
    if (!this.#count(chunk.length) || this.#state === 'closed') return;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      const pos = this.#buffer.indexOf(10);
      if (pos < 0) {
        if (this.#buffer.length > this.#limits.maxFrameBytes) this.#fatal(fail('FRAME_LIMIT', 'MCP frame limit exceeded'));
        return;
      }
      if (pos > this.#limits.maxFrameBytes) { this.#fatal(fail('FRAME_LIMIT', 'MCP frame limit exceeded')); return; }
      const line = this.#buffer.subarray(0, pos);
      this.#buffer = this.#buffer.subarray(pos + 1);
      try { this.#message(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line))); }
      catch { this.#fatal(fail('PROTOCOL', 'Malformed MCP JSON-RPC frame')); return; }
      if (this.#state === 'closed') return;
    }
  }
  #message(msg) {
    if (!object(msg) || msg.jsonrpc !== '2.0') throw fail('PROTOCOL', 'Invalid JSON-RPC');
    if (Object.hasOwn(msg, 'method')) {
      if (typeof msg.method !== 'string' || Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) throw fail('PROTOCOL', 'Invalid server message');
      if (Object.hasOwn(msg, 'id')) {
        if (!(typeof msg.id === 'string' || Number.isSafeInteger(msg.id))) throw fail('PROTOCOL', 'Invalid server id');
        this.#send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Client method unsupported' } });
      }
      return;
    }
    if (!Number.isSafeInteger(msg.id) || Object.hasOwn(msg, 'result') === Object.hasOwn(msg, 'error'))
      throw fail('PROTOCOL', 'Invalid response');
    if (Object.hasOwn(msg, 'error') && (!object(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string'))
      throw fail('PROTOCOL', 'Invalid error response');
    const entry = this.#pending.get(msg.id);
    if (!entry) {
      if (++this.#unknown > this.#limits.maxUnknownResponses) throw fail('PROTOCOL', 'Too many unknown response ids');
      return;
    }
    if (Object.hasOwn(msg, 'error')) entry.reject(fail('REMOTE', `MCP request failed (code ${msg.error.code})`));
    else entry.resolve(msg.result);
  }
  #send(message) {
    const line = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(line) > this.#limits.maxFrameBytes) throw fail('FRAME_LIMIT', 'MCP outgoing frame limit exceeded');
    if (!this.#child || this.#child.stdin.destroyed || this.#state === 'closed') throw fail('CLOSED', 'Client is closed');
    this.#child.stdin.write(line);
  }
  #request(method, params, signal) {
    if (this.#pending.size >= this.#limits.maxPending) return Promise.reject(fail('PENDING_LIMIT', 'Too many pending MCP requests'));
    if (signal?.aborted) return Promise.reject(fail('CANCELLED', 'Operation cancelled'));
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      let timer;
      const finish = (fn, value) => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#pending.delete(id); fn(value); };
      const abort = () => {
        // Cancellation terminates the whole session: no lingering untrusted operation.
        try { this.#send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Cancelled' } }); } catch {}
        this.#fatal(fail('CANCELLED', 'MCP request cancelled'));
      };
      this.#pending.set(id, { resolve: v => finish(resolve, v), reject: e => finish(reject, e) });
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => this.#fatal(fail('TIMEOUT', 'MCP request timed out')), this.#limits.timeoutMs);
      try { this.#send({ jsonrpc: '2.0', id, method, params }); }
      catch (e) { finish(reject, e); }
    }).catch(async error => {
      if (this.#state === 'closed') await this.close();
      throw error;
    });
  }
  #ready() { if (this.#state !== 'ready') throw fail('STATE', 'MCP client is not ready'); }
  async listTools({ signal } = {}) {
    this.#ready();
    const tools = new Map(), cursors = new Set();
    let cursor;
    for (let page = 0; page < this.#limits.maxPages; page++) {
      const result = await this.#request('tools/list', cursor === undefined ? {} : { cursor }, signal);
      addTools(tools, result, this.#limits);
      if (result.nextCursor === undefined) { this.#tools = tools; return structuredClone([...tools.values()]); }
      if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor))
        throw fail('PROTOCOL', 'Invalid or repeated tools cursor');
      cursor = result.nextCursor; cursors.add(cursor);
    }
    throw fail('TOOL_LIMIT', 'MCP tools page limit exceeded');
  }
  #planGate() {
    planGate(this.#plan);
  }
  async callTool(name, args = {}, { signal } = {}) {
    this.#planGate(); // Always before the approval callback, including unknown tools.
    this.#ready();
    const snapshot = toolArguments(this.#tools, name, args, this.#limits);
    if (typeof this.#approve !== 'function' || await boundedConfirmation((scopeSignal, deadline) => this.#approve({
      serverId: this.#id, name, arguments: structuredClone(snapshot), signal: scopeSignal, deadline
    }), this.#options(signal)) !== true) throw fail('DENIED', 'Tool call was not approved');
    this.#planGate(); this.#ready();
    if (signal?.aborted) throw fail('CANCELLED', 'Operation cancelled');
    const result = await this.#request('tools/call', { name, arguments: snapshot }, signal);
    return callResult(result);
  }
  #fatal(error) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    for (const entry of this.#pending.values()) entry.reject(error);
    void this.close();
  }
  close() {
    if (this.#closing) return this.#closing;
    this.#state = 'closed';
    for (const entry of this.#pending.values()) entry.reject(fail('CLOSED', 'MCP client closed'));
    this.#closing = (async () => {
      const child = this.#child;
      if (!child) return;
      const kill = signal => {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      };
      this.#cleanupError = await terminateChild({
        child, exit: this.#exit, kill, windowsCleanup: this.#windowsCleanup,
        killGraceMs: this.#limits.killGraceMs, exitWaitMs: this.#limits.exitWaitMs
      });
      this.#buffer = Buffer.alloc(0); this.#tools.clear();
    })();
    return this.#closing;
  }
}
// Construct enabled client handles only; the TUI runtime starts them after its
// first frame. Standalone callers choose their own launch-authorization callback.
export async function loadMcpClients(registry, options = {}) {
  const { servers } = await registry.load();
  const enabled = Object.entries(servers).filter(([, s]) => s.enabled !== false);
  // HTTP reuses this module's validators; defer loading it to avoid an import cycle.
  const HttpClient = enabled.some(([, s]) => s.transport === 'http')
    ? (await import('./http-client.js')).McpHttpClient : undefined;
  return new Map(enabled.map(([id, server]) =>
    [id, new (server.transport === 'http' ? HttpClient : McpClient)({ ...options, id, server })]));
}
