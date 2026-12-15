/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  agentTelemetry,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  currentModel,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockToolRegistry,
  mockGoalRuntime,
  boundGoalHost,
  setTestSession,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { Session } from './Session.js';

import { runAgentLoop } from '@qwen-code/qwen-code-core/core/agent-loop.js';

import { ManagedRuntimeOutcomeUnknownError } from '@qwen-code/qwen-code-core/services/execution-environment.js';

import type { Content, Part } from '@google/genai';

import {
  ApprovalMode,
  GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT,
  GOAL_PAUSE_REASON_SESSION_DISPOSED,
  GOAL_PAUSE_REASON_USER_INTERRUPT,
  goalPauseReasonForFailure,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

import { AcpModSession } from './acp-mod-session.js';

// Stages `snapshot` as the Goal runtime's state; a pause dispatch leaves the
// Goal paused, as the runtime's does.
function pauseGoalOnDispatch(snapshot: core.GoalSnapshotV2) {
  let current = snapshot;
  mockGoalRuntime.getSnapshot.mockImplementation(() => current);
  mockGoalRuntime.dispatch.mockImplementation(
    async (request: core.GoalControlRequest) => {
      if (request.action === 'pause' && current.goal) {
        current = { ...current, goal: { ...current.goal, status: 'paused' } };
      }
      return { snapshot: current };
    },
  );
}

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('auto-compress', () => {
      it('emits canonical Goal state for an ACP /goal status query', async () => {
        const snapshot: core.GoalSnapshotV2 = {
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        };
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'goal_control',
          operation: { kind: 'status' },
          response: { snapshot },
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/goal' }],
        });

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              goalState: snapshot,
            },
          },
        });
      });

      it('publishes a mutating ACP /goal result only through the runtime subscription', async () => {
        const snapshot: core.GoalSnapshotV2 = {
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        };
        const listener = mockGoalRuntime.subscribe.mock.calls[0]?.[0] as (
          snapshot: core.GoalSnapshotV2,
          cause?: core.GoalStateCause,
        ) => void;
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async () => {
          listener(snapshot, 'create');
          return {
            type: 'goal_control',
            operation: { kind: 'set', objective: 'check weather' },
            response: { snapshot },
            cause: 'create',
          };
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/goal check weather' }],
        });
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
        });
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              goalState: snapshot,
              goalStatus: {
                kind: 'set',
                condition: 'check weather',
                iterations: 0,
                setAt: 1234,
                durationMs: 0,
              },
            },
          },
        });
      });

      // Goal recovery runs from the Config constructor, before this Session
      // exists to subscribe, and replay streams the pre-migration records —
      // so the client's newest goal card is the legacy `set` one and it
      // shows a phantom running goal. Republishing after replay is what
      // delivers the `migrated -> paused` projection.
      it('republishes the recovered Goal state after replay with its recovery cause', async () => {
        const snapshot: core.GoalSnapshotV2 = {
          v: 2,
          activity: 'idle',
          goal: {
            goalId: 'goal-migrated',
            revision: 1,
            objective: 'ship the thing',
            status: 'paused',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        };
        mockGoalRuntime.getSnapshot.mockReturnValue(snapshot);
        mockGoalRuntime.getRecoveryCause.mockReturnValue('migrated');

        await session.publishRecoveredGoalState([]);

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: expect.objectContaining({
              goalState: snapshot,
              goalStatus: expect.objectContaining({
                kind: 'paused',
                condition: 'ship the thing',
              }),
            }),
          },
        });
      });

      it('publishes nothing when no Goal was recovered', async () => {
        mockGoalRuntime.getRecoveryCause.mockReturnValue(undefined);
        await session.publishRecoveredGoalState([]);
        expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
      });

      // A transcript from before Goal state was journaled restores with no
      // Goal and no cause, and nothing corrects the legacy `set` card the
      // replay ended on. The trailing `cleared` card says nothing drives it.
      it('supersedes a replayed legacy goal card when the runtime recovered no Goal', async () => {
        mockGoalRuntime.getRecoveryCause.mockReturnValue(undefined);

        await session.publishRecoveredGoalState([
          {
            uuid: 'legacy-goal',
            parentUuid: null,
            sessionId: 'test-session-id',
            timestamp: new Date(0).toISOString(),
            type: 'system',
            subtype: 'slash_command',
            cwd: '/tmp',
            version: 'test',
            systemPayload: {
              phase: 'result',
              outputHistoryItems: [
                {
                  type: 'goal_status',
                  kind: 'set',
                  condition: 'ship the thing',
                  iterations: 2,
                  setAt: 1234,
                },
              ],
            },
          } as unknown as core.ChatRecord,
        ]);

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              goalStatus: expect.objectContaining({
                kind: 'cleared',
                condition: 'ship the thing',
                lastReason: expect.stringContaining(
                  'recorded by an earlier version of Qwen Code',
                ),
              }),
            },
          },
        });
      });

      // The live-restore path appends the same card from the runtime as it
      // stands, without waiting for readiness, and only while the session
      // drives no Goal.
      it('renders the legacy supersession for a live replay only while no Goal is live', () => {
        const legacyCard = {
          uuid: 'legacy-goal',
          parentUuid: null,
          sessionId: 'test-session-id',
          timestamp: new Date(0).toISOString(),
          type: 'system',
          subtype: 'slash_command',
          cwd: '/tmp',
          version: 'test',
          systemPayload: {
            phase: 'result',
            outputHistoryItems: [
              {
                type: 'goal_status',
                kind: 'checking',
                condition: 'ship the thing',
                iterations: 3,
              },
            ],
          },
        } as unknown as core.ChatRecord;

        expect(session.renderLegacyGoalSupersession([legacyCard])).toEqual([
          {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              goalStatus: expect.objectContaining({
                kind: 'cleared',
                condition: 'ship the thing',
                iterations: 3,
              }),
            },
          },
        ]);
        expect(
          (
            mockConfig as unknown as {
              getGoalRuntimeReady: ReturnType<typeof vi.fn>;
            }
          ).getGoalRuntimeReady,
        ).not.toHaveBeenCalled();

        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'idle',
          goal: {
            goalId: 'live-goal',
            revision: 1,
            objective: 'set after the resume',
            status: 'active',
            evidenceCursor: { recordId: null },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        });
        expect(session.renderLegacyGoalSupersession([legacyCard])).toEqual([]);
      });

      // R3-6's second trigger: `recoverGoalFromRecords` returns
      // `'unsupported'`, `restore()` latches `recoveryError`, and the replay
      // still emitted the active legacy `set` card. Nothing in-session
      // corrects that — a degraded `/goal` answers without a cause, so no
      // client card-derivation reads it. The trailing `cleared` card the
      // removed `supersedeUnrestorableGoal` emitted is what does.
      it('supersedes an active legacy goal card when recovery is unavailable', async () => {
        vi.mocked(mockConfig.getGoalRuntimeReady).mockRejectedValueOnce(
          new core.GoalPersistenceUnavailableError('unsupported record'),
        );

        await session.publishRecoveredGoalState([
          {
            uuid: 'legacy-goal',
            parentUuid: null,
            sessionId: 'test-session-id',
            timestamp: new Date(0).toISOString(),
            type: 'system',
            subtype: 'slash_command',
            cwd: '/tmp',
            version: 'test',
            systemPayload: {
              phase: 'result',
              outputHistoryItems: [
                {
                  type: 'goal_status',
                  kind: 'set',
                  condition: 'ship the thing',
                  iterations: 2,
                  setAt: 1234,
                },
              ],
            },
          } as unknown as core.ChatRecord,
        ]);

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: {
              goalStatus: expect.objectContaining({
                kind: 'cleared',
                condition: 'ship the thing',
              }),
            },
          },
        });
      });

      it('stays quiet when recovery is unavailable and no goal was active', async () => {
        vi.mocked(mockConfig.getGoalRuntimeReady).mockRejectedValueOnce(
          new core.GoalPersistenceUnavailableError('unsupported record'),
        );
        await session.publishRecoveredGoalState([]);
        expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
      });

      // The bulk load-replay path collects its page into the `LOAD_REPLAY`
      // envelope and the bridge seeds it onto the event bus only after
      // `session/load` returns. Streaming the recovered card from inside
      // that call would put it *before* the replayed legacy `set` card —
      // the wrong end — so this path renders instead of sending.
      describe('renderRecoveredGoalUpdates', () => {
        const migratedSnapshot: core.GoalSnapshotV2 = {
          v: 2,
          activity: 'idle',
          goal: {
            goalId: 'goal-migrated',
            revision: 1,
            objective: 'ship the thing',
            status: 'paused',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        };

        it('returns the recovered Goal card instead of streaming it', async () => {
          mockGoalRuntime.getSnapshot.mockReturnValue(migratedSnapshot);
          mockGoalRuntime.getRecoveryCause.mockReturnValue('migrated');

          const updates = await session.renderRecoveredGoalUpdates([]);

          expect(updates).toEqual([
            {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: expect.objectContaining({
                goalState: migratedSnapshot,
                goalStatus: expect.objectContaining({
                  kind: 'paused',
                  condition: 'ship the thing',
                }),
              }),
            },
          ]);
          // The whole point: nothing may reach the client early.
          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        });

        // Without this the runtime subscription re-publishes the same
        // (cause, snapshot) once the session goes live and the client
        // renders the recovered card twice — once from the envelope, once
        // from the stream.
        it('marks the rendered card as delivered so a live publish cannot duplicate it', async () => {
          mockGoalRuntime.getSnapshot.mockReturnValue(migratedSnapshot);
          mockGoalRuntime.getRecoveryCause.mockReturnValue('migrated');

          const updates = await session.renderRecoveredGoalUpdates([]);
          expect(updates).toHaveLength(1);

          await session.publishRecoveredGoalState([]);
          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        });

        it('suppresses a hidden recovered Goal until a different Goal replaces it', async () => {
          const listener = mockGoalRuntime.subscribe.mock.calls[0]?.[0] as (
            snapshot: core.GoalSnapshotV2,
            cause?: core.GoalStateCause,
          ) => void;
          session.primeRecoveredGoalPublication(undefined, 'goal-hidden');
          const hidden: core.GoalSnapshotV2 = {
            v: 2,
            activity: 'idle',
            goal: {
              ...migratedSnapshot.goal!,
              goalId: 'goal-hidden',
              revision: 1,
              objective: 'hidden inherited goal',
              status: 'active',
            },
          };

          listener(hidden, 'create');
          listener({ ...hidden, activity: 'running' });
          await new Promise((resolve) => setTimeout(resolve, 0));

          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

          const progressed = {
            ...hidden,
            activity: 'idle' as const,
            goal: {
              ...hidden.goal!,
              revision: 2,
              objective: 'still hidden',
            },
          };
          listener(progressed, 'edit');
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();

          const replacement = {
            ...progressed,
            goal: {
              ...progressed.goal!,
              goalId: 'goal-visible',
              revision: 1,
              objective: 'visible replacement',
            },
          };
          listener(replacement, 'replace');
          await vi.waitFor(() =>
            expect(mockClient.sessionUpdate).toHaveBeenCalledOnce(),
          );
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: expect.objectContaining({
              _meta: expect.objectContaining({ goalState: replacement }),
            }),
          });
        });

        it('returns nothing when no Goal was recovered', async () => {
          mockGoalRuntime.getRecoveryCause.mockReturnValue(undefined);
          expect(await session.renderRecoveredGoalUpdates([])).toEqual([]);
          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        });

        it('returns the superseding cleared card when recovery is unavailable', async () => {
          vi.mocked(mockConfig.getGoalRuntimeReady).mockRejectedValueOnce(
            new core.GoalPersistenceUnavailableError('unsupported record'),
          );

          const updates = await session.renderRecoveredGoalUpdates([
            {
              uuid: 'legacy-goal',
              parentUuid: null,
              sessionId: 'test-session-id',
              timestamp: new Date(0).toISOString(),
              type: 'system',
              subtype: 'slash_command',
              cwd: '/tmp',
              version: 'test',
              systemPayload: {
                phase: 'result',
                outputHistoryItems: [
                  {
                    type: 'goal_status',
                    kind: 'set',
                    condition: 'ship the thing',
                    iterations: 2,
                    setAt: 1234,
                  },
                ],
              },
            } as unknown as core.ChatRecord,
          ]);

          expect(updates).toEqual([
            {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                goalStatus: expect.objectContaining({
                  kind: 'cleared',
                  condition: 'ship the thing',
                }),
              },
            },
          ]);
          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        });

        it('returns nothing when recovery is unavailable and no goal was active', async () => {
          vi.mocked(mockConfig.getGoalRuntimeReady).mockRejectedValueOnce(
            new core.GoalPersistenceUnavailableError('unsupported record'),
          );
          expect(await session.renderRecoveredGoalUpdates([])).toEqual([]);
          expect(mockClient.sessionUpdate).not.toHaveBeenCalled();
        });
      });

      // `/clear` makes Config dispose the Goal runtime and build a new one
      // under this same long-lived Session, so the constructor's subscription
      // is left on the abandoned instance and no `_meta.goalState` update
      // would ever be delivered again.
      it('re-subscribes to the replacement Goal runtime after a session switch', async () => {
        const replacementRuntime = {
          ...mockGoalRuntime,
          subscribe: vi.fn().mockReturnValue(() => {}),
        };
        let capturedHooks:
          | { startNewSession?: (sessionId: string) => void }
          | undefined;
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(
          async (_query, _abort, _config, _settings, hooks) => {
            capturedHooks = hooks;
            vi.mocked(mockConfig.getGoalRuntime).mockReturnValue(
              replacementRuntime as unknown as core.GoalRuntime,
            );
            hooks?.startNewSession?.('new-session-id');
            return {
              type: 'message',
              messageType: 'info',
              content: 'Conversation cleared.',
            };
          },
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/clear' }],
        });

        expect(capturedHooks?.startNewSession).toBeInstanceOf(Function);
        expect(replacementRuntime.subscribe).toHaveBeenCalledTimes(1);

        const goal = {
          goalId: 'goal-2',
          revision: 1,
          objective: 'check weather',
          status: 'active' as const,
          evidenceCursor: { recordId: 'cursor-1' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1234,
          updatedAt: 1234,
        };
        const listener = replacementRuntime.subscribe.mock.calls[0]?.[0] as (
          snapshot: core.GoalSnapshotV2,
          cause?: core.GoalStateCause,
        ) => void;
        vi.mocked(mockClient.sessionUpdate).mockClear();
        listener({ v: 2, activity: 'running', goal }, 'create');

        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
        });
        expect(
          vi.mocked(mockClient.sessionUpdate).mock.calls[0]?.[0].update._meta?.[
            'goalState'
          ],
        ).toMatchObject({ goal: { goalId: 'goal-2' } });
      });

      it('cancels old Mod work when /clear switches sessions', async () => {
        const invalidateTools = vi.fn();
        const syncSession = vi.fn().mockResolvedValue(undefined);
        const createMods = vi.spyOn(AcpModSession, 'create').mockReturnValue({
          admit: vi.fn().mockResolvedValue(undefined),
          invalidateTools,
          syncSession,
          close: vi.fn().mockResolvedValue(undefined),
        } as unknown as AcpModSession);
        session.installMods();
        createMods.mockRestore();

        let finishSwitch!: () => void;
        const switched = new Promise<void>((resolve) => {
          finishSwitch = resolve;
        });
        let finishReset!: () => void;
        const reset = new Promise<void>((resolve) => {
          finishReset = resolve;
        });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(
          async (_query, _abort, _config, _settings, hooks) => {
            vi.mocked(mockConfig.getSessionId).mockReturnValue(
              'new-session-id',
            );
            hooks?.startNewSession?.('new-session-id');
            finishSwitch();
            await reset;
            return {
              type: 'message',
              messageType: 'info',
              content: 'Cleared.',
            };
          },
        );

        const prompt = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/clear' }],
        });
        try {
          await Promise.race([switched, prompt]);
          expect(invalidateTools).toHaveBeenCalledOnce();
          expect(syncSession).not.toHaveBeenCalled();
        } finally {
          finishReset();
          await prompt;
        }
        expect(syncSession).toHaveBeenCalledOnce();
      });

      // R20-9: `/clear` swaps in a fresh recorder inside its action, so its
      // user-turn record must land BEFORE the action runs — otherwise the
      // deferred record is written into the NEW session's transcript.
      it('records /clear user-turn before the session switch', async () => {
        mockChatRecordingService.recordUserMessage.mockClear();
        const callOrder: string[] = [];
        mockChatRecordingService.recordSessionApprovalMode.mockImplementationOnce(
          async () => {
            callOrder.push('recordSessionApprovalMode');
            return true;
          },
        );
        mockChatRecordingService.recordUserMessage.mockImplementationOnce(
          () => {
            callOrder.push('recordUserMessage');
          },
        );
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(
          async (_query, _abort, _config, _settings, hooks) => {
            callOrder.push('action-start');
            hooks?.startNewSession?.('new-session-id');
            callOrder.push('action-end');
            return {
              type: 'message',
              messageType: 'info',
              content: 'Conversation cleared.',
            };
          },
        );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/clear' }],
        });

        expect(callOrder).toEqual([
          'recordSessionApprovalMode',
          'recordUserMessage',
          'action-start',
          'action-end',
        ]);
      });

      it('preserves canonical Goal state publication order', async () => {
        const listener = mockGoalRuntime.subscribe.mock.calls[0]?.[0] as (
          snapshot: core.GoalSnapshotV2,
          cause?: core.GoalStateCause,
        ) => void;
        let releaseFirst!: () => void;
        const publishedActivities: string[] = [];
        vi.mocked(mockClient.sessionUpdate).mockImplementation(
          async (params) => {
            publishedActivities.push(
              params.update._meta?.['goalState']?.activity ?? 'missing',
            );
            if (publishedActivities.length === 1) {
              await new Promise<void>((resolve) => {
                releaseFirst = resolve;
              });
            }
          },
        );
        const goal = {
          goalId: 'goal-1',
          revision: 1,
          objective: 'check weather',
          status: 'active' as const,
          evidenceCursor: { recordId: 'cursor-1' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1234,
          updatedAt: 1234,
        };

        listener({ v: 2, activity: 'idle', goal }, 'create');
        listener({ v: 2, activity: 'running', goal }, 'turn_finished');

        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(1);
        });
        releaseFirst();
        await vi.waitFor(() => {
          expect(mockClient.sessionUpdate).toHaveBeenCalledTimes(2);
        });
        expect(publishedActivities).toEqual(['idle', 'running']);
      });

      it('stamps a Goal turn’s tool results with the permit, and its own reads as bookkeeping', async () => {
        // The evidence catalog derives provenance from this stamp: an
        // unstamped tool result yields no catalog entry at all, so an ACP
        // Goal could never cite an external_fact and could never prove a
        // completion with anything but the model's own words.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-stamp',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-stamp' ? permit : undefined,
        );
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockToolRegistry.getTool.mockImplementation((name: string) => ({
          name,
          displayName: name,
          kind: core.Kind.Read,
          schema: { name, description: name, parameters: {} },
          validateToolParams: vi.fn().mockReturnValue(null),
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue(name),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi.fn().mockResolvedValue(
            name === 'run_shell_command'
              ? {
                  llmContent: 'command failed',
                  returnDisplay: 'command failed',
                  error: {
                    message: 'command failed',
                    type: core.ToolErrorType.EXECUTION_FAILED,
                  },
                }
              : { llmContent: 'ok', returnDisplay: 'ok' },
          ),
        }));
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    { id: 'call-read', name: 'read_file', args: {} },
                    { id: 'call-goal', name: 'get_goal', args: {} },
                    { id: 'call-failed', name: 'run_shell_command', args: {} },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValue(createEmptyStream());

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
        });

        // A turn that ends with no pausing cause must not pause at all. This
        // is what keeps the pause decision and the pause reason one list: a
        // future cause that pauses without being named would land on the
        // failure arm, and nothing else in the suite would see it.
        expect(mockGoalRuntime.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({ action: 'pause' }),
        );

        const optionsFor = (callId: string) =>
          mockChatRecordingService.recordToolResult.mock.calls.find(
            (call: unknown[]) =>
              (call[1] as { callId?: string } | undefined)?.callId === callId,
          )?.[2];
        expect(optionsFor('call-read')).toEqual({ goalContext: permit });
        expect(optionsFor('call-goal')).toEqual({
          goalContext: permit,
          provenance: 'goal_runtime',
        });
        // A failed command is evidence too -- it is exactly what an
        // `infeasible` completion cites -- so the stamp must not depend on
        // the tool succeeding.
        expect(
          mockChatRecordingService.recordToolResult.mock.calls.find(
            (call: unknown[]) =>
              (call[1] as { callId?: string } | undefined)?.callId ===
              'call-failed',
          )?.[1],
        ).toMatchObject({ status: 'error' });
        expect(optionsFor('call-failed')).toEqual({ goalContext: permit });
      });

      it('does not stamp a background-notification turn with a permit inherited by lineage', async () => {
        // A notification fires from async resources created inside the turn
        // that spawned the task, so the Goal store is inherited into it long
        // after that turn ended. The notification turn is not a Goal turn:
        // its tool results must record unstamped, or they would become
        // external_fact evidence for a turn that never made those calls.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-stale',
        };
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockToolRegistry.getTool.mockImplementation((name: string) => ({
          name,
          displayName: name,
          kind: core.Kind.Read,
          schema: { name, description: name, parameters: {} },
          validateToolParams: vi.fn().mockReturnValue(null),
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue(name),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi
            .fn()
            .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
        }));
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    { id: 'call-notified', name: 'read_file', args: {} },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValue(createEmptyStream());

        // Enqueue from inside a Goal turn's store, as a task completion
        // handler created during that turn would.
        const notification = core.goalTurnContext.run(permit, () =>
          session.enqueueBackgroundNotification({
            displayText: 'Background agent completed.',
            modelText: '<task-notification />',
            taskId: 'agent-stale',
            status: 'completed',
            kind: 'agent',
          }),
        );
        await expect(notification).resolves.toEqual({ accepted: true });
        await vi.waitFor(() => {
          expect(
            mockChatRecordingService.recordToolResult.mock.calls.some(
              (call: unknown[]) =>
                (call[1] as { callId?: string } | undefined)?.callId ===
                'call-notified',
            ),
          ).toBe(true);
        });

        const call = mockChatRecordingService.recordToolResult.mock.calls.find(
          (call: unknown[]) =>
            (call[1] as { callId?: string } | undefined)?.callId ===
            'call-notified',
        )!;
        expect(call[2]).toBeUndefined();
      });

      it('does not stamp a cron turn with a permit inherited by lineage', async () => {
        // `#drainCronQueue()` is fired from inside Goal-turn code paths (the
        // turn settle's `finally`, among others), so a cron item can drain
        // while a Goal permit is live in the store. A cron turn is never a
        // Goal turn: its tool results must record unstamped, exactly like
        // the notification turn above.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-stale-cron',
        };
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockToolRegistry.getTool.mockImplementation((name: string) => ({
          name,
          displayName: name,
          kind: core.Kind.Read,
          schema: { name, description: name, parameters: {} },
          validateToolParams: vi.fn().mockReturnValue(null),
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue(name),
          toolLocations: vi.fn().mockReturnValue([]),
          execute: vi
            .fn()
            .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
        }));
        let fireCron!: (job: { prompt: string; cronExpr: string }) => void;
        const scheduler = {
          hasPendingWork: true,
          enableDurable: vi.fn().mockResolvedValue(undefined),
          start: vi.fn(
            (callback: (job: { prompt: string; cronExpr: string }) => void) => {
              fireCron = callback;
            },
          ),
          stop: vi.fn(),
          list: vi.fn().mockReturnValue([]),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        session.startCronScheduler();
        await vi.waitFor(() => expect(scheduler.start).toHaveBeenCalled());
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    { id: 'call-cron', name: 'read_file', args: {} },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValue(createEmptyStream());

        // Fire from inside a Goal turn's store, as a drain triggered from a
        // Goal-turn code path would be.
        core.goalTurnContext.run(permit, () =>
          fireCron({ prompt: 'cron work', cronExpr: '* * * * *' }),
        );
        await vi.waitFor(() => {
          expect(
            mockChatRecordingService.recordToolResult.mock.calls.some(
              (call: unknown[]) =>
                (call[1] as { callId?: string } | undefined)?.callId ===
                'call-cron',
            ),
          ).toBe(true);
        });

        const call = mockChatRecordingService.recordToolResult.mock.calls.find(
          (call: unknown[]) =>
            (call[1] as { callId?: string } | undefined)?.callId ===
            'call-cron',
        )!;
        expect(call[2]).toBeUndefined();
      });

      it('runs a host-scheduled Goal turn with the canonical permit', async () => {
        vi.mocked(core.logPromptSuggestion).mockClear();
        vi.mocked(core.generatePromptSuggestion).mockClear();
        const recordOrder: string[] = [];
        mockChatRecordingService.recordSessionApprovalMode.mockImplementationOnce(
          async () => {
            recordOrder.push('approval');
            return true;
          },
        );
        mockChatRecordingService.recordGoalRuntimeMessage.mockImplementationOnce(
          () => {
            recordOrder.push('goal');
          },
        );
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-1',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-1' ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
          objectiveUpdated: true,
          windDown: true,
          verifierFeedback: 'Need independent evidence',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          expect(
            vi.mocked(core.logPromptSuggestion).mock.lastCall?.[1].reason,
          ).toBe('automatic');
        });
        expect(core.generatePromptSuggestion).not.toHaveBeenCalled();
        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          currentModel,
          expect.objectContaining({
            message: expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining(
                  'Continue working on the active Goal.',
                ),
              }),
              expect.objectContaining({
                text: expect.stringContaining(
                  '<goal_runtime_data>\n{"goalId":"goal-1","revision":1,"objective":"check weather"}\n</goal_runtime_data>',
                ),
              }),
              expect.objectContaining({
                text: expect.stringContaining(
                  'contains no new real user input',
                ),
              }),
              expect.objectContaining({
                text: expect.stringContaining(
                  'not evidence that the user supplied it',
                ),
              }),
              expect.objectContaining({
                text: expect.stringContaining(
                  'The Goal objective changed since your last turn',
                ),
              }),
              expect.objectContaining({
                text: expect.stringContaining(
                  'An autonomous budget for this Goal window is spent',
                ),
              }),
              expect.objectContaining({
                text: expect.stringContaining(
                  'Verifier feedback: Need independent evidence',
                ),
              }),
            ]),
          }),
          expect.any(String),
          permit,
          { isSessionTurn: true, retractToolCallsOnRetry: true },
        );
        expect(mockGoalRuntime.markTurnDelivered).toHaveBeenCalledWith(
          'goal-runtime:turn-1',
        );
        expect(
          mockChatRecordingService.recordGoalRuntimeMessage,
        ).toHaveBeenCalledWith(expect.any(Array), permit);
        expect(recordOrder.slice(0, 2)).toEqual(['approval', 'goal']);
        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordBranchCheckpointTransaction,
        ).not.toHaveBeenCalled();
      });

      it('notifies the bridge that the Goal turn ended', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-end-signal',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-end-signal' ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            {
              sessionId: 'test-session-id',
              reason: 'end_turn',
              source: 'goal',
              turnId: permit.turnId,
              promptId: expect.stringMatching(
                /^test-session-id########\d+$/,
              ) as unknown as string,
            },
          );
        });
        expect(mockClient.extNotification).toHaveBeenCalledWith(
          '_qwencode/start_turn',
          {
            sessionId: 'test-session-id',
            source: 'goal',
            turnId: permit.turnId,
          },
        );
      });

      it('carries the spend figures into the continuation prompt', async () => {
        // `usage` is optional on both sides of the host hop, so a dropped
        // copy typechecks and shows up only as a prompt that lost its budget
        // line on this host.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-usage',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 4,
            activeTimeMs: 0,
            tokensUsed: 1_234,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-usage' ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
          usage: { tokensUsed: 1_234, tokenBudget: 30_000_000, turnCount: 4 },
        });

        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalled();
        });
        const request = (mockChat.sendMessageStream as ReturnType<typeof vi.fn>)
          .mock.calls[0]?.[1] as { message: Array<Record<string, unknown>> };
        expect(
          request.message.some(
            (part) =>
              typeof part['text'] === 'string' &&
              (part['text'] as string).includes(
                'Budget: 1,234 of 30,000,000 tokens used, 29,998,766 remaining; 4 Goal turns finished.',
              ),
          ),
        ).toBe(true);
      });

      it('settles a Goal turn whose prompt rejects before the turn body runs', async () => {
        // `prompt()` rejects ahead of the try whose finally settles the turn
        // when `assertCanStartTurn` throws — a session that began closing
        // mid-await, or a writer lease that went away. The turn is already
        // shifted off `goalQueue` by then, so unless the drain's own catch
        // settles it the runtime keeps `currentPermit` and stays 'running'
        // forever: no continuation is ever scheduled again, and every later
        // prompt hangs in `claimGoalTurn` behind the leaked permit.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-admission-rejects',
        };
        const turnKey = 'goal-runtime:turn-admission-rejects';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValueOnce(
          new Error('Session write ownership could not be verified.'),
        );

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        // `releaseTurn`, not `finishTurn`: the turn never reached the model,
        // so it is not an iteration the Goal made progress on.
        await vi.waitFor(() => {
          expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey);
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
      });

      describe.each([false, true])('shared round (kernel=%s)', (kernel) => {
        beforeEach(() => {
          mockConfig.isEventBusAgentLoopEnabled = vi
            .fn()
            .mockReturnValue(kernel);
          vi.mocked(runAgentLoop).mockClear();
        });

        afterEach(() => {
          // Each round ran on the kernel when it is on.
          for (const [options] of vi.mocked(runAgentLoop).mock.calls) {
            expect(options).toMatchObject({ useEventBus: kernel });
          }
        });

        const activeGoalSnapshot = (activity: 'idle' | 'running') => ({
          v: 2,
          activity,
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });

        let admitUserPrompt = vi.fn();

        /** Runs each round on the mocked client; a round pushes its request unless told not to. */
        function sharedRounds(
          events: (index: number) => unknown[] = () => [],
          pushes = true,
        ) {
          const sends: Array<
            [Part[], AbortSignal, string, Record<string, unknown>]
          > = [];
          let pushCount = 0;
          mockConfig.isUnifiedAgentLoopEnabled = vi.fn().mockReturnValue(true);
          Object.assign(mockChat, {
            getUserContentPushCount: vi.fn(() => pushCount),
          });
          admitUserPrompt = vi.fn().mockResolvedValue({ blocked: false });
          Object.assign(mockLlmClient, {
            admitUserPrompt,
            sendMessageStream: vi.fn(
              (
                parts: Part[],
                signal: AbortSignal,
                promptId: string,
                options: Record<string, unknown>,
              ) => {
                sends.push([parts, signal, promptId, options]);
                const index = sends.length - 1;
                return (async function* () {
                  if (pushes) pushCount++;
                  for (const event of events(index)) {
                    if (event instanceof Error) throw event;
                    yield event;
                  }
                })();
              },
            ),
          });
          mockChat.sendMessageStream = vi.fn();
          return sends;
        }

        it('runs a runtime continuation as a Goal round under its permit', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-shared',
          };
          const turnKey = 'goal-runtime:turn-shared';
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('running'),
          );
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          const sends = sharedRounds(() => [
            { type: core.LlmEventType.Content, value: 'checked' },
          ]);

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          });
          expect(sends).toHaveLength(1);
          expect(sends[0][0]).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                text: expect.stringContaining(
                  'Continue working on the active Goal.',
                ),
              }),
            ]),
          );
          expect(sends[0][3]).toMatchObject({
            type: core.SendMessageType.Goal,
            goalPermit: permit,
            goalTurnKey: turnKey,
            goalOrigin: 'runtime',
            userTurn: { promptId: sends[0][2] },
          });
          // The round's own signal: a cut or a cancel is left to the session.
          expect(sends[0][3]['goalSignal']).toBe(sends[0][1]);
          expect(admitUserPrompt).not.toHaveBeenCalled();
          expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordGoalRuntimeMessage,
          ).toHaveBeenCalledExactlyOnceWith(expect.any(Array), permit);
          expect(mockGoalRuntime.markTurnDelivered).toHaveBeenCalledWith(
            turnKey,
          );
          expect(mockGoalRuntime.releaseTurn).not.toHaveBeenCalled();
        });

        it('runs a user prompt in a Goal turn as a UserQuery under its permit', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'user-turn-shared',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('idle'),
          );
          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          mockGoalRuntime.permitForTurn.mockReturnValue(permit);
          const sends = sharedRounds();

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(admitUserPrompt).toHaveBeenCalledOnce();
          expect(sends).toHaveLength(1);
          expect(sends[0][3]).toMatchObject({
            type: core.SendMessageType.UserQuery,
            goalPermit: permit,
            goalTurnKey: expect.stringMatching(/^goal-user:/),
            goalOrigin: 'user',
            userTurn: { promptId: sends[0][2] },
          });
          expect(
            mockChatRecordingService.recordUserMessage,
          ).toHaveBeenCalledWith(
            'hello',
            permit,
            undefined,
            expect.stringContaining('test-session-id########'),
            undefined,
          );
          expect(mockGoalRuntime.markTurnDelivered).not.toHaveBeenCalled();
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
        });

        it('runs the memory tasks the client skips when it finishes a user Goal turn', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'user-turn-memory',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('idle'),
          );
          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          mockGoalRuntime.permitForTurn.mockReturnValue(permit);
          sharedRounds(() => [
            { type: core.LlmEventType.Content, value: 'done' },
          ]);

          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).resolves.toEqual({ stopReason: 'end_turn' });

          expect(mockLlmClient.captureCacheSafeParams).toHaveBeenCalled();
          expect(
            mockLlmClient.runManagedAutoMemoryBackgroundTasks,
          ).toHaveBeenCalledExactlyOnceWith(core.SendMessageType.UserQuery, {
            skipMemoryExtraction: false,
          });
        });

        it('marks a continuation delivered at its stop when no model event follows the request', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-silent',
          };
          const turnKey = 'goal-runtime:turn-silent';
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('running'),
          );
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          const sends = sharedRounds();
          let deliveredAtStop: number | undefined;
          const send = (
            mockLlmClient as unknown as {
              sendMessageStream: ReturnType<typeof vi.fn>;
            }
          ).sendMessageStream;
          const pushOnly = send.getMockImplementation()!;
          send.mockImplementation(
            (
              parts: Part[],
              signal: AbortSignal,
              promptId: string,
              options: Record<string, unknown>,
            ) => {
              const inner = pushOnly(parts, signal, promptId, options);
              return (async function* () {
                yield* inner;
                // The client runs its stop policies, then finishes the turn.
                const [policy] = options['stopPolicies'] as Array<{
                  continueAt: (stop: {
                    promptId: string;
                    signal: AbortSignal;
                  }) => Promise<unknown>;
                }>;
                await policy.continueAt({ promptId, signal });
                deliveredAtStop =
                  mockGoalRuntime.markTurnDelivered.mock.calls.length;
              })();
            },
          );

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          });
          expect(sends).toHaveLength(1);
          expect(deliveredAtStop).toBe(1);
          expect(
            mockGoalRuntime.markTurnDelivered,
          ).toHaveBeenCalledExactlyOnceWith(turnKey);
        });

        it('names the pause the client takes when a Goal round fails or hits the Stop hook cap', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'user-turn-reasons',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('idle'),
          );
          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          mockGoalRuntime.permitForTurn.mockReturnValue(permit);
          const sends = sharedRounds();

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const reason = sends[0][3][
            'getInterruptedGoalPauseReason'
          ] as (interruption?: {
            failure?: string;
            cause?: 'stop-hook-cap';
          }) => string;
          expect(reason({ cause: 'stop-hook-cap' })).toBe(
            core.GOAL_PAUSE_REASON_STOP_HOOK_CAP,
          );
          expect(reason({ failure: 'upstream 500' })).toBe(
            core.goalPauseReasonForFailure('upstream 500'),
          );
          mockConfig.getManagedSessionBlock = vi
            .fn()
            .mockReturnValue({ reason: 'blocked' });
          expect(reason({ failure: 'upstream 500' })).toBe(
            core.GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED,
          );
        });

        it('pauses the Goal when loop protection ends its turn', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-loop',
          };
          const turnKey = 'goal-runtime:turn-loop';
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('running'),
          );
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          sharedRounds(() => [{ type: core.LlmEventType.LoopDetected }]);

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
              action: 'pause',
              expectedGoalId: 'goal-1',
              expectedRevision: 1,
              reason: core.goalPauseReasonForFailure('loop detected'),
            });
          });
          expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
        });

        it('hands back a runtime continuation whose request never went out', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-unsent',
          };
          const turnKey = 'goal-runtime:turn-unsent';
          mockGoalRuntime.getSnapshot.mockReturnValue(
            activeGoalSnapshot('running'),
          );
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          sharedRounds(() => [new Error('request setup failed')], false);

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey);
          });
          expect(mockGoalRuntime.markTurnDelivered).not.toHaveBeenCalled();
          expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
        });
      });

      describe('in a blocked Managed session', () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-blocked',
        };
        const turnKey = 'goal-runtime:turn-blocked';
        const block = new ManagedRuntimeOutcomeUnknownError(
          'A cancelled Runtime tool call did not settle.',
        );

        beforeEach(() => {
          mockConfig.getManagedSessionBlock = vi.fn().mockReturnValue(block);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockChat.sendMessageStream = vi.fn();
        });

        function goalSnapshot(status: 'active' | 'paused') {
          return {
            v: 2,
            activity: 'running',
            goal: {
              goalId: 'goal-1',
              revision: 1,
              objective: 'check weather',
              status,
              evidenceCursor: { recordId: 'cursor-1' },
              turnCount: 0,
              activeTimeMs: 0,
              tokensUsed: 0,
              createdAt: 1234,
              updatedAt: 1234,
            },
          };
        }

        // Every continuation is refused before the model, so handing the
        // permit back for another one would loop without end.
        it('pauses the Goal instead of queueing another continuation', async () => {
          mockGoalRuntime.getSnapshot.mockReturnValue(goalSnapshot('active'));

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() =>
            expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
              action: 'pause',
              expectedGoalId: 'goal-1',
              expectedRevision: 1,
              reason: core.GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED,
            }),
          );
          expect(mockGoalRuntime.releaseTurn).not.toHaveBeenCalled();
          expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        });

        it('names the block when the turn that met it pauses the Goal', async () => {
          // The turn reached the model before the session was blocked.
          mockConfig.getManagedSessionBlock = vi
            .fn()
            .mockReturnValueOnce(undefined)
            .mockReturnValue(block);
          mockGoalRuntime.getSnapshot.mockReturnValue(goalSnapshot('active'));
          mockChat.sendMessageStream = vi
            .fn()
            .mockRejectedValue(new Error(block.message));

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() =>
            expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
              action: 'pause',
              expectedGoalId: 'goal-1',
              expectedRevision: 1,
              reason: core.GOAL_PAUSE_REASON_MANAGED_SESSION_BLOCKED,
            }),
          );
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        });

        it.each([
          [
            'a pause it could not record',
            () => {
              mockGoalRuntime.getSnapshot.mockReturnValue(
                goalSnapshot('active'),
              );
              mockGoalRuntime.dispatch.mockRejectedValueOnce(
                new Error('write failed'),
              );
            },
          ],
          [
            'a Goal no longer active',
            () =>
              mockGoalRuntime.getSnapshot.mockReturnValue(
                goalSnapshot('paused'),
              ),
          ],
        ])('queues no continuation after %s', async (_case, arrange) => {
          arrange();

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'check weather',
          });

          await vi.waitFor(() =>
            expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey, {
              requeue: false,
            }),
          );
          expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledOnce();
          expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        });
      });

      it('pauses a Goal turn that loop protection stops', async () => {
        // As in the CLI: the client's per-turn tool-call cap stops the
        // response before its calls run and pauses the Goal with the reason.
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(1);
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-loop-cap',
        };
        const turnKey = 'goal-runtime:turn-loop-cap';
        pauseGoalOnDispatch({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'goal-loop-1',
                    name: 'read_file',
                    args: { file_path: 'a.ts' },
                  },
                  {
                    id: 'goal-loop-2',
                    name: 'read_file',
                    args: { file_path: 'b.ts' },
                  },
                ],
              },
            },
          ]),
        );

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            expect.objectContaining({ source: 'goal' }),
          );
        });
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
        expect(mockGoalRuntime.dispatch).toHaveBeenCalledExactlyOnceWith({
          action: 'pause',
          expectedGoalId: permit.goalId,
          expectedRevision: permit.revision,
          reason: goalPauseReasonForFailure('loop detected'),
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        expect(
          mockChatRecordingService.recordToolResult,
        ).not.toHaveBeenCalled();
      });

      describe('a tool that ends the turn', () => {
        const activeGoalSnapshot = {
          v: 2 as const,
          activity: 'running' as const,
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'write a poem',
            status: 'active' as const,
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        };

        /**
         * Mocks every tool as an allowed read, with `update_goal` alone
         * reporting that it wants the turn to end -- the shape
         * `UpdateGoalTool` returns when verification or checkpointing needs a
         * turn boundary.
         */
        const mockToolsWithTerminatingUpdateGoal = (
          updateGoalTerminates = true,
          missingToolNames: readonly string[] = [],
        ) => {
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockToolRegistry.getTool.mockImplementation((name: string) =>
            missingToolNames.includes(name)
              ? undefined
              : {
                  name,
                  displayName: name,
                  kind: core.Kind.Read,
                  build: vi.fn().mockReturnValue({
                    params: {},
                    getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                    getDescription: vi.fn().mockReturnValue(name),
                    toolLocations: vi.fn().mockReturnValue([]),
                    execute: vi.fn().mockResolvedValue(
                      name === 'update_goal'
                        ? {
                            llmContent: '{"proposalRecorded":true}',
                            returnDisplay: 'Proposal queued for verification',
                            ...(updateGoalTerminates
                              ? { terminateTurn: true }
                              : {}),
                          }
                        : { llmContent: 'ok', returnDisplay: 'ok' },
                    ),
                  }),
                },
          );
        };

        const streamCalling = (...calls: Array<{ id: string; name: string }>) =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: calls.map((call) => ({ ...call, args: {} })),
              },
            },
          ]);

        it.each([false, true])(
          'ends a Goal turn without another model request (recording fails: %s)',
          async (recordingFails) => {
            // The proposal only reaches the verifier at a turn boundary, so a
            // continuation that keeps the turn alive parks it indefinitely:
            // the objective is already met, and the runtime refuses every
            // later proposal for the same turn.
            const permit: core.GoalTurnPermit = {
              goalId: 'goal-1',
              revision: 1,
              turnId: 'turn-terminating-tool',
            };
            const turnKey = 'goal-runtime:turn-terminating-tool';
            mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
            mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
              key === turnKey ? permit : undefined,
            );
            agentTelemetry.getActiveInteractionSpan.mockReturnValue(
              agentTelemetry.span,
            );
            mockToolsWithTerminatingUpdateGoal();
            if (recordingFails) {
              let writeFailed = false;
              mockChatRecordingService.recordGoalTurnEnd.mockImplementation(
                async () => {
                  writeFailed = true;
                  throw new Error('writer failed');
                },
              );
              mockGoalRuntime.finishTurn.mockImplementation(async () => {
                if (writeFailed) throw new Error('writer failed');
              });
            }
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(
                streamCalling({ id: 'call-update', name: 'update_goal' }),
              )
              .mockResolvedValue(createEmptyStream());

            expect(boundGoalHost).toBeDefined();
            await boundGoalHost!.startGoalTurn({
              permit,
              continuationContext: 'write a poem',
            });

            await vi.waitFor(() => {
              expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
            });
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
            // Settled as a completed iteration, not paused as a failure.
            expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
            expect(mockGoalRuntime.releaseTurn).not.toHaveBeenCalled();
            // The turn ends, but its own tool response still has to reach the
            // transcript, or the next request carries a call with no result.
            expect(mockChat.addHistory).toHaveBeenCalledWith({
              role: 'user',
              parts: expect.arrayContaining([
                expect.objectContaining({
                  functionResponse: expect.objectContaining({
                    id: 'call-update',
                  }) as unknown,
                }),
              ]) as unknown,
            });
            expect(mockClient.extNotification).toHaveBeenCalledWith(
              '_qwencode/end_turn',
              expect.objectContaining({ reason: 'end_turn', source: 'goal' }),
            );
            expect(
              agentTelemetry.captures[0]?.writeToSpan,
            ).toHaveBeenCalledWith(agentTelemetry.span);
            expect(
              mockChatRecordingService.recordGoalTurnEnd,
            ).toHaveBeenCalledWith('call-update', permit);
            const history = vi
              .mocked(mockChat.addHistory)
              .mock.calls.map(([entry]) => entry);
            vi.mocked(mockChat.getHistory).mockReturnValue(history);
            expect(session.getRecoveryStatus()).toEqual({
              kind: recordingFails ? 'interrupted_prompt' : 'clean',
              canContinue: recordingFails,
            });
            expect(
              mockChatRecordingService.recordGoalRuntimeMessage,
            ).toHaveBeenCalledTimes(1);
            history.push({
              role: 'user',
              parts: [{ text: 'new unanswered request' }],
            });
            expect(session.getRecoveryStatus()).toEqual({
              kind: 'interrupted_prompt',
              canContinue: true,
            });
          },
        );

        it('does not record a clean boundary when cancellation arrives while the tool results are kept', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'cancelled-tool-end',
          };
          const turnKey = `goal-runtime:${permit.turnId}`;
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockToolsWithTerminatingUpdateGoal();
          // Cancel as the ended turn keeps its tool results.
          let cancelled: Promise<void> | undefined;
          vi.mocked(mockChat.addHistory).mockImplementation((content) => {
            if (
              !cancelled &&
              content.parts?.some(
                (part) => part.functionResponse?.id === 'call-update',
              )
            )
              cancelled = session.cancelPendingPrompt();
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            );
          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'finish the goal',
          });
          await vi.waitFor(() => expect(cancelled).toBeDefined());
          await cancelled;
          await vi.waitFor(() =>
            expect(mockClient.extNotification).toHaveBeenCalledWith(
              '_qwencode/end_turn',
              expect.objectContaining({ reason: 'cancelled', source: 'goal' }),
            ),
          );
          expect(
            mockChatRecordingService.recordGoalTurnEnd,
          ).not.toHaveBeenCalled();
          expect(mockChat.setCompletedToolCallIds).not.toHaveBeenCalled();
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
          vi.mocked(mockChat.getHistory).mockReturnValue(
            vi.mocked(mockChat.addHistory).mock.calls.map(([entry]) => entry),
          );
          expect(session.getRecoveryStatus()).toEqual({
            kind: 'interrupted_prompt',
            canContinue: true,
          });
        });

        it('does not record a clean boundary when cancellation arrives during settlement flush', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'cancelled-during-flush',
          };
          const turnKey = `goal-runtime:${permit.turnId}`;
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockToolsWithTerminatingUpdateGoal();
          const settlement = session as unknown as {
            pendingPrompt: AbortController | null;
            activeGoalTurn?: {
              controller: AbortController;
              endingToolCallId?: string;
            };
          };
          let releaseFlush: (() => void) | undefined;
          mockChatRecordingService.flush.mockImplementation(async () => {
            if (
              settlement.activeGoalTurn?.endingToolCallId &&
              !settlement.pendingPrompt
            ) {
              await new Promise<void>((resolve) => {
                releaseFlush = resolve;
              });
            }
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            );

          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'finish the goal',
          });
          await vi.waitFor(() => expect(releaseFlush).toBeDefined());
          settlement.activeGoalTurn!.controller.abort('qwen:user-cancel');
          releaseFlush!();
          await vi.waitFor(() =>
            expect(mockClient.extNotification).toHaveBeenCalledWith(
              '_qwencode/end_turn',
              expect.objectContaining({ reason: 'end_turn', source: 'goal' }),
            ),
          );
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          expect(
            mockChatRecordingService.recordGoalTurnEnd,
          ).not.toHaveBeenCalled();
          expect(mockChat.setCompletedToolCallIds).not.toHaveBeenCalled();
        });

        it('runs managed memory effects after an early Goal turn end', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-user-terminating-tool',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          mockGoalRuntime.permitForTurn.mockReturnValue(permit);
          mockToolsWithTerminatingUpdateGoal();
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'finish the goal' }],
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
          expect(
            mockLlmClient.runManagedAutoMemoryBackgroundTasks,
          ).toHaveBeenCalledExactlyOnceWith(core.SendMessageType.UserQuery, {
            skipMemoryExtraction: false,
          });
        });

        it('waits for a requested delivery final without a channel marker', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-channel-terminating-tool',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          mockGoalRuntime.permitForTurn.mockReturnValue(permit);
          mockToolsWithTerminatingUpdateGoal();
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            )
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    candidates: [
                      {
                        content: { parts: [{ text: 'final answer' }] },
                        finishReason: 'STOP',
                      },
                    ],
                  },
                },
              ]),
            );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'finish the goal' }],
            _meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'goal-channel-final',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          await vi.waitFor(() => {
            expect(mockClient.extMethod).toHaveBeenCalledWith(
              'qwen/control/channel-delivery',
              expect.objectContaining({
                deliveryId: 'goal-channel-final',
                text: 'final answer',
              }),
            );
          });
        });

        it('waits for a channel final without delivery metadata', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-channel-prompt-terminating-tool',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.beginTurn.mockReturnValue(permit);
          mockGoalRuntime.permitForTurn.mockReturnValue(permit);
          mockToolsWithTerminatingUpdateGoal();
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            )
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    candidates: [
                      {
                        content: { parts: [{ text: 'channel final' }] },
                        finishReason: 'STOP',
                      },
                    ],
                  },
                },
              ]),
            );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'finish the goal' }],
            _meta: { 'qwen.channel.prompt': true },
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                content: expect.objectContaining({ text: 'channel final' }),
              }) as unknown,
            }),
          );
        });

        it('lets loop protection override a terminating Goal tool', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-terminating-tool-loop',
          };
          const turnKey = 'goal-runtime:turn-terminating-tool-loop';
          mockConfig.getMaxToolCallsPerTurn = vi.fn().mockReturnValue(3);
          pauseGoalOnDispatch(activeGoalSnapshot);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockToolsWithTerminatingUpdateGoal(true, ['missing_tool']);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling(
                { id: 'call-update', name: 'update_goal' },
                { id: 'call-missing-1', name: 'missing_tool' },
                { id: 'call-missing-2', name: 'missing_tool' },
                { id: 'call-missing-3', name: 'missing_tool' },
              ),
            );

          expect(boundGoalHost).toBeDefined();
          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'write a poem',
          });

          await vi.waitFor(() => {
            expect(mockClient.extNotification).toHaveBeenCalledWith(
              '_qwencode/end_turn',
              expect.objectContaining({ source: 'goal' }),
            );
          });
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          // The cap stops the response before the terminating tool runs, so
          // the tool does not end the turn and the Goal pauses.
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledExactlyOnceWith({
            action: 'pause',
            expectedGoalId: permit.goalId,
            expectedRevision: permit.revision,
            reason: goalPauseReasonForFailure('loop detected'),
          });
          expect(
            mockChatRecordingService.recordGoalTurnEnd,
          ).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordToolResult,
          ).not.toHaveBeenCalled();
        });

        it('keeps a Goal turn running when no tool asked to end it', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-open-proposal',
          };
          const turnKey = 'goal-runtime:turn-open-proposal';
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockToolsWithTerminatingUpdateGoal(false);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            )
            .mockResolvedValue(createEmptyStream());

          expect(boundGoalHost).toBeDefined();
          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'write a poem',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          });
          // An audit-only proposal keeps the turn going: the model is meant
          // to carry on until it stops on its own.
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });

        it('ends a Goal turn on the last call of a multi-call batch', async () => {
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-terminating-batch',
          };
          const turnKey = 'goal-runtime:turn-terminating-batch';
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockToolsWithTerminatingUpdateGoal();
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling(
                { id: 'call-read', name: 'read_file' },
                { id: 'call-update', name: 'update_goal' },
              ),
            )
            .mockResolvedValue(createEmptyStream());

          expect(boundGoalHost).toBeDefined();
          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'write a poem',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          });
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          // Every call in the batch keeps its response, not just the one
          // that ended the turn: a preserved batch missing a response
          // leaves the transcript unusable for the next request.
          const preserved = vi
            .mocked(mockChat.addHistory)
            .mock.calls.map(([message]) => message)
            .find((message) =>
              (message as Content)?.parts?.some(
                (part) =>
                  (part as { functionResponse?: { id?: string } })
                    .functionResponse?.id === 'call-update',
              ),
            ) as Content;
          expect(preserved).toBeDefined();
          expect(
            preserved.parts?.map(
              (part) =>
                (part as { functionResponse?: { id?: string } })
                  .functionResponse?.id,
            ),
          ).toEqual(expect.arrayContaining(['call-read', 'call-update']));
        });

        it('ends a Goal turn from inside a Stop hook continuation', async () => {
          // A blocking Stop hook runs its continuation on a second loop that
          // executes tools of its own, so the Goal tools are reachable from
          // there too -- and a turn parked there is parked just as hard.
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 1,
            turnId: 'turn-stop-hook',
          };
          const turnKey = 'goal-runtime:turn-stop-hook';
          mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
          mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
            key === turnKey ? permit : undefined,
          );
          mockToolsWithTerminatingUpdateGoal();
          let stopCalls = 0;
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName !== 'Stop') {
                return { success: true, output: {} };
              }
              stopCalls++;
              return stopCalls === 1
                ? {
                    success: true,
                    output: { decision: 'block', reason: 'keep going' },
                  }
                : { success: true, output: {} };
            }),
          });
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((name: string) => name === 'Stop');
          mockChat.sendMessageStream = vi
            .fn()
            // The turn itself ends quietly, which is what fires the hook.
            .mockResolvedValueOnce(createEmptyStream())
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            )
            .mockResolvedValue(createEmptyStream());

          expect(boundGoalHost).toBeDefined();
          await boundGoalHost!.startGoalTurn({
            permit,
            continuationContext: 'write a poem',
          });

          await vi.waitFor(() => {
            expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
          });
          // The turn's own request plus the hook's continuation, and no
          // third request carrying the Goal tool's result back.
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          expect(mockGoalRuntime.dispatch).not.toHaveBeenCalled();
        });

        it.each([
          {
            route: 'channel prompt',
            meta: { 'qwen.channel.prompt': true },
          },
          {
            route: 'requested delivery',
            meta: {
              'qwen.daemon.channelDelivery': {
                deliveryId: 'goal-channel-stop-hook',
                target: {
                  channelName: 'dingtalk',
                  type: 'user',
                  id: 'user-1',
                },
              },
            },
            deliveryId: 'goal-channel-stop-hook',
          },
        ])(
          'publishes a $route final after a Stop hook continuation ends a Goal turn',
          async ({ meta, deliveryId }) => {
            const permit: core.GoalTurnPermit = {
              goalId: 'goal-1',
              revision: 1,
              turnId: `turn-channel-stop-hook-${deliveryId ?? 'prompt'}`,
            };
            mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
            mockGoalRuntime.beginTurn.mockReturnValue(permit);
            mockGoalRuntime.permitForTurn.mockReturnValue(permit);
            mockToolsWithTerminatingUpdateGoal();
            let stopCalls = 0;
            mockConfig.getMessageBus = vi.fn().mockReturnValue({
              request: vi.fn().mockImplementation(async (request) => {
                if (request.eventName !== 'Stop') {
                  return { success: true, output: {} };
                }
                stopCalls++;
                return stopCalls === 1
                  ? {
                      success: true,
                      output: { decision: 'block', reason: 'keep going' },
                    }
                  : { success: true, output: {} };
              }),
            });
            mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
            mockConfig.hasHooksForEvent = vi
              .fn()
              .mockImplementation((name: string) => name === 'Stop');
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(createEmptyStream())
              .mockResolvedValueOnce(
                streamCalling({ id: 'call-update', name: 'update_goal' }),
              )
              .mockResolvedValueOnce(
                createStreamWithChunks([
                  {
                    type: core.StreamEventType.CHUNK,
                    value: {
                      candidates: [
                        {
                          content: { parts: [{ text: 'channel final' }] },
                          finishReason: 'STOP',
                        },
                      ],
                    },
                  },
                ]),
              );

            await session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'finish the goal' }],
              _meta: meta,
            });

            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
            if (deliveryId) {
              await vi.waitFor(() => {
                expect(mockClient.extMethod).toHaveBeenCalledWith(
                  'qwen/control/channel-delivery',
                  expect.objectContaining({
                    deliveryId,
                    text: 'channel final',
                  }),
                );
              });
            } else {
              expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                  update: expect.objectContaining({
                    content: expect.objectContaining({ text: 'channel final' }),
                  }) as unknown,
                }),
              );
            }
          },
        );

        it.each([
          ['before the Stop hook', false],
          ['after the Stop hook', true],
        ])(
          'ends a Goal turn from mid-turn input drained %s',
          async (_route, armAfterStopHook) => {
            pinLegacyLoop();
            session.dispose();
            (
              mockSettings as unknown as {
                merged: Record<string, unknown>;
              }
            ).merged = {
              experimental: { todoStopGuard: true },
              tools: { todoWrite: { enabled: true } },
            };
            mockConfig.getBareMode = vi.fn().mockReturnValue(false);
            mockConfig.isSafeMode = vi.fn().mockReturnValue(false);
            setTestSession(
              new Session(
                'test-session-id',
                mockConfig,
                mockClient,
                mockSettings,
              ),
            );

            const permit: core.GoalTurnPermit = {
              goalId: 'goal-1',
              revision: 1,
              turnId: `turn-mid-turn-drain-${armAfterStopHook ? 'after' : 'before'}`,
            };
            const turnKey = `goal-runtime:${permit.turnId}`;
            mockGoalRuntime.getSnapshot.mockReturnValue(activeGoalSnapshot);
            mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
              key === turnKey ? permit : undefined,
            );
            mockToolsWithTerminatingUpdateGoal();

            const internals = session as unknown as {
              todoStopGuard: {
                observeTodoWrite(
                  resultDisplay: unknown,
                  allowArm: boolean,
                ): boolean;
              };
            };
            const armGuard = () =>
              internals.todoStopGuard.observeTodoWrite(
                {
                  type: 'todo_list',
                  todos: [
                    {
                      id: 'task-1',
                      content: 'finish task',
                      status: 'pending',
                    },
                  ],
                },
                true,
              );

            if (armAfterStopHook) {
              mockConfig.getMessageBus = vi.fn().mockReturnValue({
                request: vi.fn().mockImplementation(async (request) => {
                  if (request.eventName === 'Stop') armGuard();
                  return { success: true, output: {} };
                }),
              });
              mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
              mockConfig.hasHooksForEvent = vi
                .fn()
                .mockImplementation((name: string) => name === 'Stop');
            } else {
              mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
            }

            mockClient.extMethod = vi.fn().mockImplementation(async () => ({
              messages: ['finish the goal'],
              hasQueuedPrompt: false,
            }));
            const firstStream = armAfterStopHook
              ? async () => createEmptyStream()
              : async () => {
                  armGuard();
                  return createEmptyStream();
                };
            mockChat.sendMessageStream = vi
              .fn()
              .mockImplementationOnce(firstStream)
              .mockResolvedValueOnce(
                streamCalling({ id: 'call-update', name: 'update_goal' }),
              )
              .mockRejectedValue(new Error('unexpected extra model request'));

            expect(boundGoalHost).toBeDefined();
            await boundGoalHost!.startGoalTurn({
              permit,
              continuationContext: 'write a poem',
            });

            await vi.waitFor(() => {
              expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
            });
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
            expect(mockClient.extMethod).toHaveBeenCalledWith(
              'craft/drainMidTurnQueue',
              {
                sessionId: 'test-session-id',
                todoStopGuardWatchQueuedPrompt: true,
              },
            );
          },
        );

        it('honours the flag outside a Goal turn too', async () => {
          // It was Goal-only when only `update_goal` set it. The workspace-Agent
          // closing tools set it as well now, and a hand-off makes later work in
          // the same physical turn stale for the same reason a Goal checkpoint
          // does — so `#endTurnAfterToolRun` no longer asks whether a Goal turn
          // is in flight. A flagged tool ends the turn wherever it runs; a tool
          // that does not set it keeps the ordinary loop, which the cases above
          // cover.
          mockGoalRuntime.getSnapshot.mockReturnValue({
            v: 2,
            activity: 'idle',
            goal: null,
          });
          mockToolsWithTerminatingUpdateGoal();
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              streamCalling({ id: 'call-update', name: 'update_goal' }),
            )
            .mockResolvedValue(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'go' }],
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });
      });

      it('pauses without counting a Goal turn cancelled before the model request', async () => {
        // `modelStarted` decides whether settlement records an iteration.
        // A user cancel still pauses the Goal before that point; releasing
        // the permit would mint another continuation and ignore the cancel.
        // Flagging it at the top of the turn made everything between there
        // and the send — prompt assembly, transcript writes, the abort check
        // itself — count as model work, so a cancel landing in that window
        // paused the Goal and charged it a turn it never took.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-cancelled-early',
        };
        const turnKey = 'goal-runtime:turn-cancelled-early';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        // The runtime transcript write is the last awaited step before the
        // turn reaches the model, which makes it the exact window this
        // finding is about.
        mockChatRecordingService.recordGoalRuntimeMessage.mockImplementation(
          () => {
            void session.cancelPendingPrompt();
          },
        );

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
            action: 'pause',
            expectedGoalId: permit.goalId,
            expectedRevision: permit.revision,
            reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
          });
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
        expect(mockGoalRuntime.releaseTurn).not.toHaveBeenCalledWith(turnKey);
      });

      it('releases a pre-model Goal permit when recording its pause fails', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-close-write-failure',
        };
        const turnKey = 'goal-runtime:turn-close-write-failure';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: permit.goalId,
            revision: permit.revision,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockGoalRuntime.dispatch.mockRejectedValueOnce(
          new Error('write failed'),
        );
        let cancelClose: (() => void) | undefined;
        mockChatRecordingService.recordGoalRuntimeMessage.mockImplementation(
          () => {
            cancelClose = session.beginClose();
            void session.cancelPendingPrompt();
          },
        );

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey, {
            requeue: false,
          });
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
        cancelClose?.();
      });

      it('does not restart a failed Goal when recording its pause fails', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-provider-failure',
        };
        const turnKey = 'goal-runtime:turn-provider-failure';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: permit.goalId,
            revision: permit.revision,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi.fn().mockResolvedValue(
          (async function* () {
            yield* [];
            throw new Error('provider stream failed');
          })(),
        );
        // A failed record write latches the writer, so the turn's finish
        // fails too.
        mockGoalRuntime.dispatch.mockRejectedValue(new Error('write failed'));
        mockGoalRuntime.finishTurn.mockRejectedValue(new Error('write failed'));

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
            action: 'pause',
            expectedGoalId: permit.goalId,
            expectedRevision: permit.revision,
            reason: goalPauseReasonForFailure('provider stream failed'),
          });
        });
        expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey, {
          requeue: false,
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
      });

      it('does not restart a Goal when recording its session-token-limit pause fails', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-output-limit',
        };
        const turnKey = 'goal-runtime:turn-output-limit';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: permit.goalId,
            revision: permit.revision,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockChat.getLastPromptTokenCount = vi.fn().mockReturnValue(999);
        // A failed record write latches the writer, so the turn's finish
        // fails too.
        mockGoalRuntime.dispatch.mockRejectedValue(new Error('write failed'));
        mockGoalRuntime.finishTurn.mockRejectedValue(new Error('write failed'));

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
            action: 'pause',
            expectedGoalId: permit.goalId,
            expectedRevision: permit.revision,
            reason: GOAL_PAUSE_REASON_SESSION_TOKEN_LIMIT,
          });
        });
        expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey, {
          requeue: false,
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('does not restart a model-started Goal when recording session closure fails', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-session-close',
        };
        const turnKey = 'goal-runtime:turn-session-close';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: permit.goalId,
            revision: permit.revision,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(
            async (
              _model: string,
              request: { config: { abortSignal: AbortSignal } },
            ) =>
              (async function* () {
                if (!request.config.abortSignal.aborted) {
                  await new Promise<void>((resolve) =>
                    request.config.abortSignal.addEventListener(
                      'abort',
                      () => resolve(),
                      { once: true },
                    ),
                  );
                }
                yield* [];
              })(),
          );
        mockGoalRuntime.dispatch.mockRejectedValueOnce(
          new Error('write failed'),
        );

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        });
        const cancelClose = session.beginClose();
        await session.cancelPendingPrompt();

        await vi.waitFor(() => {
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
            action: 'pause',
            expectedGoalId: permit.goalId,
            expectedRevision: permit.revision,
            reason: GOAL_PAUSE_REASON_SESSION_DISPOSED,
          });
        });
        expect(mockGoalRuntime.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({
            reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
          }),
        );
        expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(turnKey, {
          requeue: false,
        });
        cancelClose();
      });

      it('does not claim the session closed when a started close is abandoned', async () => {
        // A close can be abandoned -- a drain timeout or a failed flush
        // releases the gate and the session keeps serving -- so the reason
        // this stop records has to stay true in that outcome too.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-close-abandoned',
        };
        const turnKey = 'goal-runtime:turn-close-abandoned';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: permit.goalId,
            revision: permit.revision,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementation(
            async (
              _model: string,
              request: { config: { abortSignal: AbortSignal } },
            ) =>
              (async function* () {
                if (!request.config.abortSignal.aborted) {
                  await new Promise<void>((resolve) =>
                    request.config.abortSignal.addEventListener(
                      'abort',
                      () => resolve(),
                      { once: true },
                    ),
                  );
                }
                yield* [];
              })(),
          );

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        });
        const cancelClose = session.beginClose();
        await session.cancelPendingPrompt();
        await vi.waitFor(() => {
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith(
            expect.objectContaining({ action: 'pause' }),
          );
        });

        // The close is abandoned; the session is serving again.
        cancelClose();
        const reopen = session.beginClose();
        reopen();

        const pauseCall = mockGoalRuntime.dispatch.mock.calls.find(
          (call) => call[0].action === 'pause',
        ) as [{ reason?: string }];
        expect(pauseCall[0].reason).toBe(GOAL_PAUSE_REASON_SESSION_DISPOSED);
        // The session did not close, so the record must not say it did.
        expect(pauseCall[0].reason).not.toMatch(/^The session closed/);
      });

      it('records session closure for a Goal turn still waiting in the queue', async () => {
        // `beginClose` stops the queue draining but leaves what is already
        // queued, so this arm settles a turn that never reached the model.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-queued-close',
        };
        const turnKey = 'goal-runtime:turn-queued-close';
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: permit.goalId,
            revision: permit.revision,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key === turnKey ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        const cancelClose = session.beginClose();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });
        await session.cancelPendingPrompt();

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        await vi.waitFor(() => {
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
            action: 'pause',
            expectedGoalId: permit.goalId,
            expectedRevision: permit.revision,
            reason: GOAL_PAUSE_REASON_SESSION_DISPOSED,
          });
        });
        expect(mockGoalRuntime.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({
            reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
          }),
        );
        cancelClose();
      });

      it('releases a claimed Goal permit when the prompt is cancelled in the claim window', async () => {
        // `claimGoalTurn` refuses an already-aborted signal, but the abort
        // can land in the microtask gap between it resolving with a permit
        // and the aborted check below it. The release there used to be
        // gated on `!goalTurn`, so on exactly that path the permit stayed
        // with a turn that returns `cancelled` without running — the runtime
        // never leaves `running` and every later Goal turn blocks on it.
        const userPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'user-turn-claimed',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'idle',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((key: string) =>
          key.startsWith('goal-user:') ? userPermit : undefined,
        );
        // Called synchronously with the freshly claimed permit — the one
        // seam that lands inside the window rather than around it.
        mockGoalRuntime.getVerifierFeedback.mockImplementation(() => {
          void session.cancelPendingPrompt();
          return undefined;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        const result = await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'user input' }],
        });

        expect(result.stopReason).toBe('cancelled');
        expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
          expect.stringMatching(/^goal-user:/),
        );
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('cleans up prompt admission when claiming a Goal permit fails', async () => {
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation(() => {
          throw new Error('goal runtime disposed');
        });
        mockGoalRuntime.releaseTurn.mockRejectedValueOnce(
          new Error('goal runtime disposed'),
        );
        const admission = new AbortController();
        const removeEventListener = vi.spyOn(
          admission.signal,
          'removeEventListener',
        );

        await expect(
          session.prompt(
            {
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'user input' }],
            },
            undefined,
            admission.signal,
          ),
        ).rejects.toThrow('goal runtime disposed');

        expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
          expect.stringMatching(/^goal-user:/),
        );
        expect(removeEventListener).toHaveBeenCalledWith(
          'abort',
          expect.any(Function),
        );
        await expect(session.cancelPendingPrompt()).rejects.toThrow(
          'Not currently generating',
        );
      });

      it('settles a completed Goal turn even when the transcript flush fails', async () => {
        // `ChatRecordingService` latches a write failure permanently — a
        // taken-over transcript lease, for one — so every later `flush()`
        // re-throws it. Letting that abort settlement leaks the runtime's
        // current permit: `activity` stays 'running', `queueContinuation`
        // never flushes, and every later prompt hangs in `claimGoalTurn`.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-flush-fails',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-flush-fails' ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        mockChatRecordingService.flush.mockRejectedValue(
          new Error('session writer lost'),
        );

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
        });
        expect(mockChatRecordingService.flush).toHaveBeenCalled();
      });

      it('releases the permit when the prompt rejects before the model starts', async () => {
        // `prompt()` can reject before reaching the try whose finally settles
        // the turn. The turn is already off `goalQueue` by then, so failing to
        // settle here would strand the runtime's permit: `activity` stays
        // 'running' forever and every later goal prompt hangs behind it.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-rejected',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-rejected' ? permit : undefined,
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValueOnce(
          new Error('Session is closing'),
        );

        expect(boundGoalHost).toBeDefined();
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
            'goal-runtime:turn-rejected',
          );
        });
        // The model never ran, so this is a release, not a completed turn.
        expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('drains a queued Goal turn after a background notification settles', async () => {
        pinLegacyLoop();
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-after-notification',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockReturnValue(permit);
        let releaseNotification!: () => void;
        const notificationGate = new Promise<void>((resolve) => {
          releaseNotification = resolve;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            (async function* () {
              await notificationGate;
              yield* [];
            })(),
          )
          .mockResolvedValueOnce(createEmptyStream());
        const notificationCallback = mockBackgroundTaskRegistry
          .setNotificationCallback.mock.calls[0]?.[0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string },
        ) => void;

        notificationCallback(
          'Background task completed.',
          'background result',
          { agentId: 'agent-1', status: 'completed' },
        );
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });
        await Promise.resolve();
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);

        releaseNotification();
        await vi.waitFor(() => {
          expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
          2,
          currentModel,
          expect.any(Object),
          expect.any(String),
          permit,
          { isSessionTurn: true, retractToolCallsOnRetry: true },
        );
      });

      it('pauses a Goal turn queued behind a cancelled notification', async () => {
        pinLegacyLoop();
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-cancelled-behind-notification',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockReturnValue(permit);
        let releaseNotification!: () => void;
        const notificationGate = new Promise<void>((resolve) => {
          releaseNotification = resolve;
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            (async function* () {
              await notificationGate;
              yield* [];
            })(),
          )
          .mockResolvedValueOnce(createEmptyStream());
        const notificationCallback = mockBackgroundTaskRegistry
          .setNotificationCallback.mock.calls[0]?.[0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string },
        ) => void;

        notificationCallback(
          'Background task completed.',
          'background result',
          { agentId: 'agent-1', status: 'completed' },
        );
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });
        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });
        await Promise.resolve();

        await session.cancelPendingPrompt();
        releaseNotification();
        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
          action: 'pause',
          expectedGoalId: permit.goalId,
          expectedRevision: permit.revision,
          reason: GOAL_PAUSE_REASON_USER_INTERRUPT,
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockGoalRuntime.finishTurn).not.toHaveBeenCalled();
      });

      it('admits an ordinary ACP prompt into the active Goal turn', async () => {
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'user-turn-1',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'idle',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.beginTurn.mockReturnValue(permit);
        mockGoalRuntime.permitForTurn.mockReturnValue(permit);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockGoalRuntime.beginTurn).toHaveBeenCalledWith(
          expect.stringMatching(/^goal-user:/),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          currentModel,
          expect.any(Object),
          expect.any(String),
          permit,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: 'test-session-id########1',
          },
        );
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          'hello',
          permit,
          undefined,
          expect.stringContaining('test-session-id########'),
          undefined,
        );
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
      });

      it('gives a new user prompt priority over an automatic Goal turn', async () => {
        session.dispose();
        const automaticPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'automatic-turn',
        };
        const userPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'user-turn',
        };
        let currentTurnKey = 'goal-runtime:automatic-turn';
        let queuedTurnKey: string | undefined;
        const listeners: Array<() => void> = [];
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.subscribe.mockImplementation((listener: () => void) => {
          listeners.push(listener);
          return () => {
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
          };
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === currentTurnKey
            ? currentTurnKey.startsWith('goal-runtime:')
              ? automaticPermit
              : userPermit
            : undefined,
        );
        mockGoalRuntime.beginTurn.mockImplementation((turnKey: string) => {
          queuedTurnKey = turnKey;
          return undefined;
        });
        mockGoalRuntime.finishTurn.mockImplementation(async (permit) => {
          if (permit.turnId === automaticPermit.turnId) {
            currentTurnKey = queuedTurnKey!;
            queuedTurnKey = undefined;
            for (const listener of [...listeners]) listener();
          }
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(
            async (_model, request: { config: { abortSignal: AbortSignal } }) =>
              (async function* () {
                if (!request.config.abortSignal.aborted) {
                  await new Promise<void>((resolve) =>
                    request.config.abortSignal.addEventListener(
                      'abort',
                      () => resolve(),
                      { once: true },
                    ),
                  );
                }
                yield* createEmptyStream();
              })(),
          )
          .mockResolvedValueOnce(createEmptyStream());
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );

        await boundGoalHost!.startGoalTurn({
          permit: automaticPermit,
          continuationContext: 'check weather',
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'user input' }],
        });

        expect(mockGoalRuntime.beginTurn).toHaveBeenCalledWith(
          expect.stringMatching(/^goal-user:/),
        );
        expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
          2,
          currentModel,
          expect.any(Object),
          expect.any(String),
          userPermit,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: 'test-session-id########2',
          },
        );
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(
          automaticPermit,
        );
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(userPermit);
      });

      it('hands off a preempted Goal turn whose stream throws on abort', async () => {
        // Same user action as the test above, but the preempted stream
        // rejects out of the model network await instead of ending cleanly --
        // which is what llmChat actually does. Where the abort lands is
        // pure timing, so both spellings have to settle the same way: a
        // handoff via finishTurn, never a pause. Pausing here would persist
        // the goal as paused and silently stop the autonomous loop.
        session.dispose();
        const automaticPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'automatic-turn',
        };
        const userPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'user-turn',
        };
        let currentTurnKey = 'goal-runtime:automatic-turn';
        let queuedTurnKey: string | undefined;
        const listeners: Array<() => void> = [];
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.subscribe.mockImplementation((listener: () => void) => {
          listeners.push(listener);
          return () => {
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
          };
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === currentTurnKey
            ? currentTurnKey.startsWith('goal-runtime:')
              ? automaticPermit
              : userPermit
            : undefined,
        );
        mockGoalRuntime.beginTurn.mockImplementation((turnKey: string) => {
          queuedTurnKey = turnKey;
          return undefined;
        });
        mockGoalRuntime.finishTurn.mockImplementation(async (permit) => {
          if (permit.turnId === automaticPermit.turnId) {
            currentTurnKey = queuedTurnKey!;
            queuedTurnKey = undefined;
            for (const listener of [...listeners]) listener();
          }
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(
            async (
              _model,
              request: { config: { abortSignal: AbortSignal } },
            ) => {
              if (!request.config.abortSignal.aborted) {
                await new Promise<void>((resolve) =>
                  request.config.abortSignal.addEventListener(
                    'abort',
                    () => resolve(),
                    { once: true },
                  ),
                );
              }
              // The one difference from the sibling test: the abort lands
              // inside the model network await, so llmChat rejects instead
              // of handing back a stream that ends cleanly.
              throw Object.assign(new Error('The operation was aborted'), {
                name: 'AbortError',
              });
            },
          )
          .mockResolvedValueOnce(createEmptyStream());
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );

        await boundGoalHost!.startGoalTurn({
          permit: automaticPermit,
          continuationContext: 'check weather',
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'user input' }],
        });

        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(
          automaticPermit,
        );
        expect(mockGoalRuntime.dispatch).not.toHaveBeenCalledWith(
          expect.objectContaining({ action: 'pause' }),
        );
      });

      it('does not strand a prompt behind a Goal continuation the drain cannot start', async () => {
        // `/goal set` activates the goal midway through its own prompt, so
        // the runtime mints a continuation while `#drainGoalQueue` is still
        // gated on that prompt. A second prompt arriving before the first
        // unwinds reserves a turn key behind the continuation's permit --
        // and the drain cannot start the continuation until this prompt
        // finishes, while this prompt cannot start until the continuation
        // gives the permit back. Neither side moves without dropping the
        // un-started continuation.
        session.dispose();
        const continuationPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'continuation-turn',
        };
        const userPermit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'user-turn',
        };
        const activeGoal = {
          goalId: 'goal-1',
          revision: 1,
          objective: 'check weather',
          status: 'active',
          evidenceCursor: { recordId: 'cursor-1' },
          turnCount: 0,
          activeTimeMs: 0,
          tokensUsed: 0,
          createdAt: 1234,
          updatedAt: 1234,
        };
        let goalActive = false;
        let currentTurnKey: string | undefined;
        let queuedTurnKey: string | undefined;
        mockGoalRuntime.getSnapshot.mockImplementation(() => ({
          v: 2,
          activity: currentTurnKey ? 'running' : 'idle',
          goal: goalActive ? activeGoal : null,
        }));
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) => {
          if (turnKey !== currentTurnKey) return undefined;
          return turnKey.startsWith('goal-runtime:')
            ? continuationPermit
            : userPermit;
        });
        mockGoalRuntime.beginTurn.mockImplementation((turnKey: string) => {
          if (!goalActive) return undefined;
          if (currentTurnKey) {
            queuedTurnKey ??= turnKey;
            return undefined;
          }
          currentTurnKey = turnKey;
          return turnKey.startsWith('goal-runtime:')
            ? continuationPermit
            : userPermit;
        });
        // Releasing promotes the waiting reservation rather than minting a
        // fresh continuation -- the runtime behaviour this fix relies on.
        mockGoalRuntime.releaseTurn.mockImplementation(
          async (turnKey: string) => {
            if (turnKey !== currentTurnKey) return false;
            currentTurnKey = queuedTurnKey;
            queuedTurnKey = undefined;
            return true;
          },
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(
            async (_model, request: { config: { abortSignal: AbortSignal } }) =>
              (async function* () {
                if (!request.config.abortSignal.aborted) {
                  await new Promise<void>((resolve) =>
                    request.config.abortSignal.addEventListener(
                      'abort',
                      () => resolve(),
                      { once: true },
                    ),
                  );
                }
                yield* createEmptyStream();
              })(),
          )
          .mockResolvedValueOnce(createEmptyStream());
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );

        const activating = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'set a goal to check weather' }],
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        });

        // The dispatch commits mid-prompt: the goal goes active and the
        // runtime hands the session a continuation it cannot drain yet.
        goalActive = true;
        currentTurnKey = 'goal-runtime:continuation-turn';
        await boundGoalHost!.startGoalTurn({
          permit: continuationPermit,
          continuationContext: 'check weather',
        });
        await Promise.resolve();
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);

        const second = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'user input' }],
        });
        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });
        await Promise.all([activating, second]);

        expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
          'goal-runtime:continuation-turn',
        );
        expect(mockChat.sendMessageStream).toHaveBeenNthCalledWith(
          2,
          currentModel,
          expect.any(Object),
          expect.any(String),
          userPermit,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: 'test-session-id########2',
          },
        );
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(userPermit);
      });

      it('releases a Goal turn whose settlement cannot be persisted', async () => {
        // `ChatRecordingService` latches a write failure permanently, so the
        // journal writes inside `finishTurn` re-throw it forever. Letting
        // that escape would leave the runtime's permit set and `running`, so
        // no continuation is ever scheduled again and every later prompt
        // hangs in `claimGoalTurn`.
        const permit: core.GoalTurnPermit = {
          goalId: 'goal-1',
          revision: 1,
          turnId: 'turn-latched',
        };
        mockGoalRuntime.getSnapshot.mockReturnValue({
          v: 2,
          activity: 'running',
          goal: {
            goalId: 'goal-1',
            revision: 1,
            objective: 'check weather',
            status: 'active',
            evidenceCursor: { recordId: 'cursor-1' },
            turnCount: 0,
            activeTimeMs: 0,
            tokensUsed: 0,
            createdAt: 1234,
            updatedAt: 1234,
          },
        });
        mockGoalRuntime.permitForTurn.mockImplementation((turnKey: string) =>
          turnKey === 'goal-runtime:turn-latched' ? permit : undefined,
        );
        mockGoalRuntime.finishTurn.mockRejectedValue(
          new Error('transcript write failed'),
        );
        mockGoalRuntime.dispatch.mockRejectedValue(
          new Error('transcript write failed'),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await boundGoalHost!.startGoalTurn({
          permit,
          continuationContext: 'check weather',
        });

        await vi.waitFor(() => {
          // The failed finish fails the turn, and a turn meant to pause is
          // not requeued.
          expect(mockGoalRuntime.releaseTurn).toHaveBeenCalledWith(
            'goal-runtime:turn-latched',
            { requeue: false },
          );
        });
        expect(mockGoalRuntime.finishTurn).toHaveBeenCalledWith(permit);
      });
    });
  });
});
