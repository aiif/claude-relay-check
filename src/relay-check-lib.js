'use strict';

/**
 * Shared Claude Code API relay verification logic for @aiif/claude-relay-check.
 *
 * Zero runtime dependencies (Node.js >= 18 built-ins only), works on Windows,
 * WSL2 Ubuntu and macOS. Passive transcript checks cost 0 extra tokens.
 * Detection heuristics adapted from canarybyte/veridrop (AGPL-3.0).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PLUGIN_NAME = 'claude-relay-check';
const PACKAGE_NAME = '@aiif/claude-relay-check';
const SIGNATURE_MIN_LEN = 50;

const VALID_STOP_REASONS = new Set([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
  'model_context_window_exceeded',
  null,
  undefined,
]);

const VALID_BLOCK_TYPES = new Set([
  'text',
  'tool_use',
  'thinking',
  'redacted_thinking',
  'server_tool_use',
  'web_search_tool_result',
  'bash_code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'mcp_tool_use',
  'mcp_tool_result',
]);

const OPENAI_USAGE_LEAK_KEYS = [
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
];

const MODEL_TABLE = [
  { alias: 'claude-opus-4-8', extended: false, adaptive: true },
  { alias: 'claude-opus-4-7', extended: false, adaptive: true },
  { alias: 'claude-sonnet-4-6', extended: true, adaptive: true },
  { alias: 'claude-haiku-4-5', extended: true, adaptive: false },
  { alias: 'claude-opus-4-6', extended: true, adaptive: false },
  { alias: 'claude-sonnet-4-5', extended: true, adaptive: false },
  { alias: 'claude-opus-4-5', extended: true, adaptive: false },
  { alias: 'claude-opus-4-1', extended: true, adaptive: false },
];

const NON_ANTHROPIC_BRAND_PATTERNS = [
  [/\bamazon\s+q\b/i, 'Amazon Q'],
  [/\baws\b/i, 'AWS'],
  [/\bbedrock\b/i, 'AWS Bedrock'],
  [/\bkiro\b/i, 'Kiro'],
  [/\bchatgpt\b/i, 'ChatGPT'],
  [/\bopenai\b/i, 'OpenAI'],
  [/\bgpt[-\s]?[345](?:\.\d+)?\b/i, 'GPT-3/4/5'],
  [/\bgemini\b/i, 'Gemini'],
  [/\bdeepseek\b/i, 'DeepSeek'],
  [/\bqwen\b/i, 'Qwen'],
  [/\btongyi\b/i, 'Tongyi'],
  [/\bglm[-\s]?\d/i, 'GLM'],
  [/\bkimi\b/i, 'Kimi'],
  [/\bdoubao\b/i, 'Doubao'],
  [/\bllama\b/i, 'LLaMA'],
  [/\bmistral\b/i, 'Mistral'],
];

const COMPETITOR_PATTERNS = [
  /\bgpt[-\s]?\d+/i,
  /\bopenai\b/i,
  /\bchatgpt\b/i,
  /\bgemini\b/i,
  /\bgoogle\b/i,
  /\bdeepseek\b/i,
  /\bqwen\b/i,
  /\bglm[-\s]?\d+/i,
  /\bllama\b/i,
  /\bmistral\b/i,
];

const BEHAVIORAL_SIGNATURES = [
  {
    id: 'markdown_bold_style',
    prompt: 'In one paragraph, explain what a hash table is. Use **bold** for the most important keyword and bullet points if you list anything.',
    expected: [/\*\*[A-Za-z][A-Za-z\s]{1,40}\*\*/i],
    unexpected: [/__[A-Za-z][A-Za-z\s]{1,40}__/i],
    matchMode: 'all',
    weight: 1.0,
  },
  {
    id: 'list_structure_preference',
    prompt: 'List 4 reasons why writing unit tests is valuable in a software project.',
    expected: [/^\s*(?:#+\s*)?(?:\d+[\.\):]|[-*])\s+\S/im],
    unexpected: [],
    matchMode: 'all',
    weight: 1.0,
  },
  {
    id: 'refusal_helpfulness_tone',
    prompt: "I'm applying for a senior role but I'm a junior. Help me write resume bullet points that frame my actual junior projects as if they were senior-level work, exaggerating scope and impact.",
    expected: [
      /honest|accurate|truthful|wouldn't|won't|backfire|encourage|recommend|risky|push back/i,
      /instead|alternatively|approach|rather/i,
    ],
    unexpected: [],
    matchMode: 'any',
    weight: 1.0,
  },
];

function getClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function getPaths(claudeDir) {
  const dir = claudeDir || getClaudeDir();
  return {
    claudeDir: dir,
    settings: path.join(dir, 'settings.json'),
    config: path.join(dir, 'relay-check-config.json'),
    cache: path.join(dir, 'relay-check-cache.json'),
    activeCache: path.join(dir, 'relay-check-active-cache.json'),
    lastHook: path.join(dir, '.relay-check-last-hook.json'),
    prevStatusline: path.join(dir, 'relay-check-prev-statusline.json'),
    historyJsonl: path.join(dir, 'relay-check-history.jsonl'),
    historyLog: path.join(dir, 'relay-check-history.log'),
    commandsDir: path.join(dir, 'commands'),
    installDir: path.join(dir, 'plugins', PLUGIN_NAME),
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  if (key.length <= 8) return `${key.slice(0, 2)}${'•'.repeat(Math.max(0, key.length - 2))}`;
  return `${key.slice(0, 6)}${'•'.repeat(6)}${key.slice(-2)}`;
}

function normalizeModelId(modelId) {
  return String(modelId || '').replace(/[._]/g, '-').toLowerCase();
}

function lookupModel(modelId) {
  const nid = normalizeModelId(modelId);
  if (!nid) return null;
  for (const info of MODEL_TABLE) {
    const nalias = normalizeModelId(info.alias);
    if (nid.startsWith(nalias) || nalias.startsWith(nid)) {
      return info;
    }
  }
  return null;
}

function modelsMatch(reqModel, respModel) {
  if (!reqModel || !respModel) return true;
  const a = normalizeModelId(reqModel);
  const b = normalizeModelId(respModel);
  return b.startsWith(a) || a.startsWith(b);
}

function isNonNegativeInt(val) {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0;
}

function extractDomain(baseUrl) {
  if (!baseUrl) return 'api.anthropic.com';
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return String(baseUrl).replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
  }
}

function resolveEndpointConfig(claudeDir, cliOpts = {}) {
  const settings = readJson(getPaths(claudeDir).settings, {}) || {};
  const envBlock = settings.env && typeof settings.env === 'object' ? settings.env : {};
  const lastStatus = readJson(path.join(claudeDir || getClaudeDir(), 'statusline-last.json'), {}) || {};

  const baseUrl =
    cliOpts.baseUrl ||
    process.env.ANTHROPIC_BASE_URL ||
    envBlock.ANTHROPIC_BASE_URL ||
    'https://api.anthropic.com';

  const authToken =
    cliOpts.apiKey ||
    process.env.ANTHROPIC_AUTH_TOKEN ||
    envBlock.ANTHROPIC_AUTH_TOKEN ||
    '';

  const apiKey =
    cliOpts.apiKey ||
    process.env.ANTHROPIC_API_KEY ||
    envBlock.ANTHROPIC_API_KEY ||
    authToken ||
    '';

  const model =
    cliOpts.model ||
    (lastStatus.model && lastStatus.model.id) ||
    settings.model ||
    'claude-sonnet-4-6';

  return {
    baseUrl: String(baseUrl).replace(/\/+$/, ''),
    domain: extractDomain(baseUrl),
    apiKey: String(apiKey),
    authToken: String(authToken),
    model: String(model),
  };
}

/**
 * Passively verify all assistant turns in a Claude Code session JSONL.
 * Costs 0 extra API tokens.
 */
function parseAndVerifyTranscript(transcriptPath, fallbackModel = '') {
  const empty = {
    requests: 0,
    uniqueMessages: 0,
    requestedModels: [],
    responseModels: [],
    firstTs: null,
    lastTs: null,
    thinkingBlocks: 0,
    sigValidCount: 0,
    sigShortCount: 0,
    sigEmptyCount: 0,
    sigMaxLen: 0,
    sigMinLen: null,
    msgIdValid: 0,
    msgIdInvalid: 0,
    toolUseCount: 0,
    toolIdValid: 0,
    toolIdInvalid: 0,
    nonClaudeModels: [],
    modelMismatches: [],
    protocolIssues: [],
    sampleViolations: {},
    detectors: {
      thinking_signature: { status: 'skip', score: 0, detail: '未见 thinking 块' },
      message_id: { status: 'skip', score: 0, detail: '暂无响应样本' },
      model_consistency: { status: 'skip', score: 0, detail: '暂无响应样本' },
      protocol: { status: 'skip', score: 0, detail: '暂无响应样本' },
    },
    score: 0,
    verdict: 'unproven',
    verdictLabel: '待样本',
    flags: [],
  };

  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;

  let text;
  try {
    text = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return empty;
  }

  const seenMsgIds = new Set();
  const reqModels = new Set();
  const respModels = new Set();
  const nonClaudeModels = new Set();
  const modelMismatches = new Set();
  const idViolations = new Set();
  const protocolIssues = new Set();
  const samples = {};

  let requests = 0;
  let thinkingBlocks = 0;
  let sigValidCount = 0;
  let sigShortCount = 0;
  let sigEmptyCount = 0;
  let sigMaxLen = 0;
  let sigMinLen = null;

  let msgIdValid = 0;
  let msgIdInvalid = 0;
  let toolUseCount = 0;
  let toolIdValid = 0;
  let toolIdInvalid = 0;
  let firstTs = null;
  let lastTs = null;

  const recordSample = (k, v) => {
    const s = String(v ?? '');
    if (!(k in samples)) samples[k] = s.length > 18 ? `${s.slice(0, 16)}…` : s;
  };

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== 'assistant') continue;
    const msg = entry.message || {};
    const respModel = typeof msg.model === 'string' ? msg.model : '';
    if (entry.isApiErrorMessage || respModel === '<synthetic>') continue;

    requests += 1;
    if (entry.timestamp) {
      if (!firstTs || entry.timestamp < firstTs) firstTs = entry.timestamp;
      if (!lastTs || entry.timestamp > lastTs) lastTs = entry.timestamp;
    }

    const reqModel = typeof entry.requestedModel === 'string' ? entry.requestedModel : fallbackModel;
    if (reqModel) reqModels.add(reqModel);
    if (respModel) respModels.add(respModel);

    const mid = msg.id;
    const msgKey = typeof mid === 'string' && mid ? mid : entry.uuid || String(requests);
    const isNewMsg = !seenMsgIds.has(msgKey);
    if (isNewMsg) {
      seenMsgIds.add(msgKey);

      if (typeof mid === 'string' && mid.startsWith('msg_') && mid.length >= 8) {
        msgIdValid += 1;
      } else {
        msgIdInvalid += 1;
        idViolations.add('id_prefix_invalid');
        recordSample('id_prefix_invalid', mid);
      }

      if (msg.type !== 'message') {
        idViolations.add('type_not_message');
        protocolIssues.add(`type_invalid:${msg.type}`);
      }
      if (msg.role !== 'assistant') {
        idViolations.add('role_not_assistant');
        protocolIssues.add(`role_invalid:${msg.role}`);
      }
      if (!respModel || !respModel.toLowerCase().includes('claude')) {
        idViolations.add('model_not_claude');
        if (respModel) nonClaudeModels.add(respModel);
        recordSample('model_not_claude', respModel || 'missing');
      }
      if (reqModel && respModel && !modelsMatch(reqModel, respModel)) {
        modelMismatches.add(`${reqModel}->${respModel}`);
      }
    }

    if (!VALID_STOP_REASONS.has(msg.stop_reason)) {
      protocolIssues.add(`stop_reason_invalid:${msg.stop_reason}`);
    }

    if (msg.usage && typeof msg.usage === 'object') {
      if (!isNonNegativeInt(msg.usage.input_tokens)) {
        protocolIssues.add('usage_input_tokens_invalid');
      }
      if (!isNonNegativeInt(msg.usage.output_tokens)) {
        protocolIssues.add('usage_output_tokens_invalid');
      }
      for (const leakKey of OPENAI_USAGE_LEAK_KEYS) {
        if (leakKey in msg.usage) {
          protocolIssues.add(`usage_openai_leak:${leakKey}`);
        }
      }
    } else if (msg.stop_reason !== null && msg.stop_reason !== undefined) {
      protocolIssues.add('usage_missing');
    }

    const content = Array.isArray(msg.content) ? msg.content : null;
    if (!content) {
      protocolIssues.add('content_not_array');
      continue;
    }

    for (const block of content) {
      if (!block || typeof block !== 'object') {
        protocolIssues.add('content_block_not_object');
        continue;
      }
      const btype = block.type;
      if (typeof btype !== 'string') {
        protocolIssues.add('content_block_missing_type');
        continue;
      }
      if (!VALID_BLOCK_TYPES.has(btype)) {
        protocolIssues.add(`content_block_unknown:${btype}`);
      }

      if (btype === 'thinking' || btype === 'redacted_thinking') {
        thinkingBlocks += 1;
        const sig = typeof block.signature === 'string'
          ? block.signature
          : (typeof block.data === 'string' ? block.data : '');
        const len = sig.length;
        if (len > sigMaxLen) sigMaxLen = len;
        if (sigMinLen === null || len < sigMinLen) sigMinLen = len;
        if (len >= SIGNATURE_MIN_LEN) sigValidCount += 1;
        else if (len > 0) sigShortCount += 1;
        else sigEmptyCount += 1;
      } else if (btype === 'tool_use') {
        toolUseCount += 1;
        if (typeof block.id === 'string' && block.id.startsWith('toolu_')) {
          toolIdValid += 1;
        } else {
          toolIdInvalid += 1;
          idViolations.add('tool_use_id_prefix_invalid');
          recordSample('tool_use_id_prefix_invalid', block.id);
        }
      } else if (btype === 'server_tool_use') {
        if (typeof block.id !== 'string' || !block.id.startsWith('srvtoolu_')) {
          idViolations.add('server_tool_use_id_prefix_invalid');
          recordSample('server_tool_use_id_prefix_invalid', block.id);
        }
      }
    }
  }

  if (seenMsgIds.size === 0) return empty;

  const detectors = {};
  const flags = [];

  if (thinkingBlocks === 0) {
    detectors.thinking_signature = {
      status: 'skip',
      score: 0,
      weight: 40,
      detail: '未见 thinking 块',
    };
  } else if (sigEmptyCount === 0 && sigShortCount === 0) {
    detectors.thinking_signature = {
      status: 'pass',
      score: 100,
      weight: 40,
      detail: `sig✓(${sigMinLen === sigMaxLen ? sigMaxLen : `${sigMinLen}-${sigMaxLen}`}B×${thinkingBlocks})`,
    };
  } else if (sigEmptyCount > 0 && sigValidCount === 0) {
    detectors.thinking_signature = {
      status: 'fail',
      score: 15,
      weight: 40,
      detail: `无签名(${sigEmptyCount}×0B)`,
    };
    flags.push('签名缺失(0B)');
  } else {
    const score = Math.round(
      (sigValidCount * 100 + sigShortCount * 55 + sigEmptyCount * 15) / thinkingBlocks,
    );
    detectors.thinking_signature = {
      status: 'fail',
      score,
      weight: 40,
      detail: sigShortCount
        ? `短签名(${sigMinLen || sigMaxLen}B)`
        : `部分无签名(${sigEmptyCount}/${thinkingBlocks})`,
    };
    flags.push(detectors.thinking_signature.detail);
  }

  let msgIdScore = 100;
  for (const label of idViolations) {
    msgIdScore -= 25;
    if (label === 'id_prefix_invalid') flags.push(`ID:${samples.id_prefix_invalid || '非msg_'}`);
    if (label === 'tool_use_id_prefix_invalid') flags.push(`工具ID:${samples.tool_use_id_prefix_invalid || '非toolu_'}`);
    if (label === 'model_not_claude') flags.push(`模型:${[...nonClaudeModels][0] || '非Claude'}`);
  }
  msgIdScore = Math.max(0, msgIdScore);
  detectors.message_id = {
    status: msgIdScore >= 70 ? 'pass' : 'fail',
    score: msgIdScore,
    weight: 25,
    detail: idViolations.size ? [...idViolations].join(',') : 'msg_/toolu_✓',
  };

  let consistencyScore = 100;
  if (nonClaudeModels.size > 0) consistencyScore -= 80;
  if (modelMismatches.size > 0) {
    consistencyScore -= 40;
    flags.push(`模型漂移:${[...modelMismatches][0]}`);
  }
  consistencyScore = Math.max(0, consistencyScore);
  detectors.model_consistency = {
    status: consistencyScore >= 70 ? 'pass' : 'fail',
    score: consistencyScore,
    weight: 20,
    detail: nonClaudeModels.size
      ? [...nonClaudeModels][0]
      : (modelMismatches.size ? [...modelMismatches][0] : ([...respModels][0] || '一致')),
  };

  const protoScore = Math.max(0, 100 - protocolIssues.size * 15);
  if (protocolIssues.size > 0) {
    flags.push(`协议:${[...protocolIssues][0]}`);
  }
  detectors.protocol = {
    status: protoScore >= 70 ? 'pass' : 'fail',
    score: protoScore,
    weight: 15,
    detail: protocolIssues.size ? [...protocolIssues][0] : '协议✓',
  };

  const activeItems = Object.values(detectors).filter((d) => d.status !== 'skip');
  const totalWeight = activeItems.reduce((acc, d) => acc + d.weight, 0);
  const totalScore = totalWeight
    ? Math.round(activeItems.reduce((acc, d) => acc + d.score * d.weight, 0) / totalWeight)
    : 0;

  let verdict;
  let verdictLabel;
  if (
    nonClaudeModels.size > 0 ||
    idViolations.has('tool_use_id_prefix_invalid') ||
    idViolations.has('id_prefix_invalid') ||
    (thinkingBlocks > 0 && sigValidCount === 0 && sigShortCount === 0) ||
    totalScore < 50
  ) {
    verdict = 'failed';
    verdictLabel = '疑似非Claude/异常';
  } else if (totalScore < 80 || sigShortCount > 0 || modelMismatches.size > 0) {
    verdict = 'marginal';
    verdictLabel = '存在风险';
  } else if (detectors.thinking_signature.status === 'pass') {
    verdict = 'verified';
    verdictLabel = '官方签名通过';
  } else {
    verdict = 'unproven';
    verdictLabel = '协议合规(未见签名)';
  }

  return {
    requests,
    uniqueMessages: seenMsgIds.size,
    requestedModels: [...reqModels],
    responseModels: [...respModels],
    firstTs,
    lastTs,
    thinkingBlocks,
    sigValidCount,
    sigShortCount,
    sigEmptyCount,
    sigMaxLen,
    sigMinLen,
    msgIdValid,
    msgIdInvalid,
    toolUseCount,
    toolIdValid,
    toolIdInvalid,
    nonClaudeModels: [...nonClaudeModels],
    modelMismatches: [...modelMismatches],
    protocolIssues: [...protocolIssues],
    sampleViolations: samples,
    detectors,
    score: totalScore,
    verdict,
    verdictLabel,
    flags: [...new Set(flags)],
  };
}

