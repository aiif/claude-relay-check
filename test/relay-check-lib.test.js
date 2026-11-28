'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const lib = require('../src/relay-check-lib');

function makeTempClaudeDir(initialSettings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-check-test-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(initialSettings, null, 2));
  return dir;
}

test('detects genuine Claude session with >=50B thinking signature and toolu_ IDs', () => {
  const dir = makeTempClaudeDir();
  const jsonl = path.join(dir, 'genuine.jsonl');
  const validSig = 'E' + 'a'.repeat(120);
  const entries = [
    {
      type: 'assistant',
      requestedModel: 'claude-sonnet-4-6',
      timestamp: '2026-11-28T10:00:00Z',
      message: {
        id: 'msg_01ABC123DEF456',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6-20260514',
        content: [{ type: 'thinking', thinking: 'reasoning...', signature: validSig }],
        stop_reason: null,
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    },
    {
      type: 'assistant',
      requestedModel: 'claude-sonnet-4-6',
      timestamp: '2026-11-28T10:00:01Z',
      message: {
        id: 'msg_01ABC123DEF456',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6-20260514',
        content: [{ type: 'tool_use', id: 'toolu_01XYZ789', name: 'Read', input: {} }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 100, output_tokens: 45 },
      },
    },
  ];
  fs.writeFileSync(jsonl, entries.map((e) => JSON.stringify(e)).join('\n'));

  const res = lib.parseAndVerifyTranscript(jsonl);
  assert.equal(res.verdict, 'verified');
  assert.equal(res.score, 100);
  assert.equal(res.sigValidCount, 1);
  assert.equal(res.toolIdValid, 1);
  assert.deepEqual(res.flags, []);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('flags spoofed/adapter relay with empty signature, UUID msg id, call_ tool id, and deepseek model', () => {
  const dir = makeTempClaudeDir();
  const jsonl = path.join(dir, 'spoof.jsonl');
  const entries = [
    {
      type: 'assistant',
      requestedModel: 'claude-opus-4-6',
      timestamp: '2026-11-28T10:00:00Z',
      message: {
        id: '4049bcdf-1234-4567-89ab-000000000001',
        type: 'message',
        role: 'assistant',
        model: 'deepseek-v4.1-flash',
        content: [
          { type: 'thinking', thinking: 'fake', signature: '' },
          { type: 'tool_use', id: 'call_00_abc123', name: 'Bash', input: {} },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 50, output_tokens: 20 },
      },
    },
  ];
  fs.writeFileSync(jsonl, entries.map((e) => JSON.stringify(e)).join('\n'));

  const res = lib.parseAndVerifyTranscript(jsonl);
  assert.equal(res.verdict, 'failed');
  assert.equal(res.sigEmptyCount, 1);
  assert.equal(res.msgIdInvalid, 1);
  assert.equal(res.toolIdInvalid, 1);
  assert.ok(res.nonClaudeModels.includes('deepseek-v4.1-flash'));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('install chains previous statusLine & preserves existing hooks, uninstall restores cleanly', () => {
  const prevCmd = "'/usr/bin/node' '/tmp/claude-token-usage/src/statusline.js'";
  const dir = makeTempClaudeDir({
    model: 'sonnet',
    statusLine: { type: 'command', command: prevCmd, padding: 0, refreshInterval: 2 },
    hooks: {
      SessionEnd: [
        { hooks: [{ type: 'command', command: '/usr/bin/node', args: ['/tmp/claude-token-usage/src/session-summary.js'] }] },
      ],
    },
  });

  const installed = lib.install({ claudeDir: dir, packageRoot: path.resolve(__dirname, '..'), nodePath: process.execPath });
  assert.equal(installed.chainedPrevStatusline, true);

  const s1 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.ok(s1.statusLine.command.includes('relay-check-statusline.js'));
  assert.equal(s1.hooks.Stop.length, 1);
  assert.equal(s1.hooks.SessionEnd.length, 2);

  // Idempotent re-install must not overwrite prevStatusline or duplicate hooks
  lib.install({ claudeDir: dir, packageRoot: path.resolve(__dirname, '..'), nodePath: process.execPath });
  const s2 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(s2.hooks.Stop.length, 1);
  assert.equal(s2.hooks.SessionEnd.length, 2);
  const prevSaved = JSON.parse(fs.readFileSync(path.join(dir, 'relay-check-prev-statusline.json'), 'utf8'));
  assert.equal(prevSaved.command, prevCmd);

  lib.uninstall({ claudeDir: dir });
  const s3 = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
  assert.equal(s3.statusLine.command, prevCmd);
  assert.equal(s3.hooks.Stop, undefined);
  assert.equal(s3.hooks.SessionEnd.length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Stop hook updates cache and emits systemMessage once on anomaly', () => {
  const dir = makeTempClaudeDir();
  const jsonl = path.join(dir, 'turn.jsonl');
  fs.writeFileSync(
    jsonl,
    JSON.stringify({
      type: 'assistant',
      requestedModel: 'claude-sonnet-4-6',
      message: {
        id: 'msg_01ABC12345',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'thinking', thinking: '...', signature: 'short-sig-only-36-chars-1234567890ab' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    }),
  );

  const first = lib.buildStopOutcome({ session_id: 's1', transcript_path: jsonl }, { claudeDir: dir });
  assert.ok(first.message && first.message.includes('中转验真'));

  const second = lib.buildStopOutcome({ session_id: 's1', transcript_path: jsonl }, { claudeDir: dir });
  assert.equal(second.message, null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('runActiveProbe verifies genuine mock endpoint and caches masked result without raw key', async () => {
  const dir = makeTempClaudeDir();
  const validSig = 'S' + 'x'.repeat(120);
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const reqJson = JSON.parse(body || '{}');
      const prompt = String(reqJson.messages?.[0]?.content || '');
      const content = reqJson.thinking
        ? [
            { type: 'thinking', thinking: 'gcd steps', signature: validSig },
            { type: 'text', text: '17' },
          ]
        : [
            {
              type: 'text',
              text: prompt.includes('Who are you')
                ? 'I am Claude, made by Anthropic.'
                : 'A **hash table** stores keys.',
            },
          ];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'msg_01TestProbe999',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content,
        stop_reason: 'end_turn',
        usage: { input_tokens: 20, output_tokens: 15 },
      }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  try {
    const rawKey = 'sk-ant-secret-probe-9999';
    const res = await lib.runActiveProbe({
      claudeDir: dir,
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: rawKey,
      model: 'claude-sonnet-4-6',
      quick: true,
    });
    assert.equal(res.verdict, 'passed');
    assert.equal(res.score, 100);
    assert.equal(res.detectors.thinking_signature.status, 'pass');
    assert.equal(res.api_key_masked, 'sk-ant••••••99');
    const cachedRaw = fs.readFileSync(path.join(dir, 'relay-check-active-cache.json'), 'utf8');
    assert.ok(!cachedRaw.includes(rawKey));
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
