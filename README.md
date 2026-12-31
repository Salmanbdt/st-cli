# ST-CLI v1.3.1

Personal, self-hosted terminal AI agent. **Your OpenAI-compatible endpoint, your
models, no ST-CLI account or subscription.** Provider credentials and costs are
yours. Package: `@amartools/st-cli`; commands: `st-cli` and `st`.
Node.js **22+**, ESM, zero external runtime dependencies.

## Start — no config or model required

Unzip, enter the `st-cli` folder, and run:

```sh
node bin/st-cli.js
```

The full-screen TUI opens directly, including on a completely fresh HOME.
Set up your first provider in **`/agents`**, not an external first-run wizard:
a step-by-step wizard, one question per screen: name → Base URL (API version
root such as `https://example.com/v1`) → API key (masked; Enter skips for a keyless
local server) → model (live list, or type an id) → **TEST** → **Save**. Esc goes
back one step. Test makes a real GET `/models` and a tiny chat completion, and can
incur a small provider charge. Editing any field invalidates a successful test.
Save is unavailable until the exact current draft passes. Multiple providers
are supported; activate/edit from `/agents`, or switch using `/model`.

Optional install from this source directory:

```sh
npm install -g .
st-cli
st
```

Use a user-writable npm prefix if the global directory is not writable.
`st` is explicitly included at the owner's request; it may clash with an existing
`st` command (for example the suckless terminal). Check `command -v st` / `Get-Command st`.
This source package is not a claim that the npm registry version was published.

### Termux, Linux, WSL, PowerShell

Termux: use a maintained Termux release, `pkg install nodejs-lts`, confirm
`node --version` is 22+, unzip and run the command above. Linux/VM/AWS: install
Node 22+, unpack and run as your usual OS user. WSL uses the Linux path.
Windows Terminal/PowerShell/CMD: install Node 22+, unzip and run
`node bin/st-cli.js`; the installed commands use npm's normal Windows shims.

Native Windows **TUI/chat, provider/session storage and stdio MCP are implemented
but untested on a real Windows machine**. MCP uses the trusted OS taskkill.exe
path; storage tries OS icacls/ACL verification. If ACL tightening/verification
fails, saving continues under your user profile and a visible permission-warning
line is shown. Native Windows shell/root execution remains unsupported; use WSL
for POSIX shell commands. Physical Termux/Android and WSL were not device-tested.

## What changed in v1.3.1

- **Your own system instructions.** New config keys `systemPrompt` (text) and
  `systemPromptFile` (path) are appended to the built-in system prompt on every
  turn, and a workspace `AGENTS.md` (or `.st/instructions.md`) is loaded
  automatically. All three are editable from inside the TUI under **`/config`**
  (System prompt / System prompt file) — no manual file editing needed; saving
  applies from your next turn, no restart required.
