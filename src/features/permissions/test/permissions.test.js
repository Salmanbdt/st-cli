import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat, chmod, symlink, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeCommand, scopeFor, matches, PermissionStore } from '../index.js';

const shell = command => ({ kind: 'shell', command });
const scope = command => scopeFor(shell(command));
const npm = () => scope('npm test');
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'st-permissions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'private', 'permissions.json');
  return { root, path, store: new PermissionStore(path) };
}

test('command heads: assignments, paths, quotes, every separator, and pipe filters', () => {
  assert.deepEqual(analyzeCommand('CI=1 X="hello world" /usr/bin/npm test && npm run build'), {
    heads: ['npm', 'npm'], mainHeads: ['npm'], complex: false,
  });
  assert.deepEqual(analyzeCommand('git status; ls || pwd & echo "a | b && c"\nhead file'), {
    heads: ['git', 'ls', 'pwd', 'echo', 'head'],
    mainHeads: ['git', 'ls', 'pwd', 'echo', 'head'], complex: false,
  });
  assert.deepEqual(analyzeCommand('npm view x | head -60 | grep x | wc -l'), {
    heads: ['npm', 'head', 'grep', 'wc'], mainHeads: ['npm'], complex: false,
  });
  for (const filter of 'head tail grep wc sort uniq cut tr jq column less more nl'.split(' ')) {
    assert.deepEqual(analyzeCommand(`npm view x | ${filter}`).mainHeads, ['npm']);
    assert.deepEqual(analyzeCommand(`${filter} file`).mainHeads, [filter]);
  }
  assert.deepEqual(analyzeCommand('npm test # comment; rm x\nnpm run build').mainHeads, ['npm']);
  assert.deepEqual(analyzeCommand('npm test\\\n --help').mainHeads, ['npm']);
  assert.equal(analyzeCommand('echo "a; b | c" \'$(not-expanded)\'').complex, false);
});

test('complex syntax and file writes restrict scopes, fd duplication and null are harmless', () => {
  for (const command of [
    'echo $(id)', 'echo `id`', 'echo "$(id)"', 'cat <(id)', 'tee >(cat)',
    'cat <<EOF\nhello\nEOF', 'npm i > out.txt', 'npm i 2>errors',
    'npm i &>out', 'npm i >>out', 'npm i >"out file"', 'echo "unclosed', "echo 'unclosed",
  ]) {
    assert.equal(analyzeCommand(command).complex, true, command);
    assert.equal(scope(command).type, 'exact', command);
  }
  for (const command of [
    'npm view x 2>&1 | head -60', 'npm test >&2', 'npm test >/dev/null',
    'npm test 2>/dev/null', 'npm test > /dev/null 2>&1', '2>/dev/null npm test',
  ]) {
    assert.equal(analyzeCommand(command).complex, false, command);
    assert.equal(scope(command).type, 'prefix', command);
  }
});

test('adaptive scopes reproduce cmdc examples conservatively', () => {
  assert.deepEqual(scope('npm view command-code version dist-tags time --json 2>&1 | head -60'), npm());
  assert.equal(scope('curl https://registry.npmjs.org/command-code').type, 'exact');
  // Unlike cmdc, an npm + python extraction is exact: python is never-family.
  assert.equal(scope('npm view command-code --json | python3 -c "import json; print(json.load(open(0)))"').type, 'exact');
  assert.deepEqual(scope('npm test && npm run build'), npm());
  assert.deepEqual(scope('git status; ls'), {
    type: 'set', value: ['git', 'ls'], label: 'these commands (`git`, `ls`)',
  });
  for (const head of 'rm sudo sh bash python node curl wget ssh timeout xargs chmod kill'.split(' ')) {
    assert.equal(scope(`${head} anything`).type, 'exact', head);
  }
  assert.equal(scope('a;b;c;d').type, 'set');
  assert.equal(scope('a;b;c;d;e').type, 'exact');
  assert.equal(scope('').type, 'exact');
});

test('ROOT, plan, registry never offer a scope or match; MCP is tool-specific', () => {
  const tool = { kind: 'mcp', serverId: 'amartools', tool: 'web_fetch' };
  const rule = scopeFor(tool);
  assert.deepEqual(rule, { type: 'tool', value: 'amartools:web_fetch', label: 'amartools: web_fetch' });
  assert.equal(matches(rule, tool), true);
  assert.equal(matches(rule, { ...tool, tool: 'other' }), false);
  assert.equal(matches(rule, { ...tool, serverId: 'other' }), false);
  assert.equal(matches(rule, shell('amartools:web_fetch')), false);
  for (const proposal of [
    { ...shell('npm test'), root: true }, { kind: 'plan', command: 'npm test' },
    { kind: 'registry', command: 'npm test' }, { ...tool, root: true },
  ]) {
    assert.equal(scopeFor(proposal), null);
    for (const r of [npm(), scope('npm test; ls'), { type: 'exact', value: 'npm test' }, rule]) {
      assert.equal(matches(r, proposal), false);
    }
  }
});

