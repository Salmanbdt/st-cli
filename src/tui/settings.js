import { readFileSync, writeFileSync, renameSync, unlinkSync, existsSync, mkdirSync, rmdirSync, chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { configPath, validateConfig, initConfig, validInstructionText, validInstructionFile } from '../config.js';
import { createStorageAdapter } from '../features/windows-storage.js';
export class Settings {
  constructor(config, { path = configPath(), env = process.env, storageAdapter } = {}) {
    this.config = config; this.path = path; this.env = env;
    this.storage = storageAdapter || createStorageAdapter({ onPermissionWarning: warning => {
      this.storageWarning = warning; this.onPermissionWarning?.(warning);
    } });
    if (this.storage.windows) this.storage.safePath(path);
    let raw = {};
    try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    this.theme = ['dark', 'light', 'auto'].includes(raw.theme) ? raw.theme : 'auto';
    this.mouseScroll = raw.mouseScroll !== false;
    this.scrollStep = Number.isInteger(raw.scrollStep) ? Math.min(20, Math.max(1, raw.scrollStep)) : 3;
    this.effort = ['low', 'medium', 'high'].includes(raw.effort) ? raw.effort : 'auto';
    this.favouriteModels = Array.isArray(raw.favouriteModels)
      ? raw.favouriteModels.filter(x => typeof x === 'string' && x.trim() && x.length <= 200).slice(0, 50) : [];
    // Approval ask is OFF by default (Turbo), exactly as validateConfig and
    // the agent resolve it; only an explicit "ask" turns prompts back on.
    // (This used to flip a fresh config to Ask, contradicting both.)
    config.approvalMode = raw.approvalMode === 'ask' ? 'ask' : 'turbo';
  }
  save(patch) {
    if (Object.keys(patch).some(k => !['theme', 'model', 'allowExec', 'approvalMode', 'allowRoot', 'systemPrompt', 'systemPromptFile', 'defaultInstructions', 'ownerInstructions', 'mouseScroll', 'scrollStep', 'effort', 'favouriteModels'].includes(k))) throw new Error('Unsupported TUI setting');
    if ('mouseScroll' in patch && typeof patch.mouseScroll !== 'boolean') throw new Error('mouseScroll must be true or false');
    if ('scrollStep' in patch && (!Number.isInteger(patch.scrollStep) || patch.scrollStep < 1 || patch.scrollStep > 20)) throw new Error('scrollStep must be an integer 1..20');
    if ('effort' in patch && !['auto', 'low', 'medium', 'high'].includes(patch.effort)) throw new Error('effort must be auto, low, medium or high');
    if ('favouriteModels' in patch && (!Array.isArray(patch.favouriteModels) || patch.favouriteModels.length > 50 || patch.favouriteModels.some(x => typeof x !== 'string' || !x.trim() || x.length > 200))) throw new Error('Invalid favouriteModels');
    if ('allowRoot' in patch && typeof patch.allowRoot !== 'boolean') throw new Error('allowRoot must be true or false');
    if ('allowExec' in patch && typeof patch.allowExec !== 'boolean') throw new Error('allowExec must be true or false');
    if ('approvalMode' in patch && !['ask', 'turbo'].includes(patch.approvalMode)) throw new Error('Invalid approval mode');
    if ('defaultInstructions' in patch && typeof patch.defaultInstructions !== 'boolean') throw new Error('defaultInstructions must be true or false');
    if ('ownerInstructions' in patch) validInstructionText(patch.ownerInstructions, 'ownerInstructions');
    if ('systemPrompt' in patch) validInstructionText(patch.systemPrompt, 'systemPrompt');
    if ('systemPromptFile' in patch) validInstructionFile(patch.systemPromptFile);
    if (patch.theme && !['dark', 'light', 'auto'].includes(patch.theme)) throw new Error('Theme must be dark, light or auto');
    if ('model' in patch && (typeof patch.model !== 'string' || !patch.model.trim() || patch.model.length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(patch.model))) throw new Error('Invalid model ID');
    if (!existsSync(this.path)) initConfig(this.path);
    const lock = `${this.path}.providers-lock`;
    try {
      mkdirSync(lock, { mode: 0o700 });
      if (!this.storage.windows) chmodSync(lock, 0o700);
    } catch { throw new Error('Config busy; finish the other configuration change and retry'); }
    try {
    const raw = { ...JSON.parse(readFileSync(this.path, 'utf8')), ...patch };
    // Explicit UI selection wins for this session, but never modifies the user's environment.
    const env = { ...this.env };
    if ('model' in patch || this.sessionModel) delete env.OPENAI_MODEL;
    if (this.sessionProvider) { delete env.OPENAI_BASE_URL; delete env.OPENAI_API_KEY; }
    const validated = validateConfig(raw, env, { allowUnsetModel: true });
    const temp = `${this.path}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(raw, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      if (!this.storage.windows) chmodSync(temp, 0o600);
      renameSync(temp, this.path);
      if (this.storage.windows) {
        this.storageTask = this.storage.protect(this.path).catch(() => {
          this.storageWarning = 'Native Windows permissions unverified';
          this.onPermissionWarning?.(this.storageWarning);
        });
      }
    } finally { try { unlinkSync(temp); } catch { /* already moved */ } }
    Object.assign(this.config, validated);
    this.config.approvalMode = raw.approvalMode === 'ask' ? 'ask' : 'turbo';
    if ('model' in patch) this.sessionModel = patch.model;
    if ('theme' in patch) this.theme = patch.theme;
    if ('mouseScroll' in patch) this.mouseScroll = patch.mouseScroll;
    if ('scrollStep' in patch) this.scrollStep = patch.scrollStep;
    if ('effort' in patch) this.effort = patch.effort;
    if ('favouriteModels' in patch) this.favouriteModels = [...patch.favouriteModels];
    if ('model' in patch && this.env.OPENAI_MODEL) return 'Model saved. OPENAI_MODEL will override it on next launch; unset it to keep this selection.';
    return 'Settings saved.';
    } finally { rmdirSync(lock); }
  }
}
