import { test } from 'node:test';
import assert from 'node:assert/strict';
import { terminateChild } from '../lifecycle.js';
const never = new Promise(() => {});
function fakeChild() {
  const events = [];
  const stream = name => ({ destroy: () => events.push(name) });
  return { events, child: { pid: 123, stdin: stream('stdin'), stdout: stream('stdout'), stderr: stream('stderr'),
    unref: () => events.push('unref') } };
}
test('never-resolving post-KILL exit is bounded, diagnosed, unrefed and pipes destroyed', async () => {
  const { events, child } = fakeChild(), before = Date.now();
  const error = await terminateChild({ child, exit: never, kill: s => events.push(s), killGraceMs: 5, exitWaitMs: 10 });
  assert.equal(error.code, 'CLEANUP_TIMEOUT'); assert.ok(Date.now() - before < 500);
  assert.ok(events.includes('SIGTERM')); assert.ok(events.includes('SIGKILL'));
  assert.equal(events.at(-1), 'unref'); assert.equal(events.filter(x => x === 'stdout').length, 2);
});
test('cleanup warning stays safe if signaling and unref throw secret errors', async () => {
  const { child } = fakeChild(); child.unref = () => { throw Error('SECRET'); };
  const error = await terminateChild({ child, exit: never, kill: () => { throw Error('SECRET'); }, killGraceMs: 5, exitWaitMs: 5 });
  assert.equal(error.code, 'CLEANUP_TIMEOUT'); assert.ok(!error.message.includes('SECRET'));
});
test('normal exit is reaped and never unrefed', async () => {
  const { child, events } = fakeChild();
  const error = await terminateChild({ child, exit: Promise.resolve(), kill: s => events.push(s), killGraceMs: 5, exitWaitMs: 5 });
  assert.equal(error, undefined); assert.ok(!events.includes('unref')); assert.ok(events.includes('SIGKILL'));
});
test('Windows utility failure still falls back, with bounded missing-exit wait', async () => {
  const { child, events } = fakeChild(); child.kill = s => events.push(s);
  const error = await terminateChild({ child, exit: never, kill: s => events.push(s), killGraceMs: 5, exitWaitMs: 5,
    windowsCleanup: { terminate: async () => { throw Object.assign(Error('safe'), { code: 'TREE_CLEANUP' }); } } });
  assert.equal(error.code, 'CLEANUP_TIMEOUT'); assert.ok(events.includes('SIGKILL')); assert.ok(events.includes('unref'));
});