- **Skills (SKILL.md).** Drop skill folders into `.st/skills/<name>/SKILL.md`
  in the workspace or `skills/<name>/SKILL.md` next to the config file. The
  system prompt lists each skill's name + one-line description only; the agent
  fetches the full body with the new `load_skill` tool when a task matches, or
  you inject one yourself with `/skill <name>`. See
  [Instructions and skills](#instructions-and-skills).
- One-shot runs accept `--system TEXT` / `--system-file PATH` (for example
  `st ask --system "Be terse" "question"`), mirroring the config keys for that
  run only. Startup shows one line summarising which instruction sources were
  loaded.

## What changed in v1.3.0

v1.3.0 is a presentation and interaction overhaul (ST-DIFF-SPEC items 1–14). The
engine (providers, sessions, plan mode, Turbo, MCP lifecycle, Telegram) is unchanged
except where noted.

- **Layout flows like a document.** Banner + one model line + workspace line, then
  the transcript, then a real **framed input box** (rounded border, placeholder
  inside, grows to 6 rows). On an empty chat the box sits right under the banner; as
  the conversation grows it moves down and settles at the bottom above a two-line
  footer. It is never pinned to the top. Ready/Thinking lives in the footer status line.
- **Who said what:** your message is a full-width purple bar with `❯`; replies are
  plain text with a gray `::` marker. No `You ›` / `Assistant ›` labels.
- **Working line** right under the transcript: rotating glyph + verb (Considering,
  Studying, Hocuspocusing…) + elapsed + `↓` streamed-chunk counter + `esc to interrupt`.
  A long think collapses to `* Thought for Ns`. **Ctrl+T** toggles the raw thinking
  view (works when the provider streams `reasoning_content`/`reasoning`; otherwise it
  says no reasoning was streamed). The `↓` counter counts streamed deltas, an
  approximation of tokens.
- **Tool chips:** ` SHELL  [command]`, ` ROOT `, ` MCP  [server: tool]`, ` PLAN `.
  Output is plain text, 3 lines + `└ … +N lines [ctrl+o to expand]`; exit code shown
  only on failure. **Ctrl+O** expands/collapses all tool output and thoughts. Raw JSON
  is never printed; it stays in the model history and the session file.
- **Permission panel** (see below) with `1. Yes`, `2. Yes, don't ask again for …
  in this project`, `3. No, or tell ST what to do instead…`.
- **Markdown** answers: headings, bold/italic (no literal `**`), inline code, lists,
  quotes, rules, fenced code with a light syntax tint, and box-drawn tables whose
  cells wrap inside the border (Bengali/CJK width aware).
- Every exchange ends with **`✻ Worked for 11s`** (time waiting on you at a
  permission prompt is excluded).
- **Colour carries meaning**, also in the default `auto` theme: purple accent, green
  ok/connected, rose permission/TURBO, cyan labels, amber warnings, gray meta.
  Truecolor, 256-colour and 16-colour terminals are supported; `NO_COLOR` keeps only
  bold/reverse markers.
- **/model** is search-first and grouped by provider, active model ticked; the
  title shows `provider/model · provider`.
- **/mcp** lists servers as `✔ connected · 18 tools` / `✘ failed (404)` with a small
  action menu. Adding a server asks for **one line** (a URL or a command), then a name.
  New: **HTTP MCP** (Streamable HTTP) besides local stdio. Also outside the TUI:
  `st-cli mcp add NAME URL`, `st-cli mcp add NAME -- COMMAND ARGS`, `st-cli mcp list`,
  `st-cli mcp remove NAME`.
- **/agents** is a wizard (one field per screen) with the same TEST-before-Save gate.
- **Environment overrides are visible:** if `OPENAI_API_KEY` / `OPENAI_BASE_URL` /
  `OPENAI_MODEL` override the saved provider, the model line and the footer say
  `env override (OPENAI_API_KEY)`, and an HTTP 401 names that variable as the likely
  cause. Picking a provider in /agents or /model clears the override for the session.
- **Send keys:** Enter = send; **Ctrl+J** (portable, including Termux) or
  **Ctrl+Enter** (when the terminal reports it) = newline. The hint line under
  the composer shows the keys that work in your terminal.

## Keyboard and layout

| Input | Action |
|---|---|
| Enter in composer | Send (in a picker/form: select/continue) |
| **Ctrl+J** | Insert a newline (portable, including Termux) |
| Ctrl+Enter | Insert a newline, when the terminal reports it (kitty CSI-u or xterm modifyOtherKeys) |
| `/`, then type | Live command palette under the input box; ↑/↓ navigate, Enter selects, Esc dismisses (draft kept) |
| Tab / Shift+Tab | Next/previous picker item or form step |
| Ctrl+W, Ctrl+←/→ | Delete word before cursor / move by word |
| Shift+↑/↓, mouse wheel | Scroll transcript one step (Settings: Mouse scroll, Scroll step) |
| Ctrl+T | Raw thinking view on/off |
| Ctrl+O | Expand/collapse tool output and thoughts |
| Esc / Ctrl+C while working | Interrupt the request (Ctrl+C again / idle exits) |
| Enter in a form/picker | Continue/select, not composer submission; Esc goes back |
| ↑/↓ | Prompt history when not navigating a picker |
| PgUp/PgDn | Scroll conversation or a long preview; End returns to latest |
| Ctrl+D, `/exit` | Flush/close and restore terminal |

Many terminals send the **same byte** for Enter and Ctrl+Enter. ST-CLI requests
extended keys, but cannot recover information a terminal does not transmit.
The hint line shows `Enter send · Ctrl+J newline` until an extended Ctrl+Enter
report is observed, then adds `Ctrl+Enter`. Bracketed paste inserts text only,
including newlines; it never submits, runs a slash command or approves.

`ST_CLI_ASCII=1` selects limited-font glyphs. `NO_COLOR=1` uses terminal defaults,
bold/reverse emphasis and explicit selection markers. `auto` inherits your
terminal palette, not the OS theme. Use a PTY for SSH (`ssh -t`).
Non-TTY no-argument startup prints plain help without ANSI; `chat` retains the
legacy plain REPL, and `ask "..."` is noninteractive with execution denied.

## Commands

| Command | Purpose |
|---|---|
| `/agents` | Add, test, edit, activate and manage custom providers |
| `/model` | Live model picker grouped by provider; selection re-TESTs then activates |
| `/new [name]` | Fresh named context (asks a name if omitted); old chat remains resumable |
| `/resume [search]` | Reopen an autosaved chat by name/date |
| `/export [file]` | Write current chat to a new Markdown/text file |
| `/diff`, `/files [folder]`, `/search <text>` | Git status+diff / workspace file list / search the visible transcript |
| `/effort [auto|low|medium|high]` | Reasoning effort picker or direct set |
| `/compact` | Trim older model context, keeping recent turns |
| `/fav [add|remove] [model]` | Favourite models: list, save, remove, or switch with `/fav <model>` |
| `/plan [task]` | Read-only planning; commands and MCP tools blocked |
| `/mcp` | Server list with status + tool count; add (one line), connect/disconnect, enable/disable, remove |
| `/permissions` | List or remove this project's "don't ask again" rules |
| `/settings` | Theme, model, execution, approval mode, effort, scroll, system prompt + prompt file |
| `/skill [name]` | List skills; with a name, load it as a system note for the next turn |
| `/status` | Current environment/session/provider/mode/MCP state, never keys |
| `/doctor` | Local diagnostics; not a live provider/Telegram/root test |
| `/help` | Command and keyboard reference |
| `/theme [dark|light|auto]` | Switch theme |
| `/remote` | Local Telegram remote setup/status/start/stop |
| `/reset` | Save, then clear screen and model context |
| `/exit` | Save, restore terminal, leave TUI |

One canonical name per command is shown in the palette and `/help`; aliases
(`/re`, `/rc`, `/telegram` = `/remote`; `/config` = `/settings`; `/keys` =
`/help`; `/clear` = `/new`; `/quit` = `/exit`) still work typed in full.

Replies stream under a single working line. Raw reasoning is shown only when you
press Ctrl+T and only if the provider streams it; it is never sent back to the model
or saved in sessions. Display/model history, API responses,
command output, approvals, MCP frames/process cleanup and saved sessions are bounded.
API/command defaults remain 90s/30s; cancellation cannot undo effects already made.

## Ask every time and Turbo

Approval ask is **OFF by default (Turbo)**. Only an explicit
`"approvalMode": "ask"` in config, or **Ask every time** in `/settings`,
turns the approval panel back on. Shell execution and the root helper remain
separate opt-ins in `/settings`.

Choose **Ask every time** in `/settings` to persist per-call approval, or
**Turbo Mode (always allow)** to return to the default; either persists and
switch immediately. The status line visibly says **TURBO**. Local shell and MCP
calls run without per-call prompts, including root calls if you separately enabled
the root helper. Every call and result remains visible in the transcript.
Turbo has no extra typed phrase, cooldown or confirmation on top of that toggle.

### The permission panel (Ask mode)

```
── Execute Shell Command ─────────────────────────────
  LOCAL · ~/project
  ST needs to execute:
    npm view command-code version
  Reason: Query the npm registry (network, read-only).
❯ 1. Yes
  2. Yes, don't ask again for `npm` commands in this project
  3. No, or tell ST what to do instead…
  ↑/↓ navigate · enter select · 1-3 · esc denies · expires in 2:00
```

↑/↓ or 1–3 moves the selection, Enter confirms; `y` selects Yes, `n` or Esc denies.
Typing any other text goes into option 3 and is sent back to the model as your
instruction (`user_instruction` in the tool result). MCP tools get the same panel
titled **Tool Permission** (`don't ask again for server: tool`).

Option 2 adapts to the command: a single command family → "`npm` commands"; a few
safe families joined with `;`/`&&`/pipes → "these commands (`git`, `ls`)"; anything
with an interpreter, network/deletion tool, `$( )`, backticks or a file redirection
→ "this exact command". Rules are stored **per workspace** in
`~/.st-cli/permissions.json` (0600) and listed/removed with `/permissions` (also
counted in `/status`). Pipe filters such as `| head` are ignored for matching; a
compound like `npm test; rm -rf x` never matches an `npm` rule.
**ROOT** keeps its typed `ROOT` + Enter gate with no remember option. **Plan exit**
and **MCP registry changes** always ask. The **Telegram remote** never uses
remembered rules (every remote command keeps its one-time `/approve`). Turbo remains
the global override.

**Rule risk:** "don't ask again for `npm` commands" also allows `npm publish` or
`npm uninstall` in that project without asking. Review with `/permissions`.

**Turbo risk:** commands, trusted-server tools and optional root can change or
delete anything accessible to that OS identity without a per-call prompt.

`/plan` stays read-only in both approval modes. The model submits its concise plan
through **ExitPlanMode**, which always asks locally before leaving plan mode.
Plan approval does not itself execute a command; normal mode policies then apply.
Provider/MCP management and the Turbo toggle are local UI actions, never model,
MCP-server or Telegram commands.

## MCP

Configuration auto-loads from `~/.st-cli/mcp.json` (or the isolated `ST_CLI_HOME`
location). **Enabled servers connect automatically in the background after the
first TUI frame**, in both Ask and Turbo, with no launch prompt. Each configured
entry authorizes that initialization; `"enabled": false` prevents launch. A failed
server produces one transcript warning and does not block other servers or input.
`/mcp` shows `✔ connected · N tools`, `✘ failed (404)`, `○ connecting…`,
`○ disabled`; Enter on a server opens Connect / Disconnect / Enable-Disable / Remove / Back.

**Adding a server is one line**, in the TUI (`/mcp` → `+ Add server`) or outside:

```sh
st-cli mcp add amartools https://mcp.amartools.xyz/mcp      # HTTP (include the /mcp path)
st-cli mcp add playwright -- npx -y @playwright/mcp@latest  # local stdio command
st-cli mcp list
st-cli mcp remove playwright
```

In the TUI the wizard asks: 1) command or URL (one plain line; quotes work like a
shell, leading `KEY=value` words become the server's environment, masked), 2) name
(suggested), 3) add. Servers added in the TUI connect immediately; servers added with
`st-cli mcp add` connect the next time ST starts.

