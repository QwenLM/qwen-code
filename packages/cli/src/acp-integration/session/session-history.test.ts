/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  runAcpToolBatchSpy,
  chatRecord,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  currentModel,
  mockChatRecordingService,
  mockFileHistoryService,
  mockLlmClient,
  mockToolRegistry,
  mockConfirmingTool,
  firstSentMessage,
  textParts,
  runExitPlanModeApprovalPrompt,
  enableSessionWorkflowRevisionContext,
  setTestSession,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Session } from './Session.js';

import type {
  PromptLedgerRecord,
  PromptLedgerTerminalRecord,
} from '@qwen-code/acp-bridge/promptLedger';

import {
  getStartupContextLength,
  markCompressedHistory,
  RETAINED_COMPACTION_TAIL_REMINDER,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { detectTurnInterruption } from '@qwen-code/qwen-code-core/core/turn-interruption.js';
import { FinishReason } from '@qwen-code/qwen-code-core/core/genai-compat.js';

import type { UserTurnInput } from '@qwen-code/qwen-code-core/core/client.js';

import {
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '@qwen-code/qwen-code-core/services/session-api-history.js';

import type { Content, Part } from '@google/genai';

import {
  ApprovalMode,
  SYSTEM_REMINDER_OPEN,
  SYSTEM_REMINDER_CLOSE,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import { ExitPlanModeTool } from '@qwen-code/qwen-code-core/tools/exitPlanMode.js';

import type {
  RequestPermissionResponse,
  SessionUpdate,
} from '@agentclientprotocol/sdk';

describe('Session', () => {
  setupSessionTests();

  describe('continueLastTurn', () => {
    it('uses classifiable recovery history before the bounded pre-check', async () => {
      const getHistoryForRecovery = vi.fn(() => [
        { role: 'model', parts: [{ text: 'Done.' }] },
      ]);
      Object.assign(mockChat, { getHistoryForRecovery });
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'restored context' }] },
      ]);

      expect(session.getRecoveryStatus()).toEqual({
        kind: 'clean',
        canContinue: false,
      });
      expect(getHistoryForRecovery).toHaveBeenCalledWith(50);
    });

    it.each(['user', 'unknown', 'interrupted'] as const)(
      'checks raw transcript cancellation before admission (%s)',
      async (reason) => {
        const input: Content = {
          role: 'user',
          parts: [{ text: 'unfinished task' }],
        };
        markApiHistoryPrompt(input, 'client-turn');
        vi.mocked(mockChat.getHistory).mockReturnValue([input]);
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue([input]);
        const records = [
          chatRecord({
            uuid: 'input',
            promptId: 'client-turn',
            daemonPromptId: 'daemon-turn',
            message: input,
          }),
          chatRecord({
            uuid: 'result',
            parentUuid: 'input',
            type: 'system',
            subtype: 'turn_result',
            promptId: 'client-turn',
            systemPayload: {
              promptId: 'daemon-turn',
              state: 'cancelled',
              startedAt: 1_000,
              endedAt: 2_500,
              ...(reason !== 'interrupted' ? { cancelledAt: 2_200 } : {}),
              ...(reason === 'user' ? { cancelReason: 'user' } : {}),
            },
          }),
        ];
        mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue(
          records,
        );
        const canContinue = reason === 'interrupted';
        for (let attempt = 0; attempt < 2; attempt++) {
          expect(await session.continueLastTurn()).toEqual({
            accepted: canContinue,
            interruption: 'interrupted_prompt',
          });
          if (!canContinue) {
            await expect(
              session.prompt(
                {
                  sessionId: session.sessionId,
                  prompt: [],
                  _meta: { 'qwen.daemon.continueLastTurn': true },
                },
                {
                  version: 1,
                  sessionId: session.sessionId,
                  promptId: `refused-${attempt}`,
                },
              ),
            ).resolves.toEqual({ stopReason: 'end_turn' });
          }
        }
        const clientStatus = await session.getRecoveryStatusForClient();
        expect(clientStatus.kind).toBe('interrupted_prompt');
        expect(clientStatus.canContinue).toBe(reason !== 'user');
        expect(clientStatus.cancellationConfirmationId).toBe(
          reason === 'unknown' ? 'result' : undefined,
        );
        if (reason === 'unknown') {
          const statusWhileLoading = session.getRecoveryStatusForClient();
          const internals = session as unknown as {
            pendingPrompt: AbortController | null;
          };
          internals.pendingPrompt = new AbortController();
          try {
            await expect(statusWhileLoading).resolves.toEqual({
              kind: 'clean',
              canContinue: false,
            });
          } finally {
            internals.pendingPrompt = null;
          }
        }
        expect((await session.continueLastTurn('stale')).accepted).toBe(false);
        expect((await session.continueLastTurn('result')).accepted).toBe(
          reason === 'unknown',
        );
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordTurnAttempt,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordTurnResult,
        ).not.toHaveBeenCalled();
      },
    );

    it.each(['disabled', 'read-failure'] as const)(
      'keeps recovery status readable and continuation blocked when recording is %s',
      async (recording) => {
        vi.mocked(mockChat.getHistory).mockReturnValue([
          { role: 'user', parts: [{ text: 'unfinished task' }] },
        ]);
        if (recording === 'disabled') {
          vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
            undefined,
          );
        } else {
          mockChatRecordingService.readActiveTranscriptChain.mockRejectedValue(
            new Error('sticky transcript write failure'),
          );
        }
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(session.getRecoveryStatusForClient()).resolves.toEqual({
            kind: 'interrupted_prompt',
            canContinue: false,
          });
          await expect(session.continueLastTurn()).resolves.toEqual({
            accepted: false,
            interruption: 'interrupted_prompt',
          });
        }
        await expect(
          session.prompt({
            sessionId: session.sessionId,
            prompt: [],
            _meta: { 'qwen.daemon.continueLastTurn': true },
          }),
        ).rejects.toThrow(
          recording === 'disabled'
            ? 'Recovery requires a session transcript'
            : 'sticky transcript write failure',
        );
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordTurnAttempt,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordTurnResult,
        ).not.toHaveBeenCalled();
      },
    );

    it('returns none and starts no continuation when the last turn ended cleanly', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'hi' }] },
        { role: 'model', parts: [{ text: 'all done' }] },
      ]);
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      const result = await session.continueLastTurn();

      expect(result).toEqual({ accepted: false, interruption: 'none' });
      expect(session.getRecoveryStatus()).toEqual({
        kind: 'clean',
        canContinue: false,
      });
      const classify = vi.spyOn(session, 'getRecoveryStatus');
      await expect(session.getRecoveryStatusForClient()).resolves.toEqual({
        kind: 'clean',
        canContinue: false,
      });
      expect(classify).toHaveBeenCalledOnce();
      expect(
        mockChatRecordingService.readActiveTranscriptChain,
      ).not.toHaveBeenCalled();
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it('accepts an interrupted prompt as the classification only, without firing the turn itself', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'unanswered question' }] },
      ]);
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      const result = await session.continueLastTurn();

      expect(result).toEqual({
        accepted: true,
        interruption: 'interrupted_prompt',
      });
      expect(session.getRecoveryStatus()).toEqual({
        kind: 'interrupted_prompt',
        canContinue: true,
      });
      // continueLastTurn is now a pure accept/reject pre-check — the daemon
      // bridge drives the actual turn through sendPrompt, so the agent must NOT
      // fire its own internal prompt() here.
      await Promise.resolve();
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it('classifies a turn with dangling tool calls as interrupted_turn', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'read it' }] },
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
          ],
        },
      ]);
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      const result = await session.continueLastTurn();

      expect(result).toEqual({
        accepted: true,
        interruption: 'interrupted_turn',
      });
      expect(session.getRecoveryStatus()).toEqual({
        kind: 'interrupted_turn',
        canContinue: true,
      });
      // continueLastTurn is decision-only for interrupted_turn too — the bridge
      // drives the turn, so the agent must not fire its own prompt() here.
      await Promise.resolve();
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it('rejects when the gemini client is not initialized', async () => {
      vi.mocked(mockLlmClient.isInitialized).mockReturnValue(false);
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      const result = await session.continueLastTurn();

      expect(result).toEqual({ accepted: false, interruption: 'none' });
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it.each(['runtime', 'legacy'] as const)(
      'rejects %s history gaps both in the status and before execution',
      async (source) => {
        vi.mocked(mockChat.getHistory).mockReturnValue([
          { role: 'user', parts: [{ text: 'unanswered' }] },
        ]);
        expect(await session.continueLastTurn()).toEqual({
          accepted: true,
          interruption: 'interrupted_prompt',
        });

        const historyGaps = [
          { childUuid: 'child', missingParentUuid: 'missing' },
        ];
        Object.assign(mockConfig, {
          getSessionRestoreRuntime: vi.fn().mockReturnValue({
            historyGaps: source === 'runtime' ? historyGaps : [],
          }),
          getResumedSessionData: vi.fn().mockReturnValue({
            historyGaps: source === 'legacy' ? historyGaps : [],
          }),
        });

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'degraded_history',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
        expect(
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [],
            _meta: { 'qwen.daemon.continueLastTurn': true },
          }),
        ).toEqual({ stopReason: 'end_turn' });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          mockChat.stripOrphanedUserEntriesFromHistory,
        ).not.toHaveBeenCalled();
      },
    );

    it.each([
      '550e8400-e29b-41d4-a716-446655440000',
      '550E8400-E29B-41D4-A716-446655440000',
    ])(
      'retains finalized history gaps for %s only in its original session',
      async (storageSessionId) => {
        const restoreRuntime = vi.fn().mockReturnValue({
          historyGaps: [{ childUuid: 'child', missingParentUuid: 'missing' }],
        });
        Object.assign(mockConfig, {
          getSessionRestoreRuntime: restoreRuntime,
          getResumedSessionData: vi.fn().mockReturnValue(undefined),
        });
        vi.mocked(mockConfig.getSessionId).mockReturnValue(storageSessionId);
        session.dispose();
        setTestSession(
          new Session(
            storageSessionId.toLowerCase(),
            mockConfig,
            mockClient,
            mockSettings,
          ),
        );
        restoreRuntime.mockReturnValue(undefined);
        vi.mocked(mockChat.getHistory).mockReturnValue([
          { role: 'user', parts: [{ text: 'unanswered' }] },
        ]);

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'degraded_history',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
        await session.prompt({
          sessionId: storageSessionId.toLowerCase(),
          prompt: [],
          _meta: { 'qwen.daemon.continueLastTurn': true },
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          mockChat.stripOrphanedUserEntriesFromHistory,
        ).not.toHaveBeenCalled();

        vi.mocked(mockConfig.getSessionId).mockReturnValue('new-session-id');
        expect(session.getRecoveryStatus()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
      },
    );

    it.each(['retry', 'continue'] as const)(
      'preserves the stripped prompt identity when resending through %s',
      async (mode) => {
        pinLegacyLoop();
        const promptId = 'test-session-id########7';
        const orphan: Content = {
          role: 'user',
          parts: [{ text: 'unanswered' }],
        };
        markApiHistoryPrompt(orphan, promptId);
        vi.mocked(mockChat.getHistory).mockReturnValue([orphan]);
        vi.mocked(mockChat.stripOrphanedUserEntriesFromHistory).mockReturnValue(
          [orphan],
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt:
            mode === 'retry' ? [{ type: 'text', text: 'unanswered' }] : [],
          _meta: {
            [mode === 'retry'
              ? 'qwen.daemon.retry'
              : 'qwen.daemon.continueLastTurn']: true,
          },
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          currentModel,
          expect.any(Object),
          expect.any(String),
          undefined,
          { isSessionTurn: true, retractToolCallsOnRetry: true, promptId },
        );
        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalled();
      },
    );

    it('preserves the orphaned turn when a continuation send fails (no data loss)', async () => {
      pinLegacyLoop();
      // An interrupted prompt: an orphaned user turn the model never answered.
      const promptId = 'test-session-id########7';
      const orphan: Content = {
        role: 'user',
        parts: [{ text: 'unanswered' }],
      };
      markApiHistoryPrompt(orphan, promptId);
      vi.mocked(mockChat.getHistory).mockReturnValue([orphan]);
      vi.mocked(mockChat.stripOrphanedUserEntriesFromHistory).mockReturnValue([
        orphan,
      ]);
      // Force the continuation send to fail NON-cancelled (session token limit)
      // so it hits the `!responseStream` branch — the data-loss window.
      mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
      mockLlmClient.tryCompressChat.mockResolvedValue({
        originalTokenCount: 999,
        newTokenCount: 999,
        compressionStatus: core.CompressionStatus.NOOP,
      });

      const continueRequest = {
        prompt: [],
        sessionId: 'test-session-id',
        _meta: { 'qwen.daemon.continueLastTurn': true },
      } as unknown as Parameters<typeof session.prompt>[0];
      const result = await session.prompt(continueRequest);

      expect(result).toEqual({ stopReason: 'max_tokens' });
      // The orphan was stripped before the send; on a non-cancelled failure the
      // full message must be preserved back into history, not dropped.
      expect(mockChat.stripOrphanedUserEntriesFromHistory).toHaveBeenCalled();
      expect(mockChat.addHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'user',
          parts: expect.arrayContaining([
            expect.objectContaining({ text: 'unanswered' }),
          ]),
        }),
      );
      expect(
        getApiHistoryPromptId(vi.mocked(mockChat.addHistory).mock.calls[0]![0]),
      ).toBe(promptId);
    });

    it('restores the orphaned turn when a continuation send throws (no data loss)', async () => {
      // Same data-loss window as above, but the send THROWS instead of
      // returning a graceful null stream — the path #preserveUnsentMessageHistory
      // misses. The catch must restore the stripped orphan.
      mockChat.getHistory = vi
        .fn()
        .mockReturnValue([{ role: 'user', parts: [{ text: 'unanswered' }] }]);
      mockChat.stripOrphanedUserEntriesFromHistory = vi
        .fn()
        .mockReturnValue([{ role: 'user', parts: [{ text: 'unanswered' }] }]);
      // No token limit, so we reach the send; the send then throws.
      mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(0);
      mockChat.sendMessageStream = vi
        .fn()
        .mockRejectedValue(new Error('send blew up'));

      const continueRequest = {
        prompt: [],
        sessionId: 'test-session-id',
        _meta: { 'qwen.daemon.continueLastTurn': true },
      } as unknown as Parameters<typeof session.prompt>[0];

      await expect(session.prompt(continueRequest)).rejects.toThrow(
        'send blew up',
      );

      expect(mockChat.stripOrphanedUserEntriesFromHistory).toHaveBeenCalled();
      expect(mockChat.addHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'user',
          parts: expect.arrayContaining([
            expect.objectContaining({ text: 'unanswered' }),
          ]),
        }),
      );
    });

    it('keeps a fresh turn rewindable when it is cancelled before the send', async () => {
      pinLegacyLoop();
      // A fresh turn's mark used to be delegated to the send
      // (llm-chat.ts markApiHistoryPrompt), so a cancellation arriving
      // before the send left the pushed history entry unmarked — the turn
      // stayed unrewindable for the rest of the session (R1-3).
      let releaseCompression!: () => void;
      const compressionGate = new Promise<void>((resolve) => {
        releaseCompression = resolve;
      });
      mockLlmClient.tryCompressChat.mockImplementation(async () => {
        await compressionGate;
        return {
          originalTokenCount: 1,
          newTokenCount: 1,
          compressionStatus: core.CompressionStatus.NOOP,
        };
      });

      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });
      await vi.waitFor(() =>
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalled(),
      );
      // Cancel while the turn is still in pre-send compression: the send is
      // never reached, so the send-path mark never runs either.
      await session.cancelPendingPrompt();
      releaseCompression();
      await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });

      expect(mockChat.addHistory).toHaveBeenCalled();
      const [pushedEntry] = vi.mocked(mockChat.addHistory).mock.calls[0]!;
      const promptId = getApiHistoryPromptId(pushedEntry);
      expect(promptId).toMatch(/^test-session-id########\d+$/);
      expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
        'hello',
        undefined,
        undefined,
        promptId,
        undefined,
      );

      // The recorder boundary and the file snapshot exist for this turn;
      // with the entry marked at push time, the cut point resolves instead
      // of refusing for the rest of the session.
      mockChatRecordingService.getRewindTurnIndex.mockImplementation(
        (id: string) => (id === promptId ? 0 : -1),
      );
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([pushedEntry]);
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
        {
          promptId,
          timestamp: new Date('2026-10-11T00:00:00.000Z'),
          trackedFileBackups: {},
        },
      ]);

      expect(session.getRewindCutPoint(promptId!)).toBe(0);
    });

    it("keeps a continued turn's stripped identity when cancelled before the send", async () => {
      pinLegacyLoop();
      // A retry/continuation reuses the identity of the entries it stripped.
      // The pre-send cancel path used to re-stamp that entry with the
      // transport id — the previous turn's mark — which duplicated an earlier
      // turn under the unique-match resolver and made both refuse.
      const previous: Content = {
        role: 'user',
        parts: [{ text: 'previous prompt' }],
      };
      markApiHistoryPrompt(previous, 'previous-prompt');
      const orphan: Content = { role: 'user', parts: [{ text: 'unanswered' }] };
      markApiHistoryPrompt(orphan, 'continued-prompt');
      mockChat.getHistory = vi.fn().mockReturnValue([previous]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([previous]);
      mockChat.stripOrphanedUserEntriesFromHistory = vi
        .fn()
        .mockReturnValue([orphan]);

      let releaseCompression!: () => void;
      const compressionGate = new Promise<void>((resolve) => {
        releaseCompression = resolve;
      });
      mockLlmClient.tryCompressChat.mockImplementation(async () => {
        await compressionGate;
        return {
          originalTokenCount: 1,
          newTokenCount: 1,
          compressionStatus: core.CompressionStatus.NOOP,
        };
      });

      const prompt = session.prompt({
        prompt: [],
        sessionId: 'test-session-id',
        _meta: { 'qwen.daemon.continueLastTurn': true },
      } as unknown as Parameters<typeof session.prompt>[0]);
      await vi.waitFor(() =>
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalled(),
      );
      await session.cancelPendingPrompt();
      releaseCompression();
      await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });

      const pushed = vi.mocked(mockChat.addHistory).mock.calls.at(-1)![0];
      expect(getApiHistoryPromptId(pushed)).toBe('continued-prompt');
    });

    it('does not lend a live prompt id to a retry that stripped nothing', async () => {
      pinLegacyLoop();
      // A retry whose history tail is a model entry strips nothing, so it has
      // no identity of its own to reuse. Lending the last live id would stamp
      // a second entry with the previous turn's mark, and the unique-match
      // resolver would then refuse both turns for the rest of the session.
      const previous: Content = { role: 'user', parts: [{ text: 'previous' }] };
      markApiHistoryPrompt(previous, 'previous-prompt');
      const history: Content[] = [
        previous,
        { role: 'model', parts: [{ text: 'first answer' }] },
      ];
      mockChat.getHistory = vi.fn().mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      mockChat.stripOrphanedUserEntriesFromHistory = vi
        .fn()
        .mockReturnValue([]);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'retried' }] } }],
            },
          },
        ]),
      );

      await session.prompt({
        prompt: [],
        sessionId: 'test-session-id',
        _meta: { 'qwen.daemon.retry': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      const sendOptions = vi.mocked(mockChat.sendMessageStream).mock
        .calls[0][4];
      expect(sendOptions).toEqual({
        isSessionTurn: true,
        retractToolCallsOnRetry: true,
      });
    });

    it('does not re-lend an id that is still live after a retry strips only a continuation', async () => {
      pinLegacyLoop();
      // A fresh turn cancelled between tool laps pushes a continuation
      // stamped with the turn's own id. A retry then strips that trailing
      // continuation only: the prompt entry carrying the same id survives,
      // so lending the id again would duplicate the mark and make the
      // unique-match resolver refuse the turn (R11-1).
      const promptId = 'test-session-id########7';
      const promptEntry: Content = {
        role: 'user',
        parts: [{ text: 'cancelled turn' }],
      };
      markApiHistoryPrompt(promptEntry, promptId);
      const continuation: Content = {
        role: 'user',
        parts: [
          { functionResponse: { id: 'call-1', name: 'read', response: {} } },
        ],
      };
      markApiHistoryPrompt(continuation, promptId);
      mockChat.getHistory = vi.fn().mockReturnValue([promptEntry]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([promptEntry]);
      mockChat.stripOrphanedUserEntriesFromHistory = vi
        .fn()
        .mockReturnValue([continuation]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        prompt: [{ type: 'text', text: 'cancelled turn' }],
        sessionId: 'test-session-id',
        _meta: { 'qwen.daemon.retry': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      const sendOptions = vi.mocked(mockChat.sendMessageStream).mock
        .calls[0][4];
      expect(sendOptions).toEqual({
        isSessionTurn: true,
        retractToolCallsOnRetry: true,
      });
    });

    it('re-lends the newest stripped id when a retry strips two orphans', async () => {
      pinLegacyLoop();
      // Two turns cancelled before their send leave an orphan run that the
      // strip hands back in history order, so the first dead id belongs to an
      // older turn. The recorder keys the retried turn by its newest id;
      // lending the older one would mark the re-send P1 while the recorder
      // files it under P2, and cutPoint('P2') would then refuse the turn
      // the user just retried (R11-1 arm 2).
      const settled: Content = { role: 'user', parts: [{ text: 'settled' }] };
      markApiHistoryPrompt(settled, 'test-session-id########5');
      const older: Content = { role: 'user', parts: [{ text: 'first' }] };
      markApiHistoryPrompt(older, 'test-session-id########6');
      const newer: Content = { role: 'user', parts: [{ text: 'second' }] };
      markApiHistoryPrompt(newer, 'test-session-id########7');
      mockChat.getHistory = vi.fn().mockReturnValue([settled]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([settled]);
      mockChat.stripOrphanedUserEntriesFromHistory = vi
        .fn()
        .mockReturnValue([older, newer]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        prompt: [{ type: 'text', text: 'second' }],
        sessionId: 'test-session-id',
        _meta: { 'qwen.daemon.retry': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      const sendOptions = vi.mocked(mockChat.sendMessageStream).mock
        .calls[0][4];
      expect(sendOptions).toEqual({
        isSessionTurn: true,
        retractToolCallsOnRetry: true,
        promptId: 'test-session-id########7',
      });
    });

    it('associates a recording-disabled fresh prompt with its admitted daemon identity', async () => {
      pinLegacyLoop();
      vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(undefined);
      const snapshots: core.FileHistorySnapshot[] = [];
      vi.mocked(mockFileHistoryService.getSnapshots).mockImplementation(
        () => snapshots,
      );
      vi.mocked(mockFileHistoryService.makeSnapshot).mockImplementation(
        async (promptId: string) => {
          snapshots.push({
            promptId,
            timestamp: new Date('2026-10-13T00:00:00Z'),
            trackedFileBackups: {},
          });
        },
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mockLlmClient.tryCompressChat.mockImplementation(async () => {
        await gate;
        return {
          originalTokenCount: 1,
          newTokenCount: 1,
          compressionStatus: core.CompressionStatus.NOOP,
        };
      });
      const pending = session.prompt(
        {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'fresh prompt' }],
        },
        { version: 1, sessionId: 'test-session-id', promptId: 'daemon-fresh' },
      );
      await vi.waitFor(() =>
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalled(),
      );
      await session.cancelPendingPrompt();
      release();
      await expect(pending).resolves.toMatchObject({ stopReason: 'cancelled' });
      const snapshot = snapshots.at(-1)!;
      expect(snapshot.promptId).toMatch(/^test-session-id########\d+$/);
      expect(session.getRewindDaemonPromptId(snapshot.promptId)).toBe(
        'daemon-fresh',
      );
      expect(session.getRewindDaemonPromptId('unknown')).toBeUndefined();
      const [entry] = vi.mocked(mockChat.addHistory).mock.calls.at(-1)!;
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([entry]);
      expect(session.rewindToTurn(0, { rewindFiles: false })).toEqual({
        targetTurnIndex: 0,
        apiTruncateIndex: 0,
        daemonPromptId: 'daemon-fresh',
      });
    });

    it('rejects (accepted:false) when a prompt is already in flight', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'unanswered' }] },
      ]);
      // Simulate an active prompt so the re-entrancy guard trips: there is no
      // settled turn to continue while one is running.
      (
        session as unknown as { pendingPrompt: AbortController | null }
      ).pendingPrompt = new AbortController();
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      const result = await session.continueLastTurn();

      expect(result).toEqual({
        accepted: false,
        interruption: 'none',
      });
      expect(session.getRecoveryStatus()).toEqual({
        kind: 'clean',
        canContinue: false,
      });
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it('reports clean for a restored session whose tail is an unanswered notification', async () => {
      // The daemon persists every background notification before its automatic
      // turn runs. When such a notification's turn never ran, a cold load
      // projects it as a plain `role: 'user'` tail (the record's subtype and
      // provenance do not survive into `Content`) that nothing will ever
      // answer — so the session used to come back as `interrupted_prompt`, with
      // the recovery banner pinned on a turn that had ended with `end_turn`.
      // Drive the same projection `GeminiClient` seeds the live chat with on
      // restore (`buildSessionHistoryFromConversation`).
      const notificationRecord = (index: number, summary: string) => ({
        uuid: `m-${index}`,
        parentUuid: index === 0 ? null : `m-${index - 1}`,
        sessionId: 'test-session-id',
        timestamp: '2026-09-16T00:00:00.000Z',
        type: 'user' as const,
        subtype: 'notification' as const,
        provenance: 'system' as const,
        cwd: '/tmp/project',
        version: 'test',
        message: {
          role: 'user',
          parts: [
            {
              text:
                `<task-notification><task-id>agent-1</task-id>` +
                `<status>completed</status><summary>${summary}</summary>` +
                `</task-notification>`,
            },
          ],
        },
        systemPayload: { displayText: 'Background task completed.' },
      });
      const restored = core.buildSessionHistoryFromConversation({
        messages: [
          {
            uuid: 'm-0',
            parentUuid: null,
            sessionId: 'test-session-id',
            timestamp: '2026-09-16T00:00:00.000Z',
            type: 'user' as const,
            cwd: '/tmp/project',
            version: 'test',
            message: {
              role: 'user',
              parts: [{ text: 'run it in the background' }],
            },
          },
          {
            uuid: 'm-1',
            parentUuid: 'm-0',
            sessionId: 'test-session-id',
            timestamp: '2026-09-16T00:00:01.000Z',
            type: 'assistant' as const,
            cwd: '/tmp/project',
            version: 'test',
            message: { role: 'model', parts: [{ text: 'all done' }] },
          },
          notificationRecord(2, 'Agent "explore" completed.'),
          notificationRecord(3, 'Agent "build" completed.'),
        ],
      });
      // Sanity: the projection really does end in unanswered user entries, so
      // this exercises the classifier instead of an already-clean tail.
      expect(restored.apiHistory.at(-1)?.role).toBe('user');
      vi.mocked(mockChat.getHistory).mockReturnValue(restored.apiHistory);
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      expect(session.getRecoveryStatus()).toEqual({
        kind: 'clean',
        canContinue: false,
      });
      expect(await session.continueLastTurn()).toEqual({
        accepted: false,
        interruption: 'none',
      });
      expect(promptSpy).not.toHaveBeenCalled();
    });

    it('rejects when an automatic notification turn is in flight', async () => {
      // The harmful half: a notification turn runs under
      // `notificationAbortController` and never installs `pendingPrompt`, so the
      // re-entrancy guard used to miss it and report `canContinue: true`. The
      // bridge then drives the continuation through the normal prompt-admission
      // path, which aborts `notificationAbortController` — the recovery button
      // killed a healthy turn.
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'unanswered' }] },
      ]);
      const internals = session as unknown as {
        notificationAbortController: AbortController | null;
        notificationProcessing: boolean;
      };
      const liveTurn = new AbortController();
      internals.notificationAbortController = liveTurn;
      internals.notificationProcessing = true;
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      try {
        expect(session.getRecoveryStatus()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
        expect(promptSpy).not.toHaveBeenCalled();
        expect(liveTurn.signal.aborted).toBe(false);
      } finally {
        internals.notificationAbortController = null;
        internals.notificationProcessing = false;
      }
    });

    it('rejects when an automatic cron turn is in flight', async () => {
      // Same guard gap as the notification turn: cron runs under
      // `cronAbortController`, which prompt admission aborts as well.
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'unanswered' }] },
      ]);
      const internals = session as unknown as {
        cronAbortController: AbortController | null;
        cronProcessing: boolean;
      };
      const liveTurn = new AbortController();
      internals.cronAbortController = liveTurn;
      internals.cronProcessing = true;

      try {
        expect(session.getRecoveryStatus()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
        expect(liveTurn.signal.aborted).toBe(false);
      } finally {
        internals.cronAbortController = null;
        internals.cronProcessing = false;
      }
    });

    it('rejects while a close gate is held even though no turn is in flight', async () => {
      // `#hasActiveTurn()` has no member for `closing`, yet
      // `assertCanStartTurn()` rejects on it as its FIRST statement. A close
      // gate held while every turn has already settled (`beginClose()` across
      // `waitForActiveTurnsToSettle()`, or a disposed session) therefore used
      // to report `canContinue: true`: the banner offered Continue,
      // `continueLastTurn()` accepted, and the bridge drove the continuation
      // into `'Session is closing'` — the accept-then-fail round trip this
      // guard exists to prevent. Set the private flag the way the sibling
      // tests set `notificationProcessing`.
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'unanswered' }] },
      ]);
      const internals = session as unknown as { closing: boolean };
      internals.closing = true;
      const promptSpy = vi
        .spyOn(session, 'prompt')
        .mockResolvedValue({ stopReason: 'end_turn' });

      try {
        expect(session.getRecoveryStatus()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'interrupted_prompt',
        });
        expect(promptSpy).not.toHaveBeenCalled();
      } finally {
        internals.closing = false;
      }
    });

    it('recovers a FAILED automatic notification turn that carries reminders', async () => {
      // Sibling of the in-flight case above, for the state where the turn is
      // already over. A notification turn pushes its
      // `[...systemReminders, ...notificationParts]` user entry into live
      // history before any attempt; if the stream then fails mid-turn with no
      // `functionCall` delivered, no model entry is pushed, so that entry IS
      // the tail — and the `catch` does not re-queue while the `finally`
      // clears `notificationAbortController`, so `#hasActiveTurn()` is false.
      // Trimming that entry as structural certifies `clean` and leaves the
      // turn with no re-drive at all (`persistedBackgroundNotificationTaskIds`
      // already holds the taskId). Nothing is in flight here, on purpose.
      vi.mocked(mockChat.getHistory).mockReturnValue([
        { role: 'user', parts: [{ text: 'earlier prompt' }] },
        { role: 'model', parts: [{ text: 'earlier answer' }] },
        {
          role: 'user',
          parts: [
            {
              text: '<system-reminder>\nplan mode is active\n</system-reminder>',
            },
            {
              text:
                `<task-notification><task-id>agent-1</task-id>` +
                `<status>failed</status>` +
                `<summary>Agent "explore" failed.</summary>` +
                `</task-notification>`,
            },
          ],
        },
      ]);

      expect(session.getRecoveryStatus()).toEqual({
        kind: 'interrupted_prompt',
        canContinue: true,
      });
      expect(await session.continueLastTurn()).toEqual({
        accepted: true,
        interruption: 'interrupted_prompt',
      });
    });

    describe('settled closed tool-result tail (recovery banner false positive)', () => {
      // A turn that settles `end_turn` on a final tool call (e.g.
      // `todo_write`) leaves the history tail as a `user`
      // `functionResponse` with no trailing model text. The tail
      // classifier cannot tell that from a crash after the tool run, so it
      // reads it as an interrupted tool-result submission — the only
      // witness that the turn settled is the prompt terminal ledger.
      const closedToolTail: Content[] = [
        { role: 'user', parts: [{ text: 'pin the turn prompt' }] },
        { role: 'model', parts: [{ text: 'working on it' }] },
        {
          role: 'model',
          parts: [
            { thought: true, text: 'Desktop is still running, pn=1.' },
            {
              functionCall: {
                id: 'call-settled-1',
                name: 'todo_write',
                args: { todos: [] },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-settled-1',
                name: 'todo_write',
                response: { output: { error: false } },
              },
            },
          ],
        },
      ];

      const completedTerminal = (
        overrides: Partial<PromptLedgerTerminalRecord> = {},
      ): PromptLedgerRecord => ({
        v: 1,
        promptId: 'prompt-1',
        terminal: 'completed',
        stopReason: 'end_turn',
        at: 1,
        ...overrides,
      });

      function createSessionWithLedger(
        records?: () => readonly PromptLedgerRecord[] | undefined,
        history: typeof closedToolTail = closedToolTail,
        inheritedTail = false,
      ): void {
        session.dispose();
        vi.mocked(mockChat.getHistory).mockReturnValue(history);
        setTestSession(
          new Session(
            'test-session-id',
            mockConfig,
            mockClient,
            mockSettings,
            undefined,
            undefined,
            [],
            () => false,
            undefined,
            [],
            undefined,
            records === undefined ? undefined : async () => records(),
            inheritedTail,
          ),
        );
      }

      it('reports clean for a turn that settled end_turn on a closed tool pair', async () => {
        // The bounded tail window normally holds the WHOLE admission pair —
        // the `in_flight` record and its terminal (multi-record is the
        // normal shape, not the edge case) — so the guard must read the
        // NEWEST record, and must not treat the same prompt's superseded
        // `in_flight` line as a dangling admission.
        createSessionWithLedger(() => [
          { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
          completedTerminal(),
        ]);

        // The conservative synchronous classification is unchanged...
        expect(session.getRecoveryStatus()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
        // ...and the ledger-backed client view certifies the tail.
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
      });

      it('keeps the banner when a terminal record sits beside a still in_flight admission', async () => {
        // A queued prompt legitimately has no terminal yet (`in_flight` is
        // written at admission, before dispatch): the tail may belong to
        // ITS turn, so the newest prompt's terminal cannot certify it.
        // File order: prompt-1 admitted, prompt-2 admitted (queued),
        // prompt-1 settled last — the newest record is a terminal, so only
        // the dangling-admission veto keeps the banner here.
        createSessionWithLedger(() => [
          { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
          { v: 1, promptId: 'prompt-2', state: 'in_flight', at: 2 },
          completedTerminal(),
        ]);
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
      });

      it('keeps the banner when the tail mixes a closed tool result with prompt text', async () => {
        createSessionWithLedger(
          () => [
            { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
            completedTerminal(),
          ],
          [
            { role: 'user', parts: [{ text: 'pin the turn prompt' }] },
            { role: 'model', parts: [{ text: 'working on it' }] },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-mixed-1',
                    name: 'todo_write',
                    args: { todos: [] },
                  },
                },
              ],
            },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'call-mixed-1',
                    name: 'todo_write',
                    response: { output: { error: false } },
                  },
                },
                { text: 'and while you are at it, the real question' },
              ],
            },
          ],
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
      });

      it('keeps the banner when the tail answers a tool call that is not in the history', async () => {
        createSessionWithLedger(
          () => [
            { v: 1, promptId: 'prompt-1', state: 'in_flight', at: 1 },
            completedTerminal(),
          ],
          [
            { role: 'user', parts: [{ text: 'do the thing' }] },
            { role: 'model', parts: [{ text: 'ok' }] },
            {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    id: 'call-ghost',
                    name: 'todo_write',
                    response: { output: { error: false } },
                  },
                },
              ],
            },
          ],
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
      });

      it('keeps the banner when the ledger has no witness', async () => {
        const witnesses: Array<
          (() => readonly PromptLedgerRecord[] | undefined) | undefined
        > = [
          undefined,
          () => undefined,
          () => {
            throw new Error('I/O error');
          },
          () => [{ v: 1, promptId: 'prompt-1', state: 'in_flight', at: 2 }],
          () => [completedTerminal({ terminal: 'cancelled' })],
          () => [completedTerminal({ terminal: 'error' })],
          () => [completedTerminal({ stopReason: 'max_tokens' })],
          // A completed terminal without a stop reason is ambiguous: the
          // turn ended, but not necessarily end_turn.
          () => [completedTerminal({ stopReason: undefined })],
        ];
        for (const witness of witnesses) {
          createSessionWithLedger(witness);
          expect(await session.getRecoveryStatusForClient()).toEqual({
            kind: 'interrupted_prompt',
            canContinue: true,
          });
        }
      });

      it('keeps the banner when the tail carries a real prompt, not tool results', async () => {
        createSessionWithLedger(
          () => [completedTerminal()],
          [{ role: 'user', parts: [{ text: 'unanswered prompt' }] }],
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
      });

      it('leaves a genuinely interrupted tool turn classified', async () => {
        createSessionWithLedger(
          () => [completedTerminal()],
          [
            { role: 'user', parts: [{ text: 'do the thing' }] },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-dangling',
                    name: 'run_shell_command',
                    args: { command: 'ls' },
                  },
                },
              ],
            },
          ],
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_turn',
          canContinue: true,
        });
      });

      // While a turn is running, the tail after a tool batch is the same
      // `user[functionResponse]` shape a genuinely interrupted turn leaves
      // behind, and the classifier cannot tell them apart. `kind` must not
      // report `interrupted_prompt` for an active turn: the web shell renders
      // the recovery banner from `kind`, not `canContinue`, so an in-flight
      // turn would pin the spurious "interrupted before the response
      // completed" banner the moment a client fetches its context.
      function withPendingPrompt(controller: AbortController | null): void {
        (
          session as unknown as { pendingPrompt: AbortController | null }
        ).pendingPrompt = controller;
      }

      it('reports clean, not interrupted_prompt, while a turn is in flight', async () => {
        createSessionWithLedger(() => [completedTerminal()]);
        withPendingPrompt(new AbortController());

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
      });

      it('masks the interrupted_turn kind for a dangling tool call while a turn is in flight', async () => {
        // A healthy tool run keeps `pendingPrompt` set while the history
        // tail is the still-running model functionCall: the active-turn
        // gate must mask `interrupted_turn` like `interrupted_prompt`, or
        // a client polling the context would report an interruption on
        // every poll. The ledger clear cannot rescue the shape — it only
        // runs when `status.canContinue` is true, which an active turn
        // already negates.
        createSessionWithLedger(undefined, [
          { role: 'user', parts: [{ text: 'do the thing' }] },
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-inflight',
                  name: 'run_shell_command',
                  args: { command: 'ls' },
                },
              },
            ],
          },
        ]);
        withPendingPrompt(new AbortController());

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
      });

      it('keeps the settled-tail certification once the turn settles', async () => {
        createSessionWithLedger(() => [completedTerminal()]);
        withPendingPrompt(null);

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
      });

      // A side task forked mid-turn copies the source's in-flight tail into
      // a fresh session that never admitted a prompt — its ledger file is
      // missing, not populated. The tail is still being answered in the
      // source session, so it must not be reported as an interruption of the
      // fork (whose "Continue execution" would duplicate the in-flight
      // request). The conservative synchronous classification is unchanged.
      it('reports clean for a tool-result tail inherited from a forked source (empty ledger)', async () => {
        createSessionWithLedger(() => [], closedToolTail, true);

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
        expect(await session.continueLastTurn()).toEqual({
          accepted: false,
          interruption: 'none',
        });
      });

      it('reports clean for an inherited tail that carries a real prompt (empty ledger)', async () => {
        // An empty ledger proves no prompt was ever admitted in THIS
        // session, whatever shape the inherited tail has — a "Continue
        // execution" here would duplicate the source session's in-flight
        // request, so the affordance is removed.
        createSessionWithLedger(
          () => [],
          [{ role: 'user', parts: [{ text: 'unanswered prompt' }] }],
          true,
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
      });

      it('reports clean for an inherited dangling tool call (interrupted_turn, empty ledger)', async () => {
        createSessionWithLedger(
          () => [],
          [
            { role: 'user', parts: [{ text: 'do the thing' }] },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-inherited',
                    name: 'run_shell_command',
                    args: { command: 'ls' },
                  },
                },
              ],
            },
          ],
          true,
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'clean',
          canContinue: false,
        });
      });

      it('keeps the banner for a non-forked session with an empty ledger', async () => {
        // Only the serve sink writes a ledger, so a missing file also
        // happens for a session that ran without a sink (TUI/headless
        // loaded through the daemon), for a first append that failed
        // before creating the file, and for sessions that predate the
        // ledger. Without a `forkedFrom` stamp on the tail record the
        // empty ledger is no evidence that no prompt was admitted: the
        // interrupted tail is genuine and the banner stays.
        createSessionWithLedger(
          () => [],
          [{ role: 'user', parts: [{ text: 'unanswered prompt' }] }],
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_prompt',
          canContinue: true,
        });

        createSessionWithLedger(
          () => [],
          [
            { role: 'user', parts: [{ text: 'do the thing' }] },
            {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    id: 'call-nonforked',
                    name: 'run_shell_command',
                    args: { command: 'ls' },
                  },
                },
              ],
            },
          ],
        );
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_turn',
          canContinue: true,
        });
      });

      it('keeps the banner for a dangling tool call with any ledger record', async () => {
        const danglingHistory: Content[] = [
          { role: 'user', parts: [{ text: 'do the thing' }] },
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-dangling-2',
                  name: 'run_shell_command',
                  args: { command: 'ls' },
                },
              },
            ],
          },
        ];
        const ledgers: Array<readonly PromptLedgerRecord[]> = [
          [{ v: 1, promptId: 'prompt-1', state: 'in_flight', at: 2 }],
          [completedTerminal()],
        ];
        for (const records of ledgers) {
          createSessionWithLedger(() => records, danglingHistory);
          expect(await session.getRecoveryStatusForClient()).toEqual({
            kind: 'interrupted_turn',
            canContinue: true,
          });
        }
      });

      it('keeps the banner for a dangling tool call when the witness reports no evidence', async () => {
        // Runtimes without a ledger sink (non-serve, the Conversations
        // runtime) read `undefined`, not `[]` — the absence of a ledger
        // file proves nothing there, so the inherited-case clear must not
        // fire and the dangling call stays classified.
        createSessionWithLedger(undefined, [
          { role: 'user', parts: [{ text: 'do the thing' }] },
          {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-dangling-3',
                  name: 'run_shell_command',
                  args: { command: 'ls' },
                },
              },
            ],
          },
        ]);
        expect(await session.getRecoveryStatusForClient()).toEqual({
          kind: 'interrupted_turn',
          canContinue: true,
        });
      });

      it('keeps the degraded_history kind while a turn is in flight', async () => {
        // The active-turn kind gate must not mask kinds the banner renders
        // while `canContinue` is false: `degraded_history` is a real,
        // non-transient condition and stays visible for a running turn.
        createSessionWithLedger();
        withPendingPrompt(new AbortController());
        Object.assign(mockConfig, {
          getSessionRestoreRuntime: vi.fn().mockReturnValue({
            historyGaps: [{ childUuid: 'child', missingParentUuid: 'missing' }],
          }),
        });

        expect(session.getRecoveryStatus()).toEqual({
          kind: 'degraded_history',
          canContinue: false,
        });
      });
    });
  });

  describe('restoreAskUserQuestion prompt', () => {
    beforeEach(() => {
      vi.mocked(mockConfig.getRestoreAskUserQuestion).mockReturnValue(true);
    });

    const auqArgs = {
      questions: [
        {
          question: 'Which approach?',
          header: 'Approach',
          options: [
            { label: 'Polling', description: 'Poll the API' },
            { label: 'Webhook', description: 'Use a webhook' },
          ],
        },
      ],
    };

    function danglingAuqHistory(): Content[] {
      return [
        { role: 'user', parts: [{ text: 'pick one' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-auq',
                name: 'ask_user_question',
                args: auqArgs,
              },
            },
          ],
        },
      ];
    }

    it('keeps automatic work held after cwd restore while a saved question is pending', async () => {
      const history = danglingAuqHistory();
      vi.mocked(mockChat.getHistory).mockImplementation(() => history);
      const scheduler = {
        hasPendingWork: false,
        enableDurable: vi.fn().mockResolvedValue(undefined),
        start: vi.fn(),
        stop: vi.fn(),
        list: vi.fn().mockReturnValue([]),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

      session.deferAutomaticWorkUntilCwdRestore();
      session.releaseAutomaticWorkAfterCwdRestore();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(scheduler.enableDurable).not.toHaveBeenCalled();
      await expect(session.assertCanStartTurn()).resolves.toBeUndefined();
      history.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-auq',
              name: 'ask_user_question',
              response: { answer: 'Polling' },
            },
          },
        ],
      });
      session.startCronScheduler();
      await vi.waitFor(() =>
        expect(scheduler.enableDurable).toHaveBeenCalledOnce(),
      );
    });

    it('does not classify a restorable question as an interrupted tool turn', async () => {
      vi.mocked(mockChat.getHistory).mockReturnValue(danglingAuqHistory());

      expect(session.getRecoveryStatus()).toEqual({
        kind: 'clean',
        canContinue: false,
      });
      expect(await session.continueLastTurn()).toEqual({
        accepted: false,
        interruption: 'none',
      });
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    });

    it('requests permission and continues with the real function response', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'User answers:\nQuestion: Polling',
        returnDisplay: 'answered',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('ask_user_question', execute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'got it' }] } }],
            },
          },
        ]),
      );

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result).toEqual({ stopReason: 'end_turn' });
      expect(mockClient.requestPermission).toHaveBeenCalledWith(
        expect.objectContaining({
          toolCall: expect.objectContaining({
            toolCallId: 'call-auq',
            _meta: expect.objectContaining({
              qwenInteractionKind: 'user_question',
            }),
          }),
        }),
      );
      expect(execute).toHaveBeenCalled();
      const sent = firstSentMessage();
      expect(sent[0]?.functionResponse?.id).toBe('call-auq');
      expect(sent[0]?.functionResponse?.name).toBe('ask_user_question');
      expect(mockChatRecordingService.recordTurnStarted).not.toHaveBeenCalled();
    });

    it('on the shared loop, asks with its own executor and sends the answer as a Retry', async () => {
      mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'User answers:\nQuestion: Polling',
        returnDisplay: 'answered',
      });
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('ask_user_question', execute),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      const send = vi.fn(() =>
        (async function* () {
          yield { type: core.LlmEventType.Content, value: 'got it' };
          yield {
            type: core.LlmEventType.Finished,
            value: { reason: FinishReason.STOP },
          };
        })(),
      );
      Object.assign(mockLlmClient, { sendMessageStream: send });

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result).toEqual({ stopReason: 'end_turn' });
      // The restored question keeps the session's executor for now.
      expect(runAcpToolBatchSpy).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalled();
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledOnce();
      const [parts, , promptId, options] = send.mock.calls[0] as unknown as [
        Part[],
        AbortSignal,
        string,
        { type: string; userTurn?: UserTurnInput },
      ];
      expect(parts[0]?.functionResponse?.id).toBe('call-auq');
      expect(options).toMatchObject({
        type: core.SendMessageType.Retry,
        userTurn: {
          promptId,
          fileHistory: { promptId },
        },
      });
      expect(options).not.toHaveProperty('promptAdmission');
    });

    describe('on the shared loop, with notices waiting for the answer', () => {
      let pushes: number;
      let send: ReturnType<typeof vi.fn>;

      beforeEach(() => {
        mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
        mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(
            'ask_user_question',
            vi.fn().mockResolvedValue({
              llmContent: 'User answers:\nQuestion: Polling',
              returnDisplay: 'answered',
            }),
          ),
        );
        vi.mocked(mockClient.requestPermission).mockResolvedValue({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
          answers: { '0': 'Polling' },
        });
        pushes = 0;
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => pushes),
        });
        send = vi.fn();
        Object.assign(mockLlmClient, { sendMessageStream: send });
        session.pendingWorktreeNotice = 'the worktree is still alive';
      });

      const restore = () =>
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [],
          _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
        } as unknown as Parameters<typeof session.prompt>[0]);

      it('takes the notices once the answer reached history, even if the response fails', async () => {
        send.mockImplementationOnce(() =>
          (async function* () {
            pushes = 1;
            yield {
              type: core.LlmEventType.Error,
              value: { error: { message: 'model failed', status: 500 } },
            };
          })(),
        );

        await expect(restore()).rejects.toThrow();

        expect(session.pendingWorktreeNotice).toBeNull();
      });

      it('keeps the answer with its notices, and takes them, when cancelled before it went out', async () => {
        send.mockImplementationOnce(() =>
          (async function* () {
            await session.cancelPendingPrompt();
            yield { type: core.LlmEventType.UserCancelled };
          })(),
        );

        await expect(restore()).resolves.toMatchObject({
          stopReason: 'cancelled',
        });

        expect(mockChat.addHistory).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining('the worktree is still alive'),
              }),
            ]),
          }),
        );
        expect(session.pendingWorktreeNotice).toBeNull();
      });
    });

    it('writes a decline result when the restored question is cancelled', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn();
      const onConfirm = vi.fn().mockResolvedValue(undefined);
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          execute,
          'ask_user_question',
          onConfirm,
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result.stopReason).toBe('end_turn');
      expect(execute).not.toHaveBeenCalled();
      expect(onConfirm).toHaveBeenCalledWith(
        core.ToolConfirmationOutcome.Cancel,
        expect.anything(),
      );
      expect(mockChat.addHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          role: 'user',
          parts: expect.arrayContaining([
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'call-auq',
                name: 'ask_user_question',
              }),
            }),
          ]),
        }),
      );
    });

    it('does not persist the decline when a restored question times out', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          execute,
          'ask_user_question',
          vi.fn().mockResolvedValue(undefined),
        ),
      );
      // The daemon's permission mediator resolved the wait as an unattended
      // timeout — nobody declined this question.
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'timeout' },
      });

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result.stopReason).toBe('end_turn');
      expect(execute).not.toHaveBeenCalled();
      // The transcript keeps the dangling call so a later load can re-hang
      // it — no fabricated "canceled by the user" tool result is persisted.
      expect(
        mockChatRecordingService.recordToolResult,
      ).not.toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'call-auq' }),
          }),
        ]),
        expect.anything(),
      );
    });

    it('persists the decline for a deliberate cancel of a restored question', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          execute,
          'ask_user_question',
          vi.fn().mockResolvedValue(undefined),
        ),
      );
      // A voter cancel carries a non-timeout reason (or, for direct ACP
      // clients, no reason meta at all) — both are deliberate.
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'agent_cancelled' },
      });

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result.stopReason).toBe('end_turn');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'call-auq' }),
          }),
        ]),
        expect.anything(),
      );
    });

    describe.each([
      [false, false],
      [true, false],
      [true, true],
    ])('unified loop: %s, event bus: %s', (unified, eventBus) => {
      it.each([
        ['live interrupt', false, 'qwen:prompt-interrupted', true, false],
        ['restored interrupt', true, 'qwen:prompt-interrupted', true, false],
        ['live shutdown', false, 'qwen:session-dispose', true, false],
        ['live user stop', false, 'qwen:user-cancel', true, true],
        ['restored user stop', true, 'qwen:user-cancel', true, true],
        ['disabled restore', false, 'qwen:prompt-interrupted', false, true],
        [
          'live session closed before abort',
          false,
          undefined,
          true,
          false,
          false,
          undefined,
          'session_closed',
        ],
        [
          'restored session closed before abort',
          true,
          undefined,
          true,
          false,
          false,
          undefined,
          'session_closed',
        ],
        [
          'disabled restore session close',
          false,
          undefined,
          false,
          true,
          false,
          undefined,
          'session_closed',
        ],
        [
          'explicit close before abort',
          false,
          undefined,
          true,
          true,
          false,
          undefined,
          'agent_cancelled',
        ],
        [
          'restored explicit close before abort',
          true,
          undefined,
          true,
          true,
          false,
          undefined,
          'agent_cancelled',
        ],
        [
          'closed mixed batch',
          false,
          undefined,
          true,
          true,
          false,
          ['ask_user_question', 'read_file'],
          'session_closed',
        ],
        [
          'closed sibling questions',
          false,
          undefined,
          true,
          false,
          false,
          ['ask_user_question', 'ask_user_question'],
          'session_closed',
        ],
        [
          'interrupt then user stop',
          false,
          'qwen:prompt-interrupted',
          true,
          true,
          true,
        ],
        [
          'non-question tool',
          false,
          'qwen:prompt-interrupted',
          true,
          true,
          false,
          ['read_file'],
        ],
        [
          'mixed tool batch',
          false,
          'qwen:prompt-interrupted',
          true,
          true,
          false,
          ['ask_user_question', 'read_file'],
        ],
        [
          'question sibling batch',
          false,
          'qwen:prompt-interrupted',
          true,
          false,
          false,
          ['ask_user_question', 'ask_user_question'],
        ],
      ])(
        '%s preserves the expected tool results',
        async (
          _name,
          restored,
          reason,
          enabled,
          recordsDecline,
          escalate = false,
          toolNames = ['ask_user_question'],
          permissionCancelReason?: string,
        ) => {
          const admission = new AbortController();
          const functionCalls = toolNames.map((name, index) => ({
            id: index === 0 ? 'call-auq' : `call-auq-${index}`,
            name,
            args: auqArgs,
          }));
          if (!unified) pinLegacyLoop();
          mockConfig.isEventBusAgentLoopEnabled = vi
            .fn()
            .mockReturnValue(eventBus);
          const send = vi.fn().mockImplementationOnce(async function* () {
            for (const functionCall of functionCalls) {
              yield {
                type: core.LlmEventType.ToolCallRequest,
                value: {
                  callId: functionCall.id,
                  name: functionCall.name,
                  args: functionCall.args,
                  isClientInitiated: false,
                  prompt_id: 'test-session-id########1',
                },
                functionCall,
              };
            }
            yield {
              type: core.LlmEventType.Finished,
              value: { reason: FinishReason.STOP },
            };
          });
          send.mockImplementation(() => createEmptyStream());
          if (unified) {
            mockConfig.getMessageBus = vi.fn().mockReturnValue(undefined);
            mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
            mockConfig.isInteractive = vi.fn().mockReturnValue(false);
            mockConfig.getExperimentalZedIntegration = vi
              .fn()
              .mockReturnValue(true);
            mockConfig.getTruncateToolOutputThreshold = vi
              .fn()
              .mockReturnValue(Number.POSITIVE_INFINITY);
            mockConfig.getConditionalRulesRegistry = vi
              .fn()
              .mockReturnValue(undefined);
            mockConfig.getSkillManager = vi.fn().mockReturnValue(null);
            Object.assign(mockLlmClient, {
              sendMessageStream: send,
              admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
            });
            const actual = await vi.importActual<
              typeof import('./acp-tool-batch.js')
            >('./acp-tool-batch.js');
            runAcpToolBatchSpy.mockImplementation(actual.runAcpToolBatch);
          }
          vi.mocked(mockConfig.getRestoreAskUserQuestion).mockReturnValue(
            enabled,
          );
          mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'Polling',
            returnDisplay: 'answered',
          });
          mockToolRegistry.getTool.mockImplementation((name: string) =>
            mockConfirmingTool(name, execute),
          );
          vi.mocked(mockClient.requestPermission).mockImplementationOnce(
            async () => {
              if (escalate && reason !== undefined) {
                session.cancelPromptAdmission(admission, reason);
                session.cancelPromptAdmission(admission, 'qwen:user-cancel');
              } else if (reason !== undefined) {
                await session.cancelPendingPrompt(reason);
              }
              return {
                outcome: { outcome: 'cancelled' },
                ...(permissionCancelReason
                  ? {
                      _meta: {
                        'qwen.daemon.permissionCancelReason':
                          permissionCancelReason,
                      },
                    }
                  : {}),
              };
            },
          );
          mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls,
                },
              },
            ]),
          );

          await session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: restored ? [] : [{ type: 'text', text: 'pick one' }],
              ...(restored
                ? { _meta: { 'qwen.daemon.restoreAskUserQuestion': true } }
                : {}),
            },
            undefined,
            admission.signal,
          );

          expect(execute).not.toHaveBeenCalled();
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
          const recordedIds =
            mockChatRecordingService.recordToolResult.mock.calls.flatMap(
              (call) =>
                (call[0] as Part[]).flatMap(
                  (part) => part.functionResponse?.id ?? [],
                ),
            );
          expect(recordedIds).toEqual(
            recordsDecline ? functionCalls.map((call) => call.id) : [],
          );
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(
            restored || unified ? 0 : 1,
          );
          expect(send).toHaveBeenCalledTimes(unified && !restored ? 1 : 0);
        },
      );
    });

    describe.each([false, true])('legacy restored question: %s', (restored) => {
      it.each([
        ['direct decline control', undefined, false, true],
        ['direct decline then interrupt', undefined, true, true],
        ['Serve voter decline then interrupt', 'agent_cancelled', true, true],
        [
          'decline interrupted during confirmation',
          'agent_cancelled',
          true,
          true,
          true,
        ],
        [
          'sibling batch decline then interrupt',
          'agent_cancelled',
          true,
          true,
          false,
          2,
        ],
        ['unattended timeout then interrupt', 'timeout', true, false],
        ['unattended close then interrupt', 'session_closed', true, false],
        ['unattended close before abort', 'session_closed', false, false],
        [
          'timeout then user stop',
          'timeout',
          true,
          true,
          false,
          1,
          'stop' as const,
        ],
        [
          'timeout then interrupt and user stop',
          'timeout',
          true,
          true,
          false,
          1,
          'escalate' as const,
        ],
      ])(
        '%s retains the question decision before recording',
        async (
          _name,
          cancelReason,
          interrupt,
          recordsDecline,
          duringConfirmation = false,
          questionCount = 1,
          cancellation: 'stop' | 'escalate' | undefined = undefined,
        ) => {
          const admission = new AbortController();
          pinLegacyLoop();
          const functionCalls = Array.from(
            { length: questionCount },
            (_, i) => ({
              id: i === 0 ? 'call-auq' : `call-auq-${i}`,
              name: 'ask_user_question',
              args: auqArgs,
            }),
          );
          const history = danglingAuqHistory();
          history.at(-1)!.parts = functionCalls.map((functionCall) => ({
            functionCall,
          }));
          mockChat.getHistory = vi.fn().mockReturnValue(history);
          const execute = vi.fn();
          const onConfirm = vi.fn(async () => {
            if (duringConfirmation) {
              emitted();
              await emission;
            }
          });
          mockToolRegistry.getTool.mockReturnValue(
            mockConfirmingTool(
              'ask_user_question',
              execute,
              'ask_user_question',
              onConfirm,
            ),
          );
          vi.mocked(mockClient.requestPermission).mockResolvedValue({
            outcome: { outcome: 'cancelled' },
            ...(cancelReason
              ? {
                  _meta: {
                    'qwen.daemon.permissionCancelReason': cancelReason,
                  },
                }
              : {}),
          });
          mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls,
                },
              },
            ]),
          );
          let emitted!: () => void;
          const emitting = new Promise<void>((resolve) => {
            emitted = resolve;
          });
          let release!: () => void;
          const emission = new Promise<void>((resolve) => {
            release = resolve;
          });
          const emitter = (
            session as unknown as {
              toolCallEmitter: import('./emitters/tool-call-emitter.js').ToolCallEmitter;
            }
          ).toolCallEmitter;
          vi.spyOn(emitter, 'emitError').mockImplementation(async () => {
            emitted();
            await emission;
          });
          const running = session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: restored ? [] : [{ type: 'text', text: 'pick one' }],
              ...(restored
                ? { _meta: { 'qwen.daemon.restoreAskUserQuestion': true } }
                : {}),
            },
            undefined,
            admission.signal,
          );
          try {
            await emitting;
            expect(onConfirm).toHaveBeenCalledOnce();
            expect(onConfirm).toHaveBeenCalledWith(
              core.ToolConfirmationOutcome.Cancel,
              expect.anything(),
            );
            if (cancellation === 'stop') {
              await session.cancelPendingPrompt('qwen:user-cancel');
            } else if (cancellation === 'escalate') {
              session.cancelPromptAdmission(
                admission,
                'qwen:prompt-interrupted',
              );
              session.cancelPromptAdmission(admission, 'qwen:user-cancel');
            } else if (interrupt) {
              await session.cancelPendingPrompt('qwen:prompt-interrupted');
            }
          } finally {
            release();
          }
          await running;
          expect(execute).not.toHaveBeenCalled();
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
          const results =
            mockChatRecordingService.recordToolResult.mock.calls.flatMap(
              (call) => call[0] as Part[],
            );
          expect(
            results.flatMap((part) => part.functionResponse?.id ?? []),
          ).toEqual(recordsDecline ? functionCalls.map((call) => call.id) : []);
          if (recordsDecline) {
            expect(results[0]?.functionResponse?.response).toEqual(
              expect.objectContaining({
                error: expect.stringMatching(/cancel/i),
              }),
            );
          }
        },
      );
    });

    it('ignores the restore meta key when the config flag is off', async () => {
      vi.mocked(mockConfig.getRestoreAskUserQuestion).mockReturnValue(false);
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('ask_user_question', execute),
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'ok' }] } }],
            },
          },
        ]),
      );

      // With the flag off the meta key is inert: the prompt goes down the
      // normal path instead of re-hanging the trailing question.
      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(mockChat.sendMessageStream).toHaveBeenCalled();
    });

    it('bails without per-turn bookkeeping when history is not restorable', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue([
        { role: 'user', parts: [{ text: 'pick one' }] },
        { role: 'model', parts: [{ text: 'done already' }] },
      ]);

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result).toEqual({ stopReason: 'end_turn' });
      expect(mockClient.requestPermission).not.toHaveBeenCalled();
      expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      // No phantom file-history snapshot for a turn that never ran.
      expect(mockConfig.getFileHistoryService).not.toHaveBeenCalled();
    });

    it('carries a pending worktree notice on the post-answer model message', async () => {
      pinLegacyLoop();
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'got it' }] } }],
            },
          },
        ]),
      );
      const notice =
        '[Resumed] Active worktree: "feat" at /repo/.qwen/worktrees/feat';
      session.pendingWorktreeNotice = notice;

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      const sent = firstSentMessage();
      expect(sent[0]?.functionResponse?.id).toBe('call-auq');
      expect(
        sent.some(
          (part) =>
            typeof part.text === 'string' &&
            part.text.includes('<system-reminder>') &&
            part.text.includes(notice),
        ),
      ).toBe(true);
      expect(session.pendingWorktreeNotice).toBeNull();
    });

    it('carries initial system reminders on the post-answer model message', async () => {
      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(ApprovalMode.PLAN);
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'got it' }] } }],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      const sent = firstSentMessage();
      expect(sent[0]?.functionResponse?.id).toBe('call-auq');
      expect(
        sent.some(
          (part) =>
            typeof part.text === 'string' &&
            part.text.includes('Plan mode is active'),
        ),
      ).toBe(true);
    });

    it('does not take the active-todo reminder on the restore turn', async () => {
      pinLegacyLoop();
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'got it' }] } }],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      // The forced take (second arg `true`) burns the reminder and resets its
      // refresh counter; the restore turn discards `parts`, so it must never
      // force-take. The post-answer message may still pick the reminder up
      // via the non-forced take in #buildNextMessageAfterToolRun.
      expect(mockConfig.takeActiveTodoReminder).not.toHaveBeenCalledWith(
        expect.anything(),
        true,
      );
    });

    it('keeps the worktree notice and emits conversation_finished on cancel', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn(),
          'ask_user_question',
          vi.fn().mockResolvedValue(undefined),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });
      const finishedSpy = vi
        .spyOn(core, 'logConversationFinishedEvent')
        .mockImplementation(() => {});
      const notice = 'worktree restore notice';
      session.pendingWorktreeNotice = notice;

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result.stopReason).toBe('end_turn');
      expect(session.pendingWorktreeNotice).toBe(notice);
      expect(finishedSpy).toHaveBeenCalledTimes(1);
    });

    it('does not persist the decline when a restored question is session_closed', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          execute,
          'ask_user_question',
          vi.fn().mockResolvedValue(undefined),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'session_closed' },
      });

      const result = await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(result.stopReason).toBe('end_turn');
      expect(
        mockChatRecordingService.recordToolResult,
      ).not.toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({
            functionResponse: expect.objectContaining({ id: 'call-auq' }),
          }),
        ]),
        expect.anything(),
      );
    });

    it('does not persist skipped siblings when a restored batch times out', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue([
        { role: 'user', parts: [{ text: 'pick two' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-auq-a',
                name: 'ask_user_question',
                args: auqArgs,
              },
            },
            {
              functionCall: {
                id: 'call-auq-b',
                name: 'ask_user_question',
                args: auqArgs,
              },
            },
          ],
        },
      ]);
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn(),
          'ask_user_question',
          vi.fn().mockResolvedValue(undefined),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
        _meta: { 'qwen.daemon.permissionCancelReason': 'timeout' },
      });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(mockChatRecordingService.recordToolResult).not.toHaveBeenCalled();
    });

    it('does not persist the answered sibling when the rest of the restored batch times out', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue([
        { role: 'user', parts: [{ text: 'pick two' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'call-auq-a',
                name: 'ask_user_question',
                args: auqArgs,
              },
            },
            {
              functionCall: {
                id: 'call-auq-b',
                name: 'ask_user_question',
                args: auqArgs,
              },
            },
          ],
        },
      ]);
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission)
        .mockResolvedValueOnce({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
          answers: { '0': 'Polling' },
        })
        .mockResolvedValueOnce({
          outcome: { outcome: 'cancelled' },
          _meta: { 'qwen.daemon.permissionCancelReason': 'timeout' },
        });

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      // Persisting the answered sibling would leave a user turn after the
      // dangling model turn, making the batch unrestorable on the next load.
      expect(mockChatRecordingService.recordToolResult).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'resolves after the abort',
        permissionResult: {
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
          answers: { '0': 'Polling' },
        } as const,
        reject: false,
      },
      {
        label: 'rejects after the abort',
        permissionResult: new Error('permission transport closed'),
        reject: true,
      },
    ])(
      'does not persist a restored ask_user_question whose permission wait is aborted ($label)',
      async ({ permissionResult, reject }) => {
        mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool('ask_user_question', vi.fn()),
        );
        vi.mocked(mockClient.requestPermission).mockImplementation(async () => {
          // Lifecycle interruption carries no permissionCancelReason meta.
          await session.cancelPendingPrompt('qwen:prompt-interrupted');
          if (reject) throw permissionResult;
          return permissionResult;
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [],
          _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
        } as unknown as Parameters<typeof session.prompt>[0]);

        expect(
          mockChatRecordingService.recordToolResult,
        ).not.toHaveBeenCalled();
      },
    );

    it('cancels the restored question approval on Send now without persisting a late answer', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      const execute = vi.fn();
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool('ask_user_question', execute),
      );
      let answer!: (response: RequestPermissionResponse) => void;
      const permission = new Promise<RequestPermissionResponse>((resolve) => {
        answer = resolve;
      });
      vi.mocked(mockClient.requestPermission).mockReturnValue(permission);

      const done = session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);
      try {
        await vi.waitFor(() =>
          expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
        );
        const { signal } = (
          session as unknown as { pendingPrompt: AbortController }
        ).pendingPrompt;
        session.sendMidTurnInputNow();
        expect(signal.reason).toBe('qwen:mid-turn-send-now');
        await expect(done).resolves.toEqual({ stopReason: 'cancelled' });
      } finally {
        answer({
          outcome: { outcome: 'selected', optionId: 'proceed_once' },
          answers: { '0': 'Polling' },
        } as RequestPermissionResponse);
        await done;
      }

      expect(execute).not.toHaveBeenCalled();
      expect(mockClient.extMethod).not.toHaveBeenCalledWith(
        'craft/drainMidTurnQueue',
        expect.anything(),
      );
      expect(mockChatRecordingService.recordToolResult).not.toHaveBeenCalled();
    });

    it('carries a pending recovered-agents notice on the post-answer message', async () => {
      pinLegacyLoop();
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'got it' }] } }],
            },
          },
        ]),
      );
      const notice = 'Recovered background agents: researcher';
      session.pendingRecoveredAgentsNotice = notice;

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      const sent = firstSentMessage();
      expect(
        sent.some(
          (part) =>
            typeof part.text === 'string' &&
            part.text.includes('<system-reminder>') &&
            part.text.includes(notice),
        ),
      ).toBe(true);
      expect(session.pendingRecoveredAgentsNotice).toBeNull();
    });

    it('keeps the worktree notice when the post-answer send fails', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi
        .fn()
        .mockRejectedValue(new Error('compression failed'));
      const notice = 'worktree restore notice';
      session.pendingWorktreeNotice = notice;

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [],
          _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
        } as unknown as Parameters<typeof session.prompt>[0]),
      ).rejects.toThrow('compression failed');

      expect(session.pendingWorktreeNotice).toBe(notice);
    });

    it('does not snapshot file history on a restore continuation', async () => {
      mockChat.getHistory = vi.fn().mockReturnValue(danglingAuqHistory());
      mockToolRegistry.getTool.mockReturnValue(
        mockConfirmingTool(
          'ask_user_question',
          vi.fn().mockResolvedValue({
            llmContent: 'User answers:\nQuestion: Polling',
            returnDisplay: 'answered',
          }),
        ),
      );
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        answers: { '0': 'Polling' },
      });
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'got it' }] } }],
            },
          },
        ]),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [],
        _meta: { 'qwen.daemon.restoreAskUserQuestion': true },
      } as unknown as Parameters<typeof session.prompt>[0]);

      expect(mockFileHistoryService.makeSnapshot).not.toHaveBeenCalled();
      expect(
        mockChatRecordingService.recordFileHistorySnapshot,
      ).not.toHaveBeenCalled();
    });
  });

  it('forwards the expected Plan execution policy from permission response to confirmation', async () => {
    pinLegacyLoop();
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    vi.mocked(mockClient.requestPermission).mockImplementationOnce(
      async () => ({
        outcome: { outcome: 'selected', optionId: 'proceed_once' },
        expectedPlanExecutionMode: 'yolo',
      }),
    );

    await runExitPlanModeApprovalPrompt(onConfirm);

    expect(onConfirm).toHaveBeenCalledWith(
      core.ToolConfirmationOutcome.ProceedOnce,
      expect.objectContaining({ expectedPlanExecutionMode: 'yolo' }),
    );
  });

  describe('DAC plan approval through Session', () => {
    let mode: ApprovalMode;
    let policy: ApprovalMode | undefined;
    let revision: number;

    beforeEach(() => {
      mode = ApprovalMode.PLAN;
      policy = ApprovalMode.YOLO;
      revision = 1;
      mockConfig.getApprovalMode = vi.fn(() => mode);
      mockConfig.getPlanExecutionMode = vi.fn(() => policy);
      mockConfig.getPrePlanMode = vi.fn(() => ApprovalMode.DEFAULT);
      mockConfig.getApprovalModeRevision = vi.fn(() => revision);
      mockConfig.setApprovalMode = vi.fn((next) => {
        mode = next;
        policy = undefined;
        revision++;
      });
      mockConfig.getTeamManager = vi.fn();
      mockConfig.savePlan = vi.fn();
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockToolRegistry.getTool.mockReturnValue(
        new ExitPlanModeTool(mockConfig),
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              functionCalls: [
                {
                  id: 'call-dac-plan',
                  name: core.ToolNames.EXIT_PLAN_MODE,
                  args: { plan: 'DAC plan' },
                },
              ],
            },
          },
        ]),
      );
    });

    it.each([undefined, ApprovalMode.YOLO])(
      'consumes a missing or stale DAC policy (%s) as a tool error and keeps Plan',
      async (expectedPlanExecutionMode) => {
        pinLegacyLoop();
        vi.mocked(mockClient.requestPermission).mockImplementationOnce(
          async () => {
            policy = ApprovalMode.AUTO_EDIT;
            return {
              outcome: { outcome: 'selected', optionId: 'restore_previous' },
              ...(expectedPlanExecutionMode
                ? { expectedPlanExecutionMode }
                : {}),
            };
          },
        );

        const result = await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'approve the plan' }],
        });

        expect(result.stopReason).toBe('end_turn');
        expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
          [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'call-dac-plan',
                response: {
                  error: expect.stringContaining(
                    'Execution permission changed',
                  ),
                },
              }),
            }),
          ],
          expect.objectContaining({
            status: 'error',
            errorType: core.ToolErrorType.EXECUTION_DENIED,
            executionStatus: 'not_started',
          }),
        );
        expect(mode).toBe(ApprovalMode.PLAN);
        expect(policy).toBe(ApprovalMode.AUTO_EDIT);
        expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
        expect(mockConfig.savePlan).not.toHaveBeenCalled();
      },
    );

    it('settles an old approval after manual Plan exit without executing its plan', async () => {
      pinLegacyLoop();
      let respond!: (response: RequestPermissionResponse) => void;
      vi.mocked(mockClient.requestPermission).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            respond = resolve;
          }),
      );
      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'approve the plan' }],
      });
      await vi.waitFor(() =>
        expect(mockClient.requestPermission).toHaveBeenCalledOnce(),
      );

      await session.setMode({ sessionId: 'test-session-id', modeId: 'yolo' });
      expect(mode).toBe(ApprovalMode.YOLO);
      respond({
        outcome: { outcome: 'selected', optionId: 'restore_previous' },
      });

      expect((await prompt).stopReason).toBe('end_turn');
      expect(mockChatRecordingService.recordToolResult).toHaveBeenCalledWith(
        [
          expect.objectContaining({
            functionResponse: expect.objectContaining({
              id: 'call-dac-plan',
              response: {
                output: expect.stringContaining('Plan approval is stale'),
              },
            }),
          }),
        ],
        expect.objectContaining({ status: 'success' }),
      );
      expect(mockConfig.setApprovalMode).toHaveBeenCalledOnce();
      expect(mockConfig.savePlan).not.toHaveBeenCalled();
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
      expect(mode).toBe(ApprovalMode.YOLO);
    });
  });

  describe('Session Workflow plan revision context', () => {
    it('captures Todo IDs only for an enabled, active revision', async () => {
      const setRevision = vi.fn();
      const clearRevision = vi.fn();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.isSessionWorkflowEnabled = vi.fn().mockReturnValue(true);
      mockConfig.setSessionWorkflowPlanRevision = setRevision;
      mockConfig.clearSessionWorkflowPlanRevision = clearRevision;

      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
          {
            content: 'Ship',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'ship' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      expect(setRevision).toHaveBeenCalledWith({
        planId: 'plan-1',
        sourceCallId: 'todo-call-1',
        todoIds: ['inspect', 'ship'],
      });
      expect(clearRevision).toHaveBeenCalledOnce();
    });

    it('requires both the Workflow marker and complete Todo identity', async () => {
      const setRevision = vi.fn();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.isSessionWorkflowEnabled = vi.fn().mockReturnValue(true);
      mockConfig.setSessionWorkflowPlanRevision = setRevision;
      mockConfig.clearSessionWorkflowPlanRevision = vi.fn();

      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'pending',
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
        ],
        _meta: {
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      expect(setRevision).not.toHaveBeenCalled();
    });

    it.each([
      ['an in-progress plan', ['in_progress']],
      ['a partially completed plan', ['completed', 'pending']],
    ] as const)('does not bind %s for approval', async (_label, statuses) => {
      const setRevision = vi.fn();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      mockConfig.isSessionWorkflowEnabled = vi.fn().mockReturnValue(true);
      mockConfig.setSessionWorkflowPlanRevision = setRevision;
      mockConfig.clearSessionWorkflowPlanRevision = vi.fn();

      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: statuses.map((status, index) => ({
          content: `Step ${index + 1}`,
          priority: 'medium',
          status,
          _meta: { qwenTodo: { id: `step-${index + 1}` } },
        })),
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      expect(setRevision).not.toHaveBeenCalled();
    });

    it('keeps the last pending approval snapshot across status-only updates', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      const planUpdate: SessionUpdate = {
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      };
      await session.sendUpdate(planUpdate);

      await session.sendUpdate({
        ...planUpdate,
        entries: [{ ...planUpdate.entries[0]!, status: 'in_progress' }],
        _meta: {
          ...planUpdate._meta,
          qwenTranscript: { planToolCallId: 'todo-call-2' },
        },
      });

      const request = await runExitPlanModeApprovalPrompt();
      expect(request.toolCall._meta).toEqual(
        expect.objectContaining({
          qwenTodoApproval: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
        }),
      );
    });

    it('clears the pending approval snapshot when the plan structure changes', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Changed scope',
            priority: 'medium',
            status: 'in_progress',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-2' },
        },
      });

      const request = await runExitPlanModeApprovalPrompt();
      expect(request.toolCall._meta).toEqual(
        expect.not.objectContaining({
          qwenTodoApproval: expect.anything(),
        }),
      );
    });

    it('keeps the approved Todo IDs frozen during execution updates', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      await runExitPlanModeApprovalPrompt();
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Inspect',
            priority: 'medium',
            status: 'in_progress',
            _meta: { qwenTodo: { id: 'inspect' } },
          },
          {
            content: 'Unapproved follow-up',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'follow-up' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-2' },
        },
      });

      expect(mockConfig.getSessionWorkflowPlanRevision?.()).toEqual({
        planId: 'plan-1',
        sourceCallId: 'todo-call-1',
        todoIds: ['inspect'],
      });
    });

    it('clears the revision context on session disposal', () => {
      const clearRevision = vi.fn();
      mockConfig.clearSessionWorkflowPlanRevision = clearRevision;

      session.dispose();

      expect(clearRevision).toHaveBeenCalledOnce();
    });
  });

  describe('setMode', () => {
    it.each([
      ['plan', ApprovalMode.PLAN],
      ['default', ApprovalMode.DEFAULT],
      ['auto-edit', ApprovalMode.AUTO_EDIT],
      ['yolo', ApprovalMode.YOLO],
    ] as const)('maps %s mode', async (modeId, expected) => {
      await session.setMode({
        sessionId: 'test-session-id',
        modeId,
      });

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(expected);
    });

    it('reports the execution policy when entering Plan', async () => {
      mockConfig.getPrePlanMode = vi.fn(() => ApprovalMode.YOLO);
      await session.setMode({
        sessionId: 'test-session-id',
        modeId: 'plan',
      });

      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/mode-update',
        expect.objectContaining({
          currentModeId: 'plan',
          planExecutionMode: 'yolo',
        }),
      );
    });

    it('emits a current_mode_update extNotification after switching (A2)', async () => {
      await session.setMode({
        sessionId: 'test-session-id',
        modeId: 'auto-edit',
      });

      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/mode-update',
        expect.objectContaining({
          v: 1,
          sessionId: 'test-session-id',
          currentModeId: 'auto-edit',
        }),
      );
    });

    it('rejects an unknown modeId and does NOT touch approval mode (A2)', async () => {
      await expect(
        session.setMode({
          sessionId: 'test-session-id',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          modeId: 'totally-bogus' as any,
        }),
      ).rejects.toThrow(/Unknown approval mode/);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(mockClient.extNotification).not.toHaveBeenCalledWith(
        'qwen/notify/session/mode-update',
        expect.anything(),
      );
    });

    it('clears the active Todo plan revision when changing mode', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      // Capture requires PLAN mode: sending this update in DEFAULT would never
      // bind a revision, and the assertion below would pass vacuously.
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Ship',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'ship' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      const bound = await runExitPlanModeApprovalPrompt();
      expect(bound.toolCall._meta).toEqual(
        expect.objectContaining({
          qwenTodoApproval: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
        }),
      );

      // A user-driven transition into plan mode from a non-plan mode starts a
      // fresh approval cycle, so the bound revision must be dropped.
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.DEFAULT);
      await session.setMode({
        sessionId: 'test-session-id',
        modeId: 'plan',
      });

      const request = await runExitPlanModeApprovalPrompt();
      expect(request.toolCall._meta).toEqual(
        expect.not.objectContaining({
          qwenTodoApproval: expect.anything(),
        }),
      );
    });

    it('preserves the active Todo plan revision when re-selecting plan mode', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Ship',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'ship' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      await session.setMode({
        sessionId: 'test-session-id',
        modeId: 'plan',
      });

      const request = await runExitPlanModeApprovalPrompt();
      expect(request.toolCall._meta).toEqual(
        expect.objectContaining({
          qwenTodoApproval: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
        }),
      );
    });

    it('keeps the approved Todo plan revision when switching between non-plan modes', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Ship',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'ship' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      // Approving via exit_plan_mode stamps the revision and leaves PLAN.
      const bound = await runExitPlanModeApprovalPrompt();
      expect(bound.toolCall._meta).toEqual(
        expect.objectContaining({
          qwenTodoApproval: { planId: 'plan-1', sourceCallId: 'todo-call-1' },
        }),
      );

      // The approved plan keeps executing in the new mode, so a non-plan →
      // non-plan switch (default → auto-edit) touches no approval cycle and
      // must not disarm the revision mid-execution. (After the helper, the
      // current mode is DEFAULT.)
      await session.setMode({
        sessionId: 'test-session-id',
        modeId: 'auto-edit',
      });

      expect(mockConfig.getSessionWorkflowPlanRevision?.()).toEqual({
        planId: 'plan-1',
        sourceCallId: 'todo-call-1',
        todoIds: ['ship'],
      });
    });

    it('clears the active Todo plan revision when leaving plan mode', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      // Capture requires PLAN mode: bind the revision while the session is
      // still in PLAN, then leave PLAN before any approval happens.
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'Ship',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'ship' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'plan-1' },
          qwenTranscript: { planToolCallId: 'todo-call-1' },
        },
      });

      // Leaving PLAN abandons the draft approval cycle: the bound revision
      // must be dropped so a later exit_plan_mode approval cannot reuse it.
      // getApprovalMode still reports PLAN here, so this exercises the
      // PLAN → DEFAULT exit side of the transition (the entry side is
      // covered by the 'when changing mode' case above).
      await session.setMode({
        sessionId: 'test-session-id',
        modeId: 'default',
      });

      const request = await runExitPlanModeApprovalPrompt();
      expect(request.toolCall._meta).toEqual(
        expect.not.objectContaining({
          qwenTodoApproval: expect.anything(),
        }),
      );
    });
  });

  describe('output style turn reminder', () => {
    function armStyle(styleName: string | undefined) {
      mockConfig.getOutputStyle = vi
        .fn()
        .mockReturnValue(
          styleName ? core.getBuiltInOutputStyle(styleName) : undefined,
        );
      mockConfig.getSystemPrompt = vi.fn().mockReturnValue(undefined);
      mockConfig.getExperimentalZedIntegration = vi.fn().mockReturnValue(true);
      mockConfig.isInteractive = vi.fn().mockReturnValue(false);
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'ok' }] } }],
            },
          },
        ]),
      );
    }

    it('sends the active style reminder with every ACP prompt', async () => {
      pinLegacyLoop();
      armStyle('Concise');

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hi' }],
      });

      expect(textParts(firstSentMessage())).toContainEqual(
        expect.stringMatching(
          /^<system-reminder>\nConcise output style is active\. Be concise:.*\n<\/system-reminder>$/s,
        ),
      );
    });

    it('sends nothing when no style is active', async () => {
      armStyle(undefined);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hi' }],
      });

      expect(
        textParts(firstSentMessage()).some((text) =>
          text.includes('output style is active'),
        ),
      ).toBe(false);
    });

    it('stays silent when a custom system prompt carries no style section', async () => {
      armStyle('Concise');
      mockConfig.getSystemPrompt = vi.fn().mockReturnValue('You are terse.');

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hi' }],
      });

      expect(
        textParts(firstSentMessage()).some((text) =>
          text.includes('output style is active'),
        ),
      ).toBe(false);
    });
  });

  describe('sendCurrentModeUpdateNotification', () => {
    // The exit_plan_mode / edit-ProceedAlways path publishes the legacy
    // `session_update{current_mode_update}` frame itself (via sendUpdate),
    // so its extNotification must carry `legacyFrameSent: true` to stop the
    // bridge demux from emitting a second, duplicate legacy frame. Unlike
    // `setMode` (which omits the flag), a regression dropping it here would
    // double-publish to the IDE companion. (A2)
    it('reports the actual mode and marks a successful legacy frame', async () => {
      mockConfig.getApprovalMode = vi
        .fn()
        .mockReturnValue(ApprovalMode.AUTO_EDIT);
      await (
        session as unknown as {
          sendCurrentModeUpdateNotification: () => Promise<void>;
        }
      ).sendCurrentModeUpdateNotification();

      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/mode-update',
        expect.objectContaining({
          v: 1,
          sessionId: 'test-session-id',
          currentModeId: 'auto-edit',
          legacyFrameSent: true,
        }),
      );
    });

    it('still sends the side-channel when the legacy notification fails', async () => {
      vi.mocked(mockClient.sessionUpdate).mockRejectedValueOnce(
        new Error('legacy unavailable'),
      );

      await (
        session as unknown as {
          sendCurrentModeUpdateNotification: () => Promise<void>;
        }
      ).sendCurrentModeUpdateNotification();

      expect(mockClient.extNotification).toHaveBeenCalledWith(
        'qwen/notify/session/mode-update',
        expect.objectContaining({
          currentModeId: ApprovalMode.DEFAULT,
          legacyFrameSent: false,
        }),
      );
    });
  });

  describe('deleteMessageGroups', () => {
    it('keeps the summary and surviving prompt identities while removing selected raw turns and snapshots', async () => {
      const summary: Content = {
        role: 'user',
        parts: [{ text: 'Existing summary' }],
      };
      const deleted: Content = { role: 'user', parts: [{ text: 'delete me' }] };
      const kept: Content = { role: 'user', parts: [{ text: 'keep me' }] };
      markApiHistoryPrompt(deleted, 'internal-1');
      markApiHistoryPrompt(kept, 'internal-2');
      const history = [
        summary,
        { role: 'model', parts: [{ text: 'ack' }] },
        deleted,
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'tool', name: 'read_file', args: {} } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'tool',
                name: 'read_file',
                response: { output: 'old contents' },
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'deleted reply' }] },
        kept,
        { role: 'model', parts: [{ text: 'kept reply' }] },
      ];
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      mockChatRecordingService.deleteMessageGroups.mockResolvedValue({
        deletedGroupIds: ['group-1'],
        deletedPromptIds: ['daemon-1'],
        removedApiPromptIds: ['internal-1'],
      });
      mockFileHistoryService.getSnapshots.mockReturnValue([
        { promptId: 'internal-1' },
        { promptId: 'internal-2' },
      ]);
      mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue([
        {
          type: 'system',
          subtype: 'chat_compression',
          uuid: 'compression',
          parentUuid: null,
          systemPayload: {
            compressedHistory: [summary, history[1], kept, history[7]],
            promptIds: [null, null, 'internal-2', null],
          },
        },
      ]);
      await session.deleteMessageGroups({
        snapshot: 'snapshot',
        groupIds: ['group-1'],
      });
      expect(mockLlmClient.setHistory).toHaveBeenCalledWith([
        summary,
        history[1],
        kept,
        history[7],
      ]);
      const installed = vi.mocked(mockChat.setHistory).mock.calls.at(-1)![0];
      expect(installed[0]).toEqual(summary);
      expect(getApiHistoryPromptId(installed[2])).toBe('internal-2');
      expect(mockFileHistoryService.restoreFromSnapshots).toHaveBeenCalledWith([
        { promptId: 'internal-2' },
      ]);
      expect(mockFileHistoryService.rewind).not.toHaveBeenCalled();
      expect(mockLlmClient.tryCompressChat).not.toHaveBeenCalled();
      expect(session.isTurnIdle()).toBe(true);
    });

    it('can remove the only turn and keeps a fully compressed deletion context unchanged', async () => {
      const user: Content = { role: 'user', parts: [{ text: 'only turn' }] };
      markApiHistoryPrompt(user, 'only');
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([
        user,
        { role: 'model', parts: [{ text: 'reply' }] },
      ]);
      mockChatRecordingService.deleteMessageGroups.mockResolvedValue({
        deletedGroupIds: ['only'],
        deletedPromptIds: ['daemon-only'],
        removedApiPromptIds: ['only'],
      });
      await session.deleteMessageGroups({ snapshot: 'v1', groupIds: ['only'] });
      expect(mockLlmClient.setHistory).toHaveBeenLastCalledWith([]);
      const summary = [
        { role: 'user', parts: [{ text: 'summary containing only' }] },
      ];
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(summary);
      mockChatRecordingService.readActiveTranscriptChain.mockResolvedValue([
        {
          type: 'system',
          subtype: 'chat_compression',
          uuid: 'compression',
          parentUuid: null,
          systemPayload: { compressedHistory: summary, promptIds: [null] },
        },
      ]);
      await session.deleteMessageGroups({ snapshot: 'v2', groupIds: ['only'] });
      expect(mockLlmClient.setHistory).toHaveBeenLastCalledWith(summary);
    });

    it('does not change memory or snapshots when persistence fails', async () => {
      mockChatRecordingService.deleteMessageGroups.mockRejectedValue(
        new Error('disk failure'),
      );
      await expect(
        session.deleteMessageGroups({
          snapshot: 'snapshot',
          groupIds: ['group'],
        }),
      ).rejects.toThrow('disk failure');
      expect(mockChat.setHistory).not.toHaveBeenCalled();
      expect(
        mockFileHistoryService.restoreFromSnapshots,
      ).not.toHaveBeenCalled();
      expect(session.isTurnIdle()).toBe(true);
    });

    it('holds admission closed if context installation fails after durable deletion', async () => {
      mockChatRecordingService.deleteMessageGroups.mockResolvedValue({
        deletedGroupIds: ['group'],
        deletedPromptIds: ['prompt'],
        removedApiPromptIds: [],
      });
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([]);
      vi.mocked(mockChat.setHistory).mockImplementationOnce(() => {
        throw new Error('context failed');
      });
      await expect(
        session.deleteMessageGroups({ snapshot: 'v1', groupIds: ['group'] }),
      ).rejects.toMatchObject({
        data: {
          errorKind: 'message_deletion_context_unavailable',
          deletedGroupIds: ['group'],
        },
      });
      expect(session.isTurnIdle()).toBe(true);
      await expect(session.assertCanStartTurn()).rejects.toMatchObject({
        data: {
          errorKind: 'session_history_context_unavailable',
        },
      });
      await expect(
        session.deleteMessageGroups({ snapshot: 'v2', groupIds: ['other'] }),
      ).rejects.toMatchObject({
        data: { errorKind: 'session_history_context_unavailable' },
      });
      expect(
        mockChatRecordingService.deleteMessageGroups,
      ).toHaveBeenCalledTimes(1);
      await session.waitForActiveTurnsToSettle();
      await session.recoverMessageDeletionContext();
      await expect(session.assertCanStartTurn()).resolves.toBeUndefined();
    });

    it('retains background notifications without spending retries until deleted context recovers', async () => {
      vi.useFakeTimers();
      try {
        mockChatRecordingService.deleteMessageGroups.mockResolvedValue({
          deletedGroupIds: ['group'],
          deletedPromptIds: ['prompt'],
          removedApiPromptIds: [],
        });
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue([]);
        vi.mocked(mockChat.setHistory).mockImplementationOnce(() => {
          throw new Error('context failed');
        });
        await expect(
          session.deleteMessageGroups({ snapshot: 'v1', groupIds: ['group'] }),
        ).rejects.toThrow('reopened');
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(async () => createEmptyStream());
        await session.enqueueBackgroundNotification({
          displayText: 'Worker completed.',
          modelText: '<task-notification />',
          taskId: 'queued-after-delete',
          status: 'completed',
          kind: 'agent',
        });
        await vi.advanceTimersByTimeAsync(8_000);
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          (session as unknown as { notificationAdmissionDeferred: boolean })
            .notificationAdmissionDeferred,
        ).toBe(false);
        await session.recoverMessageDeletionContext();
        await vi.advanceTimersByTimeAsync(1);
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects an active history mutation before touching storage', async () => {
      const release = session.beginHistoryMutation();
      await expect(
        session.deleteMessageGroups({
          snapshot: 'snapshot',
          groupIds: ['group'],
        }),
      ).rejects.toThrow('busy');
      expect(
        mockChatRecordingService.deleteMessageGroups,
      ).not.toHaveBeenCalled();
      release();
    });
  });

  describe('rewindToTurn', () => {
    it('uses the recorded boundary rather than an extra retry snapshot index', () => {
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'retry A' }] },
        { role: 'model', parts: [{ text: 'A reply' }] },
        { role: 'user', parts: [{ text: 'B' }] },
      ];
      markApiHistoryPrompt(history[2]!, 'p2');
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue(
        ['p1', 'retry-A', 'p2'].map((promptId) => ({
          promptId,
          timestamp: new Date('2026-10-09T00:00:00.000Z'),
          trackedFileBackups: {},
        })),
      );

      expect(session.rewindToTurn(2, { rewindFiles: false })).toEqual({
        targetTurnIndex: 2,
        apiTruncateIndex: 2,
      });
      expect(mockChatRecordingService.rewindRecording).toHaveBeenCalledWith(
        1,
        { truncatedCount: 1 },
        expect.any(Array),
        { mode: ApprovalMode.DEFAULT },
      );
    });

    function identifyPrompts(history: Content[], indexes: number[]) {
      indexes.forEach((index, ordinal) =>
        markApiHistoryPrompt(history[index]!, `p${ordinal + 1}`),
      );
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue(
        indexes.map((_, ordinal) => ({
          promptId: `p${ordinal + 1}`,
          timestamp: new Date('2026-06-13T00:00:00.000Z'),
          trackedFileBackups: {},
        })),
      );
    }

    it.each([false, true])(
      'keeps ACP rewind available with recording disabled (rewindFiles=%s)',
      (rewindFiles) => {
        const history: Content[] = [
          { role: 'user', parts: [{ text: 'first' }] },
          { role: 'model', parts: [{ text: 'reply' }] },
        ];
        identifyPrompts(history, [0]);
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
        vi.mocked(mockConfig.getChatRecordingService).mockReturnValue(
          undefined,
        );

        expect(session.getRewindCutPoint('p1')).toBe(0);
        expect(session.rewindToTurn(0, { rewindFiles })).toEqual({
          targetTurnIndex: 0,
          apiTruncateIndex: 0,
        });
        expect(mockChat.truncateHistory).toHaveBeenCalledWith(0);
        expect(
          mockFileHistoryService.restoreFromSnapshots,
        ).toHaveBeenCalledWith(
          rewindFiles ? [expect.objectContaining({ promptId: 'p1' })] : [],
        );
        expect(mockChatRecordingService.rewindRecording).not.toHaveBeenCalled();
      },
    );

    it('cuts at the checkpoint identity even when a genuine prompt looks like a notification', () => {
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'hello response' }] },
        {
          role: 'user',
          parts: [
            {
              text: '<task-notification>literal user-pasted content</task-notification>',
            },
          ],
        },
        { role: 'model', parts: [{ text: 'literal response' }] },
        { role: 'user', parts: [{ text: 'world' }] },
        { role: 'model', parts: [{ text: 'world response' }] },
      ];
      for (const [index, promptId] of [
        [0, 'p1'],
        [2, 'p2'],
        [4, 'p3'],
      ] as const) {
        markApiHistoryPrompt(history[index]!, promptId);
      }
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue(
        ['p1', 'p2', 'p3'].map((promptId) => ({
          promptId,
          timestamp: new Date('2026-10-09T00:00:00.000Z'),
          trackedFileBackups: {},
        })),
      );

      expect(session.rewindToTurn(1, { rewindFiles: false })).toEqual({
        targetTurnIndex: 1,
        apiTruncateIndex: 2,
      });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(2);
    });
    it('clears the active-todo chain so a rewound turn starts fresh', async () => {
      // A registered reminder would otherwise make the post-rewind turn
      // continue the rewound-away chain (#10953 regression).
      vi.mocked(mockConfig.getActiveTodoReminder).mockReturnValue(
        '<system-reminder>unfinished todo: delegated node</system-reminder>',
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockImplementation(async () => createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start work' }],
      });
      expect(mockConfig.startActiveTodoWorkChain).toHaveBeenLastCalledWith(
        'test-session-id########1',
        undefined,
      );

      const history: Content[] = [
        { role: 'user', parts: [{ text: 'start work' }] },
        { role: 'model', parts: [{ text: 'reply' }] },
      ];
      identifyPrompts(history, [0]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      session.rewindToTurn(0);

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'start different work' }],
      });
      expect(mockConfig.startActiveTodoWorkChain).toHaveBeenLastCalledWith(
        'test-session-id########2',
        undefined,
      );
    });

    it('truncates model history before the requested user turn and records rewind', async () => {
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
      ];
      identifyPrompts(history, [0, 2]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      const result = session.rewindToTurn(1);

      expect(result).toEqual({ targetTurnIndex: 1, apiTruncateIndex: 2 });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(2);
      expect(mockChat.stripThoughtsFromHistory).toHaveBeenCalled();
      expect(mockChatRecordingService.rewindRecording).toHaveBeenCalledWith(
        1,
        { truncatedCount: 2 },
        expect.arrayContaining([
          expect.objectContaining({ promptId: 'p1' }),
          expect.objectContaining({ promptId: 'p2' }),
        ]),
        { mode: ApprovalMode.DEFAULT },
      );
    });

    it('clears the active Todo plan revision when rewinding', async () => {
      pinLegacyLoop();
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
      ];
      identifyPrompts(history, [0, 2]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'old',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'old' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'old-plan' },
          qwenTranscript: { planToolCallId: 'old-call' },
        },
      });
      const bound = await runExitPlanModeApprovalPrompt();
      expect(bound.toolCall._meta).toEqual(
        expect.objectContaining({
          qwenTodoApproval: { planId: 'old-plan', sourceCallId: 'old-call' },
        }),
      );

      session.rewindToTurn(1);

      const rewound = await runExitPlanModeApprovalPrompt();
      expect(rewound.toolCall._meta).toEqual(
        expect.not.objectContaining({
          qwenTodoApproval: expect.anything(),
        }),
      );
    });

    it('can rewind the conversation without restoring file history', () => {
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
      ];
      identifyPrompts(history, [0, 2]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
        {
          promptId: 'p1',
          timestamp: new Date('2026-06-13T00:00:00.000Z'),
          trackedFileBackups: {},
        },
        {
          promptId: 'p2',
          timestamp: new Date('2026-06-13T00:00:00.000Z'),
          trackedFileBackups: {},
        },
      ]);

      const result = session.rewindToTurn(1, { rewindFiles: false });

      expect(result).toEqual({ targetTurnIndex: 1, apiTruncateIndex: 2 });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(2);
      // One turn survives, so one snapshot may: every rewind surface resolves
      // a turn through this array's positions.
      expect(mockFileHistoryService.restoreFromSnapshots).toHaveBeenCalledWith([
        {
          promptId: 'p1',
          timestamp: new Date('2026-06-13T00:00:00.000Z'),
          trackedFileBackups: {},
        },
      ]);
      expect(mockChatRecordingService.rewindRecording).toHaveBeenCalledWith(
        1,
        { truncatedCount: 2 },
        expect.arrayContaining([expect.objectContaining({ promptId: 'p1' })]),
        { mode: ApprovalMode.DEFAULT },
      );
    });

    it('drops snapshot positions along with the turns a rewind discards', () => {
      // A rewind resolves a turn through the snapshot array's POSITION
      // (`getRewindSnapshots` hands out `idx`, the agent resolves a promptId
      // with `findIndex`). Leaving an abandoned turn's snapshot behind makes
      // the position point at a turn the history no longer has, so the next
      // rewind cuts the wrong turn and the recorded branch disagrees with the
      // live view.
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
        { role: 'user', parts: [{ text: 'third' }] },
        { role: 'model', parts: [{ text: 'third reply' }] },
      ];
      identifyPrompts(history, [0, 2, 4]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      const snapshots = ['p1', 'p2', 'p3'].map((promptId) => ({
        promptId,
        timestamp: new Date('2026-06-13T00:00:00.000Z'),
        trackedFileBackups: {},
      }));
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue(snapshots);

      session.rewindToTurn(2, { rewindFiles: false });

      // Two turns survive the cut to the third prompt.
      expect(mockFileHistoryService.restoreFromSnapshots).toHaveBeenCalledWith([
        snapshots[0],
        snapshots[1],
      ]);
      expect(mockChatRecordingService.rewindRecording).toHaveBeenCalledWith(
        2,
        { truncatedCount: 2 },
        [snapshots[0], snapshots[1]],
        { mode: ApprovalMode.DEFAULT },
      );
    });

    it('preserves startup context when rewinding to the first user turn', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nstartup context\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
      ];
      identifyPrompts(history, [1]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      const result = session.rewindToTurn(0);

      expect(result).toEqual({ targetTurnIndex: 0, apiTruncateIndex: 1 });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(1);
    });

    it('counts only real user prompts as rewindable turns', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nstartup context\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nNew tools available: foo\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        { role: 'user', parts: [{ text: 'second' }] },
      ];
      identifyPrompts(history, [1, 4]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(session.getRewindCutPoint('p2')).toBe(4);
    });

    it('does not count a mid-history MCP added-tool reminder as a user turn', () => {
      // drainPendingAddedMcpToolsReminder injects a pure <system-reminder>
      // user entry mid-history. Counting it as a real turn would land the
      // rewind one entry early, dropping the reminder plus a turn's context.
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nstartup context\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nNew tools available: foo\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
      ];
      identifyPrompts(history, [1, 4]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      const result = session.rewindToTurn(1);

      // Keep startup + turn 1 + the MCP reminder (indices 0–3); truncate at
      // the second prompt (index 4). Counting the reminder would return 3.
      expect(result).toEqual({ targetTurnIndex: 1, apiTruncateIndex: 4 });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(4);
    });

    it('does not count Todo Stop Guard continuations as user turns', () => {
      const guardPrompt =
        '[Todo Stop Guard] 1 todo item(s) are still pending or in progress. Continue executing the current task now. Do not ask the user whether to continue. If progress requires user input, use the structured question or permission flow. If progress depends on external state, report the blocker explicitly.';
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        { role: 'user', parts: [{ text: guardPrompt }] },
        { role: 'model', parts: [{ text: 'guard reply 1' }] },
        {
          role: 'user',
          parts: [
            {
              text: `${guardPrompt} This is the final automatic continuation. Before ending, either complete/update the todos or report the completed progress and the exact blocker.`,
            },
          ],
        },
        { role: 'model', parts: [{ text: 'guard reply 2' }] },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
      ];
      identifyPrompts(history, [0, 6]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(session.rewindToTurn(1)).toEqual({
        targetTurnIndex: 1,
        apiTruncateIndex: 6,
      });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(6);
    });

    it('counts user text that only resembles a Todo Stop Guard prompt', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: '[Todo Stop Guard] 1 todo item(s) are still pending or in progress. Continue executing the current task now. Do not ask the user whether to continue. This is quoted user text.',
            },
          ],
        },
      ];
      identifyPrompts(history, [0]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(session.getRewindCutPoint('p1')).toBe(0);
    });

    it('counts a marked prompt even when its text is a cleared-media placeholder', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [{ text: '[Old inline media cleared: image/png]' }],
        },
      ];
      identifyPrompts(history, [0]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(session.getRewindCutPoint('p1')).toBe(0);
    });

    it('refuses ACP rewind to a summarized prompt with a retained model owner', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: '<state_snapshot>Earlier work.</state_snapshot>\nResume the prior task using the summary above.',
            },
          ],
        },
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
        { role: 'user', parts: [{ text: RETAINED_COMPACTION_TAIL_REMINDER }] },
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
      ];
      history.push({
        role: 'user',
        parts: [{ text: 'Continue with another task.' }],
      });
      markApiHistoryPrompt(history[3]!, 'p1');
      markApiHistoryPrompt(history[5]!, 'p2');
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
        {
          promptId: 'p1',
          timestamp: new Date('2026-06-13T00:00:00.000Z'),
          trackedFileBackups: {},
        },
        {
          promptId: 'p2',
          timestamp: new Date('2026-06-13T00:01:00.000Z'),
          trackedFileBackups: {},
        },
      ]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      expect(
        getStartupContextLength(history, { includeCompressed: true }),
      ).toBe(3);
      expect(session.getRewindCutPoint('p1')).toBe(-1);
      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind to the requested turn',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
      expect(getApiHistoryPromptId(history[3]!)).toBe('p1');
      expect(session.getRewindCutPoint('p2')).toBe(5);
      expect(session.rewindToTurn(1)).toEqual({
        targetTurnIndex: 1,
        apiTruncateIndex: 5,
      });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(5);
    });

    it('resolves a cancelled turn whose tool-lap continuation repeats its mark', () => {
      // Cancelling between tool-loop laps pushes the continuation into model
      // history stamped with the turn's own id; the prompt entry must still be
      // the unique anchor instead of turning the whole turn into a refusal.
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'read_file',
                response: { output: 'contents' },
              },
            },
          ],
        },
      ];
      markApiHistoryPrompt(history[0]!, 'p1');
      markApiHistoryPrompt(history[2]!, 'p1');
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue([
        {
          promptId: 'p1',
          timestamp: new Date('2026-06-13T00:00:00.000Z'),
          trackedFileBackups: {},
        },
      ]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(session.getRewindCutPoint('p1')).toBe(0);
    });

    it('does not count a delivered task-notification turn as a rewindable user turn', () => {
      // #9608: a daemon session that ran a background-notification turn
      // carries the turn's `[...systemReminders, ...notificationParts]` user
      // entry in API history. That entry never produced a file-history
      // snapshot (`makeSnapshot` runs on the real prompt path only), so
      // counting it inflates the rewindable count and shifts every rewind
      // cut point after it onto the wrong entry.
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nstartup context\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nNew tools available: foo\n${SYSTEM_REMINDER_CLOSE}`,
            },
            {
              text: '<task-notification>\n<task-id>agent-1</task-id>\n<kind>agent</kind>\n<status>completed</status>\n</task-notification>',
            },
          ],
        },
        { role: 'model', parts: [{ text: 'notification reply' }] },
        { role: 'user', parts: [{ text: 'second' }] },
        { role: 'model', parts: [{ text: 'second reply' }] },
      ];
      identifyPrompts(history, [1, 5]);
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      // Rewinding to the second real turn must cut at 'second' (index 5);
      // counting the notification entry lands the cut on it (index 3) and
      // drops 'second' plus the notification reply.
      expect(session.rewindToTurn(1)).toEqual({
        targetTurnIndex: 1,
        apiTruncateIndex: 5,
      });
      expect(mockChat.truncateHistory).toHaveBeenCalledWith(5);
    });

    it('still counts a real prompt that carries a merged notification part', () => {
      // A mid-turn drain merges queued notification parts into the genuine
      // user message (#takeCurrentTurnBackgroundParts). The mixed entry is a
      // real user turn and must keep its rewind ordinal.
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'first reply' }] },
        {
          role: 'user',
          parts: [
            { text: 'second' },
            {
              text: '<task-notification>\n<task-id>shell-1</task-id>\n<kind>shell</kind>\n<status>completed</status>\n</task-notification>',
            },
          ],
        },
      ];
      identifyPrompts(history, [0, 2]);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(session.getRewindCutPoint('p2')).toBe(2);
    });

    it('resolves a retained checkpoint after compression without renumbering the branch', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {
              text: `${SYSTEM_REMINDER_OPEN}\nstartup\n${SYSTEM_REMINDER_CLOSE}`,
            },
          ],
        },
        {
          role: 'user',
          parts: [
            { text: '<state_snapshot>summary\n\nResume the prior task...' },
          ],
        },
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
        { role: 'user', parts: [{ text: 'third' }] },
      ];
      markApiHistoryPrompt(history[3]!, 'p3');
      mockChatRecordingService.getRewindDaemonPromptId.mockImplementation(
        (id: string) => (id === 'p3' ? 'daemon-C' : undefined),
      );
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue(
        ['p1', 'p2', 'p3'].map((promptId) => ({
          promptId,
          timestamp: new Date('2026-10-09T00:00:00.000Z'),
          trackedFileBackups: {},
        })),
      );

      expect(session.rewindToTurn(2, { rewindFiles: false })).toEqual({
        targetTurnIndex: 2,
        apiTruncateIndex: 3,
        daemonPromptId: 'daemon-C',
      });
      expect(mockChatRecordingService.rewindRecording).toHaveBeenCalledWith(
        2,
        { truncatedCount: 1 },
        expect.arrayContaining([
          expect.objectContaining({ promptId: 'p1' }),
          expect.objectContaining({ promptId: 'p2' }),
        ]),
        { mode: ApprovalMode.DEFAULT },
      );
    });

    it.each([
      'unmarked',
      'duplicate model id',
      'duplicate snapshot id',
      'legacy snapshot',
      'no snapshots',
      'unlinked recording',
    ])('refuses %s without changing model, snapshots, or recording', (kind) => {
      const history: Content[] = [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'reply' }] },
      ];
      if (kind !== 'unmarked') markApiHistoryPrompt(history[0]!, 'p1');
      if (kind === 'unlinked recording') {
        mockChatRecordingService.getRewindTurnIndex.mockReturnValue(-1);
      }
      if (kind === 'duplicate model id') history.push({ ...history[0]! });
      const snapshots =
        kind === 'no snapshots'
          ? []
          : [kind === 'legacy snapshot' ? 'old-file-key' : 'p1'];
      if (kind === 'duplicate snapshot id') snapshots.push('p1');
      vi.mocked(mockFileHistoryService.getSnapshots).mockReturnValue(
        snapshots.map((promptId) => ({
          promptId,
          timestamp: new Date('2026-10-09T00:00:00.000Z'),
          trackedFileBackups: {},
        })),
      );
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind to the requested turn',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
      expect(
        mockFileHistoryService.restoreFromSnapshots,
      ).not.toHaveBeenCalled();
      expect(mockChatRecordingService.rewindRecording).not.toHaveBeenCalled();
    });

    it('rejects unreachable user turns', () => {
      const history: Content[] = [{ role: 'user', parts: [{ text: 'first' }] }];
      vi.mocked(mockChat.getHistory).mockReturnValue(history);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

      expect(() => session.rewindToTurn(2)).toThrow(
        'Cannot rewind to the requested turn',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it('rejects rewinds while a cron prompt is mutating history', () => {
      (session as unknown as { cronProcessing: boolean }).cronProcessing = true;

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it('rejects invalid target turn indexes', () => {
      expect(() => session.rewindToTurn(-1)).toThrow(
        'targetTurnIndex must be a non-negative integer',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it('rejects rewinds while a prompt is running', () => {
      (session as unknown as { pendingPrompt: AbortController }).pendingPrompt =
        new AbortController();

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it('rejects history mutation until an aborted prompt actually settles', () => {
      (
        session as unknown as {
          pendingPromptCompletion: Promise<void> | null;
        }
      ).pendingPromptCompletion = new Promise<void>(() => {});

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
      expect(mockChat.setHistory).not.toHaveBeenCalled();
    });

    it('rejects history mutation while close is in progress', () => {
      const releaseClose = session.beginClose();

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      releaseClose();
    });

    it('rejects rewinds while a cron abort is active', () => {
      (
        session as unknown as { cronAbortController: AbortController }
      ).cronAbortController = new AbortController();

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it('rejects rewinds while a notification prompt is processing', () => {
      (
        session as unknown as { notificationProcessing: boolean }
      ).notificationProcessing = true;

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it('rejects rewinds while a notification abort controller is active', () => {
      (
        session as unknown as { notificationAbortController: AbortController }
      ).notificationAbortController = new AbortController();

      expect(() => session.rewindToTurn(0)).toThrow(
        'Cannot rewind while a prompt is running',
      );
      expect(mockChat.truncateHistory).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'preserves compressed context boundaries across edit rollback JSON (startup: %s)',
      (startup) => {
        const history: Content[] = [
          ...(startup
            ? [
                {
                  role: 'user',
                  parts: [
                    { text: '<system-reminder>\nStartup\n</system-reminder>' },
                  ],
                },
              ]
            : []),
          {
            role: 'user',
            parts: [{ text: 'Summary. Resume the prior task...' }],
          },
          {
            role: 'model',
            parts: [{ text: 'Got it. Thanks for the additional context!' }],
          },
        ];
        markCompressedHistory(history);
        const input: Content = {
          role: 'user',
          parts: [
            {
              text: 'Recently accessed file (full current content embedded):\n\n## /tmp/a.ts\n\n```\nconst a = 1;\n```',
            },
          ],
        };
        history.push(input);
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
        const snapshot = session.captureHistorySnapshot();
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue(
          history.slice(0, -1),
        );
        session.restoreHistory(JSON.parse(JSON.stringify(snapshot)));
        const restored = vi.mocked(mockChat.setHistory).mock.calls.at(-1)![0];
        expect(detectTurnInterruption(restored)).toEqual({
          kind: 'interrupted_prompt',
          parts: input.parts,
        });
        expect(JSON.stringify(restored)).toBe(JSON.stringify(snapshot));

        const older: Content[] = JSON.parse(JSON.stringify(history));
        older[older.length - 1] = {
          role: 'user',
          parts: [{ text: 'Real input.' }],
        };
        // A later capture detects the attachment shape as a longer prefix.
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue(
          JSON.parse(JSON.stringify(history)),
        );
        session.captureHistorySnapshot();
        session.restoreHistory(older);
        expect(
          getStartupContextLength(
            vi.mocked(mockChat.setHistory).mock.calls.at(-1)![0],
            { includeCompressed: true },
          ),
        ).toBe(startup ? 3 : 2);
      },
    );

    it('preserves a compressed boundary across mixed legacy and bound prompt echoes', () => {
      const history: Content[] = [
        {
          role: 'user',
          parts: [{ text: 'Summary. Resume the prior task...' }],
        },
        {
          role: 'model',
          parts: [{ text: 'Got it. Thanks for the additional context!' }],
        },
      ];
      markCompressedHistory(history);
      history.push(
        {
          role: 'user',
          parts: [
            {
              text: 'Recently accessed file (full current content embedded):\n\n## /tmp/a.ts\n\n```\nconst a = 1;\n```',
            },
          ],
        },
        { role: 'model', parts: [{ text: 'Legacy reply.' }] },
      );
      const fresh: Content = { role: 'user', parts: [{ text: 'Fresh task.' }] };
      markApiHistoryPrompt(fresh, 'p1');
      history.push(fresh);
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);
      const snapshot = session.captureHistorySnapshot();
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(
        history.slice(0, 2),
      );
      session.restoreHistory(
        JSON.parse(
          JSON.stringify(
            snapshot.map((content) => ({
              ...content,
              rewindId: getApiHistoryPromptId(content),
            })),
          ),
        ),
      );
      const restored = vi.mocked(mockChat.setHistory).mock.calls.at(-1)![0];
      expect(
        getStartupContextLength(restored, { includeCompressed: true }),
      ).toBe(2);
      expect(getApiHistoryPromptId(restored.at(-1)!)).toBe('p1');
    });

    it.each(['in-process', 'JSON roundtrip'])(
      'restores a captured history snapshot through %s',
      (transport) => {
        const history: Content[] = [
          { role: 'user', parts: [{ text: 'first' }] },
          { role: 'model', parts: [{ text: 'first reply' }] },
        ];
        markApiHistoryPrompt(history[0]!, 'p1');
        vi.mocked(mockChat.getHistoryShallow).mockReturnValue(history);

        const snapshot = session.captureHistorySnapshot();
        const incoming =
          transport === 'in-process'
            ? snapshot
            : JSON.parse(
                JSON.stringify(
                  snapshot.map((content) => ({
                    ...content,
                    rewindId: getApiHistoryPromptId(content),
                  })),
                ),
              );
        session.restoreHistory(incoming);

        expect(snapshot).toEqual(history);
        const restored = vi.mocked(mockChat.setHistory).mock.calls[0]![0];
        expect(restored).toEqual(history);
        expect(restored[0]).not.toBe(history[0]);
        expect(restored[0]!.parts).not.toBe(history[0]!.parts);
        expect(getApiHistoryPromptId(restored[0]!)).toBe('p1');
        expect(restored[0]).not.toHaveProperty('rewindId');
        expect(mockChat.getHistory).not.toHaveBeenCalled();
      },
    );

    it('clears the active Todo plan revision when restoring history', async () => {
      pinLegacyLoop();
      enableSessionWorkflowRevisionContext();
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
      await session.sendUpdate({
        sessionUpdate: 'plan',
        entries: [
          {
            content: 'old',
            priority: 'medium',
            status: 'pending',
            _meta: { qwenTodo: { id: 'old' } },
          },
        ],
        _meta: {
          qwenSessionWorkflow: true,
          qwenTodoPlan: { id: 'old-plan' },
          qwenTranscript: { planToolCallId: 'old-call' },
        },
      });
      const bound = await runExitPlanModeApprovalPrompt();
      expect(bound.toolCall._meta).toEqual(
        expect.objectContaining({
          qwenTodoApproval: { planId: 'old-plan', sourceCallId: 'old-call' },
        }),
      );

      session.restoreHistory([]);

      const restored = await runExitPlanModeApprovalPrompt();
      expect(restored.toolCall._meta).toEqual(
        expect.not.objectContaining({
          qwenTodoApproval: expect.anything(),
        }),
      );
    });

    it('rejects history restore while a prompt is running', () => {
      (session as unknown as { pendingPrompt: AbortController }).pendingPrompt =
        new AbortController();

      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      expect(mockChat.setHistory).not.toHaveBeenCalled();
    });

    it('rejects history restore while a cron prompt is mutating history', () => {
      (session as unknown as { cronProcessing: boolean }).cronProcessing = true;

      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      expect(mockChat.setHistory).not.toHaveBeenCalled();
    });

    it('rejects history restore while a cron abort is active', () => {
      (
        session as unknown as { cronAbortController: AbortController }
      ).cronAbortController = new AbortController();

      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      expect(mockChat.setHistory).not.toHaveBeenCalled();
    });

    it('rejects history restore while a notification prompt is processing', () => {
      (
        session as unknown as { notificationProcessing: boolean }
      ).notificationProcessing = true;

      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      expect(mockChat.setHistory).not.toHaveBeenCalled();
    });

    it('rejects history restore while a notification abort controller is active', () => {
      (
        session as unknown as { notificationAbortController: AbortController }
      ).notificationAbortController = new AbortController();

      expect(() => session.restoreHistory([])).toThrow(
        'Cannot restore history while a prompt is running',
      );
      expect(mockChat.setHistory).not.toHaveBeenCalled();
    });
  });
});
