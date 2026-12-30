/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({ debug: vi.fn(), warn: vi.fn() }),
}));

import { classifyAction } from './classifier.js';

function classify(
  generateJson: ReturnType<typeof vi.fn>,
  fast = 'synthetic-fast',
) {
  const config = {
    getFastModel: () => fast,
    getModel: () => 'synthetic-main',
    getBaseLlmClient: () => ({ generateJson }),
    getAutoModeSettings: () => ({
      classifier: { timeouts: { stage1Ms: 1000, stage2Ms: 2000 } },
    }),
    getToolRegistry: () => ({ getTool: () => undefined }),
  } as unknown as Config;
  return classifyAction({
    toolName: 'run_shell_command',
    toolParams: { command: 'synthetic local marker operation' },
    messages: [],
    config,
    signal: new AbortController().signal,
  });
}

const allow = { thinking: 'Synthetic review.', shouldBlock: false, reason: '' };

it('reviews a native fast-classifier deadline with the distinct session model', async () => {
  const generateJson = vi
    .fn()
    .mockImplementationOnce(
      ({ abortSignal }: { abortSignal: AbortSignal }) =>
        new Promise((_, reject) => {
          abortSignal.addEventListener(
            'abort',
            () => reject(abortSignal.reason),
            {
              once: true,
            },
          );
        }),
    )
    .mockResolvedValueOnce(allow);

  const result = await classify(generateJson);
  expect(result).toMatchObject({ stage: 'main', shouldBlock: false });
  expect(result.unavailable).toBeUndefined();
  expect(generateJson).toHaveBeenCalledTimes(2);
  expect(generateJson.mock.calls[1][0]).toMatchObject({
    model: 'synthetic-main',
    maxAttempts: 1,
  });
});

it.each([{}, { shouldBlock: 'unknown' }, { shouldBlock: false, extra: true }])(
  'gets one independent verdict after an invalid fast response %j',
  async (invalid) => {
    const generateJson = vi
      .fn()
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce(allow);
    const result = await classify(generateJson);
    expect(result).toMatchObject({ stage: 'main', shouldBlock: false });
    expect(result.unavailable).toBeUndefined();
    expect(generateJson).toHaveBeenCalledTimes(2);
    const [fast, main] = generateJson.mock.calls;
    expect(fast[0].model).toBe('synthetic-fast');
    expect(main[0]).toMatchObject({
      model: 'synthetic-main',
      promptId: 'side-query:permission_classifier_main',
      maxAttempts: 1,
      boundedRetries: true,
    });
    expect(main[0].contents).toBe(fast[0].contents);
  },
);

it('honors a valid block after an invalid fast response', async () => {
  const generateJson = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({
      ...allow,
      shouldBlock: true,
      reason: 'Outside scope.',
    });
  const result = await classify(generateJson);
  expect(result.unavailable).toBeUndefined();
  expect(result).toMatchObject({
    stage: 'main',
    shouldBlock: true,
    reason: 'Outside scope.',
  });
});

it('requires confirmation after a second invalid verdict', async () => {
  const generateJson = vi
    .fn()
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce({ shouldBlock: false });
  expect(await classify(generateJson)).toMatchObject({
    stage: 'main',
    shouldBlock: true,
    unavailable: true,
  });
  expect(generateJson).toHaveBeenCalledTimes(2);
});

it('does not retry invalid output with the same model', async () => {
  const generateJson = vi.fn().mockResolvedValue({});
  expect(await classify(generateJson, 'synthetic-main')).toMatchObject({
    stage: 'fast',
    shouldBlock: true,
    unavailable: true,
  });
  expect(generateJson).toHaveBeenCalledTimes(1);
});
