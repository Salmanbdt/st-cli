import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const warnings = [];
const reported = new Set();
export const getPermissionWarnings = () => [...warnings];
export const drainPermissionWarnings = () => warnings.splice(0);
export const getStorageWarnings = getPermissionWarnings;
export const drainStorageWarnings = drainPermissionWarnings;

// Internal injection seam for simulated Windows tests, not a platform guarantee.
export function _createStorageAdapter({
  platform = process.platform, env = process.env, io = fs, paths = path,
  run = execute, onPermissionWarning,
} = {}) {
  const windows = platform === 'win32';
  const warning = 'Native Windows permissions unverified: saved under your user profile; owner-only ACL protection could not be confirmed.';
  let warned = false;
  function warn() {
    if (warned) return;
    warned = true;
    if (!reported.has(warning)) {
      reported.add(warning);
      warnings.push(warning);
      if (!onPermissionWarning) process.stderr.write(`Warning: ${warning}\n`);
    }
    // Notification failures must never prevent saving.
    try { onPermissionWarning?.(warning); } catch { /* notification only */ }
  }
  function safePath(target) {
    const resolved = paths.resolve(target);
    if (!windows) return resolved;
    const profile = env.USERPROFILE;
    if (!profile || !paths.isAbsolute(profile) || !paths.isAbsolute(target))
      throw Object.assign(new Error('Set USERPROFILE to your absolute Windows user profile and choose storage inside it.'), { code: 'UNSAFE_PATH' });
    const relative = paths.relative(paths.resolve(profile), resolved);
    // Do not accept device namespaces, ADS, UNC storage, or the profile root itself.
    if (!relative || relative === '..' || relative.startsWith(`..${paths.sep}`) ||
        paths.isAbsolute(relative) || /[:\x00-\x1f]/.test(relative) ||
        resolved.startsWith('\\\\') ||
        (paths.sep === '\\' && relative.split('\\').some(part =>
          /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))
      throw Object.assign(new Error('Choose a dedicated storage path inside USERPROFILE (for example %USERPROFILE%\\.st-cli).'), { code: 'UNSAFE_PATH' });
    return resolved;
  }
  async function noLinks(target) {
    const { root } = paths.parse(target);
    let current = root;
    for (const part of target.slice(root.length).split(paths.sep).filter(Boolean)) {
      current = paths.join(current, part);
      try {
        if ((await io.lstat(current)).isSymbolicLink())
          throw Object.assign(new Error('Storage must not use symlinks or junctions.'), { code: 'UNSAFE_PATH' });
      } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    }
  }
  let utilities;
  async function utilityPaths() {
    if (utilities) return utilities;
    const root = env.SystemRoot;
    // Never search PATH or accept a relative/UNC/device SystemRoot.
    if (!root || !/^[a-z]:\\[^:\x00-\x1f]*$/i.test(root) || /(?:^|\\)\.\.?(?:\\|$)/.test(root))
      throw new Error('Invalid SystemRoot');
    const system = paths.join(root, 'System32');
    const result = {
      whoami: paths.join(system, 'whoami.exe'),
      icacls: paths.join(system, 'icacls.exe'),
      powershell: paths.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    };
    for (const file of Object.values(result)) {
      await noLinks(file);
      const stat = await io.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Missing trusted OS utility');
    }
    utilities = result;
    return result;
  }
  async function command(file, args, extra = {}) {
    return run(file, args, {
      shell: false, timeout: 2500, killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024, windowsHide: true, ...extra,
    });
  }
  let sid;
  async function protect(target, directory = false) {
    if (!windows) return;
    // Never rewrite the ACL on the user's profile itself when a chosen config
    // file is immediately beneath it. The file still receives its own ACL.
    if (directory && env.USERPROFILE &&
        paths.relative(paths.resolve(env.USERPROFILE), paths.resolve(target)) === '') {
      warn();
      return;
    }
    safePath(target);
    await noLinks(target);
    try {
      const tools = await utilityPaths();
      if (!sid) {
        const { stdout } = await command(tools.whoami, ['/user', '/fo', 'csv', '/nh']);
        sid = stdout.match(/\bS-1-5-(?:\d+-)*\d+\b/)?.[0];
        if (!sid) throw new Error('Cannot determine current SID');
      }
      await command(tools.icacls, [target, '/inheritance:r', '/grant:r',
        `*${sid}:${directory ? '(OI)(CI)' : ''}F`, '/q']);
      // Get-Acl verifies both owner and the entire protected DACL, not localized
      // icacls display text or an exit status alone. Paths are passed via env.
      const script = '$ErrorActionPreference="Stop";' +
        '$a=Get-Acl -LiteralPath $env:ST_CLI_ACL_TARGET;' +
        '$s=$env:ST_CLI_ACL_SID;' +
        'if(!$a.AreAccessRulesProtected -or $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $s){exit 1};' +
        '$r=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]));' +
        'if($r.Count -eq 0){exit 1};' +
        'foreach($x in $r){if($x.IdentityReference.Value -ne $s -or $x.AccessControlType -ne "Allow" -or ($x.FileSystemRights -band 2032127) -ne 2032127){exit 1}};' +
        '[Console]::Write("ST_CLI_ACL_VERIFIED")';
      const { stdout } = await command(tools.powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { env: { ...env, ST_CLI_ACL_TARGET: target, ST_CLI_ACL_SID: sid } });
      if (stdout.trim() !== 'ST_CLI_ACL_VERIFIED') throw new Error('ACL not verified');
    } catch { warn(); }
  }
  async function syncDirectory(directory) {
    if (windows) return; // Windows cannot open/fsync directories with POSIX flags.
    const handle = await io.open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await handle.sync(); } finally { await handle.close(); }
  }
  async function noClobber(source, target) {
    try { await io.link(source, target); }
    catch (error) {
      if (!windows || !['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV'].includes(error.code)) throw error;
      // COPYFILE_EXCL retains no-clobber semantics, including existing symlinks.
      // Unlike link/rename this fallback is not atomic to readers.
      await io.copyFile(source, target, constants.COPYFILE_EXCL);
    }
  }
  return {
    windows, safePath, noLinks, protect, syncDirectory, noClobber,
    noFollow: windows ? 0 : constants.O_NOFOLLOW,
    nonBlock: windows ? 0 : constants.O_NONBLOCK,
  };
}

export const createStorageAdapter = ({ onPermissionWarning } = {}) =>
  _createStorageAdapter({ onPermissionWarning });
