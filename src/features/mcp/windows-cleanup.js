import { spawn } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { win32 } from 'node:path';
import { fail } from './errors.js';

// Internal lifecycle seam exported for deterministic adapter tests. The public
// client never accepts platform/executable/spawn overrides.
export async function prepareWindowsCleanup({
  enabled = false, platform = process.platform, systemRoot = process.env.SystemRoot,
  spawnProcess = spawn, statFile = lstat, timeoutMs = 2000
} = {}) {
  if (platform !== 'win32') return undefined;
  if (enabled !== true) throw fail('UNSUPPORTED', 'Native Windows launch is disabled; use WSL or explicitly opt into untested Windows cleanup');
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:\\/.test(systemRoot) ||
      /[\0\r\n]/.test(systemRoot) || win32.normalize(systemRoot) !== systemRoot ||
      systemRoot.endsWith('\\') || systemRoot.includes('/'))
    throw fail('WINDOWS_PREFLIGHT', 'A trusted absolute canonical SystemRoot is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000)
    throw fail('CONFIG', 'Invalid taskkill timeout');
  const executable = win32.join(systemRoot, 'System32', 'taskkill.exe');
  try {
    const stat = await statFile(executable);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error();
  } catch { throw fail('WINDOWS_PREFLIGHT', 'Trusted SystemRoot taskkill.exe is unavailable; native Windows launch refused'); }
  return Object.freeze({
    terminate(pid) {
      if (!Number.isSafeInteger(pid) || pid < 1) return Promise.reject(fail('TREE_CLEANUP', 'Invalid Windows child process id'));
      return new Promise((resolve, reject) => {
        let utility, timer, settled = false;
        const finish = (error) => {
          if (settled) return;
          settled = true; clearTimeout(timer);
          if (error) reject(error); else resolve();
        };
        try {
          utility = spawnProcess(executable, ['/PID', String(pid), '/T', '/F'], {
            shell: false, stdio: 'ignore', windowsHide: true,
            env: { SystemRoot: systemRoot, WINDIR: systemRoot }
          });
          utility.once('error', () => finish(fail('TREE_CLEANUP', 'Windows process-tree cleanup utility could not start')));
          utility.once('exit', code => finish(code === 0 ? undefined : fail('TREE_CLEANUP', 'Windows process-tree cleanup utility failed; descendants may remain')));
          timer = setTimeout(() => {
            try { utility.kill('SIGKILL'); } catch {}
            finish(fail('TREE_CLEANUP_TIMEOUT', 'Windows process-tree cleanup timed out; descendants may remain'));
          }, timeoutMs);
        } catch { finish(fail('TREE_CLEANUP', 'Windows process-tree cleanup utility could not start')); }
      });
    }
  });
}
export async function terminateWindowsChild(cleanup, child) {
  let error;
  try { await cleanup.terminate(child.pid); }
  catch (failure) { error = failure; }
  try { child.kill('SIGKILL'); }
  catch { error ??= fail('TREE_CLEANUP', 'Windows direct-child cleanup failed; processes may remain'); }
  return error;
}
