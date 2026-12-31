import { boundedConfirmation } from './confirmation.js';
import { McpError, fail, object, validateId, validateServer } from './registry.js';
import { limitsFor, addTools, planGate, toolArguments, callResult } from './client.js';

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
export class McpHttpClient {
  #id; #server; #limits; #confirm; #approve; #plan; #fetch;
  #state = 'new'; #seq = 0; #session; #version; #output = 0; #unknown = 0;
  #pending = new Set(); #tools = new Map(); #closing; #lifetime = new AbortController();
  constructor({ id, server, confirmLaunch, approve, isPlanMode = () => false, limits = {},
    allowUntestedWindows = false, fetchFn = globalThis.fetch }) {
    if (typeof allowUntestedWindows !== 'boolean') throw fail('CONFIG', 'allowUntestedWindows must be boolean');
    this.#id = validateId(id); this.#server = validateServer(server);
    if (this.#server.transport !== 'http') throw fail('CONFIG', 'Expected http transport');
    if (typeof isPlanMode !== 'function' || typeof fetchFn !== 'function') throw fail('CONFIG', 'Invalid HTTP client callback');
    this.#limits = limitsFor(limits); this.#confirm = confirmLaunch;
    this.#approve = approve; this.#plan = isPlanMode; this.#fetch = fetchFn;
  }
  get state() { return this.#state; }
  get pid() { return undefined; }
  get cleanupError() { return undefined; }
  #options(signal) {
    return { signal: signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal,
      timeoutMs: this.#limits.timeoutMs };
  }
  async #confirmation(action, signal) {
    try { return await boundedConfirmation(action, this.#options(signal)); }
    catch (error) {
      if (this.#state === 'closed' && !signal?.aborted && error.code === 'CANCELLED')
        throw fail('CLOSED', 'MCP client closed');
      throw error;
    }
  }
  #headers() {
    const headers = new Headers(this.#server.headers);
    headers.set('Accept', 'application/json, text/event-stream');
    headers.set('Content-Type', 'application/json');
    // Config cannot override protocol/session state.
    headers.delete('Mcp-Session-Id'); headers.delete('MCP-Protocol-Version');
    if (this.#session) headers.set('Mcp-Session-Id', this.#session);
    if (this.#version) headers.set('MCP-Protocol-Version', this.#version);
    return headers;
  }
  async connect({ signal } = {}) {
    if (this.#state !== 'new') throw fail('STATE', 'Client can only connect once');
    this.#state = 'confirming';
    try {
      if (this.#server.enabled === false) throw fail('DISABLED', 'Server is disabled');
      if (typeof this.#confirm !== 'function' || await this.#confirmation((scopeSignal, deadline) => this.#confirm({
        id: this.#id, server: structuredClone(this.#server), signal: scopeSignal, deadline,
        warning: 'Connecting sends data to a remote MCP server'
      }), signal) !== true) throw fail('DENIED', 'Server connection was not confirmed');
      if (signal?.aborted) throw fail('CANCELLED', 'Operation cancelled');
      if (this.#state !== 'confirming') throw fail('CLOSED', 'Client is closed');
      this.#state = 'initializing';
      const result = await this.#request('initialize', {
        protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'st-cli', version: '1.5.21-dev' }
      }, signal);
      if (!object(result) || !versions.has(result.protocolVersion) || !object(result.capabilities) ||
          !object(result.serverInfo) || typeof result.serverInfo.name !== 'string' || typeof result.serverInfo.version !== 'string')
        throw fail('PROTOCOL', 'Invalid or unsupported initialize result');
      this.#version = result.protocolVersion;
      await this.#request('notifications/initialized', undefined, signal, true);
      if (this.#state === 'closed') throw fail('CLOSED', 'Client is closed');
      this.#state = 'ready';
      return this;
    } catch (error) { await this.close(); throw error; }
  }
  #message(msg, id) {
    if (!object(msg) || msg.jsonrpc !== '2.0') throw fail('PROTOCOL', 'Invalid JSON-RPC');
    if (Object.hasOwn(msg, 'method')) {
      if (typeof msg.method !== 'string' || Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error'))
        throw fail('PROTOCOL', 'Invalid server message');
      return;
    }
    if (!Number.isSafeInteger(msg.id) || Object.hasOwn(msg, 'result') === Object.hasOwn(msg, 'error'))
      throw fail('PROTOCOL', 'Invalid response');
    if (Object.hasOwn(msg, 'error') && (!object(msg.error) || !Number.isInteger(msg.error.code) || typeof msg.error.message !== 'string'))
      throw fail('PROTOCOL', 'Invalid error response');
    if (msg.id !== id) {
      if (++this.#unknown > this.#limits.maxUnknownResponses) throw fail('PROTOCOL', 'Too many unknown response ids');
      return;
    }
    if (Object.hasOwn(msg, 'error')) throw fail('REMOTE', `MCP request failed (code ${msg.error.code})`);
    return { result: msg.result };
  }
  #json(text, id) {
    let msg;
    try { msg = JSON.parse(text); } catch { throw fail('PROTOCOL', 'Malformed MCP JSON-RPC frame'); }
    return this.#message(msg, id);
  }
  async #read(response, id, notification) {
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const sse = type === 'text/event-stream';
    if (!notification && !sse && type !== 'application/json') {
      void response.body?.cancel().catch(() => {});
      throw fail('PROTOCOL', 'Unsupported MCP response content type');
    }
    if (!response.body) {
      if (notification) return;
      throw fail('PROTOCOL', 'Missing MCP response');
    }
    const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '', data = [], frameBytes = 0, jsonBytes = 0;
    const frame = () => {
      const text = data.join('\n'); data = []; frameBytes = 0;
      return text ? this.#json(text, id) : undefined;
    };
    const line = text => {
      if (text === '') return frame();
      frameBytes += Buffer.byteLength(text);
      if (frameBytes > this.#limits.maxFrameBytes) throw fail('FRAME_LIMIT', 'MCP frame limit exceeded');
      if (text.startsWith('data:')) data.push(text.slice(5).replace(/^ /, ''));
    };
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) {
          this.#output += value.byteLength; jsonBytes += value.byteLength;
          if (this.#output > this.#limits.maxOutputBytes) throw fail('OUTPUT_LIMIT', 'MCP output limit exceeded');
          if (!sse && jsonBytes > this.#limits.maxFrameBytes) throw fail('FRAME_LIMIT', 'MCP frame limit exceeded');
        }
        if (!notification) {
          try { buffer += decoder.decode(value, { stream: !done }); }
          catch { throw fail('PROTOCOL', 'Malformed MCP UTF-8 response'); }
          if (sse) {
            // Retain a trailing CR until the next chunk in case it begins with LF.
            for (;;) {
              const match = /[\r\n]/.exec(buffer);
              if (!match || (!done && match[0] === '\r' && match.index === buffer.length - 1)) break;
              const end = match.index, width = buffer.slice(end, end + 2) === '\r\n' ? 2 : 1;
              const found = line(buffer.slice(0, end)); buffer = buffer.slice(end + width);
              if (found) return found.result;
            }
            if (frameBytes + Buffer.byteLength(buffer) > this.#limits.maxFrameBytes)
              throw fail('FRAME_LIMIT', 'MCP frame limit exceeded');
          }
        }
        if (done) break;
      }
      if (notification) return;
      const found = sse ? (buffer ? line(buffer) : undefined) || frame() : this.#json(buffer, id);
      if (!found) throw fail('PROTOCOL', 'Missing matching MCP response');
      return found.result;
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
  async #request(method, params, signal, notification = false) {
    if (this.#state === 'closed') throw fail('CLOSED', 'Client is closed');
    if (signal?.aborted) throw fail('CANCELLED', 'Operation cancelled');
    if (this.#pending.size >= this.#limits.maxPending) throw fail('PENDING_LIMIT', 'Too many pending MCP requests');
    const id = notification ? undefined : ++this.#seq;
    const body = JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, ...(params === undefined ? {} : { params }) });
    if (Buffer.byteLength(body) > this.#limits.maxFrameBytes) throw fail('FRAME_LIMIT', 'MCP outgoing frame limit exceeded');
    const controller = new AbortController();
    let reject, timer;
    const interrupted = new Promise((_, no) => { reject = no; });
    const entry = { controller, reject };
    const abort = () => this.#fatal(fail('CANCELLED', 'MCP request cancelled'));
    this.#pending.add(entry); signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => this.#fatal(fail('TIMEOUT', 'MCP request timed out')), this.#limits.timeoutMs);
    const work = async () => {
      const response = await this.#fetch(this.#server.url, {
        method: 'POST', headers: this.#headers(), body, signal: controller.signal, redirect: 'error'
      });
      if (controller.signal.aborted) throw fail('CLOSED', 'Client is closed');
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw fail(`HTTP_${response.status}`, `MCP connection failed (${response.status})`);
      }
      if (notification && response.status !== 200 && response.status !== 202)
        throw fail('PROTOCOL', 'Invalid initialized notification status');
      if (method === 'initialize') {
        const session = response.headers.get('Mcp-Session-Id');
        if (session !== null) {
          if (!/^[\x21-\x7e]{1,1024}$/.test(session)) throw fail('PROTOCOL', 'Invalid MCP session id');
          this.#session = session;
        }
      }
      return this.#read(response, id, notification);
    };
    try { return await Promise.race([work(), interrupted]); }
    catch (error) {
      const safe = error instanceof McpError ? error : fail('IO', 'MCP HTTP request failed');
      if (safe.code !== 'REMOTE') this.#fatal(safe);
      throw safe;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#pending.delete(entry); }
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
  async callTool(name, args = {}, { signal } = {}) {
    planGate(this.#plan); this.#ready();
    const snapshot = toolArguments(this.#tools, name, args, this.#limits);
    if (typeof this.#approve !== 'function' || await this.#confirmation((scopeSignal, deadline) => this.#approve({
      serverId: this.#id, name, arguments: structuredClone(snapshot), signal: scopeSignal, deadline
    }), signal) !== true) throw fail('DENIED', 'Tool call was not approved');
    planGate(this.#plan); this.#ready();
    if (signal?.aborted) throw fail('CANCELLED', 'Operation cancelled');
    return callResult(await this.#request('tools/call', { name, arguments: snapshot }, signal));
  }
  #fatal(error) {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    for (const entry of this.#pending) { entry.reject(error); entry.controller.abort(); }
    void this.close();
  }
  close() {
    if (this.#closing) return this.#closing;
    this.#state = 'closed'; this.#lifetime.abort();
    for (const entry of this.#pending) { entry.reject(fail('CLOSED', 'MCP client closed')); entry.controller.abort(); }
    this.#tools.clear();
    this.#closing = (async () => {
      if (!this.#session) return;
      const controller = new AbortController();
      let timer;
      // Even an injected fetch that ignores abort cannot hold shutdown open.
      try {
        await Promise.race([
          Promise.resolve().then(() => this.#fetch(this.#server.url, {
            method: 'DELETE', headers: this.#headers(), signal: controller.signal, redirect: 'error'
          })).then(response => { void response.body?.cancel().catch(() => {}); }),
          new Promise(resolve => { timer = setTimeout(resolve, Math.min(this.#limits.timeoutMs, 1000)); })
        ]);
      } catch {} finally { clearTimeout(timer); controller.abort(); }
    })();
    return this.#closing;
  }
}
