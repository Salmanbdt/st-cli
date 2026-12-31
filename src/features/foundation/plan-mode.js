// Defense-in-depth policy for the eventual Agent dispatcher. Prompt text alone is not a boundary.
function deepFreeze(value) {
  if (value && typeof value === 'object') { for (const v of Object.values(value)) deepFreeze(v); Object.freeze(value); }
  return value;
}
export const exitPlanModeTool = deepFreeze({
  type: 'function',
  function: {
    name: 'ExitPlanMode',
    description: 'Present the final concise plan for local human approval before any commands or MCP tools may run.',
    parameters: {
      type: 'object',
      properties: { plan: { type: 'string', minLength: 1, maxLength: 16000 } },
      required: ['plan'],
      additionalProperties: false
    }
  }
});
const planInstruction = 'PLAN MODE: produce a concise implementation plan only. Do not run commands, modify files, or call MCP tools. When the plan is ready, call ExitPlanMode with that plan. Only explicit local human approval leaves plan mode; approval does not itself approve any command or MCP tool.';
export class PlanMode {
  #active = false;
  #task = '';
  #epoch = 0;
  #pending = false;
  #cancelPending = null;
  constructor({ approvalTimeoutMs = 120000 } = {}) {
    if (!Number.isInteger(approvalTimeoutMs) || approvalTimeoutMs < 1 || approvalTimeoutMs > 300000) throw new Error('Invalid plan approval timeout');
    this.approvalTimeoutMs = approvalTimeoutMs;
  }
  get active() { return this.#active; }
  get task() { return this.#task; }
  get pending() { return this.#pending; }
  enter(task = '') {
    if (typeof task !== 'string' || task.length > 16000) throw new Error('Plan task must contain at most 16000 characters');
    this.#cancelPending?.abort();
    this.#active = true; this.#task = task.trim(); this.#epoch++;
    return this.snapshot();
  }
  // Starting or resuming a session never inherits an unapproved exit from an older session.
  reset() { this.#cancelPending?.abort(); this.#epoch++; this.#active = false; this.#task = ''; }
  snapshot() { return Object.freeze({ active: this.#active, task: this.#task, pending: this.#pending }); }
  instruction() { return this.#active ? planInstruction : ''; }
  tools(normalTools = []) {
    if (!Array.isArray(normalTools)) throw new Error('Tool definitions must be an array');
    // Return a copy so a provider adapter cannot mutate the shared tool schema.
    return this.#active ? [structuredClone(exitPlanModeTool)] : normalTools.slice();
  }
  denial(toolName) {
    // Recheck at the actual dispatch site, including calls not advertised to the model.
    return this.#active && toolName !== 'ExitPlanMode'
      ? 'Plan mode is read-only. Commands and MCP tools are blocked until ExitPlanMode is approved locally.'
      : null;
  }
  async requestExit(args, { approve, remote = false, signal } = {}) {
    if (!this.#active) return { denied: 'Not in plan mode' };
    if (remote) return { denied: 'ExitPlanMode approval is local only' };
    if (this.#pending) return { denied: 'Plan approval already pending' };
    if (!args || Array.isArray(args) || Object.keys(args).some(k => k !== 'plan') || typeof args.plan !== 'string' || !args.plan.trim() || args.plan.length > 16000)
      return { denied: 'ExitPlanMode requires a nonempty plan of at most 16000 characters' };
    if (typeof approve !== 'function') return { denied: 'Local human approval is required' };
    const epoch = this.#epoch;
    const controller = new AbortController();
    this.#cancelPending = controller;
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let timer, abortListener;
    this.#pending = true;
    try {
      combined.throwIfAborted();
      const cancelled = new Promise((_, reject) => {
        abortListener = () => reject(new Error('Plan approval cancelled or expired'));
        combined.addEventListener('abort', abortListener, { once: true });
        timer = setTimeout(() => controller.abort(), this.approvalTimeoutMs);
      });
      // The callback renders a normal blocking in-TUI approval with safe()/redaction.
      const accepted = await Promise.race([
        Promise.resolve().then(() => { combined.throwIfAborted(); return approve(Object.freeze({ kind: 'ExitPlanMode', plan: args.plan }), { signal: combined }); }),
        cancelled
      ]);
      combined.throwIfAborted();
      if (epoch !== this.#epoch || !this.#active) return { denied: 'Plan changed while approval was pending' };
      if (accepted !== true) return { denied: 'Human declined the plan' };
      this.#active = false; this.#task = ''; this.#epoch++;
      return { approved: true, message: 'Plan approved. Commands and MCP calls still require their own approval and execution policy checks.' };
    } catch {
      // Never surface callback exception strings, which may contain secret values.
      return { denied: 'Plan approval cancelled, expired or failed' };
    } finally {
      clearTimeout(timer);
      if (abortListener) combined.removeEventListener('abort', abortListener);
      controller.abort();
      this.#cancelPending = null;
      this.#pending = false;
    }
  }
}