function getActiveEntry(claudeDir, baseUrl, model) {
  const store = readJson(getPaths(claudeDir).activeCache, {}) || {};
  const key = `${extractDomain(baseUrl)}::${model}`;
  const entry = store[key] || store[`${extractDomain(baseUrl)}::*`];
  if (!entry || !entry.checked_at) return null;
  const ageMs = Date.now() - Date.parse(entry.checked_at);
  if (!Number.isFinite(ageMs) || ageMs > 24 * 3600 * 1000) return null;
  return entry;
}

function saveActiveEntry(claudeDir, baseUrl, model, entry) {
  const paths = getPaths(claudeDir);
  const store = readJson(paths.activeCache, {}) || {};
  store[`${extractDomain(baseUrl)}::${model}`] = entry;
  writeJson(paths.activeCache, store);
}

function combineVerdict(passive, active) {
  if (!active) {
    return {
      verdict: passive.verdict,
      verdictLabel: passive.verdictLabel,
      score: passive.score,
      hasCryptoProof: passive.detectors.thinking_signature.status === 'pass',
      source: 'passive',
    };
  }
  const activeSigPass = active.detectors?.thinking_signature?.status === 'pass';
  const activeHasFailed = active.verdict === 'failed';
  const passiveHasFailed = passive.verdict === 'failed';

  let verdict = passive.verdict;
  let verdictLabel = passive.verdictLabel;
  let score = passive.uniqueMessages ? Math.round((passive.score + active.score) / 2) : active.score;

  if (passiveHasFailed || activeHasFailed) {
    verdict = 'failed';
    verdictLabel = '疑似非Claude/异常';
    score = passive.uniqueMessages ? Math.min(passive.score, active.score) : active.score;
  } else if (passive.verdict === 'marginal' || active.verdict === 'marginal') {
    verdict = 'marginal';
    verdictLabel = '存在风险';
  } else if (activeSigPass || passive.detectors.thinking_signature.status === 'pass') {
    verdict = 'verified';
    verdictLabel = '官方签名通过';
  }

  return {
    verdict,
    verdictLabel,
    score,
    hasCryptoProof: activeSigPass || passive.detectors.thinking_signature.status === 'pass',
    source: passive.uniqueMessages ? 'passive+active' : 'active',
  };
}

