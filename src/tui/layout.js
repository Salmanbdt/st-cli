import { clip, pad, wrap, cellWidth } from './text.js';
import { row, span, blank, wrapWords, ellipsis, duration } from './blocks.js';
import { formValue, wizardSteps } from './panels.js';
import { renderMarkdown } from './markdown.js';
export const VERSION = '1.5.21-dev';
// One canonical, visible entry per feature. Aliases below still work when
// typed in full, but never clutter the palette or /help as duplicate rows
// (the old /telegram + /remote + /rc trio all opened the same menu).
export const COMMANDS = [
  ['/agents', 'Add, test, manage and switch providers'],
  ['/compact', 'Compact model context, keeping recent turns'],
  ['/diff', 'Git status and line-level diff for the workspace'],
  ['/doctor', 'Check local setup without a network call'],
  ['/effort', 'Reasoning effort: /effort auto|low|medium|high'],
  ['/exit', 'Save, restore your terminal and quit'],
  ['/export', 'Export session: /export [file.md|file.txt]'],
  ['/fav', 'Favourite models: /fav, /fav add [model], /fav remove <model>, /fav <model>'],
  ['/files', 'Browse workspace files: /files [subfolder]'],
  ['/help', 'Keyboard shortcuts, mouse controls and commands'],
  ['/mcp', 'MCP servers: status, add (name + URL or command)'],
  ['/model', 'Choose a live model, grouped by provider: /model [search]'],
  ['/new', 'Start a named session: /new [name]; previous history retained'],
  ['/permissions', 'List or clear "don\'t ask again" rules'],
  ['/plan', 'Read-only planning: /plan [task]; /plan off exits locally'],
  ['/remote', 'Telegram remote control: setup, status, start or stop'],
  ['/reset', 'Save, then clear screen and model context'],
  ['/resume', 'Search saved sessions: /resume [name or date]'],
  ['/search', 'Search the visible transcript: /search <text>'],
  ['/settings', 'Theme, model, execution, approval, effort and prompts'],
  ['/skill', 'List skills, or load one for the next turn: /skill <name>'],
  ['/status', 'Current local runtime state'],
  ['/theme', 'Theme: /theme dark|light|auto']
].map(([id, description]) => ({ id, description }));
export const COMMAND_ALIASES = {
  '/re': '/remote', '/rc': '/remote', '/telegram': '/remote',
  '/config': '/settings', '/keys': '/help', '/clear': '/new', '/quit': '/exit'
};
export function resolveCommand(name) {
  const key = String(name || '').toLowerCase();
  return COMMAND_ALIASES[key] || key;
}
/** Search-first ranking: id prefix beats id substring beats description. */
export function matches(items, query) {
  const q = String(query || '').toLowerCase();
  if (!q) return [...items];
  const rank = x => {
    const id = String(x.id || '').toLowerCase();
    if (id.startsWith(q)) return 0;
    if (id.includes(q)) return 1;
    return (x.description || '').toLowerCase().includes(q) ? 2 : -1;
  };
  return items.map((x, i) => [rank(x), i, x]).filter(([r]) => r >= 0)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , x]) => x);
}
export function windowed(items, index, count) {
  const start = Math.min(Math.max(0, index - Math.floor(count / 2)), Math.max(0, items.length - count));
  return { start, rows: items.slice(start, start + count) };
}
export function inputView(value, cursor, width) {
  const left = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value.slice(0, cursor))].map(x => x.segment);
  while (left.length && cellWidth(left.join('')) >= width) left.shift();
  const visibleLeft = left.join('');
  return { text: clip(visibleLeft + value.slice(cursor), width), column: cellWidth(visibleLeft) };
}

