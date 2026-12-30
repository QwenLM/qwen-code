/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  deleteWorkflowSnapshotSpy,
  listWorkflowSnapshotsSpy,
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockMemoryManager,
  mockBackgroundTaskRegistry,
  mockToolRegistry,
  mockWorkflowRunRegistry,
  firstSentMessage,
  textParts,
  channelWorkflowOrigin,
  setTestSession,
  sharedLlmClient,
  routeClientMemoryToMocks,
} from './__tests__/session-test-fixture.js';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from './Session.js';

import type { Content, Part } from '@google/genai';

import {
  ApprovalMode,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import type { PromptRequest } from '@agentclientprotocol/sdk';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('Session', () => {
  setupSessionTests();

  describe('managed auto-memory', () => {
    beforeEach(routeClientMemoryToMocks);

    it('recalls before the initial send and schedules background work after a successful turn', async () => {
      const clientCapture = vi.spyOn(
        sharedLlmClient(),
        'captureCacheSafeParams',
      );
      const memoryPrompt = '<system-reminder>remember this</system-reminder>';
      const finalHistory: Content[] = [
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'model', parts: [{ text: 'response' }] },
      ];
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce({
        prompt: memoryPrompt,
        selectedDocs: [],
        strategy: 'heuristic',
      });
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue(finalHistory);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(mockLlmClient.beginManagedAutoMemoryRecall).toHaveBeenCalledWith(
        'hello',
        expect.any(AbortSignal),
      );
      expect(
        mockMemoryManager.resetExhaustedBodyRefsForCurrentTurn,
      ).toHaveBeenCalledOnce();
      expect(textParts(firstSentMessage())).toEqual([memoryPrompt, 'hello']);
      expect(mockMemoryManager.scheduleMetadataMigration).toHaveBeenCalledTimes(
        2,
      );
      expect(mockMemoryManager.scheduleMetadataMigration).toHaveBeenCalledWith({
        projectRoot: '/repo',
        scope: 'project',
        config: mockConfig,
      });
      expect(mockMemoryManager.scheduleMetadataMigration).toHaveBeenCalledWith({
        projectRoot: '/repo',
        scope: 'user',
        config: mockConfig,
      });

      // The client captures before it schedules the extraction (pinned
      // below), and the session again at the turn boundary that feeds the
      // follow-up suggestion.
      expect(clientCapture).toHaveBeenCalledOnce();
      expect(clientCapture.mock.invocationCallOrder[0]).toBeLessThan(
        mockMemoryManager.scheduleExtract.mock.invocationCallOrder[0]!,
      );
      expect(mockLlmClient.captureCacheSafeParams).toHaveBeenCalledOnce();
      expect(mockMemoryManager.scheduleExtract).toHaveBeenCalledWith({
        projectRoot: '/repo',
        sessionId: 'test-session-id',
        history: finalHistory,
        config: mockConfig,
      });
      expect(mockMemoryManager.scheduleExtract).toHaveBeenCalledOnce();
      expect(mockMemoryManager.scheduleDream).toHaveBeenCalledWith({
        projectRoot: '/repo',
        sessionId: 'test-session-id',
        config: mockConfig,
      });
      expect(mockMemoryManager.scheduleDream).toHaveBeenCalledOnce();
      // The client ran the turn's memory tasks; the session leaves them to it.
      expect(
        mockLlmClient.runManagedAutoMemoryBackgroundTasks,
      ).not.toHaveBeenCalled();
      expect(
        mockLlmClient.finishManagedAutoMemoryRecall,
      ).toHaveBeenCalledOnce();
    });

    it("schedules no extraction or Dream after a channel's turn", async () => {
      vi.mocked(mockChat.getHistoryShallow).mockReturnValue([
        { role: 'user', parts: [{ text: 'a comment' }] },
        { role: 'model', parts: [{ text: 'response' }] },
      ]);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'a comment' }],
          _meta: { [CHANNEL_PROMPT_META_KEY]: true },
        }),
      ).resolves.toEqual({ stopReason: 'end_turn' });

      expect(mockMemoryManager.scheduleExtract).not.toHaveBeenCalled();
      expect(mockMemoryManager.scheduleDream).not.toHaveBeenCalled();
      // The metadata migration reads no turn: it still runs.
      expect(mockMemoryManager.scheduleMetadataMigration).toHaveBeenCalledTimes(
        2,
      );
      // Recall still serves the reply.
      expect(mockLlmClient.beginManagedAutoMemoryRecall).toHaveBeenCalledWith(
        'a comment',
        expect.any(AbortSignal),
      );
    });

    it('drives the prepared recall-mode transition before the per-turn reset on a fresh user turn', async () => {
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValue(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(
        mockLlmClient.activatePreparedMemoryRecallTransition,
      ).toHaveBeenCalledOnce();
      const activationOrder =
        mockLlmClient.activatePreparedMemoryRecallTransition.mock
          .invocationCallOrder[0]!;
      expect(activationOrder).toBeLessThan(
        mockMemoryManager.resetExhaustedBodyRefsForCurrentTurn.mock
          .invocationCallOrder[0]!,
      );
      expect(activationOrder).toBeLessThan(
        mockLlmClient.beginManagedAutoMemoryRecall.mock.invocationCallOrder[0]!,
      );
    });

    it('delivers refined recall after tool responses and records the completed tool', async () => {
      const memoryPrompt = '<system-reminder>refined memory</system-reminder>';
      mockLlmClient.consumeManagedAutoMemoryRecall
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          prompt: memoryPrompt,
          selectedDocs: [],
          strategy: 'model',
        });
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'file contents',
        returnDisplay: 'file contents',
      });
      mockToolRegistry.getTool.mockReturnValue({
        name: 'read_file',
        kind: core.Kind.Read,
        build: vi.fn().mockReturnValue({
          params: { path: '/tmp/test.txt' },
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Read file'),
          toolLocations: vi.fn().mockReturnValue([]),
          execute,
        }),
      });
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'call-1',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'read file' }],
      });

      const followUpRequest = vi.mocked(mockChat.sendMessageStream).mock
        .calls[1]?.[1] as { message: Part[] };
      const followUp = followUpRequest.message;
      expect(followUp[0]?.functionResponse).toBeDefined();
      expect(textParts(followUp)).toEqual([memoryPrompt]);
      expect(
        mockLlmClient.consumeManagedAutoMemoryRecall,
      ).toHaveBeenNthCalledWith(2, 'tool_result');
      expect(mockLlmClient.recordCompletedToolCall).toHaveBeenCalledWith(
        'read_file',
        { path: '/tmp/test.txt' },
      );
      expect(
        mockMemoryManager.resetExhaustedBodyRefsForCurrentTurn,
      ).toHaveBeenCalledOnce();
    });

    it('does not run managed memory for retries or failed turns', async () => {
      const clientCapture = vi.spyOn(
        sharedLlmClient(),
        'captureCacheSafeParams',
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'retry' }],
        retry: true,
      } as PromptRequest);

      expect(mockLlmClient.beginManagedAutoMemoryRecall).not.toHaveBeenCalled();
      expect(
        mockMemoryManager.resetExhaustedBodyRefsForCurrentTurn,
      ).not.toHaveBeenCalled();
      expect(mockMemoryManager.scheduleExtract).not.toHaveBeenCalled();
      expect(mockMemoryManager.scheduleDream).not.toHaveBeenCalled();
      // A retry skips managed auto-memory, but the turn still ends `end_turn`,
      // so the follow-up suggestion fires and reads the process-global
      // cache-safe slot. The client refreshes it when the retry's response
      // ends, and the session again at the turn boundary, so the suggestion
      // never reads a transcript missing this turn.
      expect(clientCapture).toHaveBeenCalledOnce();
      expect(mockLlmClient.captureCacheSafeParams).toHaveBeenCalledOnce();

      mockChat.sendMessageStream = vi
        .fn()
        .mockRejectedValueOnce(new Error('provider failed'));
      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'new request' }],
        }),
      ).rejects.toThrow('provider failed');

      expect(mockLlmClient.beginManagedAutoMemoryRecall).toHaveBeenCalledOnce();
      expect(mockMemoryManager.scheduleExtract).not.toHaveBeenCalled();
      expect(mockMemoryManager.scheduleDream).not.toHaveBeenCalled();
      // A failed turn never reaches the success path, so it must not publish
      // its partial transcript as cache-safe.
      expect(mockLlmClient.captureCacheSafeParams).toHaveBeenCalledOnce();
      expect(clientCapture).toHaveBeenCalledOnce();
      expect(
        mockLlmClient.finishManagedAutoMemoryRecall,
      ).toHaveBeenCalledOnce();
    });

    it('commits delivery after the final response attempt completes', async () => {
      const delivery = {
        prompt: '<system-reminder>tree</system-reminder>',
        selectedDocs: [],
        strategy: 'heuristic',
        deliveredTreeRevision: 'tree-v1',
      };
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce(
        delivery,
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        (async function* () {
          yield { type: core.StreamEventType.RETRY } as const;
          expect(
            mockLlmClient.commitManagedAutoMemoryRecallDelivery,
          ).not.toHaveBeenCalled();
          yield {
            type: core.StreamEventType.CHUNK,
            value: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
          } as const;
          expect(
            mockLlmClient.commitManagedAutoMemoryRecallDelivery,
          ).not.toHaveBeenCalled();
        })(),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledOnce();
      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledWith(delivery);
      expect(
        mockLlmClient.discardManagedAutoMemoryRecallDelivery,
      ).not.toHaveBeenCalled();
    });

    it('commits delivery when the user cancels after a response chunk', async () => {
      const delivery = {
        prompt: '<system-reminder>tree</system-reminder>',
        selectedDocs: [],
        strategy: 'heuristic',
        deliveredTreeRevision: 'tree-v1',
      };
      let firstChunkConsumed!: () => void;
      const consumed = new Promise<void>((resolve) => {
        firstChunkConsumed = resolve;
      });
      let releaseStream!: () => void;
      const streamGate = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce(
        delivery,
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [{ content: { parts: [{ text: 'partial' }] } }],
            },
          } as const;
          firstChunkConsumed();
          await streamGate;
          yield {
            type: core.StreamEventType.CHUNK,
            value: { text: 'ignored' },
          } as const;
        })(),
      );

      const prompt = session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });
      await consumed;
      await session.cancelPendingPrompt();
      releaseStream();

      await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledWith(delivery);
      expect(
        mockLlmClient.discardManagedAutoMemoryRecallDelivery,
      ).not.toHaveBeenCalled();
    });

    it('resets managed-memory delivery state after stream compression', async () => {
      const delivery = {
        prompt: '<system-reminder>tree</system-reminder>',
        selectedDocs: [],
        strategy: 'heuristic',
        deliveredTreeRevision: 'tree-v1',
      };
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce(
        delivery,
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        (async function* () {
          yield {
            type: core.StreamEventType.COMPRESSED,
            info: {
              originalTokenCount: 1000,
              newTokenCount: 200,
              compressionStatus: core.CompressionStatus.COMPRESSED,
            },
          } as const;
          yield {
            type: core.StreamEventType.CHUNK,
            value: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
          } as const;
        })(),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(
        mockLlmClient.resetManagedAutoMemoryAfterCompression,
      ).toHaveBeenCalledTimes(2);
      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledWith(delivery);
    });

    it('discards delivery when the provider send fails', async () => {
      const delivery = {
        prompt: '<system-reminder>tree</system-reminder>',
        selectedDocs: [],
        strategy: 'heuristic',
        deliveredTreeRevision: 'tree-v1',
      };
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce(
        delivery,
      );
      mockChat.sendMessageStream = vi
        .fn()
        .mockRejectedValueOnce(new Error('provider failed'));

      await expect(
        session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        }),
      ).rejects.toThrow('provider failed');

      expect(
        mockLlmClient.discardManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledWith(delivery);
      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).not.toHaveBeenCalled();
    });

    it('discards delivery when the provider stream ends without a chunk', async () => {
      const delivery = {
        prompt: '<system-reminder>tree</system-reminder>',
        selectedDocs: [],
        strategy: 'heuristic',
        deliveredTreeRevision: 'tree-v1',
      };
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce(
        delivery,
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        (async function* () {
          yield { type: core.StreamEventType.RETRY } as const;
        })(),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(
        mockLlmClient.discardManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledWith(delivery);
      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).not.toHaveBeenCalled();
    });

    it('discards chunks from an attempt superseded by a retry', async () => {
      const delivery = {
        prompt: '<system-reminder>tree</system-reminder>',
        selectedDocs: [],
        strategy: 'heuristic',
        deliveredTreeRevision: 'tree-v1',
      };
      mockLlmClient.consumeManagedAutoMemoryRecall.mockResolvedValueOnce(
        delivery,
      );
      mockChat.sendMessageStream = vi.fn().mockResolvedValue(
        (async function* () {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 'discarded attempt' }] } },
              ],
            },
          } as const;
          yield { type: core.StreamEventType.RETRY } as const;
        })(),
      );

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      });

      expect(
        mockLlmClient.discardManagedAutoMemoryRecallDelivery,
      ).toHaveBeenCalledWith(delivery);
      expect(
        mockLlmClient.commitManagedAutoMemoryRecallDelivery,
      ).not.toHaveBeenCalled();
    });
  });

  it('rejects writer loss before mutating an existing ACP turn', async () => {
    const activePrompt = new AbortController();
    const abort = vi.spyOn(activePrompt, 'abort');
    (
      session as unknown as { pendingPrompt: AbortController | null }
    ).pendingPrompt = activePrompt;
    vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValueOnce(
      new core.SessionWriterLostError(),
    );

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      }),
    ).rejects.toMatchObject({
      code: -32021,
      data: { errorKind: 'session_writer_lost' },
    });
    expect(abort).not.toHaveBeenCalled();
    expect(mockChatRecordingService.recordUserMessage).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('does not let a textual recovery command bypass writer admission', async () => {
    vi.mocked(mockConfig.assertCanStartTurn).mockRejectedValueOnce(
      new core.SessionWriterLostError(),
    );

    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: '/resume missing-session' }],
      }),
    ).rejects.toMatchObject({
      code: -32021,
      data: { errorKind: 'session_writer_lost' },
    });
    expect(nonInteractiveCliCommands.handleSlashCommand).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('clears active todo context when an ordinary prompt starts', async () => {
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start different work' }],
    });

    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenCalledWith(
      'test-session-id########1',
      undefined,
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start different work' }],
      retry: true,
    } as PromptRequest);

    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenCalledWith(
      'test-session-id########2',
      'test-session-id########1',
    );
  });

  it('continues the todo work chain on an ordinary prompt while a reminder is registered', async () => {
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());
    // A registered reminder means the plan still has unfinished items
    // (todo_write deletes it on completion).
    const reminder =
      '<system-reminder>unfinished todo: delegated node</system-reminder>';
    vi.mocked(mockConfig.getActiveTodoReminder).mockReturnValue(reminder);
    // The reminder comes back only when the caller forces it, so the absence
    // assertion below is what discriminates the turn-start gate.
    vi.mocked(mockConfig.takeActiveTodoReminder).mockImplementation(
      (_promptId, force = false) => (force ? reminder : undefined),
    );
    // The foreground head still owns the session plan file, so the
    // continuation guard's owner-equality conjunct holds.
    vi.mocked(mockConfig.getActiveTodoPlanWriterOwner).mockReturnValue(
      'test-session-id########1',
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
    });

    // The first prompt has no previous chain to continue.
    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenCalledWith(
      'test-session-id########1',
      undefined,
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'how is progress going?' }],
    });

    // The follow-up turn must continue the previous chain instead of
    // discarding the plan context it asks about (#10953).
    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenLastCalledWith(
      'test-session-id########2',
      'test-session-id########1',
    );

    // Carrying the chain must not splice the plan ahead of the user's own
    // text: turn-start injection stays reserved for machine continuations
    // (core parity), and the follow-up turn is an ordinary prompt.
    const followUpCall = vi
      .mocked(mockChat.sendMessageStream)
      .mock.calls.at(-1)?.[1] as { message: Part[] };
    expect(textParts(followUpCall.message)).not.toContain(reminder);

    // Once the plan completes (todo_write deleted the reminder), the next
    // ordinary prompt must start a fresh chain — the cleared-reminder branch
    // of the continuation guard must not keep carrying the previous chain.
    vi.mocked(mockConfig.getActiveTodoReminder).mockReturnValue(undefined);
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start different work' }],
    });
    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenLastCalledWith(
      'test-session-id########3',
      undefined,
    );
  });

  it('does not continue the todo work chain when the plan was last written by a foreign owner', async () => {
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());
    // A reminder is registered, but an isolated cron/notification turn last
    // wrote the session plan under its own owner — the foreground head no
    // longer owns the authoritative plan, so the continuation guard must
    // not carry (and must not re-deliver the stale foreground snapshot).
    vi.mocked(mockConfig.getActiveTodoReminder).mockReturnValue(
      '<system-reminder>unfinished todo: delegated node</system-reminder>',
    );
    vi.mocked(mockConfig.getActiveTodoPlanWriterOwner).mockReturnValue(
      'prompt-cron',
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
    });

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'how is progress going?' }],
    });

    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenLastCalledWith(
      'test-session-id########2',
      undefined,
    );
  });

  it.each([
    ['agent', 'success'],
    ['task', 'success'],
    [core.ToolNames.TOOL_CALL, 'success'],
    [core.ToolNames.TOOL_CALL, 'validation_error'],
  ] as const)(
    'accounts for delegated work when a %s tool result returns (%s)',
    async (agentToolName, outcome) => {
      const notStarted = outcome === 'validation_error';
      const reminder =
        '<system-reminder>unfinished todo: follow up on the delegated node</system-reminder>';
      // Mimic the real budget: nothing is due under the ordinary cadence
      // (the delegation consumed the only tool turn), only forcing delivers.
      vi.mocked(mockConfig.takeActiveTodoReminder).mockImplementation(
        (_promptId: string, force = false) => (force ? reminder : undefined),
      );
      const execute = vi.fn().mockResolvedValue({
        llmContent: 'agent done',
        returnDisplay: 'agent done',
      });
      const agentTool = {
        name:
          agentToolName === core.ToolNames.TOOL_CALL
            ? core.ToolNames.AGENT
            : agentToolName,
        kind: core.Kind.Execute,
        displayName: 'Agent',
        description: 'Delegates work to a subagent',
        // The schema-review gate fingerprints name + parametersJsonSchema.
        schema: {
          name: 'Agent',
          parametersJsonSchema: { type: 'object', properties: {} },
        },
        build: vi.fn().mockReturnValue({
          params: {},
          execute,
          getDefaultPermission: vi.fn().mockResolvedValue('allow'),
          getDescription: vi.fn().mockReturnValue('Agent'),
          toolLocations: vi.fn().mockReturnValue([]),
        }),
        canUpdateOutput: false,
        isOutputMarkdown: true,
      };
      if (outcome === 'validation_error') {
        agentTool.build.mockImplementation(() => {
          throw new Error('invalid delegation arguments');
        });
      }
      mockToolRegistry.getTool.mockReturnValue(agentTool);
      const agentCall = {
        id: 'call-agent-1',
        name: agentToolName,
        args:
          agentToolName === core.ToolNames.TOOL_CALL
            ? { name: core.ToolNames.AGENT, arguments: {} }
            : {},
      };
      if (agentToolName === core.ToolNames.TOOL_CALL) {
        const { ToolCallTool } = await import(
          '@qwen-code/qwen-code-core/tools/tool-call.js'
        );
        const bridge = new ToolCallTool();
        const findTool = (name: string) =>
          name === core.ToolNames.TOOL_CALL
            ? bridge
            : name === core.ToolNames.TOOL_SEARCH
              ? { name }
              : name === core.ToolNames.AGENT
                ? agentTool
                : undefined;
        mockToolRegistry.getTool.mockImplementation(findTool);
        mockToolRegistry.ensureTool.mockImplementation(async (name: string) =>
          findTool(name),
        );
        mockToolRegistry.isDeferredAndHidden.mockReturnValue(true);
        // The production registry always defines the schema-review gate;
        // wire it so this arm exercises the gate instead of resolving
        // unconditionally — the recorded review matches the live tool.
        mockToolRegistry.getReviewedDeclaration = vi.fn((name: string) => {
          const tool = findTool(name);
          return tool && 'build' in tool
            ? core.deferredDeclarationFingerprint(tool as never)
            : undefined;
        });
        // The chat records the model's call once its response streamed; the
        // client finds there which tool a tool_call result ran.
        vi.mocked(mockChat.getHistory).mockImplementation(() =>
          vi.mocked(mockChat.sendMessageStream).mock.calls.length > 0
            ? [{ role: 'model', parts: [{ functionCall: agentCall }] }]
            : [],
        );
      }
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
      mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
      mockChat.sendMessageStream = vi
        .fn()
        .mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: { functionCalls: [agentCall] },
            },
          ]),
        )
        .mockResolvedValueOnce(createEmptyStream());

      await session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'delegate the work' }],
      });

      expect(execute).toHaveBeenCalledTimes(notStarted ? 0 : 1);
      if (notStarted) {
        expect(mockConfig.takeActiveTodoReminder).not.toHaveBeenCalledWith(
          'test-session-id########1',
          true,
        );
      } else {
        expect(mockConfig.takeActiveTodoReminder).toHaveBeenCalledWith(
          'test-session-id########1',
          true,
        );
      }
      const toolResultCall = vi
        .mocked(mockChat.sendMessageStream)
        .mock.calls.at(-1)?.[1] as { message: Part[] };
      if (notStarted) {
        expect(textParts(toolResultCall.message)).not.toContain(reminder);
      } else {
        expect(textParts(toolResultCall.message)).toContain(reminder);
      }
      if (outcome === 'validation_error') {
        expect(toolResultCall.message[0]?.functionResponse?.response).toEqual({
          error: `${core.DEFERRED_TOOL_CALL_REFUSAL_PREFIX}Deferred tool "${core.ToolNames.AGENT}" (called through tool_call) rejected the arguments: invalid delegation arguments. Pass arguments matching the schema returned by tool_search for "${core.ToolNames.AGENT}".`,
        });
      }
    },
  );

  it('includes active Todo context on the first retry request', async () => {
    const reminder =
      '<system-reminder>unfinished todo: run tests</system-reminder>';
    // Return the reminder only when the caller forces it, so this case proves
    // the retry turn's turn-start force rather than the mock's blanket value.
    vi.mocked(mockConfig.takeActiveTodoReminder).mockImplementation(
      (_promptId, force = false) => (force ? reminder : undefined),
    );
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
    });
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
      retry: true,
    } as PromptRequest);

    const retryCall = vi
      .mocked(mockChat.sendMessageStream)
      .mock.calls.at(-1)?.[1] as {
      message: Part[];
    };
    expect(textParts(retryCall.message)).toContain(reminder);
  });

  it('continues active Todo context for related automatic turns', async () => {
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
    });
    vi.mocked(mockConfig.startAutomaticActiveTodoWorkChain).mockClear();
    const reminder =
      '<system-reminder>unfinished todo: wait for agent</system-reminder>';
    vi.mocked(mockConfig.takeActiveTodoReminder).mockReturnValue(reminder);
    const internals = session as unknown as {
      relatedAgentIds: Set<string>;
    };
    internals.relatedAgentIds.add('related-agent');
    const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
      .calls[0][0] as (
      displayText: string,
      modelText: string,
      meta: {
        agentId: string;
        status: string;
        todoWorkChainId?: string;
      },
    ) => void;

    callback('Background task completed.', '<task-notification/>', {
      agentId: 'related-agent',
      status: 'completed',
      todoWorkChainId: 'test-session-id########1',
    });

    await vi.waitFor(() =>
      expect(mockConfig.startAutomaticActiveTodoWorkChain).toHaveBeenCalledWith(
        expect.stringContaining('########notification'),
        'test-session-id########1',
      ),
    );
    await vi.waitFor(() =>
      expect(mockConfig.endAutomaticActiveTodoWorkChain).toHaveBeenCalledWith(
        expect.stringContaining('########notification'),
      ),
    );
    const notificationCall = vi
      .mocked(mockChat.sendMessageStream)
      .mock.calls.at(-1)?.[1] as { message: Part[] };
    expect(textParts(notificationCall.message)).toContain(reminder);
  });

  it('retains the Channel route during a workflow completion turn', async () => {
    const observeContext = vi.fn();
    mockWorkflowRunRegistry.get.mockReturnValue({ channelWorkflowOrigin });
    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      observeContext(
        core.getInvocationContext(),
        core.getChannelWorkflowOrigin(),
      );
      return createEmptyStream();
    });
    const callback = mockWorkflowRunRegistry.setCompletionCallback.mock
      .calls[0][0] as (
      displayText: string,
      modelText: string,
      meta: {
        runId: string;
        status: 'completed' | 'failed';
        todoWorkChainId?: string;
      },
    ) => void;

    core.runWithInvocationContext(
      {
        version: 1,
        sessionId: 'test-session-id',
        promptId: 'original-prompt',
        workflowModeWriteAllowed: true,
      },
      () =>
        callback('Workflow completed.', '<task-notification/>', {
          runId: 'wf_1234abcd',
          status: 'completed',
        }),
    );

    await vi.waitFor(() =>
      expect(mockChatRecordingService.recordNotification).toHaveBeenCalledWith(
        [{ text: '<task-notification/>' }],
        'Workflow completed.',
        expect.objectContaining({
          taskId: 'wf_1234abcd',
          status: 'completed',
          kind: 'workflow',
        }),
        undefined,
        true,
      ),
    );
    await vi.waitFor(() =>
      expect(observeContext).toHaveBeenCalledWith(
        undefined,
        channelWorkflowOrigin,
      ),
    );
  });

  it.each([
    ['a session a channel drives', true],
    ['a session no channel drives', false],
  ])(
    'blocks background workflows in an agent report turn of %s: %s',
    async (_label, servesChannel) => {
      const observeBlocked = vi.fn();
      mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
        observeBlocked(
          core.isBackgroundWorkflowBlocked(),
          core.getChannelWorkflowOrigin(),
        );
        return createEmptyStream();
      });
      (session as unknown as { servesChannel: boolean }).servesChannel =
        servesChannel;
      const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
        .calls[0][0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string },
      ) => void;

      callback('Background task completed.', '<task-notification/>', {
        agentId: 'agent-1',
        status: 'completed',
      });

      await vi.waitFor(() =>
        expect(observeBlocked).toHaveBeenCalledWith(servesChannel, undefined),
      );
    },
  );

  it('marks the session as channel-driven on a channel prompt and blocks an origin-less one', async () => {
    const observeBlocked = vi.fn();
    mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
      observeBlocked(core.isBackgroundWorkflowBlocked());
      return createEmptyStream();
    });

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'from Web Shell' }],
    });
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'from a channel, no origin' }],
      _meta: { [CHANNEL_PROMPT_META_KEY]: true },
    });
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'from a channel chat' }],
      _meta: {
        [CHANNEL_PROMPT_META_KEY]: true,
        [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: channelWorkflowOrigin,
      },
    });

    expect(observeBlocked.mock.calls).toEqual([[false], [true], [false]]);
    expect(
      (session as unknown as { servesChannel: boolean }).servesChannel,
    ).toBe(true);
  });

  it('adds terminal workflow status changes to the session history cache', () => {
    const callback = mockWorkflowRunRegistry.setStatusChangeCallback.mock
      .calls[0][0] as (entry: core.WorkflowTask) => void;
    callback({
      id: 'wf_saved',
      kind: 'workflow',
      runId: 'wf_saved',
      description: 'Review and fix',
      meta: { name: 'review-and-fix', description: 'Review and fix' },
      status: 'completed',
      startTime: 1_000,
      endTime: 2_000,
      outputFile: '',
      outputOffset: 0,
      notified: true,
      abortController: new AbortController(),
      isBackgrounded: true,
      currentPhase: null,
      phases: ['Inspect'],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 1,
      agentsCompleted: 1,
      recentLogs: [],
      events: [],
      tokensSpent: 500,
      tokenBudgetTotal: 2_000,
      perPhaseTokens: new Map(),
      pendingApprovals: [],
      script: 'return 1;',
    });

    expect(session.getWorkflowHistory()).toEqual([
      expect.objectContaining({
        runId: 'wf_saved',
        description: 'Review and fix',
        status: 'completed',
      }),
    ]);
  });

  it('keeps cached terminal workflow history when its disk write is missing', async () => {
    const callback = mockWorkflowRunRegistry.setStatusChangeCallback.mock
      .calls[0][0] as (entry: core.WorkflowTask) => void;
    callback({
      id: 'wf-unpersisted',
      kind: 'workflow',
      runId: 'wf-unpersisted',
      description: 'Unpersisted run',
      meta: null,
      status: 'completed',
      startTime: 1_000,
      endTime: 2_000,
      outputFile: '',
      outputOffset: 0,
      notified: true,
      abortController: new AbortController(),
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      recentLogs: [],
      events: [],
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: new Map(),
      pendingApprovals: [],
      script: 'return 1;',
    });
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([]);

    await session.refreshWorkflowHistory();

    expect(session.getWorkflowHistory()).toEqual([
      expect.objectContaining({ runId: 'wf-unpersisted' }),
    ]);
  });

  it('does not republish a run deleted while a refresh was still reading the disk', async () => {
    // Refresh reads the directory and then merges without a claim, while
    // deletion holds one: a delete that lands between the read and the
    // merge was overwritten by the stale listing, and the run came back
    // until the next refresh.
    session.dispose();
    const snapshot = {
      runId: 'wf_stale',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    setTestSession(
      new Session(
        'racing-session',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [snapshot],
      ),
    );
    let finishStaleRead!: (snapshots: Array<typeof snapshot>) => void;
    listWorkflowSnapshotsSpy.mockImplementationOnce(
      () =>
        new Promise<Array<typeof snapshot>>((resolve) => {
          finishStaleRead = resolve;
        }),
    );
    const staleRefresh = session.refreshWorkflowHistory();
    await vi.waitFor(() => expect(finishStaleRead).toBeDefined());

    // The delete's own refresh sees the file, then removes it.
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
    await expect(session.deleteWorkflowHistory(snapshot.runId)).resolves.toBe(
      true,
    );
    expect(session.getWorkflowHistory()).toEqual([]);

    // The read that began before the delete now completes with the
    // pre-delete listing.
    finishStaleRead([snapshot]);
    await staleRefresh;

    expect(session.getWorkflowHistory()).toEqual([]);

    // A later refresh that genuinely finds the run again (a retry reuses
    // the runId) must not be suppressed by the old deletion.
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
    await session.refreshWorkflowHistory();
    expect(session.getWorkflowHistory()).toEqual([
      expect.objectContaining({ runId: 'wf_stale' }),
    ]);
  });

  it('does not republish a run a sibling session deleted while this refresh was still reading the disk', async () => {
    // The deletion-sequence marker is per-Session, but the store and the
    // delete entrance are process-wide: session A's delete landing while
    // session B's refresh had already read the directory left nothing in
    // B to filter the stale listing, and B republished the run A's
    // client was just told was gone. The delete handler now marks the
    // deletion in every sibling, under its claim.
    session.dispose();
    const snapshot = {
      runId: 'wf_cross',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    const deleting = new Session(
      'deleting-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [snapshot],
    );
    setTestSession(
      new Session(
        'observing-session',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [snapshot],
      ),
    );
    try {
      let finishStaleRead!: (snapshots: Array<typeof snapshot>) => void;
      listWorkflowSnapshotsSpy.mockImplementationOnce(
        () =>
          new Promise<Array<typeof snapshot>>((resolve) => {
            finishStaleRead = resolve;
          }),
      );
      const staleRefresh = session.refreshWorkflowHistory();
      await vi.waitFor(() => expect(finishStaleRead).toBeDefined());

      // The deleting session's own refresh sees the file, then removes
      // it, and the handler propagates the deletion to the observer.
      listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
      await expect(
        deleting.deleteWorkflowHistory(snapshot.runId),
      ).resolves.toBe(true);
      session.noteExternalWorkflowDeletion(snapshot.runId);
      expect(session.getWorkflowHistory()).toEqual([]);

      // The observer's read that began before the delete now completes
      // with the pre-delete listing.
      finishStaleRead([snapshot]);
      await staleRefresh;

      expect(session.getWorkflowHistory()).toEqual([]);

      // A later refresh that genuinely finds the run again (a retry
      // reuses the runId) is not suppressed by the old deletion.
      listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
      await session.refreshWorkflowHistory();
      expect(session.getWorkflowHistory()).toEqual([
        expect.objectContaining({ runId: 'wf_cross' }),
      ]);
    } finally {
      deleting.dispose();
    }
  });

  it('drops persisted workflow history deleted by another session', async () => {
    session.dispose();
    const snapshot = {
      runId: 'wf_abcd',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    const deletingSession = new Session(
      'deleting-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [snapshot],
    );
    setTestSession(
      new Session(
        'observing-session',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [snapshot],
      ),
    );
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);

    await expect(
      deletingSession.deleteWorkflowHistory(snapshot.runId),
    ).resolves.toBe(true);
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([]);

    await session.refreshWorkflowHistory();

    expect(session.getWorkflowHistory()).toEqual([]);
  });

  it('lets a newer persisted snapshot win over a stale cached one', async () => {
    const callback = mockWorkflowRunRegistry.setStatusChangeCallback.mock
      .calls[0][0] as (entry: core.WorkflowTask) => void;
    callback({
      id: 'wf_reused',
      kind: 'workflow',
      runId: 'wf_reused',
      description: 'Stale cached run',
      meta: null,
      status: 'failed',
      startTime: 1_000,
      endTime: 2_000,
      error: 'old error',
      outputFile: '',
      outputOffset: 0,
      notified: true,
      abortController: new AbortController(),
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      recentLogs: [],
      events: [],
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: new Map(),
      pendingApprovals: [],
      script: 'return 1;',
    });
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([
      {
        runId: 'wf_reused',
        meta: null,
        status: 'completed' as const,
        script: 'return 1;',
        phases: [],
        agentsDispatched: 0,
        agentsCompleted: 0,
        tokensSpent: 0,
        tokenBudgetTotal: null,
        perPhaseTokens: [],
        recentLogs: [],
        startTime: 3_000,
        endTime: 4_000,
      },
    ]);

    await session.refreshWorkflowHistory();

    // The persisted copy is the newer authoritative projection of the
    // reused runId; the stale callback cache must not shadow it.
    expect(session.getWorkflowHistory()).toEqual([
      expect.objectContaining({
        runId: 'wf_reused',
        status: 'completed',
        startTime: 3_000,
        endTime: 4_000,
      }),
    ]);
  });

  it('does not resurrect a sibling-deleted run cached through the status callback', async () => {
    session.dispose();
    const snapshot = {
      runId: 'wf_abcd',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    const deletingSession = new Session(
      'deleting-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [],
    );
    const observingSession = new Session(
      'observing-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [],
    );
    // The observing session caches the terminal run through the
    // status-change callback, exactly as it lands before the runner's
    // snapshot write.
    const callback =
      mockWorkflowRunRegistry.setStatusChangeCallback.mock.calls.at(
        -1,
      )?.[0] as (entry: core.WorkflowTask) => void;
    callback({
      id: 'wf_abcd',
      kind: 'workflow',
      runId: 'wf_abcd',
      description: 'Callback-cached run',
      meta: null,
      status: 'failed',
      startTime: 1_000,
      endTime: 2_000,
      outputFile: '',
      outputOffset: 0,
      notified: true,
      abortController: new AbortController(),
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      recentLogs: [],
      events: [],
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: new Map(),
      pendingApprovals: [],
      script: 'return 1;',
    });
    expect(observingSession.getWorkflowHistory()).toEqual([
      expect.objectContaining({ runId: 'wf_abcd' }),
    ]);
    // The runner then persists the snapshot; the registry notification
    // retires the observing session's unpersisted cache entry.
    const snapshotPersisted =
      mockWorkflowRunRegistry.setSnapshotPersistedCallback.mock.calls.at(
        -1,
      )?.[0] as ((runId: string) => void) | undefined;
    snapshotPersisted?.('wf_abcd');

    listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
    await expect(
      deletingSession.deleteWorkflowHistory(snapshot.runId),
    ).resolves.toBe(true);
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([]);

    await observingSession.refreshWorkflowHistory();

    expect(observingSession.getWorkflowHistory()).toEqual([]);
  });

  it('keeps a sibling-deleted run buried when a late status emission lands after persistence', async () => {
    // R7-5: the existing non-resurrection test fires the status callback
    // only BEFORE snapshotPersisted, so it cannot see the real ordering.
    // The registry's dispatch-drain callbacks emit on TERMINAL entries
    // with no status gate, and in-flight dispatches keep draining across
    // the snapshot write — so a terminal emission routinely lands AFTER
    // retirement, re-inserting the run as "never persisted". A sibling's
    // deletion was then undone by the next refresh: absent on disk but
    // present in the stale cache reads as a pending write. Retirement has
    // to be a latch.
    session.dispose();
    const snapshot = {
      runId: 'wf_abcd',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    const deletingSession = new Session(
      'deleting-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [],
    );
    const observingSession = new Session(
      'observing-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [],
    );
    const terminalEntry = {
      id: 'wf_abcd',
      kind: 'workflow' as const,
      runId: 'wf_abcd',
      description: 'Callback-cached run',
      meta: null,
      status: 'failed' as const,
      startTime: 1_000,
      endTime: 2_000,
      outputFile: '',
      outputOffset: 0,
      notified: true,
      abortController: new AbortController(),
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      recentLogs: [],
      events: [],
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: new Map(),
      pendingApprovals: [],
      script: 'return 1;',
    };
    const callback =
      mockWorkflowRunRegistry.setStatusChangeCallback.mock.calls.at(
        -1,
      )?.[0] as (entry: core.WorkflowTask) => void;
    const snapshotPersisted =
      mockWorkflowRunRegistry.setSnapshotPersistedCallback.mock.calls.at(
        -1,
      )?.[0] as ((runId: string) => void) | undefined;

    callback(terminalEntry);
    snapshotPersisted?.('wf_abcd');
    // A draining dispatch emits once more on the already-terminal entry,
    // after retirement. This is the ordering the bug lived in.
    callback(terminalEntry);

    listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
    await expect(
      deletingSession.deleteWorkflowHistory(snapshot.runId),
    ).resolves.toBe(true);
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([]);

    await observingSession.refreshWorkflowHistory();
    expect(observingSession.getWorkflowHistory()).toEqual([]);
  });

  it('re-remembers a run whose id is registered again after persistence', async () => {
    // The latch must not be permanent: a retry reuses the runId, so once
    // the entry goes active again its next settlement has to be cached
    // like any other, or a genuine re-run would vanish from the session's
    // projection until its own snapshot write lands.
    session.dispose();
    const observingSession = new Session(
      'observing-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [],
    );
    const base = {
      id: 'wf_relive',
      kind: 'workflow' as const,
      runId: 'wf_relive',
      description: 'Re-run',
      meta: null,
      startTime: 1_000,
      outputFile: '',
      outputOffset: 0,
      notified: true,
      abortController: new AbortController(),
      isBackgrounded: true,
      currentPhase: null,
      phases: [],
      phaseVisits: [],
      currentPhaseVisitId: null,
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      recentLogs: [],
      events: [],
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: new Map(),
      pendingApprovals: [],
      script: 'return 1;',
    };
    const callback =
      mockWorkflowRunRegistry.setStatusChangeCallback.mock.calls.at(
        -1,
      )?.[0] as (entry: core.WorkflowTask) => void;
    const snapshotPersisted =
      mockWorkflowRunRegistry.setSnapshotPersistedCallback.mock.calls.at(
        -1,
      )?.[0] as ((runId: string) => void) | undefined;

    callback({
      ...base,
      status: 'failed',
      endTime: 2_000,
    } as core.WorkflowTask);
    snapshotPersisted?.('wf_relive');
    // The retry re-registers the same runId and runs.
    callback({
      ...base,
      status: 'running',
      endTime: undefined,
    } as core.WorkflowTask);
    // Its own settlement must be cached again.
    callback({
      ...base,
      status: 'completed',
      endTime: 3_000,
    } as core.WorkflowTask);

    expect(observingSession.getWorkflowHistory()).toEqual([
      expect.objectContaining({ runId: 'wf_relive', status: 'completed' }),
    ]);
  });

  it('deletes a run that fell out of the capped history window', async () => {
    // R7-4: `buildSessionTasksStatus` serializes every registry entry
    // unconditionally, but deletion gated on membership in the
    // MAX_RETAINED_SNAPSHOTS window, which `refreshWorkflowHistory`
    // truncates by startTime. A long run that settles after ~30 newer
    // ones started stayed listed via the registry yet fell out of the
    // window — terminal, handle-free, live in no sibling, and permanently
    // undeletable. Membership must be tested against the uncapped set.
    session.dispose();
    const target = {
      runId: 'wf_oldest',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    // 30 strictly newer snapshots fill the window ahead of the target.
    const newer = Array.from(
      { length: core.MAX_RETAINED_SNAPSHOTS },
      (_, i) => ({
        ...target,
        runId: `wf_newer${i}`,
        startTime: 10_000 + i,
        endTime: 20_000 + i,
      }),
    );
    const deletingSession = new Session(
      'deleting-session',
      mockConfig,
      mockClient,
      mockSettings,
      undefined,
      undefined,
      [],
    );
    mockWorkflowRunRegistry.get.mockReturnValue({
      runId: target.runId,
      status: 'failed',
    });
    mockWorkflowRunRegistry.removeTerminal.mockReturnValueOnce(true);
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([...newer, target]);

    await expect(
      deletingSession.deleteWorkflowHistory(target.runId),
    ).resolves.toBe(true);
    expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledWith(
      mockConfig,
      target.runId,
    );
    expect(mockWorkflowRunRegistry.removeTerminal).toHaveBeenCalledWith(
      target.runId,
    );
  });

  it('rejects history deletion while a sibling session still owns the run', async () => {
    session.dispose();
    const snapshot = {
      runId: 'wf_deadbeef',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    const siblingRegistry = {
      get: vi.fn().mockReturnValue({ runId: 'wf_deadbeef', status: 'running' }),
      getHandle: vi.fn().mockReturnValue(undefined),
    };
    const isWorkflowRunLiveInSiblingSession = (runId: string): boolean => {
      const entry = siblingRegistry.get(runId) as
        | { status: core.WorkflowStatus }
        | undefined;
      if (entry && !core.isTerminalWorkflowStatus(entry.status)) return true;
      return siblingRegistry.getHandle(runId) !== undefined;
    };
    listWorkflowSnapshotsSpy.mockResolvedValue([snapshot]);
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [snapshot],
        isWorkflowRunLiveInSiblingSession,
      ),
    );

    await expect(session.deleteWorkflowHistory(snapshot.runId)).resolves.toBe(
      false,
    );
    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();

    // Once the sibling run settles terminal, deletion proceeds.
    siblingRegistry.get.mockReturnValue({
      runId: 'wf_deadbeef',
      status: 'failed',
    });
    await expect(session.deleteWorkflowHistory(snapshot.runId)).resolves.toBe(
      true,
    );
    expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledWith(
      mockConfig,
      snapshot.runId,
    );
  });

  it('does not report a deletion whose registry entry could not be retired', async () => {
    // `removeTerminal` refuses a live or handle-held entry. Ignoring its
    // answer reported success for a run that was still registered here,
    // whose settlement then re-persisted the "deleted" history.
    session.dispose();
    const snapshot = {
      runId: 'wf_stuck',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [snapshot],
      ),
    );
    listWorkflowSnapshotsSpy.mockResolvedValue([snapshot]);
    mockWorkflowRunRegistry.get.mockReturnValue({
      runId: snapshot.runId,
      status: 'failed',
    });
    mockWorkflowRunRegistry.removeTerminal.mockReturnValueOnce(false);

    await expect(session.deleteWorkflowHistory(snapshot.runId)).resolves.toBe(
      false,
    );
    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();
    expect(session.getWorkflowHistory()).toHaveLength(1);

    mockWorkflowRunRegistry.removeTerminal.mockReturnValueOnce(true);
    await expect(session.deleteWorkflowHistory(snapshot.runId)).resolves.toBe(
      true,
    );
    expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledWith(
      mockConfig,
      snapshot.runId,
    );
  });

  it('keeps cached history on disk failure and removes it after deletion', async () => {
    session.dispose();
    const onActiveWorkChanged = vi.fn();
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        onActiveWorkChanged,
        [
          {
            runId: 'wf_abcd',
            meta: { name: 'review-and-fix', description: 'Review and fix' },
            status: 'failed',
            script: 'return 1;',
            phases: ['Inspect'],
            agentsDispatched: 1,
            agentsCompleted: 0,
            tokensSpent: 500,
            tokenBudgetTotal: 2_000,
            perPhaseTokens: [],
            recentLogs: [],
            startTime: 1_000,
            endTime: 2_000,
          },
        ],
      ),
    );
    listWorkflowSnapshotsSpy.mockResolvedValue(session.getWorkflowHistory());

    deleteWorkflowSnapshotSpy.mockResolvedValueOnce(false);
    await expect(session.deleteWorkflowHistory('wf_abcd')).resolves.toBe(false);
    expect(session.getWorkflowHistory()).toHaveLength(1);
    expect(onActiveWorkChanged).not.toHaveBeenCalled();

    await expect(session.deleteWorkflowHistory('wf_abcd')).resolves.toBe(true);

    expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledWith(
      mockConfig,
      'wf_abcd',
    );
    expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledTimes(2);
    expect(session.getWorkflowHistory()).toEqual([]);
    expect(onActiveWorkChanged).toHaveBeenCalledOnce();
  });

  it('keeps history unchanged when the requested saved run is unknown', async () => {
    await expect(session.deleteWorkflowHistory('wf_missing')).resolves.toBe(
      false,
    );

    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();
  });

  it('waits for an active run owner to finish persistence before deletion', async () => {
    session.dispose();
    const snapshot = {
      runId: 'wf_pending',
      meta: null,
      status: 'completed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    let finishPersistence: (() => void) | undefined;
    const completion = new Promise<void>((resolve) => {
      finishPersistence = resolve;
    });
    mockWorkflowRunRegistry.getHandle.mockReturnValue({ completion });
    listWorkflowSnapshotsSpy.mockResolvedValue([snapshot]);
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        undefined,
        [snapshot],
      ),
    );

    const deletion = session.deleteWorkflowHistory(snapshot.runId);
    await Promise.resolve();
    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();

    finishPersistence?.();
    await expect(deletion).resolves.toBe(true);
    expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledWith(
      mockConfig,
      snapshot.runId,
    );
  });

  it('stops deletion when a retry activates the run during refresh', async () => {
    const snapshot = {
      runId: 'wf_abcd',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    let finishRefresh!: () => void;
    listWorkflowSnapshotsSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRefresh = () => resolve([snapshot]);
        }),
    );
    mockWorkflowRunRegistry.get.mockReturnValue({ status: 'failed' });

    const deletion = session.deleteWorkflowHistory(snapshot.runId);
    await vi.waitFor(() =>
      expect(listWorkflowSnapshotsSpy).toHaveBeenCalledOnce(),
    );
    mockWorkflowRunRegistry.get.mockReturnValue({ status: 'running' });
    finishRefresh();

    await expect(deletion).resolves.toBe(false);
    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();
  });

  it('keeps deletion atomic with a direct workflow resume', async () => {
    const snapshot = {
      runId: 'wf_atomic',
      meta: null,
      status: 'failed' as const,
      script: 'return 1;',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_000,
      endTime: 2_000,
    };
    let finishDeletion: ((deleted: boolean) => void) | undefined;
    deleteWorkflowSnapshotSpy.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishDeletion = resolve;
        }),
    );
    listWorkflowSnapshotsSpy.mockResolvedValueOnce([snapshot]);
    mockWorkflowRunRegistry.get.mockReturnValue({ status: 'failed' });
    mockWorkflowRunRegistry.removeTerminal.mockReturnValueOnce(true);

    const deletion = session.deleteWorkflowHistory(snapshot.runId);
    await vi.waitFor(() =>
      expect(deleteWorkflowSnapshotSpy).toHaveBeenCalledOnce(),
    );

    const resumeAttempt = await core.tryWithWorkflowTaskMutation(
      core.getWorkflowTaskMutationKey(mockConfig, snapshot.runId),
      async () => true,
    );
    expect(resumeAttempt).toEqual({ acquired: false });

    finishDeletion?.(true);
    await expect(deletion).resolves.toBe(true);
  });

  it('rejects history deletion while the workflow is starting', async () => {
    mockWorkflowRunRegistry.get.mockReturnValue({ status: 'failed' });
    mockWorkflowRunRegistry.isStarting.mockReturnValue(true);

    await expect(session.deleteWorkflowHistory('wf_starting')).resolves.toBe(
      false,
    );

    expect(listWorkflowSnapshotsSpy).not.toHaveBeenCalled();
    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();
  });

  it('rejects history deletion while the workflow is active', async () => {
    mockWorkflowRunRegistry.get.mockReturnValue({ status: 'paused' });

    await expect(session.deleteWorkflowHistory('wf_active')).resolves.toBe(
      false,
    );

    expect(mockWorkflowRunRegistry.getHandle).not.toHaveBeenCalled();
    expect(listWorkflowSnapshotsSpy).not.toHaveBeenCalled();
    expect(deleteWorkflowSnapshotSpy).not.toHaveBeenCalled();
  });

  it('does not infer Todo ownership from Todo Stop Guard lineage', async () => {
    mockChat.sendMessageStream = vi
      .fn()
      .mockImplementation(async () => createEmptyStream());
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
    });
    vi.mocked(mockConfig.startAutomaticActiveTodoWorkChain).mockClear();
    const internals = session as unknown as {
      relatedAgentIds: Set<string>;
    };
    internals.relatedAgentIds.add('guard-related-agent');
    const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
      .calls[0][0] as (
      displayText: string,
      modelText: string,
      meta: { agentId: string; status: string },
    ) => void;

    callback('Background task completed.', '<task-notification/>', {
      agentId: 'guard-related-agent',
      status: 'completed',
    });

    await vi.waitFor(() =>
      expect(mockConfig.startAutomaticActiveTodoWorkChain).toHaveBeenCalledWith(
        expect.stringContaining('########notification'),
        undefined,
      ),
    );

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'start work' }],
      retry: true,
    } as PromptRequest);
    expect(mockConfig.startActiveTodoWorkChain).toHaveBeenLastCalledWith(
      'test-session-id########2',
      'test-session-id########1',
    );
  });

  it('holds the close gate until active turns settle', async () => {
    let resolveTurn!: () => void;
    const turnCompletion = new Promise<void>((resolve) => {
      resolveTurn = resolve;
    });
    (
      session as unknown as {
        pendingPromptCompletion: Promise<void> | null;
      }
    ).pendingPromptCompletion = turnCompletion;

    const releaseClose = session.beginClose();
    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      }),
    ).rejects.toMatchObject({ code: -32602 });
    const notificationCallback =
      mockBackgroundTaskRegistry.setNotificationCallback.mock.calls.at(
        -1,
      )?.[0] as (
        displayText: string,
        modelText: string,
        meta: { agentId: string; status: string },
      ) => void;
    notificationCallback('background done', '<background-done />', {
      agentId: 'close-gated-agent',
      status: 'completed',
    });
    await Promise.resolve();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    const internals = session as unknown as {
      notificationQueue: Array<{ taskId: string }>;
    };
    expect(internals.notificationQueue).toEqual([
      expect.objectContaining({ taskId: 'close-gated-agent' }),
    ]);

    let settled = false;
    const waiting = session.waitForActiveTurnsToSettle().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    void turnCompletion.then(() => {
      (
        session as unknown as {
          pendingPromptCompletion: Promise<void> | null;
        }
      ).pendingPromptCompletion = null;
    });
    resolveTurn();
    await waiting;
    internals.notificationQueue = [];
    releaseClose();
  });

  it('waits for a successor prompt admitted before the close gate', async () => {
    let resolveFirst!: () => void;
    const firstCompletion = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: () => void;
    const secondCompletion = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });
    const internals = session as unknown as {
      pendingPrompt: AbortController | null;
      pendingPromptCompletion: Promise<void> | null;
    };
    internals.pendingPrompt = new AbortController();
    internals.pendingPromptCompletion = firstCompletion;
    void firstCompletion.then(() => {
      internals.pendingPromptCompletion = secondCompletion;
    });
    void secondCompletion.then(() => {
      internals.pendingPromptCompletion = null;
      internals.pendingPrompt = null;
    });

    const releaseClose = session.beginClose();
    let settled = false;
    const waiting = session.waitForActiveTurnsToSettle().then(() => {
      settled = true;
    });
    resolveFirst();
    await firstCompletion;
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveSecond();
    await waiting;
    expect(settled).toBe(true);
    releaseClose();
  });

  it('yields to the event loop when completions are settled but flags remain', async () => {
    const internals = session as unknown as {
      notificationProcessing: boolean;
      notificationCompletion: Promise<void> | null;
    };
    internals.notificationProcessing = true;
    internals.notificationCompletion = Promise.resolve();

    // Clear the flag on a macrotask — only reachable if the loop yields
    // via setImmediate rather than spinning on microtasks.
    setImmediate(() => {
      internals.notificationProcessing = false;
      internals.notificationCompletion = null;
    });

    await session.waitForActiveTurnsToSettle();
  });

  it('polls rather than spins when the active turn publishes no completion', async () => {
    // `historyMutationActive` blocks `#hasActiveTurn()` without publishing a
    // completion promise, so the wait has nothing to await. Yielding on
    // `setImmediate` alone would cycle the event loop as fast as it can turn
    // and burn a core for the whole wait — on the conditional-close path that
    // is the full drain budget. Counting the yields is the observable proxy:
    // the polled wait makes none from this path.
    const releaseMutation = session.beginHistoryMutation();
    const immediateSpy = vi.spyOn(globalThis, 'setImmediate');
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      let settled = false;
      const waiting = session.waitForActiveTurnsToSettle().then(() => {
        settled = true;
      });
      // The hold is still up, so the wait must still be waiting. Without this
      // a `#hasActiveTurn()` that stopped consulting `historyMutationActive`
      // would resolve at once and both yield counts below would be vacuously
      // zero — the test would pass while pinning nothing.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settled).toBe(false);
      releaseMutation();
      await waiting;
      expect(settled).toBe(true);
      expect(immediateSpy).toHaveBeenCalledTimes(0);
      // The poll has to be a real interval, and the constant is module-local
      // so the literal has to be spelled here. A 0ms `setTimeout` still hands
      // back a macrotask, so the count above stays green while the loop
      // re-arms as fast as the event loop turns — the same spin, one level
      // down. Two re-arms is the floor: 50ms of holding at 10ms allows ~5.
      const polls = timeoutSpy.mock.calls.filter((call) => call[1] === 10);
      expect(polls.length).toBeGreaterThanOrEqual(2);
    } finally {
      immediateSpy.mockRestore();
      timeoutSpy.mockRestore();
    }
  });

  it('rejects a prompt when the close gate starts during writer admission', async () => {
    let resolveAdmission!: () => void;
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    let markAdmissionStarted!: () => void;
    const admissionStarted = new Promise<void>((resolve) => {
      markAdmissionStarted = resolve;
    });
    vi.mocked(mockConfig.assertCanStartTurn).mockImplementationOnce(
      async () => {
        markAdmissionStarted();
        await admission;
      },
    );

    const prompt = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'must not cross the close gate' }],
    });
    await admissionStarted;
    const releaseClose = session.beginClose();
    resolveAdmission();

    await expect(prompt).rejects.toMatchObject({ code: -32602 });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    releaseClose();
  });

  it('rejects a prompt while an exclusive history mutation is active', async () => {
    const releaseMutation = session.beginHistoryMutation();

    expect(session.isIdle()).toBe(false);
    expect(session.isTurnIdle()).toBe(false);
    await expect(
      session.prompt({
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'must wait for the branch' }],
      }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    releaseMutation();
    expect(session.isIdle()).toBe(true);
    expect(session.isTurnIdle()).toBe(true);
  });

  it('rejects a prompt when a history mutation begins during writer admission', async () => {
    let resolveAdmission!: () => void;
    const admission = new Promise<void>((resolve) => {
      resolveAdmission = resolve;
    });
    let markAdmissionStarted!: () => void;
    const admissionStarted = new Promise<void>((resolve) => {
      markAdmissionStarted = resolve;
    });
    vi.mocked(mockConfig.assertCanStartTurn).mockImplementationOnce(
      async () => {
        markAdmissionStarted();
        await admission;
      },
    );

    const prompt = session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'must not race the branch' }],
    });
    await admissionStarted;
    const releaseMutation = session.beginHistoryMutation();
    resolveAdmission();

    await expect(prompt).rejects.toMatchObject({ code: -32602 });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    releaseMutation();
  });

  it('does not reopen a disposed session when a close gate releases late', async () => {
    const releaseClose = session.beginClose();
    const closeGateCompletion = session.waitForCloseGateToRelease();

    expect(session.beginCloseIfAvailable()).toBeNull();
    session.dispose();
    await expect(closeGateCompletion).resolves.toBeUndefined();
    expect(() => session.beginCloseIfAvailable()).toThrow(
      'Session has been disposed',
    );
    releaseClose();

    expect(session.isIdle()).toBe(false);
    await expect(session.assertCanStartTurn()).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('cancels an admitted call without cancelling a background turn', async () => {
    let releaseAdmission!: () => void;
    const admission = new Promise<void>((resolve) => {
      releaseAdmission = resolve;
    });
    mockConfig.assertCanStartTurn = vi.fn().mockReturnValue(admission);
    const cancellation = new AbortController();

    const prompt = session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'hello' }],
      },
      undefined,
      cancellation.signal,
    );
    await vi.waitFor(() =>
      expect(mockConfig.assertCanStartTurn).toHaveBeenCalledOnce(),
    );
    cancellation.abort();
    releaseAdmission();

    await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('holds automatic work until the restored working directory is ready', async () => {
    let cwd = '/workspace';
    const starts: string[] = [];
    const scheduler = {
      hasPendingWork: false,
      enableDurable: vi.fn(async () => {
        starts.push(cwd);
      }),
      start: vi.fn(),
      stop: vi.fn(),
      list: vi.fn().mockReturnValue([]),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    session.deferAutomaticWorkUntilCwdRestore();
    session.startCronScheduler();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(scheduler.enableDurable).not.toHaveBeenCalled();
    expect(session.isTurnIdle()).toBe(false);
    expect(session.collectActiveWorkHolds()).toContainEqual({
      category: 'session',
      id: 'session:active-turn',
    });
    await expect(session.assertCanStartTurn()).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_busy' },
    });

    const releaseClose = session.beginClose();
    await expect(session.waitForActiveTurnsToSettle()).resolves.toBeUndefined();
    cwd = '/workspace/.qwen/worktrees/restored';
    releaseClose();
    session.releaseAutomaticWorkAfterCwdRestore();
    session.releaseAutomaticWorkAfterCwdRestore();

    await vi.waitFor(() =>
      expect(scheduler.enableDurable).toHaveBeenCalledOnce(),
    );
    expect(starts).toEqual(['/workspace/.qwen/worktrees/restored']);
    await expect(session.assertCanStartTurn()).resolves.toBeUndefined();
    expect(session.collectActiveWorkHolds()).not.toContainEqual({
      category: 'session',
      id: 'session:active-turn',
    });
  });

  it('does not start deferred automatic work after disposal', async () => {
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    const scheduler = {
      enableDurable: vi.fn(),
      stop: vi.fn(),
      list: vi.fn().mockReturnValue([]),
    };
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    session.deferAutomaticWorkUntilCwdRestore();
    session.dispose();
    session.releaseAutomaticWorkAfterCwdRestore();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(scheduler.enableDurable).not.toHaveBeenCalled();
  });

  it('pins durable cron startup, prompt restart, and stop to the session runtime', async () => {
    const runtimeDir = path.resolve('runtime', 'cron-session');
    const observedStarts: string[] = [];
    const observedStops: string[] = [];
    const scheduler = {
      hasPendingWork: false,
      enableDurable: vi.fn().mockImplementation(async () => {
        observedStarts.push(core.Storage.getRuntimeBaseDir());
      }),
      start: vi.fn(),
      stop: vi.fn().mockImplementation(() => {
        observedStops.push(core.Storage.getRuntimeBaseDir());
      }),
      list: vi.fn().mockReturnValue([]),
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    session.dispose();
    core.Storage.setRuntimeBaseDir(runtimeDir);
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    mockConfig.getWorkingDir = vi.fn().mockReturnValue('/logical-after-cd');
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());
    setTestSession(
      new Session('test-session-id', mockConfig, mockClient, mockSettings),
    );

    session.startCronScheduler();
    await vi.waitFor(() => expect(scheduler.enableDurable).toHaveBeenCalled());
    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'hello' }],
    });
    await vi.waitFor(() =>
      expect(scheduler.enableDurable).toHaveBeenCalledTimes(2),
    );
    session.dispose();

    expect(observedStarts).toEqual([runtimeDir, runtimeDir]);
    expect(observedStops).toEqual([runtimeDir]);
  });

  it('does not hold an idle session for the durable scheduled tasks bound to it', () => {
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue({
      disabled: false,
      list: () => [{ durable: true, boundSessionId: 'test-session-id' }],
      hasGatesInFlight: () => false,
      stop: vi.fn(),
    });

    expect(
      session.collectActiveWorkHolds({ includeScheduledTasks: true }),
    ).toEqual([]);
  });

  it('dispatches a per-run scheduled task into a fresh daemon session', async () => {
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            boundSessionId: string;
            name: string;
            prompt: string;
            cronExpr: string;
            lastFiredAt: number;
            sessionMode: 'per_run';
            modelServiceId: string;
            groupId: string;
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            boundSessionId: 'session-owner',
            name: 'Review PRs',
            prompt: 'review the next PR',
            cronExpr: '0 * * * *',
            lastFiredAt: 123,
            sessionMode: 'per_run',
            modelServiceId: 'qwen-max(openai)',
            groupId: 'group-1',
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
      sessionId: 'child-session',
    });

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        {
          prompt: expect.stringMatching(
            /^Scheduled task: Review PRs\nTask ID: task-1\nSchedule: 0 \* \* \* \*\nTriggered at: 1970-01-01T00:00:00\.123Z\nTrigger: scheduled\nSession: new chat for this run\n\nThis is a scheduled task run\. Execute the instructions below now\. Do not create or modify a schedule unless the instructions explicitly ask you to\.\n\nreview the next PR$/,
          ),
          completion: 'sent',
          name: expect.stringMatching(/^Review PRs · \d{2}-\d{2} \d{2}:\d{2}$/),
          approvalMode: 'auto',
          sourceType: 'default',
          sourceId: 'scheduled_task_run:task-1',
          model: 'qwen-max(openai)',
          groupId: 'group-1',
          callerSessionId: 'test-session-id',
        },
      );
    });
    await vi.waitFor(() => {
      expect(annotateRunSession).toHaveBeenCalledWith(
        'task-1',
        123,
        { sessionId: 'child-session' },
        'session-owner',
      );
    });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('titles a gated per-run fire’s fresh session from the task prompt, not the gate’s text', async () => {
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            prompt: string;
            taskPrompt: string;
            cronExpr: string;
            lastFiredAt: number;
            sessionMode: 'per_run';
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            prompt:
              'Summarize new PR comments\n\nGate output. The task’s gate command printed this.',
            taskPrompt: 'Summarize new PR comments',
            cronExpr: '0 * * * *',
            lastFiredAt: 123,
            sessionMode: 'per_run',
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
      sessionId: 'child-session',
    });

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        expect.objectContaining({
          prompt: expect.stringContaining('Gate output.'),
          name: expect.stringMatching(
            /^Summarize new PR comments · \d{2}-\d{2} \d{2}:\d{2}$/,
          ),
        }),
      );
    });
  });

  it.each([
    {
      name: 'no pin',
      settingsApprovalMode: undefined,
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: false,
      expected: 'auto',
    },
    {
      name: 'reload-converged default with no operator choice',
      settingsApprovalMode: undefined,
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: false,
      // A reload transition bumps the revision; it must not read as an
      // explicit operator choice (R1-5).
      revision: 1,
      expected: 'auto',
    },
    {
      name: 'plan pin',
      settingsApprovalMode: 'plan',
      effectiveMode: ApprovalMode.PLAN,
      restricted: false,
      explicitlyChosen: false,
      expected: 'plan',
    },
    {
      name: 'default pin',
      settingsApprovalMode: 'default',
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: false,
      expected: 'default',
    },
    {
      name: 'plan pin despite live yolo',
      settingsApprovalMode: 'plan',
      effectiveMode: ApprovalMode.YOLO,
      restricted: false,
      explicitlyChosen: true,
      expected: 'plan',
    },
    {
      name: 'explicit set_mode default',
      settingsApprovalMode: undefined,
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: true,
      expected: 'default',
    },
    {
      name: 'restricted',
      settingsApprovalMode: 'plan',
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: true,
      explicitlyChosen: false,
      expected: 'default',
    },
  ])(
    'dispatches a per-run scheduled task with $name → $expected',
    async ({
      settingsApprovalMode,
      effectiveMode,
      restricted,
      explicitlyChosen,
      revision,
      expected,
    }: {
      settingsApprovalMode: string | undefined;
      effectiveMode: ApprovalMode;
      restricted: boolean;
      explicitlyChosen: boolean;
      revision?: number;
      expected: string;
    }) => {
      const workspace = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-scheduled-approval-'),
      );
      fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
      if (settingsApprovalMode !== undefined) {
        fs.writeFileSync(
          path.join(workspace, '.qwen', 'settings.json'),
          JSON.stringify({ tools: { approvalMode: settingsApprovalMode } }),
        );
      }
      vi.stubEnv('QWEN_HOME', path.join(workspace, 'home'));
      mockConfig.getTargetDir = vi.fn().mockReturnValue(workspace);
      const annotateRunSession = vi.fn().mockResolvedValue(undefined);
      const scheduler = {
        hasPendingWork: true,
        enableDurable: vi.fn().mockResolvedValue(undefined),
        start: vi.fn(
          (
            callback: (job: {
              id: string;
              prompt: string;
              cronExpr: string;
              lastFiredAt: number;
              sessionMode: 'per_run';
            }) => void,
          ) => {
            callback({
              id: 'task-1',
              prompt: 'review the next PR',
              cronExpr: '0 * * * *',
              lastFiredAt: 123,
              sessionMode: 'per_run',
            });
          },
        ),
        stop: vi.fn(),
        annotateRunSession,
        getExitSummary: vi.fn().mockReturnValue(undefined),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(effectiveMode);
      mockConfig.isApprovalModeExplicitlyChosen = vi
        .fn()
        .mockReturnValue(explicitlyChosen);
      mockConfig.getApprovalModeRevision = vi
        .fn()
        .mockReturnValue(revision ?? 0);
      mockConfig.isSafeMode = vi.fn().mockReturnValue(restricted);
      mockConfig.getBareMode = vi.fn().mockReturnValue(false);
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
        sessionId: 'child-session',
      });

      try {
        session.startCronScheduler();

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            SERVE_CONTROL_EXT_METHODS.createSubSession,
            expect.objectContaining({
              approvalMode: expected,
              callerSessionId: 'test-session-id',
            }),
          );
        });
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    },
  );

  it('runs a per-run scheduled task in the task session when the daemon cannot create a fresh one', async () => {
    const recordOrder: string[] = [];
    mockChatRecordingService.recordSessionApprovalMode.mockImplementationOnce(
      async () => {
        recordOrder.push('approval');
        return true;
      },
    );
    mockChat.sendMessageStream = vi.fn(async () => {
      recordOrder.push('model');
      return createEmptyStream();
    });
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            prompt: string;
            cronExpr: string;
            lastFiredAt: number;
            sessionMode: 'per_run';
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            prompt: 'review the next PR',
            cronExpr: '0 * * * *',
            lastFiredAt: 123,
            sessionMode: 'per_run',
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    let rejectSpawn!: (error: Error) => void;
    const spawn = new Promise<never>((_, reject) => {
      rejectSpawn = reject;
    });
    vi.mocked(mockClient.extMethod).mockImplementationOnce(() => spawn);

    session.startCronScheduler();
    await vi.waitFor(() => {
      expect(mockClient.extMethod).toHaveBeenCalled();
    });
    const cancelClose = session.beginClose();
    rejectSpawn(new Error('Method not found'));

    await vi.waitFor(() => {
      expect(mockClient.extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        // Untitled task: the child is named from the task prompt, never from
        // the execution-context header.
        expect.objectContaining({
          name: expect.stringMatching(
            /^review the next PR · \d{2}-\d{2} \d{2}:\d{2}$/,
          ),
        }),
      );
    });
    // The fire is not lost: it runs here, and the run record says so.
    await vi.waitFor(() => {
      expect(annotateRunSession).toHaveBeenCalledWith(
        'task-1',
        123,
        { sessionId: 'test-session-id', dispatchFailed: true },
        null,
      );
    });
    await vi.waitFor(() => {
      expect(
        (session as unknown as { pendingCronChildren: number })
          .pendingCronChildren,
      ).toBe(0);
    });
    expect(
      session.collectActiveWorkHolds({ includeScheduledTasks: true }),
    ).toContainEqual({ category: 'session', id: 'scheduled-tasks' });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
    cancelClose();

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });
    expect(recordOrder.slice(0, 2)).toEqual(['approval', 'model']);
    expect(
      JSON.stringify(vi.mocked(mockChat.sendMessageStream).mock.calls[0]),
    ).toContain('review the next PR');
    expect(
      JSON.stringify(vi.mocked(mockChat.sendMessageStream).mock.calls[0]),
    ).not.toContain('Scheduled task:');
  });

  it('does not fall back to the task session when a routed dispatch fails', async () => {
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            prompt: string;
            cronExpr: string;
            lastFiredAt: number;
            sessionMode: 'per_run';
            groupId: string;
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            prompt: 'review the next PR',
            cronExpr: '0 * * * *',
            lastFiredAt: 123,
            sessionMode: 'per_run',
            groupId: 'group-1',
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    vi.mocked(mockClient.extMethod).mockRejectedValueOnce(
      new Error('session capacity exhausted'),
    );

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(annotateRunSession).toHaveBeenCalledWith(
        'task-1',
        123,
        { dispatchFailed: true },
        null,
      );
    });
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('restores a consumed one-shot when selected-model dispatch fails', async () => {
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const restoreConsumedOneShot = vi.fn().mockResolvedValue(true);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            boundSessionId: string;
            prompt: string;
            cronExpr: string;
            recurring: false;
            lastFiredAt: number;
            sessionMode: 'per_run';
            modelServiceId: string;
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            boundSessionId: 'session-owner',
            prompt: 'review the next PR',
            cronExpr: '0 * * * *',
            recurring: false,
            lastFiredAt: 123,
            sessionMode: 'per_run',
            modelServiceId: 'missing-model',
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      restoreConsumedOneShot,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    vi.mocked(mockClient.extMethod).mockRejectedValueOnce(
      new Error('session capacity exhausted'),
    );

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(restoreConsumedOneShot).toHaveBeenCalledWith(
        'task-1',
        'session-owner',
      );
    });
    expect(annotateRunSession).toHaveBeenCalledWith(
      'task-1',
      123,
      { dispatchFailed: true },
      'session-owner',
    );
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('does not dispatch a scheduled task with an over-long model id', async () => {
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const restoreConsumedOneShot = vi.fn().mockResolvedValue(true);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            prompt: string;
            cronExpr: string;
            recurring: false;
            lastFiredAt: number;
            sessionMode: 'per_run';
            modelServiceId: string;
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            prompt: 'review the next PR',
            cronExpr: '0 * * * *',
            recurring: false,
            lastFiredAt: 123,
            sessionMode: 'per_run',
            modelServiceId: 'm'.repeat(MAX_CRON_TASK_ROUTING_ID_LENGTH + 1),
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      restoreConsumedOneShot,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(annotateRunSession).toHaveBeenCalledWith(
        'task-1',
        123,
        { dispatchFailed: true },
        null,
      );
      expect(restoreConsumedOneShot).toHaveBeenCalledWith('task-1', null);
    });
    expect(mockClient.extMethod).not.toHaveBeenCalled();
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
  });

  it('enqueues a missed one-shot carrier instead of dispatching it headless', async () => {
    // The scheduler synthesises a carrier for a missed one-shot whose prompt is
    // the confirm-first notification ("ask the user before running it"). It
    // inherits sessionMode from the task it stands for, so a per_run task's
    // carrier must NOT be wrapped in the execute-now header and run in a fresh
    // child with nobody attached to answer the confirmation.
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn(
        (
          callback: (job: {
            id: string;
            prompt: string;
            cronExpr: string;
            lastFiredAt: number;
            sessionMode: 'per_run';
            missed: true;
          }) => void,
        ) => {
          callback({
            id: 'task-1',
            prompt:
              'Do NOT execute this prompt yet. First ask the user whether to run it now: review the next PR',
            cronExpr: '0 * * * *',
            lastFiredAt: 123,
            sessionMode: 'per_run',
            missed: true,
          });
        },
      ),
      stop: vi.fn(),
      annotateRunSession,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
    });
    expect(mockClient.extMethod).not.toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.createSubSession,
      expect.anything(),
    );
    const enqueued = JSON.stringify(
      vi.mocked(mockChat.sendMessageStream).mock.calls[0],
    );
    expect(enqueued).toContain('First ask the user whether to run it now');
    expect(enqueued).not.toContain('Execute the instructions below now');
  });

  it('attributes a slow per-run dispatch to the fire that started it', async () => {
    // processJob re-stamps the live jobs-map entry every matching minute. A
    // spawn round-trip that outlasts one interval must still annotate the run
    // record of the fire it was dispatched for, not the next one's.
    const annotateRunSession = vi.fn().mockResolvedValue(undefined);
    const job = {
      id: 'task-1',
      prompt: 'review the next PR',
      cronExpr: '* * * * *',
      lastFiredAt: 123,
      sessionMode: 'per_run' as const,
    };
    const scheduler = {
      hasPendingWork: true,
      enableDurable: vi.fn().mockResolvedValue(undefined),
      start: vi.fn((callback: (fire: typeof job) => void) => {
        callback(job);
      }),
      stop: vi.fn(),
      annotateRunSession,
      getExitSummary: vi.fn().mockReturnValue(undefined),
    };
    mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
    mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
    session.dispose();
    const activeWorkChanged = vi.fn();
    setTestSession(
      new Session(
        'test-session-id',
        mockConfig,
        mockClient,
        mockSettings,
        undefined,
        activeWorkChanged,
      ),
    );
    let releaseSpawn!: () => void;
    const spawned = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    vi.mocked(mockClient.extMethod).mockImplementationOnce(async () => {
      // The next tick lands while the spawn RPC is still in flight.
      job.lastFiredAt = 456;
      await spawned;
      return { sessionId: 'child-session' };
    });

    session.startCronScheduler();

    await vi.waitFor(() => {
      expect(mockClient.extMethod).toHaveBeenCalled();
    });
    expect(activeWorkChanged).toHaveBeenCalledTimes(1);
    expect(session.collectActiveWorkHolds()).toContainEqual({
      category: 'session',
      id: 'session:active-turn',
    });
    expect(session.isIdle()).toBe(false);
    releaseSpawn();

    await vi.waitFor(() => {
      expect(annotateRunSession).toHaveBeenCalledWith(
        'task-1',
        123,
        { sessionId: 'child-session' },
        null,
      );
    });
    await vi.waitFor(() => {
      expect(session.isIdle()).toBe(true);
    });
    expect(activeWorkChanged).toHaveBeenCalledTimes(2);
  });

  it('does not resume automatic turns until an aborted prompt settles', async () => {
    let resolvePromptCompletion!: () => void;
    const promptCompletion = new Promise<void>((resolve) => {
      resolvePromptCompletion = resolve;
    });
    (
      session as unknown as {
        pendingPromptCompletion: Promise<void> | null;
      }
    ).pendingPromptCompletion = promptCompletion;
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(createEmptyStream());

    const releaseClose = session.beginClose();
    const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
      .calls[0][0] as (
      displayText: string,
      modelText: string,
      meta: { agentId: string; status: string },
    ) => void;
    callback('Background task completed.', '<task-notification/>', {
      agentId: 'agent-1',
      status: 'completed',
    });

    releaseClose();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockChat.sendMessageStream).not.toHaveBeenCalled();

    resolvePromptCompletion();
    (
      session as unknown as {
        pendingPromptCompletion: Promise<void> | null;
      }
    ).pendingPromptCompletion = null;
    await vi.waitFor(() => {
      expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
    });
  });
});
