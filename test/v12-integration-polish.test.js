import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Settings } from '../src/tui/settings.js';
import { validateConfig } from '../src/config.js';
import { layout } from '../src/tui/layout.js';
test('explicit GUI provider choice survives later theme/approval settings despite startup environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-settings-selection-'));
  try {
    const path = join(dir, 'config.json');
    const provider = { id: 'chosen', name: 'Chosen', baseUrl: 'http://127.0.0.1:1234/v1', model: 'chosen-model', apiKey: 'fake-chosen-secret' };
    const raw = { workspace: dir, stCliProviders: { version: 1, activeProviderId: 'chosen', providers: [provider] } };
    writeFileSync(path, JSON.stringify(raw), { mode: 0o600 });
    const env = { OPENAI_BASE_URL: 'http://127.0.0.1:9999/v1', OPENAI_MODEL: 'startup-model', OPENAI_API_KEY: 'fake-startup-secret' };
    const config = validateConfig(raw, env);
    const settings = new Settings(config, { path, env });
    Object.assign(config, { baseUrl: provider.baseUrl, model: provider.model, apiKey: provider.apiKey });
    settings.sessionProvider = true; settings.sessionModel = provider.model;
    settings.save({ theme: 'light' }); settings.save({ approvalMode: 'turbo' });
    assert.equal(config.baseUrl, provider.baseUrl); assert.equal(config.model, provider.model); assert.equal(config.apiKey, provider.apiKey);
    assert.equal(config.approvalMode, 'turbo');
    const saved = readFileSync(path, 'utf8');
    assert.ok(!saved.includes(env.OPENAI_API_KEY)); assert.ok(saved.includes(provider.apiKey));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('large original ST monogram uses theme logo role; empty chat puts the input box right under the header', () => {
  const app = { terminal: { ascii: false }, config: { model: '', workspace: '/workspace', allowExec: false },
    runtime: { approvalMode: 'ask', plan: { active: false } }, input: '', cursor: 0, scroll: 0,
    clean: s => s, palette: () => null, transcript: () => [] };
  for (const theme of ['dark', 'light']) {
    app.settings = { theme };
    const wide = layout(app, 99, 38);
    assert.ok(wide.lines.some(row => row.kind === 'logo' && row.text.includes('██')));
    const top = wide.lines.findIndex(row => row.text.startsWith('│ ❯ '));
    assert.ok(top > wide.lines.findIndex(row => row.text.includes('/workspace'))); assert.ok(top < 14);
    assert.ok(layout(app, 39, 24).lines[0].text.includes(' ST  ST-CLI v1.5.13-dev'));
  }
});

test('rapid form navigation cannot let cancelled model discovery invalidate in-flight TEST', async () => {
  const { UiRuntime } = await import('../src/tui/runtime.js');
  let revision = 0;
  const handle = {};
  const providers = {
    updateDraft() { revision++; }, createDraft: () => handle,
    listModels: async (_handle, { signal }) => { signal.throwIfAborted(); return ['mock']; },
    testConnection: async () => {
      const before = revision;
      await new Promise(resolve => setImmediate(resolve));
      if (revision !== before) throw Object.assign(new Error('DRAFT_CHANGED'), { code: 'DRAFT_CHANGED' });
      return { ok: true };
    }
  };
  const app = { settings: { path: '/unused' }, config: {}, schedule() {} };
  const runtime = new UiRuntime(app, { providers, registry: {} });
  const form = { revision: 0, handle, fields: { name: 'Mock', baseUrl: 'http://localhost/v1', apiKey: '', model: 'mock' } };
  runtime.discoverModels(form);
  const testing = runtime.testProvider(form);
  runtime.discoverModels(form); // navigation during TEST is not a field edit
  await testing;
  assert.equal(form.tested, true);
  assert.match(form.result, /TEST passed/);
  await form.discoveryTask;
});
