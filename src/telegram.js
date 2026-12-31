import { randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath } from './config.js';
import { boundedBody, imageData, transcribe, synthesize, MAX_MEDIA } from './media.js';
import { Agent } from './agent.js';
import { McpRegistry } from './features/mcp/registry.js';
import { loadMcpClients } from './features/mcp/client.js';
import { redact } from './provider.js';

export const VERSION = (() => {
  try { return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version || 'unknown'; }
  catch { return 'unknown'; }
})();

// One canonical local command (/remote) with hidden aliases. The TUI palette
// should list only /remote; every entry point accepts the same alias set so
// /re, /rc and /telegram never fall through to the model anywhere.
export const REMOTE_ALIASES = ['remote', 're', 'rc', 'telegram'];
export function isRemoteCommandText(text) {
  return new RegExp(`^/(${REMOTE_ALIASES.join('|')})(\\s|$)`, 'i').test(String(text || '').trim());
}

// Bot command menu: registered with setMyCommands on every start, so any
// bot this CLI connects to gets the same '/' options automatically.
export const BOT_COMMANDS = [
  { command: 'start', description: 'শুরু / সাহায্য' },
  { command: 'help', description: 'সব কমান্ড দেখাও' },
  { command: 'status', description: 'Model, provider, voice, session অবস্থা' },
  { command: 'model', description: 'Model দেখো/বদলাও: /model <name|default>' },
  { command: 'provider', description: 'Provider দেখো/বদলাও: /provider <name|number|default>' },
  { command: 'voice', description: 'TTS reply: /voice on | off | auto' },
  { command: 'reset', description: 'Conversation মুছে ফেলো' },
  { command: 'cancel', description: 'চলতি কাজ থামাও' },
  { command: 'ping', description: 'Bot বেঁচে আছে কিনা' }
];
export const HELP_TEXT = [
  'ST-CLI Telegram — message, photo, voice, video বা file পাঠাও।',
  '📎 File পাঠালে workspace-এর telegram-inbox-এ save হয়ে agent পথটা পাবে; agent-ও send_file দিয়ে photo/video/audio/document পাঠাতে পারে।',
  '🎤 Voice: Deepgram Nova-3 (বাংলা) দিয়ে STT হয়ে agent-এর কাছে যায় — model audio support করুক বা না করুক।',
  '🔊 /voice on — প্রতিটা reply TTS (Deepgram Flux বাংলা) audio-তেও আসবে',
  '🔊 /voice auto — শুধু voice message-এর reply audio-তে আসবে',
  '🔇 /voice off — শুধু text',
  '/status — model + provider + voice অবস্থা',
  '/model — চলতি model · /model <name> — এই chat-এর model বদলাও · /model default — আগেরটায় ফিরো',
  '/provider — provider তালিকা · /provider <name|number|default> — এই chat-এর provider বদলাও',
  '/reset — conversation clear',
  '/cancel — চলতি turn থামাও',
  '/ping — bot alive check',
  'কাজ চলার সময় typing indicator + live status message-এ tool/command stream দেখা যাবে।'
].join('\n');

export function providerLabel(config) {
  if (config?.name) return String(config.name);
  try { return new URL(config.baseUrl).hostname; } catch { return 'provider'; }
}
export function connectedMessage(config, botUsername) {
  const voice = config.media?.voiceReplyMode || 'off';
  return [
    '✅ ST-CLI Telegram connected',
    `🤖 ${botUsername ? '@' + botUsername + ' · ' : ''}v${VERSION}`,
    `🧠 Provider: ${providerLabel(config)}`,
    `📦 Model: ${config.model || '(not set)'}`,
    `🔊 Voice: ${voice === 'always' ? 'on' : voice} · Approval: ${config.approvalMode || 'turbo'}`,
    '/help দিলে সব কমান্ড দেখবে।'
  ].join('\n');
}

// Code-point-safe chunking: never split a surrogate pair (emoji/Bengali
// combining marks survive), and say so when a huge reply is truncated
// instead of silently dropping the tail.
export function chunkText(text, limit = 3500, maxTotal = 24000) {
  let clean = String(text ?? '');
  if (!clean) clean = '(খালি reply)';
  const points = [...clean];
  if (points.length > maxTotal) {
    const omitted = points.length - (maxTotal - 80);
    clean = points.slice(0, maxTotal - 80).join('') + `\n…[reply অনেক বড়, শেষের ~${omitted} character কাটা হয়েছে]`;
  }
  const chunks = [];
  let rest = [...clean];
  while (rest.length) { chunks.push(rest.slice(0, limit).join('')); rest = rest.slice(limit); }
  return chunks;
}
const slicePoints = (text, limit) => [...String(text ?? '')].slice(0, limit).join('');

// Markdown -> Telegram HTML so replies render clean (bold, code blocks,
// tables as pre) instead of raw ** and ``` garbage. Everything is escaped
// first; only the tags generated here reach Telegram.
export function mdToTelegramHtml(text) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const blocks = [];
  let src = String(text ?? '').replace(/```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g, (_, code) => {
    blocks.push(`<pre>${esc(code.replace(/\n$/, ''))}</pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  // Markdown tables -> pre block (Telegram has no table markup).
  src = src.replace(/(^\|.*\|\s*$\n?)+/gm, table => {
    const rows = table.trim().split('\n').filter(r => !/^\|[\s:|-]+\|$/.test(r.trim()));
    blocks.push(`<pre>${esc(rows.join('\n'))}</pre>`);
    return `\u0000${blocks.length - 1}\u0000\n`;
  });
  src = esc(src)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|\n)#{1,6}\s+(.+)/g, '$1<b>$2</b>')
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  return src.replace(/\u0000(\d+)\u0000/g, (_, i) => blocks[Number(i)]);
}

