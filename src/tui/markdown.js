import { safe, graphemes, cellWidth, clip } from './text.js';

function add(row, text, style = 'body') {
  if (!text) return;
  if (row.at(-1)?.style === style) row.at(-1).text += text;
  else row.push({ text, style });
}

// Small inline grammar, deliberately leaving incomplete streaming tokens as text.
function inline(text, base = 'body', labels = true, depth = 0) {
  const out = [];
  const pattern = /\\([\\`*_[\]{}()#+.!|>-])|`([^`]+)`|\[([^[\]]+)\]\(([^()\s]+)\)|https?:\/\/[^\s<>]+|\*\*\*(.+?)\*\*\*|___(.+?)___|\*\*(.+?)\*\*|__(.+?)__|(?<![\p{L}\p{N}_*])\*([^\s*](?:[^*]*?[^\s*])?)\*(?![\p{L}\p{N}_*])|(?<![\p{L}\p{N}_])_([^\s_](?:[^_]*?[^\s_])?)_(?![\p{L}\p{N}_])/gu;
  let end = 0;
  for (const m of text.matchAll(pattern)) {
    add(out, text.slice(end, m.index), base);
    if (m[1]) add(out, m[1], base);
    else if (m[2]) add(out, m[2], 'code');
    else if (m[3]) add(out, `${m[3]} (${m[4]})`, 'link');
    else if (/^https?:\/\//.test(m[0])) add(out, m[0], 'link');
    else {
      const content = m[5] ?? m[6] ?? m[7] ?? m[8] ?? m[9] ?? m[10];
      const style = m[9] || m[10] ? 'italic' : 'bold';
      if (depth < 4) for (const span of inline(content, style, false, depth + 1)) add(out, span.text, span.style);
      else add(out, content, style);
    }
    end = m.index + m[0].length;
  }
  add(out, text.slice(end), base);
  if (labels && out.length && !['code', 'link'].includes(out[0].style)) {
    const m = /^([\p{L}\p{N}_-]+:)(?=\s|$)/u.exec(out[0].text);
    if (m) {
      const first = out.shift();
      out.unshift({ text: m[1], style: 'label' }, ...(
        first.text.slice(m[1].length) ? [{ text: first.text.slice(m[1].length), style: first.style }] : []));
    }
  }
  return out;
}

function splitCells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (/(?<!\\)\|$/.test(s)) s = s.slice(0, -1);
  const cells = [];
  let current = '', escaped = false, code = false;
  for (const c of s) {
    if (escaped) { current += `\\${c}`; escaped = false; }
    else if (c === '\\') escaped = true;
    else if (c === '`') { code = !code; current += c; }
    else if (c === '|' && !code) { cells.push(current.trim()); current = ''; }
    else current += c;
  }
  if (escaped) current += '\\';
  cells.push(current.trim());
  return cells;
}
function separator(line) {
  if (!line?.includes('|')) return null;
  const cells = splitCells(line);
  return cells.length && cells.every(s => /^:?-{3,}:?$/.test(s)) ? cells : null;
}
const listPattern = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/;
const fencePattern = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const rulePattern = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

function tint(line, language) {
  if (language && !/^(?:js|javascript|jsx|ts|typescript|tsx|py|python|sh|bash|shell|zsh|json|jsonc|sql)$/i.test(language))
    return [{ text: line, style: 'code' }];
  const out = [], pattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\/.*|#.*|--.*|\b(?:const|let|var|function|return|if|else|for|while|class|new|import|from|export|default|async|await|throw|try|catch|true|false|null|undefined|def|in|is|not|and|or|None|True|False|print|echo|fi|then|do|done|select|SELECT|FROM|WHERE)\b/g;
  let end = 0;
  for (const m of line.matchAll(pattern)) {
    add(out, line.slice(end, m.index), 'code');
    add(out, m[0], /^['"`]/.test(m[0]) ? 'codeString' : /^(?:\/\/|#|--)/.test(m[0]) ? 'codeComment' : 'codeKeyword');
    end = m.index + m[0].length;
  }
  add(out, line.slice(end), 'code');
  return out;
}

/** Terminal markdown as styled spans. No ANSI, terminal I/O, or external dependencies. */
export function renderMarkdown(text, width, { ascii = false } = {}) {
  width = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : 80;
  if (!width) return [];
  const lines = safe(text ?? '').replace(/\r\n?/g, '\n').split('\n'), rows = [];
  const widths = new Map();
  const measure = s => {
    let n = widths.get(s);
    if (n === undefined) { n = cellWidth(s); widths.set(s, n); }
    return n;
  };
  const rowWidth = row => row.reduce((n, span) => n + measure(span.text), 0);
  const blank = () => { if (rows.length && rows.at(-1).length) rows.push([]); };

  // Word wrapping preserves span boundaries; only oversized words need grapheme walks.
  function wrapSpans(spans, limit, hard = false) {
    limit = Math.max(1, limit);
    const result = [];
    let row = [], size = 0, word = [], wordSize = 0, space = false, spaceStyle = 'body';
    function flushRow() { result.push(row); row = []; size = 0; }
    function putWord() {
      if (!word.length) return;
      if (size && size + (space ? 1 : 0) + wordSize > limit) flushRow();
      if (space && size) { add(row, ' ', spaceStyle); size++; }
      for (const span of word) {
        const n = measure(span.text);
        if (size + n <= limit) { add(row, span.text, span.style); size += n; }
        else for (let g of graphemes(span.text)) {
          let w = measure(g);
          // A 2-cell glyph cannot fit a 1-cell viewport; use a visible replacement.
          if (w > limit) { g = '?'; w = 1; }
          if (size + w > limit) flushRow();
          add(row, g, span.style); size += w;
        }
      }
      word = []; wordSize = 0; space = false;
    }
    if (hard) {
      for (const span of spans) {
        if (size + measure(span.text) <= limit) { add(row, span.text, span.style); size += measure(span.text); }
        else for (let g of graphemes(span.text)) {
          let w = measure(g);
          if (w > limit) { g = '?'; w = 1; }
          if (size + w > limit) flushRow();
          add(row, g, span.style); size += w;
        }
      }
    } else {
      for (const span of spans) for (const part of span.text.split(/(\s+)/u)) {
        if (!part) continue;
        if (/^\s/u.test(part)) { putWord(); space = true; spaceStyle = span.style; }
        else { add(word, part, span.style); wordSize += measure(part); }
      }
      putWord();
    }
    if (row.length || !result.length) result.push(row);
    return result;
  }
  function emit(spans, prefix = '', continuation = prefix, prefixStyle = 'meta', hard = false) {
    // Reserve at least one display cell for content, even on tiny terminals.
    prefix = clip(prefix, Math.max(0, width - 1));
    continuation = clip(continuation, Math.max(0, width - 1));
    const available = width - Math.max(measure(prefix), measure(continuation));
    const wrapped = wrapSpans(spans, available, hard);
    for (let n = 0; n < wrapped.length; n++) {
      const row = [];
      add(row, n ? continuation : prefix, prefixStyle);
      for (const span of wrapped[n]) add(row, span.text, span.style);
      rows.push(row);
    }
  }
  function table(data, alignments) {
    const count = alignments.length, overhead = count * 3 + 1;
    const parsed = data.map((cells, i) => Array.from({ length: count }, (_, c) => inline(cells[c] ?? '', i ? 'body' : 'bold', false)));
    const sizes = Array.from({ length: count }, (_, c) => Math.max(3, ...parsed.map(row => Math.min(width, rowWidth(row[c])))));
    if (overhead + 3 * count > width) {
      for (let r = 1; r < data.length; r++) {
        if (r > 1) blank();
        for (let c = 0; c < count; c++) {
          const spans = [];
          add(spans, `${parsed[0][c].map(s => s.text).join('') || `Column ${c + 1}`}: `, 'label');
          for (const span of parsed[r][c]) add(spans, span.text, span.style);
          emit(spans);
        }
      }
      if (data.length === 1) for (const spans of parsed[0]) emit(spans);
      return;
    }
    let total = sizes.reduce((a, b) => a + b, overhead);
    while (total > width) {
      let widest = 0;
      for (let c = 1; c < count; c++) if (sizes[c] > sizes[widest]) widest = c;
      sizes[widest]--; total--;
    }
    const chars = ascii ? ['+', '+', '+', '+', '+', '+', '+', '+', '+', '|', '-']
      : ['┌', '┬', '┐', '├', '┼', '┤', '└', '┴', '┘', '│', '─'];
    function border(offset) {
      rows.push([{ text: chars[offset] + sizes.map(n => chars[10].repeat(n + 2)).join(chars[offset + 1]) + chars[offset + 2], style: 'meta' }]);
    }
    border(0);
    for (let r = 0; r < parsed.length; r++) {
      const cells = parsed[r].map((spans, c) => wrapSpans(spans, sizes[c]));
      const height = Math.max(...cells.map(cell => cell.length));
      for (let y = 0; y < height; y++) {
        const row = [];
        add(row, chars[9], 'meta');
        for (let c = 0; c < count; c++) {
          const content = cells[c][y] ?? [], gap = sizes[c] - rowWidth(content);
          const align = alignments[c];
          const left = align.startsWith(':') && align.endsWith(':') ? Math.floor(gap / 2) : align.endsWith(':') ? gap : 0;
          add(row, ' '.repeat(1 + left), 'meta');
          for (const span of content) add(row, span.text, span.style);
          add(row, ' '.repeat(1 + gap - left) + chars[9], 'meta');
        }
        rows.push(row);
      }
      if (!r) border(3);
    }
    border(6);
  }
  function startsBlock(i) {
    const s = lines[i];
    return !s.trim() || fencePattern.test(s) || /^\s{0,3}#{1,6}(?:\s|$)/.test(s) ||
      rulePattern.test(s) || listPattern.test(s) || /^\s*>/.test(s) ||
      (i + 1 < lines.length && separator(lines[i + 1]));
  }
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { blank(); i++; continue; }
    const fence = fencePattern.exec(line);
    if (fence) {
      const language = fence[2].trim().split(/\s/)[0];
      if (language) emit([{ text: language, style: 'meta' }], '  ');
      i++;
      const closing = new RegExp(`^\\s{0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
      while (i < lines.length && !closing.test(lines[i])) emit(tint(lines[i++], language), '  ', '  ', 'meta', true);
      if (i < lines.length) i++;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})(?:\s+|$)(.*)$/.exec(line);
    if (heading) { emit(inline(heading[2].replace(/\s+#+\s*$/, ''), heading[1].length <= 2 ? 'heading' : 'subheading', false)); i++; continue; }
    if (rulePattern.test(line)) { rows.push([{ text: (ascii ? '-' : '─').repeat(width), style: 'rule' }]); i++; continue; }
    const divider = separator(lines[i + 1]);
    if (divider && splitCells(line).length === divider.length) {
      const data = [splitCells(line)];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !startsBlock(i)) data.push(splitCells(lines[i++]));
      table(data, divider); continue;
    }
    const list = listPattern.exec(line);
    if (list) {
      let content = list[3];
      const marker = /^\d/.test(list[2]) ? list[2] : ascii ? '-' : '•';
      let prefix = list[1] + marker + ' ';
      const task = /^\[([ xX])\](?:\s+|$)/.exec(content);
      if (task) {
        prefix += (ascii ? task[1] === ' ' ? '[ ]' : '[x]' : task[1] === ' ' ? '☐' : '☑') + ' ';
        content = content.slice(task[0].length);
      }
      i++;
      while (i < lines.length && !startsBlock(i) && /^\s+\S/.test(lines[i])) content += ' ' + lines[i++].trim();
      emit(inline(content), prefix, ' '.repeat(measure(prefix))); continue;
    }
    const quote = /^\s*> ?(.*)$/.exec(line);
    if (quote) { emit(inline(quote[1], 'quote'), ascii ? '| ' : '│ '); i++; continue; }
    let paragraph = line.trim();
    i++;
    while (i < lines.length && !startsBlock(i)) paragraph += ' ' + lines[i++].trim();
    emit(inline(paragraph));
  }
  // A trailing newline is not a second visible block.
  if (!rows.at(-1)?.length) rows.pop();
  return rows;
}