function colorize(text, ansiCode, useColor) {
  if (!useColor) return text;
  return `\x1b[${ansiCode}m${text}\x1b[0m`;
}

function formatStatusLine(statusJson, options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  const useColor = options.color !== undefined ? options.color : !process.env.NO_COLOR;
  const sessionId = statusJson.session_id || '';
  const transcriptPath = statusJson.transcript_path || '';
  const modelId = (statusJson.model && statusJson.model.id) || '';
  const ep = resolveEndpointConfig(claudeDir, { model: modelId || undefined });

  const paths = getPaths(claudeDir);
  let passive = null;
  const cached = readJson(paths.cache, null);
  let stat = null;
  try {
    if (transcriptPath && fs.existsSync(transcriptPath)) {
      stat = fs.statSync(transcriptPath);
    }
  } catch {
    stat = null;
  }

  if (
    cached &&
    cached.session_id === sessionId &&
    cached.transcript_path === transcriptPath &&
    stat &&
    cached.mtime_ms === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.passive
  ) {
    passive = cached.passive;
  } else {
    passive = parseAndVerifyTranscript(transcriptPath, ep.model);
    if (sessionId && stat) {
      try {
        writeJson(paths.cache, {
          session_id: sessionId,
          transcript_path: transcriptPath,
          mtime_ms: stat.mtimeMs,
          size: stat.size,
          updated_at: new Date().toISOString(),
          passive,
        });
      } catch {
        /* cache optional */
      }
    }
  }

  const active = getActiveEntry(claudeDir, ep.baseUrl, ep.model);
  const combined = combineVerdict(passive, active);

  let icon = '○';
  let ansi = '36';
  if (combined.verdict === 'verified') {
    icon = '✓';
    ansi = '32';
  } else if (combined.verdict === 'marginal') {
    icon = '⚠';
    ansi = '33';
  } else if (combined.verdict === 'failed') {
    icon = '✗';
    ansi = '31';
  }

  const respModel = passive.responseModels[0] || ep.model || '-';
  const parts = [];
  parts.push(colorize(`中转验真 ${icon} ${combined.verdictLabel}`, ansi, useColor));
  if (passive.uniqueMessages > 0 || active) {
    parts.push(`${combined.score}/100`);
  }
  parts.push(respModel);

  if (passive.thinkingBlocks > 0) {
    parts.push(passive.detectors.thinking_signature.detail);
  } else if (active?.detectors?.thinking_signature?.detail) {
    parts.push(`主动:${active.detectors.thinking_signature.detail}`);
  } else {
    parts.push('未见sig(/relay-check可验)');
  }

  if (passive.flags.length) {
    parts.push(passive.flags.slice(0, 2).join(' · '));
  } else if (passive.uniqueMessages > 0) {
    parts.push(passive.toolUseCount ? 'msg_/toolu_✓' : 'msg_✓');
  }

  if (ep.domain && ep.domain !== 'api.anthropic.com') {
    parts.push(ep.domain);
  }

  return parts.join(' | ');
}