Transports: **local stdio** (newline JSON-RPC, MCP 2024-11-05) and, new in 1.3.0,
**Streamable HTTP** (POST JSON-RPC, JSON or SSE replies, `Mcp-Session-Id`, protocol
2025-03-26 with 2024-11-05/2025-06-18 accepted) over Node's built-in fetch. Optional
HTTP `headers` (e.g. `Authorization`) can be added in `mcp.json`; their values are
treated as secrets. OAuth login, resources/prompts/sampling and server-push GET
streams are not implemented. Tool IDs are namespaced before model dispatch.

```json
{
  "version": 1,
  "servers": {
    "amartools": { "transport": "http", "url": "https://mcp.amartools.xyz/mcp", "enabled": true },
    "example": { "transport": "stdio", "command": "/absolute/path/to/server", "args": [], "env": {}, "enabled": true }
  }
}
```

Use only executables you trust. Registry management is local. Enabled registry
entries authorize launch without a separate prompt; **tool calls** still require
local Ask approval, or run without per-call prompts in local Turbo.
Plan mode blocks tool calls even in Turbo. MCP discovery/initialization is not
proof that a server is read-only. Tool output/descriptions are untrusted data.

**MCP risk:** a server is a real local process with your OS account's access;
enabled entries run at startup without a launch prompt, and neither approvals nor
plan mode sandbox initialization or malicious server code.
Windows taskkill process-tree cleanup is best effort, explicitly enabled for
native PowerShell at the owner's request and untested there. Cleanup failures
produce a visible warning; deliberately detached descendants can survive.

