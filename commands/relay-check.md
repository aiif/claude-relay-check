---
description: Show relay authenticity verification status, signature/ID checks, or run an active probe
allowed-tools: Bash
---

Run the plugin's local CLI with the Bash tool and summarize concisely for the user.

1. Prefer checking local passive verification first (0 tokens):
   - `node "${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/plugins/claude-relay-check}/src/cli.js" status`
   - Or fallback: `npx -y @aiif/claude-relay-check@latest status`
2. Only if the user explicitly asks to run an active probe (spends ~2 tiny API requests against the configured endpoint):
   - `node "${CLAUDE_PLUGIN_ROOT:-$HOME/.claude/plugins/claude-relay-check}/src/cli.js" probe --quick`
   - Never print raw API keys; keys are automatically masked.
3. Report concisely in Chinese:
   - Verdict (`官方签名通过` / `协议合规(未见签名)` / `存在风险` / `疑似非Claude/异常`) and score (`/100`)
   - Requested vs actual response model
   - Thinking signature check (`>=50B` real signature vs `0B` empty vs `<50B` short)
   - ID conventions (`msg_` / `toolu_` vs `call_*`)
4. If the statusline is not configured, tell the user to run:
   - `npx -y @aiif/claude-relay-check@latest install`
   - `npx -y @aiif/claude-relay-check@latest install-statusline` (if installed via plugin marketplace)
