// v1.3.0 presentation/interaction overhaul: one test group per spec item (1-14).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { TuiApp } from '../src/tui/app.js';
import { Settings } from '../src/tui/settings.js';
import { Terminal } from '../src/tui/terminal.js';
import { validateConfig } from '../src/config.js';
import { Agent } from '../src/agent.js';
import { layout, workingLine } from '../src/tui/layout.js';
import { entryRows, resultText, duration } from '../src/tui/blocks.js';
import { completionStream } from '../src/tui/transport.js';
import { spanStyle, rowStyle, colorDepth } from '../src/features/foundation/theme.js';
import { decodeEnhancedKey, inputAction } from '../src/features/foundation/input-keys.js';

async function fixture(raw = {}, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'st-v13-')), path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify({ workspace: dir, model: 'fake-model', ...raw }), { mode: 0o600 });
  const config = validateConfig(JSON.parse(await readFile(path)), options.env || {}, { allowUnsetModel: true });
  const terminal = Object.assign(new EventEmitter(), { width: 100, height: 40, ascii: false, start() {}, stop() {}, draw() {} });
  const app = new TuiApp(config, { terminal, settings: new Settings(config, { path, env: {} }),
    remoteFactory: () => ({ stop: async () => {} }), runtimeOptions: { home: join(dir, 'home'), ...options.runtimeOptions },
    complete: options.complete || (async () => ({ role: 'assistant', content: 'Fake response' })),
    ...(options.run ? { agentFactory: (c, o) => new Agent(c, { ...o, uid: 1000, run: options.run }) } : {}) });
  return { app, dir, path, async dispose() { await app.close(); clearTimeout(app.redraw); await rm(dir, { recursive: true, force: true }); } };
}
const key = (app, name, extra = {}) => app.key(undefined, { name, ...extra });
const type = async (app, text) => { for (const c of text) await app.key(c, {}); };
const screen = (app, w = 100, h = 40) => layout(app, w, h).lines.map(l => l.text);
const tick = () => new Promise(resolve => setImmediate(resolve));
const toolCall = (command, root = false) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + Math.random(), type: 'function',
  function: { name: 'run_command', arguments: JSON.stringify({ command, reason: 'inspect the workspace', root }) } }] });
const LS = 'total 20\ndrwxr-xr-x 2 u u 4096 .\ndrwxr-xr-x 9 u u 4096 ..\n-rw-r--r-- 1 u u 16 a.json\n-rw-r--r-- 1 u u 16 b.json\n-rw-r--r-- 1 u u 900 notes.txt\n---JSON COUNT---\n2\n---TOTAL---\n24K .';

test('1: framed input box starts right under the banner and descends to the bottom as the transcript grows', async () => {
  const f = await fixture();
  try {
    let lines = screen(f.app);
    const boxTop = () => lines.findIndex(l => l.startsWith('╭'));
    assert.ok(boxTop() < 16, 'box near the top on an empty chat');
    assert.match(lines[boxTop() + 1], /^│ ❯ Ask a question/); assert.match(lines[boxTop() + 2], /^╰/);
    const first = boxTop();
    for (let i = 0; i < 5; i++) f.app.add(`block ${i}`, 'answer');
    lines = screen(f.app); assert.ok(boxTop() > first, 'box moved down with content');
    for (let i = 0; i < 60; i++) f.app.add(`more ${i}`, 'answer');
    lines = screen(f.app);
    assert.equal(boxTop(), 40 - 3, 'settled at the bottom, no footer when idle');
    assert.ok(!lines.some(l => l.includes('enter send')), 'no footer hints');
    assert.ok(!lines.slice(0, 10).some(l => /Ready|Thinking/.test(l)), 'no header status block');
    f.app.input = 'a\nb\nc\nd\ne\nf\ng\nh'; f.app.cursor = f.app.input.length;
    const frame = layout(f.app, 100, 40); assert.ok(frame.cursor.row < 40);
    assert.equal(frame.lines.filter(l => /^│ /.test(l.text)).length, 6, 'box grows to 6 rows');
  } finally { await f.dispose(); }
});

