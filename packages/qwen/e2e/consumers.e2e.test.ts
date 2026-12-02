/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { FAKE_MODEL, frames, runQwen } from './helpers/run-qwen.js';

// Each consumer's exact invocation, asserted the way that consumer reads
// the output.
describe('consumers', () => {
  pending(
    '[H-USE-action-qwen-ci-flaky-rerun][H-USE-action-qwen-issue-followup-bot] qwen-code-action: .[-1].result of the json output',
    [/exit code: expected 1 to be \+0/, /A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: [
          '--yolo',
          '--prompt',
          'say hi',
          '--channel=CI',
          '--output-format',
          'json',
        ],
        auth: 'openai-env',
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      const messages = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
      expect(Array.isArray(messages), 'json output is an array').toBe(true);
      expect(messages.at(-1)?.['result']).toBe('hi');
    },
  );

  pending(
    '[H-USE-workflow-qwen-triage] qwen-triage: .result of the last result frame',
    [/exit code: expected 1 to be \+0/, /A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: [
          '--auth-type',
          'openai',
          '--approval-mode',
          'yolo',
          '--model',
          FAKE_MODEL,
          '--prompt',
          'triage this',
          '--output-format',
          'stream-json',
        ],
        auth: 'openai-env',
        model: [reply('triaged')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      const results = frames(r.stdout).filter((f) => f['type'] === 'result');
      expect(results.at(-1)?.['result']).toBe('triaged');
    },
  );

  pending(
    '[H-USE-workflow-qwen-code-pr-review] qwen-code-pr-review: subtype and is_error of the last result frame',
    [/exit code: expected 1 to be \+0/, /A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: [
          '--auth-type',
          'openai',
          '--approval-mode',
          'yolo',
          '--model',
          FAKE_MODEL,
          '--append-system-prompt',
          'Store temporary files under TMPDIR.',
          '--prompt',
          'review this',
          '--output-format',
          'stream-json',
        ],
        auth: 'openai-env',
        model: [reply('reviewed')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      const results = frames(r.stdout).filter((f) => f['type'] === 'result');
      expect(results.at(-1)).toMatchObject({
        subtype: 'success',
        is_error: false,
      });
    },
  );
});
