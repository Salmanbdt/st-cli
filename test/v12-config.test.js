import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { validateConfig, loadConfig } from '../src/config.js';

const raw = {
  workspace: process.cwd(), baseUrl: 'https://legacy.example/v1', model: 'legacy', apiKey: 'ignored-root-key',
  stCliProviders: { version: 1, activeProviderId: 'second', providers: [
    { id: 'first', baseUrl: 'https://first.example/v1', model: 'first-model', apiKey: 'first-key' },
    { id: 'second', baseUrl: 'http://127.0.0.1:1234/v1', model: 'saved-model', apiKey: 'saved-key' }
  ] }
};
test('active saved provider supplies endpoint/model/its own key, never another provider key', () => {
  const c = validateConfig(raw, {});
  assert.equal(c.baseUrl, 'http://127.0.0.1:1234/v1');
  assert.equal(c.model, 'saved-model'); assert.equal(c.apiKey, 'saved-key');
  const noActive = validateConfig({ ...raw, stCliProviders: { ...raw.stCliProviders, activeProviderId: null } }, {});
  assert.equal(noActive.model, 'legacy'); assert.equal(noActive.apiKey, '');
  assert.equal(validateConfig({ model: 'legacy', baseUrl: '' }, {}).baseUrl, 'https://api.openai.com/v1');
});
test('explicit startup environment overrides saved provider; empty key override supported', () => {
  const c = validateConfig(raw, { OPENAI_BASE_URL: 'https://override.example/v1', OPENAI_MODEL: 'override', OPENAI_API_KEY: 'env-key' });
  assert.equal(c.baseUrl, 'https://override.example/v1'); assert.equal(c.model, 'override'); assert.equal(c.apiKey, 'env-key');
  assert.equal(validateConfig(raw, { OPENAI_API_KEY: '' }).apiKey, '');
});
test('approval ask OFF by default; only exact ask enables it', () => {
  for (const value of ['turbo', 'Turbo', true, 'ask', undefined]) {
    const c = validateConfig({ ...raw, approvalMode: value, telegram: { enabled: true, allowExec: false, allowedUserIds: [123] }, media: { ttsModel: 'tts' } }, { TELEGRAM_BOT_TOKEN: 'fixture' });
    assert.equal(c.approvalMode, value === 'ask' ? 'ask' : 'turbo');
    assert.equal(c.telegram.allowExec, false); assert.equal(c.telegram.token, 'fixture'); assert.equal(c.media.ttsModel, 'tts');
  }
});
test('saved provider is validated by core endpoint/model checks and supports local empty key', () => {
  const variant = patch => ({ ...raw, stCliProviders: { ...raw.stCliProviders, providers: [{ id: 'second', baseUrl: 'https://saved.example/v1', model: 'saved', apiKey: '', ...patch }] } });
  assert.equal(validateConfig(variant({}), {}).apiKey, '');
  assert.throws(() => validateConfig(variant({ baseUrl: 'https://key:secret@bad.example/v1' }), {}), /credentials/);
  assert.throws(() => validateConfig(variant({ apiKey: 42 }), {}), /active saved provider/);
  assert.throws(() => validateConfig(variant({ model: '' }), {}), /Set model/);
});
test('owner first-run allowMissing/allowUnsetModel behavior is preserved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'st-v12-'));
  try {
    const path = join(dir, 'absent.json');
    assert.equal(loadConfig(path, {}, { allowMissing: true, allowUnsetModel: true }).model, '');
    assert.throws(() => loadConfig(path, {}, { allowMissing: true }), /Set model/);
    assert.throws(() => loadConfig(path, {}), /Configuration/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('package advertises dependency-free Node22 v1.2 and both executable aliases', async () => {
  const { readFile } = await import('node:fs/promises');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, '@amartools/st-cli'); assert.match(pkg.version, /^\d+\.\d+\.\d+-dev$/);
  assert.equal(pkg.engines.node, '>=22'); assert.deepEqual(pkg.bin, { 'st-cli': 'bin/st-cli.js', st: 'bin/st-cli.js' });
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  const result = spawnSync(process.execPath, ['bin/st-cli.js', '--version'], { encoding: 'utf8', env: { ...process.env, ST_CLI_CONFIG: '/does-not-exist/st-cli.json' } });
  assert.equal(result.status, 0); assert.equal(result.stdout.trim(), pkg.version);
});