export function composerView(value, cursor, width, maxRows = 4) {
  const before = value.slice(0, cursor);
  const cursorRow = wrap(before, width).length - 1;
  const logicalColumn = before.split('\n').at(-1);
  const visualColumn = cellWidth(wrap(logicalColumn, width).at(-1));
  const column = visualColumn === width ? 0 : visualColumn;
  const all = wrap(value, width);
  // A caret exactly at the wrap edge starts its own visual line.
  let row = cursorRow;
  if (logicalColumn && visualColumn === width) {
    row++;
    if (all.length <= row) all.push('');
  }
  const start = Math.max(0, row - maxRows + 1);
  return { rows: all.slice(start, start + maxRows), row: row - start, column };
}

const home = process.env.HOME;
export const tilde = path => home && String(path).startsWith(home) ? '~' + String(path).slice(home.length) : String(path);

/** Model line: provider/model · provider, plus any active environment override. */
export function modelLine(app) {
  const c = app.config, overrides = c.envOverrides || [];
  const spans = [span('model: ', 'meta')];
  if (!c.model) spans.push(span('not set · /agents', 'warn'));
  else {
    const provider = app.providerLabel || (() => { try { return new URL(c.baseUrl).hostname; } catch { return 'provider'; } })();
    spans.push(span(`${provider.toLowerCase().replace(/\s+/g, '-')}/${c.model}`, 'accent'), span(` · ${provider}`, 'meta'));
  }
  if (overrides.length) spans.push(span(` · env override (${overrides.join(', ')})`, 'warn'));
  return spans;
}

function header(app, width, height) {
  const out = [], ascii = app.terminal.ascii;
  if (width >= 68 && height >= 34) {
    const logo = ascii ? ['  SSSSS   TTTTTTT', ' SS         TT', '  SSSS      TT', '     SS     TT', ' SSSSS      TT', '']
      : ['  ███████╗████████╗', '  ██╔════╝╚══██╔══╝', '  ███████╗   ██║', '  ╚════██║   ██║', '  ███████║   ██║', '  ╚══════╝   ╚═╝'];
    const side = [[], [], [span('ST-CLI', 'bold'), span(` v${VERSION}`, 'meta'), span(app.runtime?.approvalMode === 'turbo' ? '  TURBO' : '  ASK', app.runtime?.approvalMode === 'turbo' ? 'danger' : 'accent')], [], [], []];
    logo.forEach((line, i) => out.push(row([span(pad(line, 22), 'logo'), ...side[i]], { kind: 'logo' })));
  } else {
    out.push(row([span(' ST ', 'chip'), span(' ST-CLI', 'bold'), span(` v${VERSION}`, 'meta'), span(app.runtime?.approvalMode === 'turbo' ? '  TURBO' : '  ASK', app.runtime?.approvalMode === 'turbo' ? 'danger' : 'accent'), ...(app.runtime?.plan?.active ? [span('  PLAN', 'warn')] : [])], { kind: 'heading' }));
  }
  out.push(row([span('  '), ...modelLine(app)]));
  out.push(row(span(`  ${tilde(app.config.workspace)}`, 'meta')));
  out.push(blank());
  return out;
}

const VERBS = ['Considering', 'Studying', 'Organizing', 'Reviewing', 'Conceptualizing', 'Assembling', 'Hocuspocusing', 'Hypothesizing', 'Analyzing', 'Pondering', 'Brewing', 'Untangling'];
const GLYPHS = ['☆', '⌘', '○', '✧', '◇', '✻'];
/** The single working line under the transcript: glyph + verb + elapsed + ↓ tokens. */
export function workingLine(app, now = Date.now()) {
  const t = app.turn;
  if (!t || !app.busy) return null;
  const elapsed = duration(now - t.start - t.waitMs - (t.waitStart ? now - t.waitStart : 0));
  const tool = /^Working/.test(app.status || '');
  const phase = Math.floor((now - t.start) / 7000);
  const verb = tool ? `Working · ${(app.status.split('·')[1] || 'tool').trim()}` : VERBS[(t.seed + phase) % VERBS.length];
  const frames = app.terminal.ascii ? ['*', '+', 'x', '+'] : GLYPHS;
  const glyph = tool ? (app.terminal.ascii ? 'o' : '○') : frames[(t.seed + phase) % frames.length];
  const pulse = Math.floor(now / 500) % 2 ? 'accent' : 'heading';
  return row([span(`${glyph} `, pulse), span(`${verb}…`, 'accent'), span('  esc to interrupt', 'hint'), span(` • ${elapsed} • ↓ ${t.tokens}`, 'meta')]);
}

