#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const lib = require('./relay-check-lib');

const VERSION = require('../package.json').version;

function help() {
  console.log(`@aiif/claude-relay-check v${VERSION}

用法:
  claude-relay-check install              安装插件到 ~/.claude/plugins 并链式接管 statusLine + Stop/SessionEnd hooks
  claude-relay-check uninstall            卸载插件并无损恢复原有 statusLine / hooks
  claude-relay-check install-statusline   只写入 statusLine（用于插件市场安装后的补全）
  claude-relay-check status               查看当前/最近会话的被动校验与主动探测结果（0 token）
  claude-relay-check probe [--quick]      对当前 ANTHROPIC_BASE_URL 发起主动真伪穿透测试
  claude-relay-check report [--last N]    查看最近 N 次会话校验记录（默认 10）
  claude-relay-check doctor               检查 Node、settings、hook 和脚本状态

选项:
  --dry-run             只打印将做什么，不写文件
  --json                机器可读输出（status/probe/report）
  --quick               probe 仅跑 Identity + ThinkingSignature（跳过行为指纹，更省 token）
  --last N              report 显示最近 N 条
  --base-url URL        覆盖探针目标 base_url
  --api-key KEY         覆盖探针 API Key
  --model MODEL         覆盖探针模型名
  --claude-dir PATH     覆盖 ~/.claude（也支持 CLAUDE_CONFIG_DIR）
  --plugin-root PATH    install-statusline 使用的插件根目录
  -h, --help            显示帮助`);
}

function parseArgs(argv) {
  const cmd = argv[0] || 'status';
  const opts = {
    dryRun: false,
    json: false,
    quick: false,
    last: 10,
    claudeDir: lib.getClaudeDir(),
    pluginRoot: null,
    packageRoot: path.resolve(__dirname, '..'),
    nodePath: process.execPath,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--quick') opts.quick = true;
    else if (a === '--last') opts.last = Number(argv[++i] || 10);
    else if (a === '--base-url') opts.baseUrl = argv[++i];
    else if (a === '--api-key') opts.apiKey = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--claude-dir') opts.claudeDir = argv[++i] || opts.claudeDir;
    else if (a === '--plugin-root') opts.pluginRoot = argv[++i] || null;
    else if (a === '-h' || a === '--help') opts.help = true;
    else {
      console.error(`未知参数: ${a}`);
      process.exitCode = 2;
    }
  }
  return { cmd, opts };
}

function cmdStatus(opts) {
  const paths = lib.getPaths(opts.claudeDir);
  const lastStatus = lib.readJson(path.join(opts.claudeDir, 'statusline-last.json'), null);
  const cache = lib.readJson(paths.cache, null);
  const activeCache = lib.readJson(paths.activeCache, {});
  const ep = lib.resolveEndpointConfig(opts.claudeDir, opts);

  let passive = cache ? cache.passive : null;
  if (!passive && lastStatus?.transcript_path) {
    passive = lib.parseAndVerifyTranscript(lastStatus.transcript_path, ep.model);
  }
  const active = activeCache[`${ep.domain}::${ep.model}`] || null;

  if (opts.json) {
    console.log(JSON.stringify({
      endpoint: { baseUrl: ep.baseUrl, domain: ep.domain, model: ep.model, apiKeyMasked: lib.maskApiKey(ep.apiKey) },
      passive,
      active,
    }, null, 2));
    return;
  }

  console.log(`端点: ${ep.baseUrl} (${ep.domain}) | 模型: ${ep.model} | Key: ${lib.maskApiKey(ep.apiKey) || '未配置'}`);
  if (passive && passive.uniqueMessages) {
    console.log(`最近会话被动验真: ${passive.verdictLabel} (${passive.score}/100)`);
    console.log(`  响应模型: ${passive.responseModels.join(', ') || '-'}`);
    console.log(`  Thinking 签名: ${passive.thinkingBlocks ? `${passive.sigValidCount}/${passive.thinkingBlocks} 有效 (${passive.detectors.thinking_signature.detail})` : '本会话未产生 thinking 块'}`);
    console.log(`  ID 规范: msg_=${passive.msgIdValid}/${passive.msgIdValid + passive.msgIdInvalid}` + (passive.toolUseCount ? `, toolu_=${passive.toolIdValid}/${passive.toolUseCount}` : ''));
    if (passive.flags.length) console.log(`  异常信号: ${passive.flags.join(' · ')}`);
  } else {
    console.log('最近会话被动验真: 暂无记录');
  }
  if (active) {
    console.log(`主动穿透缓存 (${active.checked_at}): ${active.verdict_label} (${active.score}/100)`);
    for (const [k, v] of Object.entries(active.detectors || {})) {
      console.log(`  - ${k}: ${v.status} (${v.score}) · ${v.detail}`);
    }
  }
}

