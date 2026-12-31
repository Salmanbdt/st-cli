import http from 'node:http';
import { knownModelsFor } from './presets.js';
import https from 'node:https';

export class ProviderError extends Error {
  // message stays the fixed code (never remote text); status is a bare
  // number so callers can tell 401 (bad key) from 404 (no /models endpoint).
  constructor(code, status) {
    super(code);
    this.name = 'ProviderError';
    this.code = code;
    if (status) this.status = status;
  }
}
export const fail = (code, status) => { throw new ProviderError(code, status); };

export function validateProvider(value, requireModel = false) {
  const fields = ['id', 'name', 'baseUrl', 'apiKey', 'model'];
  if (!value || typeof value !== 'object' ||
      Object.keys(value).some(k => !fields.includes(k))) fail('INVALID_PROVIDER');
  const p = {};
  for (const key of fields) {
    const v = value[key];
    if (typeof v !== 'string' || v.length > (key === 'apiKey' ? 4096 : 2048) ||
        /[\u0000-\u001f\u007f]/u.test(v)) fail('INVALID_PROVIDER');
    p[key] = v;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(p.id) ||
      !p.name.trim() || p.name.length > 128 ||
      /[^\x21-\x7e]/u.test(p.apiKey) ||
      p.model.length > 256 || (requireModel && !p.model.trim())) fail('INVALID_PROVIDER');
  validateUrl(p.baseUrl);
  return Object.freeze(p);
}

export function validateUrl(text) {
  let url;
  try { url = new URL(text); } catch { fail('INVALID_URL'); }
  if (text !== text.trim() || /[\\\s]/u.test(text) ||
      !/^https?:\/\/[^/]+/.test(text) || text.split('/')[2].includes('@') || url.username || url.password ||
      text.includes('?') || text.includes('#')) fail('INVALID_URL');
  const loopback = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') ||
    url.hostname === '[::1]' || url.hostname === '0.0.0.0' ||
    /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) fail('HTTPS_REQUIRED');
  return url;
}

function endpoint(base, path) {
  const url = validateUrl(base);
  url.pathname = url.pathname.replace(/\/+$/, '') + path;
  return url;
}

export function secretVariants(key) {
  return [key, encodeURIComponent(key), Buffer.from(key).toString('base64')]
    .filter(value => value.length > 0);
}

export function redact(text, key) {
  for (const secret of secretVariants(key)) text = text.split(secret).join('[REDACTED]');
  return text;
}

// All transport errors are fixed codes: never propagate remote text or Node errors.
function requestJson(url, p, method, body, signal, maxBytes) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProviderError('ABORTED'));
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      err ? reject(err) : resolve(value);
    };
    const abort = () => {
      req.destroy();
      finish(new ProviderError('ABORTED'));
    };
    const req = transport.request(url, {
      method,
      agent: false,
      maxHeaderSize: 16384,
      // localhost HTTP is pinned to loopback, not a DNS lookup.
      ...(url.protocol === 'http:' && url.hostname === 'localhost'
        ? { lookup: (_host, opts, cb) => opts.all
          ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4) } : {}),
      headers: {
        ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}),
        Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {})
      }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400) {
        res.destroy();
        return finish(new ProviderError('REDIRECT_REFUSED', res.statusCode));
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy();
        const error = new ProviderError('HTTP_ERROR', res.statusCode);
        const retryAfter = Number(res.headers['retry-after']);
        if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
        return finish(error);
      }
      // Some compat/local lanes omit or mislabel Content-Type; the body is
      // still only ever parsed as JSON and reduced to model ids / ok, so a
      // wrong label alone is not a failure. Compressed bodies we cannot read.
      if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
        res.destroy();
        return finish(new ProviderError('INVALID_RESPONSE'));
      }
      let bytes = 0;
      const chunks = [];
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          finish(new ProviderError('RESPONSE_TOO_LARGE'));
          res.destroy();
        } else chunks.push(chunk);
      });
      res.on('error', () => finish(new ProviderError('NETWORK_ERROR')));
      res.on('aborted', () => finish(new ProviderError('NETWORK_ERROR')));
      res.on('close', () => { if (!res.complete) finish(new ProviderError('NETWORK_ERROR')); });
      res.on('end', () => {
        let data;
        try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return finish(new ProviderError('INVALID_RESPONSE')); }
        finish(null, data);
      });
    });
    signal.addEventListener('abort', abort, { once: true });
    req.on('error', () => finish(new ProviderError('NETWORK_ERROR')));
    req.end(body);
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
// /models is optional on several lanes (Databricks 403, MegaSeek 403, some
// 404): fall back to the configured/preset model and let the chat test be
// the proof. A 401 is a bad key and a redirect is a wrong endpoint — those
// must surface, not be masked by a fallback list.
const MODELS_FALLBACK_STATUSES = [403, 404, 405, 429, 500, 501, 502, 503, 504];
function modelsFallbackAllowed(error) {
  if (error.code === 'INVALID_RESPONSE') return true;
  return error.code === 'HTTP_ERROR' && MODELS_FALLBACK_STATUSES.includes(error.status);
}
function modelIdsFrom(data, apiKey) {
  const arr = Array.isArray(data) ? data
    : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.models) ? data.models : null;
  if (!arr) return null;
  const ids = [];
  for (const item of arr) {
    const id = typeof item === 'string' ? item
      : typeof item?.id === 'string' ? item.id
      : typeof item?.name === 'string' ? item.name : '';
    // Skip junk entries instead of failing discovery for one bad row; a list
    // with no usable id at all is still invalid (handled by caller).
    if (!id.trim() || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id) ||
        secretVariants(apiKey).some(k => id.includes(k))) continue;
    if (!ids.includes(id)) ids.push(id);
  }
  return { ids, raw: arr.length };
}

