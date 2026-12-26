/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { content } from '../test-utils/model-fixtures.js';
import { LlmChat } from './llm-chat.js';
import { CompressionStatus } from './turn.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const image = () => ({ inlineData: { mimeType: 'image/png', data: png } });

function createChat(imageTokenEstimate = 800) {
  const config = {
    getChatCompression: () => ({ imageTokenEstimate }),
    getClearContextOnIdle: () => ({ toolResultsNumToKeep: 1 }),
    getProjectRoot: () => process.cwd(),
    getSessionId: () => 'fast-compression-test',
    getCliVersion: () => 'test',
    getUsageStatisticsEnabled: () => false,
    getToolRegistry: () => undefined,
  } as unknown as Config;
  return new LlmChat(config, {}, [content('user', image(), image())]);
}

describe('LlmChat fast compression image estimates', () => {
  beforeEach(() => {
    vi.stubEnv('QWEN_MC_KEEP_RECENT', undefined);
    vi.stubEnv('QWEN_IMAGE_TOKEN_ESTIMATE', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // One image survives and the cleared image leaves a 10-token placeholder.
  it.each([
    { env: undefined, expected: 9210 },
    { env: '3200', expected: 6810 },
    { env: 'invalid', expected: 9210 },
  ])('adjusts the API baseline with env=$env', ({ env, expected }) => {
    vi.stubEnv('QWEN_IMAGE_TOKEN_ESTIMATE', env);
    const chat = createChat();
    chat.seedResumeTokenCounts(10_000, 0, false);

    const { info, microcompactMeta } = chat.compressFast();

    expect(microcompactMeta?.mediaCleared).toBe(1);
    expect(info.originalTokenCount).toBe(10_000);
    expect(info.originalTokenCountIsEstimated).toBe(false);
    expect(info.newTokenCountIsEstimated).toBe(true);
    expect(info.newTokenCount).toBe(expected);
    expect(chat.getLastPromptTokenCount()).toBe(expected);
  });

  it('prices both histories without an API baseline', () => {
    const chat = createChat();
    expect(chat.compressFast().info).toMatchObject({
      compressionStatus: CompressionStatus.COMPRESSED,
      originalTokenCount: 1600,
      newTokenCount: 810,
      originalTokenCountIsEstimated: true,
      newTokenCountIsEstimated: true,
    });
  });

  it('keeps both images when the placeholder costs more than the image', () => {
    const chat = createChat(1);
    chat.seedResumeTokenCounts(10_000, 0, false);

    expect(chat.compressFast().info).toMatchObject({
      compressionStatus: CompressionStatus.NOOP,
      originalTokenCount: 10_000,
      newTokenCount: 10_000,
    });
    expect(chat.getHistory()).toEqual([content('user', image(), image())]);
  });
});
