/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';

describe('Session turn tool-call cap attribution and diagnostic summary', () => {
  setupSessionTests();

  it('emits default_cap with toolCallSummary and descriptive turn_result message when cap is not explicit', async () => {
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(4);
    mockConfig.isMaxToolCallsPerTurnExplicit = vi.fn().mockReturnValue(false);

    const functionCalls = [
      {
        id: 'c1',
        name: 'read_file',
        args: { file_path: '/repo/packages/serve/src/autofix-pr.ts' },
      },
      {
        id: 'c2',
        name: 'read_file',
        args: { file_path: '/repo/packages/serve/src/autofix-pr.ts' },
      },
      {
        id: 'c3',
        name: 'read_file',
        args: { file_path: '/repo/packages/serve/src/autofix-pr.ts' },
      },
      {
        id: 'c4',
        name: 'grep_search',
        args: { pattern: 'foo' },
      },
      {
        id: 'c5',
        name: 'grep_search',
        args: { pattern: 'bar' },
      },
    ];
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    const expectedSummary =
      'read_file ×3, grep_search ×2, 0 writes, repeated read: autofix-pr.ts ×3';

    const trustedContext: core.InvocationContextV1 = {
      version: 1,
      sessionId: 'test-session-id',
      promptId: 'daemon-cap-turn',
      originatorClientId: 'client-1',
    };

    await expect(
      session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'inspect autofix' }],
        },
        trustedContext,
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        `the turn reached the default per-turn safety limit (4 tool calls)). Tool calls: ${expectedSummary}.`,
      ),
      data: {
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: core.LoopType.TURN_TOOL_CALL_CAP,
        loopReason: core.LoopReason.DEFAULT_CAP,
        toolCallCount: 5,
        toolCallLimit: 4,
        toolCallSummary: expectedSummary,
      },
    });

    expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'error',
        error: expect.objectContaining({
          message: expect.stringContaining(expectedSummary),
        }),
      }),
      expect.any(String),
    );
  });

  it('emits explicit_cap with settings.json guidance when maxToolCallsPerTurn is explicitly configured', async () => {
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(2);
    mockConfig.isMaxToolCallsPerTurnExplicit = vi.fn().mockReturnValue(true);

    const functionCalls = [
      { id: 'e1', name: 'read_file', args: { file_path: '/repo/a.ts' } },
      { id: 'e2', name: 'edit', args: { file_path: '/repo/a.ts' } },
      { id: 'e3', name: 'write_file', args: { file_path: '/repo/b.ts' } },
    ];
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'apply edits' }],
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        '`model.maxToolCallsPerTurn` (2)). Tool calls: edit ×1, read_file ×1, 2 writes.',
      ),
      data: {
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: core.LoopType.TURN_TOOL_CALL_CAP,
        loopReason: core.LoopReason.EXPLICIT_CAP,
        toolCallCount: 3,
        toolCallLimit: 2,
        toolCallSummary: 'edit ×1, read_file ×1, 2 writes',
      },
    });
  });
});