export function parseBotCommand(text) {
  const m = String(text || '').match(/^\/([a-z][a-z0-9_]{0,31})(?:@([a-z0-9_]{3,}))?(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  return { name: m[1].toLowerCase(), mention: m[2] || null, args: (m[3] || '').trim() };
}

export function authorized(message, allowedUserIds) {
  return !!message && message.chat?.type === 'private' &&
    String(message.chat.id) === String(message.from?.id) &&
    message.from?.is_bot !== true && allowedUserIds.includes(String(message.from?.id));
}
// Group mode: whitelisted chat + whitelisted sender (owners + groupUserIds).
// Bots may be whitelisted too (model-test bots in Arena), humans always ok.
export function authorizedGroup(message, telegram) {
  if (!message || !['group', 'supergroup'].includes(message.chat?.type)) return false;
  if (!(telegram.allowedChatIds || []).includes(String(message.chat.id))) return false;
  const users = [...(telegram.allowedUserIds || []), ...(telegram.groupUserIds || [])];
  return users.includes(String(message.from?.id));
}
export function groupTriggered(message, botUsername) {
  const text = message.text || message.caption || '';
  const cmd = parseBotCommand(text.trim());
  // A command addressed to another bot is never ours, even as a reply.
  if (cmd?.mention && (!botUsername || cmd.mention.toLowerCase() !== botUsername.toLowerCase())) return false;
  if (message.voice || message.audio || message.video_note) return true; // voice in group = addressed to bot
  if (cmd) return true;
  if (botUsername && text.toLowerCase().includes('@' + botUsername.toLowerCase())) return true;
  if (botUsername && message.reply_to_message?.from?.username?.toLowerCase() === botUsername.toLowerCase()) return true;
  return false;
}
export function stripMention(text, botUsername) {
  let out = String(text || '');
  if (botUsername) {
    const esc = botUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`^(/[a-z][a-z0-9_]*)@${esc}(?=\\s|$)`, 'i'), '$1');
    out = out.replace(new RegExp('@' + esc + '\\b', 'gi'), '');
  }
  return out.trim();
}

// --- File sending (agent -> Telegram) -------------------------------------
export const MAX_UPLOAD = 50 * 1024 * 1024; // Telegram bot upload limit
export const MAX_DOWNLOAD = 20 * 1024 * 1024; // Telegram bot getFile limit
const FILE_ROUTES = {
  '.jpg': ['sendPhoto', 'photo', 'image/jpeg'], '.jpeg': ['sendPhoto', 'photo', 'image/jpeg'],
  '.png': ['sendPhoto', 'photo', 'image/png'], '.webp': ['sendPhoto', 'photo', 'image/webp'],
  '.gif': ['sendAnimation', 'animation', 'image/gif'],
  '.mp3': ['sendAudio', 'audio', 'audio/mpeg'], '.wav': ['sendAudio', 'audio', 'audio/wav'],
  '.m4a': ['sendAudio', 'audio', 'audio/mp4'], '.flac': ['sendAudio', 'audio', 'audio/flac'],
  '.aac': ['sendAudio', 'audio', 'audio/aac'],
  '.ogg': ['sendVoice', 'voice', 'audio/ogg'], '.opus': ['sendVoice', 'voice', 'audio/ogg'],
  '.mp4': ['sendVideo', 'video', 'video/mp4'], '.mov': ['sendVideo', 'video', 'video/quicktime'],
  '.mkv': ['sendVideo', 'video', 'video/x-matroska'], '.webm': ['sendVideo', 'video', 'video/webm']
};
export function fileRoute(path, size = 0) {
  const ext = extname(String(path || '')).toLowerCase();
  const route = FILE_ROUTES[ext];
  // Telegram rejects photos over 10 MiB as photos; send as document instead
  // of failing, so the file still arrives uncompressed.
  if (!route || (route[0] === 'sendPhoto' && size > 10 * 1024 * 1024))
    return { method: 'sendDocument', field: 'document', mime: route?.[2] || 'application/octet-stream' };
  return { method: route[0], field: route[1], mime: route[2] };
}
// The agent must never be able to exfiltrate credentials through send_file,
// even if a prompt-injected page asks it to "send ~/.config/st-cli/.env".
export function isSensitivePath(full) {
  const p = String(full);
  const base = basename(p).toLowerCase();
  if (base === '.env' || base.startsWith('.env.') || /^id_(rsa|ed25519|ecdsa|dsa)/.test(base)) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/.test(base)) return true;
  if (['credentials', 'credentials.json', '.netrc', '.npmrc', 'inject.jsonl', 'telegram-seen.log'].includes(base)) return true;
  const parts = p.split(sep);
  if (parts.some(x => ['.ssh', '.aws', '.gnupg'].includes(x))) return true;
  if (p.startsWith('/proc/') || p.startsWith('/sys/') || p.startsWith('/dev/')) return true;
  try { if (p === configPath() || p.startsWith(dirname(configPath()) + sep)) return true; } catch {}
  return false;
}

export class ApprovalGate {
  constructor({ ttl = 120000 } = {}) { this.pending = new Map(); this.ttl = ttl; }
  request(owner, args, send, signal) {
    const id = randomBytes(8).toString('hex');
    return new Promise((resolve) => {
      const finish = value => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(id);
        resolve(value);
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(false), this.ttl);
      this.pending.set(id, { owner, finish });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) return finish(false);
      const command = String(args?.command || '(no command given)');
      const reason = String(args?.reason || '(no reason given)');
      Promise.resolve().then(() => send(`Approve exact command (expires in ${Math.round(this.ttl / 1000)}s):\n${command}\nReason: ${reason}\n/approve ${id}\n/deny ${id}`)).catch(() => finish(false));
    });
  }
  decide(owner, id, approve) {
    const pending = this.pending.get(String(id).toLowerCase());
    if (!pending || pending.owner !== owner) return false;
    pending.finish(approve);
    return true;
  }
  cancelOwner(owner) {
    for (const pending of [...this.pending.values()]) if (pending.owner === owner) pending.finish(false);
  }
}