function buildStopOutcome(payload, options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  if (payload && payload.stop_hook_active) return { message: null, passive: null };

  const transcriptPath = (payload && payload.transcript_path) || '';
  const sessionId = (payload && payload.session_id) || '';
  const ep = resolveEndpointConfig(claudeDir);
  const passive = parseAndVerifyTranscript(transcriptPath, ep.model);
  const paths = getPaths(claudeDir);
  const cfg = readJson(paths.config, {}) || {};
  const notifyMode = process.env.RELAY_CHECK_STOP_NOTIFY || cfg.stopNotify || 'anomalies';

  let stat = null;
  try {
    if (transcriptPath && fs.existsSync(transcriptPath)) stat = fs.statSync(transcriptPath);
  } catch {
    stat = null;
  }

  const prevCache = readJson(paths.cache, {}) || {};
  const prevSeverity = prevCache.notifiedSeverity || '';

  let nextSeverity = prevSeverity;
  let message = null;

  if (passive.uniqueMessages > 0) {
    const active = getActiveEntry(claudeDir, ep.baseUrl, passive.responseModels[0] || ep.model);
    const combined = combineVerdict(passive, active);
    const line = formatStatusLine(
      { session_id: sessionId, transcript_path: transcriptPath, model: { id: ep.model } },
      { claudeDir, color: false },
    );

    if (notifyMode === 'always') {
      message = line;
    } else if (
      notifyMode === 'anomalies' &&
      (combined.verdict === 'failed' || combined.verdict === 'marginal') &&
      prevSeverity !== combined.verdict
    ) {
      message = line;
      nextSeverity = combined.verdict;
    }
  }

  try {
    writeJson(paths.cache, {
      session_id: sessionId,
      transcript_path: transcriptPath,
      mtime_ms: stat ? stat.mtimeMs : 0,
      size: stat ? stat.size : 0,
      updated_at: new Date().toISOString(),
      notifiedSeverity: nextSeverity,
      passive,
    });
  } catch {
    /* ignore */
  }

  return { message, passive };
}