## Config, sessions and secrets

Default config: `~/.config/st-cli/config.json`; `ST_CLI_CONFIG` /
`XDG_CONFIG_HOME` override it. GUI providers live under `stCliProviders`, with an
active provider id. Their API keys are stored **only in the private config**,
masked in the UI. Legacy environment credentials (`OPENAI_API_KEY`,
`OPENAI_BASE_URL`, `OPENAI_MODEL`) remain supported; explicit environment values
override the saved provider at startup, and v1.3.0 **shows that** in the model line
and footer (`env override (OPENAI_API_KEY)`), in `/status`, `/doctor` and
`st-cli doctor`. A GUI selection clears the override for the current session.
If you see HTTP 401 with an override active, run `env -u OPENAI_API_KEY st`.
Telegram token stays in `TELEGRAM_BOT_TOKEN`, not a session or export.

Sessions autosave under `~/.st-cli/sessions`; `ST_CLI_HOME` isolates local
session/MCP state. Names/date are shown by `/resume`. Only committed conversation
data is stored, never runtime system/config metadata. Known configured secrets
are scrubbed using all saved provider keys, Telegram token and MCP env values.
Images/audio are omitted from saved context; reattach them after resume.
Exports are plaintext/Markdown, private and no-clobber (existing files not replaced).

