import { fail, validateServer } from './registry.js';

// Tokenization only: never expands variables, globs, substitutions or shell operators.
function split(line) {
  const words = [];
  let word = '', quote, started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'") quote = undefined; else word += c;
    } else if (c === '\\') {
      if (++i === line.length) throw fail('CONFIG', 'Unterminated command escape');
      const next = line[i];
      // POSIX double quotes preserve backslashes before non-special characters.
      if (quote === '"' && !['$', '`', '"', '\\', '\n'].includes(next)) word += '\\';
      if (next !== '\n') word += next;
      started = true;
    } else if (quote === '"') {
      if (c === '"') quote = undefined; else word += c;
    } else if (c === "'" || c === '"') { quote = c; started = true; }
    else if (/\s/.test(c)) {
      if (started) { words.push(word); word = ''; started = false; }
    } else { word += c; started = true; }
  }
  if (quote) throw fail('CONFIG', 'Unterminated command quote');
  if (started) words.push(word);
  return words;
}
export function parseMcpTarget(line) {
  if (typeof line !== 'string' || !line.trim() || /[\0\r\n]/.test(line))
    throw fail('CONFIG', 'Enter one command or HTTP URL');
  line = line.trim();
  if (/^https?:\/\//.test(line)) {
    const target = { transport: 'http', url: line };
    validateServer(target); return target;
  }
  const words = split(line), env = {};
  if (words[0] === '--') words.shift();
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
    const token = words.shift(), pos = token.indexOf('=');
    Object.defineProperty(env, token.slice(0, pos), { value: token.slice(pos + 1), enumerable: true, configurable: true, writable: true });
  }
  if (words[0] === '--') words.shift();
  if (!words.length || !words[0]) throw fail('CONFIG', 'Enter a server command');
  const target = { transport: 'stdio', command: words.shift(), args: words, env };
  validateServer(target); return target;
}
export function suggestMcpName(target) {
  let name;
  if (target?.transport === 'http') {
    let host;
    try { host = new URL(target.url).hostname; } catch { throw fail('CONFIG', 'Invalid HTTP server URL'); }
    const parts = host.replace(/^www\./, '').split('.');
    name = parts[0] === 'mcp' && parts.length > 1 ? parts[1] : parts[0];
  } else {
    const command = String(target?.command || '').split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|bat)$/i, '');
    const args = target?.args || [];
    let pkg;
    if (['npx', 'npm', 'pnpm', 'yarn', 'bun', 'bunx', 'uvx'].includes(command))
      pkg = args.find(arg => !arg.startsWith('-') && !['exec', 'dlx', 'x'].includes(arg));
    if (pkg?.startsWith('@')) name = pkg.slice(1).split('/')[0];
    else name = (pkg || command).replace(/@.*$/, '').split(/[\\/]/).at(-1);
  }
  name = String(name || 'mcp').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  return name || 'mcp';
}
export function toServer(target) { return validateServer({ ...target, enabled: true }); }
