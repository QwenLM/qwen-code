/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { FAKE_MODEL, runQwen } from './helpers/run-qwen.js';

describe('auth', () => {
  it('[H-AUTH-env] OPENAI_* environment variables alone are enough', async () => {
    const r = await runQwen({
      args: ['-p', 'say hi'],
      auth: 'openai-env',
      model: [reply('hi')],
    });
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(r.model.requests[0]?.model).toBe(FAKE_MODEL);
  });

  it('[H-ARG-auth-type] --auth-type openai is accepted', async () => {
    const r = await runQwen({
      args: ['--auth-type', 'openai', '-p', 'say hi'],
      model: [reply('hi')],
    });
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.stdout).toBe('hi\n');
  });

  it('[T1-env-legacy-model] legacy selectedType=openai and model.name use OPENAI_* env vars (#23748)', async () => {
    const r = await runQwen({
      args: ['-p', 'say hi'],
      auth: 'openai-env',
      settings: {
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'legacy-configured-model' },
      },
      model: [reply('hi')],
    });
    expect(r.exitCode, 'exit code').toBe(0);
    expect(r.stdout).toBe('hi\n');
    expect(r.model.requests[0]?.model).toBe('legacy-configured-model');
  });

  it('[T1-env-no-hijack] OPENAI_* env vars do not hijack a non-OpenAI selectedType (#23748)', async () => {
    const r = await runQwen({
      args: ['-p', 'say hi'],
      auth: 'openai-env',
      settings: {
        security: { auth: { selectedType: 'qwen-oauth' } },
      },
      model: [reply('should not be called')],
    });
    expect(r.timedOut, 'timed out').toBe(false);
    expect(r.exitCode, 'exit code').not.toBe(0);
    expect(r.model.requests, 'model requests').toHaveLength(0);
  });
});