test('2: user turn is a full-width purple bar with ❯; assistant is plain with a gray :: marker; no You/Assistant labels', async () => {
  const f = await fixture();
  try {
    await f.app.ask('hello there');
    const rows = f.app.transcript(80);
    const user = rows.find(r => r.text.includes('hello there'));
    assert.equal(user.fill, 'userBar'); assert.equal(user.spans[0].style, 'userMarker'); assert.match(user.text, /^❯ /);
    const answer = rows.find(r => r.text.includes('Fake response'));
    assert.equal(answer.spans[0].text, ':: '); assert.equal(answer.spans[0].style, 'meta');
    assert.ok(!rows.some(r => /You ›|Assistant ›/.test(r.text)));
  } finally { await f.dispose(); }
});

test('3: working line under the transcript (glyph, rotating verb, elapsed, ↓ tokens); Ctrl+T toggles raw thinking; thought collapses', async () => {
  let release, started;
  const gate = new Promise(r => { release = r; }), begun = new Promise(r => { started = r; });
  const f = await fixture({}, { complete: async (c, m, { onReasoning, onChunk, onDelta }) => {
    onReasoning('Weighing two options.'); onChunk(); onChunk(); started(); await gate; onDelta('Answer.'); onChunk();
    return { role: 'assistant', content: 'Answer.' };
  } });
  try {
    const turn = f.app.ask('think hard'); await begun;
    f.app.turn.thinkStart -= 4000; f.app.turn.start -= 4000;
    let lines = screen(f.app);
    const w = lines.findIndex(l => /esc to interrupt/.test(l));
    assert.ok(w > 0 && w < lines.findIndex(l => l.startsWith('╭')), 'working line sits between transcript and box');
    assert.match(lines[w], /^(☆|⌘|○|✧|◇|✻) \w+… {2}esc to interrupt • 4s • ↓ 2$/);
    const verbs = new Set([0, 7000, 14000, 21000].map(dt => workingLine(f.app, f.app.turn.start + dt).text.split(' ')[1]));
    assert.ok(verbs.size >= 3, 'verb rotates');
    await f.app.key('\x14', { name: 't', ctrl: true }); lines = screen(f.app);
    assert.ok(lines.some(l => l.includes('│ Weighing two options.')), 'Ctrl+T shows raw thinking live');
    release(); await turn;
    const text = f.app.transcript(80).map(r => r.text);
    assert.ok(text.some(l => /^\* Thought for 4s \[ctrl\+t to hide\]$/.test(l)));
    assert.ok(text.some(l => /Weighing two options/.test(l)));
    await f.app.key('\x14', { name: 't', ctrl: true });
    assert.ok(f.app.transcript(80).some(r => /Thought for 4s \[ctrl\+t to view\]/.test(r.text)));
    assert.ok(!f.app.transcript(80).some(r => /Weighing/.test(r.text)), 'collapsed again');
    // A provider that streams no reasoning (MegaSeek BYOK): the toggle still works and says so.
    f.app.busy = true; f.app.turn = { start: Date.now(), waitMs: 0, tokens: 0, reasoning: '', seed: 0 }; f.app.showThinking = true;
    assert.ok(screen(f.app).some(l => /streamed no reasoning tokens/.test(l)));
    f.app.busy = false; f.app.turn = null;
  } finally { await f.dispose(); }
});

