/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { FinishReason, type Part } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
import {
  agentMessageChunks,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockChatRecordingService,
  mockConfig,
  mockToolRegistry,
  session,
  setupSessionTests,
  sharedLlmClient,
} from './__tests__/session-test-fixture.js';
import {
  attachBudgetWarning,
  pendingDaemonToolCallBudgetWarning,
} from './session-turn-tool-call-winddown.js';

describe('Session turn tool-call budget warnings and wind-down', () => {
  setupSessionTests();

  function installTool(name: string, kind: core.Kind) {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'done',
      returnDisplay: 'done',
    });
    mockToolRegistry.getTool.mockReturnValue({
      name,
      kind,
      displayName: name,
      description: name,
      build: vi.fn((params: Record<string, unknown>) => ({
        params,
        getDefaultPermission: vi.fn().mockResolvedValue('allow'),
        getDescription: vi.fn().mockReturnValue(name),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      })),
      canUpdateOutput: false,
      isOutputMarkdown: true,
    });
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(core.ApprovalMode.YOLO);
    return execute;
  }

  const functionCalls = (count: number, prefix: string) =>
    Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`,
      name: 'read_file',
      args: { file_path: `/tmp/${prefix}-${index}.ts` },
    }));

  const stopWithText = (text: string) =>
    createStreamWithChunks([
      {
        type: core.StreamEventType.CHUNK,
        value: {
          candidates: [
            {
              content: { role: 'model', parts: [{ text }] },
              finishReason: FinishReason.STOP,
            },
          ],
        },
      },
    ]);

  it('injects a soft budget reminder after functionResponses on the tool-result round', async () => {
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(10);
    mockConfig.isMaxToolCallsPerTurnExplicit = vi.fn().mockReturnValue(true);
    const execute = installTool('read_file', core.Kind.Read);
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls: functionCalls(8, 'budget') },
          },
        ]),
      )
      .mockResolvedValueOnce(stopWithText('Done reading.'));

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'read eight files' }],
      }),
    ).resolves.toEqual({ stopReason: 'end_turn' });

    expect(execute).toHaveBeenCalledTimes(8);
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    const request = vi.mocked(mockChat.sendMessageStream).mock
      .calls[1]?.[1] as {
      message: Array<Record<string, unknown>>;
    };
    const parts = request.message;
    const lastFunctionResponse = parts.reduce(
      (last, part, index) => ('functionResponse' in part ? index : last),
      -1,
    );
    const warningIndex = parts.findIndex(
      (part) =>
        typeof part['text'] === 'string' &&
        part['text'].includes('8 / 10 used (2 remaining)'),
    );
    expect(lastFunctionResponse).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeGreaterThan(lastFunctionResponse);
    expect(parts[warningIndex]?.['text']).toContain('<system-reminder>');
  });

  it('delivers a successful wind-down summary as end_turn with a visible notice', async () => {
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(2);
    mockConfig.isMaxToolCallsPerTurnExplicit = vi.fn().mockReturnValue(true);
    const execute = installTool('read_file', core.Kind.Read);
    const summary =
      'Completed: inspected a.ts and b.ts. Remaining: write the fix.';
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls: functionCalls(3, 'cap') },
          },
        ]),
      )
      .mockResolvedValueOnce(stopWithText(summary));

    const trustedContext: core.InvocationContextV1 = {
      version: 1,
      sessionId: 'test-session-id',
      promptId: 'daemon-winddown-turn',
      originatorClientId: 'client-1',
    };
    await expect(
      session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'investigate and fix' }],
        },
        trustedContext,
      ),
    ).resolves.toEqual({ stopReason: 'end_turn' });

    expect(execute).not.toHaveBeenCalled();
    expect(mockChatRecordingService.recordToolResult).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
    const windDownCall = vi.mocked(mockChat.sendMessageStream).mock.calls[1];
    const windDownRequest = windDownCall?.[1] as {
      message: unknown;
      config?: { tools?: unknown; toolConfig?: unknown };
    };
    expect(windDownRequest.config?.tools).toEqual([]);
    expect(windDownRequest.config?.toolConfig).toBeUndefined();
    expect(JSON.stringify(windDownRequest.message)).toContain(
      'Do not call any tools.',
    );
    expect(windDownCall?.[4]).toMatchObject({ turnToolCallWindDown: true });

    const chunks = agentMessageChunks();
    expect(chunks).toContainEqual(expect.stringContaining(summary));
    expect(chunks).toContainEqual(
      expect.stringContaining(
        'per-turn tool-call limit (2 tool calls, stopped at 3)',
      ),
    );
    expect(chunks).toContainEqual(
      expect.stringContaining('send a new instruction to continue'),
    );
    expect(mockChatRecordingService.recordTurnResult).toHaveBeenCalledWith(
      expect.objectContaining({
        state: 'completed',
        stopReason: 'end_turn',
        resultText: expect.stringContaining(summary),
      }),
      expect.any(String),
    );
  });

  it('falls back to the cap error when the wind-down attempts a tool call', async () => {
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
    installTool('read_file', core.Kind.Read);
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls: functionCalls(2, 'fallback') },
          },
        ]),
      )
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls: functionCalls(1, 'rogue') },
          },
        ]),
      );

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'finish the task' }],
      }),
    ).rejects.toMatchObject({
      data: {
        code: 'LOOP_DETECTED',
        errorKind: 'loop_detected',
        loopType: core.LoopType.TURN_TOOL_CALL_CAP,
        toolCallCount: 2,
        toolCallLimit: 1,
      },
    });
  });

  it('keeps the empty probe fallback on the existing cap error path', async () => {
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
    installTool('read_file', core.Kind.Read);
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: { functionCalls: functionCalls(2, 'empty') },
          },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'finish the task' }],
      }),
    ).rejects.toMatchObject({
      data: { code: 'LOOP_DETECTED', errorKind: 'loop_detected' },
    });
  });

  it('delivers a restore-path wind-down summary as end_turn', async () => {
    mockConfig.getRestoreAskUserQuestion = vi.fn().mockReturnValue(true);
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
    mockConfig.isMaxToolCallsPerTurnExplicit = vi.fn().mockReturnValue(true);
    mockConfig.getLlmClient = vi
      .fn()
      .mockReturnValue(sharedLlmClient() as unknown);
    const askArgs = {
      questions: [
        {
          question: 'Which approach?',
          header: 'Approach',
          options: [
            { label: 'A', description: 'Approach A' },
            { label: 'B', description: 'Approach B' },
          ],
        },
      ],
    };
    mockChat.getHistory = vi.fn().mockReturnValue([
      { role: 'user', parts: [{ text: 'pick one' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'restore-auq-1',
              name: 'ask_user_question',
              args: askArgs,
            },
          },
          {
            functionCall: {
              id: 'restore-auq-2',
              name: 'ask_user_question',
              args: askArgs,
            },
          },
        ],
      },
    ]);
    const summary = 'Restore handoff summary with verified findings.';
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(stopWithText(summary));

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]),
    ).resolves.toEqual({ stopReason: 'end_turn' });

    expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    const windDownCall = vi.mocked(mockChat.sendMessageStream).mock.calls[0];
    const windDownRequest = windDownCall?.[1] as {
      config?: { tools?: unknown; toolConfig?: unknown };
    };
    expect(windDownRequest.config?.tools).toEqual([]);
    expect(windDownRequest.config?.toolConfig).toBeUndefined();
    const chunks = agentMessageChunks();
    expect(chunks).toContainEqual(expect.stringContaining(summary));
    expect(chunks).toContainEqual(
      expect.stringContaining(
        'per-turn tool-call limit (1 tool calls, stopped at 2)',
      ),
    );
  });

  it('records the soft warning on the direct ACP tool-loop state', async () => {
    mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(10);
    mockConfig.isMaxToolCallsPerTurnExplicit = vi.fn().mockReturnValue(true);
    const execute = installTool('read_file', core.Kind.Read);
    const toolLoopState: {
      totalToolCalls: number;
      loopDetected: boolean;
    } = { totalToolCalls: 0, loopDetected: false };
    const result = await (
      session as unknown as {
        runToolCalls: (
          abortSignal: AbortSignal,
          promptId: string,
          calls: unknown[],
          loopState: typeof toolLoopState,
        ) => Promise<{ parts: unknown[]; loopDetected?: boolean }>;
      }
    ).runToolCalls(
      new AbortController().signal,
      'prompt-direct-warning',
      functionCalls(8, 'direct'),
      toolLoopState,
    );

    expect(result.loopDetected).not.toBe(true);
    expect(execute).toHaveBeenCalledTimes(8);
    expect(pendingDaemonToolCallBudgetWarning(toolLoopState)).toContain(
      '8 / 10 used (2 remaining)',
    );
    const nextMessage = attachBudgetWarning(
      { role: 'user', parts: result.parts as Part[] },
      toolLoopState,
    );
    const parts = nextMessage?.parts ?? [];
    const lastFunctionResponse = parts.reduce(
      (last, part, index) => ('functionResponse' in part ? index : last),
      -1,
    );
    const warningIndex = parts.findIndex(
      (part) =>
        typeof part.text === 'string' &&
        part.text.includes('8 / 10 used (2 remaining)'),
    );
    expect(warningIndex).toBeGreaterThan(lastFunctionResponse);
    expect(pendingDaemonToolCallBudgetWarning(toolLoopState)).toBeUndefined();
    expect(
      pendingDaemonToolCallBudgetWarning({ totalToolCalls: 0 }),
    ).toBeUndefined();
  });
});
