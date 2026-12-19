/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { appendFileSync } from 'node:fs';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Reporter } from 'vitest/node';

const root = fileURLToPath(new URL('.', import.meta.url));

export function caseTimings(output?: string): Reporter[] {
  if (!output) return [];
  // Bulk, serial and retried suites run in separate Vitest processes.
  const invocation = process.pid;
  let disabled = false;
  return [
    {
      onTestCaseResult(test) {
        if (disabled) return;
        const diagnostic = test.diagnostic();
        if (!diagnostic) return;
        const row = {
          sha: process.env['GITHUB_SHA'],
          runner: process.env['RUNNER_ENVIRONMENT'],
          os: process.platform,
          shard: process.env['QWEN_E2E_SHARD'],
          sandbox: process.env['QWEN_SANDBOX'],
          unified: process.env['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'],
          kernel: process.env['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'],
          invocation,
          file: relative(root, test.module.moduleId),
          name: test.fullName,
          state: test.result().state,
          startMs: diagnostic.startTime,
          durationMs: diagnostic.duration,
          retries: diagnostic.retryCount,
        };
        try {
          appendFileSync(output, JSON.stringify(row) + '\n');
        } catch {
          disabled = true;
          console.warn('Could not save E2E case timings for this invocation.');
        }
      },
    },
  ];
}
