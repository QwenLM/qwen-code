/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockToolRegistry,
  pinLegacyLoop,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import type { FunctionCall } from '@google/genai';

import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';

import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import { partialEditRefusalMessage } from './partial-edit-refusal.js';

// The daemon refuses an Edit-kind call from a response the output limit cut
// off, as the scheduler does, and the refusal names the budget the cut spent.
// That is the session's own executor, which runs a turn only on ACP's legacy
// loop; the shared loop's batch guard is the scheduler's, and is covered by
// session-shared-loop.truncation-budget.test.ts.
describe('Session partial edit refusal output budget', () => {
  setupSessionTests();

  function useTool(kind: core.Kind, name: string) {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'done',
      returnDisplay: 'done',
    });
    mockToolRegistry.getTool.mockReturnValue({
      name,
      kind,
      build: vi.fn((params: Record<string, unknown> = {}) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue(name),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      })),
    });
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    return execute;
  }

  function call(id: string, name = 'write_file'): FunctionCall {
    return { id, name, args: { file_path: '/tmp/notes.txt', content: 'p' } };
  }

  /** Runs one prompt and returns the tool-result message sent back. */
  async function prompt(
    ...chunks: Array<{ type: unknown; value?: unknown }>
  ): Promise<string> {
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(createStreamWithChunks(chunks))
      .mockResolvedValueOnce(createEmptyStream());
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'write it' }],
    });
    return JSON.stringify(
      vi.mocked(mockChat.sendMessageStream).mock.calls[1][1].message,
    );
  }

  /** A cut the response's usage corroborates: 12288 − 8192 = 4096 spent. */
  function cutOffWithUsage(
    usageMetadata: Record<string, number> = {
      totalTokenCount: 12288,
      promptTokenCount: 8192,
      candidatesTokenCount: 4096,
    },
  ) {
    return {
      type: core.StreamEventType.CHUNK,
      value: {
        functionCalls: [call('call-cut')],
        candidates: [{ finishReason: FinishReason.MAX_TOKENS }],
        usageMetadata,
      },
    };
  }

  it('names the output budget the cut spent (#17306)', async () => {
    pinLegacyLoop();
    const execute = useTool(core.Kind.Edit, 'write_file');
    Object.assign(mockChat, {
      getLastRequestMaxOutputTokens: vi.fn().mockReturnValue(8192),
    });

    const sent = await prompt(cutOffWithUsage());

    expect(execute).not.toHaveBeenCalled();
    // The sentence the scheduler's own guard appends, so the refusal reads
    // the same whichever harness surface issued the write.
    expect(sent).toContain('used 4096 of the 8192-token output limit');
    expect(sent).toContain('size each part well under that limit');
  });

  it('leaves the budget out when the cut reports only zeroed counts', async () => {
    pinLegacyLoop();
    const execute = useTool(core.Kind.Edit, 'write_file');
    Object.assign(mockChat, {
      getLastRequestMaxOutputTokens: vi.fn().mockReturnValue(8192),
    });

    // OpenAI converters stamp every count with `|| 0`.
    const sent = await prompt(
      cutOffWithUsage({
        totalTokenCount: 0,
        promptTokenCount: 0,
        candidatesTokenCount: 0,
      }),
    );

    expect(execute).not.toHaveBeenCalled();
    expect(sent).toContain('truncated due to max_tokens limit');
    expect(sent).not.toContain('output limit');
  });
});

describe('partialEditRefusalMessage', () => {
  const budget = { usedTokens: 4096, limitTokens: 8192 };

  it('names the budget on a first cut-off refusal', () => {
    const message = partialEditRefusalMessage(true, 1, budget);

    expect(message).toContain('truncated due to max_tokens limit');
    expect(message).toContain('used 4096 of the 8192-token output limit');
    expect(message).not.toContain('RETRY LOOP DETECTED');
  });

  it('replaces the budget with the retry directive from the second refusal', () => {
    // The scheduler's batch guard keeps the numbers until its third refusal.
    // The daemon's own count swaps one refusal earlier, as it did before the
    // note existed.
    const message = partialEditRefusalMessage(true, 2, budget);

    expect(message).not.toContain('output limit');
    expect(message).toContain('RETRY LOOP DETECTED');
  });

  it('leaves the budget out of an incomplete-args refusal', () => {
    // The caller passes no budget for this cause, as the scheduler does.
    const first = partialEditRefusalMessage(false, 1, undefined);
    const second = partialEditRefusalMessage(false, 2, undefined);

    expect(first).toContain('arguments arrived incomplete');
    expect(first).not.toContain('output limit');
    expect(second).toContain('RETRY LOOP DETECTED');
  });
});
