// Workspace inspection helpers (own implementation, inspired by desktop
// agents' file/diff panels): bounded, read-only, no shell.
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

export function runGit(cwd, args, { timeoutMs = 10000, maxBytes = 120000 } = {}) {
  return new Promise(resolvePromise => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: maxBytes + 4096, windowsHide: true }, (error, stdout, stderr) => {
      const out = String(stdout || '');
      resolvePromise({
        ok: !error,
        text: out.slice(0, maxBytes) + (out.length > maxBytes ? '\n[truncated]' : ''),
        error: error ? String(stderr || error.message || 'git failed').trim().slice(0, 500) : ''
      });
    });
  });
}

export async function gitDiffSummary(cwd, runner = runGit) {
  const inside = await runner(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.text.trim() !== 'true') return 'Not a git work tree: ' + cwd;
  const [status, statOut, headDiff] = await Promise.all([
    runner(cwd, ['status', '--short', '--branch']),
    runner(cwd, ['diff', '--stat', 'HEAD']),
    runner(cwd, ['diff', '--unified=3', 'HEAD'])
  ]);
  // A repo with no commits yet has no HEAD: fall back to staged + unstaged.
  let diff = headDiff;
  if (!headDiff.ok) {
    const [staged, unstaged] = await Promise.all([
      runner(cwd, ['diff', '--cached', '--unified=3']),
      runner(cwd, ['diff', '--unified=3'])
    ]);
    diff = { ok: staged.ok || unstaged.ok, text: [staged.text, unstaged.text].filter(t => t.trim()).join('\n') };
  }
  const parts = ['Git status', status.text.trim() || '(clean)'];
  if (statOut.text.trim()) parts.push('', 'Changed files', statOut.text.trim());
  if (diff.text.trim()) parts.push('', 'Diff (working tree + staged vs HEAD)', diff.text.trim());
  else parts.push('', 'No diff. Untracked files appear in the status above, not in the diff.');
  return parts.join('\n');
}

const SKIP = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.next', '__pycache__']);
export async function listFiles(root, sub = '', { maxEntries = 200, maxDepth = 3 } = {}) {
  const base = resolve(root);
  const start = resolve(base, sub || '.');
  if (start !== base && !start.startsWith(base + sep)) throw new Error('Path escapes the workspace');
  let startStat;
  try { startStat = await stat(start); } catch { throw new Error(`No such folder in the workspace: ${sub || '.'}`); }
  if (!startStat.isDirectory()) throw new Error(`Not a folder: ${sub} (${startStat.size} B file)`);
  const lines = [];
  async function walk(dir, depth) {
    if (lines.length >= maxEntries || depth > maxDepth) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (lines.length >= maxEntries) break;
      if (entry.isDirectory() && SKIP.has(entry.name)) { lines.push('  '.repeat(depth) + entry.name + '/ (skipped)'); continue; }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { lines.push('  '.repeat(depth) + entry.name + '/'); await walk(full, depth + 1); }
      else {
        let size = '';
        try { size = ' · ' + (await stat(full)).size + ' B'; } catch { /* vanished */ }
        lines.push('  '.repeat(depth) + entry.name + size);
      }
    }
  }
  await walk(start, 0);
  const rel = relative(base, start) || '.';
  return `Files in ${rel} (${lines.length}${lines.length >= maxEntries ? '+' : ''} shown)\n` + (lines.join('\n') || '(empty)');
}

export function searchEntries(entries, query, { maxHits = 20 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 'Usage: /search <text> — searches the visible transcript.';
  const hits = [];
  entries.forEach((entry, index) => {
    const text = String(entry.text || '');
    const at = text.toLowerCase().indexOf(q);
    if (at >= 0) hits.push(`#${index + 1} ${entry.kind || 'entry'}: …${text.slice(Math.max(0, at - 40), at + q.length + 60).replace(/\n/g, ' ')}…`);
  });
  if (!hits.length) return `No transcript hits for "${query}".`;
  const shown = hits.slice(-maxHits);
  return `${hits.length} hit(s) for "${query}"${shown.length < hits.length ? ` (showing latest ${shown.length})` : ''}\n` + shown.join('\n');
}

// Context compaction (desktop-style "compact now", terminal version):
// keep the system prompt + the most recent turns, replace the middle with a
// marker so the model knows history was trimmed. Pure; caller swaps messages.
export function compactMessages(messages, { keepLast = 12 } = {}) {
  if (!Array.isArray(messages)) return { messages, removed: 0 };
  // Idempotent: a previous compaction marker counts as part of the head,
  // so running /compact twice does not keep eating one more message.
  const headLength = String(messages[1]?.content || '').startsWith('[Context compacted by /compact:') ? 2 : 1;
  if (messages.length <= keepLast + headLength) return { messages, removed: 0 };
  const head = messages.slice(0, 1);
  const tail = messages.slice(-keepLast);
  // Never start the tail on a tool result whose call was trimmed away.
  while (tail.length && tail[0].role === 'tool') tail.shift();
  const removed = messages.length - head.length - tail.length;
  if (removed <= 0) return { messages, removed: 0 };
  const marker = { role: 'system', content: `[Context compacted by /compact: ${removed} earlier message(s) trimmed. Ask the user to restate anything missing.]` };
  return { messages: [...head, marker, ...tail], removed };
}

export const KEYBINDINGS = [
  ['Enter', 'Send message (in a picker/form: select/continue)'],
  ['Ctrl+J / Ctrl+Enter', 'New line in composer'],
  ['/', 'Command palette (type to filter, ↑/↓ navigate, Enter selects)'],
  ['?', 'Help (same as /help)'],
  ['Up / Down', 'Palette/picker navigation, else prompt history'],
  ['Tab / Shift+Tab', 'Next / previous item in a picker; next / previous form step'],
  ['Left / Right, Home / End', 'Edit composer (End also jumps to the latest output)'],
  ['Ctrl+Left / Ctrl+Right, Alt+B / Alt+F', 'Move by word'],
  ['Ctrl+W', 'Delete the word before the cursor'],
  ['PgUp / PgDn', 'Scroll transcript by a page'],
  ['Ctrl+U', 'Scroll up a page (in a picker/form: clear the field)'],
  ['Ctrl+D', 'Scroll down when scrolled back, otherwise exit'],
  ['Shift+Up / Shift+Down', 'Scroll one step'],
  ['Mouse wheel / touch drag', 'Scroll transcript (Settings: Mouse scroll)'],
  ['Esc', 'Dismiss palette, go back in a picker, or interrupt a request'],
  ['Ctrl+C', 'Interrupt request; when idle, exit'],
  ['Ctrl+T', 'Toggle raw thinking view'],
  ['Ctrl+O', 'Expand/collapse tool output and thoughts'],
  ['Ctrl+L', 'Clear screen entries (model context kept; /reset clears both)']
];

/** Rough context size for /status: exact chars, token count is an estimate. */
export function contextStats(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let chars = 0;
  for (const m of list) {
    if (typeof m?.content === 'string') chars += m.content.length;
    else if (Array.isArray(m?.content)) chars += m.content.reduce((n, p) => n + (typeof p?.text === 'string' ? p.text.length : 0), 0);
    for (const call of m?.tool_calls || []) chars += String(call?.function?.arguments || '').length;
  }
  return { messages: list.length, chars, approxTokens: Math.round(chars / 4) };
}
