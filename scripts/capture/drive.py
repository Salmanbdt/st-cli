"""Dev-only real-PTY screen capture driver for ST-CLI (not shipped in the runtime).
Spawns `node bin/st-cli.js` in a pseudo-terminal, sends keys, renders the screen
with a tiny built-in row emulator (ST redraws whole rows: CUP + row + EL) and writes
<name>.screen.txt (text), <name>.ansi (raw PTY bytes) and <name>.html (colours).
Zero dependencies. Run: python3 scripts/capture/drive.py <outdir>"""
import os, pty, sys, time, fcntl, termios, struct, select, json, shutil, subprocess, signal, html, tempfile, re, codecs

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else 'captures')
PORT = 18555
os.makedirs(OUT, exist_ok=True)
CTRL_J, ENTER, ESC, DOWN, UP = '\n', '\r', '\x1b', '\x1b[B', '\x1b[A'
CTRL_T, CTRL_O = '\x14', '\x0f'

class Session:
    def __init__(self, env, cols=100, rows=40, cwd=None):
        self.cols, self.rows = cols, rows
        self.screen = RowScreen(rows); self.decoder = codecs.getincrementaldecoder('utf-8')('replace')
        self.raw = b''
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(cwd or ROOT)
            os.execve(shutil.which('node'), ['node', os.path.join(ROOT, 'bin/st-cli.js')], env)
        self.pid, self.fd = pid, fd
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
        os.kill(pid, signal.SIGWINCH)
        self.pump(1.2)
    def pump(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.05)
            if r:
                try: data = os.read(self.fd, 65536)
                except OSError: return
                self.raw += data; self.screen.feed(self.decoder.decode(data))
    def send(self, keys, wait=0.25):
        for k in ([keys] if isinstance(keys, str) else keys):
            os.write(self.fd, k.encode()); self.pump(0.06)
        self.pump(wait)
    def type(self, text, wait=0.2):
        for ch in text: os.write(self.fd, ch.encode()); self.pump(0.01)
        self.pump(wait)
    def text(self):
        return '\n'.join(''.join(t for t, _ in row).rstrip() for row in self.screen.rows)
    def wait_for(self, needle, timeout=15):
        end = time.time() + timeout
        while time.time() < end:
            self.pump(0.1)
            if needle in self.text(): return True
        print(f'  ! timeout waiting for {needle!r}'); return False
    def snap(self, name, note=''):
        body = self.text()
        with open(os.path.join(OUT, name + '.screen.txt'), 'w') as f:
            f.write(f'# {name} · real PTY {self.cols}x{self.rows} · {note}\n' + '-' * self.cols + '\n' + body + '\n' + '-' * self.cols + '\n')
        with open(os.path.join(OUT, name + '.ansi'), 'wb') as f: f.write(self.raw)
        with open(os.path.join(OUT, name + '.html'), 'w') as f: f.write(to_html(self.screen, name))
        print('  captured', name)
    def close(self):
        try: os.kill(self.pid, signal.SIGTERM)
        except ProcessLookupError: pass
        self.pump(0.5)
        try: os.waitpid(self.pid, 0)
        except ChildProcessError: pass

SEQ = re.compile(r'\x1b\[([?>=<]?)([0-9;:]*)([@-~])|\x1b[^\[]')
class RowScreen:
    """Rows of (text, style) segments; style tracks SGR fg/bg/bold/italic/underline/reverse."""
    def __init__(self, rows):
        self.n = rows; self.rows = [[] for _ in range(rows)]; self.row = 0; self.style = {}; self.pending = ''; self.fresh = False
    def feed(self, text):
        text = self.pending + text; self.pending = ''
        pos = 0
        for m in SEQ.finditer(text):
            self.put(text[pos:m.start()]); pos = m.end()
            if m.group(0).startswith('\x1b[') and m.group(1) == '':
                params, final = m.group(2), m.group(3)
                if final == 'H':
                    r = int((params.split(';')[0] or 1)); self.row = max(0, min(self.n - 1, r - 1)); self.fresh = True
                elif final == 'K' and self.fresh: self.rows[self.row] = []; self.fresh = False
                elif final == 'J' and params == '2': self.rows = [[] for _ in range(self.n)]
                elif final == 'm': self.sgr(params)
        rest = text[pos:]
        i = rest.find('\x1b')
        if i >= 0: self.pending = rest[i:]; rest = rest[:i]
        self.put(rest)
    def put(self, t):
        if not t: return
        if self.fresh: self.rows[self.row] = []; self.fresh = False
        self.rows[self.row].append((t, dict(self.style)))
    def sgr(self, params):
        parts = [int(x or 0) for x in re.split('[;:]', params)] if params else [0]
        i = 0
        while i < len(parts):
            p = parts[i]
            if p == 0: self.style = {}
            elif p == 1: self.style['bold'] = True
            elif p == 3: self.style['italic'] = True
            elif p == 4: self.style['underline'] = True
            elif p == 7: self.style['reverse'] = True
            elif p in (38, 48):
                key = 'fg' if p == 38 else 'bg'
                if parts[i + 1] == 2: self.style[key] = '#%02x%02x%02x' % tuple(parts[i + 2:i + 5]); i += 4
                elif parts[i + 1] == 5: self.style[key] = xterm(parts[i + 2]); i += 2
            elif p in (39, 49): self.style.pop('fg' if p == 39 else 'bg', None)
            elif 30 <= p <= 37 or 90 <= p <= 97: self.style['fg'] = ANSI[(p - 30) if p < 90 else (p - 82)]
            elif 40 <= p <= 47 or 100 <= p <= 107: self.style['bg'] = ANSI[(p - 40) if p < 100 else (p - 92)]
            i += 1
