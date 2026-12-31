import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.js';
import { validateConfig } from '../src/config.js';
import { commandTool, completion } from '../src/provider.js';
import { completionStream } from '../src/tui/transport.js';
import { PlanMode } from '../src/features/foundation/plan-mode.js';

const cfg = (raw = {}) => validateConfig({ model: 'fake', workspace: process.cwd(), ...raw }, {});
const answer = { role: 'assistant', content: 'Done' };
const command = { command: 'printf fixture', reason: 'Fixture only', root: false };
const tool = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });
const call = (name, args) => ({
  role: 'assistant', content: null,
  tool_calls: [{ type: 'function', id: 'fixture', function: { name, arguments: JSON.stringify(args) } }]
});
const sequence = (...messages) => async () => messages.shift() || answer;
const resultOf = a => JSON.parse(a.messages.find(m => m.role === 'tool').content);
async function exercise(raw, hooks = {}, name = 'run_command', args = command) {
  let approvals = 0, runs = 0;
  const a = new Agent(cfg(raw), {
    uid: 1000, complete: sequence(call(name, args), answer),
    approve: async () => { approvals++; return true; },
    run: async () => { runs++; return { output: 'fixture' }; }, ...hooks
  });
  await a.ask('fixture');
  return { a, approvals, runs, result: resultOf(a) };
}
test('local Turbo skips shell and root approval but never execution/root/uid policy', async () => {
  for (const root of [false, true]) {
    const out = await exercise({ allowExec: true, allowRoot: true }, { approvalMode: () => 'turbo' }, 'run_command', { ...command, root });
    assert.equal(out.approvals, 0); assert.equal(out.runs, 1);
  }
  const rootProcess = await exercise({ allowExec: true, allowRoot: true }, { uid: 0, approvalMode: () => 'turbo' }, 'run_command', { ...command, root: true });
  assert.equal(rootProcess.approvals, 0); assert.equal(rootProcess.runs, 1);
  for (const [raw, hooks, args] of [
    [{ allowExec: false }, {}, command],
    [{ allowExec: true, allowRoot: false }, {}, { ...command, root: true }],
    [{ allowExec: false }, { uid: 0 }, command]
  ]) {
    const out = await exercise(raw, { approvalMode: () => 'turbo', ...hooks }, 'run_command', args);
    assert.equal(out.approvals, 0); assert.equal(out.runs, 0); assert.ok(out.result.denied);
  }
});
test('approval mode callback is evaluated for each command and Ask still denies by default', async () => {
  let mode = 'ask', approvals = 0, runs = 0, step = 0;
  const a = new Agent(cfg({ allowExec: true }), {
    uid: 1000, approvalMode: () => mode,
    complete: async () => ++step <= 2 ? call('run_command', command) : answer,
    approve: async () => { approvals++; return true; },
    run: async () => { runs++; mode = 'turbo'; return { output: 'fixture' }; }
  });
  await a.ask('fixture'); assert.equal(approvals, 1); assert.equal(runs, 2);
  const denied = await exercise({ allowExec: true }, { approve: async () => false });
  assert.equal(denied.runs, 0); assert.match(denied.result.denied, /declined/);
});
test('remote Turbo: no approval ask, root allowed', async () => {
  const raw = { allowExec: true, allowRoot: true, telegram: { allowExec: true } };
  let out = await exercise(raw, { remote: true, approvalMode: () => 'turbo' });
  assert.equal(out.approvals, 0); assert.equal(out.runs, 1);
  out = await exercise(raw, { remote: true, approvalMode: () => 'turbo' }, 'run_command', { ...command, root: true });
  assert.equal(out.approvals, 0); assert.equal(out.runs, 1);
});
test('PlanMode blocks shell and MCP before approvals or dispatch; exec policy remains first', async () => {
  const planMode = new PlanMode(); planMode.enter('fixture');
  let out = await exercise({ allowExec: false }, { planMode });
  assert.match(out.result.denied, /disabled in configuration/);
  out = await exercise({ allowExec: true }, { planMode, approvalMode: () => 'turbo' });
  assert.equal(out.approvals, 0); assert.equal(out.runs, 0); assert.match(out.result.denied, /Plan mode/);
  out = await exercise({}, {
    planMode, extraTools: () => [tool('mcp_fixture')], callTool: () => assert.fail('plan blocks hook')
  }, 'mcp_fixture', {});
  assert.match(out.result.denied, /Plan mode/);
});
test('ExitPlanMode always requests explicit plan approval even Turbo and never runs shell', async () => {
  for (const accepted of [true, false]) {
    const planMode = new PlanMode(); planMode.enter('fixture');
    let requests = 0;
    const out = await exercise({ allowExec: true }, {
      planMode, approvalMode: () => 'turbo',
      approvePlan: async proposal => { requests++; assert.equal(proposal.kind, 'ExitPlanMode'); return accepted; }
    }, 'ExitPlanMode', { plan: 'Do the fixture' });
    assert.equal(requests, 1); assert.equal(out.runs, 0); assert.equal(out.approvals, 0);
    assert.equal(planMode.active, !accepted);
  }
  const planMode = new PlanMode(); planMode.enter();
  const out = await exercise({}, { planMode, remote: true, approvePlan: () => assert.fail('remote cannot exit plan') }, 'ExitPlanMode', { plan: 'fixture' });
  assert.match(out.result.denied, /local only/);
});
test('unknown tools denied; reserved names cannot be overridden; current inventory rechecked', async () => {
  for (const name of ['unknown', 'run_command', 'ExitPlanMode']) {
    const out = await exercise({ allowExec: false }, {
      extraTools: () => [tool(name)], callTool: () => assert.fail('reserved/unknown hook')
    }, name, name === 'run_command' ? command : {});
    assert.ok(out.result.denied || out.result.error);
  }
  let available = [tool('mcp_fixture')];
  const out = await exercise({}, {
    extraTools: () => available,
    complete: async () => { if (available.length) { available = []; return call('mcp_fixture', {}); } return answer; },
    callTool: () => assert.fail('removed tool must not dispatch')
  }, 'mcp_fixture', {});
  assert.match(out.result.error, /Unknown/);
});
test('current extra tool dispatch preserves args and abort signal', async () => {
  const controller = new AbortController(); let seen;
  const a = new Agent(cfg(), {
    extraTools: () => [tool('mcp_fixture')],
    complete: sequence(call('mcp_fixture', { input: 4 }), answer),
    callTool: async (name, args, { signal }) => { seen = { name, args, signal }; return { output: 'fake MCP' }; }
  });
  await a.ask('fixture', { signal: controller.signal });
  assert.deepEqual(seen, { name: 'mcp_fixture', args: { input: 4 }, signal: controller.signal });
  assert.equal(resultOf(a).output, 'fake MCP');
});
test('plan instruction is ephemeral, tools update after approved exit within same turn', async () => {
  const planMode = new PlanMode(); planMode.enter('fixture');
  let requests = 0;
  const a = new Agent(cfg(), {
    planMode, approvePlan: async () => true, extraTools: () => [tool('mcp_fixture'), tool('run_command'), tool('ExitPlanMode')],
    complete: async (_, messages, { tools }) => {
      requests++;
      if (requests === 1) {
        assert.match(messages[0].content, /PLAN MODE:/);
        assert.deepEqual(tools.map(t => t.function.name), ['ExitPlanMode']);
        return call('ExitPlanMode', { plan: 'Fixture' });
      }
      assert.doesNotMatch(messages[0].content, /PLAN MODE:/);
      assert.deepEqual(tools.map(t => t.function.name), ['run_command', 'mcp_fixture']);
      return answer;
    }
  });
  await a.ask('fixture');
  assert.doesNotMatch(a.messages[0].content, /PLAN MODE:/);
});
test('policy rechecked if plan or execution config changes during human approval', async () => {
  const planMode = new PlanMode();
  const out = await exercise({ allowExec: true }, { planMode, approve: async () => { planMode.enter(); return true; } });
  assert.equal(out.runs, 0); assert.match(out.result.denied, /Plan mode/);
});
test('request-only approval context tracks local Ask/Turbo, remote Turbo, no ask, with plan instruction last', async () => {
  let mode = 'ask';
  const planMode = new PlanMode();
  const requests = [];
  const a = new Agent(cfg(), {
    planMode, approvalMode: () => mode,
    complete: async (_, messages) => { requests.push(messages[0].content); return answer; }
  });
  const storedSystem = a.messages[0].content;
  await a.ask('first');
  mode = 'turbo'; await a.ask('second');
  assert.match(requests[0], /HOST APPROVAL MODE: Local Ask/);
  assert.match(requests[1], /HOST APPROVAL MODE: Local owner-enabled Turbo/);
  assert.match(requests[1], /without asking the user for permission in chat/);
  assert.doesNotMatch(requests[1], /HOST APPROVAL MODE: Local Ask/);
  planMode.enter(); await a.ask('third');
  assert.ok(requests[2].indexOf('PLAN MODE:') > requests[2].indexOf('HOST APPROVAL MODE:'));
  a.remote = true; await a.ask('fourth');
  assert.match(requests[3], /HOST APPROVAL MODE: Remote Turbo/);
  assert.doesNotMatch(requests[3], /owner-enabled Turbo/);
  assert.equal(a.messages[0].content, storedSystem);
  assert.doesNotMatch(storedSystem, /HOST APPROVAL MODE:|PLAN MODE:|Every command needs human approval/);
  assert.match(commandTool.function.description, /Ask requires human approval/);
  assert.match(commandTool.function.description, /Turbo may skip/);
});
test('structured onTool events redact secrets and controls, omit reasoning, survive observer errors and mutation even Turbo', async () => {
  const c = cfg({ allowExec: true }); c.apiKey = 'fixture-secret'; c.telegram.token = 'fixture-token';
  const events = [];
  const a = new Agent(c, {
    uid: 1000, approvalMode: () => 'turbo', complete: sequence(call('run_command', { ...command, reason: 'fixture-secret' }), answer),
    onTool: event => { events.push(structuredClone(event)); event.arguments.command = 'mutated'; throw new Error('observer'); },
    run: async (_, args) => {
      assert.equal(args.command, command.command);
      return { output: `fixture-secret ${String.fromCharCode(27)}[2J fixture-token`, reasoning: 'private', nested: { analysis: 'private' } };
    }
  });
  assert.equal(await a.ask('fixture'), 'Done');
  assert.deepEqual(events.map(e => e.phase), ['proposal', 'result']);
  assert.equal(events[0].name, 'run_command');
  assert.equal(events[0].arguments.reason, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(events), /fixture-secret|fixture-token|private/);
  assert.ok(!events[1].result.output.includes(String.fromCharCode(27)));
});
test('rejected async transcript observers do not break successful tool turns', async () => {
  const out = await exercise({ allowExec: true }, { onTool: async () => { throw new Error('fixture'); } });
  assert.equal(out.runs, 1);
});
for (const [label, complete] of [['completion', completion], ['completionStream', completionStream]]) {
  test(`${label} accepts dynamic tool schemas and retains command default`, async () => {
    for (const tools of [undefined, [tool('mcp_fixture')], []]) {
      const options = {
        fetchFn: async (_, init) => {
          assert.deepEqual(JSON.parse(init.body).tools, tools?.length ? tools : tools === undefined ? [commandTool] : undefined);
          return Response.json({ choices: [{ message: answer }] });
        },
        ...(tools === undefined ? {} : { tools })
      };
      assert.equal((await complete(cfg(), [{ role: 'user', content: 'fixture' }], options)).content, 'Done');
    }
  });
  test(`${label} receives Agent plan schemas through its normal completion seam`, async () => {
    const planMode = new PlanMode(); planMode.enter();
    const a = new Agent(cfg(), {
      planMode, complete: (c, messages, options) => complete(c, messages, { ...options, fetchFn: async (_, init) => {
        const body = JSON.parse(init.body);
        assert.deepEqual(body.tools.map(t => t.function.name), ['ExitPlanMode']);
        assert.match(body.messages[0].content, /PLAN MODE:/);
        return Response.json({ choices: [{ message: answer }] });
      } })
    });
    await a.ask('fixture'); assert.doesNotMatch(a.messages[0].content, /PLAN MODE:/);
  });
}
