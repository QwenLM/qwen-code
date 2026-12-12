/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import { ModelsConfig } from './modelsConfig.js';

describe('ModelsConfig same-id multi-baseUrl refresh', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('requires ContentGenerator refresh when switching from the second same-id baseUrl entry back to the first', async () => {
    vi.stubEnv('CLIPROXY_API_KEY', 'key-a');
    vi.stubEnv('CLIPROXY_API_KEY_GG', 'key-b');
    const changed = vi.fn();
    const modelsConfig = new ModelsConfig({
      initialAuthType: AuthType.USE_GEMINI,
      modelProvidersConfig: {
        [AuthType.USE_GEMINI]: [
          {
            id: 'gemini-4-neon-xhigh',
            baseUrl: 'http://43.98.173.218:8317',
            envKey: 'CLIPROXY_API_KEY',
          },
          {
            id: 'gemini-4-neon-xhigh',
            baseUrl: 'http://47.77.219.17:8317',
            envKey: 'CLIPROXY_API_KEY_GG',
          },
        ],
      },
      onModelChange: changed,
    });

    await modelsConfig.switchModel(AuthType.USE_GEMINI, 'gemini-4-neon-xhigh', {
      baseUrl: 'http://47.77.219.17:8317',
    });
    changed.mockClear();

    await modelsConfig.switchModel(AuthType.USE_GEMINI, 'gemini-4-neon-xhigh', {
      baseUrl: 'http://43.98.173.218:8317',
    });

    expect(changed).toHaveBeenCalledWith(AuthType.USE_GEMINI, true, undefined);
    expect(modelsConfig.getGenerationConfig()).toMatchObject({
      model: 'gemini-4-neon-xhigh',
      baseUrl: 'http://43.98.173.218:8317',
      apiKey: 'key-a',
    });
  });
});
