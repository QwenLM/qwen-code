/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { LlmPreparedRequest } from './llm-chat.js';
import { Turn } from './turn.js';

const TurnCtor = Turn as unknown as new (...args: unknown[]) => Turn;

it('suppresses onChannelSample through prepared resume outside session turns', async () => {
  const onChannelSample = vi.fn();
  const sendMessageStream = vi.fn();
  const sendPreparedMessageStream = vi
    .fn()
    .mockResolvedValue((async function* () {})());
  const turn = new TurnCtor(
    { sendMessageStream, sendPreparedMessageStream },
    'prepared-background',
    ...Array<unknown>(8).fill(undefined),
    false,
    ...Array<unknown>(3).fill(undefined),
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
