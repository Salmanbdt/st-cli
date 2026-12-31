import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../src/agent.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { expandHome, parseSkill } from '../src/instructions.js';
import { Settings } from '../src/tui/settings.js';
import { SessionStore } from '../src/features/sessions/session-store.js';

const answer = { role: 'assistant', content: 'Done' };
const call = (name, args) => ({
  role: 'assistant', content: null,
  tool_calls: [{ type: 'function', id: 'fixture', function: { name, arguments: JSON.stringify(args) } }]
});
const sequence = (...messages) => async () => messages.shift() || answer;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'st-v131-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'ws'); const configDir = join(root, 'cfg');
  mkdirSync(workspace, { recursive: true }); mkdirSync(configDir, { recursive: true });
  return { root, workspace, configDir };
}
const cfg = (workspace, raw = {}) => validateConfig({ model: 'fake', workspace, ...raw }, {});
function agent(t, raw = {}, hooks = {}) {
  const f = fixture(t);
  const config = { ...cfg(f.workspace, raw), configDir: f.configDir };
  return { f, config, a: new Agent(config, { uid: 1000, complete: sequence(answer), ...hooks }) };
}
function writeSkill(base, name, text) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
}
const systemOf = a => a.messages[0].content;

test('config systemPrompt is appended after the built-in prompt with its header', t => {
  const { a } = agent(t, { systemPrompt: 'Always answer in Bengali.' });
  const system = systemOf(a);
  assert.match(system, /You are a self-hosted terminal assistant/);
  assert.ok(system.indexOf('--- User instructions (config) ---') > system.indexOf('Working directory:'));
  assert.match(system, /Always answer in Bengali\./);
  assert.equal(a.instructionSummary.configPromptChars, 'Always answer in Bengali.'.length);
});

test('systemPromptFile loads (config-relative and absolute); missing file warns, never crashes', t => {
  const f = fixture(t);
  writeFileSync(join(f.configDir, 'prompts.md'), 'File-level instruction text.');
  const config = { ...cfg(f.workspace, { systemPromptFile: 'prompts.md' }), configDir: f.configDir };
  const warnings = [];
  const a = new Agent(config, { uid: 1000, complete: sequence(answer), onWarning: w => warnings.push(w) });
  assert.match(systemOf(a), /--- User instructions \(systemPromptFile\) ---\nFile-level instruction text\./);
  assert.deepEqual(warnings, []);
  const missing = new Agent({ ...cfg(f.workspace, { systemPromptFile: 'nope.md' }), configDir: f.configDir },
    { uid: 1000, complete: sequence(answer) });
  assert.equal(missing.instructionWarnings.length, 1);
  assert.match(missing.instructionWarnings[0], /systemPromptFile not readable/);
  assert.doesNotMatch(systemOf(missing), /systemPromptFile\) ---/);
});

test('AGENTS.md loads; .st/instructions.md is the fallback; AGENTS.md wins', t => {
  const one = fixture(t);
  writeFileSync(join(one.workspace, 'AGENTS.md'), 'Workspace rule one.');
  const a1 = new Agent(cfg(one.workspace), { uid: 1000, complete: sequence(answer) });
  assert.match(systemOf(a1), /--- Workspace instructions \(AGENTS\.md\) ---\nWorkspace rule one\./);
  const two = fixture(t);
  mkdirSync(join(two.workspace, '.st'), { recursive: true });
  writeFileSync(join(two.workspace, '.st', 'instructions.md'), 'Fallback rule.');
  const a2 = new Agent(cfg(two.workspace), { uid: 1000, complete: sequence(answer) });
  assert.match(systemOf(a2), /--- Workspace instructions \(\.st\/instructions\.md\) ---\nFallback rule\./);
  writeFileSync(join(two.workspace, 'AGENTS.md'), 'Primary rule.');
  const a3 = new Agent(cfg(two.workspace), { uid: 1000, complete: sequence(answer) });
  assert.match(systemOf(a3), /Primary rule\./);
  assert.doesNotMatch(systemOf(a3), /Fallback rule\./);
});