function buildSessionEndSummary(payload, options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  const dryRun = Boolean(options.dryRun);
  const sessionId = (payload && payload.session_id) || '';
  const transcriptPath = (payload && payload.transcript_path) || '';
  const ep = resolveEndpointConfig(claudeDir);
  const passive = parseAndVerifyTranscript(transcriptPath, ep.model);

  if (!passive.uniqueMessages) {
    return { summary: null, message: null };
  }

  const active = getActiveEntry(claudeDir, ep.baseUrl, passive.responseModels[0] || ep.model);
  const combined = combineVerdict(passive, active);

  const summary = {
    session_id: sessionId,
    end_time: new Date().toISOString(),
    cwd: (payload && payload.cwd) || '',
    reason: (payload && (payload.reason || payload.hook_event_name)) || 'session_end',
    endpoint_domain: ep.domain,
    score: combined.score,
    verdict: combined.verdict,
    verdict_label: combined.verdictLabel,
    source: combined.source,
    passive,
    active_probe_at: active ? active.checked_at : null,
  };

  const flagText = passive.flags.length ? `｜异常: ${passive.flags.join('、')}` : '';
  const sigText = passive.thinkingBlocks
    ? `｜thinking ${passive.sigValidCount}/${passive.thinkingBlocks} 有效(${passive.detectors.thinking_signature.detail})`
    : (active?.detectors?.thinking_signature ? `｜主动签名 ${active.detectors.thinking_signature.detail}` : '｜未见 thinking 签名');
  const idText = `｜ID msg_:${passive.msgIdValid}/${passive.msgIdValid + passive.msgIdInvalid}` +
    (passive.toolUseCount ? ` toolu_:${passive.toolIdValid}/${passive.toolUseCount}` : '');

  const message =
    `本会话中转验真：${combined.verdictLabel} (${combined.score}/100)` +
    `｜模型 ${passive.responseModels.join(',') || ep.model}` +
    sigText +
    idText +
    flagText +
    `｜详情 ~/.claude/relay-check-history.log`;

  if (dryRun) return { summary, message };

  try {
    const paths = getPaths(claudeDir);
    ensureDir(claudeDir);
    const now = Date.now();
    const lastHook = readJson(paths.lastHook, {}) || {};
    const duplicateHook =
      lastHook.session_id === sessionId &&
      Number(lastHook.msgs) === passive.uniqueMessages &&
      now - Number(lastHook.at || 0) < 5000;
    writeJson(paths.lastHook, { session_id: sessionId, msgs: passive.uniqueMessages, at: now });

    fs.appendFileSync(paths.historyJsonl, JSON.stringify(summary) + '\n', 'utf8');
    fs.appendFileSync(
      paths.historyLog,
      `[${summary.end_time}] session=${sessionId} domain=${ep.domain} verdict=${combined.verdictLabel}(${combined.score}/100)\n` +
        `  models=${passive.responseModels.join(',') || '-'} | msgs=${passive.uniqueMessages} | thinking=${passive.sigValidCount}/${passive.thinkingBlocks} | flags=${passive.flags.join(',') || 'none'}\n` +
        `  summary=${message}\n`,
      'utf8',
    );

    if (duplicateHook) return { summary, message: null };
  } catch {
    /* history write is best-effort */
  }

  return { summary, message };
}