function liveThinking(app, width) {
  if (!app.showThinking || !app.busy || !app.turn) return [];
  const text = app.turn.reasoning || '';
  const bar = app.terminal.ascii ? '| ' : '│ ';
  if (!text.trim()) return [row([span(bar, 'meta'), span('Raw thinking view on · this provider has streamed no reasoning tokens yet (ctrl+t hides)', 'hint')])];
  return wrapWords(text, Math.max(1, width - 2)).slice(-6).map(line => row([span(bar, 'meta'), span(line, 'quote')]));
}

function composerBox(app, width, height, maxRows) {
  const ascii = app.terminal.ascii, inner = Math.max(1, width - 6);
  const [tl, tr, bl, br, h, v] = ascii ? ['+', '+', '+', '+', '-', '|'] : ['╭', '╮', '╰', '╯', '─', '│'];
  const rows = [row(span(tl + h.repeat(Math.max(0, width - 2)) + tr, 'border'))];
  const view = composerView(app.input, app.cursor, inner, maxRows);
  const empty = !app.input;
  const placeholder = app.busy ? 'ST is working · esc interrupts' : 'Ask a question… · Enter sends · Ctrl+J newline · / commands';
  view.rows.forEach((text, i) => {
    const content = empty && i === 0 ? span(pad(clip(placeholder, inner), inner), 'placeholder') : span(pad(text, inner), 'input');
    rows.push(row([span(v + ' ', 'border'), span(i ? '  ' : (ascii ? '> ' : '❯ '), 'accent'), content, span(' ' + v, 'border')]));
  });
  rows.push(row(span(bl + h.repeat(Math.max(0, width - 2)) + br, 'border')));
  return { rows, cursor: { row: 1 + view.row, column: 4 + view.column } };
}

function footer(app, width) {
  if (!app.busy) return [];
  const dots = '.'.repeat(1 + Math.floor(Date.now() / 400) % 3);
  const styles = ['accent', 'heading', 'ok', 'danger'];
  const style = styles[Math.floor(Date.now() / 400) % styles.length];
  return [row(span(`AGENT WORKING${dots}`, style))];
}

