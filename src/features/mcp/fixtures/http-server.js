import http from 'node:http';
import { once } from 'node:events';

// In-process fixture, deliberately outside test/ so default discovery won't run it.
export async function startHttpServer({ mode = 'json', session = false, hang, respond, protocolVersion = '2025-03-26' } = {}) {
  const requests = [], waiters = new Set();
  const sessionId = 'fixture-session';
  const server = http.createServer(async (req, res) => {
    if (req.url !== '/mcp') { res.writeHead(404); res.end('SECRET Not Found'); return; }
    let text = '';
    for await (const chunk of req) text += chunk;
    let message;
    try { message = text ? JSON.parse(text) : undefined; }
    catch { res.writeHead(400); res.end(); return; }
    const record = { method: req.method, headers: req.headers, message };
    requests.push(record);
    for (const waiter of [...waiters]) if (waiter.predicate(record)) { waiters.delete(waiter); waiter.resolve(record); }
    if (req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
    if (session && message?.method !== 'initialize' && req.headers['mcp-session-id'] !== sessionId) {
      res.writeHead(400); res.end('SECRET session missing'); return;
    }
    if (mode === 'hang' || hang === message?.method) return;
    if (message?.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    let result;
    if (message?.method === 'initialize') {
      if (session) res.setHeader('Mcp-Session-Id', sessionId);
      result = { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    } else if (message?.method === 'tools/list')
      result = { tools: [{ name: 'echo', description: 'Echo arguments', inputSchema: { type: 'object' } }] };
    else if (message?.method === 'tools/call')
      result = { content: [{ type: 'text', text: JSON.stringify(message.params.arguments) }] };
    else { res.writeHead(400); res.end(); return; }
    if (respond && await respond({ req, res, message, result })) return;
    const response = { jsonrpc: '2.0', id: message.id, result };
    if (mode === 'sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': heartbeat\r\n\r\n');
      res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: {} }) + '\r\n\r\n');
      res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', id: 'server-request', method: 'sampling/createMessage', params: {} }) + '\r\n\r\n');
      // Multi-line data and split CRLF exercise the streaming parser.
      res.write('event: message\r\ndata: {"jsonrpc":"2.0",\r');
      res.end('\ndata: "id":' + message.id + ',"result":' + JSON.stringify(result) + '}\r\n\r\n');
    } else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(response)); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { server, requests, sessionId, url: `http://127.0.0.1:${server.address().port}/mcp`,
    waitFor: predicate => {
      const found = requests.find(predicate);
      return found ? Promise.resolve(found) : new Promise(resolve => waiters.add({ predicate, resolve }));
    },
    close: async () => {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections(); await closed;
    }
  };
}