async function cmdProbe(opts) {
  const res = await lib.runActiveProbe(opts);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(`主动中转验真完成: ${res.verdict_label} (${res.score}/100)`);
  console.log(`  端点: ${res.base_url} | Key: ${res.api_key_masked}`);
  console.log(`  请求模型: ${res.requested_model} | 实际响应模型: ${res.observed_models.join(', ') || '-'}`);
  for (const [name, d] of Object.entries(res.detectors)) {
    console.log(`  - ${name}: ${d.status} (${d.score}) · ${d.detail}`);
  }
}

function cmdReport(opts) {
  const rows = lib.readHistory(opts.claudeDir, opts.last);
  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    console.log('暂无历史记录（~/.claude/relay-check-history.jsonl）。');
    return;
  }
  for (const r of rows) {
    console.log(`[${r.end_time}] ${r.verdict_label}(${r.score}/100) | domain=${r.endpoint_domain} | models=${(r.passive?.responseModels || []).join(',') || '-'}`);
  }
}

function cmdDoctor(opts) {
  const paths = lib.getPaths(opts.claudeDir);
  const settings = lib.readJson(paths.settings, null);
  const hasSL = Boolean(settings && lib.isOursStatusline(settings));
  const hasStop = Boolean(settings?.hooks?.Stop?.some((g) => (g.hooks || []).some((h) => lib.isOurs(h))));
  const hasEnd = Boolean(settings?.hooks?.SessionEnd?.some((g) => (g.hooks || []).some((h) => lib.isOurs(h))));
  const hasPrev = fs.existsSync(paths.prevStatusline);
  console.log([
    `node: ${process.version} (${process.execPath})`,
    `claude dir: ${opts.claudeDir}`,
    `settings: ${fs.existsSync(paths.settings) ? '存在' : '不存在'} (${paths.settings})`,
    `install dir: ${fs.existsSync(paths.installDir) ? '存在' : '不存在'} (${paths.installDir})`,
    `statusLine: ${hasSL ? '已接管' : '未配置'}${hasPrev ? ' (已链式保留原 statusLine)' : ''}`,
    `Stop hook: ${hasStop ? '已配置' : '未配置'}`,
    `SessionEnd hook: ${hasEnd ? '已配置' : '未配置'}`,
    `/relay-check command: ${fs.existsSync(path.join(paths.commandsDir, 'relay-check.md')) ? '已安装' : '缺失'}`,
  ].join('\n'));
  if (!hasSL || !hasStop || !hasEnd) process.exitCode = 1;
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    help();
    return;
  }
  switch (cmd) {
    case 'install': {
      const r = lib.install(opts);
      const p = r.dryRun ? '[dry-run] ' : '';
      console.log(`${p}已安装插件: ${r.installDir}`);
      console.log(`${p}settings: ${r.settingsPath} (链式保留原有 statusLine: ${r.chainedPrevStatusline ? '是' : '无旧配置'})`);
      console.log(`${p}statusLine + Stop/SessionEnd hooks + /relay-check 已配置。`);
      console.log('下一步：重启 Claude Code 或开始新会话即生效。');
      break;
    }
    case 'install-statusline': {
      let pluginRoot = opts.pluginRoot;
      if (!pluginRoot) {
        const installed = path.join(opts.claudeDir, 'plugins', lib.PLUGIN_NAME);
        pluginRoot = fs.existsSync(installed) ? installed : opts.packageRoot;
      }
      const r = lib.installStatusline({ ...opts, pluginRoot });
      const p = r.dryRun ? '[dry-run] ' : '';
      console.log(`${p}statusLine -> ${path.join(pluginRoot, 'src', 'relay-check-statusline.js')}`);
      console.log(`${p}settings: ${r.settingsPath}`);
      break;
    }
    case 'uninstall': {
      const r = lib.uninstall(opts);
      const p = r.dryRun ? '[dry-run] ' : '';
      console.log(`${p}已卸载插件并恢复原有 settings: ${r.settingsPath}`);
      break;
    }
    case 'status':
      cmdStatus(opts);
      break;
    case 'probe':
      await cmdProbe(opts);
      break;
    case 'report':
      cmdReport(opts);
      break;
    case 'doctor':
      cmdDoctor(opts);
      break;
    default:
      console.error(`未知命令: ${cmd}\n`);
      help();
      process.exitCode = 2;
  }
}

module.exports = { main, parseArgs };
if (require.main === module) {
  main().catch((err) => {
    console.error(`错误: ${err.message}`);
    process.exit(1);
  });
}
