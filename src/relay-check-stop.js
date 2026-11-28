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

try {
  const { message } = lib.buildStopOutcome(payload);
  if (message) {
    process.stdout.write(JSON.stringify({ continue: true, systemMessage: message }) + '\n');
  }
} catch {
  /* never block Claude Code Stop hook */
}
