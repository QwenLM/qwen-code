/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Vitest entry point bridging scripts/tests/check-contract-layout.test.mjs so
// `npm run test:scripts` executes the guard tests for
// scripts/check-contract-layout.js, scripts/lint.js, and
// managed-agent-public-api.openapi.json without editing CI workflows.
describe('check-contract-layout', () => {
  it('passes the node:test OpenAPI layout guard suite', () => {
    const suite = fileURLToPath(
      new URL('./check-contract-layout.test.mjs', import.meta.url),
    );
    const result = spawnSync(process.execPath, ['--test', suite], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
});
