// Dev-only: a local OpenAI-compatible provider + Streamable-HTTP MCP server used
// to drive real-PTY screen captures. Not part of the runtime; no dependencies.
// Usage: node scripts/capture/fake-provider.mjs <port>   (key: fake-mega-key)
import http from 'node:http';
const port = Number(process.argv[2] || 18555);
const KEY = 'fake-mega-key';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MODELS = ['deepseek-v4.1-flash', 'deepseek-v4.1-pro', 'qwen3-coder-plus', 'kimi-k2-turbo'];

const TABLE = `## ফোল্ডার লেআউট — দুইটি পথ

**Shared naming grammar:** \`<date>_<project>_<asset>.<ext>\` everywhere.

| Approach | Top level | ভালো দিক | Risk |
|---|---|---|---|
| A — asset-type-first | \`video/\`, \`audio/\`, \`img/\` | Easy to find every file of one type | A project is spread across many folders |
| B — video-first | one folder per video project | সব কিছু এক জায়গায়, archive করা সহজ | Shared assets get duplicated |

### Recommendation: **B, video-first**

1. Keep a \`_shared/\` folder for logos and music.
2. Archive finished projects as one zip.

\`\`\`sh
mkdir -p 2026-12-05_promo/{raw,edit,export}  # one project
\`\`\`
`;

function sse(res, packets, delay = 25) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  return (async () => {
    for (const p of packets) { res.write(`data: ${JSON.stringify(p)}\n\n`); await sleep(p.__delay ?? delay); }
    res.end('data: [DONE]\n\n');
  })();
}
const delta = (d, finish = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const words = text => text.match(/\S+\s*|\s+/g) || [];
function answer(text, { reasoning = '', thinkMs = 0 } = {}) {
  const out = [];
  if (reasoning) for (const w of words(reasoning)) out.push({ ...delta({ reasoning_content: w }), __delay: Math.max(20, thinkMs / words(reasoning).length) });
  else if (thinkMs) out.push({ ...delta({ role: 'assistant' }), __delay: thinkMs });
  for (const w of words(text)) out.push(delta({ content: w }));
  out.push(delta({}, 'stop'));
  return out;
}
function toolCall(intro, command, reason) {
  const out = words(intro).map(w => delta({ content: w }));
  out.push(delta({ tool_calls: [{ index: 0, id: 'call_' + Math.random().toString(16).slice(2, 8), type: 'function', function: { name: 'run_command', arguments: '' } }] }));
  out.push(delta({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command, reason, root: false }) } }] }));
  out.push(delta({}, 'tool_calls'));
  return out;
}
function mcpCall(name, args) {
  return [delta({ content: "I'll fetch it through the MCP server." }),
    delta({ tool_calls: [{ index: 0, id: 'call_mcp1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }), delta({}, 'tool_calls')];
}

function chat(body) {
  const msgs = body.messages, last = msgs.at(-1);
  const user = [...msgs].reverse().find(m => m.role === 'user')?.content || '';
  const text = typeof user === 'string' ? user.toLowerCase() : '';
  if (text === 'ping' || text.includes('reply with ok') || body.max_tokens) return answer('OK');
  if (last.role === 'tool') {
    const result = JSON.parse(last.content);
    if (result.denied) return answer(`Understood — I did not run it.${result.user_instruction ? ` You asked: "${result.user_instruction}". I'll do that instead next.` : ''}`);
    if (text.includes('npm')) return answer('The latest **command-code** version on npm is `1.94.0`.');
    if (text.includes('fetch')) return answer('The page title is **Example Domain** — a placeholder site reserved by IANA.');
    return answer(`Here is what is in the workspace:

- **Files:** 7 entries (5 files, 2 folders)
- **JSON files:** 2 (\`package.json\`, \`config.json\`)
- **Total size:** 48K`, { thinkMs: 400 });
  }
  if (text.includes('list the files')) return toolCall("I'll list the directory contents and count the JSON files.",
    'ls -la; echo "---JSON COUNT---"; find . -maxdepth 1 -type f -name "*.json" | wc -l; echo "---TOTAL---"; du -sh .', 'Read-only listing of the workspace to answer the question.');
  if (text.includes('npm')) return toolCall("I'll check the npm registry directly.", 'npm view command-code version', 'Query the npm registry for the published version (network, read-only).');
  if (text.includes('fetch') && body.tools.some(t => t.function.name.startsWith('mcp_'))) return mcpCall(body.tools.find(t => t.function.name.startsWith('mcp_')).function.name, { url: 'https://example.com', format: 'markdown' });
  if (text.includes('layout') || text.includes('table')) return answer(TABLE, { reasoning: 'The user wants two folder layouts compared. Asset-type-first is simple but scatters a project; video-first keeps each project together. A table compares them, then I recommend B.', thinkMs: 4500 });
  if (text.includes('think')) return answer('Done thinking.', { thinkMs: 60000 });
  return answer('ST OK — the fake provider is answering.');
}

const tools = [{ name: 'web_fetch', description: 'Fetch a URL and return its text', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } }];
async function mcp(req, res, body) {
  const m = JSON.parse(body || '{}');
  if (m.method === 'notifications/initialized') { res.writeHead(202); return res.end(); }
  let result;
  if (m.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-amartools', version: '1' } };
  else if (m.method === 'tools/list') result = { tools };
  else if (m.method === 'tools/call') result = { content: [{ type: 'text', text: 'Example Domain\n\nThis domain is for use in illustrative examples in documents.\nYou may use this domain in literature without prior coordination.\nMore information...\n(fetched https://example.com)' }] };
  res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
}

http.createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  if (req.url === '/mcp') return mcp(req, res, body);
  if (!req.url.startsWith('/v1/')) { res.writeHead(404); return res.end('Not Found'); }
  if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); return res.end('{"error":"bad key"}'); }
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ data: MODELS.map(id => ({ id })) })); }
  if (req.url === '/v1/chat/completions') {
    const parsed = JSON.parse(body);
    if (!parsed.stream) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] })); }
    return sse(res, chat(parsed));
  }
  res.writeHead(404); res.end();
}).listen(port, '127.0.0.1', () => console.log(`fake provider on http://127.0.0.1:${port}/v1 · MCP on /mcp`));
