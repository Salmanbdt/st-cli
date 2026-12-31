import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createProviderManager } from '../features/providers/index.js';
import { PROVIDER_PRESETS, presetById } from '../features/providers/presets.js';
import { SessionStore } from '../features/sessions/session-store.js';
import { McpRegistry } from '../features/mcp/registry.js';
import { loadMcpClients } from '../features/mcp/client.js';
import { PlanMode } from '../features/foundation/plan-mode.js';
import { PermissionStore } from '../features/permissions/index.js';
import { parseMcpTarget, suggestMcpName, toServer } from '../features/mcp/target.js';
import { validateId } from '../features/mcp/registry.js';
import { argSummary, resultText } from './blocks.js';

// The runtime owns persisted conversation barriers and privileged feature handles.
// No privileged provider record or MCP environment is returned to a panel.
export class UiRuntime {
  constructor(app, { home = process.env.ST_CLI_HOME || join(homedir(), '.st-cli'),
    providers, store, registry, loadClients = loadMcpClients, permissions } = {}) {
    this.app = app; this.home = home;
    this.providers = providers || createProviderManager({ configPath: app.settings.path });
    this.registry = registry || new McpRegistry(join(home, 'mcp.json'));
    this.injectedStore = store; this.loadClients = loadClients;
    this.plan = new PlanMode(); this.clients = new Map(); this.dispatch = new Map();
    this.rules = []; this.secrets = []; this.queue = Promise.resolve(); this.current = null;
    this.configQueue = Promise.resolve();
    this.toolSequence = 0;
    this.mcpGeneration = 0; this.connectionTasks = new Map(); this.mcpStates = new Map(); this.mcpToolCounts = new Map();
    this.permissions = permissions || new PermissionStore(join(home, 'permissions.json'));
  }
  get approvalMode() { return this.app.config.approvalMode === 'turbo' ? 'turbo' : 'ask'; }
  async collectSecrets() {
    let raw = {};
    try { raw = JSON.parse(await readFile(this.app.settings.path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error('Cannot read private config'); }
    const registry = await this.registry.load();
    this.secrets = [...new Set([
      this.app.config.apiKey, this.app.config.telegram?.token,
      ...(raw.stCliProviders?.providers || []).map(p => p.apiKey),
      ...Object.values(registry.servers).flatMap(s => [...Object.values(s.env || {}), ...Object.values(s.headers || {})])
    ].filter(v => typeof v === 'string' && v.length))];
    this.store = this.injectedStore || new SessionStore({ directory: join(this.home, 'sessions'), secrets: this.secrets });
  }
  async start() {
    // Called after terminal.start()/first draw. MCP initialization runs in the
    // background; it never blocks the composer or other server connections.
    await this.collectSecrets();
    if (this.app.closed) return;
    // config.js already resolved active provider + explicit environment overrides.
    // Only a local GUI selection is allowed to override those runtime values.
    await this.providerLabel(); await this.loadRules().catch(() => {});
    await this.discover(); await this.permissionWarnings();
  }
  /** Name of the saved provider behind the current endpoint, for the model line. */
  async providerLabel() {
    try {
      const { providers } = await this.providers.list();
      const match = providers.find(p => p.baseUrl === this.app.config.baseUrl && p.model === this.app.config.model) || providers.find(p => p.baseUrl === this.app.config.baseUrl);
      if (match) { this.app.providerLabel = match.name; this.app.changed?.(); }
    } catch { /* host name fallback */ }
  }
  async permissionWarnings() {
    try {
      const adapter = await import('../features/windows-storage.js');
      const warnings = adapter.drainStorageWarnings?.() || adapter.getStorageWarnings?.() || [];
      if (warnings.length) {
        this.app.permissionWarning = warnings.map(w => typeof w === 'string' ? w : w.message || 'Windows permissions unverified').join(' · ');
        this.app.add(this.app.permissionWarning, 'warning');
      }
    } catch { /* Adapter is optional on the unchanged POSIX feature modules. */ }
  }
  async syncProvider() {
    const active = await this.providers.getActiveProvider();
    if (active) {
      // An explicit GUI selection replaces any startup environment override.
      Object.assign(this.app.config, { apiKey: active.apiKey, baseUrl: active.baseUrl, model: active.model, envOverrides: [] });
      this.app.providerLabel = active.name;
      this.app.settings.sessionModel = active.model;
      this.app.settings.sessionProvider = true;
      if (!this.secrets.includes(active.apiKey)) this.secrets.push(active.apiKey);
      this.app.refreshAgent();
    }
  }
  serializeConfig(work) {
    const result = this.configQueue.then(work);
    this.configQueue = result.catch(() => {});
    return result;
  }
  flush() {
    const messages = structuredClone(this.app.agent.messages.filter(m => ['user', 'assistant', 'tool'].includes(m.role)));
    const result = this.queue.then(async () => {
      if (!messages.length && !this.current) return;
      if (!this.store) await this.collectSecrets();
      if (!this.current) this.current = await this.store.create(`Chat ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`);
      this.current = await this.store.save(this.current.id, messages, { expectedRevision: this.current.revision });
    });
    this.queue = result.catch(() => {});
    result.finally(() => this.permissionWarnings()).catch(() => {});
    return result;
  }
  async fresh(name) {
    await this.flush();
    if (!this.store) await this.collectSecrets();
    const next = await this.store.create(name);
    await this.closeClients();
    this.current = next; this.plan.reset();
    this.app.agent.messages = this.app.agent.messages.slice(0, 1);
    this.app.entries = []; this.app.scroll = 0;
    this.app.add(`Session: ${next.name}`, 'heading');
    await this.discover();
  }
  async showSessions(query = '') {
    await this.flush();
    if (!this.store) await this.collectSecrets();
    const { sessions, errors } = await this.store.list();
    errors.forEach(e => this.app.add(`Session warning: ${e.code || 'unreadable record'}`, 'warning'));
    this.app.panelOpen('sessions', 'Resume session', sessions.map(s => ({
      id: s.name, sessionId: s.id, description: `${s.updatedAt.slice(0, 16).replace('T', ' ')} · ${s.messageCount} messages`
    })), 'Search by name or date · old sessions are retained');
    if (query) this.app.panel.query = query;
  }
  async resume(id) {
    await this.flush();
    const next = await this.store.resume(id);
    await this.closeClients();
    this.current = next; this.plan.reset();
    this.app.agent.messages = [...this.app.agent.messages.slice(0, 1), ...next.messages];
    this.app.entries = []; this.app.add(`Session: ${next.name}`, 'heading');
    // Same blocks as live: purple user bar, plain answers, tool chips (no JSON).
    let pending = [];
    for (const m of next.messages) {
      const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map(p => p?.text || '').join('\n') : '';
      if (m.role === 'user') this.app.add(text, 'user');
      else if (m.role === 'assistant') {
        if (text) this.app.add(text, 'answer');
        pending = (m.tool_calls || []).map(call => {
          let args = {}; try { args = JSON.parse(call.function?.arguments || '{}'); } catch { /* shown as name only */ }
          return this.app.toolEntry(call.function?.name || 'tool', args);
        });
      } else if (m.role === 'tool') {
        const entry = pending.shift() || this.app.toolEntry('tool', {});
        let result = text; try { result = JSON.parse(text); } catch { /* plain text */ }
        this.app.finishTool(entry, result);
      }
    }
    this.app.panel = null;
    await this.discover();
  }
  async export(destination) {
    await this.flush();
    if (!this.current) { this.app.add('Nothing to export yet. Start a conversation or /new.'); return; }
    const path = destination || await this.app.question('Local destination (.md for Markdown, .txt for text). Existing files are never overwritten.', 'Export session');
    if (!path.trim()) { this.app.add('Export cancelled (no destination).', 'muted'); return; }
    const result = await this.store.export(this.current.id, { path: resolve(path.trim()), format: /\.txt$/i.test(path) ? 'text' : 'markdown' });
    this.app.add(`Exported locally: ${result.path}`);
  }
  async showAgents() {
    const { activeProviderId, providers } = await this.providers.list();
    this.app.panelOpen('agents', 'Agents · providers', [
      { id: '+ Add provider', action: 'add', description: 'Name → endpoint → key → model (auto TEST + save)' },
      ...providers.map(p => ({ id: p.name, active: p.id === activeProviderId, providerId: p.id, description: `${p.model} · Enter to manage` })),
      { header: true, id: 'Presets · one-tap endpoints (key from env or paste)', description: '' },
      ...PROVIDER_PRESETS.map(p => ({ id: `+ ${p.name}`, action: 'preset', presetId: p.id, description: `${p.model} · ${p.note} · key: $${p.envKey}` }))
    ], 'Local only · no account or subscription required');
    this.app.panel.placeholder = 'Type to search providers…';
  }
  async manageProvider(id) {
    const { providers } = await this.providers.list(); const p = providers.find(p => p.id === id);
    this.app.panelOpen('provider-manage', `Manage · ${p.name}`, [
      { id: 'Switch to provider', action: 'activate', providerId: id, description: p.model },
      { id: 'Edit and retest', action: 'edit', providerId: id, description: 'Step by step · stored key stays masked' },
      { id: 'Back', action: 'back', description: 'Provider list' }
    ]);
  }
  async providerForm(id, presetId) {
    const handle = id ? await this.providers.loadDraft(id) : null;
    const preset = presetId ? presetById(presetId) : null;
    const summary = handle ? this.providers.summarizeDraft(handle) : { id: `p-${randomUUID().slice(0, 8)}`, name: preset?.name || '', baseUrl: preset?.baseUrl || '', model: preset?.model || '' };
    this.app.panel = { type: 'provider-form', title: id ? `Edit provider · ${summary.name}` : preset ? `Add preset · ${preset.name}` : 'Add provider', index: preset ? 2 : 0,
      // Preset key comes from the environment when set; never hardcoded.
      fields: { name: summary.name, baseUrl: summary.baseUrl, apiKey: preset ? (process.env[preset.envKey] || '') : '', model: summary.model },
      providerId: summary.id, handle, maskedStoredKey: !!handle, revision: 0, tested: false, result: '',
      labels: ['Provider name', 'Endpoint', 'API key (masked)', 'Select model'] };
    this.app.schedule();
  }
  editProvider(p, field, value) {
    p.fields[field] = value; p.revision++; p.tested = false; p.result = 'Draft changed · TEST required';
    p.models = [];
    // Invalidate opaque proof on every edit, including invalid or reverted edits.
    if (p.handle) {
      try { this.providers.updateDraft(p.handle, { [field]: value }); } catch { /* form remains editable */ }
    }
    if (field === 'baseUrl' || field === 'apiKey') {
      p.discoveryController?.abort();
    }
  }
  providerHandle(p) {
    if (!p.handle) p.handle = this.providers.createDraft({ id: p.providerId, ...p.fields });
    else {
      // A blank masked key means preserve the opaque stored value.
      const fields = { ...p.fields }; if (p.maskedStoredKey && !fields.apiKey) delete fields.apiKey;
      this.providers.updateDraft(p.handle, fields);
    }
    return p.handle;
  }
  discoverModels(p) {
    if (p.loading) return Promise.resolve(p.models || []);
    p.discoveryController?.abort();
    const revision = p.revision; const controller = new AbortController(); p.discoveryController = controller;
    p.result = 'Fetching model list…'; this.app.schedule();
    p.discoveryTask = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      if (p.revision !== revision || p.loading) return [];
      return this.providers.listModels(this.providerHandle(p), { signal: controller.signal });
    })
      .then(models => { if (p.revision === revision && !controller.signal.aborted) { p.models = models; p.result = `${models.length} models found`; } return models; })
      .catch(e => { if (!controller.signal.aborted && p.revision === revision) p.result = `Model list failed (${e.code || 'connection failed'}) — check endpoint/key, Enter retries`; return []; })
      .finally(() => this.app.schedule());
    return p.discoveryTask;
  }
  async openModelList(p) {
    const models = await this.discoverModels(p);
    if (this.app.panel !== p) return;
    if (!models?.length) { p.index = 2; this.app.schedule(); return; }
    p.index = 3;
    this.app.panelOpen('draft-model', 'Step 4 of 4 · Select model',
      models.map(id => ({ id, active: id === p.fields.model })),
      'Enter select → auto TEST + save → home');
    this.app.panel.placeholder = 'Type to search models…';
    this.app.panel.parentForm = p;
  }
  async finishProvider(p, modelId) {
    const models = p.models; this.editProvider(p, 'model', modelId); p.models = models; p.typedModel = false;
    await this.testProvider(p);
    if (!p.tested) {
      // Stay in step 4 with the error visible; pick again to retry.
      const models = p.models?.length ? p.models : [modelId];
      this.app.panelOpen('draft-model', 'Step 4 of 4 · Select model',
        models.map(id => ({ id, active: id === modelId })),
        `${p.result} · select a model to retry · Esc back to key`);
      this.app.panel.placeholder = 'Type to search models…';
      this.app.panel.parentForm = p;
      return;
    }
    await this.saveProvider(p);
  }
  async testProvider(p) {
    if (p.loading) return Promise.resolve(p.models || []);
    p.discoveryController?.abort(); p.loading = true; p.tested = false; p.result = 'Testing connection…';
    const revision = p.revision; const controller = new AbortController(); p.controller = controller; this.app.schedule();
    try {
      const handle = this.providerHandle(p);
      await this.providers.testConnection(handle, { signal: controller.signal });
      if (p.revision === revision && !controller.signal.aborted) { p.tested = true; p.result = 'TEST passed · saving…'; }
    } catch (e) { p.result = `TEST failed (${e.code || 'connection failed'}) — check endpoint/key/model`; }
    finally { p.loading = false; await this.permissionWarnings(); this.app.schedule(); }
  }
  async saveProvider(p) {
    if (!p.tested || p.loading) { p.result = 'Save disabled · TEST this exact draft first'; return; }
    p.loading = true; this.app.schedule();
    try {
      await this.serializeConfig(() => this.providers.save(p.handle, { activate: true }));
      await this.collectSecrets(); await this.syncProvider(); await this.permissionWarnings();
      this.app.panel = null; this.app.add(`Provider saved and active: ${p.fields.name} · ${p.fields.model}`);
    } catch (e) { p.tested = false; p.result = `Save: ${e.code || 'failed'}`; }
    finally { p.loading = false; await this.permissionWarnings(); this.app.schedule(); }
  }
  async providerModels() {
    const { providers, activeProviderId } = await this.providers.list();
    if (!providers.length) return false;
    const active = providers.find(p => p.id === activeProviderId);
    const current = active ? `${active.name.toLowerCase().replace(/\s+/g, '-')}/${active.model} · ${active.name}` : this.app.config.model || 'not set';
    this.app.panelOpen('provider-models', `Choose model · ${current}`, [], 'Grouped by provider · ✔ = active · choosing re-tests, then saves');
    const p = this.app.panel; p.loading = true; p.placeholder = 'Type to search models or providers…';
    const controller = new AbortController(); this.app.panelController = controller;
    // Active provider first, then the rest in saved order, each under its own heading.
    const ordered = [...providers].sort((a, b) => (b.id === activeProviderId) - (a.id === activeProviderId));
    this.app.modelsTask = Promise.all(ordered.map(async provider => {
      try {
        const handle = await this.providers.loadDraft(provider.id);
        const ids = await this.providers.listModels(handle, { signal: controller.signal });
        return [{ header: true, id: provider.name, description: `${ids.length} models${provider.id === activeProviderId ? ' · active' : ''}` },
          ...ids.map(id => ({ id, providerId: provider.id, description: provider.name, active: provider.id === activeProviderId && id === provider.model }))];
      } catch (e) {
        if (!controller.signal.aborted) this.app.add(`Models · ${provider.name}: ${e.code || 'failed'}`, 'warning');
        return [{ header: true, id: provider.name, description: `✘ ${e.code || 'failed'}` }];
      }
    })).then(items => {
      if (this.app.panel !== p || controller.signal.aborted) return;
      p.items = items.flat();
      const selectable = p.items.filter(i => !i.header);
      p.index = Math.max(0, selectable.findIndex(i => i.active));
    }).finally(() => { p.loading = false; this.app.schedule(); });
    return true;
  }
  async chooseModel(item) {
    // A new model changes the provider draft: test it before saving, same as /agents.
    const handle = await this.providers.loadDraft(item.providerId);
    this.providers.updateDraft(handle, { model: item.id });
    this.app.panel.loading = true; this.app.schedule();
    try {
      await this.providers.testConnection(handle);
      await this.serializeConfig(() => this.providers.save(handle, { activate: true }));
    } finally { if (this.app.panel) this.app.panel.loading = false; }
    await this.syncProvider(); this.app.panel = null; this.app.add(`Model: ${item.description.toLowerCase().replace(/\s+/g, '-')}/${item.id} · ${item.description}`);
  }
  async discover() {
    const generation = ++this.mcpGeneration;
    const clients = await this.loadClients(this.registry, this.mcpOptions());
    if (generation !== this.mcpGeneration || this.app.closed) {
      await Promise.all([...clients.values()].map(c => c.close())); return;
    }
    this.clients = clients; this.mcpStates.clear();
    // Do not await: a failed/slow server must not block first use or its peers.
    // The registry bounds this to at most 32 configured servers.
    for (const id of clients.keys()) {
      this.connectMcp(id).catch(error => {
        if (!this.app.closed && generation === this.mcpGeneration && this.mcpStates.get(id)?.startsWith('failed'))
          this.app.add(`MCP ${id}: ✘ startup failed (${String(error.code || 'connection error').replace(/^HTTP_/, 'HTTP ')}) · /mcp to manage`, 'warning');
      });
    }
  }
  refreshMcpPanel() {
    const panel = this.app.panel;
    if (!this.app.closed && panel?.type === 'mcp') {
      for (const item of panel.items) {
          if (item.serverId && !item.disabled) Object.assign(item, this.mcpStatus(item.serverId));
      }
    }
    this.app.schedule();
  }
  connectMcp(id) {
    const pending = this.connectionTasks.get(id);
    if (pending) return pending.promise;
    const generation = this.mcpGeneration;
    const controller = new AbortController();
    const entry = { controller, promise: null };
    const work = async () => {
      let client = this.clients.get(id);
      if (!client) throw new Error('Enable this server first');
      this.mcpStates.set(id, 'connecting'); this.refreshMcpPanel();
      try {
        if (client.state === 'closed') {
          const discovered = await this.loadClients(this.registry, this.mcpOptions());
          const next = discovered.get(id);
          await Promise.all([...discovered].filter(([key]) => key !== id).map(([, c]) => c.close()));
          if (!next) throw new Error('Enable this server first');
          client = next;
          if (generation !== this.mcpGeneration || controller.signal.aborted || this.app.closed) {
            await client.close(); throw Object.assign(new Error('Connection cancelled'), { code: 'CANCELLED' });
          }
          this.clients.set(id, client);
        }
        if (client.state !== 'ready') await client.connect({ signal: controller.signal });
        const tools = await client.listTools({ signal: controller.signal });
        if (generation !== this.mcpGeneration || controller.signal.aborted || this.app.closed)
          throw Object.assign(new Error('Connection cancelled'), { code: 'CANCELLED' });
        for (const [name, route] of this.dispatch)
          if (route.client === client || route.serverId === id) this.dispatch.delete(name);
        for (const tool of tools) {
          const name = `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${String(tool.name).replace(/[^a-zA-Z0-9_-]/g, '_')}`.slice(0, 64);
          this.dispatch.set(name, { client, tool, serverId: id });
        }
        this.mcpStates.set(id, 'ready'); this.mcpToolCounts.set(id, tools.length);
        this.app.add(`MCP ${id}: ✔ connected · ${tools.length} tools`, 'success');
      } catch (error) {
        await client.close();
        if (generation === this.mcpGeneration && !controller.signal.aborted && !this.app.closed)
          this.mcpStates.set(id, `failed (${error.code || 'connection error'})`);
        throw error;
      } finally {
        if (this.connectionTasks.get(id) === entry) this.connectionTasks.delete(id);
        this.refreshMcpPanel();
      }
    };
    // Start on a microtask so the task is tracked before any completion/close.
    entry.promise = Promise.resolve().then(work);
    this.connectionTasks.set(id, entry);
    return entry.promise;
  }
  mcpOptions() {
    return {
      allowUntestedWindows: true,
      isPlanMode: () => this.plan.active,
      // An enabled private local registry entry authorizes initialization, in
      // Ask and Turbo alike. Tool calls still go through approve below.
      confirmLaunch: ({ signal }) => !this.app.closed && !signal?.aborted,
      approve: ({ serverId, name, arguments: args, signal }) => {
        const chip = this.app.activeTool;
        if (this.approvalMode === 'turbo' && !this.plan.active) {
          if (chip) { chip.decision = 'turbo'; this.app.touch(chip); } else this.app.add(`TURBO · local MCP allowed · ${serverId}: ${name}`, 'muted');
          return true;
        }
        const summary = argSummary(args, 400);
        return this.app.approve({ kind: 'mcp', serverId, tool: name, command: `${serverId}: ${name}`, detail: summary ? [summary] : [],
          reason: 'MCP tool may change files, processes or network.', root: false }, { signal }).then(verdict => {
          if (verdict !== true && verdict?.feedback) this.lastFeedback = verdict.feedback;
          return verdict === true;
        });
      }
    };
  }
  /** cmdc-style status words: ✔ connected · N tools / ✘ failed (404) / ○ … */
  mcpStatus(id) {
    const state = this.mcpStates.get(id) || this.clients.get(id)?.state || 'discovered';
    if (state === 'ready') return { description: `✔ connected · ${this.mcpToolCounts.get(id) ?? 0} tools`, tone: 'ok' };
    if (state.startsWith('failed')) {
      const code = (/\(([^)]*)\)/.exec(state)?.[1] || 'error').replace(/^HTTP_/, '');
      return { description: `✘ failed (${code})`, tone: 'danger' };
    }
    if (state === 'connecting' || state === 'initializing' || state === 'confirming') return { description: '○ connecting…', tone: 'meta' };
    if (state === 'disconnected') return { description: '○ disconnected · Enter to manage', tone: 'meta' };
    return { description: '○ not connected · Enter to manage', tone: 'meta' };
  }
  async showMcp() {
    const { servers } = await this.registry.load();
    const entries = Object.entries(servers);
    this.app.panelOpen('mcp', `Manage MCP servers · ${entries.length} server${entries.length === 1 ? '' : 's'}`, [
      ...entries.map(([id, s]) => ({ id, serverId: id, disabled: s.enabled === false,
        ...(s.enabled === false ? { description: '○ disabled', tone: 'meta' } : this.mcpStatus(id)) })),
      { id: '+ Add server', action: 'add', description: 'Name + URL, or name + command · one line' }
    ], `${process.platform === 'win32' ? 'Native Windows MCP · UNTESTED lifecycle · ' : ''}~/.st-cli/mcp.json · enabled servers auto-connect · calls follow Ask / Turbo`);
    this.app.panel.placeholder = 'Type to search servers…';
  }
  async manageMcp(id) {
    const { servers } = await this.registry.load();
    const server = servers[id] || {};
    const where = server.transport === 'http' ? server.url : [server.command, ...(server.args || [])].join(' ');
    this.app.panelOpen('mcp-manage', `MCP · ${id}`, [
      { id: 'Connect', action: 'connect', serverId: id, description: 'Connect and discover tools' },
      { id: 'Disconnect', action: 'disconnect', serverId: id, description: 'Stop it; keep config and enabled state' },
      { id: server.enabled === false ? 'Enable' : 'Disable', action: 'toggle', serverId: id },
      { id: 'Remove', action: 'remove', serverId: id },
      { id: 'Back', action: 'back', description: 'Server list' }
    ], `${server.enabled === false ? '○ disabled' : this.mcpStatus(id).description} · ${server.transport || 'stdio'} · ${where || ''}`);
  }
  mcpForm() {
    this.app.panel = { type: 'mcp-form', title: 'Add MCP server', index: 0, fields: { target: '', id: '' }, result: '' };
    this.app.schedule();
  }
  mcpTarget(p) {
    try {
      p.target = parseMcpTarget(p.fields.target);
      if (!p.fields.id) p.fields.id = suggestMcpName(p.target);
      p.result = ''; return true;
    } catch (e) { p.result = `Invalid: ${e.message}`; return false; }
  }
  mcpSummary(p) {
    if (!this.mcpTarget(p)) { p.index = 0; return false; }
    try { validateId(p.fields.id); } catch { p.result = 'Name: letters, digits, - and _ (max 64), starting with a letter or digit'; return false; }
    const t = p.target;
    p.summary = t.transport === 'http' ? `${p.fields.id} · HTTP · ${t.url}` :
      `${p.fields.id} · local command · ${[t.command, ...t.args].join(' ')}${Object.keys(t.env || {}).length ? ` · env ${Object.keys(t.env).join(', ')} (masked)` : ''}`;
    p.result = ''; return true;
  }
  async saveMcp(p) {
    try {
      if (!this.mcpSummary(p)) return;
      const server = toServer(p.target);
      for (const v of [...Object.values(server.env || {}), ...Object.values(server.headers || {})]) if (typeof v === 'string' && v) this.secrets.push(v);
      await this.registry.add(p.fields.id, server, this.managementApproval());
      this.app.add(`MCP ${p.fields.id}: added (${server.transport === 'http' ? server.url : server.command}). Connecting…`, 'muted');
      await this.collectSecrets(); await this.closeClients(); await this.discover(); await this.permissionWarnings(); await this.showMcp();
    } catch (e) { p.result = `Save: ${e.code === 'EXISTS' ? 'a server with this name already exists' : e.code || e.message || 'invalid server'}`; this.app.panel = p; this.app.schedule(); }
    finally { await this.permissionWarnings(); }
  }
  async loadRules() {
    this.rules = await this.permissions.list(this.app.config.workspace);
    return this.rules;
  }
  async showPermissions() {
    const ws = this.app.config.workspace;
    const rules = await this.loadRules();
    this.app.panelOpen('permissions', `Project permission rules · ${rules.length}`, [
      ...rules.map((r, index) => ({ id: r.label, index, description: `${r.type === 'exact' ? r.value : r.type} · added ${String(r.added).slice(0, 10)} · Enter removes` })),
      ...(rules.length ? [{ id: 'Clear all rules for this project', action: 'clear' }] : [])
    ], `${ws} · ~/.st-cli/permissions.json · ROOT, plan exit and Telegram always ask`);
    if (this.permissions.warning) this.app.add(`Permissions: ${this.permissions.warning}`, 'warning');
    if (!rules.length) this.app.panel.placeholder = "No rules yet · choose \"Yes, don't ask again\" in a permission panel";
  }
  async permissionAction(item) {
    const ws = this.app.config.workspace;
    if (item.action === 'clear') await this.permissions.clear(ws); else await this.permissions.clear(ws, item.index);
    await this.loadRules();
    this.app.add(item.action === 'clear' ? 'All permission rules for this project removed.' : `Rule removed: ${item.id}`, 'muted');
    await this.showPermissions();
  }
  managementApproval() {
    return { source: 'human', confirm: ({ operation, id, signal }) => {
      if (signal?.aborted || this.app.closed) return false;
      if (this.approvalMode === 'turbo') {
        this.app.add(`TURBO · ${operation} MCP registry entry ${id}`, 'heading');
        return true;
      }
      return this.app.approve({
      command: `${operation} MCP registry entry ${id}`, reason: 'Enabled servers launch automatically after this registry change.', root: false, kind: 'registry'
    }, { signal }); } };
  }
  async mcpAction(item) {
    const id = item.serverId;
    if (item.action === 'connect') {
      if (this.plan.active) throw new Error('Plan mode is read-only; MCP launch is blocked');
      await this.connectMcp(id); await this.showMcp();
    } else if (item.action === 'disconnect') {
      const client = this.clients.get(id);
      const pending = this.connectionTasks.get(id);
      pending?.controller.abort();
      if (client) {
        await client.close();
        await pending?.promise.catch(() => {});
        for (const [name, route] of this.dispatch) if (route.client === client) this.dispatch.delete(name);
        if (client.cleanupError) this.app.add(`MCP cleanup warning: ${client.cleanupError.code || 'descendants may remain'}`, 'warning');
      }
      this.mcpStates.set(id, 'disconnected');
      this.app.add(`MCP ${id}: disconnected. Registry and enabled state retained.`);
      await this.showMcp();
    } else {
      const { servers } = await this.registry.load();
      if (item.action === 'remove') await this.registry.remove(id, this.managementApproval());
      else await this.registry.update(id, { ...servers[id], enabled: servers[id].enabled === false }, this.managementApproval());
      await this.closeClients(); await this.discover(); await this.showMcp();
    }
  }
  tools() {
    return [...this.dispatch].map(([name, { tool }]) => ({ type: 'function', function: {
      name, description: this.app.clean(tool.description || tool.name).slice(0, 1000),
      parameters: tool.inputSchema || { type: 'object', properties: {} }
    } }));
  }
  async callTool(name, args, options) {
    const route = this.dispatch.get(name);
    if (!route || this.plan.active) throw new Error('MCP tool unavailable in this mode');
    // Direct calls (no agent proposal event) still get a chip; never raw JSON.
    const own = this.app.activeTool?.tool === name ? null : this.app.toolEntry(name, args);
    if (own) this.app.activeTool = own;
    this.lastFeedback = null;
    try {
      const result = await route.client.callTool(route.tool.name, args, options);
      if (own) { this.app.finishTool(own, result); this.app.activeTool = null; }
      return result;
    } catch (error) {
      if (error.code === 'DENIED') {
        const denied = this.lastFeedback ? { denied: 'Human declined this tool call', user_instruction: this.lastFeedback } : { denied: 'Tool call was not approved' };
        this.lastFeedback = null;
        if (own) { this.app.finishTool(own, denied); this.app.activeTool = null; }
        return denied;
      }
      if (own) { this.app.finishTool(own, { error: error.message }); this.app.activeTool = null; }
      throw error;
    }
  }
  async closeClients() {
    ++this.mcpGeneration;
    const tasks = [...this.connectionTasks.values()]; this.connectionTasks.clear();
    tasks.forEach(task => task.controller.abort());
    const clients = [...this.clients.values()]; this.clients = new Map(); this.dispatch.clear(); this.mcpStates.clear(); this.mcpToolCounts.clear();
    await Promise.all(clients.map(async c => {
      await c.close();
      if (c.cleanupError) this.app.add(`MCP cleanup warning: ${c.cleanupError.code || 'descendants may remain'}`, 'warning');
    }));
    await Promise.allSettled(tasks.map(task => task.promise));
  }
  async close() { try { await this.flush(); } finally { await this.closeClients(); } }
}
