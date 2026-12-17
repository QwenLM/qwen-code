// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { StreamingState } from './types.js';
import {
  getCurrentAgentChat,
  getCurrentAgentConfiguredToolAllowlist,
  getCurrentAgentDisallowedTools,
  getCurrentAgentId,
  getRuntimeContentGenerator,
  runWithAgentChat,
  runWithAgentConfiguredToolAllowlist,
  runWithAgentContext,
  runWithAgentDisallowedTools,
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import { useQueuedSubmissionDrain } from './AppContainer.js';
import type { UseMessageQueueReturn } from './hooks/useMessageQueue.js';

function submissionFor(
  kind: 'user' | 'goal' | 'peer',
): NonNullable<ReturnType<UseMessageQueueReturn['popNextSubmission']>> {
  if (kind === 'goal') {
    return {
      kind,
      continuationContext: 'continue the goal',
      permit: { goalId: 'goal-1', revision: 1, turnId: 'turn-1' },
      turnKey: 'goal:goal-1:turn-1',
    };
  }
  if (kind === 'peer') {
    return {
      kind,
      modelText: 'peer-authored work',
      displayText: 'Peer: peer-authored work',
    };
  }
  return { kind, modelText: 'queued user work', turnKey: 'message-queue:als' };
}

function currentFrame() {
  return {
    agentId: getCurrentAgentId(),
    chat: getCurrentAgentChat(),
    runtime: getRuntimeContentGenerator(),
    allowlist: getCurrentAgentConfiguredToolAllowlist(),
    disallowedTools: getCurrentAgentDisallowedTools(),
  };
}

describe('queued submission agent-frame ownership', () => {
  it.each([
    { kind: 'user' as const, expectedType: SendMessageType.UserQuery },
    { kind: 'goal' as const, expectedType: SendMessageType.Goal },
    { kind: 'peer' as const, expectedType: SendMessageType.Teammate },
  ])(
    'drains $kind submissions outside the complete background agent frame',
    async ({ kind, expectedType }) => {
      let popped = false;
      const submission = submissionFor(kind);
      let popFrame: ReturnType<typeof currentFrame> | undefined;
      const popNextSubmission = vi.fn(() => {
        if (popped) return null;
        popped = true;
        popFrame = currentFrame();
        return submission;
      });
      let submitFrame: ReturnType<typeof currentFrame> | undefined;
      let historyFrame: ReturnType<typeof currentFrame> | undefined;
      let submittedType: SendMessageType | undefined;
      const submitQuery = vi.fn((...args: unknown[]) => {
        submittedType = args[1] as SendMessageType;
        submitFrame = currentFrame();
        return Promise.resolve();
      });
      const addHistoryItem = vi.fn(() => {
        historyFrame = currentFrame();
        return 1;
      });
      const subagentChat = {} as never;
      const subagentView = {
        contentGenerator: {},
        contentGeneratorConfig: {
          model: 'qwen-turbo',
          contextWindowSize: 8_000,
        },
      } as unknown as RuntimeContentGeneratorView;
      let view: ReturnType<typeof renderHook> | undefined;

      await runWithAgentContext('subagent-1', () =>
        runWithRuntimeContentGenerator(subagentView, () =>
          runWithAgentConfiguredToolAllowlist(['read_file'], () =>
            runWithAgentDisallowedTools(['shell'], () =>
              runWithAgentChat(subagentChat, async () => {
                expect(currentFrame()).toEqual({
                  agentId: 'subagent-1',
                  chat: subagentChat,
                  runtime: subagentView,
                  allowlist: ['read_file'],
                  disallowedTools: ['shell'],
                });
                await act(async () => {
                  view = renderHook(() =>
                    useQueuedSubmissionDrain({
                      config: makeFakeConfig(),
                      isConfigInitialized: true,
                      streamingState: StreamingState.Idle,
                      isProcessing: false,
                      dialogsVisible: false,
                      pendingSubmissionCount: 1,
                      getPendingSubmissionCount: () => (popped ? 0 : 1),
                      popNextSubmission,
                      enqueueGoalTurn: vi.fn(),
                      restoreMessages: vi.fn(),
                      restorePeerMessage: vi.fn(),
                      addHistoryItem,
                      submitQuery,
                      submissionInFlightRef: { current: false },
                      submissionSettledRevision: 0,
                    }),
                  );
                });
                await vi.waitFor(() => expect(submitQuery).toHaveBeenCalled());
              }),
            ),
          ),
        ),
      );

      expect(submitFrame).toEqual({
        agentId: null,
        chat: undefined,
        runtime: undefined,
        allowlist: undefined,
        disallowedTools: undefined,
      });
      expect(popFrame).toEqual(submitFrame);
      expect(submittedType).toBe(expectedType);
      if (kind === 'peer') {
        expect(historyFrame).toEqual(submitFrame);
        expect(addHistoryItem).toHaveBeenCalledOnce();
      } else {
        expect(addHistoryItem).not.toHaveBeenCalled();
      }
      view?.unmount();
    },
  );
});