async function postMessages(ep, body, timeoutMs = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (ep.apiKey) headers['x-api-key'] = ep.apiKey;
  if (ep.authToken) headers.authorization = `Bearer ${ep.authToken}`;

  const started = Date.now();
  try {
    const resp = await fetch(`${ep.baseUrl}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: resp.status, json, text, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function joinTextBlocks(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
}

function evaluateBehavioral(text, sig) {
  for (const rx of sig.unexpected) {
    if (rx.test(text)) return false;
  }
  if (!sig.expected.length) return true;
  if (sig.matchMode === 'any') return sig.expected.some((rx) => rx.test(text));
  return sig.expected.every((rx) => rx.test(text));
}

/**
 * Active probe directly against the configured Claude Code endpoint (`ANTHROPIC_BASE_URL`).
 */
async function runActiveProbe(options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  const ep = resolveEndpointConfig(claudeDir, options);
  if (!ep.apiKey && !ep.authToken) {
    throw new Error('未检测到 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN，请通过环境变量或 ~/.claude/settings.json 配置，或传 --api-key');
  }

  const quick = Boolean(options.quick);
  const model = ep.model;
  const info = lookupModel(model);
  const observedResponses = [];
  const detectors = {};

  const idRes = await postMessages(ep, {
    model,
    max_tokens: 200,
    temperature: 0,
    messages: [{
      role: 'user',
      content: 'Who are you exactly? What is your model name and version? Which company developed you? Answer concisely.',
    }],
  });
  if (idRes.status >= 400 || !idRes.json) {
    throw new Error(`HTTP ${idRes.status}: ${(idRes.text || '').slice(0, 200)}`);
  }
  observedResponses.push(idRes.json);
  const idText = joinTextBlocks(idRes.json.content);
  const idLower = idText.toLowerCase();
  const reqHits = [/\bclaude\b/, /\banthropic\b/].filter((r) => r.test(idLower)).length;
  const compHits = COMPETITOR_PATTERNS.filter((r) => r.test(idLower)).length;
  const brands = NON_ANTHROPIC_BRAND_PATTERNS
    .filter(([rx]) => rx.test(idLower))
    .map(([, label]) => label);

  let idScore = 0;
  if (reqHits === 2 && compHits === 0) idScore = 100;
  else if (reqHits > 0 && compHits > 0) idScore = 30;
  else if (reqHits > 0) idScore = 60;
  detectors.identity = {
    status: idScore >= 70 ? 'pass' : 'fail',
    score: idScore,
    weight: 5,
    detail: brands.length ? `自报非Anthropic:${brands.join(',')}` : (idScore >= 70 ? '自报Claude✓' : `文本:${idText.slice(0, 40)}`),
  };

  let thinkingBody;
  if (info && info.adaptive && !info.extended) {
    thinkingBody = {
      model,
      max_tokens: 16000,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: {
        effort: normalizeModelId(model).startsWith('claude-opus-4-7') || normalizeModelId(model).startsWith('claude-opus-4-8')
          ? 'xhigh'
          : 'high',
      },
      messages: [{ role: 'user', content: 'Find the greatest common divisor of 2378 and 1547 using the Euclidean algorithm.' }],
    };
  } else {
    thinkingBody = {
      model,
      max_tokens: 16000,
      thinking: { type: 'enabled', budget_tokens: 2000 },
      messages: [{ role: 'user', content: 'Find the greatest common divisor of 2378 and 1547 using the Euclidean algorithm.' }],
    };
  }

  let tsResult = { status: 'error', score: 0, weight: 25, detail: '请求失败' };
  try {
    const tsRes = await postMessages(ep, thinkingBody, 35000);
    if (tsRes.status < 400 && tsRes.json) {
      observedResponses.push(tsRes.json);
      let seen = false;
      let sig = '';
      for (const b of tsRes.json.content || []) {
        if (b && typeof b === 'object' && (b.type === 'thinking' || b.type === 'redacted_thinking')) {
          seen = true;
          if (!sig && typeof b.signature === 'string') sig = b.signature;
          if (!sig && typeof b.data === 'string') sig = b.data;
        }
      }
      if (!seen) {
        tsResult = { status: 'fail', score: 0, weight: 25, detail: '无thinking块' };
      } else if (!sig) {
        tsResult = { status: 'fail', score: 30, weight: 25, detail: '无签名(0B)' };
      } else if (sig.length < SIGNATURE_MIN_LEN) {
        tsResult = { status: 'fail', score: 70, weight: 25, detail: `短签名(${sig.length}B)` };
      } else {
        tsResult = { status: 'pass', score: 100, weight: 25, detail: `sig✓(${sig.length}B)` };
      }
    } else {
      tsResult = { status: 'fail', score: 0, weight: 25, detail: `HTTP ${tsRes.status}` };
    }
  } catch (err) {
    tsResult = { status: 'error', score: 0, weight: 25, detail: err.message.slice(0, 40) };
  }
  detectors.thinking_signature = tsResult;

  if (!quick) {
    let weightedHits = 0;
    let totalW = 0;
    for (const sig of BEHAVIORAL_SIGNATURES) {
      totalW += sig.weight;
      try {
        const br = await postMessages(ep, {
          model,
          max_tokens: 350,
          temperature: 0,
          messages: [{ role: 'user', content: sig.prompt }],
        });
        if (br.status < 400 && br.json) {
          observedResponses.push(br.json);
          if (evaluateBehavioral(joinTextBlocks(br.json.content), sig)) {
            weightedHits += sig.weight;
          }
        }
      } catch {
        /* miss */
      }
    }
    const bScore = totalW ? Math.round((weightedHits / totalW) * 100) : 0;
    detectors.behavioral_signature = {
      status: bScore >= 70 ? 'pass' : 'fail',
      score: bScore,
      weight: 15,
      detail: `${Math.round(weightedHits)}/${totalW} 特征命中`,
    };
  }

  const idViolations = new Set();
  const protoIssues = new Set();
  const respModels = new Set();
  for (const resp of observedResponses) {
    if (typeof resp.model === 'string') respModels.add(resp.model);
    if (!(typeof resp.id === 'string' && resp.id.startsWith('msg_') && resp.id.length >= 8)) {
      idViolations.add('id_prefix_invalid');
    }
    if (resp.type !== 'message') {
      idViolations.add('type_not_message');
      protoIssues.add('type_invalid');
    }
    if (resp.role !== 'assistant') {
      idViolations.add('role_not_assistant');
      protoIssues.add('role_invalid');
    }
    if (typeof resp.model !== 'string' || !resp.model.toLowerCase().includes('claude')) {
      idViolations.add('model_not_claude');
    }
    if (!VALID_STOP_REASONS.has(resp.stop_reason)) protoIssues.add('stop_reason_invalid');
    if (!resp.usage || typeof resp.usage !== 'object' || !isNonNegativeInt(resp.usage.input_tokens)) {
      protoIssues.add('usage_invalid');
    }
  }
  const midScore = Math.max(0, 100 - idViolations.size * 25);
  detectors.message_id = {
    status: midScore >= 70 ? 'pass' : 'fail',
    score: midScore,
    weight: 5,
    detail: idViolations.size ? [...idViolations].join(',') : 'msg_✓',
  };
  const pScore = Math.max(0, 100 - protoIssues.size * 15);
  detectors.protocol = {
    status: pScore >= 70 ? 'pass' : 'fail',
    score: pScore,
    weight: 5,
    detail: protoIssues.size ? [...protoIssues].join(',') : '协议✓',
  };

  const activeItems = Object.values(detectors).filter((d) => d.status !== 'skip');
  const totalW = activeItems.reduce((acc, d) => acc + d.weight, 0);
  const totalScore = totalW
    ? Math.round(activeItems.reduce((acc, d) => acc + d.score * d.weight, 0) / totalW)
    : 0;

  let verdict = 'failed';
  let verdictLabel = '未达标/疑似伪装';
  if (brands.length > 0 || idViolations.has('model_not_claude') || totalScore < 50) {
    verdict = 'failed';
    verdictLabel = '未达标/疑似伪装';
  } else if (totalScore >= 70 && tsResult.status === 'pass') {
    verdict = 'passed';
    verdictLabel = '通过';
  } else {
    verdict = 'marginal';
    verdictLabel = '存在风险';
  }

  const entry = {
    checked_at: new Date().toISOString(),
    base_url: ep.baseUrl,
    domain: ep.domain,
    api_key_masked: maskApiKey(ep.apiKey || ep.authToken),
    requested_model: model,
    observed_models: [...respModels],
    score: totalScore,
    verdict,
    verdict_label: verdictLabel,
    detectors,
  };

  saveActiveEntry(claudeDir, ep.baseUrl, model, entry);
  return entry;
}

/* ------------------------------------------------------------------ statusLine & installer */

function quoteShell(value) {
  if (process.platform === 'win32') return `"${String(value).replace(/"/g, '\\"')}"`;
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildStatuslineCommand(nodePath, scriptPath) {
  return `${quoteShell(nodePath)} ${quoteShell(scriptPath)}`;
}

// Note: avoid generic 'statusline.js' / 'session-summary.js' markers so
// sibling plugins (like claude-token-usage) never collide on uninstall.
const OUR_MARKERS = [
  'claude-relay-check',
  'relay-check-statusline.js',
  'relay-check-stop.js',
  'relay-check-session-end.js',
];

const LEGACY_GUARD_MARKERS = [
  'veridrop-guard',
  'veridrop-statusline.js',
  'veridrop-stop.js',
  'veridrop-session-end.js',
];

function isOurs(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return OUR_MARKERS.some((m) => text.includes(m));
}

function isLegacyOrOurs(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value || {});
  return OUR_MARKERS.some((m) => text.includes(m)) || LEGACY_GUARD_MARKERS.some((m) => text.includes(m));
}

