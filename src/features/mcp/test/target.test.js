import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMcpTarget, suggestMcpName, toServer } from '../target.js';
import { validateId } from '../registry.js';

test('one-line HTTP target keeps the exact endpoint path', () => {
  assert.deepEqual(parseMcpTarget('  https://mcp.amartools.xyz/mcp  '), { transport: 'http', url: 'https://mcp.amartools.xyz/mcp' });
  assert.deepEqual(toServer(parseMcpTarget('http://localhost:3000/mcp')),
    { transport: 'http', url: 'http://localhost:3000/mcp', enabled: true });
});
test('command quotes, literal shell characters, escapes and empty argv', () => {
  const target = parseMcpTarget(`-- npx -y @playwright/mcp@latest 'two words' "say \\"hi\\"" path\\ with\\ spaces "" '$HOME;$(false)'`);
  assert.deepEqual(target, { transport: 'stdio', command: 'npx',
    args: ['-y', '@playwright/mcp@latest', 'two words', 'say "hi"', 'path with spaces', '', '$HOME;$(false)'], env: {} });
  assert.deepEqual(parseMcpTarget(`"my program" 'it'"'s" "\\q"`).args, ["it's", '\\q']);
});
test('leading environment assignments, optional separator and equals in arguments', () => {
  const target = parseMcpTarget(`TOKEN='secret value' DEBUG=first DEBUG=last -- node server.js a=b`);
  assert.deepEqual(target, { transport: 'stdio', command: 'node', args: ['server.js', 'a=b'], env: { TOKEN: 'secret value', DEBUG: 'last' } });
  assert.equal(toServer(target).enabled, true);
  assert.equal(parseMcpTarget('__proto__=value node').env.__proto__, 'value');
});
test('invalid/empty input and unsafe registry values fail with CONFIG', () => {
  for (const line of ['', ' ', '--', 'X=y', "node 'broken", 'node "broken', 'node trailing\\',
    'node\nother', 'https://user:secret@example.com/mcp', 'https://', 'NODE_OPTIONS=secret node'])
    assert.throws(() => parseMcpTarget(line), e => e.code === 'CONFIG');
});
test('name suggestions derive from URL host, package or executable and always form valid ids', () => {
  for (const [line, expected] of [
    ['https://mcp.amartools.xyz/mcp', 'amartools'], ['https://mcp.notion.com/mcp', 'notion'],
    ['https://example.com/mcp', 'example'], ['http://localhost:3000/mcp', 'localhost'],
    ['npx -y @playwright/mcp@latest', 'playwright'], ['npx -y server-pkg@latest', 'server-pkg'],
    ['uvx mcp-server-fetch', 'mcp-server-fetch'], ['/usr/local/bin/custom-server', 'custom-server'],
    ['pnpm dlx @scope/mcp', 'scope'], ['node server.js', 'node']
  ]) {
    const name = suggestMcpName(parseMcpTarget(line)); assert.equal(name, expected); validateId(name);
  }
  for (const target of [{ transport: 'stdio', command: '!!!' }, { transport: 'stdio', command: 'a'.repeat(100) },
    { transport: 'http', url: 'http://[::1]/mcp' }]) validateId(suggestMcpName(target));
});
