#!/usr/bin/env node
'use strict';

const fs = require('fs');
const lib = require('./relay-check-lib');

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8');
} catch {
  /* no stdin */
}

let payload = {};
try {
  payload = JSON.parse(raw);
} catch {
  payload = {};
}

const dryRun = process.argv.includes('--dry-run');
try {
  const { message } = lib.buildSessionEndSummary(payload, { dryRun });
  if (message) {
    process.stdout.write(JSON.stringify({ systemMessage: message }) + '\n');
  }
} catch (err) {
  process.stdout.write(JSON.stringify({ systemMessage: `中转验真汇总失败: ${err.message}` }) + '\n');
}
