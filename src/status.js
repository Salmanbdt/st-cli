// A single low-frequency timer, no subprocesses, no color dependency.
// Activity indication only: never expose or fabricate internal reasoning.
export class Status {
  constructor({ stream = process.stderr, env = process.env, now = Date.now } = {}) {
    this.stream = stream; this.now = now;
    this.animated = !!stream.isTTY && env.TERM !== 'dumb' && !env.NO_COLOR && !env.CI;
    this.frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
    this.timer = null;
  }
  set(label) {
    this.stop();
    if (!label) return;
    if (!this.animated) { this.stream.write(`[${label}]\n`); return; }
    let index = 0;
    const start = this.now();
    const render = () => this.stream.write(`\r\x1b[2K ${this.frames[index++ % this.frames.length]}  ${label}  ·  ${Math.floor((this.now() - start) / 1000)}s`);
    render();
    this.timer = setInterval(render, 100);
    this.timer.unref?.();
  }
  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; this.stream.write('\r\x1b[2K'); }
  }
}
