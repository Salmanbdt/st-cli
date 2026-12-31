import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { validateConfig } from '../src/config.js';
import { Agent } from '../src/agent.js';
import { TuiApp } from '../src/tui/app.js';
import { Settings } from '../src/tui/settings.js';
import { decodeMouse, scrollDelta, enableMouse } from '../src/tui/mouse.js';
import { executionPolicy, shellSpec } from '../src/executor.js';

function fixture(raw = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'st-v143-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ model: 'mock', workspace: dir, allowExec: true, ...raw }), { mode: 0o600 });
  const config = validateConfig(JSON.parse(readFileSync(path)), {});
  const terminal = new EventEmitter();
  Object.assign(terminal, { width: 79, height: 30, ascii: false, start() {}, stop() {}, draw() {} });
  const settings = new Settings(config, { path, env: {} });
  const app = new TuiApp(config, { terminal, settings,
    remoteFactory: () => ({ async stop() {}, async command() {} }),
    runtimeOptions: { home: join(dir, 'home') },
    agentFactory: (c, o) => new Agent(c, { ...o, uid: 1000, run: async () => ({ output: 'ok', exitCode: 0 }) }) });
  return { app, config, path, settings, terminal, dispose() { clearTimeout(app.redraw); rmSync(dir, { recursive: true, force: true }); } };
}

test('mouse: 1002 drag tracking enabled, wheel/drag decode, scroll sign', () => {
  assert.match(enableMouse, /\?1002h/); assert.match(enableMouse, /\?1006h/);
  assert.deepEqual(decodeMouse('\x1b[<64;10;5M').direction, 'up');
  assert.equal(scrollDelta(decodeMouse('\x1b[<64;10;5M'), 3), 3);
  assert.equal(scrollDelta(decodeMouse('\x1b[<65;10;5M'), 3), -3);
  const drag = decodeMouse('\x1b[<32;10;8M');
  assert.equal(drag.type, 'button'); assert.equal(drag.button, 0); assert.equal(drag.motion, true); assert.equal(drag.y, 8);
  assert.equal(decodeMouse('\x1b[<0;10;8m').release, true);
});

test('app mouse: wheel and touch drag scroll transcript, release resets', () => {
  const f = fixture();
  try {
    f.app.mouse(decodeMouse('\x1b[<64;5;5M')); assert.equal(f.app.scroll, 3);
    f.app.mouse(decodeMouse('\x1b[<65;5;5M')); assert.equal(f.app.scroll, 0);
    f.app.mouse(decodeMouse('\x1b[<0;5;10M')); // press
    f.app.mouse(decodeMouse('\x1b[<32;5;14M')); // drag down 4 rows
    assert.equal(f.app.scroll, 4);
    f.app.mouse(decodeMouse('\x1b[<32;5;12M')); // drag up 2
    assert.equal(f.app.scroll, 2);
    f.app.mouse(decodeMouse('\x1b[<0;5;12m')); assert.equal(f.app.dragY, null);
    f.settings.mouseScroll = false;
    f.app.mouse(decodeMouse('\x1b[<64;5;5M')); assert.equal(f.app.scroll, 2);
  } finally { f.dispose(); }
});

test('settings: Allow root row exists, save persists, policy + su spec', async () => {
  const f = fixture({ allowRoot: false });
  try {
    f.app.showConfig();
    assert.ok(f.app.panel.items.some(i => i.id === 'Allow root'));
    assert.ok(f.app.panel.items.some(i => i.id === 'Mouse scroll'));
    assert.match(executionPolicy(f.config, { root: true }), /Allow root/);
    f.settings.save({ allowRoot: true });
    assert.equal(f.config.allowRoot, true);
    assert.equal(JSON.parse(readFileSync(f.path)).allowRoot, true);
    assert.equal(executionPolicy(f.config, { root: true }), null);
    assert.deepEqual(shellSpec(f.config, { root: true, command: 'id' }), { file: 'su', args: ['-c', 'id'] });
    f.config.telegram.allowExec = true;
    assert.equal(executionPolicy(f.config, { root: true }, true), null); // root remotely allowed
    assert.throws(() => f.settings.save({ allowRoot: 'yes' }));
  } finally { f.dispose(); }
});

test('agent prompt states root helper state', () => {
  const off = fixture({ allowRoot: false }); const on = fixture({ allowRoot: true });
  try {
    assert.match(off.app.agent.messages[0].content, /Root helper.*DISABLED/);
    assert.match(on.app.agent.messages[0].content, /Root helper.*enabled/);
  } finally { off.dispose(); on.dispose(); }
});

test('/plan off exits locally, no trap', async () => {
  const f = fixture();
  try {
    await f.app.command('/plan');
    assert.equal(f.app.runtime.plan.active, true);
    await f.app.command('/plan off');
    assert.equal(f.app.runtime.plan.active, false);
    assert.match(f.app.entries.at(-1).text, /PLAN off/);
  } finally { f.dispose(); }
});
