import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [mode = 'normal', marker] = process.argv.slice(2);
let initialized = false;
if (marker) writeFileSync(marker, String(process.pid));
if (mode === 'stubborn') process.on('SIGTERM', () => {});
if (mode === 'descendant') {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  writeFileSync(marker + '.child', String(child.pid));
  process.on('SIGTERM', () => {});
  child.on('exit', () => { writeFileSync(marker + '.child-exited', 'yes'); process.exit(0); });
}
const send = x => process.stdout.write(JSON.stringify(x) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'notifications/initialized') { initialized = true; return; }
  if (!Object.hasOwn(m, 'id') || !m.method) return;
  if (mode === 'eof') { process.stdout.end(); return; }
  if (mode === 'server-request') send({ jsonrpc: '2.0', id: 'server-1', method: 'sampling/createMessage', params: {} });
  if (mode === 'badutf8') { process.stdout.write(Buffer.from([0xff, 0x0a])); return; }
  if (mode === 'hang' || mode === 'stubborn') return;
  if (mode === 'exit') process.exit(17);
  if (mode === 'badjson') { process.stdout.write('not-json SECRET\n'); return; }
  if (mode === 'frame') { process.stdout.write('x'.repeat(10000)); return; }
  if (mode === 'stderr') { process.stderr.write('SECRET'.repeat(10000)); return; }
  if (mode === 'unknown') for (let i = 0; i < 50; i++) reply(9000 + i, {});
  if (mode === 'unknown-one') reply(9000, {});
  if (mode === 'badresponse') { send({ jsonrpc: '2.0', id: m.id, error: {}, result: {} }); return; }
  if (m.method === 'initialize') {
    reply(m.id, { protocolVersion: mode === 'version' ? '2099-01-01' : m.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
  } else if (m.method === 'tools/list') {
    if (!initialized) process.exit(19);
    if (mode === 'list-hang') return;
    const tools = [{ name: 'echo', description: 'fixture', inputSchema: { type: 'object' } }];
    if (mode === 'tools') tools.push({ name: 'extra', inputSchema: { type: 'object' } });
    if (mode === 'duplicate') tools.push(tools[0]);
    if (mode === 'cursor') reply(m.id, { tools: [], nextCursor: 'same' });
    else reply(m.id, { tools });
  } else if (m.method === 'tools/call') {
    if (mode === 'call-hang') return;
    if (mode === 'remote-error') { send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'SECRET', data: 'SECRET' } }); return; }
    reply(m.id, { content: [{ type: 'text', text: JSON.stringify({ ...m.params.arguments,
      inherited: process.env.ST_TEST_SECRET ?? null, explicit: process.env.FIXTURE_VALUE ?? null }) }] });
  }
});
setInterval(() => {}, 1000);