const abortError = () => { const e = new Error('Cancelled'); e.name = 'AbortError'; return e; };
export class TelegramBridge {
  constructor(config, { fetchFn = fetch, agentFactory = (c, opts) => new Agent(c, opts), onLog = () => {}, sleepFn = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    this.config = config;
    this.fetchFn = fetchFn;
    this.agentFactory = agentFactory;
    this.onLog = onLog;
    this.sleepFn = sleepFn;
    this.sessions = new Map();
    this.mcpDispatch = new Map();
    this.mcpReady = this.connectMcp().catch(error => this.onLog(`MCP startup failed: ${error.code || error.message}`));
    this.gate = new ApprovalGate();
    this.startedAt = Math.floor(Date.now() / 1000);
    this.lastMessageAt = new Map();
  }
  // MCP servers from ~/.st-cli/mcp.json, same registry the TUI uses.
  // Telegram agent gets their tools directly; without this the model
  // only has run_command/send_file and tries to curl MCP endpoints.
  async connectMcp() {
    const registry = new McpRegistry(join(homedir(), '.st-cli', 'mcp.json'));
    const clients = await loadMcpClients(registry, {
      allowUntestedWindows: true,
      isPlanMode: () => false,
      confirmLaunch: ({ signal }) => !signal?.aborted,
      approve: () => this.config.approvalMode !== 'ask'
    });
    let seq = 0;
    await Promise.all([...clients].map(async ([id, client]) => {
      try {
        if (client.state !== 'ready') await client.connect({});
        const tools = await client.listTools({});
        for (const tool of tools) {
          const name = `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${String(tool.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
          this.mcpDispatch.set(name, { client, tool, serverId: id });
        }
        this.onLog(`MCP ${id}: connected, ${tools.length} tools`);
      } catch (error) {
        this.onLog(`MCP ${id}: startup failed (${error.code || error.message})`);
        await client.close().catch(() => {});
      }
    }));
  }
  mcpTools() {
    return [...this.mcpDispatch].map(([name, { tool, serverId }]) => ({ type: 'function', function: {
      name,
      description: `[${serverId}] ${String(tool.description || tool.name).slice(0, 1000)}`,
      parameters: tool.inputSchema || { type: 'object', properties: {} }
    } }));
  }
  secrets() { return [this.config.apiKey, this.config.telegram.token, this.config.media?.deepgramApiKey]; }
  async api(method, data, signal) {
    let response;
    try {
      response = await this.fetchFn(`https://api.telegram.org/bot${this.config.telegram.token}/${method}`, {
        method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000)
      });
    } catch (e) {
      if (signal?.aborted) throw abortError();
      const err = new Error('Telegram network request failed; check connectivity and that only one poller is running');
      err.transient = true; err.causeName = e?.name;
      throw err;
    }
    let json = null;
    try { json = await response.json(); } catch {}
    if (!response.ok || !json?.ok) {
      const code = json?.error_code || response.status;
      const retryAfter = Number(json?.parameters?.retry_after) || 0;
      const message = code === 401 || code === 404 ? 'Telegram bot token invalid (401) — /remote setup দিয়ে নতুন token দাও'
        : code === 409 ? 'Telegram conflict (409): আরেকটা poller এই bot চালাচ্ছে'
        : code === 429 ? `Telegram rate-limit (429)${retryAfter ? ` — ${retryAfter}s পরে আবার` : ''}`
        : code === 403 ? 'Telegram forbidden (403): bot blocked বা chat পাওয়া যায়নি'
        : code === 413 ? 'Telegram file too large (413)'
        : `Telegram API error (${code})`;
      const err = new Error(message);
      err.code = code; err.retryAfter = retryAfter;
      err.transient = code === 429 || code === 409 || code >= 500;
      throw err;
    }
    return json.result;
  }
  async sleep(ms, signal) {
    if (signal?.aborted) throw abortError();
    // Default sleepFn is a plain timer; race it against abort so /remote off
    // and Ctrl+C never wait out a backoff.
    await Promise.race([
      this.sleepFn(ms),
      new Promise((_, reject) => signal?.addEventListener('abort', () => reject(abortError()), { once: true }))
    ]);
    if (signal?.aborted) throw abortError();
  }
  async send(chatId, text) {
    const clean = redact(text ?? '', this.secrets());
    let last;
    for (const chunk of chunkText(clean)) {
      for (let attempt = 0; ; attempt++) {
        try {
          // Rich message (Bot API 10.1+): native tables/headings/lists from
          // markdown, the Viktor look. Fall back to HTML, then plain.
          const md = chunk.replace(/([^\n])\n(\|[^\n]*\|\n\|[\s:|-]+\|)/g, '$1\n\n$2');
          last = await this.api('sendRichMessage', { chat_id: chatId, rich_message: { markdown: md } });
          break;
        } catch (e) {
          if (e.code === 400 || e.code === 404) {
            try { last = await this.api('sendMessage', { chat_id: chatId, text: mdToTelegramHtml(chunk), parse_mode: 'HTML' }); }
            catch { last = await this.api('sendMessage', { chat_id: chatId, text: chunk }); }
            break;
          }
          if (e.code === 429 && attempt < 2) { await this.sleep(Math.min(30000, Math.max(1000, (e.retryAfter || 1) * 1000))); continue; }
          throw e;
        }
      }
    }
    return last;
  }
  // Telegram's typing indicator carries no text, so real streaming is:
  // sendChatAction('typing') refreshed every 4s + one status message edited
  // live with each tool call / command as the agent runs it.
  async typing(chatId) { try { await this.api('sendChatAction', { chat_id: chatId, action: 'typing' }); } catch {} }
  async edit(chatId, messageId, text) {
    try { await this.api('editMessageText', { chat_id: chatId, message_id: messageId, text: slicePoints(redact(text, this.secrets()), 3500) }); } catch {}
  }
  async remove(chatId, messageId) { try { await this.api('deleteMessage', { chat_id: chatId, message_id: messageId }); } catch {} }
  async download(file, signal, max = MAX_MEDIA) {
    if (!file?.file_id) throw new Error('Invalid Telegram file');
    if (file.file_size > max) throw new Error(`File exceeds ${Math.round(max / 1024 / 1024)} MiB Telegram bot download limit`);
    const data = await this.api('getFile', { file_id: file.file_id }, signal);
    if (!data.file_path || !/^[a-zA-Z0-9_./-]+$/.test(data.file_path) || data.file_path.includes('..') || data.file_path.startsWith('/') || data.file_size > max) throw new Error('Invalid Telegram file');
    let response;
    try {
      response = await this.fetchFn(`https://api.telegram.org/file/bot${this.config.telegram.token}/${data.file_path}`, {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000)
      });
    } catch { if (signal?.aborted) throw abortError(); throw new Error('Telegram media download failed'); }
    if (!response.ok) throw new Error(`Telegram media download failed (HTTP ${response.status})`);
    return boundedBody(response, max);
  }
  // Received files land in <workspace>/telegram-inbox so the agent can open
  // them with its normal tools. Names are sanitized and never overwritten.
  async receiveFile(kind, file, signal) {
    const max = ['document', 'video', 'animation', 'sticker', 'video_note'].includes(kind) ? MAX_DOWNLOAD : MAX_MEDIA;
    const buffer = await this.download(file, signal, max);
    const mimeExt = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/quicktime': '.mov', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/mp4': '.m4a', 'audio/wav': '.wav', 'application/pdf': '.pdf', 'application/zip': '.zip' };
    let name = basename(String(file.file_name || '')).replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').slice(0, 120);
    if (!name || !extname(name)) name = `${kind}-${file.file_unique_id || randomBytes(4).toString('hex')}${mimeExt[file.mime_type] || (kind === 'photo' ? '.jpg' : kind === 'voice' ? '.ogg' : '')}`;
    const dir = join(this.config.workspace || process.cwd(), 'telegram-inbox');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let path = join(dir, `${stamp}-${name}`);
    if (existsSync(path)) path = join(dir, `${stamp}-${randomBytes(3).toString('hex')}-${name}`);
    writeFileSync(path, buffer, { flag: 'wx', mode: 0o600 });
    return { path, size: buffer.length, name, kind, mime: file.mime_type || '' };
  }
  async sendAudio(chatId, audio, signal) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('audio', new Blob([audio], { type: 'audio/mpeg' }), 'reply.mp3');
    let response;
    try {
      response = await this.fetchFn(`https://api.telegram.org/bot${this.config.telegram.token}/sendAudio`, {
        method: 'POST', redirect: 'error', body: form,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000)
      });
      if (!response.ok || !(await response.json()).ok) throw new Error('Upload failed');
    } catch { if (signal?.aborted) throw abortError(); throw new Error('Telegram audio upload failed'); }
  }
  seenLog(m) {
    // Discovery: record chat/sender IDs of group messages we cannot answer
    // yet, so the owner can whitelist Arena members without hunting IDs.
    try {
      const path = join(dirname(configPath()), 'telegram-seen.log');
      try { if (statSync(path).size > 1024 * 1024) return; } catch {}
      appendFileSync(path,
        JSON.stringify({ at: new Date().toISOString(), chatId: m.chat?.id, chatTitle: m.chat?.title, chatType: m.chat?.type, fromId: m.from?.id, fromName: m.from?.first_name, username: m.from?.username, isBot: m.from?.is_bot }) + '\n', { mode: 0o600 });
    } catch {}
  }
  // Agent -> Telegram file delivery: photo/audio/video/document by extension.
  async sendFile(chatId, path, caption = '') {
    if (typeof path !== 'string' || !path.trim()) throw new Error('send_file requires a file path');
    const requested = resolve(path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
    if (!existsSync(requested)) throw new Error(`File not found: ${path}`);
    const full = realpathSync(requested); // symlinks cannot smuggle secrets out
    if (!statSync(full).isFile()) throw new Error(`Not a file: ${path}`);
    if (isSensitivePath(full)) throw new Error('Refusing to send a credential/config file to Telegram');
    const size = statSync(full).size;
    if (size === 0) throw new Error(`File is empty: ${path}`);
    if (size > MAX_UPLOAD) throw new Error(`File exceeds Telegram 50 MiB bot upload limit (${(size / 1024 / 1024).toFixed(1)} MiB): ${path}`);
    const cleanCaption = slicePoints(redact(String(caption || ''), this.secrets()), 1024);
    const upload = async ({ method, field, mime }) => {
      const form = new FormData();
      form.append('chat_id', String(chatId));
      if (cleanCaption) form.append('caption', cleanCaption);
      form.append(field, new Blob([readFileSync(full)], { type: mime }), basename(full));
      let response, json = null;
      try {
        response = await this.fetchFn(`https://api.telegram.org/bot${this.config.telegram.token}/${method}`, {
          method: 'POST', redirect: 'error', body: form, signal: AbortSignal.timeout(120000)
        });
        try { json = await response.json(); } catch {}
      } catch { throw new Error(`Telegram ${method} upload failed (network) for ${path}`); }
      if (!response.ok || !json?.ok) {
        const code = json?.error_code || response.status;
        const err = new Error(code === 413 ? `Telegram rejected the file as too large (413): ${path}`
          : code === 403 ? 'Telegram forbidden (403): bot blocked বা chat পাওয়া যায়নি'
          : code === 429 ? `Telegram rate-limit (429) sending ${path} — একটু পরে আবার চেষ্টা করো`
          : `Telegram ${method} upload failed (${code}) for ${path}`);
        err.code = code;
        throw err;
      }
      return method;
    };
    const route = fileRoute(full, size);
    try {
      const method = await upload(route);
      return { sent: true, method, path: full, size };
    } catch (e) {
      // A .wav/.mkv/etc. Telegram will not accept as media still arrives as
      // a document; size/auth/rate-limit failures would fail the same way.
      if (route.method === 'sendDocument' || [403, 413, 429].includes(e.code)) throw e;
      const method = await upload({ method: 'sendDocument', field: 'document', mime: route.mime });
      return { sent: true, method, path: full, size, fallback: 'document' };
    }
  }
  ensureSession(owner) {
    let session = this.sessions.get(owner);
    if (!session) {
      session = {
        agent: null, voiceMode: this.config.media?.voiceReplyMode || 'off', pendingNotes: [],
        // Per-chat provider/model: /model and /provider in one chat must not
        // silently change every other chat (or the local TUI).
        config: { ...this.config, fallbacks: [...(this.config.fallbacks || [])] },
        explicitProvider: false
      };
      this.sessions.set(owner, session);
    } else if (!session.agent && !session.explicitProvider) {
      // No turn yet and no explicit switch: follow the current global
      // provider (e.g. switched in the TUI after /voice created the session).
      session.config = { ...this.config, fallbacks: [...(this.config.fallbacks || [])] };
    }
    return session;
  }
  providerChoices() {
    const choices = [{ name: providerLabel(this.config), baseUrl: this.config.baseUrl, model: this.config.model, apiKey: this.config.apiKey, isDefault: true }];
    for (const f of this.config.fallbacks || []) {
      if (f && typeof f.baseUrl === 'string' && typeof f.model === 'string')
        choices.push({ name: String(f.name || providerLabel(f)), baseUrl: f.baseUrl, model: f.model, apiKey: f.apiKey || '' });
    }
    return choices;
  }
  async handle(update, { internal = false } = {}) {
    const m = update.message;
    if (!m?.date || (!internal && m.date < this.startedAt)) return;
    const isPrivate = internal || authorized(m, this.config.telegram.allowedUserIds);
    const groupOk = !isPrivate && authorizedGroup(m, this.config.telegram);
    const isGroup = groupOk && groupTriggered(m, this.botUsername);
    if (!isPrivate && !isGroup) {
      // Log only genuinely unknown group senders/chats, not every untriggered
      // message in a whitelisted group.
      if (!groupOk && ['group', 'supergroup'].includes(m.chat?.type)) this.seenLog(m);
      return;
    }
    const owner = internal ? `${this.config.telegram.allowedUserIds[0]}:${m.chat.id}` : `${m.from.id}:${m.chat.id}`;
    const send = text => this.send(m.chat.id, text);
    const kind = m.photo?.length ? 'photo' : m.voice ? 'voice' : m.audio ? 'audio'
      : m.video ? 'video' : m.video_note ? 'video_note' : m.animation ? 'animation'
      : m.document ? 'document' : m.sticker ? 'sticker' : null;
    const rawText = (m.text || m.caption || '').trim();
    const text = stripMention(rawText || (kind === 'voice' || kind === 'audio' ? '[Voice message]' : kind === 'photo' ? 'Describe this image.' : ''), this.botUsername);
    const cmd = kind && !m.text ? null : parseBotCommand(text);
    if (cmd && REMOTE_ALIASES.includes(cmd.name)) { await send('Remote setup is available only in the local terminal. Bot messages cannot change tokens, allowed IDs or approval mode.'); return; }
    if (cmd && (cmd.name === 'approve' || cmd.name === 'deny')) {
      const accepted = /^[0-9a-f]{16}$/i.test(cmd.args) && this.gate.decide(owner, cmd.args, cmd.name === 'approve');
      await send(accepted ? 'Decision received.' : 'Invalid, expired, or already-used approval.');
      return;
    }
    let session = this.sessions.get(owner);
    if (cmd?.name === 'cancel' && !cmd.args) {
      if (session?.controller) { session.controller.abort(); await send('Cancellation requested.'); }
      else await send('কিছু চলছে না — cancel করার মতো turn নেই।');
      return;
    }
    const busy = !!session?.controller;
    // Read-only commands keep working while a turn runs; only switches and
    // reset wait for /cancel, and ordinary prompts queue behind the turn.
    if (cmd) {
      const usage = async u => { await send(`Usage: ${u}`); };
      if (cmd.name === 'start' || cmd.name === 'help') { await send(HELP_TEXT); return; }
      if (cmd.name === 'ping') { if (cmd.args) return usage('/ping'); await send('🏓 বেঁচে আছি।'); return; }
      if (cmd.name === 'status') {
        if (cmd.args) return usage('/status');
        const cfg = session?.config || this.config;
        const mode = session?.voiceMode || this.config.media?.voiceReplyMode || 'off';
        await send([`ST-CLI v${VERSION}${this.botUsername ? ' · @' + this.botUsername : ''}`,
          `Provider: ${providerLabel(cfg)}`, `Model: ${cfg.model}`, `Endpoint: ${cfg.baseUrl}`,
          `Voice STT: Deepgram ${this.config.media?.sttModel} (${this.config.media?.sttLanguage}) ${this.config.media?.deepgramApiKey ? '✅' : '❌ DEEPGRAM_API_KEY নেই'}`,
          `Voice TTS: ${this.config.media?.ttsModel} · mode=${mode === 'always' ? 'on' : mode}`,
          `Approval: ${this.config.approvalMode || 'turbo'} · Exec: ${this.config.allowExec && this.config.telegram.allowExec ? 'on' : 'off'}`,
          `Session: ${session?.agent ? 'active' : 'fresh'}${busy ? ' (turn চলছে)' : ''}`, `Workspace: ${this.config.workspace}`].join('\n'));
        return;
      }
      if (cmd.name === 'model') {
        session = this.ensureSession(owner);
        if (!cmd.args) { await send(`Model: ${session.config.model}\nProvider: ${providerLabel(session.config)}\nEndpoint: ${session.config.baseUrl}\nবদলাতে: /model <name> · ফিরতে: /model default`); return; }
        if (busy) { await send('Turn চলছে — model বদলাতে আগে /cancel করো।'); return; }
        if (/^(default|reset)$/i.test(cmd.args)) {
          session.config = { ...this.config, fallbacks: [...(this.config.fallbacks || [])] };
          session.explicitProvider = false;
          await send(`✅ Model/provider default-এ ফিরল: ${providerLabel(session.config)} · ${session.config.model}`);
          return;
        }
        if (cmd.args.length > 200 || /[\s\x00-\x1f\x7f]/.test(cmd.args)) return usage('/model <name> (এক শব্দের model id)');
        session.config.model = cmd.args;
        session.explicitProvider = true;
        await send(`✅ এই chat-এর model: ${cmd.args}\nProvider/endpoint আগেরটাই (${providerLabel(session.config)}); অন্য chat/TUI বদলায়নি।`);
        return;
      }
      if (cmd.name === 'provider') {
        session = this.ensureSession(owner);
        const choices = this.providerChoices();
        if (!cmd.args) {
          const lines = choices.map((c, i) => `${i + 1}. ${c.name} · ${c.model}${c.baseUrl === session.config.baseUrl && c.model === session.config.model ? ' ✅ চলতি' : ''}${c.isDefault ? ' (default)' : ''}`);
          await send(['Provider তালিকা:', ...lines, 'বদলাতে: /provider <name|number> · ফিরতে: /provider default'].join('\n'));
          return;
        }
        if (busy) { await send('Turn চলছে — provider বদলাতে আগে /cancel করো।'); return; }
        const wanted = cmd.args.toLowerCase();
        const choice = /^(default|reset)$/i.test(cmd.args) ? choices[0]
          : choices[Number(cmd.args) - 1] || choices.find(c => c.name.toLowerCase() === wanted);
        if (!choice) { await send(`Provider পাওয়া যায়নি: ${cmd.args}\n/provider দিলে তালিকা দেখবে।`); return; }
        session.config = {
          ...session.config, name: choice.isDefault ? this.config.name : choice.name,
          baseUrl: choice.baseUrl, model: choice.model, apiKey: choice.apiKey,
          fallbacks: choices.filter(c => c !== choice).map(c => ({ name: c.name, baseUrl: c.baseUrl, model: c.model, apiKey: c.apiKey }))
        };
        session.explicitProvider = !choice.isDefault;
        await send(`✅ এই chat-এর provider: ${choice.name} · Model: ${choice.model}\nঅন্য chat/TUI বদলায়নি।`);
        return;
      }
      if (cmd.name === 'voice' || cmd.name === 'tts') {
        const arg = cmd.args.toLowerCase();
        if (arg && !['on', 'off', 'auto'].includes(arg)) return usage('/voice on | off | auto');
        session = this.ensureSession(owner);
        if (arg) session.voiceMode = arg === 'on' ? 'always' : arg;
        const shown = session.voiceMode === 'always' ? 'on' : session.voiceMode;
        await send(`🔊 Voice reply mode: ${shown}${shown === 'on' ? ' (সব reply audio-তে)' : shown === 'auto' ? ' (শুধু voice-এর reply audio-তে)' : ' (শুধু text)'}`);
        return;
      }
      if (cmd.name === 'reset') {
        if (cmd.args) return usage('/reset');
        if (busy) { await send('Turn চলছে — reset করতে আগে /cancel করো।'); return; }
        this.gate.cancelOwner(owner);
        this.sessions.delete(owner);
        await send('Conversation cleared.');
        return;
      }
      if (cmd.name === 'cancel') return usage('/cancel');
      await send(`অজানা command: /${cmd.name}\n/help দিলে সব command দেখবে।`);
      return;
    }
    if (!kind && !text) {
      await send('এই ধরনের message এখনো support করে না। Text, photo, voice, video বা file পাঠাও।');
      return;
    }
    if (busy) { await send('A turn is running. Use /cancel or answer its approval first.'); return; }
    if (text.length > 200000) { await send('Send 1..200000 characters.'); return; }
    const last = this.lastMessageAt.get(owner) || 0;
    if (Date.now() - last < 1500) { await send('Please wait a moment before sending another prompt.'); return; }
    if (this.lastMessageAt.size > 500) this.lastMessageAt.clear();
    this.lastMessageAt.set(owner, Date.now());
    session = this.ensureSession(owner);
    await this.mcpReady;
    if (!session.agent) {
      session.agent = this.agentFactory(session.config, {
        remote: true, approvalMode: () => this.config.approvalMode,
        approve: (args, { signal }) => this.gate.request(owner, args, send, signal),
        onStatus: status => session.stream?.status(status),
        onTool: event => session.stream?.tool(event),
        extraTools: () => [...this.mcpTools(), {
          type: 'function',
          function: {
            name: 'send_file',
            description: 'Send a file from this machine to the user in Telegram. Type is auto-detected by extension: image -> photo, video -> video, audio -> audio/voice, anything else -> document. Max 50 MiB. Use whenever the user asks to send/show a screenshot, photo, audio, video or file here.',
            parameters: { type: 'object', properties: {
              path: { type: 'string', description: 'File path, e.g. ~/workspace/pc-ss.jpg' },
              caption: { type: 'string', description: 'Optional short caption' }
            }, required: ['path'], additionalProperties: false }
          }
        }],
        callTool: async (name, args, options) => {
          const route = this.mcpDispatch.get(name);
          if (route) return route.client.callTool(route.tool.name, args, options);
          // send_telegram_file was the old name; accept it if a model emits
          // it from earlier context, but only send_file is advertised.
          if (name !== 'send_file' && name !== 'send_telegram_file') throw new Error('Unknown tool');
          if (!args || typeof args.path !== 'string') throw new Error('send_file requires a string path');
          const result = await this.sendFile(session.chatId, args.path, typeof args.caption === 'string' ? args.caption : '');
          (session.sentFiles ??= new Set()).add(args.path);
          if (session.sentFiles.size > 200) session.sentFiles.clear();
          return result;
        }
      });
      for (const n of session.pendingNotes || []) session.agent.addNote?.(n);
      session.pendingNotes = [];
      session.agent.addNote?.('Telegram: to send the user an image/audio/video/file in this chat, call send_file with the file path (photo/video/audio/document auto-detected, max 50 MiB). Never say you cannot attach files here. Files the user sends are saved under <workspace>/telegram-inbox and their path is given to you.');
      session.agent.addNote?.('Local machine first: files/paths/processes on THIS machine = run_command directly (ls, find, cat). MCP tools are for OTHER machines/services (amartools=aws-hub, pc=Windows PC) — never use MCP to look at local paths, never claim a local directory does not exist without run_command ls.');
      session.agent.addNote?.('Telegram style (owner order, Viktor look): chill, geeky, extremely concise Bengali. No poetic/literary language, no long essays. Structure: one-line verdict first, then short **bold** standalone headings (no #), • bullets for findings, numbered list only for ordered instructions, markdown table for comparisons/results, `code` for commands/paths/hashes, ``` blocks only for real code/output. Status emoji sparse and functional: ✅ pass, ❌ fail, ⚠️ warning at line start. Short paragraphs, blank line between sections, end with next step or direct question. Never dump raw JSON/logs — summarize in 2-5 lines, send_file for long output.');
    }
    session.controller = new AbortController();
    // Keep long polling alive so /approve and /cancel can arrive while a turn runs.
    session.task = (async () => {
      const chatId = m.chat.id; session.chatId = chatId;
      const lines = ['⏳ Thinking…'];
      let statusMsg = null, lastEdit = 0, editTimer = null;
      const flush = () => { if (statusMsg) { lastEdit = Date.now(); this.edit(chatId, statusMsg.message_id, lines.slice(-12).join('\n')); } };
      const queueEdit = () => {
        const wait = Math.max(0, 1200 - (Date.now() - lastEdit));
        if (!editTimer) editTimer = setTimeout(() => { editTimer = null; flush(); }, wait);
      };
      const pushLine = line => { if (lines.at(-1) !== line) { lines.push(line); if (lines.length > 40) lines.splice(1, lines.length - 40); } queueEdit(); };
      session.stream = {
        status: status => { if (status && status !== 'Thinking') pushLine(`⚙️ ${status}`); },
        tool: event => {
          if (event.phase === 'proposal') {
            const cmdText = event.arguments?.command || event.arguments?.name || event.arguments?.path || '';
            pushLine(`🔧 ${event.name}${cmdText ? `: ${String(cmdText).slice(0, 180)}` : ''}`);
          } else if (event.phase === 'result') {
            const r = event.result || {};
            pushLine(r.denied ? `⛔ ${event.name} denied` : r.error ? `❌ ${event.name}: ${String(r.error).slice(0, 160)}` : `✅ ${event.name} done${r.exitCode !== undefined ? ` (exit ${r.exitCode})` : ''}${r.method ? ` (${r.method})` : ''}`);
          }
        }
      };
      this.typing(chatId);
      const typingTimer = setInterval(() => this.typing(chatId), 4000);
      let saved = null;
      try {
        statusMsg = await this.send(chatId, lines[0]).catch(() => null);
        const signal = session.controller.signal;
        let prompt = text, image;
        if (kind === 'photo') {
          saved = await this.receiveFile('photo', m.photo.at(-1), signal);
          image = imageData(readFileSync(saved.path));
          session.agent.addNote?.(`Telegram photo saved at ${saved.path}`);
        }
        const voiceFile = m.voice || m.audio;
        if (voiceFile) {
          if (voiceFile.duration > 600) throw new Error('Voice messages are limited to 10 minutes');
          lines[0] = '🎤 Deepgram STT…'; flush();
          saved = await this.receiveFile(kind, voiceFile, signal);
          const ext = extname(saved.name).toLowerCase();
          const audioName = ['.ogg', '.oga', '.mp3', '.mp4', '.m4a', '.wav', '.webm', '.flac'].includes(ext) ? saved.name : (m.voice ? 'voice.ogg' : 'audio.mp3');
          prompt = await transcribe(this.config, readFileSync(saved.path), audioName, { signal, fetchFn: this.fetchFn });
          await send(`🎤 তুমি বললে: ${prompt}`);
          session.agent.addNote?.(`Telegram ${kind} saved at ${saved.path}`);
          lines[0] = '⏳ Thinking…'; flush();
        } else if (kind && kind !== 'photo') {
          const file = m[kind];
          lines[0] = '📎 File নামছে…'; flush();
          saved = await this.receiveFile(kind, file, signal);
          const detail = `[Telegram ${kind} file saved: ${saved.path} (${saved.name}, ${(saved.size / 1024).toFixed(0)} KiB${saved.mime ? ', ' + saved.mime : ''})]`;
          prompt = text
            ? `${text}\n${detail}`
            : kind === 'video' || kind === 'video_note' || kind === 'animation'
              ? `এই video-টা দেখো/বিশ্লেষণ করো। দরকার হলে ffprobe/frame বের করে দেখো।\n${detail}`
              : `এই file-টা দেখো এবং কী আছে বলো।\n${detail}`;
          lines[0] = '⏳ Thinking…'; flush();
        }
        const reply = await session.agent.ask(prompt, { signal, image });
        await send(reply);
        // Safety net: if the reply mentions existing media/file paths but the
        // agent did not call send_file, attach them anyway.
        const mentioned = [...new Set(reply.match(/(?:~|\/home\/[a-z0-9_-]+)\/[\w./-]+\.(?:jpe?g|png|webp|gif|mp3|wav|m4a|flac|ogg|opus|mp4|mov|pdf|zip|apk|txt|md)/gi) || [])].slice(0, 3);
        for (const path of mentioned) {
          if (session.sentFiles?.has(path)) continue;
          try { await this.sendFile(chatId, path); (session.sentFiles ??= new Set()).add(path); } catch {}
        }
        const mode = session.voiceMode || 'off';
        if (mode === 'always' || (mode === 'auto' && voiceFile)) {
          try {
            await this.api('sendChatAction', { chat_id: chatId, action: 'record_voice' }).catch(() => {});
            const audio = await synthesize(this.config, reply, { signal, fetchFn: this.fetchFn });
            await this.sendAudio(chatId, audio, signal);
          } catch (e) { await send(`🔇 TTS হয়নি: ${e.message}`).catch(() => {}); }
        }
      }
      catch (e) {
        const cancelled = session.controller?.signal.aborted || e.name === 'AbortError' || e.message === 'Cancelled';
        const hint = /429|rate-limit/i.test(e.message || '') ? '\nএকটু অপেক্ষা করো, অথবা /provider দিয়ে অন্য provider / /model দিয়ে অন্য model নাও।' : '';
        await send(cancelled ? '⛔ Cancelled.' : `⚠️ Error: ${e.message}${saved ? `\n📎 File save হয়েছে: ${saved.path}` : ''}${hint}`).catch(() => {});
      }
      finally {
        clearInterval(typingTimer);
        if (editTimer) clearTimeout(editTimer);
        session.stream = null;
        session.controller = null;
        if (statusMsg) await this.remove(chatId, statusMsg.message_id);
      }
    })().catch(() => {}); // network failure already sanitized; do not leak token URLs
  }
  async start(signal) {
    if (!this.config.telegram.enabled || !this.config.telegram.token || !this.config.telegram.allowedUserIds.length) throw new Error('Enable telegram and configure TELEGRAM_BOT_TOKEN plus allowedUserIds first');
    // Connect phase: getMe proves token + connectivity. Transient failures
    // retry with backoff (a bridge that dies on the first network blip is
    // useless); a bad token fails fast with a clear message.
    let me = null, backoff = 2000;
    while (!me) {
      if (signal?.aborted) return;
      try { me = await this.api('getMe', {}, signal); }
      catch (e) {
        if (signal?.aborted || e.name === 'AbortError') return;
        if (e.code === 401 || e.code === 404) throw e;
        this.onLog(`Telegram connect retry: ${e.message}`);
        try { await this.sleep(backoff, signal); } catch { return; }
        backoff = Math.min(30000, backoff * 2);
      }
    }
    this.botUsername = me?.username;
    try { await this.api('setMyCommands', { commands: BOT_COMMANDS }, signal); }
    catch (e) { if (!signal?.aborted) this.onLog(`Telegram command menu update failed: ${e.message}`); }
    if (signal?.aborted) return;
    // Connected confirmation to every allowed owner (private chat). A user
    // who never pressed Start gets 403 — that must not kill the bridge.
    for (const id of [...new Set(this.config.telegram.allowedUserIds.map(String))]) {
      try { await this.send(id, connectedMessage(this.config, this.botUsername)); }
      catch (e) { this.onLog(`Telegram connected message to ${id} failed: ${e.message}`); }
      if (signal?.aborted) return;
    }
    // Inject channel: Muse-2 (main VM) appends JSON lines to
    // ~/.config/st-cli/inject.jsonl {chatId, text}; each becomes a synthetic
    // owner message so the agent actually receives it (bot-sent messages are
    // invisible to the agent itself). Local-file only, hence internal:true.
    const injectPath = join(homedir(), '.config', 'st-cli', 'inject.jsonl');
    let injectOffset = 0;
    try { injectOffset = statSync(injectPath).size; } catch {}
    const injectTimer = setInterval(async () => {
      try {
        const size = statSync(injectPath).size;
        if (size < injectOffset) { injectOffset = size; return; }
        if (size === injectOffset) return;
        const length = size - injectOffset;
        const buffer = Buffer.alloc(length);
        const fd = openSync(injectPath, 'r');
        try { readSync(fd, buffer, 0, length, injectOffset); } finally { closeSync(fd); }
        injectOffset = size;
        for (const line of buffer.toString().split('\n').filter(Boolean)) {
          try {
            const item = JSON.parse(line);
            if (item.observe) {
              // Shared-room context: record without replying, so the agent
              // sees Arena messages it would otherwise miss (bot-to-bot and
              // privacy-mode limits). Session key matches the group session.
              const owner = `${this.config.telegram.allowedUserIds[0]}:${item.chatId}`;
              const sess = this.ensureSession(owner);
              const note = `[Arena observe] ${String(item.text || '').slice(0, 4000)}`;
              if (sess.agent?.addNote) sess.agent.addNote(note);
              else { (sess.pendingNotes ??= []).push(note); if (sess.pendingNotes.length > 50) sess.pendingNotes.splice(0, sess.pendingNotes.length - 50); }
              continue;
            }
            if (typeof item.text !== 'string' || !item.text.trim()) continue;
            const chatId = Number(item.chatId || this.config.telegram.allowedUserIds[0]);
            if (!Number.isFinite(chatId) || chatId === 0) continue;
            await this.handle({ message: {
              date: Math.floor(Date.now() / 1000),
              from: { id: Number(this.config.telegram.allowedUserIds[0]) },
              chat: { id: chatId, type: chatId < 0 ? 'supergroup' : 'private' },
              text: item.text.slice(0, 200000)
            } }, { internal: true });
          } catch (e) { this.onLog(`Telegram inject line failed: ${e.message}`); }
        }
      } catch {}
    }, 3000);
    try {
      // Explicitly discard queued updates on each start. Never execute offline backlog.
      const old = await this.api('getUpdates', { offset: -1, timeout: 0, allowed_updates: ['message'] }, signal);
      let offset = old.length ? old.at(-1).update_id + 1 : 0;
      backoff = 2000;
      while (!signal?.aborted) {
        let updates;
        try {
          updates = await this.api('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] }, signal);
          backoff = 2000;
        } catch (e) {
          if (signal?.aborted || e.name === 'AbortError') break;
          if (e.code === 401 || e.code === 404) throw e;
          // 429/409/5xx/network: wait and keep polling instead of dying.
          this.onLog(`Telegram polling retry: ${e.message}`);
          try { await this.sleep(Math.min(30000, Math.max(backoff, (e.retryAfter || 0) * 1000)), signal); } catch { break; }
          backoff = Math.min(30000, backoff * 2);
          continue;
        }
        for (const update of updates) {
          if (update.update_id < offset) continue;
          offset = update.update_id + 1;
          // One bad update (e.g. a 429 on its reply) must not kill polling.
          try { await this.handle(update); }
          catch (e) { this.onLog(`Telegram update ${update.update_id} failed: ${e.message}`); }
        }
      }
    } finally {
      clearInterval(injectTimer);
      for (const s of this.sessions.values()) s.controller?.abort();
      await Promise.allSettled([...this.sessions.values()].map(s => s.task));
    }
  }
}
