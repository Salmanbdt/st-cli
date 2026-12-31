#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { readMedia, imageData, transcribe, synthesize } from '../src/media.js';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { configPath, initConfig, loadConfig } from '../src/config.js';
import { banner } from '../src/banner.js';
import { LocalRemote } from '../src/remote.js';
import { Status } from '../src/status.js';
import { Agent } from '../src/agent.js';
import { TelegramBridge } from '../src/telegram.js';
import { summaryLine } from '../src/instructions.js';

const help = `ST-CLI terminal agent — no application account or subscription
Usage:
  st-cli                   Full-screen TUI (TTY); help when redirected\n  st-cli init              Create private config (never overwrite)
  st-cli doctor            Check local configuration
  st-cli chat              Interactive assistant
  st-cli ask "question"     One turn; execution always denied without TTY
  st-cli ask --system TEXT "question"   One turn with extra system instructions for this run
  st-cli ask --system-file PATH "question"   Same, read from a file (overrides config for this run)
  st-cli image FILE "question"   Send a local image to a vision model\n  st-cli voice FILE              Transcribe a recorded audio file, then chat\n  st-cli speak FILE.mp3 "text"    Save generated speech (requires TTS model)\n  st-cli telegram          Authorized private Telegram bot
  st-cli mcp list                         List MCP servers (~/.st-cli/mcp.json)
  st-cli mcp add NAME URL                 Add an HTTP MCP server (one line)
  st-cli mcp add NAME -- COMMAND ARGS...  Add a local stdio MCP server (one line)
  st-cli mcp remove NAME                  Remove an MCP server
  st-cli help
Config: ST_CLI_CONFIG or ~/.config/st-cli/config.json
Keys: OPENAI_API_KEY or active saved provider; TELEGRAM_BOT_TOKEN (environment only)
Startup overrides: OPENAI_BASE_URL, OPENAI_MODEL, OPENAI_API_KEY > active saved provider > legacy config
In the TUI: Enter = send, Ctrl+J / Ctrl+Enter = newline, / = command palette, Ctrl+T raw thinking, Ctrl+O expand output.
Requires Node.js 22+. See README.md for Termux, Linux and safety setup.`;
// Do not let untrusted command/model text inject terminal escape sequences.
export function terminalSafe(text) {
  return String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
}
// One-line MCP management outside the TUI (cmdc-style). Typing the command is the
// local human confirmation the registry requires; nothing here is model-reachable.
async function mcpCommand([action = 'list', name, ...rest]) {
  const { join } = await import('node:path');
  const { homedir } = await import('node:os');
  const { McpRegistry } = await import('../src/features/mcp/registry.js');
  const { parseMcpTarget, toServer } = await import('../src/features/mcp/target.js');
  const home = process.env.ST_CLI_HOME || join(homedir(), '.st-cli');
  const registry = new McpRegistry(join(home, 'mcp.json'));
  const human = { source: 'human', confirm: () => true };
  if (action === 'list') {
    const { servers } = await registry.load();
    const rows = Object.entries(servers).map(([id, s]) => `${id}  ${s.enabled === false ? 'disabled' : 'enabled'}  ${s.transport}  ${s.transport === 'http' ? s.url : [s.command, ...s.args].join(' ')}`);
    console.log(terminalSafe(rows.join('\n') || 'No MCP servers. Add one: st-cli mcp add NAME URL  |  st-cli mcp add NAME -- COMMAND'));
  } else if (action === 'add') {
    if (!name || !rest.length) throw new Error('Usage: st-cli mcp add NAME URL  |  st-cli mcp add NAME -- COMMAND ARGS...');
    const words = rest[0] === '--' ? rest.slice(1) : rest;
    const line = words.length === 1 && /^https?:\/\//.test(words[0]) ? words[0] : words.map(w => /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`).join(' ');
    const server = toServer(parseMcpTarget(line));
    await registry.add(name, server, human);
    console.log(terminalSafe(`Added MCP server ${name} (${server.transport}). It connects automatically the next time ST starts; inside a running ST use /mcp.`));
  } else if (action === 'remove') {
    if (!name) throw new Error('Usage: st-cli mcp remove NAME');
    await registry.remove(name, human); console.log(terminalSafe(`Removed MCP server ${name}.`));
  } else throw new Error('Usage: st-cli mcp list | add NAME URL | add NAME -- COMMAND | remove NAME');
}
async function main() {
  let [mode = 'default', ...args] = process.argv.slice(2);
  if (['--version', '-v'].includes(mode)) { console.log('1.5.21-dev'); return; }
  if (['help', '--help', '-h'].includes(mode) || mode === 'default' && (!stdin.isTTY || !stdout.isTTY)) { console.log(help); return; }
  if (mode === 'mcp') { await mcpCommand(args); return; }
  if (mode === 'init') { console.log(`Created ${initConfig()}\nEdit model and workspace. Set secrets using environment variables.`); return; }
  const config = mode === 'default'
    ? loadConfig(configPath(), process.env, { allowMissing: true, allowUnsetModel: true })
    : loadConfig();
  if (mode === 'default') {
    const { supportsTui } = await import('../src/tui/terminal.js');
    if (supportsTui()) { const { startTui } = await import('../src/tui/app.js'); await startTui(config); return; }
    // TERM=dumb/raw-mode unavailable: keep the explicit legacy readline REPL.
    process.argv.splice(2, 0, 'chat');
    return main();
  }
  if (mode === 'doctor') {
    console.log(`Config: ${configPath()}\nEndpoint: ${config.baseUrl}\nModel: ${config.model}\nEnvironment overrides: ${config.envOverrides.join(', ') || 'none'}${config.envOverrides.includes('OPENAI_API_KEY') ? ' (OPENAI_API_KEY replaces the saved provider key; unset it if you see HTTP 401)' : ''}\nWorkspace: ${config.workspace}\nAPI key: ${config.apiKey ? 'set' : 'not set (OK for local providers)'}\nExecution: ${config.allowExec ? 'enabled; every command needs approval' : 'disabled'}\nRoot: ${config.allowRoot ? `opt-in via ${config.rootMethod}` : 'disabled'}\nTelegram: ${config.telegram.enabled ? 'enabled' : 'disabled'}`);
    if (process.getuid?.() === 0) console.log('WARNING: running as root. Restart as a normal user; ordinary and all remote commands will be refused.');
    if (config.telegram.enabled && (!config.telegram.token || !config.telegram.allowedUserIds.length)) throw new Error('Set TELEGRAM_BOT_TOKEN and telegram.allowedUserIds before starting Telegram');
    console.log('Local checks passed. No live provider, Telegram, Android or root connection was tested.');
    return;
  }
  if (mode === 'telegram') {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    console.log('Starting Telegram private-chat polling. Old queued messages are discarded. Ctrl+C to stop.');
    try { await new TelegramBridge(config).start(controller.signal); }
    catch (e) { if (!controller.signal.aborted) throw e; }
    return;
  }
  if (mode === 'speak') {
    if (!args[0] || !args.slice(1).join(' ').trim()) throw new Error('Usage: speak OUTPUT.mp3 "text"');
    writeFileSync(args[0], await synthesize(config, args.slice(1).join(' ')), { flag: 'wx', mode: 0o600 });
    console.log('Saved speech audio (existing files are never overwritten).'); return;
  }
  if (!['chat', 'ask', 'image', 'voice'].includes(mode)) throw new Error('Unknown command; use st-cli help');
  if (mode === 'chat' && !stdin.isTTY) throw new Error('chat needs a terminal; use ask "question" for noninteractive text-only use');
  // One-shot instruction overrides: --system / --system-file mirror the
  // config systemPrompt / systemPromptFile keys for this run only.
  if (['ask', 'image', 'voice'].includes(mode)) {
    const rest = [];
    for (let i = 0; i < args.length; i++) {
      const flag = args[i];
      if (flag === '--system' || flag === '--system-file') {
        const value = args[i + 1];
        if (value === undefined) throw new Error(`${flag} requires a value`);
        i++;
        if (flag === '--system') config.systemPrompt = value; else config.systemPromptFile = value;
      } else rest.push(flag);
    }
    args = rest;
  }
  const rl = stdin.isTTY ? createInterface({ input: stdin, output: stdout }) : null;
  let active;
  rl?.on('SIGINT', () => { if (active) active.abort(); else rl.close(); });
  const status = new Status();
  const remote = new LocalRemote(config, { write: text => console.log(terminalSafe(text)) });
  const agent = new Agent(config, { onStatus: label => status.set(label), approve: async (proposal, { signal }) => {
    if (!rl || signal?.aborted) return false;
    console.log(terminalSafe(`\n${proposal.root ? 'ROOT' : 'SHELL'} command in ${config.workspace}\n${proposal.command}\nReason: ${proposal.reason}\nThis can read/change files and access the network. Not sandboxed.`));
    const expected = proposal.root ? 'ROOT' : 'yes';
    try { return (await rl.question(`Type ${expected} to execute, anything else denies: `, { signal })).trim() === expected; }
    catch { return false; }
  } });
  const summary = agent.instructionSummary;
  if (summary && (summary.configPromptChars || summary.filePromptChars || summary.workspaceFile || summary.skills)) {
    const line = summaryLine(summary);
    if (mode === 'chat') console.log(line); else console.error(line);
  }
  for (const warning of agent.instructionWarnings || []) console.error(`Instructions: ${warning}`);
  async function ask(text, image) {
    active = new AbortController();
    try { console.log(terminalSafe(await agent.ask(text, { signal: active.signal, image }))); }
    catch (e) { console.error(terminalSafe(`Error: ${e.message}`)); if (mode !== 'chat') process.exitCode = 1; }
    finally { active = null; }
  }
  try {
    if (mode === 'image') {
      if (!args[0]) throw new Error('Usage: image FILE "question"');
      await ask(args.slice(1).join(' ') || 'Describe this image.', imageData(readMedia(args[0])));
    } else if (mode === 'voice') {
      if (!args[0]) throw new Error('Usage: voice AUDIO_FILE');
      status.set('Transcribing');
      active = new AbortController();
      const transcript = await transcribe(config, readMedia(args[0]), basename(args[0]), { signal: active.signal });
      active = null;
      status.stop(); console.log(terminalSafe(`You said: ${transcript}`)); await ask(transcript);
    } else if (mode === 'ask') await ask(args.join(' '));
    else {
      console.log(banner({ columns: stdout.columns || 80, isTTY: stdout.isTTY }));
      console.log('ST-CLI. /exit quits; /reset clears memory; /remote = Telegram remote. Ctrl+C cancels the active turn.');
      while (true) {
        let text;
        try { text = await rl.question('you> '); } catch { break; }
        if (text.trim() === '/exit') break;
        if (/^\/(remote|re|rc|telegram)(\s|$)/.test(text.trim())) {
          try { await remote.command(text, prompt => rl.question(prompt)); }
          catch (e) { console.error(terminalSafe(`Remote: ${e.message}`)); }
          continue;
        }
        if (text.trim() === '/reset') { agent.messages = agent.messages.slice(0, 1); console.log('Conversation cleared.'); continue; }
        if (text.trim()) await ask(text);
      }
    }
  } finally { status.stop(); await remote.stop(); rl?.close(); }
}
main().catch(e => { console.error(terminalSafe(e.message)); process.exitCode = 1; });
