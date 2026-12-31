import { readFileSync, mkdirSync, writeFileSync, statSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve, join } from 'node:path';

// Shared validation for owner instruction text (config keys and TUI saves).
export function validInstructionText(value, key) {
  if (typeof value !== 'string' || value.length > 200000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(value)) {
    throw new Error(`${key} must be a string of at most 200000 characters without control characters`);
  }
  return value;
}
export function validInstructionFile(value) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(value)) {
    throw new Error('systemPromptFile must be a path string of at most 4096 characters');
  }
  return value.trim();
}

export function configPath(env = process.env) {
  return env.ST_CLI_CONFIG || resolve(env.XDG_CONFIG_HOME || resolve(homedir(), '.config'), 'st-cli/config.json');
}
export function initConfig(path = configPath()) {
  const created = mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (created && process.platform !== 'win32') chmodSync(dirname(path), 0o700);
  writeFileSync(path, JSON.stringify({
    baseUrl: 'https://api.openai.com/v1',
    model: 'REPLACE_WITH_YOUR_MODEL',
    workspace: process.cwd(),
    allowExec: true,
    defaultInstructions: true,
    allowRoot: true,
    rootMethod: 'su',
    commandTimeoutMs: 30000,
    apiTimeoutMs: 90000,
    maxSteps: 0, // 0 = unlimited steps (owner order 2026-12-25)
    media: { provider: 'deepgram', sttModel: 'nova-3', sttLanguage: 'bn', transcriptionModel: '', ttsModel: 'flux-afsana-bn', ttsVoice: 'alloy', telegramVoiceReplies: false, voiceReplyMode: 'off' },
    telegram: { enabled: false, allowExec: true, allowedUserIds: [] }
  }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return path;
}
function validFallbackUrl(text) {
  try {
    const u = new URL(text.trim());
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || u.hostname.endsWith('.localhost');
    return !u.username && !u.password && !u.search && !u.hash &&
      (u.protocol === 'https:' || (u.protocol === 'http:' && local));
  } catch { return false; }
}
export function validateConfig(raw, env = process.env, { allowUnsetModel = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be a JSON object');
  // Startup: explicit env overrides > active saved provider > legacy root config.
  // The GUI may select a different saved provider for the current session.
  const state = raw.stCliProviders;
  const active = state?.version === 1 && typeof state.activeProviderId === 'string' && Array.isArray(state.providers)
    ? state.providers.find(p => p?.id === state.activeProviderId) : undefined;
  if (active && ['baseUrl', 'model', 'apiKey'].some(key => typeof active[key] !== 'string')) throw new Error('Invalid active saved provider');
  const c = {
    baseUrl: String(env.OPENAI_BASE_URL || (active ? active.baseUrl : raw.baseUrl || 'https://api.openai.com/v1')).trim(),
    model: env.OPENAI_MODEL || (active?.model ?? raw.model),
    apiKey: (env.OPENAI_API_KEY ?? active?.apiKey ?? '').trim(),
    approvalMode: raw.approvalMode === 'ask' ? 'ask' : 'turbo',
    effort: ['low', 'medium', 'high'].includes(raw.effort) ? raw.effort : 'auto',
    mouseScroll: raw.mouseScroll !== false,
    scrollStep: Number.isInteger(raw.scrollStep) ? Math.min(20, Math.max(1, raw.scrollStep)) : 3,
    favouriteModels: Array.isArray(raw.favouriteModels) ? raw.favouriteModels.filter(x => typeof x === 'string' && x.length <= 200).slice(0, 50) : [],
    defaultInstructions: raw.defaultInstructions !== false,
    ownerInstructions: raw.ownerInstructions === undefined ? '' : validInstructionText(raw.ownerInstructions, 'ownerInstructions'),
    systemPrompt: raw.systemPrompt === undefined ? '' : validInstructionText(raw.systemPrompt, 'systemPrompt'),
    systemPromptFile: raw.systemPromptFile === undefined ? '' : validInstructionFile(raw.systemPromptFile),
    workspace: resolve(raw.workspace || process.cwd()),
    allowExec: raw.allowExec !== false,
    allowRoot: raw.allowRoot !== false,
    rootMethod: raw.rootMethod || 'su',
    commandTimeoutMs: raw.commandTimeoutMs ?? 30000,
    apiTimeoutMs: raw.apiTimeoutMs ?? 90000,
    maxSteps: raw.maxSteps ?? 0, // 0 = unlimited (owner order)
    maxTokens: raw.maxTokens ?? 8192,
    maxOutputBytes: 24000,
    maxHistoryChars: Number.isInteger(raw.maxHistoryChars) && raw.maxHistoryChars >= 0 ? raw.maxHistoryChars : 0, // 0 = unlimited (owner order)
    media: {
      // Deepgram is the built-in voice layer (STT + TTS) for Telegram, so
      // voice works with any chat model. Key from DEEPGRAM_API_KEY env or
      // the .env beside config.json; never stored in config.json itself.
      provider: raw.media?.provider === 'openai' ? 'openai' : 'deepgram',
      deepgramApiKey: env.DEEPGRAM_API_KEY || '',
      sttModel: raw.media?.sttModel || 'nova-3',
      sttLanguage: raw.media?.sttLanguage || 'bn',
      transcriptionModel: raw.media?.transcriptionModel || '',
      ttsModel: raw.media?.ttsModel || 'flux-afsana-bn',
      ttsVoice: raw.media?.ttsVoice || 'alloy',
      telegramVoiceReplies: raw.media?.telegramVoiceReplies === true,
      voiceReplyMode: ['off', 'auto', 'always'].includes(raw.media?.voiceReplyMode)
        ? raw.media.voiceReplyMode : (raw.media?.telegramVoiceReplies === true ? 'auto' : 'off')
    },
    fallbacks: (state?.version===1&&Array.isArray(state.providers)?state.providers:[])
      .filter(p => p && p.id !== state.activeProviderId && typeof p.baseUrl === 'string' &&
        typeof p.model === 'string' && p.model.trim() && validFallbackUrl(p.baseUrl))
      .slice(0, 4)
      .map(p => ({ name: typeof p.name === 'string' ? p.name : p.id, baseUrl: p.baseUrl.trim().replace(/\/+$/, ''), model: p.model.trim(), apiKey: typeof p.apiKey === 'string' ? p.apiKey : '' })),
    telegram: {
      enabled: raw.telegram?.enabled === true,
      allowExec: raw.telegram?.allowExec !== false,
      allowedUserIds: raw.telegram?.allowedUserIds || [],
      // Group mode (e.g. Arena): bot answers in whitelisted group chats,
      // only when mentioned / commanded, only from whitelisted users.
      allowedChatIds: raw.telegram?.allowedChatIds || [],
      groupUserIds: raw.telegram?.groupUserIds || [],
      token: env.TELEGRAM_BOT_TOKEN || ''
    }
  };
  // Remember which values came from the environment so the TUI can say so (spec 13).
  c.envOverrides = [['OPENAI_API_KEY', env.OPENAI_API_KEY !== undefined], ['OPENAI_BASE_URL', !!env.OPENAI_BASE_URL], ['OPENAI_MODEL', !!env.OPENAI_MODEL]]
    .filter(([, on]) => on).map(([name]) => name);
  let u;
  try { u = new URL(c.baseUrl); } catch { throw new Error('baseUrl must be an absolute URL ending in the API version path, e.g. /v1'); }
  if (u.username || u.password || u.search || u.hash) throw new Error('baseUrl must not include credentials, query or fragment');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (local || raw.allowInsecureHttp === true))) {
    throw new Error('Use HTTPS; non-loopback HTTP requires allowInsecureHttp: true (credentials are exposed)');
  }
  c.baseUrl = u.href.replace(/\/+$/, '');
  if (typeof c.model !== 'string' || !c.model.trim() || c.model.trim().startsWith('REPLACE_')) {
    if (!allowUnsetModel) throw new Error('Set model in config or OPENAI_MODEL');
    c.model = '';
  } else {
    c.model = c.model.trim();
    if (c.model.length > 256 || /[\u0000-\u001f\u007f]/.test(c.model)) throw new Error('Invalid model name');
  }
  if (typeof raw.workspace !== 'undefined' && typeof raw.workspace !== 'string')
    throw new Error('workspace must be a directory path string');
  let workspaceStat;
  try { workspaceStat = statSync(c.workspace); } catch { /* reported below */ }
  if (!workspaceStat?.isDirectory()) throw new Error(`workspace must be an existing directory: ${c.workspace}`);
  for (const [key, min, max] of [['commandTimeoutMs', 100, 300000], ['apiTimeoutMs', 100, 300000], ['maxSteps', 0, 100000], ['maxTokens', 1, 100000]]) {
    if (!Number.isInteger(c[key]) || c[key] < min || c[key] > max) throw new Error(`Invalid ${key}: expected integer ${min}..${max}`);
  }
  if (!['su', 'sudo'].includes(c.rootMethod)) throw new Error('rootMethod must be su or sudo');
  if (!Array.isArray(c.telegram.allowedUserIds) || c.telegram.allowedUserIds.some(x => !/^[1-9]\d*$/.test(String(x)))) throw new Error('telegram.allowedUserIds must contain positive numeric Telegram user IDs');
  if (!Array.isArray(c.telegram.allowedChatIds) || c.telegram.allowedChatIds.some(x => !/^-?[1-9]\d*$/.test(String(x)))) throw new Error('telegram.allowedChatIds must contain numeric Telegram chat IDs');
  if (!Array.isArray(c.telegram.groupUserIds) || c.telegram.groupUserIds.some(x => !/^[1-9]\d*$/.test(String(x)))) throw new Error('telegram.groupUserIds must contain positive numeric Telegram user IDs');
  for (const key of ['transcriptionModel', 'ttsModel', 'ttsVoice', 'sttModel', 'sttLanguage']) {
    if (typeof c.media[key] !== 'string' || c.media[key].length > 200) throw new Error(`Invalid media.${key}`);
  }
  c.telegram.allowedUserIds = c.telegram.allowedUserIds.map(String);
  c.telegram.allowedChatIds = c.telegram.allowedChatIds.map(String);
  c.telegram.groupUserIds = c.telegram.groupUserIds.map(String);
  return c;
}
export function loadConfig(path = configPath(), env = process.env, opts = {}) {
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) {
    if (opts.allowMissing && e.code === 'ENOENT') raw = {};
    else throw new Error(`Configuration: ${e.message}. File: ${path}. First run: st-cli init`);
  }
  // Telegram token saved by setup lives in .env beside config.json.
  if (!env.TELEGRAM_BOT_TOKEN || !env.DEEPGRAM_API_KEY) {
    try {
      const envText = readFileSync(join(dirname(path), '.env'), 'utf8');
      const pick = name => envText.match(new RegExp(`^${name}=(.+)$`, 'm'))?.[1].trim().replace(/^(['"])(.*)\1$/, '$2');
      env = { ...env, TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN || pick('TELEGRAM_BOT_TOKEN'), DEEPGRAM_API_KEY: env.DEEPGRAM_API_KEY || pick('DEEPGRAM_API_KEY') };
    } catch {}
  }
  let config;
  try { config = validateConfig(raw, env, opts); }
  catch (e) { throw new Error(`Configuration: ${e.message}. File: ${path}. First run: st-cli init`); }
  // The Agent resolves systemPromptFile and global skills against this dir.
  config.configFile = path;
  config.configDir = dirname(path);
  return config;
}
