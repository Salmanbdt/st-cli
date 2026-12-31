export const commandTool = {
  type: 'function',
  function: {
    name: 'run_command',
    description: 'Propose a shell command. The host enforces execution and approval policy: Ask requires human approval; owner-enabled local Turbo may skip that prompt. Root-helper policy always applies; set root only if elevated permissions are essential.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Exact POSIX shell command' },
        reason: { type: 'string', description: 'Explain effects, risks and why needed' },
        root: { type: 'boolean' }
      },
      required: ['command', 'reason', 'root'],
      additionalProperties: false
    }
  }
};
export const skillTool = {
  type: 'function',
  function: {
    name: 'load_skill',
    description: 'Load the full instructions of a skill named in the Available skills section of the system prompt. Read-only: returns owner-written SKILL.md content from the workspace or config skill directories. Call it before acting on a task that matches a skill.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact skill name from the Available skills list' }
      },
      required: ['name'],
      additionalProperties: false
    }
  }
};
export const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
// Some lanes (Databricks Qwen122) return content as parts array:
// [{type:'reasoning',summary:[{text}]},{type:'text',text}] — normalize.
export function normalizeContent(content) {
  if (typeof content === 'string') return { text: content, reasoning: '' };
  if (content && typeof content === 'object' && !Array.isArray(content) && typeof content.text === 'string')
    return { text: content.text, reasoning: '' };
  if (!Array.isArray(content)) return null;
  let text = '', reasoning = '';
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'reasoning') {
      // summary and text often carry the same reasoning twice; take one.
      const summary = (Array.isArray(part.summary) ? part.summary : [])
        .map(s => typeof s?.text === 'string' ? s.text : '').join('');
      reasoning += summary || (typeof part.text === 'string' ? part.text : '');
    } else if (typeof part.text === 'string') text += part.text;
    else if (part.type === 'refusal' && typeof part.refusal === 'string') text += part.refusal;
  }
  return { text, reasoning };
}
export const mapMessages = messages => messages.map(m => m.role === 'developer' ? { ...m, role: 'system' } : m);
export const stripBanner = text => typeof text === 'string'
  ? text.split('\n').filter(l => !l.trim().startsWith('[dl.new] invite')).join('\n').replace(/\r$/, '')
  : text;
export function redact(text, secrets = []) {
  let result = String(text);
  const variants = new Set();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    variants.add(secret);
    // Encoded echoes of a real key are still the key. Only for long secrets:
    // base64 of a 1-2 char secret would redact ordinary words.
    if (secret.length >= 8) {
      variants.add(encodeURIComponent(secret));
      variants.add(Buffer.from(secret).toString('base64'));
    }
  }
  // Longest first so a short secret cannot leave the tail of a longer one.
  for (const secret of [...variants].sort((a, b) => b.length - a.length))
    result = result.split(secret).join('[REDACTED]');
  return result;
}
export const sleep = ms => new Promise(r => setTimeout(r, ms));
// Backoff must not trap a cancelled turn for the full delay.
export function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Cancelled'), { code: 'ABORTED' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); reject(Object.assign(new Error('Cancelled'), { code: 'ABORTED' })); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export function friendlyHttp(status, name = 'Provider') {
  const who = typeof name === 'string' && name.trim() ? name.trim() : 'Provider';
  if (status === 429) return `${who} rate-limit (429) — একটু অপেক্ষা করে আবার চেষ্টা করা হচ্ছে / fallback provider দেখা হচ্ছে`;
  if (status === 401 || status === 403) return `${who} key/permission সমস্যা (HTTP ${status}) — key ঠিক আছে কিনা দেখো`;
  if (status === 402) return `${who} credit/balance শেষ (402) — অন্য provider/model দেখো`;
  if (status === 404) return `${who} model/endpoint পাওয়া যায়নি (404) — /model দিয়ে model বদলাও`;
  if (status === 408) return `${who} request timeout (408) — retry/fallback চলছে`;
  if (status === 413) return `${who} context/request বেশি বড় (413) — /reset করে ছোট করে আবার বলো`;
  if (status === 400 || status === 422) return `${who} request reject করেছে (HTTP ${status}) — model/endpoint/tools এই provider-এ চলছে কিনা দেখো`;
  if (status >= 500) return `${who} server সমস্যা (${status}) — retry/fallback চলছে`;
  return `${who} HTTP ${status} — endpoint/key/model দেখো`;
}
// Retry-After is either delta-seconds or an HTTP date.
export function parseRetryAfter(value, now = Date.now()) {
  if (value == null) return 0;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : 0;
}
const RETRY_STATUSES = [408, 429, 500, 502, 503, 504, 530];
export const isRetryableError = e =>
  RETRY_STATUSES.includes(e?.status) || ['NETWORK', 'EMPTY_RESPONSE'].includes(e?.code);
