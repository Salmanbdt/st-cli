import { createStore } from './store.js';
import { connect, fail, ProviderError, redact, validateProvider } from './transport.js';
export { ProviderError };
export { CONFIG_KEY } from './store.js';

/**
 * Isolated provider workflow. Draft handles/proof are opaque and process-local.
 * Call updateDraft on EVERY edit, including an edit restored to its old value.
 */
export function createProviderManager({
  configPath,
  onPermissionWarning,
  timeoutMs = 10000,
  maxResponseBytes = 256 * 1024,
  maxModels = 1000
} = {}) {
  for (const [v, min, max] of [[timeoutMs, 1, 30000], [maxResponseBytes, 128, 1024 * 1024], [maxModels, 1, 1000]]) {
    if (!Number.isInteger(v) || v < min || v > max) fail('INVALID_LIMITS');
  }
  const store = createStore(configPath, { onPermissionWarning });
  const drafts = new WeakMap();
  const options = { timeoutMs, maxResponseBytes, maxModels };
  const get = handle => drafts.get(handle) || fail('INVALID_DRAFT');
  const summary = p => Object.freeze({
    id: redact(p.id, p.apiKey), name: redact(p.name, p.apiKey),
    baseUrl: redact(p.baseUrl, p.apiKey), model: redact(p.model, p.apiKey),
    apiKey: p.apiKey ? '********' : 'notset'
  });
  function createDraft(fields) {
    const handle = Object.freeze({});
    drafts.set(handle, { fields: validateProvider(fields), revision: 0, proof: null, saving: false });
    return handle;
  }
  function updateDraft(handle, patch) {
    const draft = get(handle);
    if (draft.saving) fail('SAVE_IN_PROGRESS');
    // Invalidate even when the edit is invalid or identical.
    draft.revision++;
    draft.proof = null;
    draft.fields = validateProvider({ ...draft.fields, ...patch });
    return summary(draft.fields);
  }
  async function listModels(handle, { signal } = {}) {
    const fields = get(handle).fields;
    return connect(fields, { ...options, signal }, false);
  }
  async function testConnection(handle, { signal } = {}) {
    const draft = get(handle);
    if (draft.saving) fail('SAVE_IN_PROGRESS');
    draft.proof = null;
    const revision = ++draft.revision;
    const fields = validateProvider(draft.fields, true);
    await connect(fields, { ...options, signal }, true);
    if (draft.revision !== revision) fail('DRAFT_CHANGED');
    draft.proof = revision;
    return Object.freeze({ ok: true, provider: summary(fields) });
  }
  async function save(handle, { activate = false } = {}) {
    const draft = get(handle);
    if (draft.saving) fail('SAVE_IN_PROGRESS');
    const revision = draft.revision;
    const fields = draft.fields;
    const check = () => {
      if (draft.proof !== revision || draft.revision !== revision) fail('TEST_REQUIRED');
    };
    check();
    // Hold the draft immutable through async disk I/O. Callers must await save.
    draft.saving = true;
    try {
      await store.update(state => {
        check();
        const providers = state.providers.filter(p => p.id !== fields.id);
        if (providers.length >= 100) fail('TOO_MANY_PROVIDERS');
        providers.push(fields);
        return { ...state, providers, activeProviderId: activate ? fields.id : state.activeProviderId };
      });
      return summary(fields);
    } finally {
      draft.saving = false;
    }
  }
  async function list() {
    const { state } = await store.read();
    return Object.freeze({
      activeProviderId: state.activeProviderId === null ? null :
        summary(state.providers.find(p => p.id === state.activeProviderId)).id,
      providers: Object.freeze(state.providers.map(summary))
    });
  }
  async function loadDraft(id) {
    const { state } = await store.read();
    const fields = state.providers.find(p => p.id === id);
    if (!fields) fail('PROVIDER_NOT_FOUND');
    return createDraft(fields);
  }
  async function activate(id) {
    await store.update(state => {
      if (!state.providers.some(p => p.id === id)) fail('PROVIDER_NOT_FOUND');
      return { ...state, activeProviderId: id };
    });
  }
  // Deliberately privileged interface for sending requests, never for rendering/logging.
  async function getActiveProvider() {
    const { state } = await store.read();
    const p = state.providers.find(p => p.id === state.activeProviderId);
    return p ? Object.freeze({ ...p }) : null;
  }
  return Object.freeze({
    createDraft, loadDraft, updateDraft, listModels, testConnection, save, list, activate, getActiveProvider,
    summarizeDraft: handle => summary(get(handle).fields)
  });
}