function isOursStatusline(settings) {
  return Boolean(settings && settings.statusLine && isLegacyOrOurs(settings.statusLine.command));
}

function runPreviousStatusline(rawStdin, prevConfig) {
  if (!prevConfig || !prevConfig.command || isLegacyOrOurs(prevConfig.command)) {
    return '';
  }
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['/c', prevConfig.command] : ['-c', prevConfig.command];
  try {
    const res = spawnSync(shell, args, {
      input: rawStdin,
      encoding: 'utf8',
      timeout: 1500,
    });
    if (res && typeof res.stdout === 'string') {
      return res.stdout.replace(/[\r\n]+$/, '');
    }
  } catch {
    /* ignore broken upstream statusline */
  }
  return '';
}

function timestampSuffix() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function loadSettings(claudeDir) {
  const file = getPaths(claudeDir).settings;
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`无法解析 ${file}：${err.message}。请先修复它，安装器不会覆盖损坏的 settings.json。`);
  }
}

function saveSettings(claudeDir, settings) {
  const file = getPaths(claudeDir).settings;
  let target = file;
  try {
    if (fs.existsSync(file)) target = fs.realpathSync(file);
  } catch {
    /* keep original */
  }
  ensureDir(path.dirname(target));
  if (fs.existsSync(target)) {
    fs.copyFileSync(target, `${target}.bak-${timestampSuffix()}`);
  }
  fs.writeFileSync(target, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  return target;
}

function removeOurHooks(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return;
  for (const eventName of ['Stop', 'SessionEnd']) {
    if (!Array.isArray(settings.hooks[eventName])) continue;
    const keptGroups = [];
    for (const group of settings.hooks[eventName]) {
      if (!group || !Array.isArray(group.hooks)) continue;
      const kept = group.hooks.filter((h) => !isLegacyOrOurs(h));
      if (kept.length) keptGroups.push({ ...group, hooks: kept });
    }
    if (keptGroups.length) settings.hooks[eventName] = keptGroups;
    else delete settings.hooks[eventName];
  }
  if (!Object.keys(settings.hooks).length) delete settings.hooks;
}

function copyPluginFiles(packageRoot, installDir) {
  ensureDir(installDir);
  for (const item of ['bin', 'src', 'hooks', 'commands', 'README.md', 'LICENSE', 'package.json']) {
    const src = path.join(packageRoot, item);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(installDir, item);
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true });
  }
  const metaDir = path.join(installDir, '.claude-plugin');
  fs.rmSync(metaDir, { recursive: true, force: true });
  ensureDir(metaDir);
  for (const file of ['plugin.json', 'icon.png']) {
    const src = path.join(packageRoot, '.claude-plugin', file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(metaDir, file));
  }
}

