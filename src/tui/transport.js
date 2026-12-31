import { commandTool, redact, normalizeContent, stripBanner, BROWSER_UA, friendlyHttp, sanitizeToolCalls, providerChain, chatBody, baseUrlOf, apiTimeoutMs, parseRetryAfter, isRetryableError, retryDelayMs, sleepAbortable } from '../provider.js';
import { knownModelsFor } from '../features/providers/presets.js';

const MAX_BYTES = 2_000_000;
class TransportError extends Error {
  constructor(message, code, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}
const fail = (message, code = 'INVALID_RESPONSE') => { throw new TransportError(message, code); };
const parse = text => {
  try { return JSON.parse(text); } catch { fail('Provider did not return valid JSON'); }
};

// Buffer only a possible secret prefix. Never emit a credential one piece at a
// time, including when the provider stops halfway through echoing a credential.
function textSink(config, onDelta) {
  const secrets = [...new Set([config.apiKey, config.telegram?.token].filter(x => typeof x === 'string' && x))]
    .sort((a, b) => b.length - a.length);
  let pending = '';
  return (text = '', final = false) => {
    pending += text;
    if (!secrets.length) {
      if (pending && onDelta) onDelta(pending);
      pending = '';
      return;
    }
    if (final) {
      // A held secret prefix at end-of-stream is hidden, never emitted raw.
      const held = secrets.some(secret => secret.length > pending.length && secret.startsWith(pending)) && pending;
      const safe = held ? '[REDACTED]' : redact(pending, secrets);
      pending = '';
      if (safe && onDelta) onDelta(safe);
      return;
    }
    // Hold back only the longest suffix that could still grow into a secret
    // (including a complete shorter secret that prefixes a longer one);
    // everything before it is safe to redact and emit now. This is O(chunk)
    // where the old char-by-char sink was O(chunk^2) on JSON-fallback bodies.
    let hold = 0;
    const maxHold = Math.min(pending.length, Math.max(...secrets.map(x => x.length)) - 1);
    for (let k = maxHold; k > 0; k--) {
      const suffix = pending.slice(-k);
      if (secrets.some(secret => secret.length > k && secret.startsWith(suffix))) { hold = k; break; }
    }
    // Whole pending is a proper secret prefix: hold all of it.
    if (!hold && secrets.some(secret => secret.length > pending.length && secret.startsWith(pending)))
      hold = pending.length;
    const emitPart = hold ? pending.slice(0, -hold) : pending;
    pending = hold ? pending.slice(-hold) : '';
    if (emitPart && onDelta) onDelta(redact(emitPart, secrets));
  };
}

// One request, never a retry: a completion may already have proposed tools.
// Race both fetch and reads so injected transports cannot ignore cancellation.
async function request(config, path, { signal, fetchFn, body }, consume) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; cancel(); }, apiTimeoutMs(config));
  const check = () => {
    if (controller.signal.aborted)
      fail(timedOut ? 'Provider API timeout' : 'Cancelled', timedOut ? 'TIMEOUT' : 'ABORTED');
  };
  async function bounded(operation) {
    check();
    let abort;
    const interrupted = new Promise((_, reject) => {
      abort = () => reject(new TransportError(timedOut ? 'Provider API timeout' : 'Cancelled', timedOut ? 'TIMEOUT' : 'ABORTED'));
      controller.signal.addEventListener('abort', abort, { once: true });
    });
    try { return await Promise.race([Promise.resolve().then(operation), interrupted]); }
    finally { controller.signal.removeEventListener('abort', abort); }
  }
  let reader;
  try {
    const response = await bounded(() => fetchFn(`${baseUrlOf(config)}${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}), 'User-Agent': BROWSER_UA,
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {})
      },
      signal: controller.signal,
      ...(body ? { body: JSON.stringify(body) } : {})
    }));
    if (!response.ok) {
      // Proxies sometimes put credentials/prompts in error bodies. Don't read them.
      void response.body?.cancel().catch(() => {});
      throw new TransportError(friendlyHttp(response.status, config.name || 'Provider'), 'HTTP_ERROR',
        { status: response.status, retryAfterMs: parseRetryAfter(response.headers?.get?.('retry-after')) });
    }
    if (!response.body?.getReader) fail('Provider response has no body', 'NETWORK');
    reader = response.body.getReader();
    let size = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const read = async () => {
      const { value, done } = await bounded(() => reader.read());
      check();
      try {
        if (done) return { done: true, text: decoder.decode() };
        size += value.byteLength;
        if (size > MAX_BYTES) fail('Provider response too large', 'RESPONSE_TOO_LARGE');
        return { done: false, text: decoder.decode(value, { stream: true }) };
      } catch (e) {
        if (e instanceof TransportError) throw e;
        fail('Provider returned invalid UTF-8'); // malformed data, not a network retry
      }
    };
    const result = await consume(read, response.headers?.get('content-type') || '');
    check();
    return result;
  } catch (error) {
    if (error instanceof TransportError) throw error;
    check();
    // Never echo parser, stream, callback or fetch exception text.
    fail('Provider transport failed or returned malformed data', 'NETWORK');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    if (reader) {
      // A peer's cancel hook may itself hang: cleanup must not defeat timeout.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

async function readJSON(read, initial = '') {
  let text = initial;
  while (true) {
    const part = await read();
    text += part.text;
    if (part.done) return parse(text);
  }
}

function assistant(message, finishReason) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    fail('Provider response has no assistant message');
  }
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls
    : message.function_call ? [{ id: 'call_0', type: 'function', function: message.function_call }] : undefined;
  if (rawCalls && rawCalls.length > 8) fail('Invalid or excessive provider tool calls');
  const calls = sanitizeToolCalls(rawCalls);
  if (['length', 'content_filter'].includes(finishReason) && !calls?.length)
    fail('Provider completion was incomplete or filtered', 'INCOMPLETE_RESPONSE');
  const norm = normalizeContent(message.content);
  const content = stripBanner(norm?.text ?? (typeof message.refusal === 'string' ? message.refusal : null));
  if (!calls?.length && !(typeof content === 'string' && content.trim()))
    fail('Provider returned an empty response', 'EMPTY_RESPONSE');
  return {
    role: 'assistant', content: content || null,
    ...(norm?.reasoning ? { _reasoning: norm.reasoning } : {}),
    ...(calls?.length ? { tool_calls: calls } : {})
  };
}

/**
 * OpenAI-compatible streaming completion. onDelta receives redacted text only.
 * Return value retains raw content/tool arguments for the existing Agent seam.
 * Errors invalidate the turn; callers must not execute accumulated partial tools.
 */
export async function completionStream(config, messages, opts = {}) {
  const chain = providerChain(config);
  let last;
  for (let idx = 0; idx < chain.length; idx++) {
    let emitted = false;
    const wrapped = { ...opts, onDelta: t => { if (t) emitted = true; opts.onDelta?.(t); } };
    for (let attempt = 0; attempt < 4; attempt++) {
      try { return await completionOnce(chain[idx], messages, wrapped); }
      catch (e) {
        last = e;
        // Once answer text reached the user, retrying/falling back would
        // duplicate it; the turn fails instead.
        if (opts.signal?.aborted || e.code === 'ABORTED' || emitted) throw e;
        if (isRetryableError(e) && attempt < 3 && (e.retryAfterMs || 0) <= 30000) {
          await (opts.sleepFn || sleepAbortable)(retryDelayMs(e, attempt), opts.signal);
          continue;
        }
        break;
      }
    }
    if (idx === chain.length - 1) throw last;
  }
  throw last;
}
async function completionOnce(config, messages, { signal, onDelta, onReasoning, onChunk, fetchFn = fetch, tools = [commandTool] } = {}) {
  const emit = textSink(config, onDelta);
  // Reasoning deltas go to their own redacted sink (Ctrl+T view), never into the answer.
  const think = textSink(config, onReasoning);
  const chunk = () => { try { onChunk?.(); } catch { /* display counter only */ } };
  if (!baseUrlOf(config) || !(typeof config.model === 'string' && config.model.trim()))
    fail('Provider baseUrl/model is not configured — /provider দিয়ে provider ঠিক করো', 'CONFIG');
  return request(config, '/chat/completions', {
    signal, fetchFn,
    body: chatBody(config, messages, tools, true)
  }, async (read, contentType) => {
    let buffer = '';
    // Some compatible endpoints ignore stream:true (or omit content-type).
    while (!buffer.trim()) {
      const part = await read();
      buffer += part.text;
      if (part.done) fail('Provider response has no assistant message');
    }
    if (buffer.trimStart().startsWith('{') || (/application\/json/i.test(contentType) && !buffer.trimStart().startsWith('data:'))) {
      const data = await readJSON(read, buffer);
      if (data?.error) {
        const code = data.error?.code;
        const status = typeof code === 'number' ? code
          : { rate_limit_exceeded: 429, insufficient_quota: 402, model_not_found: 404, invalid_api_key: 401 }[code];
        if (status) throw new TransportError(friendlyHttp(status, config.name || 'Provider'), 'HTTP_ERROR', { status });
        fail('Provider returned an error');
      }
      const message = data?.choices?.[0]?.message;
      const result = assistant(message, data?.choices?.[0]?.finish_reason);
      const reasoning = result._reasoning || (typeof message?.reasoning_content === 'string' ? message.reasoning_content : typeof message?.reasoning === 'string' ? message.reasoning : '');
      if (reasoning) { think(reasoning); think('', true); } delete result._reasoning;
      if (result.content) chunk();
      emit(result.content || ''); emit('', true);
      return result;
    }
    let dataLines = [], content = '', finished = false, done = false, sawChoice = false;
    const tools = new Map();
    const event = () => {
      if (!dataLines.length) return;
      const raw = dataLines.join('\n');
      dataLines = [];
      if (raw.trim() === '[DONE]') { done = true; return; }
      const packet = parse(raw);
      if (!packet || packet.error) {
        const code = packet?.error?.code;
        const status = typeof code === 'number' ? code
          : { rate_limit_exceeded: 429, insufficient_quota: 402, model_not_found: 404, invalid_api_key: 401 }[code];
        if (status) throw new TransportError(friendlyHttp(status, config.name || 'Provider'), 'HTTP_ERROR', { status });
        fail('Provider returned an error');
      }
      if (!Array.isArray(packet.choices)) fail('Malformed provider stream event');
      const choice = packet.choices.find(c => c?.index === 0) ??
        (packet.choices.length === 1 && packet.choices[0]?.index == null ? packet.choices[0] : undefined);
      if (!choice) return; // usage-only event or a different choice
      if (finished) fail('Unexpected provider data after completion');
      sawChoice = true;
      const delta = choice.delta;
      if (!delta || typeof delta !== 'object' || Array.isArray(delta)) fail('Malformed provider stream delta');
      const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : '';
      if (reasoning) think(reasoning);
      if (reasoning || delta.content || delta.refusal || delta.tool_calls) chunk();
      if (typeof delta.refusal === 'string' && delta.refusal) { content += delta.refusal; emit(delta.refusal); }
      if (delta.content != null) {
        const dn = normalizeContent(delta.content);
        if (!dn) fail('Malformed provider text delta');
        if (dn.reasoning) think(dn.reasoning);
        content += dn.text;
        emit(dn.text);
      }
      if (delta.tool_calls != null) {
        if (!Array.isArray(delta.tool_calls)) fail('Invalid provider tool calls');
        for (let part of delta.tool_calls) {
          // Some lanes send the index as a numeric string.
          if (part && typeof part.index === 'string' && /^\d+$/.test(part.index)) part = { ...part, index: Number(part.index) };
          if (!part || !Number.isInteger(part.index) || part.index < 0 || part.index >= 8) fail('Invalid or excessive provider tool calls');
          const tool = tools.get(part.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (part.type != null && part.type !== 'function') fail('Invalid provider tool type');
          for (const [target, key, value] of [
            [tool, 'id', part.id], [tool.function, 'name', part.function?.name],
            [tool.function, 'arguments', part.function?.arguments]
          ]) {
            if (value != null) {
              // Some lanes send arguments as an object, not a JSON string.
              if (key === 'arguments' && typeof value === 'object') target[key] += JSON.stringify(value);
              else if (typeof value !== 'string') fail('Malformed provider tool delta');
              else target[key] += value;
            }
          }
          tools.set(part.index, tool);
        }
      }
      if (choice.finish_reason != null) {
        if (!['stop', 'tool_calls'].includes(choice.finish_reason))
          fail('Provider completion was incomplete or filtered', 'INCOMPLETE_RESPONSE');
        finished = true;
      }
    };
    const lines = eof => {
      if (buffer.charCodeAt(0) === 0xfeff) buffer = buffer.slice(1);
      while (!done) {
        const match = /[\r\n]/.exec(buffer);
        if (!match) break;
        const i = match.index;
        if (!eof && buffer[i] === '\r' && i === buffer.length - 1) break;
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + (buffer[i] === '\r' && buffer[i + 1] === '\n' ? 2 : 1));
        if (line === '') event();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
        // Comments, event/id/retry and unknown SSE fields are not display text.
      }
    };
    while (!done) {
      lines(false);
      if (done) break;
      const part = await read();
      buffer += part.text;
      if (part.done) {
        lines(true);
        if (!done && (buffer.trim() || dataLines.length || !finished)) fail('Truncated provider stream');
        break;
      }
    }
    if (!sawChoice) fail('Provider response has no assistant message');
    const calls = [...tools.entries()].sort(([a], [b]) => a - b).map(([index, tool], position) => {
      if (index !== position || !tool.id || !tool.function.name) fail('Incomplete provider tool call');
      try { JSON.parse(tool.function.arguments); } catch { fail('Malformed or truncated provider tool arguments'); }
      return tool;
    });
    const result = assistant({ content, ...(calls.length ? { tool_calls: calls } : {}) });
    think('', true); emit('', true);
    return result;
  });
}

/** Fetch live model IDs; known preset list fallback (Databricks has no /models). */
export async function listModels(config, { signal, fetchFn = fetch } = {}) {
  const known = knownModelsFor(config.baseUrl);
  const fallback = [...new Set([config.model, ...known].filter(Boolean))];
  try {
    const ids = await request(config, '/models', { signal, fetchFn }, async read => {
      const data = await readJSON(read);
      if (data?.error) fail('Provider returned an invalid model list');
      const arr = Array.isArray(data) ? data
        : Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : null;
      if (!arr) fail('Provider returned an invalid model list');
      const out = [];
      for (const m of arr) {
        const id = typeof m === 'string' ? m : typeof m?.id === 'string' ? m.id : typeof m?.name === 'string' ? m.name : '';
        if (!id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/.test(id)) continue;
        if (!out.includes(id)) out.push(id);
        if (out.length >= 1000) break;
      }
      if (!out.length && arr.length) fail('Provider returned an invalid model list');
      return out;
    });
    // An empty live list from a preset lane means /models is not really
    // supported there; the known list is more useful than nothing.
    return ids.length || !known.length ? ids : fallback;
  } catch (e) {
    if (signal?.aborted || e.code === 'ABORTED' || e.code === 'TIMEOUT') throw e;
    // 401 is a bad key: masking it with preset models sends the user hunting
    // in the wrong place. Endpoint-missing/rate-limit/network may fall back.
    if (e.status === 401 || !known.length) throw e;
    return fallback;
  }
}
