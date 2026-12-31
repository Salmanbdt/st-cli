# ST-CLI 1.4.0-dev changes (AMD aider in XL bdkbgw, 2026-12-17)

Built by aider 0.86.2 + AMD Token Lab (DeepSeek-V4.1-Flash main, Qwen3.8-27B weak/editor), orchestrated by Muse-2. Reference: CommandCode v0.2.5 Linux CLI study (see ANALYSIS.md; logic/settings reimplemented, no code copied).

## Commits
- ce24555 analysis: CC v0.2.5 vs ST-CLI gap (aider/AMD DeepSeek-4.1)
- 75b927e fix: wire TUI mouse wheel and Ctrl+D scroll
- 5b0fa33 fix: move mouse wheel subscription to TuiApp constructor
- e7ec854 / 86b6bb8 fix: constructor super() ordering
- ece2275 feat: add TUI completion notifications
- aae3dbb feat: add per-tool permission rule matcher
- ac489c2 feat: add permission rules config, wiring, and tests
- a11db24 fix: make permission glob * match across / to prevent deny bypass

## Highlights
- Scroll: mouse wheel (SGR 1000/1006) + Ctrl+D scroll wired in TUI (alternate screen had killed native scrollback; mouse reporting was never enabled).
- Notifications: TUI completion notifications (notifyOnFinish/NeedsInput/Fail settings).
- Permission rules: permissionRules config [{tool, pattern, action allow|ask|deny}], deny > ask > allow, wired into run_command approval. Glob * matches across / so deny "rm -rf *" cannot be bypassed by a path argument.

## Test state (2026-12-17 রাত ১০টা, bdkbgw)
- npm run check: lint OK; tests 403/405 pass.
- 2 pre-existing fails left untouched: v1.2 advert string test, ST monogram test.