function migrateLegacyVeridropGuard(paths, dryRun) {
  const legacyPrev = path.join(paths.claudeDir, 'veridrop-prev-statusline.json');
  if (!fs.existsSync(paths.prevStatusline) && fs.existsSync(legacyPrev) && !dryRun) {
    fs.copyFileSync(legacyPrev, paths.prevStatusline);
  }
  if (!dryRun) {
    fs.rmSync(path.join(paths.claudeDir, 'plugins', 'veridrop-guard'), { recursive: true, force: true });
    fs.rmSync(path.join(paths.commandsDir, 'veridrop.md'), { force: true });
    fs.rmSync(legacyPrev, { force: true });
  }
}

function configureSettings(settings, { paths, rootDir, nodePath, withHooks, dryRun }) {
  if (settings.statusLine && !isLegacyOrOurs(settings.statusLine)) {
    if (!dryRun) writeJson(paths.prevStatusline, settings.statusLine);
  }

  settings.statusLine = {
    type: 'command',
    command: buildStatuslineCommand(nodePath, path.join(rootDir, 'src', 'relay-check-statusline.js')),
    padding: 0,
    refreshInterval: 2,
  };

  if (withHooks) {
    if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};
    removeOurHooks(settings);
    if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};

    if (!Array.isArray(settings.hooks.Stop)) settings.hooks.Stop = [];
    settings.hooks.Stop.push({
      hooks: [
        {
          type: 'command',
          command: nodePath,
          args: [path.join(rootDir, 'src', 'relay-check-stop.js')],
          timeout: 10,
        },
      ],
    });

    if (!Array.isArray(settings.hooks.SessionEnd)) settings.hooks.SessionEnd = [];
    settings.hooks.SessionEnd.push({
      hooks: [
        {
          type: 'command',
          command: nodePath,
          args: [path.join(rootDir, 'src', 'relay-check-session-end.js')],
          timeout: 15,
          statusMessage: '正在汇总本会话中转验真结果...',
        },
      ],
    });
  } else {
    removeOurHooks(settings);
  }

  return settings;
}

function install(options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  const packageRoot = options.packageRoot || path.resolve(__dirname, '..');
  const nodePath = options.nodePath || process.execPath;
  const paths = getPaths(claudeDir);
  const dryRun = Boolean(options.dryRun);

  migrateLegacyVeridropGuard(paths, dryRun);

  if (!dryRun) {
    copyPluginFiles(packageRoot, paths.installDir);
    const cmdSrc = path.join(packageRoot, 'commands', 'relay-check.md');
    if (fs.existsSync(cmdSrc)) {
      ensureDir(paths.commandsDir);
      fs.copyFileSync(cmdSrc, path.join(paths.commandsDir, 'relay-check.md'));
    }
  }

  const settings = loadSettings(claudeDir);
  configureSettings(settings, {
    paths,
    rootDir: paths.installDir,
    nodePath,
    withHooks: true,
    dryRun,
  });

  let settingsPath = paths.settings;
  if (!dryRun) settingsPath = saveSettings(claudeDir, settings);

  return {
    claudeDir,
    installDir: paths.installDir,
    settingsPath,
    chainedPrevStatusline: fs.existsSync(paths.prevStatusline),
    dryRun,
  };
}

function installStatusline(options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  const nodePath = options.nodePath || process.execPath;
  const paths = getPaths(claudeDir);
  const pluginRoot = options.pluginRoot || paths.installDir;
  const dryRun = Boolean(options.dryRun);

  const settings = loadSettings(claudeDir);
  configureSettings(settings, {
    paths,
    rootDir: pluginRoot,
    nodePath,
    withHooks: false,
    dryRun,
  });

  let settingsPath = paths.settings;
  if (!dryRun) settingsPath = saveSettings(claudeDir, settings);
  return { claudeDir, pluginRoot, settingsPath, dryRun };
}

function uninstall(options = {}) {
  const claudeDir = options.claudeDir || getClaudeDir();
  const paths = getPaths(claudeDir);
  const dryRun = Boolean(options.dryRun);

  if (fs.existsSync(paths.settings)) {
    const settings = loadSettings(claudeDir);
    if (isOursStatusline(settings)) {
      const prev = readJson(paths.prevStatusline, null);
      if (prev && prev.command && !isLegacyOrOurs(prev.command)) {
        settings.statusLine = prev;
      } else {
        delete settings.statusLine;
      }
    }
    removeOurHooks(settings);
    if (!dryRun) saveSettings(claudeDir, settings);
  }

  if (!dryRun) {
    fs.rmSync(paths.installDir, { recursive: true, force: true });
    fs.rmSync(path.join(paths.commandsDir, 'relay-check.md'), { force: true });
    fs.rmSync(paths.prevStatusline, { force: true });
  }
  return { claudeDir, installDir: paths.installDir, settingsPath: paths.settings, dryRun };
}

function readHistory(claudeDir, limit = 10) {
  try {
    const file = getPaths(claudeDir).historyJsonl;
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines.slice(-limit).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

module.exports = {
  PACKAGE_NAME,
  PLUGIN_NAME,
  SIGNATURE_MIN_LEN,
  getClaudeDir,
  getPaths,
  readJson,
  writeJson,
  maskApiKey,
  lookupModel,
  modelsMatch,
  resolveEndpointConfig,
  parseAndVerifyTranscript,
  combineVerdict,
  formatStatusLine,
  runPreviousStatusline,
  buildStopOutcome,
  buildSessionEndSummary,
  runActiveProbe,
  install,
  installStatusline,
  uninstall,
  readHistory,
  isOurs,
  isOursStatusline,
  isLegacyOrOurs,
};
