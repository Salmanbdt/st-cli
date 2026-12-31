// Transcript blocks → styled rows. A row is { text, spans: [{ text, style }], fill? }.
// Roles are names only; the terminal maps them to colours (foundation/theme.js).
import { safe, graphemes, cellWidth, clip } from './text.js';
import { renderMarkdown } from './markdown.js';

export const span = (text, style = 'body') => ({ text, style });
export function row(spans, extra = {}) {
  const list = Array.isArray(spans) ? spans : [spans];
  return { text: list.map(s => s.text).join(''), spans: list, ...extra };
}
export const blank = () => row([]);

/** Word wrap at cell width: break at spaces, hard-break longer words. */
export function wrapWords(text, width) {
  width = Math.max(1, width);
  const out = [];
  for (const line of safe(String(text ?? '')).split('\n')) {
    let current = '', size = 0;
    const tokens = line.match(/\s+|\S+/g) || [''];
    for (const token of tokens) {
      const w = cellWidth(token);
      if (/^\s+$/.test(token)) {
        if (size + w <= width) { current += token; size += w; }
        else { out.push(current.trimEnd()); current = ''; size = 0; }
        continue;
      }
      if (size + w <= width) { current += token; size += w; continue; }
      if (current.trim()) { out.push(current.trimEnd()); current = ''; size = 0; }
      for (const g of graphemes(token)) {
        const n = cellWidth(g);
        if (size + n > width && current) { out.push(current); current = ''; size = 0; }
        current += g; size += n;
      }
    }
    out.push(current.trimEnd());
  }
  return out;
}
export function ellipsis(text, width, ascii = false) {
  const s = safe(String(text ?? '')).replace(/\s*\n\s*/g, ' ');
  if (cellWidth(s) <= width) return s;
  const dots = ascii ? '...' : '…';
  return clip(s, Math.max(0, width - cellWidth(dots))) + dots;
}
export function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const NOTE_STYLE = { muted: 'meta', warning: 'warn', heading: 'heading', success: 'ok', body: 'body', answer: 'body' };

/** Rows for one transcript entry (without the trailing blank separator). */
export function entryRows(entry, width, ctx = {}) {
  const ascii = !!ctx.ascii;
  switch (entry.kind) {
    case 'user': {
      const lines = wrapWords(entry.text, Math.max(1, width - 2));
      return lines.map((line, i) => row([span(i ? '  ' : (ascii ? '> ' : '❯ '), 'userMarker'), span(line, 'userBar')], { fill: 'userBar' }));
    }
    case 'answer': {
      const marker = entry.streaming ? ctx.spinner || '::' : '::';
      const body = renderMarkdown(entry.text, Math.max(1, width - 3), { ascii });
      while (body.length && !body.at(-1).some(s => s.text.trim())) body.pop();
      if (!body.length) body.push([]);
      return body.map((spans, i) => row([span(i ? '   ' : `${marker} `, 'meta'), ...spans]));
    }
    case 'thought': {
      const expanded = ctx.showThinking || ctx.expand;
      const hint = entry.reasoning ? (expanded ? ' [ctrl+t to hide]' : ' [ctrl+t to view]') : '';
      const rows = [row([span('* ', 'accent'), span(`Thought for ${duration(entry.ms)}`, 'meta'), span(hint, 'hint')])];
      if (expanded && entry.reasoning) {
        for (const line of wrapWords(entry.reasoning, Math.max(1, width - 4)).slice(-400))
          rows.push(row([span(ascii ? '  | ' : '  │ ', 'meta'), span(line, 'quote')]));
      }
      return rows;
    }
    case 'worked':
      return [row([span(ascii ? '* ' : '✻ ', 'accent'), span(`Worked for ${duration(entry.ms)}`, 'meta')])];
    case 'tool': return toolRows(entry, width, ctx);
    default: {
      const style = NOTE_STYLE[entry.kind] || 'body';
      return wrapWords(entry.text, width).map(line => row(span(line, style)));
    }
  }
}