function panelBlock(app, width, capacity) {
  const p = app.panel, out = [], inner = Math.max(1, width - 4), ascii = app.terminal.ascii;
  const put = (spans, extra) => out.push(row(spans, extra));
  const rule = ascii ? '-' : '─';
  let cursor;
  const title = ` ${p.title} `;
  put([span(rule.repeat(2), 'border'), span(title, p.type === 'approval' ? 'danger' : 'heading'), span(rule.repeat(Math.max(0, width - 2 - cellWidth(title))), 'border')]);
  if (p.type === 'approval') return approvalBlock(app, p, width, capacity, out);
  if (p.type === 'provider-form' || p.type === 'mcp-form') return wizardBlock(app, p, width, capacity, out);
  if (p.type === 'question') {
    const lines = wrapWords(p.prompt, inner);
    const room = Math.max(1, capacity - 5);
    const start = Math.min(p.scroll || 0, Math.max(0, lines.length - room));
    lines.slice(start, start + room).forEach(l => put(span(`  ${l}`)));
    if (lines.length > room) put(span(`  Preview ${start + 1}-${Math.min(start + room, lines.length)}/${lines.length} · PgUp/PgDn`, 'hint'));
    if (p.toggle !== null && p.toggle !== undefined) {
      put([span('  ', 'body'), span(p.toggle ? '[ ON ]' : '  ON  ', p.toggle ? 'selected' : 'meta'), span('   ', 'body'), span(p.toggle ? '  OFF  ' : '[ OFF ]', p.toggle ? 'meta' : 'selected')]);
      put(span('  ←/→ choose · Enter confirm · Esc cancels', 'hint'));
      return { rows: out, cursor };
    }
    const shown = p.masked ? '•'.repeat(Math.min(40, (p.value || '').length)) : (p.value || '');
    const v = inputView(shown, shown.length, inner - 2);
    cursor = { row: out.length, column: 4 + v.column };
    put([span('  ', 'body'), span(ascii ? '> ' : '❯ ', 'accent'), span(v.text, 'input')]);
    put(span('  Enter continues · Esc cancels', 'hint'));
    return { rows: out, cursor };
  }
  // Search-first list, optionally grouped by section headers.
  const v = inputView(p.query || '', (p.query || '').length, inner - 2);
  cursor = { row: out.length, column: 4 + v.column };
  put([span('  '), span(ascii ? '> ' : '❯ ', 'accent'), p.query ? span(v.text, 'input') : span(p.placeholder || 'Type to search…', 'placeholder')]);
  const choices = app.panelItems(), display = app.panelRows ? app.panelRows() : choices;
  const selectedItem = choices[p.index];
  const room = Math.max(1, capacity - out.length - 3);
  const at = Math.max(0, display.indexOf(selectedItem));
  const { rows, start } = windowed(display, at, room);
  rows.forEach(item => {
    if (item.header) { put([span(`  ${item.id}`, 'subheading'), ...(item.description ? [span(`  ${item.description}`, 'meta')] : [])]); return; }
    const selected = item === selectedItem;
    const mark = item.active ? (ascii ? '* ' : '✔ ') : '  ';
    const label = `${selected ? (ascii ? '> ' : '❯ ') : '  '}${mark}${item.id}`;
    const desc = item.description || '';
    const labelWidth = Math.min(Math.max(20, Math.floor(width * .45)), 40);
    const text = width < 50 || !desc ? label : `${pad(label, labelWidth)} ${desc}`;
    if (selected) put(span(pad(clip(text, width), width), 'selected'), { kind: 'selected' });
    else if (width < 50 || !desc) put(span(clip(label, width), item.active ? 'ok' : 'body'));
    else put([span(pad(label, labelWidth), item.active ? 'ok' : 'body'), span(' ' + desc, item.tone || 'meta')]);
  });
  if (!choices.length) put(span(p.loading ? '  Loading… Esc cancels' : '  No matches · Esc returns', 'hint'));
  put(span(`  ${choices.length ? p.index + 1 : 0}/${choices.length} · ↑↓/Tab navigate · type to search · Enter select · Esc back`, 'hint'));
  if (p.subtitle) put(span(`  ${p.subtitle}`, 'meta'));
  void start;
  return { rows: out, cursor };
}

