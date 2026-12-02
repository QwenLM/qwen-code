/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect } from 'vitest';
import { reply, type Step } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { SHELL_SCRIPT, runQwen, type Observation } from './helpers/run-qwen.js';

// The contract is only "non-zero exit, error on stderr, nothing on stdout";
// the specific 0.28 exit codes (52, 53, ...) are accepted differences.
function expectFailure(r: Observation, stderrPattern: RegExp): void {
  expect(r.timedOut, 'timed out').toBe(false);
  expect(r.exitCode, 'exit code').not.toBe(0);
  expect(r.stderr, 'stderr').toMatch(stderrPattern);
  expect(r.stdout, 'stdout').toBe('');
}

// Enough steps for the CLI's retries.
const repeat = (step: Step): Step[] => Array.from({ length: 10 }, () => step);

describe('errors exit non-zero and go to stderr', () => {
  pending(
    '[H-EXIT-1] the gateway reports an error inside the stream',
    [/exit code: expected \+0 not to be \+0/, /upstream boom/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        model: [{ kind: 'stream-error', message: 'upstream boom' }],
      });
      expectFailure(r, /upstream boom/);
    },
  );

  pending(
    '[H-EXIT-1] the gateway answers HTTP 500',
    [/stderr: expected '' to match/, /HTTP 500/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        model: repeat({ kind: 'http-error', status: 500 }),
      });
      expectFailure(r, /500/);
    },
  );

  pending(
    '[H-EXIT-1] the stream disconnects',
    [/stderr: expected '' to match/, /fetch failed/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        model: repeat({ kind: 'disconnect' }),
      });
      expectFailure(r, /\S/);
    },
  );

  pending(
    '[H-EXIT-53][H-ARG-max-session-turns] --max-session-turns is reached',
    [/stderr: expected '' to match/, /Reached maximum number of turns \(1\)/],
    async () => {
      const r = await runQwen({
        args: ['--yolo', '--max-session-turns', '1', '-p', 'go'],
        model: SHELL_SCRIPT,
      });
      // The model must be reached: an "unknown option" error also names turns.
      expect(r.model.requests.length, 'model requests').toBeGreaterThan(0);
      expectFailure(r, /turn/i);
    },
  );

  pending(
    '[H-EXIT-42] there is no input',
    [/stderr: expected '' to match/],
    async () => {
      const r = await runQwen({ args: [], model: [reply('hi')] });
      expectFailure(r, /\S/);
      expect(r.model.requests).toHaveLength(0);
    },
  );

  pending(
    '[H-AUTH-missing][H-ARG-model] -m with no provider at all fails loudly',
    [/stderr: expected '' to match/, /A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: ['-m', 'some-model', '-p', 'say hi'],
        auth: 'none',
      });
      expectFailure(r, /\S/);
      expect(r.model.requests).toHaveLength(0);
    },
  );
});
