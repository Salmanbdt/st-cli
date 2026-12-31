import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { renderMarkdown } from '../src/tui/markdown.js';
import { cellWidth } from '../src/tui/text.js';

const text = rows => rows.map(row => row.map(s => s.text).join('')).join('\n');
const styles = rows => rows.flat().map(s => s.style);
function bounded(rows, width) {
  for (const row of rows) {
    assert.ok(cellWidth(row.map(s => s.text).join('')) <= width, JSON.stringify(row));
    for (const span of row) assert.doesNotMatch(span.text, /[\x00-\x1f\x7f-\x9f]/);
  }
}

test('markdown headings, emphasis, labels, code and links are styled spans', () => {
  const rows = renderMarkdown('# Heading\n\n### Small\n\n**bold** __strong__ *italic* _also_ ***both*** `x_y` snake_case 2*3*4\n\n**Status:** good\n\n[docs](https://example.com) https://example.org', 100);
  const output = text(rows);
  assert.doesNotMatch(output, /\*\*|__strong__|###/);
  for (const name of ['heading', 'subheading', 'bold', 'italic', 'label', 'code', 'link']) assert.ok(styles(rows).includes(name), name);
  assert.match(output, /snake_case 2\*3\*4/);
  assert.match(output, /docs \(https:\/\/example.com\)/);
  assert.equal(rows.flat().find(s => s.text === 'both')?.style, 'bold');
  bounded(rows, 100);
});

test('paragraphs, lists, nesting, tasks, quotes, rules and blank runs', () => {
  const rows = renderMarkdown('one two three four five\n\n\n- Status: long item wraps onto several lines here\n  + nested\n- [ ] todo\n- [x] done\n12. ordered\n> quoted **bold**\n---', 20);
  const output = text(rows);
  assert.match(output, /• Status:/);
  assert.match(output, /\n  wraps onto several/);
  assert.match(output, /  • nested/);
  assert.match(output, /☐ todo/);
  assert.match(output, /☑ done/);
  assert.match(output, /12\. ordered/);
  assert.match(output, /│ quoted bold/);
  assert.match(output, /─{20}/);
  assert.doesNotMatch(output, /\n\n\n/);
  assert.ok(styles(rows).includes('quote'));
  bounded(rows, 20);
});

const table = '| Name | Description |\n| :--- | ---: |\n| **Alpha** | one two three four five six seven eight nine ten eleven twelve |\n| `Beta` | escaped \\| pipe and emoji 😀 |';
for (const width of [30, 60, 100]) test(`table borders and wrapped cell words at width ${width}`, () => {
  const rows = renderMarkdown(table, width);
  bounded(rows, width);
  assert.match(text(rows), /┌.*┬.*┐/);
  assert.match(text(rows), /├.*┼.*┤/);
  assert.match(text(rows), /└.*┴.*┘/);
  assert.ok(rows.flat().some(s => s.style === 'bold' && s.text.includes('Alpha')));
  assert.ok(rows.flat().some(s => s.style === 'code' && s.text.includes('Beta')));
  const content = rows.flat().filter(s => !['meta', 'bold', 'code'].includes(s.style)).map(s => s.text).join(' ');
  assert.match(content.replace(/\s+/g, ' '), /one two three four five six seven eight nine ten eleven twelve/);
  assert.match(text(rows), /escaped/);
});

test('Bengali, combining graphemes, CJK and emoji respect table and paragraph widths', () => {
  const source = 'সার্ভিস | ফাইল 😀 | 中文\n--- | :---: | ---:\nবাংলা সার্ভিস এবং ফাইল | পরীক্ষা 😀 | 世界你好';
  for (const width of [1, 2, 10, 25, 30, 60, 100]) {
    bounded(renderMarkdown(source, width), width);
    bounded(renderMarkdown('বাংলা ক্ষ সার্ভিস e\u0301 😀 中文'.repeat(4), width), width);
  }
  assert.match(text(renderMarkdown(source, 60)), /সার্ভিস/);
});

test('fenced code is indented, syntax tinted and hard wrapped; partial streams are safe', () => {
  const rows = renderMarkdown('```js\nconst answer = "hello"; // comment\nreturn true;\n```', 22);
  bounded(rows, 22);
  for (const style of ['codeKeyword', 'codeString', 'codeComment', 'meta']) assert.ok(styles(rows).includes(style));
  assert.doesNotMatch(text(rows), /```/);
  assert.ok(rows.every(row => row[0]?.text.startsWith('  ')));
  const code = renderMarkdown('~~~py\ndef long_name():\n  return "something"\n# comment', 12);
  bounded(code, 12);
  assert.ok(styles(code).includes('codeKeyword'));
  for (const partial of ['| Head | Val', '| A | B |\n| --- |', '| A | B |\n| --- | --- |\n| abc', '```', '```js\nconst a = "unclosed']) {
    assert.doesNotThrow(() => bounded(renderMarkdown(partial, 30), 30));
  }
  const hard = text(renderMarkdown('```\nabc def ghi\n```', 8));
  assert.equal(hard, '  abc de\n  f ghi');
});

test('ascii mode uses ASCII borders, bullets, tasks, quotes and rules', () => {
  const rows = renderMarkdown(table + '\n\n- [x] finished\n> quote\n---', 40, { ascii: true });
  bounded(rows, 40);
  assert.doesNotMatch(text(rows), /[\u2500-\u257f•☐☑]/);
  assert.match(text(rows), /\+-+\+/);
  assert.match(text(rows), /- \[x\] finished/);
  assert.match(text(rows), /\| quote/);
});

test('narrow table falls back to labelled values; optional pipes and alignment work', () => {
  const rows = renderMarkdown('A | B | C\n--- | --- | ---\none | two | three', 12);
  bounded(rows, 12);
  assert.match(text(rows), /A: one\nB: two\nC: three/);
  assert.doesNotMatch(text(rows), /┌/);
  const aligned = text(renderMarkdown('Left | Right | Center\n:--- | ---: | :---:\nx | y | z', 40));
  assert.match(aligned, /│ x {4}│ {5}y │ {3}z {4}│/);
});

test('input is sanitized and tiny or invalid widths never overflow', () => {
  const source = '\x1b[31m**ok**\x00\t😀\n\nnext\u202e';
  for (const width of [1, 2, 5, 10]) bounded(renderMarkdown(source, width), width);
  assert.doesNotMatch(text(renderMarkdown(source, 80)), /\x1b|\x00|\t|\u202e/);
  assert.deepEqual(renderMarkdown('hello', 0), []);
  assert.deepEqual(renderMarkdown('', 80), []);
});

test('50,000 character streaming answer renders in under 100ms', () => {
  const source = ('A paragraph with **bold** words and `code` plus Bengali সার্ভিস 😀.\n\n').repeat(800).slice(0, 50000);
  renderMarkdown(source.slice(0, 1000), 80);
  const start = performance.now();
  const rows = renderMarkdown(source, 80);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 100, `render took ${elapsed.toFixed(1)}ms`);
  bounded(rows, 80);
});