export function retryDelayMs(error, attempt) {
  const base = error?.status ? [2000, 5000, 10000][attempt] ?? 10000
    : [300, 1000, 2500][attempt] ?? 2500;
  return Math.min(30000, Math.max(error?.retryAfterMs || 0, base)) + Math.floor(Math.random() * 250);
}
export const apiTimeoutMs = config => {
  const v = config?.apiTimeoutMs;
  return Number.isFinite(v) && v > 0 ? Math.min(300000, Math.max(100, v)) : 90000;
};
export const baseUrlOf = config => String(config?.baseUrl || '').trim().replace(/\/+$/, '');
// Primary + fallbacks, deduplicated and capped: config fallbacks can be every
// saved provider (up to 100), and trying all of them would burn quota/latency.
export function providerChain(config) {
  const chain = [];
  const seen = new Set();
  const push = cfg => {
    const key = `${baseUrlOf(cfg)}|${cfg?.model || ''}|${cfg?.apiKey || ''}`;
    if (!seen.has(key)) { seen.add(key); chain.push(cfg); }
  };
  push(config);
  for (const f of Array.isArray(config?.fallbacks) ? config.fallbacks : []) {
    if (chain.length >= 5) break;
    if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
    if (!baseUrlOf(f) && !(typeof f.model === 'string' && f.model.trim())) continue;
    push({ ...config, ...f, fallbacks: [] });
  }
  return chain;
}
// Shared request body so streaming/non-streaming cannot drift. Empty tools
// are omitted entirely: several compat lanes 400 on tools:[]/tool_choice.
export function chatBody(config, messages, tools, stream) {
  const maxTokens = Number.isInteger(config?.maxTokens) && config.maxTokens > 0
    ? Math.min(100000, config.maxTokens) : 8192;
  return {
    model: typeof config?.model === 'string' ? config.model.trim() : config?.model,
    messages: mapMessages(messages),
    ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: 'auto' } : {}),
    stream, max_tokens: maxTokens,
    ...(['low', 'medium', 'high'].includes(config?.effort) ? { reasoning_effort: config.effort } : {})
  };
}
const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
// Normalize provider tool calls into history-safe shape: unique ids, valid
// names, arguments always a JSON-object string (invalid arguments become a
// marker the Agent turns into a clear tool error, instead of poisoning every
// later request with unparseable arguments).
export function sanitizeToolCalls(calls) {
  if (!Array.isArray(calls)) return undefined;
  const seen = new Set();
  const out = [];
  for (const [i, c] of calls.entries()) {
    if (!isPlainObject(c)) continue;
    const name = typeof c.function?.name === 'string' ? c.function.name.trim() : '';
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) continue;
    let args = c.function?.arguments;
    if (typeof args === 'string') {
      try { args = isPlainObject(JSON.parse(args)) ? args : '{"_st_invalid_arguments":true}'; }
      catch { args = '{"_st_invalid_arguments":true}'; }
    } else if (isPlainObject(args)) args = JSON.stringify(args);
    else args = '{"_st_invalid_arguments":true}';
    let id = (typeof c.id === 'string' || typeof c.id === 'number') ? String(c.id).trim() : '';
    if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id) || seen.has(id)) id = `call_${i}`;
    while (seen.has(id)) id += '_';
    seen.add(id);
    out.push({ id, type: 'function', function: { name, arguments: args } });
  }
  return out;
}
function providerError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}
// Some lanes return HTTP 200 with {error:{code:...}}. Map only the code,
// never the message (it may echo credentials or the prompt).
function errorFromBody(data, config) {
  const code = data?.error?.code ?? data?.error?.status;
  const status = typeof code === 'number' ? code
    : { rate_limit_exceeded: 429, insufficient_quota: 402, model_not_found: 404,
        invalid_api_key: 401, authentication_error: 401, permission_error: 403,
        context_length_exceeded: 413, server_error: 500 }[code];
  return status
    ? providerError(friendlyHttp(status, config.name || 'Provider'), 'HTTP_ERROR', { status })
    : providerError('Provider returned an error', 'INVALID_RESPONSE');
}
async function completionOnce(config, messages, { signal, fetchFn = fetch, tools = [commandTool] } = {}) {
  if (!baseUrlOf(config) || !(typeof config.model === 'string' && config.model.trim()))
    throw providerError('Provider baseUrl/model is not configured — /provider দিয়ে provider ঠিক করো', 'CONFIG');
  const timeout = AbortSignal.timeout(apiTimeoutMs(config));
  let response;
  try {
    response = await fetchFn(`${baseUrlOf(config)}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA, ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}) },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify(chatBody(config, messages, tools, false))
    });
  } catch {
    if (signal?.aborted) throw providerError('Cancelled', 'ABORTED');
    if (timeout.aborted) throw providerError('Provider API timeout', 'TIMEOUT');
    throw providerError('Provider network error — connection/endpoint দেখো', 'NETWORK');
  }
  // Never include provider error bodies: proxies may echo credentials or private prompts.
  if (!response.ok) {
    void response.body?.cancel?.().catch(() => {});
    throw providerError(friendlyHttp(response.status, config.name || 'Provider'), 'HTTP_ERROR',
      { status: response.status, retryAfterMs: parseRetryAfter(response.headers?.get?.('retry-after')) });
  }
  if (!response.body?.getReader) throw providerError('Provider response has no body', 'NETWORK');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2_000_000) {
        void reader.cancel().catch(() => {});
        throw providerError('Provider response too large', 'RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e.code) throw e;
    if (signal?.aborted) throw providerError('Cancelled', 'ABORTED');
    if (timeout.aborted) throw providerError('Provider API timeout', 'TIMEOUT');
    throw providerError('Provider network error — connection/endpoint দেখো', 'NETWORK');
  } finally { try { reader.releaseLock(); } catch { /* already released */ } }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw providerError('Provider did not return valid JSON', 'INVALID_RESPONSE'); }
  if (data?.error) throw errorFromBody(data, config);
  const choice = data?.choices?.[0];
  const message = choice?.message;
  if (!message || typeof message !== 'object')
    throw providerError('Provider response has no assistant message', 'INVALID_RESPONSE');
  // Legacy function_call shape, still returned by some compat lanes.
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls
    : message.function_call ? [{ id: 'call_0', type: 'function', function: message.function_call }] : undefined;
  const calls = sanitizeToolCalls(rawCalls);
  if (calls && calls.length > 8)
    throw providerError('Invalid or excessive provider tool calls', 'INVALID_RESPONSE');
  if (['length', 'content_filter'].includes(choice.finish_reason) && !calls?.length)
    throw providerError('Provider completion was incomplete or filtered', 'INCOMPLETE_RESPONSE');
  const norm = normalizeContent(message.content);
  const text = stripBanner(norm?.text ?? (typeof message.refusal === 'string' ? message.refusal : null));
  if (!calls?.length && !(typeof text === 'string' && text.trim()))
    throw providerError('Provider returned an empty response', 'EMPTY_RESPONSE');
  return { role: 'assistant', content: text || null, ...(calls?.length ? { tool_calls: calls } : {}) };
}

export async function completion(config, messages, opts = {}) {
  const chain = providerChain(config);
  let last;
  const failures = [];
  for (let idx = 0; idx < chain.length; idx++) {
    for (let attempt = 0; attempt < 4; attempt++) {
      try { return await completionOnce(chain[idx], messages, opts); }
      catch (e) {
        last = e;
        if (opts.signal?.aborted || e.code === 'ABORTED') throw e;
        // A long Retry-After means this lane is done for now; do not hammer
        // it early — fall through to the next provider instead.
        if (isRetryableError(e) && attempt < 3 && (e.retryAfterMs || 0) <= 30000) {
          await (opts.sleepFn || sleepAbortable)(retryDelayMs(e, attempt), opts.signal);
          continue;
        }
        break;
      }
    }
    failures.push(`${chain[idx].name || 'Provider'}: ${last.message}`);
    if (idx === chain.length - 1) {
      if (failures.length > 1) throw providerError(failures.join(' · '), last.code || 'HTTP_ERROR');
      throw last;
    }
  }
  throw last;
}
