/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

describe.each(['loadSession', 'resumeSession'] as const)(
  '%s restored question activity',
  (entrypoint) => {
    it.each([
      'complete',
      'error',
      'cancel',
      'timeout',
      'answer',
      'decline',
    ] as const)(
      'preserves activity until a user responds (%s)',
      async (scenario) => {
        let finish!: () => void;
        let fail!: (error: Error) => void;
        const gate = new Promise<void>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        });
        let questionResponse: RequestPermissionResponse | undefined;
        const handle = makeChannel({
          loadSessionImpl: () => ({
            configOptions: [],
            _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
          }),
          resumeSessionImpl: () => ({
            configOptions: [],
            _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
          }),
          promptImpl: async (request) => {
            if (request.prompt.length > 0) return { stopReason: 'end_turn' };
            if (scenario === 'complete' || scenario === 'error') {
              await gate;
            } else {
              questionResponse = await handle.agentConnection.requestPermission(
                {
                  sessionId: request.sessionId,
                  toolCall: {
                    toolCallId: 'original-question',
                    title: 'Choose one',
                    _meta: { qwenInteractionKind: 'user_question' },
                  },
                  options: [
                    { optionId: 'allow', name: 'Answer', kind: 'allow_once' },
                  ],
                },
              );
            }
            return { stopReason: 'end_turn' };
          },
        });
        const bridge = makeBridge({
          channelFactory: async () => handle.channel,
          restoreAskUserQuestion: true,
          permissionResponseTimeoutMs: scenario === 'timeout' ? 50 : 0,
        });
        try {
          const session = await bridge[entrypoint]({
            sessionId: 'restored-question',
            workspaceCwd: WS_A,
            clientId: 'client',
          });
          await vi.waitFor(() =>
            expect(handle.agent.promptCalls).toHaveLength(1),
          );
          expect(handle.agent.promptCalls[0].prompt).toEqual([]);
          expect(
            handle.agent.promptCalls[0]._meta?.[
              'qwen.daemon.restoreAskUserQuestion'
            ],
          ).toBe(true);
          if (scenario === 'complete') finish();
          if (scenario === 'error') fail(new Error('restore failed'));
          if (
            scenario === 'cancel' ||
            scenario === 'answer' ||
            scenario === 'decline'
          ) {
            await vi.waitFor(() =>
              expect(bridge.pendingPermissionCount).toBe(1),
            );
            const before = bridge.getSessionSummary(session.sessionId);
            expect(before.updatedAt).toBeUndefined();
            if (scenario === 'cancel') {
              await bridge.cancelSession(session.sessionId);
            } else {
              expect(
                bridge.respondToSessionPermission(
                  session.sessionId,
                  before.pendingInteractions![0].requestId,
                  {
                    outcome:
                      scenario === 'answer'
                        ? { outcome: 'selected', optionId: 'allow' }
                        : { outcome: 'cancelled' },
                  },
                  { clientId: session.clientId },
                ),
              ).toBe(true);
            }
          }
          await vi.waitFor(() =>
            expect(
              bridge.getSessionSummary(session.sessionId).hasActivePrompt,
            ).toBe(false),
          );
          const updatedAt = bridge.getSessionSummary(
            session.sessionId,
          ).updatedAt;
          if (scenario === 'answer' || scenario === 'decline') {
            expect(updatedAt).toBeDefined();
            expect(questionResponse?.outcome.outcome).toBe(
              scenario === 'answer' ? 'selected' : 'cancelled',
            );
          } else {
            expect(updatedAt).toBeUndefined();
          }
          expect(handle.agent.promptCalls).toHaveLength(1);
          await bridge.sendPrompt(
            session.sessionId,
            {
              sessionId: session.sessionId,
              prompt: [{ type: 'text', text: 'New request' }],
            },
            undefined,
            { clientId: session.clientId },
          );
          expect(
            bridge.getSessionSummary(session.sessionId).updatedAt,
          ).toBeDefined();
        } finally {
          await bridge.shutdown();
        }
      },
    );
  },
);
