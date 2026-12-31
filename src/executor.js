import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';

// Bidi/zero-width controls can spoof the approval display; ESC/controls can
// repaint the terminal. Neither belongs in a proposed command or its reason.
const SPOOF = /[\u202a-\u202e\u2066-\u2069\ufeff]/;
export function validateCommand(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) ||
      typeof args.command !== 'string' || !args.command.trim() || args.command.length > 12000 ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(args.command) || SPOOF.test(args.command))
    throw new Error('Invalid command');
  if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 3000 ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(args.reason) || SPOOF.test(args.reason))
    throw new Error('Command needs a reason');
  if (typeof args.root !== 'boolean') throw new Error('Command needs root: true or false');
  return { command: args.command, reason: args.reason, root: args.root };
}
export function executionPolicy(config, args, remote = false, uid = process.getuid?.()) {
  if (!config.allowExec || (remote && !config.telegram?.allowExec)) return 'Command execution is disabled in configuration';
  if (args.root && !config.allowRoot) return 'Root execution is disabled: turn it on in /settings > Allow root, then retry root:true';
  if (!args.root && uid === 0) return 'Agent is running as root; restart as a normal user. Root mode must be explicitly requested and approved';
  return null;
}
export function shellSpec(config, args) {
  if (!args.root) return { file: 'sh', args: ['-c', args.command] };
  return config.rootMethod === 'sudo'
    ? { file: 'sudo', args: ['-n', '--', 'sh', '-c', args.command] }
    : { file: 'su', args: ['-c', args.command] };
}
export function cleanEnvironment(env = process.env) {
  // Minimal environment: never inherit API keys, Telegram tokens, cloud credentials,
  // shell startup hooks or application secrets. Commands still have the user's file access.
  const out = Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'PREFIX', 'ANDROID_ROOT', 'ANDROID_DATA', 'EXTERNAL_STORAGE']
    .filter(k => typeof env[k] === 'string' && env[k]).map(k => [k, env[k]]));
  // A PATH-less shell cannot find Termux/system tools; supply a sane default.
  if (!out.PATH) out.PATH = [out.PREFIX && `${out.PREFIX}/bin`, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':');
  return out;
}
const clampInt = (v, fallback, min, max) =>
  Number.isFinite(v) && v > 0 ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
export async function execute(config, args, { signal, uid = process.getuid?.() } = {}) {
  validateCommand(args);
  const denied = executionPolicy(config, args, false, uid);
  if (denied) throw new Error(denied);
  if (signal?.aborted) throw new Error('Command cancelled');
  let cwd;
  try {
    cwd = realpathSync(config.workspace);
    if (!statSync(cwd).isDirectory()) throw new Error('not a directory');
  } catch { throw new Error(`Workspace directory does not exist: ${config.workspace}`); }
  const timeoutMs = clampInt(config.commandTimeoutMs, 30000, 100, 300000);
  const maxOutputBytes = clampInt(config.maxOutputBytes, 24000, 100, 1000000);
  const spec = shellSpec(config, args);
  return new Promise((resolve, reject) => {
    const child = spawn(spec.file, spec.args, { cwd, env: cleanEnvironment(), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', total = 0, truncated = false, timedOut = false, cancelled = false;
    let forceTimer;
    function killGroup(sig) {
      if (!child.pid) return;
      try { process.kill(-child.pid, sig); } catch { /* already exited */ }
    }
    function stop() {
      killGroup('SIGTERM');
      forceTimer ??= setTimeout(() => killGroup('SIGKILL'), 1000);
    }
    function consume(chunk) {
      const remaining = maxOutputBytes - total;
      if (remaining > 0) output += chunk.subarray(0, remaining).toString('utf8');
      total += chunk.length;
      if (total > maxOutputBytes && !truncated) { truncated = true; stop(); }
    }
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const abort = () => { cancelled = true; stop(); };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', consume);
    child.stderr.on('data', consume);
    const cleanup = () => { clearTimeout(timer); clearTimeout(forceTimer); signal?.removeEventListener('abort', abort); };
    child.once('error', () => { cleanup(); killGroup('SIGKILL'); reject(new Error(`Cannot start ${spec.file}; install it and check permissions`)); });
    child.once('close', (code, sig) => {
      cleanup();
      // Only a forced stop kills the group. A normal exit must leave
      // intentionally backgrounded daemons (nohup server &) alive.
      if (timedOut || cancelled || truncated) killGroup('SIGKILL');
      while (Buffer.byteLength(output) > maxOutputBytes) output = output.slice(0, -1);
      resolve({
        exitCode: code, signal: sig, timedOut, cancelled, truncated, output,
        ...(timedOut ? { hint: `Command timed out after ${timeoutMs}ms; stdin is closed, so interactive commands cannot be answered` } : {})
      });
    });
  });
}