**Storage risk:** config/sessions/exports are plaintext files, not encrypted;
unknown secrets pasted into arbitrary prose cannot all be recognized.
POSIX stores enforce private ownership/modes; Windows uses best-effort OS ACLs
and visibly warns when it cannot verify them. Other same-user/root code can read
your files. Crash locks require checking no process is using them before removal.

## Instructions and skills

The effective system prompt is assembled fresh at startup, in this order:
built-in prompt → workspace instructions → `systemPromptFile` contents →
`systemPrompt` text → the skills listing. Instruction content is never written
into saved sessions.

**Config keys** (both optional, both editable in the TUI under `/config`):

- `systemPrompt`: a string with extra instructions for every turn.
- `systemPromptFile`: path to a file with extra instructions. `~` expands;
  relative paths resolve from the config file's directory. A missing or
  unreadable file produces a startup warning, never a crash.

**Workspace instructions:** if `<workspace>/AGENTS.md` exists it is loaded;
otherwise `<workspace>/.st/instructions.md` is used when present.

**Skills:** a skill is a folder containing `SKILL.md`, in
`<workspace>/.st/skills/<name>/` (wins on name clashes) or
`<config dir>/skills/<name>/`. Format:

```md
---
name: deploy
description: Deploy the app to production
---

Step-by-step instructions the agent should follow…
```

