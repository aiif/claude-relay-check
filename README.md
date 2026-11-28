# claude-relay-check

Claude Code plugin: a live **API relay authenticity statusline** plus **Stop / SessionEnd verification**, with zero extra token cost on passive checks and an optional `/relay-check` active probe. Works on **Windows, WSL2 Ubuntu and macOS**.

```text
ctx 19% | in 1.1M 1.1% | out 790k 0.8% | cache 102.9M 98.2% | total 104.8M | $0.95
中转验真 ✓ 官方签名通过 | 100/100 | claude-sonnet-4-6 | sig✓(264B×6) | msg_/toolu_✓
```

At session end:

```text
本会话中转验真：疑似非Claude/异常 (38/100)｜模型 deepseek-v4.1-flash｜thinking 0/14 有效(无签名(14×0B))｜ID msg_:14/14 toolu_:0/14｜异常: 签名缺失(0B)、模型:deepseek-v4.1-flash、工具ID:call_00_h7pct93w…｜详情 ~/.claude/relay-check-history.log
```

## What it does

- **Live statusline below input box** (2s refresh): automatically chains any existing statusline (such as `@aiif/claude-token-usage`) without overwriting it, and prints real-time relay verification underneath.
- **Zero-token passive checks (`Stop` + `SessionEnd` hooks)**: parses session JSONL transcripts using heuristics adapted from [canarybyte/veridrop](https://github.com/canarybyte/veridrop):
  - **Thinking signature** (`>= 50` chars real Anthropic signature vs `0B` empty vs `< 50B` suspicious signature)
  - **Message & tool ID prefixes** (`msg_`, `toolu_`, `srvtoolu_` vs OpenAI adapter leaks like `call_*` or bare UUIDs)
  - **Model consistency** (`requestedModel` vs `message.model` & non-Claude model detection)
  - **Protocol & usage compliance** (`stop_reason`, content blocks, OpenAI usage field leaks)
- **Optional active probe (`/relay-check` or CLI `probe`)**: explicitly triggers lightweight direct Anthropic probes (`identity`, `thinking_signature`, `behavioral_signature`) to `ANTHROPIC_BASE_URL` when no thinking blocks occurred passively. Never persists raw API keys or sends them to third parties.

## Requirements

- Claude Code 2.1+ (statusline + hooks).
- Node.js **18 or newer** (zero external runtime dependencies).

## Install (one command)

```bash
npx -y @aiif/claude-relay-check@latest install
```

Or install globally:

```bash
npm install -g @aiif/claude-relay-check
claude-relay-check install
```

The installer:

1. copies the plugin to `~/.claude/plugins/claude-relay-check/`;
2. chains existing `statusLine` safely in `~/.claude/settings.json` (preserving `@aiif/claude-token-usage` if present);
3. adds `Stop` and `SessionEnd` hooks plus the `/relay-check` slash command;
4. backs up `settings.json` to `settings.json.bak-YYYYMMDD-HHmmss` first.

Restart Claude Code or start a new session after installing so the statusline loads.

### Where to run it

Run the installer in the **same environment where Claude Code runs**:

- Claude Code on Windows → run it in PowerShell / Git Bash on Windows.
- Claude Code in WSL2 → run it inside WSL (`npx ...` there); it configures that WSL user's `~/.claude`.
- Claude Code on macOS → run it in Terminal.

### Troubleshooting: `EJSONPARSE` / `_npx/.../package.json`

```text
npm error code EJSONPARSE
npm error path /root/.npm/_npx/<hash>/package.json
npm error JSON.parse Unexpected end of JSON input while parsing empty string
```

This is a corrupted **npm npx cache** (a zero-byte `package.json` left by an interrupted or concurrent `npx` run), not a problem with this package. Clear the cache and retry:

```bash
rm -rf ~/.npm/_npx
npx -y @aiif/claude-relay-check@latest install
```

If it persists, bypass npx with a global install:

```bash
npm install -g @aiif/claude-relay-check@latest
claude-relay-check install
```

## Commands

```bash
claude-relay-check status                 # current passive + active cache (0 tokens)
claude-relay-check probe --quick          # run lightweight active probe against ANTHROPIC_BASE_URL
claude-relay-check report --last 5        # last 5 verified sessions
claude-relay-check report --json          # machine-readable
claude-relay-check doctor                 # check Node/settings/hook/scripts
claude-relay-check install                # install or repair
claude-relay-check uninstall              # restore previous statusLine & remove plugin
```

History is kept after uninstall:

```bash
tail -20 ~/.claude/relay-check-history.log
tail -1  ~/.claude/relay-check-history.jsonl
```

### Stop notification mode

By default, `Stop` updates the live statusline every turn and prints a `systemMessage` once per session if an anomaly is detected. To print a status message after every turn regardless of verdict:

```json
// ~/.claude/relay-check-config.json
{
  "stopNotify": "always"
}
```

## Plugin marketplace (optional)

```text
/plugin marketplace add aiif/claude-relay-check
/plugin install relay-check --marketplace aiif/claude-relay-check
```

Claude Code plugins cannot declare `statusLine`, so run the installer once for the live line:

```bash
npx -y @aiif/claude-relay-check@latest install-statusline
```

## Development

```bash
npm test                 # Node built-in test runner
npm pack --dry-run       # inspect npm package contents
claude plugin validate . # validate plugin + marketplace manifests
```
