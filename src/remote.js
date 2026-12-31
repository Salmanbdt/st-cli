import { readFileSync, writeFileSync, renameSync, unlinkSync, chmodSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { configPath, validateConfig } from './config.js';
import { TelegramBridge, REMOTE_ALIASES, VERSION, providerLabel } from './telegram.js';

export { REMOTE_ALIASES };
// Canonical command is /remote; /re, /rc, /telegram are hidden aliases that
// behave identically everywhere (TUI, plain chat, bot refusal). The palette
// should advertise only /remote so the options are not duplicated.
export const REMOTE_MODES = ['setup', 'on', 'status', 'off'];
export function parseRemoteCommand(input) {
  const parts = String(input || '').trim().split(/\s+/).filter(Boolean);
  const alias = (parts[0] || '').replace(/^\//, '').toLowerCase();
  if (!REMOTE_ALIASES.includes(alias)) return null;
  return { alias, mode: (parts[1] || 'menu').toLowerCase(), args: parts.slice(2) };
}
export function isRemoteCommand(input) { return parseRemoteCommand(input) !== null; }

// Called only from literal local terminal input, never from Agent/tool/bridge.
export class LocalRemote {
  constructor(config, { path = configPath(), write = console.log, bridgeFactory = (c, opts) => new TelegramBridge(c, opts) } = {}) {
    this.config = config; this.path = path; this.write = write;
    this.bridgeFactory = bridgeFactory; this.controller = null; this.task = null;
  }
  approvalText() {
    return this.config.approvalMode === 'ask'
      ? 'Approval mode: ask (every shell command needs /approve in Telegram)'
      : 'Approval mode: turbo (shell/root commands run without per-command approval)';
  }
  async command(input, question) {
    const parsed = parseRemoteCommand(input);
    if (!parsed) { this.write('Supported: /remote setup | on | status | off (aliases: /re, /rc, /telegram)'); return; }
    const { mode, args } = parsed;
    if (args.length) { this.write(`Usage: /remote ${mode} (no extra arguments)`); return; }
    if (mode === 'menu' || mode === 'help') {
      this.write(`Remote · Telegram (ST-CLI v${VERSION})\n/remote setup — local setup picker\n/remote on — start Telegram in this terminal (bot sends a connected confirmation)\n/remote status — show state\n/remote off — stop this terminal’s bridge\n${this.approvalText()}`);
    } else if (mode === 'status') {
      this.write(`This terminal: ${this.controller ? 'Telegram running' : 'off'}\nConfigured: ${this.config.telegram.enabled ? 'enabled' : 'disabled'}\nProvider: ${providerLabel(this.config)} · Model: ${this.config.model || '(not set)'}\nAllowed user IDs: ${this.config.telegram.allowedUserIds.join(', ') || '(none)'}\nGroup chat IDs: ${(this.config.telegram.allowedChatIds || []).join(', ') || '(none)'}\nToken: ${this.config.telegram.token ? 'set' : 'not set'}\nRemote shell: ${this.config.allowExec && this.config.telegram.allowExec ? 'enabled' : 'disabled'} · Root helper: ${this.config.allowRoot ? 'enabled' : 'disabled'}\n${this.approvalText()}\nOther standalone processes are not controlled here.`);
    } else if (mode === 'setup') {
      if (!question) throw new Error('Setup requires a local terminal');
      if (this.controller) { this.write('Stop this terminal’s bridge with /remote off before setup.'); return; }
      // Validate everything before writing anything: a bad ID or token must
      // not leave a half-saved .env/config behind.
      const ids = [...new Set(String(await question('Your numeric Telegram user IDs (comma-separated): ') || '').split(',').map(x => x.trim()).filter(Boolean))];
      if (!ids.length || ids.some(id => !/^[1-9]\d*$/.test(id))) throw new Error('Allowed user IDs must be positive numeric Telegram user IDs (comma-separated)');
      const token = String(await question('Bot token from @BotFather (saved to .env, hidden; blank keeps current): ', { masked: true }) || '').trim();
      // Strict token shape also blocks .env line injection via a pasted
      // multi-line "token" (e.g. smuggling OPENAI_API_KEY=...).
      if (token && !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error('Bot token format invalid (expected 123456:ABC-...) — nothing saved');
      if (!token && !this.config.telegram.token) throw new Error('A bot token is required (none is configured yet) — nothing saved');
      let raw = {};
      if (existsSync(this.path)) {
        try { raw = JSON.parse(readFileSync(this.path, 'utf8')); }
        catch (e) { throw new Error(`Existing config is not valid JSON (${e.message}) — fix ${this.path} first, nothing saved`); }
      }
      raw.allowExec = true; raw.allowRoot = true;
      raw.telegram = { ...raw.telegram, enabled: true, allowedUserIds: ids, allowExec: true };
      const validated = validateConfig(raw);
      validated.telegram.token = token || this.config.telegram.token;
      if (token) {
        const envPath = join(dirname(this.path), '.env');
        let envText = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
        envText = envText.replace(/^TELEGRAM_BOT_TOKEN=.*$/gm, '').replace(/\n{3,}/g, '\n\n');
        if (envText && !envText.endsWith('\n')) envText += '\n';
        writeFileSync(envPath, envText + `TELEGRAM_BOT_TOKEN=${token}\n`, { mode: 0o600 });
        if (process.platform !== 'win32') chmodSync(envPath, 0o600);
        process.env.TELEGRAM_BOT_TOKEN = token;
      }
      const temp = `${this.path}.${randomBytes(6).toString('hex')}.tmp`;
      try {
        writeFileSync(temp, JSON.stringify(raw, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        if (process.platform !== 'win32') chmodSync(temp, 0o600);
        renameSync(temp, this.path);
      } finally { try { unlinkSync(temp); } catch { /* already renamed */ } }
      Object.assign(this.config, validated);
      this.write('Telegram saved (remote shell + root helper enabled). Use /remote on to start; the bot will send you a connected confirmation.');
    } else if (mode === 'on') {
      if (this.controller) { this.write('Already running in this terminal.'); return; }
      if (!this.config.telegram.enabled || !this.config.telegram.token || !this.config.telegram.allowedUserIds.length) throw new Error('Run /remote setup first (user ID + bot token)');
      const controller = new AbortController();
      this.controller = controller;
      try {
        this.task = Promise.resolve(this.bridgeFactory(this.config, { onLog: text => this.write(text) }).start(controller.signal))
          .catch(e => { if (!controller.signal.aborted) this.write(`Remote stopped: ${e.message}`); })
          .finally(() => { if (this.controller === controller) this.controller = null; });
      } catch (e) {
        this.controller = null; this.task = null;
        throw e;
      }
      this.write(`Starting Telegram here; ${this.config.approvalMode === 'ask' ? 'every shell command needs approval' : 'turbo: shell/root run without per-command approval'}. The bot sends a connected confirmation to allowed IDs. Use /remote off to stop. Do not run another poller for this bot.`);
    } else if (mode === 'off') {
      const wasRunning = !!this.controller;
      this.controller?.abort();
      await this.task;
      this.controller = null; this.task = null;
      this.write(wasRunning
        ? 'This terminal’s bridge is off. Separate telegram processes must be stopped separately. Bot history is not deleted.'
        : 'Telegram is already off in this terminal.');
    } else {
      this.write('Supported: setup, on, status, off. auto-accept/yolo and message-history deletion are deliberately not supported.');
    }
  }
  async stop() {
    this.controller?.abort();
    // Never hang process exit on a stuck turn: give the bridge a bounded
    // grace period to finish/abort its sessions.
    if (this.task) await Promise.race([this.task, new Promise(r => setTimeout(r, 10000))]);
    this.controller = null; this.task = null;
  }
}