function approvalBlock(app, p, width, capacity, out) {
  const inner = Math.max(1, width - 4), ascii = app.terminal.ascii, proposal = p.proposal;
  const put = (spans, extra) => out.push(row(spans, extra));
  const scope = proposal.kind === 'plan' ? 'PLAN' : proposal.root ? 'ROOT' : 'LOCAL';
  put([span(`  ${scope}`, proposal.root ? 'danger' : 'label'), span(` · ${tilde(app.config.workspace)}`, 'meta')]);
  const detail = [];
  const lead = proposal.kind === 'plan' ? 'ST wants to leave plan mode with this plan:' : proposal.kind === 'mcp' ? 'ST needs to run this tool:' :
    proposal.kind === 'registry' ? 'ST needs to change your MCP registry:' : proposal.root ? 'ST needs to execute as ROOT:' : 'ST needs to execute:';
  detail.push(row(span(lead, 'body')));
  if (proposal.kind === 'plan') renderMarkdown(proposal.command, inner - 2, { ascii }).forEach(s => detail.push(row([span('  '), ...s])));
  else wrap(proposal.command, inner - 2).forEach(l => detail.push(row([span('  '), span(l, 'code')])));
  for (const line of proposal.detail || []) wrapWords(line, inner - 2).forEach(l => detail.push(row([span('  '), span(l, 'meta')])));
  if (proposal.reason) wrapWords(`Reason: ${proposal.reason}`, inner).forEach(l => detail.push(row(span(l, 'quote'))));
  const options = p.options || [];
  const fixed = options.length + 3 + (proposal.root ? 1 : 0);
  const room = Math.max(1, capacity - out.length - fixed);
  const start = Math.min(p.scroll || 0, Math.max(0, detail.length - room));
  detail.slice(start, start + room).forEach(r => out.push({ ...r, text: '  ' + r.text, spans: [span('  '), ...r.spans] }));
  if (detail.length > room) put(span(`  Preview ${start + 1}-${Math.min(start + room, detail.length)}/${detail.length} · PgUp/PgDn scrolls`, 'hint'));
  let cursor;
  if (proposal.root) {
    put(span('  Type ROOT then Enter to run as root · anything else denies · Esc denies', 'danger'));
    const v = inputView(p.value || '', (p.value || '').length, inner);
    cursor = { row: out.length, column: 4 + v.column };
    put([span('  '), span(ascii ? '> ' : '❯ ', 'danger'), span(v.text, 'input')]);
  } else {
    options.forEach((option, i) => {
      const selected = i === p.selection;
      let label = `${selected ? (ascii ? '> ' : '❯ ') : '  '}${i + 1}. ${option.label}`;
      if (option.feedback && (p.feedback || selected)) {
        const v = inputView(p.feedback || '', (p.feedback || '').length, Math.max(1, width - cellWidth(label) - 4));
        if (p.feedback) label = `${selected ? (ascii ? '> ' : '❯ ') : '  '}${i + 1}. ${v.text}`;
        if (selected) cursor = { row: out.length, column: Math.min(width - 1, cellWidth(p.feedback ? `    ${i + 1}. ` : label) + (p.feedback ? v.column : 0)) };
      }
      if (selected) put(span(pad(ellipsis(label, width, ascii), width), 'selected'), { kind: 'selected' });
      else put(span(ellipsis(label, width, ascii), option.feedback && p.feedback ? 'input' : 'body'));
    });
  }
  const left = Math.max(0, Math.ceil((p.expires - Date.now()) / 1000));
  put(span(`  ${proposal.root ? '' : '↑/↓ navigate · enter select · 1-3 · '}esc denies · expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`, 'hint'));
  return { rows: out, cursor };
}

function wizardBlock(app, p, width, capacity, out) {
  const inner = Math.max(1, width - 4), ascii = app.terminal.ascii;
  const put = (spans, extra) => out.push(row(spans, extra));
  const steps = wizardSteps(p);
  const step = steps[p.index];
  put([span(`  Step ${p.index + 1} of ${steps.length}`, 'accent'), span(` · ${step.label}`, 'bold')]);
  // Breadcrumb of completed answers keeps context without a dense field grid.
  const done = steps.slice(0, p.index).filter(s => s.field).map(s => `${s.short}: ${formValue(p, s.field)}`);
  if (done.length && capacity > 9) put(span(`  ${ellipsis(done.join(' · '), inner, ascii)}`, 'meta'));
  let cursor;
  if (step.field) {
    const value = p.fields[step.field] || '';
    const shown = step.field === 'apiKey' ? formValue(p, 'apiKey') : value;
    const v = inputView(shown, shown.length, inner - 4);
    const [tl, tr, bl, br, h, vv] = ascii ? ['+', '+', '+', '+', '-', '|'] : ['╭', '╮', '╰', '╯', '─', '│'];
    put(span(`  ${tl}${h.repeat(Math.max(0, inner - 2))}${tr}`, 'border'));
    cursor = { row: out.length, column: 4 + (value ? v.column : 0) };
    put([span(`  ${vv} `, 'border'), value || step.field === 'apiKey' && p.maskedStoredKey
      ? span(pad(v.text, inner - 4), 'input') : span(pad(clip(step.placeholder || '', inner - 4), inner - 4), 'placeholder'), span(` ${vv}`, 'border')]);
    put(span(`  ${bl}${h.repeat(Math.max(0, inner - 2))}${br}`, 'border'));
  } else {
    put(span(`  ${step.summary ? step.summary(p) : ''}`, step.ready && !step.ready(p) ? 'warn' : 'body'));
  }
  if (step.help) for (const l of wrapWords(step.help, inner).slice(0, 3)) put(span(`  ${l}`, 'meta'));
  if (p.result) for (const l of wrapWords(p.result, inner).slice(0, Math.max(1, capacity - out.length - 2))) put(span(`  ${l}`, /passed|saved|live models|ready/i.test(p.result) ? 'ok' : /fail|disabled|invalid|error|required|changed/i.test(p.result) ? 'warn' : 'meta'));
  put(span(`  ${step.keys || 'Enter next'} · Esc ${p.index ? 'back' : 'cancel'} · ^U clear`, 'hint'));
  return { rows: out, cursor };
}

