/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FinishReason } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { StreamEventType } from '../../core/llm-chat.js';
import { modelChunk, streamOf } from '../../test-utils/model-fixtures.js';
import { ContextState } from './agent-headless.js';
import { createHeadlessWithChat } from './agent-headless.test-helper.js';
import { AgentTerminateMode } from './agent-types.js';

describe('AgentHeadless finishReason tracking', () => {
  it('captures the last provider FinishReason and resets it across runs', async () => {
    const { headless, send } = await createHeadlessWithChat();
    send
      .mockResolvedValueOnce(
        streamOf({
          type: StreamEventType.CHUNK,
          value: modelChunk(
            [{ text: 'Blocked by safety filter.' }],
            FinishReason.SAFETY,
          ),
        }),
      )
      .mockResolvedValueOnce(
        streamOf({
          type: StreamEventType.CHUNK,
          value: modelChunk([{ text: 'Plain reply.' }]),
        }),
      );

    const ctx1 = new ContextState();
    ctx1.set('task_prompt', 'First turn');
    await headless.execute(ctx1);
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
    expect(headless.getFinalText()).toBe('Blocked by safety filter.');
    expect(headless.getLastFinishReason()).toBe(FinishReason.SAFETY);

    const ctx2 = new ContextState();
    ctx2.set('task_prompt', 'Second turn');
    await headless.execute(ctx2);
    expect(headless.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
    expect(headless.getFinalText()).toBe('Plain reply.');
    expect(headless.getLastFinishReason()).toBeUndefined();
  });
});
