/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { ClientCapabilities } from '@agentclientprotocol/sdk';
import type { FunctionCall, Part } from '@google/genai';
import * as core from '@qwen-code/qwen-code-core';
import {
  mockClient,
  mockConfig,
  mockLlmClient,
  mockSettings,
  mockToolRegistry,
  session,
  setTestSession,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { Session } from './Session.js';

interface ToolCallInternals {
  runToolCalls(
    abortSignal: AbortSignal,
    promptId: string,
    functionCalls: FunctionCall[],
  ): Promise<{
    parts: Part[];
    stopAfterPermissionCancel?: boolean;
  }>;
}

describe('Session standard ACP form elicitation for ask_user_question', () => {
  setupSessionTests();

  const multiQuestions = [
    {
      question: 'Which framework should we use?',
      header: 'Framework',
      options: [
        {
          label: 'Vitest',
          description: 'Fast Vite-native runner',
          recommended: true,
        },
        { label: 'Jest', description: 'Traditional test runner' },
      ],
      multiSelect: false,
    },
    {
      question: 'Which platforms should we target?',
      header: 'Platforms',
      options: [
        { label: 'Linux', description: 'Linux runners' },
        { label: 'macOS', description: 'Apple Silicon runners' },
      ],
      multiSelect: true,
    },
  ];

  class AskUserQuestionTool {
    readonly name = core.ToolNames.ASK_USER_QUESTION;
    readonly kind = core.Kind.Think;
    readonly displayName = this.name;
    readonly description = this.name;
    readonly canUpdateOutput = false;
    readonly isOutputMarkdown = true;
    readonly build: ReturnType<typeof vi.fn>;

    constructor(
      onConfirm: ReturnType<typeof vi.fn>,
      execute: ReturnType<typeof vi.fn>,
    ) {
      this.build = vi.fn().mockReturnValue({
        params: { questions: multiQuestions },
        execute,
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        requiresUserInteraction: vi.fn().mockReturnValue(true),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'ask_user_question',
          title: 'Please answer the following question(s):',
          questions: multiQuestions,
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue(this.name),
        toolLocations: vi.fn().mockReturnValue([]),
      });
    }
  }

  function recreateSessionWithCapabilities(
    clientCapabilities?: ClientCapabilities,
  ) {
    session.dispose();
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        clientCapabilities,
      ),
    );
  }

  function useMultiQuestionAskUserTool() {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'User has provided the following answers.',
    });
    mockToolRegistry.getTool.mockReturnValue(
      new AskUserQuestionTool(onConfirm, execute),
    );
    return { onConfirm, execute };
  }

  async function runAskUserQuestion(
    callId = 'call-elicit-1',
    signal = new AbortController().signal,
  ) {
    return (session as unknown as ToolCallInternals).runToolCalls(
      signal,
      'prompt-elicit',
      [
        {
          id: callId,
          name: core.ToolNames.ASK_USER_QUESTION,
          args: { questions: multiQuestions },
        },
      ],
    );
  }

  it('uses elicitation/create and passes the same indexed answers to onConfirm and recordTrustedUserAnswers', async () => {
    recreateSessionWithCapabilities({ elicitation: { form: {} } });
    const { onConfirm } = useMultiQuestionAskUserTool();
    vi.mocked(mockClient.unstable_createElicitation).mockResolvedValue({
      action: 'accept',
      content: {
        q0: 'Vitest',
        q1: ['Linux', 'macOS'],
      },
    });

    await runAskUserQuestion('call-elicit-1');

    expect(mockClient.unstable_createElicitation).toHaveBeenCalledOnce();
    expect(mockClient.requestPermission).not.toHaveBeenCalled();

    const expectedAnswers = {
      '0': 'Vitest',
      '1': 'Linux, macOS',
    };
    expect(onConfirm).toHaveBeenCalledWith(
      core.ToolConfirmationOutcome.ProceedOnce,
      { answers: expectedAnswers },
    );
    expect(mockLlmClient.recordTrustedUserAnswers).toHaveBeenCalledOnce();
    expect(mockLlmClient.recordTrustedUserAnswers).toHaveBeenCalledWith(
      'call-elicit-1',
      multiQuestions,
      expectedAnswers,
    );
  });

  it('keeps Qwen rich clients advertising qwen.structuredQuestions on requestPermission', async () => {
    recreateSessionWithCapabilities({
      elicitation: { form: {} },
      _meta: { 'qwen.structuredQuestions': true },
    });
    const { onConfirm } = useMultiQuestionAskUserTool();
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
      answers: { '0': 'Vitest', '1': 'Linux' },
    });

    await runAskUserQuestion('call-structured-1');

    expect(mockClient.unstable_createElicitation).not.toHaveBeenCalled();
    expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    expect(
      vi.mocked(mockClient.requestPermission).mock.calls[0][0].toolCall,
    ).toMatchObject({
      rawInput: { questions: multiQuestions },
      _meta: {
        qwenQuestions: multiQuestions,
        qwenInteractionKind: 'user_question',
      },
    });
    expect(onConfirm).toHaveBeenCalledWith(
      core.ToolConfirmationOutcome.ProceedOnce,
      { answers: { '0': 'Vitest', '1': 'Linux' } },
    );
    expect(mockLlmClient.recordTrustedUserAnswers).toHaveBeenCalledWith(
      'call-structured-1',
      multiQuestions,
      { '0': 'Vitest', '1': 'Linux' },
    );
  });

  it.each(['decline', 'cancel'] as const)(
    'cancels ask_user_question without falling back on elicitation %s',
    async (action) => {
      recreateSessionWithCapabilities({ elicitation: { form: {} } });
      const { onConfirm, execute } = useMultiQuestionAskUserTool();
      vi.mocked(mockClient.unstable_createElicitation).mockResolvedValue({
        action,
      });

      const result = await runAskUserQuestion('call-elicit-decline');

      expect(mockClient.unstable_createElicitation).toHaveBeenCalledOnce();
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        { answers: undefined },
      );
      expect(execute).not.toHaveBeenCalled();
      expect(mockLlmClient.recordTrustedUserAnswers).not.toHaveBeenCalled();
      expect(result.stopAfterPermissionCancel).toBe(true);
    },
  );

  it.each([
    { reason: 'without capabilities', capabilities: undefined },
    {
      reason: 'after a non-abort elicitation error',
      capabilities: { elicitation: { form: {} } },
    },
  ])(
    'omits raw questions from the permission fallback $reason',
    async ({ capabilities }) => {
      recreateSessionWithCapabilities(capabilities);
      const { onConfirm } = useMultiQuestionAskUserTool();
      vi.mocked(mockClient.unstable_createElicitation).mockRejectedValue(
        new Error('Method not found'),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: {
          outcome: 'selected',
          optionId: core.ToolConfirmationOutcome.Cancel,
        },
      });

      await runAskUserQuestion('call-elicit-fallback');

      expect(mockClient.unstable_createElicitation).toHaveBeenCalledTimes(
        capabilities ? 1 : 0,
      );
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      const { toolCall, options } = vi.mocked(mockClient.requestPermission).mock
        .calls[0][0];
      expect(toolCall.rawInput).toBeUndefined();
      expect(toolCall._meta?.['qwenQuestions']).toBeUndefined();
      expect(toolCall._meta?.['qwenInteractionKind']).toBe('user_question');
      expect(options).toEqual([
        {
          kind: 'reject_once',
          optionId: core.ToolConfirmationOutcome.Cancel,
          name: 'Cancel (reply in chat)',
        },
      ]);
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        { answers: undefined },
      );
      expect(mockLlmClient.recordTrustedUserAnswers).not.toHaveBeenCalled();
    },
  );

  it('does not fall back to requestPermission when aborted during elicitation', async () => {
    recreateSessionWithCapabilities({ elicitation: { form: {} } });
    useMultiQuestionAskUserTool();
    const controller = new AbortController();
    vi.mocked(mockClient.unstable_createElicitation).mockImplementation(() => {
      controller.abort(new Error('user cancelled'));
      return new Promise(() => {});
    });

    await runAskUserQuestion('call-elicit-abort', controller.signal);

    expect(mockClient.unstable_createElicitation).toHaveBeenCalledOnce();
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(mockLlmClient.recordTrustedUserAnswers).not.toHaveBeenCalled();
  });
});
