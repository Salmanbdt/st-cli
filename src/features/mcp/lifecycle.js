import { fail } from './errors.js';
import { terminateWindowsChild } from './windows-cleanup.js';

// Internal lifecycle seam: tests inject a never-settling exit and fake child.
async function waitForExit(exit, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(exit).then(() => true, () => false),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); })
    ]);
  } finally { clearTimeout(timer); }
}
export async function terminateChild({ child, exit, kill, killGraceMs, exitWaitMs, windowsCleanup }) {
  let error;
  const pipes = () => {
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      try { stream?.destroy(); } catch {}
    }
  };
  const sendSignal = signal => {
    try { kill(signal); }
    catch (failure) {
      if (failure?.code !== 'ESRCH') error ??= fail('CLEANUP_SIGNAL', 'MCP process termination signal failed; processes may remain');
    }
  };
  pipes();
  if (windowsCleanup && child.pid) error = await terminateWindowsChild(windowsCleanup, child);
  else sendSignal('SIGTERM');
  await waitForExit(exit, killGraceMs);
  // POSIX: also terminate ordinary descendants after the direct child exits.
  sendSignal('SIGKILL');
  if (!await waitForExit(exit, exitWaitMs)) {
    error = fail('CLEANUP_TIMEOUT', 'MCP child exit was not confirmed before cleanup deadline; processes may remain');
    pipes();
    try { child.unref(); } catch {}
  }
  return error;
}
