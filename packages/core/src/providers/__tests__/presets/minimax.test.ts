/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  AuthType,
  minimaxProvider,
  buildInstallPlan,
} from '@qwen-code/qwen-code-core';

describe('minimaxProvider', () => {
  it('offers international and China endpoints', () => {
    expect(minimaxProvider).toMatchObject({
      id: 'minimax',
      label: 'MiniMax API Key',
      protocol: AuthType.USE_OPENAI,
      envKey: 'MINIMAX_API_KEY',
    });

    expect(Array.isArray(minimaxProvider.baseUrl)).toBe(true);
    const urls = (minimaxProvider.baseUrl as Array<{ url: string }>).map(
      (o) => o.url,
    );
    expect(urls).toContain('https://api.minimax.io/v1');
    expect(urls).toContain('https://api.minimaxi.com/v1');
  });

  it('includes MiniMax-M4 first with official model metadata', () => {
    expect(minimaxProvider.models?.[0]).toMatchObject({
      id: 'MiniMax-M4',
      contextWindowSize: 1000000,
      modalities: { image: true, video: true },
    });
    expect(minimaxProvider.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'MiniMax-M3',
          contextWindowSize: 1000000,
          modalities: { image: true, video: true },
        }),
        expect.objectContaining({
          id: 'DeepSeek-Flash',
          contextWindowSize: 1000000,
          modalities: { image: true },
        }),
      ]),
    );
  });

  it('includes image generation models as image-only entries', () => {
    expect(minimaxProvider.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'image-01', imageOnly: true }),
        expect.objectContaining({ id: 'image-01-live', imageOnly: true }),
      ]),
    );
  });

  it('creates an install plan with per-model metadata for known IDs', () => {
    const plan = buildInstallPlan(minimaxProvider, {
      baseUrl: 'https://api.minimaxi.com/v1',
      apiKey: 'sk-minimax',
      modelIds: ['MiniMax-M2.5'],
    });

    const models = plan.modelProviders?.[0]?.models;
    expect(models).toHaveLength(1);
    expect(models?.[0]).toMatchObject({
      id: 'MiniMax-M2.5',
      name: '[MiniMax] MiniMax-M2.5',
      generationConfig: { contextWindowSize: 196608 },
    });
  });
});