export async function connect(p, { signal, timeoutMs, maxResponseBytes, maxModels }, chat) {
  if (signal?.aborted) fail('ABORTED');
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const known = knownModelsFor(p.baseUrl);
    const fallbackIds = [...new Set([p.model, ...known])].filter(Boolean);
    let models = null;
    // GET /models is idempotent: one retry on a transient network/429/503.
    for (let attempt = 0; attempt < 2 && !models; attempt++) {
      try {
        const data = await requestJson(endpoint(p.baseUrl, '/models'), p, 'GET', undefined,
          controller.signal, maxResponseBytes);
        const parsed = modelIdsFrom(data, p.apiKey);
        if (!parsed || (!parsed.ids.length && parsed.raw)) fail('INVALID_MODELS');
        models = parsed.ids.length ? parsed.ids : fallbackIds;
        if (!models.length) fail('INVALID_MODELS');
      } catch (e) {
        if (e.code === 'ABORTED') throw e;
        const transient = e.code === 'NETWORK_ERROR' || [429, 503].includes(e.status);
        if (transient && attempt === 0 && !controller.signal.aborted) {
          await sleep(Math.min(2000, Math.max(300, e.retryAfterMs || 0)));
          if (controller.signal.aborted) fail(timedOut ? 'TIMEOUT' : 'ABORTED');
          continue;
        }
        if (!fallbackIds.length || !modelsFallbackAllowed(e)) throw e;
        models = fallbackIds;
      }
    }
    // Providers with huge catalogs (OpenRouter 300+) must not fail discovery:
    // presence is checked against the full list, the returned list is capped.
    if (!chat) return Object.freeze(models.slice(0, maxModels));
    if (!models.includes(p.model)) fail('MODEL_NOT_LISTED');
    const result = await requestJson(endpoint(p.baseUrl, '/chat/completions'), p, 'POST',
      JSON.stringify({
        model: p.model,
        messages: [{ role: 'user', content: 'Reply OK.' }],
        max_tokens: 512,
        stream: false
      }), controller.signal, maxResponseBytes);
    const message = result?.choices?.[0]?.message;
    // Reasoning lanes can spend the whole ping budget thinking and return
    // content:null with reasoning/finish_reason:length — endpoint, key and
    // model are still proven. Only a missing message / error body fails.
    if (!result || result.error || !message || typeof message !== 'object' ||
        !(typeof message.content === 'string' || Array.isArray(message.content) ||
          message.content == null && (typeof message.reasoning_content === 'string' ||
            typeof message.reasoning === 'string' || Array.isArray(message.tool_calls) ||
            result.choices[0].finish_reason === 'length'))) fail('INVALID_CHAT');
    // Drop all remote content: it may echo credentials.
    return Object.freeze({ ok: true });
  } catch (error) {
    if (controller.signal.aborted) fail(timedOut ? 'TIMEOUT' : 'ABORTED');
    if (error instanceof ProviderError) throw error;
    fail('NETWORK_ERROR');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}