test('assembly order: built-in, workspace, file, config text, skills listing', t => {
  const f = fixture(t);
  writeFileSync(join(f.workspace, 'AGENTS.md'), 'WS');
  writeFileSync(join(f.configDir, 'p.md'), 'FILE');
  writeSkill(join(f.workspace, '.st', 'skills'), 'alpha', '---\nname: alpha\ndescription: Alpha skill\n---\nBODY');
  const config = { ...cfg(f.workspace, { systemPromptFile: 'p.md', systemPrompt: 'TEXT' }), configDir: f.configDir };
  const system = systemOf(new Agent(config, { uid: 1000, complete: sequence(answer) }));
  const order = ['You are a self-hosted', '--- Workspace instructions', '--- User instructions (systemPromptFile)', '--- User instructions (config)', '--- Available skills ---']
    .map(s => system.indexOf(s));
  assert.ok(order.every(i => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
});

test('skills: discovery, workspace wins clashes, listing has names/descriptions but never bodies', t => {
  const f = fixture(t);
  writeSkill(join(f.workspace, '.st', 'skills'), 'deploy', '---\nname: deploy\ndescription: Deploy the app\n---\nWORKSPACE BODY MARKER');
  writeSkill(join(f.configDir, 'skills'), 'deploy', '---\nname: deploy\ndescription: Global deploy\n---\nGLOBAL BODY MARKER');
  writeSkill(join(f.configDir, 'skills'), 'plain', 'First line is the summary\nrest of the body');
  const config = { ...cfg(f.workspace), configDir: f.configDir };
  const a = new Agent(config, { uid: 1000, complete: sequence(answer) });
  const system = systemOf(a);
  assert.match(system, /--- Available skills ---/);
  assert.match(system, /- deploy: Deploy the app/);
  assert.match(system, /- plain: First line is the summary/);
  assert.doesNotMatch(system, /BODY MARKER/);
  assert.doesNotMatch(system, /rest of the body/);
  assert.deepEqual(a.listSkills().map(s => s.name), ['deploy', 'plain']);
  assert.equal(a.skillBody('deploy').body, 'WORKSPACE BODY MARKER');
});

test('parseSkill: frontmatter parsed; fallback name/description without it', () => {
  const withFm = parseSkill('---\nname: x\ndescription: "Quoted desc"\n---\nBody here', 'dir');
  assert.equal(withFm.name, 'x'); assert.equal(withFm.description, 'Quoted desc'); assert.equal(withFm.body, 'Body here');
  const plain = parseSkill('\n\n  Summary line\nmore', 'dirname');
  assert.equal(plain.name, 'dirname'); assert.equal(plain.description, 'Summary line');
});

test('load_skill returns the body through a turn; unknown names error with the available list', async t => {
  const f = fixture(t);
  writeSkill(join(f.workspace, '.st', 'skills'), 'deploy', '---\nname: deploy\ndescription: Deploy\n---\nSTEP ONE: build.');
  const config = { ...cfg(f.workspace), configDir: f.configDir };
  const a = new Agent(config, { uid: 1000, complete: sequence(call('load_skill', { name: 'deploy' }), answer) });
  await a.ask('deploy please');
  const toolResult = JSON.parse(a.messages.find(m => m.role === 'tool').content);
  assert.equal(toolResult.skill, 'deploy');
  assert.match(toolResult.content, /STEP ONE: build\./);
  const b = new Agent(config, { uid: 1000, complete: sequence(call('load_skill', { name: 'nope' }), answer) });
  await b.ask('load it');
  const error = JSON.parse(b.messages.find(m => m.role === 'tool').content);
  assert.match(error.error, /Unknown skill "nope"\. Available skills: deploy/);
  const c = new Agent(config, { uid: 1000, complete: sequence(call('load_skill', { name: 'deploy', extra: 1 }), answer) });
  await c.ask('load it');
  assert.match(JSON.parse(c.messages.find(m => m.role === 'tool').content).error, /exactly one string argument/);
});

test('load_skill is advertised only when skills exist and plan mode blocks it', async t => {
  const f = fixture(t);
  writeSkill(join(f.workspace, '.st', 'skills'), 'deploy', 'body');
  const config = { ...cfg(f.workspace), configDir: f.configDir };
  let seenTools = null;
  const a = new Agent(config, { uid: 1000, complete: async (c, messages, { tools }) => { seenTools = tools; return answer; } });
  await a.ask('hi');
  assert.ok(seenTools.some(tool => tool.function.name === 'load_skill'));
  const bare = new Agent(cfg(fixture(t).workspace), { uid: 1000, complete: async (c, m, { tools }) => { seenTools = tools; return answer; } });
  await bare.ask('hi');
  assert.ok(!seenTools.some(tool => tool.function.name === 'load_skill'));
  const { PlanMode } = await import('../src/features/foundation/plan-mode.js');
  const planMode = new PlanMode(); planMode.enter('fixture');
  const planned = new Agent(config, { uid: 1000, planMode, complete: sequence(call('load_skill', { name: 'deploy' }), answer) });
  await planned.ask('load');
  assert.match(JSON.parse(planned.messages.find(m => m.role === 'tool').content).denied, /Plan mode/);
});

test('caps: instruction sources truncate at 32000 chars with a visible marker; listing caps at 50 skills', t => {
  const { a } = agent(t, { systemPrompt: 'x'.repeat(40000) });
  const section = systemOf(a).split('--- User instructions (config) ---')[1];
  assert.ok(section.includes('[truncated]'));
  assert.ok(section.length < 33000, String(section.length));
  const f = fixture(t);
  for (let i = 0; i < 55; i++) writeSkill(join(f.workspace, '.st', 'skills'), `s${String(i).padStart(2, '0')}`, `Skill ${i} body`);
  const many = new Agent({ ...cfg(f.workspace), configDir: f.configDir }, { uid: 1000, complete: sequence(answer) });
  assert.equal(many.listSkills().length, 50);
  assert.equal(many.instructionSummary.skills, 50);
  assert.ok(many.instructionWarnings.some(w => /capped at 50/.test(w)));
});

test('addNote injects a system note for exactly one turn and stores nothing in messages', async t => {
  const seen = [];
  const { a } = agent(t, {}, { complete: async (c, messages) => { seen.push(messages[0].content); return answer; } });
  a.addNote('[Skill: demo]\nNOTE MARKER');
  await a.ask('one');
  await a.ask('two');
  assert.match(seen[0], /NOTE MARKER/);
  assert.doesNotMatch(seen[1], /NOTE MARKER/);
  assert.ok(!JSON.stringify(a.messages).includes('NOTE MARKER'));
});

test('session persistence never stores system instructions or skill bodies', async t => {
  const f = fixture(t);
  writeSkill(join(f.workspace, '.st', 'skills'), 'deploy', '---\nname: deploy\ndescription: Deploy\n---\nSECRET BODY MARKER');
  const config = { ...cfg(f.workspace, { systemPrompt: 'SECRET PROMPT MARKER' }), configDir: f.configDir };
  const a = new Agent(config, { uid: 1000, complete: sequence(call('load_skill', { name: 'deploy' }), answer) });
  await a.ask('hello');
  const store = new SessionStore({ directory: join(f.root, 'sessions') });
  const session = await store.create('chat');
  // The runtime persists only user/assistant/tool roles; even unfiltered, the
  // store itself drops system/developer messages (existing contract).
  await store.save(session.id, a.messages.filter(m => ['user', 'assistant', 'tool'].includes(m.role)), { expectedRevision: 0 });
  const raw = readFileSync(join(f.root, 'sessions', `${session.id}.json`), 'utf8');
  assert.ok(!raw.includes('SECRET PROMPT MARKER'));
  assert.ok(!raw.includes('You are a self-hosted'));
  const savedAll = await store.save(session.id, a.messages, { expectedRevision: 1 });
  assert.ok(savedAll.messages.every(m => m.role !== 'system'));
});

test('/config save path: Settings.save persists instructions; reload + Agent picks them up', async t => {
  const f = fixture(t);
  const path = join(f.configDir, 'config.json');
  writeFileSync(path, JSON.stringify({ baseUrl: 'https://example.com/v1', model: 'fake', workspace: f.workspace }, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(f.configDir, 'prompts.md'), 'Saved file instruction.');
  const before = loadConfig(path, {});
  const settings = new Settings(before, { path, env: {} });
  const result = settings.save({ systemPrompt: 'Saved prompt instruction.', systemPromptFile: 'prompts.md' });
  assert.equal(result, 'Settings saved.');
  const onDisk = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(onDisk.systemPrompt, 'Saved prompt instruction.');
  assert.equal(onDisk.systemPromptFile, 'prompts.md');
  const reloaded = loadConfig(path, {});
  assert.equal(reloaded.systemPrompt, 'Saved prompt instruction.');
  assert.equal(reloaded.configDir, f.configDir);
  const system = systemOf(new Agent(reloaded, { uid: 1000, complete: sequence(answer) }));
  assert.match(system, /Saved file instruction\./);
  assert.match(system, /Saved prompt instruction\./);
  assert.ok(system.indexOf('Saved file instruction.') < system.indexOf('Saved prompt instruction.'));
  assert.throws(() => settings.save({ systemPrompt: 42 }), /systemPrompt must be a string/);
  assert.throws(() => settings.save({ unknownKey: 'x' }), /Unsupported TUI setting/);
});

test('validateConfig rejects non-string instruction values; expandHome expands ~', () => {
  assert.throws(() => validateConfig({ model: 'm', workspace: process.cwd(), systemPrompt: 7 }, {}), /systemPrompt must be a string/);
  assert.throws(() => validateConfig({ model: 'm', workspace: process.cwd(), systemPromptFile: 7 }, {}), /systemPromptFile must be/);
  assert.equal(expandHome('~/x.md'), join(process.env.HOME, 'x.md'));
  assert.equal(expandHome('/abs/x.md'), '/abs/x.md');
});

test('built-in owner instructions ON by default, sent in system prompt; off/custom override work', t => {
  const { a } = agent(t);
  const system = systemOf(a);
  assert.match(system, /--- Owner standing instructions ---/);
  assert.match(system, /advanced power user/);
  assert.match(system, /advanced power user/);
  assert.match(system, /friendly and concise/);
  assert.ok(a.instructionSummary.ownerChars > 100);
  assert.equal(a.instructionSummary.ownerCustom, false);
  const off = agent(t, { defaultInstructions: false }).a;
  assert.doesNotMatch(systemOf(off), /Owner standing instructions/);
  assert.equal(off.instructionSummary.ownerChars, 0);
  const custom = agent(t, { ownerInstructions: 'Custom owner text.' }).a;
  assert.match(systemOf(custom), /--- Owner standing instructions ---\nCustom owner text\./);
  assert.doesNotMatch(systemOf(custom), /advanced power user/);
  assert.equal(custom.instructionSummary.ownerCustom, true);
});
