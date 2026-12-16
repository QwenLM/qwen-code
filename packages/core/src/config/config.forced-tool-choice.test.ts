/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuthType,
  resolveContentGeneratorConfigWithSources,
} from '../core/contentGenerator.js';
import { makeFakeConfig } from '../test-utils/config.js';

vi.mock('../core/contentGenerator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../core/contentGenerator.js')>();
  return {
    ...actual,
    createContentGenerator: vi.fn().mockResolvedValue({
      generateContent: vi.fn(),
      generateContentStream: vi.fn(),
      countTokens: vi.fn(),
      embedContent: vi.fn(),
    }),
    resolveContentGeneratorConfigWithSources: vi.fn(),
  };
});

/** Makes the next resolution return `model` with the given opt-out value. */
function resolveTo(
  model: string,
  supportsForcedToolChoice: boolean | undefined,
  detail: string,
) {
  vi.mocked(resolveContentGeneratorConfigWithSources).mockReturnValue({
    config: {
      model,
      authType: AuthType.QWEN_OAUTH,
      apiKey: 'test-key',
      supportsForcedToolChoice,
    },
    sources: { supportsForcedToolChoice: { kind: 'settings', detail } },
  });
}

/** Authenticates on one model, then hot-switches to another. */
async function hotSwitch(
  initialValue: boolean | undefined,
  nextValue: boolean | undefined,
) {
  const config = makeFakeConfig();
  resolveTo('qwen3-coder-plus', initialValue, 'initial model');
  await config.refreshAuth(AuthType.QWEN_OAUTH);
  const liveConfig = config.getContentGeneratorConfig();
  expect(liveConfig.supportsForcedToolChoice).toBe(initialValue);

  resolveTo('qwen-max', nextValue, 'selected model');
  await (
    config as unknown as {
      handleModelChange: (
        authType: AuthType,
        requiresRefresh: boolean,
      ) => Promise<void>;
    }
  ).handleModelChange(AuthType.QWEN_OAUTH, false);
  return { config, liveConfig };
}

describe('supportsForcedToolChoice on a qwen-oauth hot switch (#13807)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [false, undefined],
    [undefined, false],
    [false, true],
    [true, false],
  ])('updates the live value from %s to %s', async (initial, next) => {
    const { config, liveConfig } = await hotSwitch(initial, next);

    expect(config.getContentGeneratorConfig()).toBe(liveConfig);
    expect(liveConfig.model).toBe('qwen-max');
    expect(liveConfig.supportsForcedToolChoice).toBe(next);
  });

  it('updates the recorded source', async () => {
    const { config } = await hotSwitch(false, false);

    expect(
      config.getContentGeneratorConfigSources()['supportsForcedToolChoice'],
    ).toEqual({ kind: 'settings', detail: 'selected model' });
  });
});
