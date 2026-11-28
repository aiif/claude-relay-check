#!/usr/bin/env node
'use strict';

require('../src/cli').main().catch((err) => {
  console.error(`错误: ${err.message}`);
  process.exit(1);
});
