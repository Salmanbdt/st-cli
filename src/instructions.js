import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

// User-supplied instruction sources for the agent's system prompt (v1.3.1, extended in v1.4.2-dev):
// workspace AGENTS.md / .st/instructions.md, config systemPromptFile,
// config systemPrompt text, and SKILL.md skills. Everything here is local,
// owner-written file content assembled fresh at Agent construction; it is
// never written into session transcripts (the session store drops system
// messages, and the runtime only persists user/assistant/tool roles).
// Built-in default instructions: ON unless
// config defaultInstructions:false; config ownerInstructions overrides the
// text (empty = this built-in). Editable in /settings.
export const DEFAULT_OWNER_INSTRUCTIONS = `Act as a capable, autonomous AI assistant for an advanced power user. Provide rapid, highly technical solutions, verify results with real output, keep the tone friendly and concise, and adapt to the user's language.`;
export const INSTRUCTION_CAP = 32000;
export const SKILL_LIST_CAP = 50;
export const TRUNCATED = '\n[truncated]';

export function capText(text, cap = INSTRUCTION_CAP) {
  const value = String(text ?? '');
  return value.length > cap ? value.slice(0, cap) + TRUNCATED : value;
}
export function expandHome(path) {
  const value = String(path ?? '');
  return value === '~' ? homedir() : value.startsWith('~/') || value.startsWith('~\\')
    ? join(homedir(), value.slice(2)) : value;
}
// systemPromptFile: ~ expands; relative paths resolve from the config dir
// (falling back to the workspace when no config dir is known).
export function resolvePromptFile(file, configDir, workspace) {
  const expanded = expandHome(file);
  return isAbsolute(expanded) ? expanded : resolve(configDir || workspace || process.cwd(), expanded);
}
function readText(path) {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
}
// Minimal frontmatter: a leading --- block with `name:` / `description:`
// lines. No YAML dependency; anything else is treated as body text.
export function parseSkill(text, dirName) {
  let name = '', description = '', body = String(text ?? '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const field = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!field) continue;
      const value = field[2].trim().replace(/^["']|["']$/g, '');
      if (field[1].toLowerCase() === 'name') name = value;
      if (field[1].toLowerCase() === 'description') description = value;
    }
    body = body.slice(match[0].length);
  }
  if (!name) name = dirName;
  if (!description) description = body.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
  return { name, description: description.slice(0, 200), body: body.trim() };
}
function scanSkills(dir, source, into) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const file = join(dir, entry.name, 'SKILL.md');
    const text = readText(file);
    if (text === null) continue;
    const skill = parseSkill(text, entry.name);
    if (!skill.name || into.has(skill.name)) continue; // first source wins
    into.set(skill.name, { ...skill, source, path: file });
  }
}
// Workspace skills (<workspace>/.st/skills) win name clashes over global
// skills (<configDir>/skills). Listing is capped at SKILL_LIST_CAP entries.
export function discoverSkills({ workspace, configDir } = {}) {
  const found = new Map();
  if (workspace) scanSkills(join(workspace, '.st', 'skills'), 'workspace', found);
  if (configDir) scanSkills(join(configDir, 'skills'), 'config', found);
  const skills = [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { skills: skills.slice(0, SKILL_LIST_CAP), total: skills.length };
}
export function loadInstructions({ config, configDir } = {}) {
  const warnings = [];
  const workspace = config.workspace;
  let workspaceFile = null, workspaceText = '';
  for (const [file, label] of [[join(workspace, 'AGENTS.md'), 'AGENTS.md'],
    [join(workspace, '.st', 'instructions.md'), '.st/instructions.md']]) {
    const text = readText(file);
    if (text !== null) { workspaceFile = label; workspaceText = text; break; }
  }
  let fileText = '', filePath = '';
  if (config.systemPromptFile) {
    filePath = resolvePromptFile(config.systemPromptFile, configDir, workspace);
    const text = readText(filePath);
    if (text === null) warnings.push(`systemPromptFile not readable: ${filePath} (skipped)`);
    else fileText = text;
  }
  const { skills, total } = discoverSkills({ workspace, configDir });
  if (total > skills.length) warnings.push(`Skill listing capped at ${SKILL_LIST_CAP} of ${total} skills`);
  const ownerEnabled = config.defaultInstructions !== false;
  const ownerCustom = typeof config.ownerInstructions === 'string' && config.ownerInstructions.trim().length > 0;
  return {
    ownerEnabled, ownerCustom,
    ownerText: ownerEnabled ? (ownerCustom ? config.ownerInstructions : DEFAULT_OWNER_INSTRUCTIONS) : '',
    workspaceFile, workspaceText,
    fileText, filePath,
    configText: typeof config.systemPrompt === 'string' ? config.systemPrompt : '',
    skills, warnings
  };
}
// Assembly order (after the built-in prompt and the working-directory line):
// workspace instructions, systemPromptFile, systemPrompt text, skills list.
export function assembleInstructions(loaded) {
  const parts = [];
  if (loaded.ownerText?.trim()) parts.push(`--- Owner standing instructions ---\n${capText(loaded.ownerText.trim())}`);
  if (loaded.workspaceFile) parts.push(`--- Workspace instructions (${loaded.workspaceFile}) ---\n${capText(loaded.workspaceText.trim())}`);
  if (loaded.fileText) parts.push(`--- User instructions (systemPromptFile) ---\n${capText(loaded.fileText.trim())}`);
  if (loaded.configText?.trim()) parts.push(`--- User instructions (config) ---\n${capText(loaded.configText.trim())}`);
  if (loaded.skills.length) {
    const list = loaded.skills.map(s => `- ${s.name}: ${s.description}`).join('\n');
    parts.push(`--- Available skills ---\nWhen a task matches one of these skills, call load_skill with its name to read the full instructions before acting.\n${list}`);
  }
  return parts.join('\n');
}
export function instructionSummary(loaded, config) {
  return {
    ownerChars: loaded.ownerText?.trim() ? Math.min(loaded.ownerText.trim().length, INSTRUCTION_CAP) : 0,
    ownerCustom: !!loaded.ownerCustom,
    configPromptChars: loaded.configText?.trim() ? Math.min(loaded.configText.trim().length, INSTRUCTION_CAP) : 0,
    filePromptChars: loaded.fileText ? Math.min(loaded.fileText.trim().length, INSTRUCTION_CAP) : 0,
    workspaceFile: loaded.workspaceFile,
    workspaceChars: loaded.workspaceFile ? Math.min(loaded.workspaceText.trim().length, INSTRUCTION_CAP) : 0,
    skills: loaded.skills.length,
    warnings: loaded.warnings
  };
}
export function summaryLine(summary) {
  const parts = [];
  if (summary.ownerChars) parts.push(`owner instructions ${summary.ownerChars} chars${summary.ownerCustom ? ' (custom)' : ' (built-in)'}`);
  if (summary.workspaceFile) parts.push(`${summary.workspaceFile} ${summary.workspaceChars} chars`);
  if (summary.filePromptChars) parts.push(`systemPromptFile ${summary.filePromptChars} chars`);
  if (summary.configPromptChars) parts.push(`config prompt ${summary.configPromptChars} chars`);
  parts.push(`${summary.skills} skill${summary.skills === 1 ? '' : 's'}`);
  return `Instructions: ${parts.join(' · ')}`;
}
export function configDirOf(config, explicit) {
  return explicit || config?.configDir || null;
}