/**
 * Top-down flow: header, transcript, working line, input box, footer. While the
 * chat is short the box sits right under the last block; once the document no
 * longer fits, the transcript scrolls and the box settles at the bottom.
 */
export function layout(app, width, height) {
  if (height < 14 || width < 24) return { lines: [
    { text: 'enlarge terminal', kind: 'warning' }, { text: 'Need 24 columns / 14 rows' }, { text: 'Ctrl+C exits safely.' }
  ].slice(0, height).map(r => ({ ...r, text: clip(r.text, width) })) };
  const doc = [...header(app, width, height), ...app.transcript(width)];
  const bottom = [];
  let cursor;
  const working = workingLine(app);
  if (working && !app.panel) { bottom.push(...liveThinking(app, width), working, blank()); }
  if (app.permissionWarning) bottom.push(row(span(`⚠ ${app.permissionWarning}`, 'warn')));
  const foot = footer(app, width);
  if (app.panel) {
    const capacity = Math.max(6, height - foot.length - bottom.length - 1);
    const block = panelBlock(app, width, capacity);
    if (block.cursor) cursor = { row: bottom.length + block.cursor.row, column: block.cursor.column };
    bottom.push(...block.rows.slice(0, capacity));
  } else {
    const box = composerBox(app, width, height, Math.min(6, Math.max(1, height - 12)));
    cursor = { row: bottom.length + box.cursor.row, column: box.cursor.column };
    bottom.push(...box.rows);
    const palette = app.palette();
    if (palette) {
      const { rows, start } = windowed(palette, app.paletteIndex, Math.min(8, Math.max(1, height - bottom.length - foot.length - 4)));
      const nameWidth = Math.min(15, Math.floor(width / 3));
      rows.forEach((item, i) => {
        const selected = start + i === app.paletteIndex;
        const text = `${selected ? (app.terminal.ascii ? '> ' : '❯ ') : '  '}${pad(item.id, nameWidth)} ${item.description}`;
        if (selected) bottom.push(row(span(pad(clip(text, width), width), 'selected'), { kind: 'selected' }));
        else bottom.push(row([span(`  ${pad(item.id, nameWidth)}`, 'accent'), span(` ${item.description}`, 'meta')]));
      });
      if (!palette.length) bottom.push(row(span('  No matching commands', 'hint')));
      bottom.push(row(span('  ↑↓ navigate · Enter selects · Esc dismisses palette', 'hint')));
    }
  }
  bottom.push(...foot);
  const avail = Math.max(0, height - bottom.length);
  app.scroll = Math.min(Math.max(0, doc.length - avail), Math.max(0, app.scroll));
  const end = doc.length - app.scroll;
  const visible = doc.slice(Math.max(0, end - avail), end);
  const lines = [...visible, ...bottom].slice(0, height);
  if (cursor) cursor = { row: visible.length + cursor.row, column: cursor.column };
  for (const line of lines) if (line.spans) line.text = clip(line.text, width);
  return { lines, cursor: cursor && cursor.row < height ? cursor : undefined };
}