test('matching considers all commands, complexity, exact whitespace, and set subsets', () => {
  assert.equal(matches(npm(), shell('npm test && /usr/bin/npm run build | head -5')), true);
  // Family grants intentionally include publish/uninstall, not only safe npm subcommands.
  assert.equal(matches(npm(), shell('npm publish')), true);
  for (const command of ['npm x; rm -rf /', 'npm i > out', 'npm test $(id)', 'npm test; ls', '']) {
    assert.equal(matches(npm(), shell(command)), false, command);
  }
  const set = scope('git status; ls');
  assert.equal(matches(set, shell('ls; git diff | head')), true);
  assert.equal(matches(set, shell('git status')), true);
  assert.equal(matches(set, shell('git diff; rm x')), false);
  const exact = scope('curl https://example.com');
  assert.equal(matches(exact, shell(exact.value)), true);
  assert.equal(matches(exact, shell(exact.value + ' ')), false);
  assert.equal(matches(npm(), { kind: 'mcp', serverId: 'a', tool: 'b', command: 'npm test' }), false);
});

test('store roundtrip, modes, workspace isolation, dedupe, and immutable results', async t => {
  const { root, path, store } = await fixture(t);
  assert.deepEqual(await store.list(root), []);
  assert.equal(store.warning, null);
  const remembered = await store.remember(join(root, 'a', '..'), npm());
  assert.ok(Number.isFinite(Date.parse(remembered.added)));
  await store.remember(root, npm());
  assert.equal((await store.list(root)).length, 1);
  assert.equal((await store.allows(root, shell('npm publish'))).type, 'prefix');
  assert.equal(await store.allows(join(root, 'other'), shell('npm test')), null);
  assert.equal(await store.allows(root, { ...shell('npm test'), root: true }), null);
  const reopened = new PermissionStore(path);
  assert.deepEqual(await reopened.list(root), [remembered]);
  const all = await reopened.list();
  assert.deepEqual(Object.keys(all), [resolve(root)]);
  all[resolve(root)][0].value = 'rm';
  assert.equal((await reopened.list(root))[0].value, 'npm');
  const raw = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(raw.version, 1);
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(join(root, 'private'))).mode & 0o777, 0o700);
  }
  assert.deepEqual(await readdir(join(root, 'private')), ['permissions.json']);
});

test('store clears one indexed rule, one workspace, or all workspaces', async t => {
  const { root, store } = await fixture(t);
  const other = join(root, 'other');
  await store.remember(root, npm());
  await store.remember(root, scope('git status'));
  await store.remember(other, npm());
  await store.clear(root, 0);
  assert.equal((await store.list(root))[0].value, 'git');
  await store.clear(root);
  assert.deepEqual(await store.list(root), []);
  assert.equal((await store.list(other)).length, 1);
  await store.clear();
  assert.deepEqual(Object.keys(await store.list()), []);
});

test('load tolerates malformed data, rejects broad file permissions, and refuses symlinks', async t => {
  const { root, path, store } = await fixture(t);
  await store.remember(root, npm());
  const valid = await readFile(path, 'utf8');
  for (const text of ['{bad json', '{"version":2,"workspaces":{}}', '{"version":1,"workspaces":{"/x":[{}]}}']) {
    await writeFile(path, text, { mode: 0o600 });
    await assert.doesNotReject(() => store.load());
    assert.deepEqual(await store.list(root), []);
    assert.match(store.warning, /ignored/);
  }
  await writeFile(path, valid, { mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(path, 0o644);
    assert.equal(await store.allows(root, shell('npm test')), null);
    assert.match(store.warning, /permissions/);
    await chmod(path, 0o600);
  }
  await rm(path);
  const target = join(root, 'target.json');
  await writeFile(target, valid, { mode: 0o600 });
  await symlink(target, path);
  assert.deepEqual(await store.list(root), []);
  assert.match(store.warning, /symlink/);
  await assert.rejects(() => store.remember(root, npm()), /symlink/);
  assert.equal(await readFile(target, 'utf8'), valid);
});

test('concurrent writes across instances serialize and dedupe sorted command sets', async t => {
  const { root, path, store } = await fixture(t);
  const other = new PermissionStore(path);
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    (i % 2 ? store : other).remember(root, scope(`tool${i} --help`))));
  assert.equal((await store.list(root)).length, 20);
  await Promise.all([
    store.remember(root, scope('git status; ls')),
    other.remember(root, scope('ls; git diff')),
  ]);
  assert.equal((await store.list(root)).length, 21);
});

test('bounds reject oversized files, too many rules, and failed writes do not poison queue', async t => {
  const { root, path, store } = await fixture(t);
  await store.remember(root, npm());
  await writeFile(path, ' '.repeat(256 * 1024 + 1));
  assert.deepEqual(await store.list(root), []);
  assert.match(store.warning, /limit/);
  const rules = Array.from({ length: 200 }, (_, i) => ({
    type: 'exact', value: `cmd ${i}`, label: 'this exact command', added: new Date().toISOString(),
  }));
  await writeFile(path, JSON.stringify({ version: 1, workspaces: { [root]: rules } }));
  await assert.rejects(() => store.remember(root, npm()), /200 rules/);
  await store.clear(root, 0);
  await store.remember(root, npm());
  assert.equal((await store.list(root)).length, 200);
  await assert.rejects(() => store.remember(join(root, 'other'), {
    type: 'exact', value: 'x'.repeat(256 * 1024), label: 'large',
  }), /256 KiB/);
  assert.equal((await store.list(root)).length, 200);
  rules.push(rules[0]);
  await writeFile(path, JSON.stringify({ version: 1, workspaces: { [root]: rules } }));
  assert.deepEqual(await store.list(root), []);
  assert.match(store.warning, /invalid workspace/);
});
