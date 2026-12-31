import { graphemes } from './text.js';

// One question per screen: the /agents and /mcp add flows are wizards, not field grids.
const PROVIDER_STEPS = [
  { field: 'name', label: 'Provider name', short: 'Name', placeholder: 'e.g. Mega', help: 'Step 1 of 4 · a short name you will recognise.', keys: 'Enter next' },
  { field: 'baseUrl', label: 'Endpoint', short: 'Endpoint', placeholder: 'https://example.com/v1', help: 'Step 2 of 4 · OpenAI-compatible API root (ends in /v1 for most providers).', keys: 'Enter next' },
  { field: 'apiKey', label: 'API key', short: 'Key', placeholder: 'paste key · masked · Enter skips for keyless local servers', help: 'Step 3 of 4 · Enter fetches the model list. Stored only in private config (0600).', keys: 'Enter → model list' },
  { label: 'Select model', short: 'Model', keys: 'Enter select · auto TEST + save',
    summary: p => p.loading ? 'Testing + saving…' : 'Select a model — TEST and save run automatically' }
];
const MCP_STEPS = [
  { field: 'target', label: 'Command or URL', short: 'Target', placeholder: 'https://host/mcp   or   npx -y @playwright/mcp@latest', keys: 'Enter next',
    help: 'One plain line. A URL uses HTTP; anything else is a local command (quotes work like a shell, KEY=value prefixes become env).' },
  { field: 'id', label: 'Name', short: 'Name', placeholder: 'e.g. amartools', keys: 'Enter next', help: 'Letters, digits, - and _. Shown in /mcp and tool chips.' },
  { label: 'Add server', short: 'Add', keys: 'Enter adds and connects', summary: p => p.summary || '' }
];
export function wizardSteps(p) { return p.type === 'provider-form' ? PROVIDER_STEPS : MCP_STEPS; }
export function formValue(p, field) {
  if (field === 'apiKey') return p.fields.apiKey ? '*'.repeat(Math.min(24, p.fields.apiKey.length)) : p.maskedStoredKey ? '******** (stored)' : '(not set)';
  if (field === 'target' && p.target) {
    // Environment values in a pasted command line are secrets: show names only.
    const t = p.target;
    return t.transport === 'http' ? t.url : [...Object.keys(t.env || {}).map(k => `${k}=***`), t.command, ...t.args].join(' ');
  }
  return p.fields[field] || '(not set)';
}
export async function formKey(app, text, key) {
  const p = app.panel, name = key.name, steps = wizardSteps(p), step = steps[p.index], field = step.field;
  const provider = p.type === 'provider-form';
  if (name === 'escape') {
    if (p.loading) { p.controller?.abort(); return; }
    p.discoveryController?.abort();
    if (p.index === 0) { p.controller?.abort(); app.panel = null; return; }
    p.index = Math.max(0, p.index - 1); if (provider && p.index < 2) p.result = ''; return;
  }
  if (p.loading && !['up', 'down', 'tab'].includes(name)) return;
  if (name === 'up' || name === 'down' || name === 'tab') {
    if (provider) { p.index = Math.max(0, Math.min(2, p.index + (name === 'up' || key.shift ? -1 : 1))); return; }
    p.index = (p.index + (name === 'up' || key.shift ? -1 : 1) + steps.length) % steps.length;
    if (!provider && p.index === 2) app.runtime.mcpSummary(p);
    return;
  }
  if (name === 'return') {
    if (provider) {
      if (p.index === 0) {
        if (!p.fields.name.trim()) { p.result = 'Provider name is required'; return; }
        p.result = ''; p.index = 1;
      } else if (p.index === 1) {
        if (!p.fields.baseUrl.trim()) { p.result = 'Endpoint is required'; return; }
        p.result = ''; p.index = 2;
      } else if (p.index === 2) {
        app.formTask = app.runtime.openModelList(p);
      }
    } else if (p.index === 0) { if (app.runtime.mcpTarget(p)) p.index = 1; }
    else if (p.index === 1) { if (app.runtime.mcpSummary(p)) p.index = 2; }
    else app.formTask = app.runtime.saveMcp(p);
    return;
  }
  if (!field) return;
  let value;
  if (name === 'backspace') value = graphemes(p.fields[field]).slice(0, -1).join('');
  else if (key.ctrl && name === 'u') value = '';
  else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(text)) value = (p.fields[field] + text).slice(0, field === 'apiKey' ? 4096 : 8192);
  if (value === undefined) return;
  setField(app, p, field, value);
}
export function setField(app, p, field, value) {
  // Draft keys must never pass through transcript redaction as input.
  if (p.type === 'provider-form') {
    if (field === 'model') p.typedModel = !!value;
    const models = p.models;
    app.runtime.editProvider(p, field, value);
    if (p.index < 3) p.result = '';
    if (field === 'model') p.models = models; // typing a model id keeps the fetched list
  } else { p.fields[field] = value; p.result = ''; if (field === 'target') p.target = null; }
}

export async function selectFeature(app, item) {
  const runtime = app.runtime, p = app.panel;
  switch (p.type) {
    case 'agents':
      if (item.action === 'add') await runtime.providerForm();
      else if (item.action === 'preset') await runtime.providerForm(null, item.presetId);
      else await runtime.manageProvider(item.providerId);
      return true;
    case 'provider-manage':
      if (item.action === 'back') await runtime.showAgents();
      else if (item.action === 'edit') await runtime.providerForm(item.providerId);
      else {
        await runtime.serializeConfig(() => runtime.providers.activate(item.providerId));
        await runtime.collectSecrets(); await runtime.syncProvider(); app.panel = null; app.add('Active provider switched.');
      }
      return true;
    case 'provider-models': await runtime.chooseModel(item); return true;
    case 'draft-model': {
      const form = p.parentForm;
      form.index = 3; app.panel = form;
      app.formTask = runtime.finishProvider(form, item.id);
      return true;
    }
    case 'sessions': await runtime.resume(item.sessionId); return true;
    case 'approval-mode':
      await runtime.serializeConfig(() => app.settings.save({ approvalMode: item.value }));
      app.config.approvalMode = item.value;
      app.add(`Approval mode: ${item.value === 'turbo' ? 'TURBO · always allow local tools; exec remains separate' : 'Ask every time'}.`);
      app.panel = null; return true;
    case 'mcp':
      if (item.action === 'add') runtime.mcpForm(); else await runtime.manageMcp(item.serverId);
      return true;
    case 'mcp-manage':
      if (item.action === 'back') await runtime.showMcp(); else await runtime.mcpAction(item);
      return true;
    case 'permissions': await runtime.permissionAction(item); return true;
    default: return false;
  }
}
