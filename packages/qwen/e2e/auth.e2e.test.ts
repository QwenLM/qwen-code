/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { pending } from './helpers/pending.js';
import { FAKE_MODEL, runQwen } from './helpers/run-qwen.js';

describe('auth', () => {
  pending(
    '[H-AUTH-env] OPENAI_* environment variables alone are enough',
    [/A session ModelProvider is required/],
    async () => {
      const r = await runQwen({
        args: ['-p', 'say hi'],
        auth: 'openai-env',
        model: [reply('hi')],
      });
      expect(r.exitCode, 'exit code').toBe(0);
      expect(r.stdout).toBe('hi\n');
      expect(r.model.requests[0]?.model).toBe(FAKE_MODEL);
    },
  );

  it('[H-ARG-auth-type] --auth-type openai is accepted', async () => {
    const r = await runQwen({
      args: ['--auth-type', 'openai', '-p', 'say hi'],
      model: [reply('hi')],
    });
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.stdout).toBe('hi\n');
  });
});