test('3: transport delivers reasoning deltas to onReasoning only (never into the answer) and counts chunks', async () => {
  const body = ['data: {"choices":[{"index":0,"delta":{"reasoning_content":"plan A vs B"}}]}', 'data: {"choices":[{"index":0,"delta":{"content":"Final"},"finish_reason":"stop"}]}', 'data: [DONE]', ''].join('\n\n');
  const answer = [], thinking = []; let chunks = 0;
  const result = await completionStream({ baseUrl: 'http://x/v1', apiKey: 'k', model: 'm', apiTimeoutMs: 5000, telegram: {} }, [], {
    fetchFn: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    onDelta: t => answer.push(t), onReasoning: t => thinking.push(t), onChunk: () => chunks++ });
  assert.equal(result.content, 'Final'); assert.equal(answer.join(''), 'Final'); assert.equal(thinking.join(''), 'plan A vs B'); assert.equal(chunks, 2);
});

test('4: tool calls are one-line chips with collapsed plain output, exit code only on failure, never raw JSON', async () => {
  let step = 0;
  const f = await fixture({ allowExec: true, approvalMode: 'turbo' }, {
    complete: async () => ++step === 1 ? toolCall('ls -la; echo "---JSON COUNT---"; find . -name "*.json" | wc -l') : step === 2 ? toolCall('false') : { role: 'assistant', content: 'Done.' },
    run: async (c, args) => args.command === 'false' ? { exitCode: 2, signal: null, timedOut: false, cancelled: false, truncated: false, output: 'boom' } : { exitCode: 0, signal: null, timedOut: false, cancelled: false, truncated: false, output: LS } });
  try {
    await f.app.ask('list');
    const text = f.app.transcript(100).map(r => r.text);
    const chip = text.findIndex(l => l.startsWith(' SHELL  [ls -la;'));
    assert.ok(chip >= 0);
    assert.deepEqual(text.slice(chip + 1, chip + 5), [' │ total 20', ' │ drwxr-xr-x 2 u u 4096 .', ' │ drwxr-xr-x 9 u u 4096 ..', ' └ … +7 lines [ctrl+o to expand]']);
    assert.ok(text.some(l => l === ' └ exit code 2'), 'failure shows the exit code');
    assert.ok(!text.some(l => /exitCode|"command"|\{"|\\n/.test(l)), 'no JSON on screen');
    assert.ok(!text.some(l => /exit code 0/.test(l)));
    const chipRow = f.app.transcript(100)[chip];
    assert.equal(chipRow.spans[0].style, 'chip'); assert.equal(chipRow.spans[0].text, ' SHELL ');
    await f.app.key('\x0f', { name: 'o', ctrl: true });
    assert.ok(f.app.transcript(100).some(r => r.text === ' └ 24K .'), 'Ctrl+O expands all output');
    assert.match(f.app.agent.messages.find(m => m.role === 'tool').content, /"exitCode":0/, 'JSON kept in model history / session log');
  } finally { await f.dispose(); }
});

test('4: result formatting: denied, error, MCP content, root chip', () => {
  assert.match(resultText({ denied: 'Human declined this command', user_instruction: 'use ls -1' }).status, /you said: “use ls -1”/);
  assert.equal(resultText({ error: 'bad' }).style, 'danger');
  assert.equal(resultText({ content: [{ type: 'text', text: 'hi' }] }).output, 'hi');
  const rows = entryRows({ kind: 'tool', badge: 'ROOT', label: 'id', output: 'uid=0', status: '' }, 40);
  assert.equal(rows[0].spans[0].style, 'chipRoot');
});

test('5: permission panel has 3 options with adaptive scope; option 2 saves a per-project rule (0600) that skips the next prompt', async () => {
  const f = await fixture({ allowExec: true });
  try {
    const ask = f.app.approve({ command: 'npm view command-code version 2>&1 | head -5', reason: 'check registry', root: false });
    const lines = screen(f.app);
    assert.ok(lines.some(l => /── Execute Shell Command/.test(l)));
    assert.ok(lines.some(l => l.includes(`LOCAL · ${f.dir}`)));
    assert.ok(lines.some(l => /Reason: check registry/.test(l)));
    assert.ok(lines.some(l => l.startsWith('❯ 1. Yes')));
    assert.ok(lines.some(l => l.includes("2. Yes, don't ask again for `npm` commands in this project")));
    assert.ok(lines.some(l => l.includes('3. No, or tell ST what to do instead…')));
    await type(f.app, '2'); await key(f.app, 'return'); assert.equal(await ask, true);
    await new Promise(r => setTimeout(r, 30));
    const rulesFile = join(f.dir, 'home', 'permissions.json');
    assert.equal((await stat(rulesFile)).mode & 0o777, 0o600);
    assert.match(await readFile(rulesFile, 'utf8'), /"prefix"/);
    assert.equal(await f.app.approve({ command: 'npm test', reason: 'r', root: false }), true, 'remembered: no panel');
    assert.equal(f.app.panel, null);
    const compound = f.app.approve({ command: 'npm test; rm -rf x', reason: 'r', root: false });
    assert.equal(f.app.panel.type, 'approval', 'compound command still asks'); await key(f.app, 'escape'); assert.equal(await compound, false);
    // Exact and set scopes.
    f.app.approve({ command: 'curl -s https://registry.npmjs.org/x', reason: 'r', root: false });
    assert.ok(screen(f.app).some(l => l.includes("don't ask again for this exact command"))); await key(f.app, 'escape');
    f.app.approve({ command: 'git status; ls', reason: 'r', root: false });
    assert.ok(screen(f.app).some(l => l.includes('these commands (`git`, `ls`)'))); await key(f.app, 'escape');
    await f.app.command('/permissions'); assert.equal(f.app.panel.type, 'permissions');
    assert.ok(f.app.panelItems().some(i => i.id === '`npm` commands'));
    await f.app.select(f.app.panelItems().find(i => i.action === 'clear'));
    assert.equal(f.app.runtime.rules.length, 0);
  } finally { await f.dispose(); }
});

test('5: option 3 sends typed text back to the model; ROOT keeps typed gate with no remember; plan exit always asks', async () => {
  let step = 0, seen;
  const f = await fixture({ allowExec: true, approvalMode: 'ask' }, { complete: async (c, messages) => {
    if (++step === 1) return toolCall('du -sh .');
    seen = messages.at(-1); return { role: 'assistant', content: 'OK, instead.' };
  }, run: async () => assert.fail('must not run') });
  try {
    const turn = f.app.ask('size?'); for (let i = 0; i < 10 && f.app.panel?.type !== 'approval'; i++) await tick();
    await type(f.app, 'use ls -1 instead');
    assert.equal(f.app.panel.selection, 2); assert.ok(screen(f.app).some(l => l.startsWith('❯ 3. use ls -1 instead')));
    await key(f.app, 'return'); await turn;
    assert.deepEqual(JSON.parse(seen.content), { denied: 'Human declined this command', user_instruction: 'use ls -1 instead' });
    assert.ok(f.app.transcript(100).some(r => /Denied · Human declined this command · you said: “use ls -1 instead”/.test(r.text)));
    const root = f.app.approve({ command: 'id', reason: 'r', root: true });
    const lines = screen(f.app);
    assert.ok(lines.some(l => /Execute as ROOT/.test(l)) && !lines.some(l => /don't ask again/.test(l)));
    await type(f.app, '2'); await key(f.app, 'return'); assert.notEqual(await root, true, 'digits never approve root');
    const plan = f.app.approve({ command: '1. a\n2. b', reason: 'Review', root: false, kind: 'plan', title: 'Approve plan · ExitPlanMode' });
    assert.ok(!screen(f.app).some(l => /don't ask again/.test(l))); await type(f.app, 'y'); await key(f.app, 'return'); assert.equal(await plan, true);
    const registry = f.app.approve({ command: 'add MCP registry entry x', reason: 'r', root: false, kind: 'registry' });
    assert.ok(!screen(f.app).some(l => /don't ask again/.test(l))); await key(f.app, 'escape'); assert.equal(await registry, false);
  } finally { await f.dispose(); }
});

test('5: time waiting at a permission prompt is excluded from "Worked for"', async () => {
  let step = 0;
  const f = await fixture({ allowExec: true, approvalMode: 'ask' }, { complete: async () => ++step === 1 ? toolCall('ls') : { role: 'assistant', content: 'done' },
    run: async () => ({ exitCode: 0, output: 'a' }) });
  try {
    const turn = f.app.ask('go'); for (let i = 0; i < 10 && f.app.panel?.type !== 'approval'; i++) await tick();
    f.app.turn.start -= 60000; f.app.turn.waitStart -= 59000; // 59 of 60 seconds spent waiting on you
    await key(f.app, 'return'); await turn;
    const worked = f.app.entries.find(e => e.kind === 'worked');
    assert.ok(worked.ms >= 1000 && worked.ms < 3000, String(worked.ms));
    assert.ok(f.app.transcript(80).some(r => /^✻ Worked for [12]s$/.test(r.text)));
  } finally { await f.dispose(); }
});

test('6: answers render as markdown: no literal **, bordered tables, headings styled', async () => {
  const f = await fixture({}, { complete: async () => ({ role: 'assistant', content: '## Plan\n\n**Files at the top level**\n\n| a | b |\n|---|---|\n| সার্ভিস | ফাইল |' }) });
  try {
    await f.app.ask('q');
    const rows = f.app.transcript(60), text = rows.map(r => r.text);
    assert.ok(!text.some(l => l.includes('**'))); assert.ok(text.some(l => l.includes('┌')) && text.some(l => l.includes('└')));
    assert.ok(text.some(l => /│ সার্ভিস/.test(l)));
    assert.ok(rows.some(r => r.spans.some(s => s.text.includes('Plan') && s.style === 'heading')));
  } finally { await f.dispose(); }
});

test('7+8: a shell-task exchange closes with ✻ Worked for and fits in 15-20 lines with blank lines between blocks', async () => {
  let step = 0;
  const f = await fixture({ allowExec: true, approvalMode: 'turbo' }, {
    complete: async (c, m, { onDelta }) => {
      if (++step === 1) { onDelta("I'll list the directory and count the JSON files."); return { ...toolCall('ls -la; find . -maxdepth 1 -name "*.json" | wc -l; du -sh .'), content: "I'll list the directory and count the JSON files." }; }
      const text = 'Here is the workspace:\n\n- **Files:** 6 entries\n- **JSON files:** 2\n- **Total size:** 24K';
      onDelta(text); return { role: 'assistant', content: text };
    }, run: async () => ({ exitCode: 0, signal: null, timedOut: false, cancelled: false, truncated: false, output: LS }) });
  try {
    f.app.entries = [];
    await f.app.ask('List the files in the current directory, count how many are JSON files, and tell me the total size of the directory.');
    const rows = f.app.transcript(100).map(r => r.text);
    while (rows.at(-1) === '') rows.pop();
    assert.ok(rows.length >= 15 && rows.length <= 20, `${rows.length} lines:\n${rows.join('\n')}`);
    assert.match(rows.at(-1), /^✻ Worked for \d+s$/);
    assert.equal(rows[2], '', 'blank line between blocks');
  } finally { await f.dispose(); }
});

test('9: semantic palette applies in auto theme (foreground spans), 256-colour fallback, NO_COLOR keeps markers only', () => {
  assert.match(spanStyle('auto', 'accent', { trueColor: true }), /38;2;165;153;233/);
  assert.match(spanStyle('auto', 'ok', { depth: '256', trueColor: false }), /38;5;78/);
  assert.match(spanStyle('auto', 'userBar', { trueColor: true }), /48;2;59;29;143/);
  assert.match(spanStyle('auto', 'chip', { trueColor: true }), /48;2;91;33;182/);
  assert.match(spanStyle('dark', 'danger', { trueColor: true }), /38;2;251;113;133/);
  assert.equal(spanStyle('auto', 'accent', { color: false }), '');
  assert.equal(spanStyle('auto', 'chip', { color: false }), '\x1b[7m\x1b[1m');
  assert.equal(colorDepth({ TERM: 'xterm-256color' }), '256'); assert.equal(colorDepth({ COLORTERM: 'truecolor' }), 'true'); assert.equal(colorDepth({ TERM: 'xterm' }), '16');
  assert.doesNotMatch(rowStyle('auto', 'muted', { trueColor: false }), /\x1b\[(90|2)m/);
  // Spans are drawn as separate SGR runs, so the transcript is no longer monochrome.
  const input = new PassThrough(), output = new PassThrough(), chunks = [];
  input.isTTY = output.isTTY = true; input.setRawMode = () => {}; output.columns = 41; output.rows = 3; output.on('data', c => chunks.push(String(c)));
  const t = new Terminal({ input, output, env: { COLORTERM: 'truecolor' } });
  t.start(); t.draw([{ text: '❯ hi', spans: [{ text: '❯ ', style: 'userMarker' }, { text: 'hi', style: 'userBar' }], fill: 'userBar' }]); t.stop();
  assert.match(t.previous[0], /48;2;59;29;143m(\x1b\[1m)?❯ .*48;2;59;29;143mhi.*48;2;59;29;143m {36}/);
});

test('10: /model picker is grouped by provider, active model ticked, search across providers, header shows provider/model · provider', async () => {
  const f = await fixture();
  try {
    f.app.runtime.providers = {
      list: async () => ({ activeProviderId: 'b', providers: [{ id: 'a', name: 'Local', model: 'x1' }, { id: 'b', name: 'Mega', model: 'deepseek-v4.1-flash' }] }),
      loadDraft: async id => id, listModels: async id => id === 'a' ? ['x1', 'x2'] : ['deepseek-v4.1-flash', 'deepseek-v4.1-pro']
    };
    await f.app.command('/model'); await f.app.modelsTask;
    const lines = screen(f.app);
    assert.ok(lines.some(l => l.includes('Choose model · mega/deepseek-v4.1-flash · Mega')));
    const mega = lines.findIndex(l => /^ {2}Mega {2}2 models · active/.test(l)), local = lines.findIndex(l => /^ {2}Local {2}2 models/.test(l));
    assert.ok(mega > 0 && local > mega, 'active provider section first');
    assert.ok(lines.some(l => /^❯ ✔ deepseek-v4.1-flash/.test(l)), 'active ticked and preselected');
    await type(f.app, 'x2'); assert.deepEqual(f.app.panelItems().map(i => i.id), ['x2']);
    assert.ok(screen(f.app).some(l => /^ {2}Local/.test(l)) && !screen(f.app).some(l => /^ {2}Mega {2}/.test(l)));
  } finally { await f.dispose(); }
});

test('11: /mcp add is a 3-step wizard (command or URL → name → add), no JSON fields; list shows ✔ connected · N tools / ✘ failed (404)', async () => {
  const servers = {};
  const registry = { load: async () => ({ servers }), add: async (id, server, auth) => { assert.equal(await auth.confirm({ operation: 'add', id }), true); servers[id] = server; } };
  const f = await fixture({ approvalMode: 'turbo' }, { runtimeOptions: { registry, loadClients: async () => new Map() } });
  try {
    await f.app.runtime.showMcp(); await f.app.select(f.app.panelItems().find(i => i.action === 'add'));
    assert.equal(f.app.panel.type, 'mcp-form');
    assert.ok(screen(f.app).some(l => /Step 1 of 3 · Command or URL/.test(l)));
    assert.ok(!screen(f.app).some(l => /JSON|Executable|Arguments/.test(l)));
    await type(f.app, 'API_TOKEN=s3cret npx -y "@playwright/mcp@latest"'); await key(f.app, 'return');
    assert.ok(screen(f.app).some(l => /Step 2 of 3 · Name/.test(l))); assert.equal(f.app.panel.fields.id, 'playwright');
    await key(f.app, 'return'); assert.ok(screen(f.app).some(l => /playwright · local command · npx -y @playwright\/mcp@latest · env API_TOKEN \(masked\)/.test(l)));
    assert.ok(!screen(f.app).some(l => l.includes('s3cret')));
    await key(f.app, 'return'); await f.app.formTask;
    assert.deepEqual(servers.playwright, { transport: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'], env: { API_TOKEN: 's3cret' }, enabled: true });
    f.app.runtime.mcpForm(); await type(f.app, 'https://mcp.amartools.xyz/mcp'); await key(f.app, 'return');
    assert.equal(f.app.panel.fields.id, 'amartools'); await key(f.app, 'return'); await key(f.app, 'return'); await f.app.formTask;
    assert.deepEqual(servers.amartools, { transport: 'http', url: 'https://mcp.amartools.xyz/mcp', enabled: true });
    f.app.runtime.mcpStates.set('amartools', 'ready'); f.app.runtime.mcpToolCounts.set('amartools', 18);
    f.app.runtime.mcpStates.set('playwright', 'failed (HTTP_404)');
    await f.app.runtime.showMcp(); const lines = screen(f.app);
    assert.ok(lines.some(l => /amartools\s+✔ connected · 18 tools/.test(l)));
    assert.ok(lines.some(l => /playwright\s+✘ failed \(404\)/.test(l)));
  } finally { await f.dispose(); }
});

test('12: /agents is a 4-step wizard; key Enter opens model list; select auto TEST+save+home; error retries', async () => {
  const f = await fixture();
  try {
    const saved = []; let failTest = true;
    f.app.runtime.providers = { ...f.app.runtime.providers,
      createDraft: fields => ({ fields }), updateDraft: (h, x) => Object.assign(h.fields, x),
      listModels: async () => ['m1', 'm2'],
      testConnection: async () => { if (failTest) throw Object.assign(new Error('x'), { code: 'HTTP_401' }); return { ok: true }; },
      save: async h => { saved.push({ ...h.fields }); }, list: async () => ({ providers: [] }), getActiveProvider: async () => null };
    await f.app.runtime.providerForm();
    assert.ok(screen(f.app).some(l => /Step 1 of 4 · Provider name/.test(l)));
    await type(f.app, 'Mega'); await key(f.app, 'return');
    assert.ok(screen(f.app).some(l => /Step 2 of 4 · Endpoint/.test(l)));
    await key(f.app, 'escape'); assert.ok(screen(f.app).some(l => /Step 1 of 4/.test(l)), 'Esc = back one step');
    await key(f.app, 'return'); await type(f.app, 'https://api.example.com/v1'); await key(f.app, 'return');
    assert.ok(screen(f.app).some(l => /Step 3 of 4 · API key/.test(l)));
    await type(f.app, 'sk-secret-value'); assert.ok(!screen(f.app).some(l => l.includes('sk-secret-value')), 'key masked');
    await key(f.app, 'return'); await f.app.formTask;
    assert.equal(f.app.panel.type, 'draft-model', 'key Enter opens model list');
    assert.ok(screen(f.app).some(l => /Step 4 of 4 · Select model/.test(l)));
    await key(f.app, 'return'); await f.app.formTask;
    assert.equal(saved.length, 0, 'TEST fail does not save');
    assert.equal(f.app.panel.type, 'draft-model', 'error stays on model list for retry');
    assert.ok(screen(f.app).some(l => /TEST failed \(HTTP_401\)/.test(l)), 'clear error shown');
    failTest = false;
    await key(f.app, 'return'); await f.app.formTask;
    assert.equal(f.app.panel, null, 'select auto TEST+save goes home');
    assert.deepEqual(saved[0], { id: saved[0].id, name: 'Mega', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-value', model: 'm1' });
    // Preset prefills name+endpoint and starts at key step.
    await f.app.runtime.providerForm(null, 'agnes');
    assert.equal(f.app.panel.index, 2); assert.equal(f.app.panel.fields.name, 'Agnes');
    assert.equal(f.app.panel.fields.baseUrl, 'https://apihub.agnes-ai.com/v1');
    assert.ok(screen(f.app).some(l => /Step 3 of 4 · API key/.test(l)));
  } finally { await f.dispose(); }
});

test('13: env overrides are recorded, shown in the status line, cleared by a GUI provider choice; 401 names the variable', async () => {
  const env = { OPENAI_API_KEY: 'sandbox-key' };
  const c = validateConfig({ model: 'm' }, env);
  assert.deepEqual(c.envOverrides, ['OPENAI_API_KEY']);
  assert.deepEqual(validateConfig({ model: 'm' }, {}).envOverrides, []);
  assert.deepEqual(validateConfig({ model: 'm' }, { OPENAI_BASE_URL: 'https://x/v1', OPENAI_MODEL: 'y' }).envOverrides, ['OPENAI_BASE_URL', 'OPENAI_MODEL']);
  const f = await fixture({}, { env, complete: async () => { throw new Error('Provider HTTP 401; check endpoint, key, model and tool-calling support'); } });
  try {
    const lines = screen(f.app);
    assert.ok(lines.some(l => /model: .*env override \(OPENAI_API_KEY\)/.test(l)));
    assert.ok(lines.some(l => l.includes('env override (OPENAI_API_KEY)')), 'env override shown');
    await f.app.ask('hi');
    assert.ok(f.app.entries.some(e => /Likely cause: OPENAI_API_KEY is set in your environment/.test(e.text)));
    f.app.runtime.providers = { getActiveProvider: async () => ({ name: 'Mega', apiKey: 'k', baseUrl: 'https://m/v1', model: 'm' }) };
    await f.app.runtime.syncProvider();
    assert.deepEqual(f.app.config.envOverrides, []); assert.ok(!screen(f.app).some(l => /env override/.test(l)));
  } finally { await f.dispose(); }
});

test('14: Enter submits via kitty CSI-u and xterm modifyOtherKeys; Ctrl+Enter/Ctrl+J newline; footer shows Enter send', async () => {
  for (const seq of ['\x1b[13;5u', '\x1b[27;5;13~']) assert.equal(inputAction('', decodeEnhancedKey(seq)), 'newline');
  assert.equal(inputAction('\n', { name: 'enter', sequence: '\n' }), 'newline');
  assert.equal(inputAction('\r', { name: 'return' }), 'submit');
  const f = await fixture();
  try {
    assert.ok(!screen(f.app).some(l => l.startsWith('enter send')));
    await type(f.app, 'hi'); await f.app.key('', decodeEnhancedKey('\x1b[13;1u')); await f.app.turnTask;
    assert.equal(f.app.agent.messages[1].content, 'hi');
  } finally { await f.dispose(); }
});

test('resume renders saved sessions with the same blocks (user bar, chips), never JSON', async () => {
  let step = 0;
  const f = await fixture({ allowExec: true, approvalMode: 'turbo' }, { complete: async () => ++step === 1 ? toolCall('ls') : { role: 'assistant', content: 'Two files.' },
    run: async () => ({ exitCode: 0, signal: null, timedOut: false, cancelled: false, truncated: false, output: 'a.json\nb.json' }) });
  try {
    await f.app.ask('what files?'); const id = f.app.runtime.current.id;
    await f.app.runtime.resume(id);
    const text = f.app.transcript(80).map(r => r.text);
    assert.ok(text.some(l => l.startsWith('❯ what files?')));
    assert.ok(text.includes(' SHELL  [ls]')); assert.ok(text.includes(' │ a.json'));
    assert.ok(!text.some(l => /\{"|exitCode/.test(l)));
    assert.equal(duration(67000), '1m 7s');
  } finally { await f.dispose(); }
});