const CHIP_STYLE = { SHELL: 'chip', ROOT: 'chipRoot', MCP: 'chipMcp', PLAN: 'chip' };
export function toolRows(entry, width, ctx = {}) {
  const ascii = !!ctx.ascii;
  const badge = ` ${entry.badge} `;
  const suffix = entry.decision === 'rule' ? ` ✓ ${entry.ruleLabel || 'project rule'}` : entry.decision === 'turbo' ? ' · turbo' : '';
  const room = Math.max(4, width - cellWidth(badge) - 1 - cellWidth(suffix));
  const label = `[${ellipsis(entry.label, Math.max(1, room - 2), ascii)}]`;
  const rows = [row([span(badge, CHIP_STYLE[entry.badge] || 'chip'), span(' '), span(label, 'meta'), ...(suffix ? [span(suffix, entry.decision === 'rule' ? 'ok' : 'warn')] : [])])];
  const bar = ascii ? ' | ' : ' │ ', end = ascii ? ' ` ' : ' └ ';
  const inner = Math.max(1, width - 3);
  const detail = (entry.detail || []).map(text => ({ text, style: 'meta' }));
  let lines = String(entry.output ?? '').replace(/\s+$/, '').split('\n').filter((l, i, all) => l || i < all.length - 1);
  if (entry.output === undefined || entry.output === '') lines = [];
  const all = [...detail, ...lines.map(text => ({ text, style: 'body' }))];
  const status = entry.status ? [{ text: entry.status, style: entry.statusStyle || 'meta' }] : [];
  if (ctx.expand) {
    const shown = [];
    for (const item of all) for (const line of wrapWords(item.text, inner)) shown.push({ text: line, style: item.style });
    const capped = shown.slice(0, 2000);
    if (shown.length > capped.length) status.unshift({ text: `… ${shown.length - capped.length} more lines (session log keeps the full result)`, style: 'meta' });
    const body = [...capped, ...status];
    body.forEach((item, i) => rows.push(row([span(i === body.length - 1 ? end : bar, 'meta'), span(item.text, item.style)])));
    return rows;
  }
  const limit = 3;
  const visible = all.slice(0, limit).map(item => ({ text: ellipsis(item.text, inner, ascii), style: item.style }));
  const hidden = all.length - visible.length;
  const tail = [];
  if (hidden > 0) tail.push({ text: `${ascii ? '...' : '…'} +${hidden} lines [ctrl+o to expand]`, style: 'hint' });
  const body = [...visible, ...tail, ...status];
  body.forEach((item, i) => rows.push(row([span(i === body.length - 1 ? end : bar, 'meta'), span(item.text, item.style)])));
  return rows;
}

/** Human-readable one-line summary of tool arguments (never JSON). */
export function argSummary(args, width = 200) {
  if (!args || typeof args !== 'object') return '';
  const parts = Object.entries(args).map(([k, v]) => {
    const value = v === null || ['string', 'number', 'boolean'].includes(typeof v) ? String(v)
      : Array.isArray(v) ? `[${v.length} items]` : '{…}';
    return `${k}: ${value}`;
  });
  return ellipsis(parts.join(' · '), width);
}

/** Plain output text of a tool result; JSON stays in the session log. */
export function resultText(result) {
  if (result == null) return { output: '', status: '' };
  if (typeof result !== 'object') return { output: String(result), status: '' };
  if (result.denied) return { output: '', status: `Denied · ${result.denied}${result.user_instruction ? ` · you said: “${result.user_instruction}”` : ''}`, style: 'warn' };
  if (result.error) return { output: '', status: `Error · ${result.error}`, style: 'danger' };
  if (result.approved) return { output: result.message || 'Approved', status: '' };
  if ('exitCode' in result || 'output' in result) {
    const notes = [];
    if (result.timedOut) notes.push('timed out');
    if (result.cancelled) notes.push('cancelled');
    if (result.truncated) notes.push('output truncated');
    if (result.signal) notes.push(`signal ${result.signal}`);
    const failed = result.exitCode !== 0 && result.exitCode !== undefined;
    if (failed && result.exitCode !== null) notes.unshift(`exit code ${result.exitCode}`);
    const output = String(result.output ?? '');
    return { output, status: notes.join(' · ') || (output.trim() ? '' : 'Completed (no output)'), style: failed || result.timedOut ? 'danger' : 'meta' };
  }
  if (Array.isArray(result.content)) {
    const text = result.content.map(part => part?.type === 'text' ? String(part.text ?? '')
      : part?.type === 'image' ? '[image]' : part?.type === 'resource' ? `[resource ${part.resource?.uri || ''}]` : `[${part?.type || 'content'}]`).join('\n');
    return { output: text, status: result.isError ? 'Tool reported an error' : (text.trim() ? '' : 'Completed (no output)'), style: result.isError ? 'danger' : 'meta' };
  }
  return { output: Object.entries(result).map(([k, v]) => `${k}: ${typeof v === 'object' ? argSummary(v) || '{…}' : v}`).join('\n'), status: '' };
}
