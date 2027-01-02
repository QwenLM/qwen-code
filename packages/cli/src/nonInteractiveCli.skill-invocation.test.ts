/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createNonInteractiveCliTestFixture,
  createStreamFromEvents,
  setupMetricsMock,
  useSharedLoopWithModToolHooks,
} from './non-interactive-cli.test-support.js';
import type { ServerLlmStreamEvent } from '@qwen-code/qwen-code-core';
import { LlmEventType, SendMessageType } from '@qwen-code/qwen-code-core';
import { handleSlashCommand } from './nonInteractiveCliCommands.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./nonInteractiveCliCommands.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./nonInteractiveCliCommands.js')>()),
  handleSlashCommand: vi.fn(),
}));

describe('headless skill invocation', () => {
  let fixture: Awaited<ReturnType<typeof createNonInteractiveCliTestFixture>>;

  beforeEach(async () => {
    fixture = await createNonInteractiveCliTestFixture();
    vi.mocked(handleSlashCommand).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('carries resolved skill metadata only on the initial send', async () => {
    const { mockConfig, mockSettings, mockLlmClient, mockCoreExecuteToolCall } =
      fixture;
    useSharedLoopWithModToolHooks();
    setupMetricsMock();
    const skillActivation = { trigger: 'manual', source: 'project' } as const;
    vi.mocked(handleSlashCommand).mockResolvedValueOnce({
      type: 'submit_prompt',
      content: [{ text: 'expanded' }],
      skillActivation,
    });
    mockLlmClient.sendMessageStream
      .mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'c1',
              name: 'testTool',
              args: {},
              isClientInitiated: false,
              prompt_id: 'skill-probe',
            },
          },
        ] as ServerLlmStreamEvent[]),
      )
      .mockReturnValueOnce(
        createStreamFromEvents([
          {
            type: LlmEventType.Finished,
            value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
          },
        ]),
      );
    mockCoreExecuteToolCall.mockResolvedValue({
      responseParts: [{ text: 'tool' }],
    });

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/probe sample',
      'skill-probe',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledTimes(2);
    const [first, second] = mockLlmClient.sendMessageStream.mock.calls.map(
      (call) => call[3],
    );
    expect(first).toMatchObject({
      type: SendMessageType.UserQuery,
      submittedPrompt: '/probe sample',
      skillInvocation: {
        displayText: '/probe sample',
        skillActivation,
      },
    });
    expect(second.skillInvocation).toBeUndefined();
  });

  it('omits skillInvocation for a submit_prompt without activation', async () => {
    const { mockConfig, mockSettings, mockLlmClient } = fixture;
    useSharedLoopWithModToolHooks();
    setupMetricsMock();
    vi.mocked(handleSlashCommand).mockResolvedValueOnce({
      type: 'submit_prompt',
      content: [{ text: 'expanded' }],
    });
    mockLlmClient.sendMessageStream.mockReturnValueOnce(
      createStreamFromEvents([
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: { totalTokenCount: 0 } },
        },
      ]),
    );

    await runNonInteractive(
      mockConfig,
      mockSettings,
      '/probe sample',
      'skill-probe',
    );

    expect(mockLlmClient.sendMessageStream).toHaveBeenCalledOnce();
    expect(
      mockLlmClient.sendMessageStream.mock.calls[0]![3],
    ).not.toHaveProperty('skillInvocation');
  });
});