Frontmatter is optional; without it the folder name is the skill name and the
first non-empty line becomes the description. Only names + descriptions enter
the system prompt (listing capped at 50 skills). Full bodies are read on
demand: the agent calls the `load_skill` tool, or you run `/skill` to list
skills and `/skill <name>` to inject one as a system note for your next turn.
Each instruction source is capped at 32,000 characters (excess is truncated
with a visible `[truncated]` marker).

**One-shot overrides:** `st ask --system "text" "question"` and
`st ask --system-file path "question"` behave like the config keys for that
run only (they replace the config values; nothing is saved).

## Local shell/root and Telegram

Enable shell proposals in `/settings` (existing local ENABLE opt-in). Root
requires an already-rooted phone / existing Linux privileges and explicit
`allowRoot:true`, `rootMethod:"su"` or `"sudo"` configuration. The app cannot root
a phone or bypass a root-manager/Android permission dialog. sudo is noninteractive.
Workspace chooses a working directory, not a filesystem jail.

Telegram is private-chat allowlisted, authenticated by numeric user id; start via
local `/remote` setup and `TELEGRAM_BOT_TOKEN`. No inbound port or public HTTP bridge.
Remote shell additionally needs `telegram.allowExec:true`, and **always** uses
its own one-time `/approve code`. Remote root helper remains off, and local Turbo
does not change remote behavior. Use an unprivileged OS identity without sudo/root
grants if remote shell needs a real privilege boundary.

## Images and recorded voice

Legacy `image FILE "question"`, `voice FILE`, `speak OUTPUT.mp3 "text"` and
Telegram photo/voice support remain. Images need a vision chat model. Audio needs
compatible `/audio/transcriptions` and optionally `/audio/speech` endpoints plus
configured `media.transcriptionModel`, `media.ttsModel`, `media.ttsVoice`.
Telegram voice output is optional (`media.telegramVoiceReplies:true`).
There is no always-listening microphone or realtime duplex call. Provider support
varies, media leaves the device for the chosen service, and API costs can apply.

## Compatibility and checks

Supported provider protocol: OpenAI-compatible Chat Completions with optional
function tools, SSE or compatible JSON response fallback, and GET `/models` for
GUI setup. Streamed `reasoning_content` / `reasoning` deltas are shown only in the
Ctrl+T view. Responses-only APIs are not implemented. The tiny setup test does not prove every tool/vision/audio feature.
HTTPS required except loopback HTTP for GUI providers; a trusted local tunnel
can bridge a remote non-TLS service.

```sh
npm run check   # dependency-free syntax checks + node:test
```

`CHECK-RESULTS.txt` (and `TEST-RESULTS-umask022.txt` / `TEST-RESULTS-umask077.txt`)
are the full `npm run check` logs of this build. Permission-rejection fixtures chmod
permissive modes explicitly instead of assuming create mode bypasses umask.

`captures/` holds **real PTY screen captures** of the key screens (fresh-HOME first
run, /agents wizard, empty home, the shell-task exchange, permission panel and its
"don't ask again" / redirect options, working line, Ctrl+T, markdown table answer,
/model, /mcp list and add, MCP tool chip, env override + 401, a 60×30 phone-sized
screen, ASCII/NO_COLOR). Each screen has `.screen.txt` (text), `.html` (colours) and
`.ansi` (the raw bytes ST wrote to the PTY). They were driven by
`scripts/capture/drive.py` against `scripts/capture/fake-provider.mjs`, a local fake
OpenAI-compatible provider + HTTP MCP server — no real provider was contacted. The
text renders join each row's characters; Bengali conjuncts therefore look narrower
than in a real terminal, where column alignment depends on the terminal's own width
table. They are Linux PTY captures, not phone or Windows screenshots.

## Sponsors

Web search for this project is supported by [Exa](https://exa.ai) — the Exa
Search API is our planned default search provider for the agent's web search
tool, including integration work and search-quality evals.