ANSI = ['#000000', '#cd3131', '#0dbc79', '#e5e510', '#2472c8', '#bc3fbc', '#11a8cd', '#e5e5e5', '#666666', '#f14c4c', '#23d18b', '#f5f543', '#3b8eea', '#d670d6', '#29b8db', '#ffffff']
def xterm(n):
    if n < 16: return ANSI[n]
    if n >= 232: v = 8 + (n - 232) * 10; return '#%02x%02x%02x' % (v, v, v)
    n -= 16; steps = [0, 95, 135, 175, 215, 255]
    return '#%02x%02x%02x' % (steps[n // 36], steps[(n // 6) % 6], steps[n % 6])
def to_html(screen, title):
    rows = []
    for row in screen.rows:
        out = []
        for t, st in row:
            fg, bg = st.get('fg', '#e6e6e6'), st.get('bg')
            if st.get('reverse'): fg, bg = (bg or '#14161a'), fg
            style = f'color:{fg};' + (f'background:{bg};' if bg else '') + ('font-weight:bold;' if st.get('bold') else '') + ('font-style:italic;' if st.get('italic') else '') + ('text-decoration:underline;' if st.get('underline') else '')
            out.append(f'<span style="{style}">{html.escape(t)}</span>')
        rows.append(''.join(out))
    return f'<!doctype html><meta charset="utf-8"><title>{title}</title><body style="background:#14161a;margin:16px"><pre style="font:14px/1.3 \'DejaVu Sans Mono\',\'Noto Sans Bengali\',monospace;color:#e6e6e6">' + '\n'.join(rows) + '</pre>'

def env_for(home, extra=None, config=True):
    env = {'PATH': os.environ['PATH'], 'HOME': home, 'TERM': 'xterm-256color', 'COLORTERM': 'truecolor', 'LANG': 'C.UTF-8',
           'ST_CLI_CONFIG': os.path.join(home, '.config/st-cli/config.json'), 'ST_CLI_HOME': os.path.join(home, '.st-cli')}
    env.update(extra or {}); return env

def write_config(home, workspace, allow_exec=True, mcp=False):
    os.makedirs(os.path.join(home, '.config/st-cli'), mode=0o700, exist_ok=True)
    provider = {'id': 'p-mega', 'name': 'Mega', 'baseUrl': f'http://127.0.0.1:{PORT}/v1', 'apiKey': 'fake-mega-key', 'model': 'deepseek-v4.1-flash'}
    second = {'id': 'p-local', 'name': 'Local', 'baseUrl': f'http://127.0.0.1:{PORT}/v1', 'apiKey': 'fake-mega-key', 'model': 'qwen3-coder-plus'}
    cfg = {'workspace': workspace, 'allowExec': allow_exec, 'stCliProviders': {'version': 1, 'activeProviderId': 'p-mega', 'providers': [provider, second]}}
    path = os.path.join(home, '.config/st-cli/config.json')
    with open(path, 'w') as f: json.dump(cfg, f)
    os.chmod(path, 0o600)
    if mcp:
        d = os.path.join(home, '.st-cli'); os.makedirs(d, mode=0o700, exist_ok=True); os.chmod(d, 0o700)
        reg = {'version': 1, 'servers': {'amartools': {'transport': 'http', 'url': f'http://127.0.0.1:{PORT}/mcp', 'enabled': True},
                                          'bare': {'transport': 'http', 'url': f'http://127.0.0.1:{PORT}', 'enabled': True}}}
        p = os.path.join(d, 'mcp.json')
        with open(p, 'w') as f: json.dump(reg, f)
        os.chmod(p, 0o600)

def workspace_dir(base):
    ws = os.path.join(base, 'workspace'); os.makedirs(os.path.join(ws, 'src'), exist_ok=True); os.makedirs(os.path.join(ws, 'docs'), exist_ok=True)
    for name, text in [('package.json', '{"name":"demo"}\n'), ('config.json', '{}\n'), ('README.md', '# demo\n' * 40), ('notes.txt', 'x' * 3000), ('run.sh', 'echo hi\n')]:
        with open(os.path.join(ws, name), 'w') as f: f.write(text)
    return ws

def main():
    server = subprocess.Popen(['node', os.path.join(ROOT, 'scripts/capture/fake-provider.mjs'), str(PORT)], stdout=subprocess.PIPE)
    server.stdout.readline()
    try:
        # 1. Fresh HOME, no config at all → opens straight into chat + /agents; then the wizard.
        home = tempfile.mkdtemp(prefix='st13-fresh-')
        s = Session(env_for(home), cols=100, rows=40, cwd=home)
        s.wait_for('Add provider'); s.snap('01-first-run-fresh-home', 'no config file, no env vars')
        s.send(ENTER); s.type('Mega'); s.snap('02a-agents-wizard-step1', '/agents wizard · step 1 name')
        s.send(ENTER); s.type(f'http://127.0.0.1:{PORT}/v1'); s.snap('02b-agents-wizard-step2', 'step 2 base URL')
        s.send(ENTER); s.type('fake-mega-key'); s.snap('02c-agents-wizard-step3-key', 'step 3 key is masked')
        s.send(ENTER, 1.0); s.snap('02d-agents-wizard-step4-model', 'step 4 model')
        s.send(ENTER, 0.5); s.snap('02e-agents-live-model-list', 'live models from GET /models')
        s.send(ENTER, 0.5); s.snap('02f-agents-wizard-step5-test', 'step 5 TEST')
        s.send(ENTER, 1.5); s.snap('02g-agents-wizard-step6-save', 'TEST passed → step 6 save')
        s.send(ENTER, 1.0); s.snap('02h-agents-saved', 'provider saved and active')
        s.close()

        # 2. Configured provider, exec on, ask mode.
        base = tempfile.mkdtemp(prefix='st13-run-'); home = os.path.join(base, 'home'); os.makedirs(home)
        ws = workspace_dir(base); write_config(home, ws)
        s = Session(env_for(home), cols=100, rows=40, cwd=ws)
        s.wait_for('Ready'); s.snap('03-home-empty-chat', 'box right under the banner')
        s.type('/mo'); s.snap('03b-slash-palette', 'palette opens under the input box, live filter'); s.send(ESC, 0.3)
        s.type('List the files in the current directory, count how many are JSON files, and tell me the total size of the directory.')
        s.snap('04a-typed-prompt', 'multi-line framed input box')
        s.send(CTRL_J); s.wait_for('Execute Shell Command'); s.pump(0.3)
        s.snap('04b-permission-panel', '3-option panel, adaptive scope')
        s.send('1'); s.send(ENTER); s.wait_for('Worked for', 20); s.pump(0.3)
        s.snap('04c-shell-task-exchange', 'chip, collapsed output, markdown answer, Worked line')
        s.send(CTRL_O, 0.4); s.snap('04d-ctrl-o-expanded', 'ctrl+o expands tool output'); s.send(CTRL_O, 0.2)
        # Permission remember + redirect.
        s.type("What is the latest command-code version on npm?"); s.send(CTRL_J); s.wait_for('Execute Shell Command')
        s.send('2'); s.pump(0.2); s.snap('05a-permission-dont-ask-again', 'option 2: `npm` commands in this project')
        s.send(ENTER); s.wait_for('1.94.0', 20); s.pump(0.5)
        s.type("Check npm again for command-code"); s.send(CTRL_J); s.wait_for('Worked for', 20); s.pump(0.5)
        s.snap('05b-remembered-rule-no-prompt', 'second npm command ran with no prompt (project rule)')
        s.send(CTRL_J)  # nothing
        s.type('/clear'); s.send(ENTER, 0.4); s.type('Layout session'); s.send(ENTER, 0.6)
        # Thinking + table.
        s.type('Design two folder layouts for my video projects and compare them in a table.'); s.send(CTRL_J, 1.2)
        s.snap('06a-working-line', 'glyph + verb + elapsed + ↓ tokens under the transcript')
        s.send(CTRL_T, 0.8); s.snap('06b-ctrl-t-raw-thinking', 'ctrl+t raw thinking view (provider streamed reasoning)')
        s.wait_for('Worked for', 25); s.pump(0.4)
        s.snap('06c-markdown-table-answer', 'headings, bold, bordered table with Bengali, code tint')
        s.send(CTRL_T, 0.3)
        # Redirect option 3.
        s.type('List the files again please'); s.send(CTRL_J); s.wait_for('Execute Shell Command')
        s.send('3'); s.type('use ls -1 only, no du'); s.snap('07a-permission-redirect', 'option 3: tell ST what to do instead')
        s.send(ENTER); s.wait_for('Worked for', 20); s.pump(0.3); s.snap('07b-redirect-result', 'denied chip carries your instruction back to the model')
        # /model grouped picker.
        s.type('/model'); s.send(ENTER, 1.2); s.snap('08-model-picker-grouped', 'search-first, grouped by provider, active ticked')
        s.type('qwen', 0.3); s.snap('08b-model-picker-search', 'search filters across providers'); s.send(ESC)
        s.type('/help'); s.send(ENTER, 0.4); s.snap('09-help', '/help')
        s.close()

        # 3. MCP over HTTP: one good server, one bare URL (404).
        base = tempfile.mkdtemp(prefix='st13-mcp-'); home = os.path.join(base, 'home'); os.makedirs(home)
        ws = workspace_dir(base); write_config(home, ws, mcp=True)
        s = Session(env_for(home), cols=100, rows=40, cwd=ws)
        s.wait_for('Ready'); s.pump(1.5)
        s.type('/mcp'); s.send(ENTER, 0.6); s.snap('10a-mcp-list', '✔ connected · N tools / ✘ failed (404)')
        s.send(UP, 0.2); s.send(ENTER, 0.3); s.snap('10b-mcp-add-step1', 'add: one plain line, command or URL')
        s.type('npx -y @playwright/mcp@latest'); s.send(ENTER, 0.3); s.snap('10c-mcp-add-step2-name', 'name suggested from the command')
        s.send(ENTER, 0.3); s.snap('10d-mcp-add-step3-confirm', 'one-line summary, no JSON fields'); s.send(ESC); s.send(ESC); s.send(ESC)
        s.type('Fetch https://example.com and tell me its title'); s.send(CTRL_J); s.wait_for('Tool Permission')
        s.pump(0.3); s.snap('11a-mcp-tool-permission', 'Tool Permission panel for an MCP tool')
        s.send(ENTER); s.wait_for('Worked for', 20); s.pump(0.3); s.snap('11b-mcp-chip', 'MCP chip [server: tool], collapsed output')
        s.close()

        # 4. Env override visible + 401 names the cause.
        s = Session(env_for(home, {'OPENAI_API_KEY': 'sandbox-injected-key'}), cols=100, rows=40, cwd=ws)
        s.wait_for('Ready'); s.pump(0.5)
        s.type('hello'); s.send(CTRL_J); s.wait_for('Likely cause', 15); s.pump(0.3)
        s.snap('12-env-override-401', 'status line shows env override; 401 names OPENAI_API_KEY')
        s.close()

        # 5. Phone-sized screen (Termux-like 60x30) and ASCII/NO_COLOR fallback.
        s = Session(env_for(home), cols=60, rows=30, cwd=ws)
        s.wait_for('Ready'); s.type('Show me a table of two layouts'); s.send(CTRL_J); s.wait_for('Worked for', 25); s.pump(0.3)
        s.snap('13-phone-60x30-table', 'narrow screen: table cells wrap inside borders')
        s.close()
        s = Session(env_for(home, {'NO_COLOR': '1', 'ST_CLI_ASCII': '1'}), cols=80, rows=30, cwd=ws)
        s.wait_for('Ready'); s.type('List the files in the current directory, count how many are JSON files, and tell me the total size of the directory.'); s.send(CTRL_J); s.wait_for('Execute Shell Command')
        s.snap('14-ascii-no-color-permission', 'ST_CLI_ASCII=1 NO_COLOR=1')
        s.send(ESC, 0.3); s.close()
    finally:
        server.terminate()

if __name__ == '__main__':
    main()
