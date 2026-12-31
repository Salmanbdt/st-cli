import { Agent } from '../agent.js';
import { redact } from '../provider.js';
import { LocalRemote } from '../remote.js';
import { configPath } from '../config.js';
import { completionStream, listModels } from './transport.js';
import { Terminal } from './terminal.js';
import { Settings } from './settings.js';
import { safe, graphemes } from './text.js';
import { COMMANDS, COMMAND_ALIASES, resolveCommand, matches, layout, tilde } from './layout.js';
import { gitDiffSummary, listFiles, searchEntries, compactMessages, contextStats, KEYBINDINGS } from './workspace-tools.js';
import { UiRuntime } from './runtime.js';
import { formKey, wizardSteps, setField, selectFeature } from './panels.js';
import { entryRows, resultText, argSummary, duration } from './blocks.js';
import { scopeFor, matches as ruleMatches } from '../features/permissions/index.js';
import { summaryLine, DEFAULT_OWNER_INSTRUCTIONS } from '../instructions.js';
import { inputAction } from '../features/foundation/input-keys.js';
import { scrollDelta } from './mouse.js';

export class TuiApp {
  constructor(config, { terminal = new Terminal(), settings = new Settings(config), modelLoader = listModels,
    complete = completionStream, agentFactory = (c, options) => new Agent(c, options), remoteFactory = (c, options) => new LocalRemote(c, options),
    runtimeFactory = (app, options) => new UiRuntime(app, options), runtimeOptions = {} } = {}) {
    this.config = config; this.terminal = terminal; this.settings = settings; this.modelLoader = modelLoader;
    this.settings.onPermissionWarning = warning => { this.permissionWarning = warning; this.add(warning, 'warning'); };
    this.complete = complete; this.agentFactory = agentFactory;
    this.input = ''; this.cursor = 0; this.history = []; this.historyIndex = 0; this.draft = '';
    this.entries = []; this.version = 0; this.scroll = 0; this.paletteIndex = 0; this.paletteDismissed = false;
    this.panel = null; this.dragY = null; this.status = null; this.active = null; this.closed = false; this.busy = false;
    this.turn = null; this.showThinking = false; this.expand = false; this.activeTool = null;
    this.remote = remoteFactory(config, { path: settings.path, write: text => this.add(text) });
    this.runtime = runtimeFactory(this, runtimeOptions);
    this.refreshAgent();
    const summary = this.agent?.instructionSummary;
    if (summary && (summary.ownerChars || summary.configPromptChars || summary.filePromptChars || summary.workspaceFile || summary.skills)) this.add(summaryLine(summary), 'muted');
    for (const warning of this.agent?.instructionWarnings || []) this.add(`Instructions: ${warning}`, 'warning');
  }
  clean(text) { return safe(redact(String(text ?? ''), [this.config.apiKey, this.config.telegram?.token, this.panel?.fields?.apiKey, ...(this.runtime?.secrets || [])])); }
  refreshAgent() {
    const previous = this.agent?.messages.slice(1) || [];
    if (this.settings.sessionModel) this.config.model = this.settings.sessionModel;
    this.agent = this.agentFactory(this.config, {
      approve: (proposal, options) => this.approve(proposal, options),
      planMode: this.runtime.plan,
      approvalMode: () => this.runtime.approvalMode,
      approvePlan: (proposal, options) => this.approve({ command: proposal.plan, reason: 'Review the complete plan. Approval leaves read-only plan mode; it does not execute the plan.',
        root: false, kind: 'plan', title: 'Approve plan · ExitPlanMode' }, options),
      extraTools: () => this.runtime.tools(),
      callTool: (name, args, options) => this.runtime.callTool(name, args, options),
      // Tool calls render as one-line chips with collapsed plain output; the
      // JSON stays in the model history / session log, never on screen.
      onTool: event => {
        if (event.phase === 'proposal') { this.closeThought(); this.activeTool = this.toolEntry(event.name, event.arguments); return; }
        const entry = this.activeTool?.tool === event.name ? this.activeTool : this.toolEntry(event.name, event.arguments);
        this.finishTool(entry, event.result); this.activeTool = null;
      },
      run: process.platform === 'win32' ? async () => { throw new Error('Native Windows shell/root execution is not included. Use ST-CLI inside WSL for commands.'); } : undefined,
      onStatus: label => {
        if (this.status !== label) this.started = Date.now();
        if (label === 'Thinking' && this.turn) { this.turn.thinkStart = Date.now(); this.turn.reasoning = ''; }
        this.status = label; this.schedule();
      },
      complete: async (config, messages, options) => {
        let entry;
        this.lastStream = '';
        try {
          return await this.complete(config, messages, { ...options, onDelta: text => {
            if (this.closed) return;
            this.closeThought();
            if (!entry) entry = this.add('', 'answer'), entry.streaming = true;
            this.lastStream += text;
            entry.text = this.clean(this.lastStream).slice(0, 50000) + (this.lastStream.length > 50000 ? '\n[Display truncated at 50,000 characters]' : ''); this.touch(entry);
          }, onReasoning: text => {
            if (this.closed || !this.turn) return;
            this.turn.reasoning = (this.turn.reasoning + this.clean(text)).slice(-60000); this.changed();
          }, onChunk: () => { if (this.turn) this.turn.tokens++; } });
        } finally { if (entry) { entry.streaming = false; this.changed(); } }
      }
    });
    this.agent.messages[0].content += `\nHost platform: ${process.platform}. Native Windows is chat-only; shell/root execution requires WSL.`;
    this.agent.messages.push(...previous);
  }
  add(text, kind, extra = {}) {
    const entry = { text: this.clean(text).slice(0, 150000), kind, ...extra };
    this.entries.push(entry);
    // Independent, bounded display scrollback; model history keeps its v1 safety limits.
    while (this.entries.length > 500 || this.entries.reduce((n, x) => n + x.text.length, 0) > 220000) this.entries.shift();
    this.changed(); return entry;
  }
  changed() { this.version++; this.schedule(); }
  transcript(width) {
    const flags = `${this.expand}|${this.showThinking}|${this.terminal.ascii}`;
    if (this.cache?.version === this.version && this.cache.width === width && this.cache.flags === flags) return this.cache.rows;
    const ctx = { ascii: !!this.terminal.ascii, expand: this.expand, showThinking: this.showThinking, spinner: this.terminal.ascii ? '..' : '⠶' };
    const rows = this.entries.flatMap(entry => {
      const key = `${width}|${flags}|${entry.text.length}|${entry.rev || 0}|${entry.streaming ? 1 : 0}`;
      if (entry.rowKey !== key) {
        entry.rowKey = key;
        // One blank row between blocks: air is part of the design (spec 8).
        entry.rows = [...entryRows(entry, Math.max(1, width), ctx), { text: '', spans: [] }];
      }
      return entry.rows;
    }).slice(-8000);
    this.cache = { version: this.version, width, flags, rows }; return rows;
  }
  touch(entry) { entry.rev = (entry.rev || 0) + 1; this.changed(); }
  closeThought() {
    const t = this.turn;
    if (!t?.thinkStart) return;
    const ms = Date.now() - t.thinkStart; t.thinkStart = null;
    if (t.reasoning.trim() || ms >= 3000) this.add('', 'thought', { ms, reasoning: t.reasoning });
    t.reasoning = '';
  }
  toolLabel(name, args = {}) {
    if (name === 'run_command') return { badge: args?.root ? 'ROOT' : 'SHELL', label: String(args?.command ?? '') };
    if (name === 'ExitPlanMode') return { badge: 'PLAN', label: 'exit plan mode · approve plan' };
    const route = this.runtime.dispatch?.get(name);
    if (route) return { badge: 'MCP', label: `${route.serverId}: ${route.tool.name}`, detail: argSummary(args) ? [argSummary(args)] : [] };
    return { badge: 'TOOL', label: `${name}${argSummary(args) ? ` · ${argSummary(args)}` : ''}` };
  }
  toolEntry(name, args) {
    const { badge, label, detail = [] } = this.toolLabel(name, args);
    return this.add(`${badge} ${label}`, 'tool', { tool: name, badge, label: this.clean(label), detail: detail.map(d => this.clean(d)), status: 'Processing…' });
  }
  finishTool(entry, result) {
    const { output, status, style } = resultText(result);
    entry.output = this.clean(output).slice(0, 200000); entry.status = this.clean(status); entry.statusStyle = style;
    entry.text = this.clean(`${entry.badge} ${entry.label}\n${output}\n${status}`).slice(0, 150000);
    this.touch(entry);
  }
  spinner() {
    const frames = this.terminal.ascii ? ['|', '/', '-', '\\'] : ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    return frames[Math.floor(Date.now() / 100) % frames.length];
  }
  schedule() {
    if (this.closed || this.redraw) return;
    this.redraw = setTimeout(() => { this.redraw = null; this.draw(); }, 25);
  }
  draw() {
    const result = layout(this, this.terminal.width, this.terminal.height);
    this.terminal.draw(result.lines, { theme: this.settings.theme, cursor: result.cursor });
  }
  palette() { return !this.paletteDismissed && this.input.startsWith('/') && !/\s/.test(this.input) ? matches(COMMANDS, this.input) : null; }
  panelItems() {
    const p = this.panel;
    if (!p) return [];
    const all = (p.items || []).filter(item => !item.header);
    const result = matches(all, p.query || '');
    p.index = Math.max(0, Math.min(p.index || 0, result.length - 1)); return result;
  }
  /** Rows to draw: selectable items plus the section headers of groups that still match. */
  panelRows() {
    const p = this.panel, items = this.panelItems();
    if (!p?.items?.some(item => item.header)) return items;
    const shown = new Set(items), out = [];
    let header = null;
    for (const item of p.items) {
      if (item.header) header = item;
      else if (shown.has(item)) { if (header) { out.push(header); header = null; } out.push(item); }
    }
    return out;
  }
  panelOpen(type, title, items = [], subtitle = '') {
    this.panel = { type, title, items, subtitle, query: '', index: 0 }; this.schedule();
  }
  // Wheel + Termux touch-drag scrolling. The alternate screen kills the
  // terminal's own scrollback, so the app must scroll its transcript itself;
  // mouse events were emitted by Terminal but nobody listened (scroll bug).
  mouse(event) {
    if (this.closed || !event || this.settings.mouseScroll === false) return;
    const step = this.settings.scrollStep || 3;
    const panel = this.panel;
    if (event.type === 'wheel') {
      const delta = scrollDelta(event, step); // up = + (older), down = -
      if (panel?.type === 'approval' || panel?.type === 'question')
        panel.scroll = Math.max(0, (panel.scroll || 0) - delta);
      else if (panel) { const items = this.panelItems(); if (items.length) panel.index = Math.max(0, Math.min(items.length - 1, (panel.index || 0) - Math.sign(delta))); }
      else this.scroll = Math.max(0, this.scroll + delta);
      this.schedule(); return;
    }
    if (event.type !== 'button' || event.button !== 0) return;
    if (event.release) { this.dragY = null; return; }
    if (!event.motion) { this.dragY = event.y; return; }
    if (this.dragY === null) { this.dragY = event.y; return; }
    const dy = event.y - this.dragY; this.dragY = event.y;
    if (!dy) return;
    // Finger drags down (dy>0) to reveal older content: scroll grows.
    if (panel?.type === 'approval' || panel?.type === 'question')
      panel.scroll = Math.max(0, (panel.scroll || 0) - dy);
    else if (!panel) this.scroll = Math.max(0, this.scroll + dy);
    this.schedule();
  }
  async run() {
    const t = this.terminal;
    this.done = new Promise(resolve => { this.resolveDone = resolve; });
    const key = (text, event) => { this.key(text, event).catch(e => this.error(e)); };
    const paste = text => {
      if (this.panel?.type === 'approval') {
        // Clipboard data can never approve execution; it may only fill the redirect text.
        const p = this.panel;
        if (p.options?.[p.selection]?.feedback) p.feedback = (p.feedback + this.clean(text).replace(/\n/g, ' ')).slice(0, 4000);
        this.schedule(); return;
      }
      if (this.panel?.type?.endsWith('-form')) {
        const p = this.panel, field = wizardSteps(p)[p.index]?.field;
        if (field) setField(this, p, field, (p.fields[field] + text.replace(/\n/g, field === 'target' ? ' ' : '')).slice(0, field === 'apiKey' ? 4096 : 8192));
      } else if (this.panel?.type === 'question') this.panel.value = (this.panel.value + text).slice(0, 16000);
      else if (this.panel) { this.panel.query = (this.panel.query + text).slice(0, 200); this.panel.index = 0; }
      else if (!this.busy) this.insert(text);
      this.schedule();
    };
    const resize = () => { this.cache = null; this.schedule(); };
    const stop = () => { void this.close(); };
    const restore = () => t.stop();
    const outputError = () => { void this.close(); };
    const mouse = event => this.mouse(event);
    if ('mouse' in t) t.mouse = this.settings.mouseScroll !== false && !process.env.TERMUX_VERSION && !(process.env.PREFIX || '').includes('com.termux'); // mouse reporting eats taps -> soft keyboard never opens on Termux
    t.on('key', key); t.on('paste', paste); t.on('resize', resize); t.on('mouse', mouse);
    process.once('SIGTERM', stop); process.once('SIGHUP', stop); process.once('SIGINT', stop);
    process.once('exit', restore); process.once('uncaughtExceptionMonitor', restore);
    t.output?.on('error', outputError);
    try {
      t.start(); this.draw();
      const storageWarning = this.settings.storageWarning || this.config.storageWarning;
      if (storageWarning) this.add(storageWarning, 'warning');
      if (process.platform === 'win32') this.add('Windows permissions and MCP lifecycle are UNTESTED; native shell execution requires WSL.', 'warning');
      if (!this.config.model) {
        this.add('Welcome. Add your provider in /agents: name → endpoint → key → model.', 'heading');
        this.runtime.showAgents().catch(e => this.error(e));
      }
      this.startupTask = this.runtime.start().catch(e => this.error(e)).finally(() => this.runtime.permissionWarnings());
      this.tick = setInterval(() => { if (this.status || this.busy || this.panel?.loading || this.panel?.type === 'approval') this.schedule(); }, 100);
      await this.done;
      await this.turnTask;
    } finally {
      clearInterval(this.tick); clearTimeout(this.redraw); this.active?.abort(); this.panelController?.abort();
      if (this.panel?.resolve) this.panel.resolve(false);
      t.stop();
      await this.remote.stop();
      await this.runtime.closeClients().catch(e => this.error(e));
      t.removeListener('key', key); t.removeListener('paste', paste); t.removeListener('resize', resize); t.removeListener('mouse', mouse);
      process.removeListener('SIGTERM', stop); process.removeListener('SIGHUP', stop); process.removeListener('SIGINT', stop);
      process.removeListener('exit', restore); process.removeListener('uncaughtExceptionMonitor', restore);
      t.output?.removeListener('error', outputError);
    }
  }
  error(e) {
    let text = `Warning: ${e.message}`;
    const env = this.config.envOverrides || [];
    if (/HTTP 401/.test(e.message) && env.includes('OPENAI_API_KEY'))
      text += '\nLikely cause: OPENAI_API_KEY is set in your environment and overrides the saved provider key. Unset it (env -u OPENAI_API_KEY st) or pick the provider again in /agents.';
    else if (/HTTP 40[134]/.test(e.message) && env.length)
      text += `\nNote: ${env.join(', ')} from your environment override the saved provider.`;
    this.add(text, 'warning'); this.status = null; this.schedule();
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.active?.abort(); this.panelController?.abort();
    if (this.panel?.type === 'question') this.panel.reject(new Error('Setup cancelled'));
    else this.panel?.resolve?.(false);
    this.panel = null;
    try {
      await this.startupTask; await this.turnTask; await this.formTask; await this.settings.storageTask; await this.runtime.close();
    } catch (e) { this.error(e); }
    this.resolveDone?.();
  }
  insert(text) {
    const clean = this.clean(text).replace(/\r\n?/g, '\n');
    this.input = (this.input.slice(0, this.cursor) + clean + this.input.slice(this.cursor)).slice(0, 16000);
    this.cursor = Math.min(this.input.length, this.cursor + clean.length); this.paletteIndex = 0; this.paletteDismissed = false;
  }
  erase(backwards = true) {
    const prefix = this.input.slice(0, this.cursor), suffix = this.input.slice(this.cursor);
    if (backwards) {
      const left = graphemes(prefix); left.pop(); this.input = left.join('') + suffix; this.cursor = left.join('').length;
    } else { const right = graphemes(suffix); right.shift(); this.input = prefix + right.join(''); }
    this.paletteIndex = 0; this.paletteDismissed = false;
  }
  wordBoundary(direction) {
    const text = this.input;
    let i = this.cursor;
    if (direction < 0) { while (i > 0 && /\s/.test(text[i - 1])) i--; while (i > 0 && !/\s/.test(text[i - 1])) i--; }
    else { while (i < text.length && /\s/.test(text[i])) i++; while (i < text.length && !/\s/.test(text[i])) i++; }
    return i;
  }
  async key(text, key = {}) {
    if (this.closed) return;
    const action = inputAction(text, key, this.panel ? 'panel' : 'composer');
    if (action === 'ignore') return;
    if (this.panel && action === 'select') key = { ...key, name: 'return' };
    const name = key.name;
    if (key.ctrl && name === 'c') {
      if (this.active && !this.active.signal.aborted) this.active.abort();
      else await this.close();
      return;
    }
    // Ctrl+D pages down when scrolled back; at the latest output it exits.
    if (key.ctrl && name === 'd' && !this.panel && this.scroll > 0) {
      this.scroll = Math.max(0, this.scroll - Math.max(3, this.terminal.height - 14)); this.schedule(); return;
    }
    if (key.ctrl && name === 'd') { await this.close(); return; }
    if (key.ctrl && (name === 't' || name === 'o') && !this.panel?.type?.endsWith('-form')) {
      if (name === 't') this.showThinking = !this.showThinking; else this.expand = !this.expand;
      this.changed(); return;
    }
    if (this.panel) { await this.panelKey(text, key); this.schedule(); return; }
    if (['pageup', 'pagedown'].includes(name) || key.ctrl && name === 'u') {
      this.scroll = Math.max(0, this.scroll + (name === 'pagedown' ? -1 : 1) * Math.max(3, this.terminal.height - 14)); this.schedule(); return;
    }
    if (key.shift && (name === 'up' || name === 'down')) {
      this.scroll = Math.max(0, this.scroll + (name === 'up' ? 1 : -1) * (this.settings.scrollStep || 3)); this.schedule(); return;
    }
    if (this.busy) { if (name === 'escape') this.active?.abort(); return; }
    const palette = this.palette();
    // Esc dismisses the palette only; it never eats the typed draft.
    if (name === 'escape') { this.paletteDismissed = true; }
    else if ((name === 'up' || name === 'down') && palette?.length) {
      this.paletteIndex = (this.paletteIndex + (name === 'up' ? -1 : 1) + palette.length) % palette.length;
    } else if (action === 'newline' && !palette?.length) {
      this.insert('\n');
    } else if (action === 'submit' || action === 'newline') {
      const value = palette?.[this.paletteIndex]?.id || this.input.trim();
      this.input = ''; this.cursor = 0; this.paletteIndex = 0; this.paletteDismissed = false;
      if (value) {
        this.history.push(value); this.history = this.history.slice(-100); this.historyIndex = this.history.length; this.draft = ''; this.scroll = 0;
        if (value.startsWith('/')) await this.command(value);
        else if (value === '?') await this.command('/help');
        else this.turnTask = this.ask(value);
      }
    } else if (name === 'up' || name === 'down') {
      if (this.input.includes('\n')) {
        const before = this.input.slice(0, this.cursor), line = before.split('\n').length - 1;
        const parts = this.input.split('\n'), next = line + (name === 'up' ? -1 : 1);
        if (next >= 0 && next < parts.length) {
          const column = graphemes(before.split('\n').at(-1)).length;
          this.cursor = parts.slice(0, next).reduce((n, part) => n + part.length + 1, 0) + graphemes(parts[next]).slice(0, column).join('').length;
          this.schedule(); return;
        }
      }
      if (this.historyIndex === this.history.length) this.draft = this.input;
      this.historyIndex = Math.max(0, Math.min(this.history.length, this.historyIndex + (name === 'up' ? -1 : 1)));
      this.input = this.historyIndex === this.history.length ? this.draft : this.history[this.historyIndex];
      this.cursor = this.input.length; this.paletteDismissed = true;
    } else if (name === 'left' && (key.ctrl || key.meta)) this.cursor = this.wordBoundary(-1);
    else if (name === 'right' && (key.ctrl || key.meta)) this.cursor = this.wordBoundary(1);
    else if (key.meta && text === 'b') this.cursor = this.wordBoundary(-1);
    else if (key.meta && text === 'f') this.cursor = this.wordBoundary(1);
    else if (key.ctrl && name === 'w') {
      const at = this.wordBoundary(-1);
      this.input = this.input.slice(0, at) + this.input.slice(this.cursor); this.cursor = at;
      this.paletteIndex = 0; this.paletteDismissed = false;
    }
    else if (name === 'left') this.cursor = Math.max(0, this.cursor - (graphemes(this.input.slice(0, this.cursor)).at(-1)?.length || 0));
    else if (name === 'right') this.cursor = Math.min(this.input.length, this.cursor + (graphemes(this.input.slice(this.cursor))[0]?.length || 0));
    else if (name === 'home' || key.ctrl && name === 'a') this.cursor = 0;
    else if (name === 'end' || key.ctrl && name === 'e') { this.cursor = this.input.length; this.scroll = 0; }
    else if (name === 'backspace') this.erase();
    else if (name === 'delete') this.erase(false);
    else if (key.ctrl && name === 'l') { this.entries = []; this.changed(); }
    else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(text)) this.insert(text);
    this.schedule();
  }
  async panelKey(text, key) {
    const p = this.panel, name = key.name;
    if (p.type.endsWith('-form')) { await formKey(this, text, key); return; }
    if (name === 'escape') {
      if (p.type === 'draft-model' && p.parentForm) { p.parentForm.index = 2; p.parentForm.result = ''; this.panel = p.parentForm; return; }
      this.panelController?.abort();
      if (p.type === 'question') p.reject(new Error('Setup cancelled'));
      else p.resolve?.(false);
      this.panel = null; return;
    }
    if (p.type === 'approval') {
      if (name === 'pageup' || name === 'pagedown') { p.scroll = Math.max(0, (p.scroll || 0) + (name === 'pageup' ? -1 : 1) * 5); return; }
      if (p.proposal.root) {
        // ROOT keeps its typed gate: no remember option, no single-key approval.
        if (name === 'return') p.resolve(p.value === 'ROOT' ? true : p.value.trim() && p.value !== 'ROOT' && !/^[yn]$/i.test(p.value) ? { feedback: p.value } : false);
        else if (name === 'backspace') p.value = graphemes(p.value).slice(0, -1).join('');
        else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(text)) p.value = (p.value + text).slice(0, 400);
        return;
      }
      const options = p.options, onFeedback = !!options[p.selection]?.feedback, feedbackIndex = options.findIndex(o => o.feedback);
      if (name === 'up' || name === 'down' || name === 'tab') p.selection = (p.selection + (name === 'up' || name === 'tab' && key.shift ? -1 : 1) + options.length) % options.length;
      else if (name === 'return') {
        const option = options[p.selection];
        if (option.value === 'no') p.resolve(p.feedback.trim() ? { feedback: p.feedback.trim() } : false);
        else p.resolve(option.value === 'remember' ? { approved: true, remember: option.scope } : true);
      } else if (name === 'backspace') { if (onFeedback) p.feedback = graphemes(p.feedback).slice(0, -1).join(''); }
      else if (key.ctrl && name === 'u') p.feedback = '';
      else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(text)) {
        if ((!onFeedback || !p.feedback) && /^[1-9]$/.test(text) && options[Number(text) - 1]) p.selection = Number(text) - 1;
        else if (!onFeedback && text.toLowerCase() === 'y') p.selection = 0;
        else if (!onFeedback && text.toLowerCase() === 'n') p.resolve(false);
        else { p.selection = feedbackIndex; p.feedback = (p.feedback + this.clean(text)).slice(0, 4000); }
      }
      return;
    }
    if (p.type === 'question') {
      if (p.toggle !== null && p.toggle !== undefined) {
        // ON is drawn left, OFF right: arrows choose, they do not flip.
        if (name === 'left') p.toggle = true;
        else if (name === 'right') p.toggle = false;
        else if (name === 'tab') p.toggle = !p.toggle;
        else if (text && /^[oy]$/i.test(text)) p.toggle = true;
        else if (text && /^[nf]$/i.test(text)) p.toggle = false;
        else if (name === 'return') { const v = p.toggle; this.panel = null; p.resolve(v); }
        return;
      }
      if (name === 'pageup' || name === 'pagedown') p.scroll = Math.max(0, (p.scroll || 0) + (name === 'pageup' ? -1 : 1) * 3);
      else if (name === 'return') { this.panel = null; p.resolve(p.value); }
      else if (key.ctrl && name === 'u') p.value = '';
      else if (name === 'backspace') p.value = graphemes(p.value).slice(0, -1).join('');
      else if (text && !key.ctrl && !key.meta) {
        // Multiline editors keep pasted newlines/tabs; other questions stay single-line.
        const ok = p.multiline ? !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text) : !/[\x00-\x1f\x7f-\x9f]/.test(text);
        if (ok) p.value = (p.value + this.clean(text)).slice(0, p.maxLength || 16000);
      }
      return;
    }
    const items = this.panelItems();
    if (name === 'up' || name === 'down' || name === 'tab') p.index = items.length ? (p.index + (name === 'up' || name === 'tab' && key.shift ? -1 : 1) + items.length) % items.length : 0;
    else if (name === 'pageup' || name === 'pagedown') p.index = Math.max(0, Math.min(items.length - 1, p.index + (name === 'pageup' ? -10 : 10)));
    else if (name === 'home') p.index = 0;
    else if (name === 'end') p.index = Math.max(0, items.length - 1);
    else if (key.ctrl && name === 'u') { p.query = ''; p.index = 0; }
    else if (name === 'return') { if (items[p.index]) await this.selectSafe(items[p.index]); }
    // Number shortcuts only while unfiltered; with a query, digits search.
    else if (p.type === 'remote' && !p.query && /^[1-4]$/.test(text || '')) { if (p.items[Number(text) - 1]) await this.selectSafe(p.items[Number(text) - 1]); }
    else if (name === 'backspace') { p.query = graphemes(p.query).slice(0, -1).join(''); p.index = 0; }
    else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(text)) { p.query = (p.query + this.clean(text)).slice(0, 200); p.index = 0; }
  }
  /** Panel selection errors surface in the transcript, never as a stuck panel. */
  async selectSafe(item) {
    try { await this.select(item); }
    catch (e) { if (this.panel) this.panel.loading = false; this.error(e); }
  }
  async select(item) {
    if (['agents', 'provider-manage', 'provider-models', 'draft-model', 'sessions', 'approval-mode', 'mcp', 'mcp-manage', 'permissions'].includes(this.panel.type)) {
      await selectFeature(this, item); return;
    }
    const type = this.panel.type;
    if (type === 'model') {
      this.add(`Model: ${item.id}. ${this.settings.save({ model: item.id })}`); this.refreshAgent(); this.panel = null;
    } else if (type === 'theme') {
      this.add(`Theme: ${item.id}. ${this.settings.save({ theme: item.id })}`); this.panel = null;
    } else if (type === 'effort') {
      this.add(`Reasoning effort: ${item.id}. ${this.settings.save({ effort: item.id })}`); this.showConfig();
    } else if (type === 'config') {
      if (item.id === 'Theme') this.showThemes();
      else if (item.id === 'System prompt' || item.id === 'System prompt file') {
        this.panel = null;
        const isFile = item.id === 'System prompt file';
        let value;
        try {
          value = await this.question(
            isFile ? 'Path to a Markdown/text file whose contents are added to the system prompt (~ and config-relative paths work). Clear the field to disable. Enter saves · Esc cancels.'
              : 'Extra instructions added to the system prompt on every turn (stored in config.json). Paste or type; newlines are kept. Enter saves · Esc cancels.',
            isFile ? 'System prompt file · edit' : 'System prompt · edit',
            { initial: isFile ? this.config.systemPromptFile || '' : this.config.systemPrompt || '', maxLength: isFile ? 4096 : 64000, multiline: !isFile });
        } catch { this.add(`${item.id} unchanged.`); this.showConfig(); return; }
        try {
          const result = this.settings.save(isFile ? { systemPromptFile: value } : { systemPrompt: value });
          this.refreshAgent();
          const warnings = this.agent.instructionWarnings || [];
          this.add(`${item.id}: ${result} Applies from your next turn in this session and to every new session — no restart needed; history is kept.${warnings.length ? ` Warning: ${warnings.join(' · ')}` : ''}`);
        } catch (e) { this.error(e); }
        this.showConfig();
      }
      else if (item.id === 'Default model') await this.showModels();
      else if (item.id === 'Approval mode') {
        this.panelOpen('approval-mode', 'Approval mode', [
          { id: 'Turbo Mode', value: 'turbo', description: 'Default · always allow local commands + MCP · exec/root opt-ins stay separate', active: this.runtime.approvalMode === 'turbo' },
          { id: 'Ask every time', value: 'ask', description: 'Explicit approval panel for every call', active: this.runtime.approvalMode === 'ask' }
        ], 'Plan exit always asks');
      } else if (item.id === 'Allow root') {
        this.panel = null;
        const allow = await this.question(`Root commands via ${this.config.rootMethod} -c. ←/→ choose, Enter confirm.`, 'Allow root', { toggle: !this.config.allowRoot });
        this.add(`Root helper: ${allow ? `ON · ${this.config.rootMethod}` : 'off'}. ${this.settings.save({ allowRoot: allow })}`); this.refreshAgent(); this.showConfig();
      } else if (item.id === 'Mouse scroll') {
        const on = this.settings.mouseScroll === false;
        this.add(`Mouse scroll: ${on ? 'ON · wheel + touch drag' : 'off'}. ${this.settings.save({ mouseScroll: on })}`);
        // Mouse reporting eats taps on Termux (soft keyboard never opens),
        // so never switch it on there even when the setting says ON.
        const termux = !!process.env.TERMUX_VERSION || (process.env.PREFIX || '').includes('com.termux');
        this.terminal.setMouse?.(on && !termux); this.showConfig();
      } else if (item.id === 'Reasoning effort') {
        this.showEffort();
      } else if (item.id === 'Scroll step') {
        this.panel = null;
        let value;
        try { value = await this.question('Lines per wheel notch / Shift+arrow (1-20). Enter saves · Esc cancels.', 'Scroll step', { initial: String(this.settings.scrollStep || 3) }); }
        catch { this.add('Scroll step unchanged.'); this.showConfig(); return; }
        const step = Number(value.trim());
        if (!Number.isInteger(step) || step < 1 || step > 20) this.add(`Scroll step must be an integer 1-20; kept ${this.settings.scrollStep || 3}.`, 'warning');
        else this.add(`Scroll step: ${step}. ${this.settings.save({ scrollStep: step })}`);
        this.showConfig();
      } else if (item.id === 'Owner instructions') {
        this.panel = null;
        const on = await this.question('Built-in owner standing instructions in every system prompt. \u2190/\u2192 choose, Enter confirm.', 'Owner instructions', { toggle: this.config.defaultInstructions === false });
        this.add(`Owner instructions: ${on ? 'ON' : 'off'}. ${this.settings.save({ defaultInstructions: on })}`); this.refreshAgent(); this.showConfig();
      } else if (item.id === 'Owner instructions text') {
        this.panel = null;
        let value;
        try {
          value = await this.question('Owner standing instructions sent in every system prompt. Edit to override the built-in text; clear the field to restore the built-in. Enter saves \u00b7 Esc cancels.',
            'Owner instructions text \u00b7 edit',
            { initial: this.config.ownerInstructions?.trim() ? this.config.ownerInstructions : DEFAULT_OWNER_INSTRUCTIONS, maxLength: 64000, multiline: true });
        } catch { this.add('Owner instructions text unchanged.'); this.showConfig(); return; }
        try {
          const custom = value.trim() && value.trim() !== DEFAULT_OWNER_INSTRUCTIONS.trim() ? value : '';
          const result = this.settings.save({ ownerInstructions: custom, defaultInstructions: true });
          this.refreshAgent();
          this.add(`Owner instructions text: ${result} ${custom ? 'Custom text active.' : 'Built-in text active.'} Applies from your next turn.`);
        } catch (e) { this.error(e); }
        this.showConfig();
      } else if (item.id === 'Allow execution') {
        this.panel = null;
        const allow = await this.question('Shell commands. ←/→ choose, Enter confirm.', 'Allow execution', { toggle: !this.config.allowExec });
        this.add(`Execution: ${allow ? `ON · ${this.runtime.approvalMode === 'turbo' ? 'TURBO' : 'Ask every time'}` : 'off'}. ${this.settings.save({ allowExec: allow })}`); this.refreshAgent(); this.showConfig();
      } else {
        this.add(`Unknown setting: ${item.id}`, 'warning'); this.showConfig();
      }
    } else if (type === 'remote') {
      this.panel = null; this.busy = true;
      try {
        let step = 0;
        await this.remote.command(`/remote ${item.action}`, (prompt, opts) => this.question(prompt, `Telegram · step ${++step} of 2`, opts || {}));
        this.refreshAgent();
      } finally { this.busy = false; }
    }
  }
  async question(prompt, title = 'Local input', { initial = '', maxLength = 16000, multiline = false, masked = false, toggle = null } = {}) {
    if (this.closed) throw new Error('Terminal closed');
    return new Promise((resolve, reject) => {
      this.panel = { type: 'question', title, prompt, value: initial, maxLength, multiline, masked, toggle, resolve, reject }; this.schedule();
    });
  }
  approve(proposal, { signal } = {}) {
    if (signal?.aborted || this.closed) return Promise.resolve(false);
    if (proposal.kind !== 'plan' && this.clean(proposal.command) !== proposal.command) {
      this.add('Command preview contained hidden controls or credentials; denied.', 'warning');
      return Promise.resolve(false);
    }
    const chip = ['mcp', undefined].includes(proposal.kind) ? this.activeTool : null;
    const scope = scopeFor({ ...proposal, kind: proposal.kind || 'shell' });
    // Remembered per-project rules (never ROOT, plan exit or registry changes; the
    // Telegram remote has its own gate and never reaches this code). The panel
    // opens synchronously, so the rule cache is in memory (runtime.rules).
    if (scope) {
      const rule = (this.runtime.rules || []).find(r => ruleMatches(r, { ...proposal, kind: proposal.kind || 'shell' }));
      if (rule) {
        if (chip) { chip.decision = 'rule'; chip.ruleLabel = `allowed · ${rule.label}`; this.touch(chip); }
        else this.add(`Allowed by project rule: ${rule.label}`, 'muted');
        return Promise.resolve(true);
      }
    }
    return new Promise(resolve => {
      let settled = false;
      const turn = this.turn;
      if (turn) turn.waitStart = Date.now();
      const finish = verdict => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        if (turn?.waitStart) { turn.waitMs += Date.now() - turn.waitStart; turn.waitStart = null; }
        if (this.panel?.resolve === finish) this.panel = null;
        const approved = verdict === true || verdict?.approved === true;
        if (verdict?.remember) {
          this.runtime.rules = [...(this.runtime.rules || []), verdict.remember];
          this.runtime.permissions.remember(this.config.workspace, verdict.remember).then(() => this.runtime.loadRules())
            .then(() => this.add(`Saved: don't ask again for ${verdict.remember.label} in this project (/permissions to review).`, 'muted'))
            .catch(e => this.add(`Could not save permission rule: ${e.message}`, 'warning'));
        }
        if (!chip) this.add(`${approved ? 'Approved' : 'Denied'} ${proposal.kind === 'plan' ? 'plan' : proposal.kind === 'registry' ? 'registry change' : proposal.root ? 'ROOT' : 'SHELL'}: ${proposal.kind === 'plan' ? 'ExitPlanMode' : proposal.command}`, 'muted');
        resolve(approved ? true : verdict?.feedback ? { feedback: verdict.feedback } : false); this.schedule();
      };
      const abort = () => finish(false);
      const timer = setTimeout(() => finish(false), 120000);
      signal?.addEventListener('abort', abort, { once: true });
      const kind = proposal.kind || 'shell';
      const title = proposal.title || (kind === 'mcp' ? 'Tool Permission' : kind === 'registry' ? 'MCP registry change' : proposal.root ? 'Execute as ROOT' : 'Execute Shell Command');
      const options = proposal.root ? [] : [
        { label: kind === 'plan' ? 'Yes, approve this plan' : 'Yes', value: 'yes' },
        ...(scope ? [{ label: `Yes, don't ask again for ${scope.label} in this project`, value: 'remember', scope }] : []),
        { label: kind === 'plan' ? 'No, or tell ST what to change…' : 'No, or tell ST what to do instead…', value: 'no', feedback: true }
      ];
      this.panel = { type: 'approval', title, subtitle: 'Review the entire preview before approving. Expires in 2 minutes.',
        proposal: { ...proposal, command: this.clean(proposal.command), reason: this.clean(proposal.reason || ''), detail: (proposal.detail || []).map(d => this.clean(d)) },
        options, selection: 0, feedback: '', value: '', resolve: finish, scroll: 0, expires: Date.now() + 120000 };
      this.schedule();
    });
  }
  async ask(text) {
    if (this.busy || this.closed) return;
    this.busy = true;
    await this.startupTask;
    if (this.closed) { this.busy = false; return; }
    if (!this.config.model) { this.busy = false; this.add('No model configured. Add and test your provider in /agents.', 'warning'); await this.runtime.showAgents(); return; }
    this.busy = true; this.active = new AbortController(); this.add(text, 'user'); this.lastStream = '';
    this.turn = { start: Date.now(), waitMs: 0, waitStart: null, tokens: 0, reasoning: '', thinkStart: null, seed: Math.floor(Math.random() * 12) };
    try {
      const result = await this.agent.ask(text, { signal: this.active.signal });
      this.closeThought();
      if (this.clean(this.lastStream) !== this.clean(result)) this.add(result, 'answer');
    } catch (e) { this.closeThought(); this.error(e); }
    finally {
      const turn = this.turn;
      // Closing line; time spent waiting on you at a permission prompt is excluded.
      if (turn) this.add('', 'worked', { ms: Date.now() - turn.start - turn.waitMs });
      if (this.runtime.plan.active) this.add('PLAN still read-only · commands stay blocked until you approve ExitPlanMode or type /plan off.', 'warning');
      try { await this.runtime.flush(); } catch (e) { this.error(e); }
      this.busy = false; this.active = null; this.status = null; this.turn = null; this.activeTool = null; this.schedule();
    }
  }
  showConfig() {
    this.panelOpen('config', 'Settings', [
      { id: 'Theme', description: this.settings.theme },
      { id: 'Default model', description: this.config.model || 'not set — choose with /model' },
      { id: 'Allow execution', description: this.config.allowExec ? 'ON · local opt-in' : 'off · recommended default' },
      { id: 'Allow root', description: this.config.allowRoot ? `ON · root:true via ${this.config.rootMethod}` : 'off · enable for su/sudo root commands' },
      { id: 'Mouse scroll', description: this.settings.mouseScroll === false ? 'off' : 'ON · wheel + touch drag' },
      { id: 'Scroll step', description: `${this.settings.scrollStep || 3} lines per wheel notch / Shift+arrow` },
      { id: 'Reasoning effort', description: `${this.settings.effort || 'auto'} · same as /effort` },
      { id: 'Approval mode', description: this.runtime.approvalMode === 'turbo' ? 'TURBO (default) · always allow local tools' : 'Ask every time' },
      { id: 'Owner instructions', description: this.config.defaultInstructions === false ? 'off · Enter to enable' : `ON · ${this.config.ownerInstructions?.trim() ? 'custom text' : 'built-in profile'} · Enter to toggle` },
      { id: 'Owner instructions text', description: this.config.ownerInstructions?.trim() ? `${this.config.ownerInstructions.trim().length} chars custom · Enter to edit (clear = built-in)` : 'built-in · Enter to edit/override' },
      { id: 'System prompt', description: this.config.systemPrompt?.trim() ? `${this.config.systemPrompt.trim().length} chars · Enter to edit` : 'not set · Enter to edit' },
      { id: 'System prompt file', description: this.config.systemPromptFile || 'not set · Enter to edit' }
    ], 'General · filter settings, then Enter to change');
    this.panel.placeholder = 'Search settings...';
  }
  showEffort() {
    const current = this.settings.effort || 'auto';
    this.panelOpen('effort', 'Reasoning effort', [
      { id: 'auto', description: 'Provider default (no reasoning_effort sent)', active: current === 'auto' },
      { id: 'low', description: 'Faster, shallower reasoning', active: current === 'low' },
      { id: 'medium', description: 'Balanced reasoning', active: current === 'medium' },
      { id: 'high', description: 'Deepest reasoning, slowest', active: current === 'high' }
    ], 'Sent as reasoning_effort when the provider supports it');
  }
  showThemes() {
    this.panelOpen('theme', 'Theme', [
      { id: 'dark', description: 'Dark ANSI surface' }, { id: 'light', description: 'Light ANSI surface' },
      { id: 'auto', description: 'Use your terminal palette (default)' }
    ], 'Saved locally · NO_COLOR disables color styling');
  }
  async showModels(query = '') {
    if (await this.runtime.providerModels()) { if (query && this.panel) this.panel.query = query; return; }
    this.panelController?.abort(); this.panelController = new AbortController();
    const controller = this.panelController;
    this.panelOpen('model', `Select model · ${this.config.model || 'not set'}`, [], 'Live from your provider /models · choosing saves your default');
    const panel = this.panel; panel.placeholder = 'Type to search models...'; panel.loading = true; if (query) panel.query = query;
    this.status = 'Loading models'; this.started = Date.now();
    // Do not await in the key handler: Esc must remain responsive during the fetch.
    this.modelsTask = this.modelLoader(this.config, { signal: controller.signal }).then(ids => {
      if (this.panel !== panel || controller.signal.aborted) return;
      let host = 'provider'; try { host = new URL(this.config.baseUrl).hostname; } catch { /* keep generic */ }
      panel.items = [{ header: true, id: host, description: `${ids.length} models` }, ...ids.map(id => ({ id, description: id.includes('/') ? id.split('/')[0] : host, active: id === this.config.model }))];
      panel.loading = false;
    }).catch(e => {
      if (!controller.signal.aborted) { if (this.panel === panel) this.panel = null; this.error(e); }
    }).finally(() => { if (this.panelController === controller) { this.status = null; this.schedule(); } });
  }
  helpText() {
    const aliases = Object.entries(COMMAND_ALIASES).map(([a, c]) => `${a} = ${c}`).join(' · ');
    return `Keyboard
${KEYBINDINGS.map(([k, v]) => `${k} — ${v}`).join('\n')}

Permission panel (Ask mode): Yes · Yes, don't ask again (project rule, when offered) · No, or type what ST should do instead.
↑/↓/Tab or the option number, then Enter; y selects Yes, n or Esc denies. ROOT: type ROOT then Enter (never remembered).
Turbo (default): local tool calls always allowed; execution and root remain separate opt-ins in /settings. Plan exit always asks.
Bracketed paste never submits or approves. Sessions autosave committed messages.

Commands (one canonical name each; aliases work typed in full but stay out of the palette)
${COMMANDS.map(x => `${x.id}  ${x.description}`).join('\n')}
Aliases: ${aliases}

Media subcommands remain available outside the TUI: image, voice, speak. One-line MCP add outside: st-cli mcp add <name> <url | -- command>.`;
  }
  async command(value) {
    const [rawName, ...args] = value.trim().split(/\s+/);
    const name = resolveCommand(rawName);
    const usage = text => this.add(`Usage: ${text}`, 'warning');
    // Commands that take no argument must not silently ignore one
    // (the old /exit foo quit, /reset foo wiped context).
    const noArgs = ['/exit', '/settings', '/agents', '/mcp', '/permissions', '/status', '/doctor', '/reset', '/compact', '/diff', '/help'];
    if (noArgs.includes(name) && args.length) { usage(`${name} (no arguments)`); this.schedule(); return; }
    try {
      if (name === '/exit') { await this.close(); return; }
      else if (name === '/help') this.add(this.helpText(), 'muted');
      else if (name === '/model') await this.showModels(args.join(' '));
      else if (name === '/settings') this.showConfig();
      else if (name === '/agents') await this.runtime.showAgents();
      else if (name === '/mcp') await this.runtime.showMcp();
      else if (name === '/permissions') await this.runtime.showPermissions();
      else if (name === '/skill') {
        const skills = this.agent.listSkills();
        if (!args.length) {
          if (!skills.length) this.add('No skills found. Add a SKILL.md folder under .st/skills in the workspace, or under skills in the config directory.');
          else this.add(`Skills (${skills.length})\n${skills.map(s => `${s.name} — ${s.description}`).join('\n')}\n/skill <name> loads one as a system note for your next turn; the agent can also call load_skill itself.`, 'heading');
        } else {
          const found = this.agent.skillBody(args.join(' '));
          if (!found) this.add(`Unknown skill: ${args.join(' ')}. Available: ${skills.map(s => s.name).join(', ') || '(none)'}`, 'warning');
          else { this.agent.addNote(`[Skill: ${found.name}]\n${found.body}`); this.add(`Skill loaded for the next turn: ${found.name}`, 'heading'); }
        }
      }
      else if (name === '/resume') await this.runtime.showSessions(args.join(' '));
      else if (name === '/export') await this.runtime.export(args.join(' ') || undefined);
      else if (name === '/diff') this.add(await gitDiffSummary(this.config.workspace), 'muted');
      else if (name === '/files') this.add(await listFiles(this.config.workspace, args.join(' ')), 'muted');
      else if (name === '/search') this.add(searchEntries(this.entries, args.join(' ')), 'muted');
      else if (name === '/compact') {
        const { messages, removed } = compactMessages(this.agent.messages);
        if (!removed) this.add('Nothing to compact yet; the context is already short.', 'muted');
        else {
          this.agent.messages = messages;
          await this.runtime.flush();
          this.add(`Context compacted: ${removed} earlier message(s) trimmed, recent turns kept.`, 'heading');
        }
      }
      else if (name === '/effort') {
        const level = (args[0] || '').toLowerCase();
        if (!args.length) this.showEffort();
        else if (args.length === 1 && ['auto', 'low', 'medium', 'high'].includes(level))
          this.add(`Reasoning effort: ${level}. ${this.settings.save({ effort: level })}`);
        else usage('/effort auto|low|medium|high (no argument opens the picker)');
      }
      else if (name === '/fav') {
        const favs = this.settings.favouriteModels || this.config.favouriteModels || [];
        const save = list => this.settings.save({ favouriteModels: list });
        if (!args.length) {
          this.add(favs.length
            ? `Favourite models (${favs.length})\n${favs.map(m => `${m === this.config.model ? '✔ ' : '  '}${m}`).join('\n')}\n/fav <model> switches · /fav add [model] · /fav remove <model>`
            : `No favourite models yet. /fav add saves the current model (${this.config.model || 'not set'}); /fav add <model> saves another.`, 'heading');
        } else if (args[0] === 'add') {
          const model = args.slice(1).join(' ') || this.config.model;
          if (!model) this.add('No model to favourite; pick one in /model first.', 'warning');
          else if (favs.includes(model)) this.add(`Already a favourite: ${model}`, 'muted');
          else if (favs.length >= 50) this.add('Favourite list is full (50). Remove one with /fav remove <model>.', 'warning');
          else this.add(`Favourite added: ${model}. ${save([...favs, model])}`);
        } else if (args[0] === 'remove' || args[0] === 'rm') {
          const model = args.slice(1).join(' ');
          if (!model || !favs.includes(model)) usage('/fav remove <model> (must be a current favourite)');
          else this.add(`Favourite removed: ${model}. ${save(favs.filter(m => m !== model))}`);
        } else {
          const model = args.join(' ');
          if (!favs.includes(model)) this.add(`Not a favourite: ${model}. Favourites: ${favs.join(', ') || '(none)'} · /fav add ${model} saves it.`, 'warning');
          else { this.add(`Model: ${model}. ${this.settings.save({ model })}`); this.refreshAgent(); }
        }
      }
      else if (name === '/plan') {
        if (['off', 'exit', 'cancel', 'stop'].includes((args[0] || '').toLowerCase())) {
          const was = this.runtime.plan.active; this.runtime.plan.reset();
          this.add(was ? 'PLAN off · read-only lifted locally. Commands follow your execution/approval settings again.' : 'Plan mode was not active.', 'heading');
        } else if (!args.length && this.runtime.plan.active) {
          this.add('PLAN · read-only is active. /plan off exits locally anytime; or ask for a plan and approve ExitPlanMode.', 'heading');
        } else {
          this.runtime.plan.enter(args.join(' ')); this.add('PLAN · read-only. ExitPlanMode requires your approval, even in Turbo. /plan off exits locally anytime.', 'heading');
          if (args.length) this.turnTask = this.ask(args.join(' '));
        }
      } else if (name === '/status') {
        let rules = [];
        try { rules = await this.runtime.loadRules(); } catch { /* shown as none */ }
        const env = this.config.envOverrides || [];
        const ctx = contextStats(this.agent.messages);
        const fallbacks = (this.config.fallbacks || []).map(f => `${f.name || 'provider'}/${f.model}`).join(', ');
        this.add(`Model: ${this.config.model || '(not set)'}${this.providerLabel ? ` · ${this.providerLabel}` : ''}${env.length ? ` · env override (${env.join(', ')})` : ''}\nFallback providers: ${fallbacks || 'none (add more in /agents)'}\nContext: ${ctx.messages} messages · ${ctx.chars} chars · ~${ctx.approxTokens} tokens (estimate; /compact trims older turns)\nWorkspace: ${this.config.workspace}\nExecution: ${this.config.allowExec ? 'ON' : 'off'} · Root: ${this.config.allowRoot ? `ON (${this.config.rootMethod})` : 'off (/settings > Allow root)'}\nApproval: ${this.runtime.approvalMode} · Effort: ${this.settings.effort || 'auto'} · Theme: ${this.settings.theme}\nProject rules: ${rules.length ? rules.map(r => r.label).join(', ') : 'none'} (/permissions)\nPlan: ${this.runtime.plan.active ? 'read-only' : 'off'}\nSession: ${this.runtime.current?.name || '(not started)'}\nMCP: ${this.runtime.clients.size} discovered; ${this.runtime.tools().length} tools`, 'heading');
      } else if (name === '/new') {
        const sessionName = args.join(' ') || await this.question('Name your new session. The previous conversation is saved and retained.', 'New session');
        if (sessionName.trim()) await this.runtime.fresh(sessionName.trim());
        else this.add('New session cancelled (no name).', 'muted');
      }
      else if (name === '/theme') {
        const theme = (args[0] || '').toLowerCase();
        if (!args.length) this.showThemes();
        else if (args.length === 1 && ['dark', 'light', 'auto'].includes(theme)) this.add(`Theme: ${theme}. ${this.settings.save({ theme })}`);
        else usage('/theme dark|light|auto (no argument opens the picker)');
      } else if (name === '/reset') {
        await this.runtime.flush(); this.runtime.plan.reset();
        this.entries = []; this.scroll = 0;
        this.agent.messages = this.agent.messages.slice(0, 1);
        this.changed();
        this.add('Screen and model context cleared. Saved session retained (/resume).', 'muted');
      } else if (name === '/doctor') {
        this.add(`Local checks\nConfig: ${this.settings.path || configPath()}\nEndpoint: ${this.config.baseUrl}\nModel: ${this.config.model || '(not set)'}\nEnvironment overrides: ${(this.config.envOverrides || []).join(', ') || 'none'}\nWorkspace: ${this.config.workspace}\nExecution: ${this.config.allowExec ? `ON; ${this.runtime.approvalMode === 'turbo' ? 'TURBO' : 'Ask every time'}` : 'off'}\nRoot helper: ${this.config.allowRoot ? this.config.rootMethod : 'off'}\nTelegram token: ${this.config.telegram?.token ? 'set' : 'not set'}\nAllowed IDs: ${(this.config.telegram?.allowedUserIds || []).join(', ') || '(none)'}\nNode: ${process.version} · ${process.platform}\n${process.getuid?.() === 0 ? 'WARNING: running as root. Restart as a normal user. ' : ''}No live API, Telegram or root connection tested.`);
      } else if (name === '/remote') {
        if (args.length) {
          this.busy = true;
          try { let step = 0; await this.remote.command(`/remote ${args.join(' ')}`, (prompt, opts) => this.question(prompt, `Telegram · step ${++step} of 2`, opts || {})); this.refreshAgent(); }
          finally { this.busy = false; }
        } else this.panelOpen('remote', 'Remote control · Telegram', [
          { id: '1. Setup', description: 'Local wizard · never enter tokens in chat', action: 'setup' },
          { id: '2. Status', description: 'Bridge, allowlist and permissions', action: 'status' },
          { id: '3. Start', description: 'Start private Telegram polling here', action: 'on' },
          { id: '4. Stop', description: 'Stop this terminal bridge only', action: 'off' }
        ], 'Press 1-4 or ↑↓ + Enter · type to search');
      } else {
        const known = [...COMMANDS.map(x => x.id), ...Object.keys(COMMAND_ALIASES)];
        const near = known.find(id => id.startsWith(name) || name.startsWith(id));
        this.add(`Unknown command: ${rawName}.${near ? ` Did you mean ${near}?` : ''} Type / for available commands.`, 'warning');
      }
    } catch (e) {
      // A failed command (bad path, busy config, provider error) is a
      // transcript warning, never a crashed key handler or stuck panel.
      if (this.panel) this.panel.loading = false;
      this.error(e);
    }
    this.schedule();
  }
}
export async function startTui(config, options) { return new TuiApp(config, options).run(); }
