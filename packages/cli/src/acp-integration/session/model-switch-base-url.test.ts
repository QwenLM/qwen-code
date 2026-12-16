/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { modelSwitchBaseUrlOverride } from './model-switch-base-url.js';

describe('modelSwitchBaseUrlOverride', () => {
  it('prefers an env baseUrl over settings', () => {
    expect(
      modelSwitchBaseUrlOverride(
        {
          selectedType: AuthType.USE_OPENAI,
          baseUrl: 'https://settings.example/v1',
        },
        AuthType.USE_OPENAI,
        { OPENAI_BASE_URL: 'https://env.example/v1' },
      ),
    ).toEqual({
      value: 'https://env.example/v1',
      source: { kind: 'env', envKey: 'OPENAI_BASE_URL' },
    });
  });

  it('applies compatible settings and ignores qwen-oauth overrides', () => {
    expect(
      modelSwitchBaseUrlOverride(
        {
          selectedType: AuthType.USE_OPENAI,
          baseUrl: 'https://settings.example/v1',
        },
        AuthType.USE_OPENAI_RESPONSES,
        {},
      ),
    ).toEqual({
      value: 'https://settings.example/v1',
      source: { kind: 'settings', settingsPath: 'security.auth.baseUrl' },
    });
    expect(
      modelSwitchBaseUrlOverride(
        {
          selectedType: AuthType.QWEN_OAUTH,
          baseUrl: 'https://settings.example/v1',
        },
        AuthType.QWEN_OAUTH,
        {},
      ),
    ).toBeUndefined();
  });
});
