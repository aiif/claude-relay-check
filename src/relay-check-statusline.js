#!/usr/bin/env node
'use strict';

/**
 * Claude Code statusLine command.
 * Chains any pre-existing statusLine (e.g. @aiif/claude-token-usage) on line 1,
 * then prints live relay verification status directly below it.
 */

const fs = require('fs');
const lib = require('./relay-check-lib');

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  /* no stdin */
}

let data = {};
try {
  data = JSON.parse(raw);
} catch {
  data = {};
}

const claudeDir = lib.getClaudeDir();
const paths = lib.getPaths(claudeDir);
const prevStatusline = lib.readJson(paths.prevStatusline, null);

const lines = [];
const prevOutput = lib.runPreviousStatusline(raw, prevStatusline);
if (prevOutput) lines.push(prevOutput);

try {
  lines.push(lib.formatStatusLine(data, { claudeDir }));
} catch (err) {
  lines.push(`中转验真: 校验异常 (${err.message})`);
}

process.stdout.write(lines.join('\n') + '\n');
