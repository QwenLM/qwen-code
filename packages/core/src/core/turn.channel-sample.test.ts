/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { LlmChat, LlmPreparedRequest } from './llm-chat.js';
import { Turn } from './turn.js';

it('suppresses onChannelSample through prepared resume outside session turns', async () => {
  const onChannelSample = vi.fn();
  const sendMessageStream = vi.fn();
  const sendPreparedMessageStream = vi
    .fn()
    .mockResolvedValue((async function* () {})());
  const turn = new Turn(
    {
      sendMessageStream,
      sendPreparedMessageStream,
    } as unknown as LlmChat,
    'prepared-background',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    onChannelSample,
  );
  const prepared = {} as unknown as LlmPreparedRequest;
  for await (const event of turn.run(
    'test-model',
    [],
    new AbortController().signal,
    prepared,
  )) {
    expect(event).toBeDefined();
  }
  expect(sendMessageStream).not.toHaveBeenCalled();
  expect(sendPreparedMessageStream).toHaveBeenCalledWith(
    prepared,
    'prepared-background',
    expect.any(AbortSignal),
    undefined,
    undefined,
  );
});
