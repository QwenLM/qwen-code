/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setupSessionTests,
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
  mockGoalRuntime,
  mockConfirmingTool,
  firstSentMessage,
  textParts,
  agentMessageChunks,
  channelWorkflowOrigin,
  pinLegacyLoop,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { fireSessionPermissionDeniedForAutoMode } from './Session.js';

import { StreamInactivityTimeoutError } from '@qwen-code/qwen-code-core/core/stream-guards.js';
import { CANCEL_SETTLEMENT_CAP_MS } from '@qwen-code/qwen-code-core/event-bus/conversation.js';

import { ManagedRuntimeOutcomeUnknownError } from '@qwen-code/qwen-code-core/services/execution-environment.js';
import { REPETITIVE_TOOL_CALLS_HINT } from '@qwen-code/qwen-code-core/utils/errorParsing.js';

import type { FunctionCall, Part } from '@google/genai';

import {
  ApprovalMode,
  AuthType,
  GOAL_PAUSE_REASON_STOP_HOOK_CAP,
} from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import { createUserPromptSubmitContextPart } from '@qwen-code/qwen-code-core/hooks/user-prompt-submit-context.js';

import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';

import type { PromptRequest } from '@agentclientprotocol/sdk';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';

import {
  CHANNEL_PROMPT_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
} from '@qwen-code/channel-base';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('in-session cron MessageDisplay', () => {
      /** Mock scheduler that delivers exactly one in-session job through `start`. */
      function schedulerFiring(job: { prompt: string }) {
        return {
          size: 1,
          hasPendingWork: true,
          start: vi.fn((callback: (j: typeof job) => void) => callback(job)),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
      }

      it('fires MessageDisplay with cumulative text and a single is_final for an in-session cron fire', async () => {
        // The cron loop (Session.ts #executeCronPromptInner) creates its own
        // MessageDisplayDispatcher, independent of the ACP prompt path's -
        // a regression here would not be caught by the prompt-path test alone.
        const messageBus = { request: vi.fn().mockResolvedValue({}) };
        const scheduler = schedulerFiring({ prompt: 'nightly report' });
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation(
            (eventName: string) => eventName === 'MessageDisplay',
          );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    { content: { parts: [{ text: 'cron result' }] } },
                  ],
                },
              },
            ]),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        await vi.waitFor(() => {
          const finals = messageBus.request.mock.calls.filter(
            ([request]) =>
              request.eventName === 'MessageDisplay' && request.input.is_final,
          );
          expect(finals).toHaveLength(1);
        });

        const messageDisplayCalls = messageBus.request.mock.calls.filter(
          ([request]) => request.eventName === 'MessageDisplay',
        );
        const finalCall =
          messageDisplayCalls[messageDisplayCalls.length - 1][0];
        expect(finalCall.input).toMatchObject({
          displayed_text: 'cron result',
          is_final: true,
        });
      });

      it('suppresses is_final for MessageDisplay when a cron fire is cancelled mid-stream', async () => {
        let releaseCron: () => void;
        const cronGate = new Promise<void>((resolve) => {
          releaseCron = resolve;
        });
        async function* cronStream() {
          yield {
            type: core.StreamEventType.CHUNK,
            value: {
              candidates: [
                { content: { parts: [{ text: 'partial cron result' }] } },
              ],
            },
          };
          await cronGate;
        }

        const messageBus = { request: vi.fn().mockResolvedValue({}) };
        const scheduler = schedulerFiring({ prompt: 'nightly report' });
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation(
            (eventName: string) => eventName === 'MessageDisplay',
          );
        // The real chat counts a user message once the send puts it in
        // history.
        let pushes = 0;
        Object.assign(mockChat, {
          getUserContentPushCount: vi.fn(() => pushes),
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockImplementationOnce(async () => {
            pushes++;
            return createEmptyStream();
          })
          .mockImplementationOnce(async () => {
            pushes++;
            return cronStream();
          });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        // Wait for the cron fire's first streamed text rather than for a
        // mid-stream MessageDisplay flush, which is debounced (~200ms) and
        // may not be due yet by the time we cancel.
        await vi.waitFor(() =>
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'partial cron result' },
              }),
            }),
          ),
        );
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          1,
        );
        // The prompt is recorded once its send put it in history.
        expect(
          mockChatRecordingService.recordCronPrompt.mock.invocationCallOrder[0],
        ).toBeGreaterThan(
          vi.mocked(mockChat.sendMessageStream).mock.invocationCallOrder[1]!,
        );

        await session.cancelPendingPrompt();
        releaseCron!();

        expect(scheduler.stop).toHaveBeenCalled();
        expect(mockChatRecordingService.recordCronPrompt).toHaveBeenCalledTimes(
          1,
        );
        const finals = messageBus.request.mock.calls.filter(
          ([request]) =>
            request.eventName === 'MessageDisplay' && request.input.is_final,
        );
        expect(finals).toHaveLength(0);
      });
    });
    describe('hooks', () => {
      describe('PermissionDenied hook', () => {
        it('fires PermissionDenied hooks for AUTO classifier blocks', async () => {
          const hookSystem = {
            firePermissionDeniedEvent: vi.fn().mockResolvedValue(undefined),
          };
          mockConfig.getHookSystem = vi.fn().mockReturnValue(hookSystem);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          const signal = new AbortController().signal;

          await fireSessionPermissionDeniedForAutoMode(
            mockConfig,
            {
              via: 'classifier',
              shouldBlock: true,
              reason: 'dangerous shell command',
              unavailable: false,
              stage: 'fast',
              durationMs: 20,
            },
            {
              kind: 'blocked',
              errorMessage: 'blocked',
              reason: 'classifier_blocked',
            },
            core.ToolNames.SHELL,
            { command: 'rm -rf /tmp/example' },
            'auto-denied-acp',
            signal,
          );

          expect(hookSystem.firePermissionDeniedEvent).toHaveBeenCalledWith(
            core.ToolNames.SHELL,
            { command: 'rm -rf /tmp/example' },
            'auto-denied-acp',
            'classifier_blocked',
            signal,
            'auto-denied-acp',
          );
        });

        it('does not fire PermissionDenied hooks for classifier unavailability', async () => {
          const hookSystem = {
            firePermissionDeniedEvent: vi.fn().mockResolvedValue(undefined),
          };
          mockConfig.getHookSystem = vi.fn().mockReturnValue(hookSystem);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);

          await fireSessionPermissionDeniedForAutoMode(
            mockConfig,
            {
              via: 'classifier',
              shouldBlock: true,
              reason: 'classifier timeout',
              unavailable: true,
              stage: 'fast',
              durationMs: 3000,
            },
            {
              kind: 'fallback',
              reason: 'classifier_unavailable',
              message: 'Classifier unavailable.',
            },
            core.ToolNames.SHELL,
            { command: 'rm -rf /tmp/example' },
            'auto-denied-acp',
            new AbortController().signal,
          );

          expect(hookSystem.firePermissionDeniedEvent).not.toHaveBeenCalled();
        });

        it('continues AUTO block handling when PermissionDenied hook fails', async () => {
          const hookSystem = {
            firePermissionDeniedEvent: vi
              .fn()
              .mockRejectedValueOnce(new Error('hook failed')),
          };
          mockConfig.getHookSystem = vi.fn().mockReturnValue(hookSystem);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);

          await fireSessionPermissionDeniedForAutoMode(
            mockConfig,
            {
              via: 'classifier',
              shouldBlock: true,
              reason: 'dangerous shell command',
              unavailable: false,
              stage: 'fast',
              durationMs: 20,
            },
            {
              kind: 'blocked',
              errorMessage: 'blocked',
              reason: 'classifier_blocked',
            },
            core.ToolNames.SHELL,
            { command: 'rm -rf /tmp/example' },
            'auto-denied-acp',
            new AbortController().signal,
          );

          expect(hookSystem.firePermissionDeniedEvent).toHaveBeenCalled();
        });

        it('skips PermissionDenied hooks when hooks are disabled', async () => {
          const hookSystem = {
            firePermissionDeniedEvent: vi.fn().mockResolvedValue(undefined),
          };
          mockConfig.getHookSystem = vi.fn().mockReturnValue(hookSystem);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);

          await fireSessionPermissionDeniedForAutoMode(
            mockConfig,
            {
              via: 'classifier',
              shouldBlock: true,
              reason: 'dangerous shell command',
              unavailable: false,
              stage: 'fast',
              durationMs: 20,
            },
            {
              kind: 'blocked',
              errorMessage: 'blocked',
              reason: 'classifier_blocked',
            },
            core.ToolNames.SHELL,
            { command: 'rm -rf /tmp/example' },
            'auto-denied-acp',
            new AbortController().signal,
          );

          expect(hookSystem.firePermissionDeniedEvent).not.toHaveBeenCalled();
        });

        it('skips PermissionDenied hooks when AUTO outcome is not blocked', async () => {
          const hookSystem = {
            firePermissionDeniedEvent: vi.fn().mockResolvedValue(undefined),
          };
          mockConfig.getHookSystem = vi.fn().mockReturnValue(hookSystem);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);

          await fireSessionPermissionDeniedForAutoMode(
            mockConfig,
            {
              via: 'classifier',
              shouldBlock: true,
              reason: 'dangerous shell command',
              unavailable: false,
              stage: 'fast',
              durationMs: 20,
            },
            { kind: 'fallback', reason: 'safety_check' },
            core.ToolNames.SHELL,
            { command: 'rm -rf /tmp/example' },
            'auto-denied-acp',
            new AbortController().signal,
          );

          expect(hookSystem.firePermissionDeniedEvent).not.toHaveBeenCalled();
        });
      });

      describe('UserPromptSubmit hook', () => {
        it('fires UserPromptSubmit hook before sending prompt', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {},
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);

          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [{ content: { parts: [{ text: 'response' }] } }],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(messageBus.request).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'UserPromptSubmit',
              input: { prompt: 'hello' },
            }),
            expect.anything(),
          );
        });

        it.each<{
          name: string;
          prompt: PromptRequest['prompt'];
          submitted?: string;
          declared?: unknown;
          displayText?: string;
          modelPrompt?: string;
          retry?: boolean;
          metaRetry?: boolean;
          channel?: boolean;
          channelUserInitiated?: boolean;
          internal?: boolean;
        }>([
          {
            name: 'text blocks without resource bodies',
            prompt: [
              { type: 'text', text: '  check' },
              {
                type: 'resource',
                resource: {
                  uri: 'file:///notes.txt',
                  text: 'PRIVATE RESOURCE',
                },
              },
              { type: 'text', text: 'this\n' },
            ],
            submitted: '  check this\n',
            declared: '  check this\n',
          },
          {
            name: 'explicit submission overrides unrelated display text',
            prompt: [{ type: 'text', text: 'internal channel instructions' }],
            displayText: 'display label',
            submitted: 'original question',
            declared: 'original question',
          },
          {
            name: 'display projection cannot declare submission provenance',
            prompt: [{ type: 'text', text: 'internal channel instructions' }],
            displayText: 'display text without a declaration',
          },
          {
            name: 'model-only delegation excluded',
            prompt: [{ type: 'text', text: 'original question' }],
            modelPrompt:
              '<realtime_delegation>private model context</realtime_delegation>',
            submitted: 'original question',
            declared: 'original question',
          },
          { name: 'blank text', prompt: [{ type: 'text', text: ' \n ' }] },
          {
            name: 'resource-only submission',
            prompt: [
              {
                type: 'resource',
                resource: {
                  uri: 'file:///notes.txt',
                  text: 'PRIVATE RESOURCE',
                },
              },
            ],
          },
          {
            name: 'legacy retry',
            prompt: [{ type: 'text', text: 'retry question' }],
            retry: true,
            declared: 'retry question',
          },
          {
            name: 'daemon retry',
            prompt: [{ type: 'text', text: 'retry question' }],
            metaRetry: true,
            declared: 'retry question',
          },
          {
            name: 'channel turn with display projection',
            prompt: [{ type: 'text', text: 'composed channel wrapper' }],
            displayText: 'Issue assigned: broken build',
            channel: true,
            declared: 'human channel message',
          },
          {
            name: 'channel turn without display projection',
            prompt: [{ type: 'text', text: 'composed channel wrapper' }],
            channel: true,
            channelUserInitiated: true,
            declared: 'human channel message',
          },
          {
            name: 'machine dispatch without a declaration',
            prompt: [{ type: 'text', text: 'Run this scheduled task now' }],
            internal: true,
          },
          {
            name: 'empty declaration never falls back to request text',
            prompt: [{ type: 'text', text: 'internal wrapper' }],
            declared: '',
          },
          {
            name: 'blank declaration',
            prompt: [{ type: 'text', text: 'internal wrapper' }],
            declared: '  \n',
          },
          {
            name: 'invalid declaration',
            prompt: [{ type: 'text', text: 'internal wrapper' }],
            declared: { text: 'not a string' },
          },
        ])(
          'preserves submission provenance: $name',
          async ({
            prompt,
            submitted,
            declared,
            displayText,
            modelPrompt,
            retry,
            metaRetry,
            channel,
            channelUserInitiated,
            internal,
          }) => {
            const messageBus = {
              request: vi.fn().mockResolvedValue({ success: true, output: {} }),
            };
            mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
            mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
            mockConfig.hasHooksForEvent = vi
              .fn()
              .mockImplementation(
                (eventName: string) => eventName === 'UserPromptSubmit',
              );
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValue(createEmptyStream());

            await session.prompt(
              {
                sessionId: 'test-session-id',
                prompt,
                ...(retry ? { retry: true } : {}),
                _meta: {
                  ...(declared !== undefined
                    ? { 'qwen.daemon.submittedPrompt': declared }
                    : {}),
                  ...(channel ? { [CHANNEL_PROMPT_META_KEY]: true } : {}),
                  ...(channelUserInitiated
                    ? {
                        [CHANNEL_WORKFLOW_ORIGIN_META_KEY]: {
                          ...channelWorkflowOrigin,
                          userInitiated: true,
                        },
                      }
                    : {}),
                  ...(displayText !== undefined
                    ? { 'qwen.daemon.promptDisplayText': displayText }
                    : {}),
                  ...(metaRetry ? { 'qwen.daemon.retry': true } : {}),
                  ...(internal ? { 'qwen.daemon.userPrompt': false } : {}),
                },
              } as PromptRequest,
              modelPrompt === undefined
                ? undefined
                : {
                    version: 1,
                    sessionId: 'test-session-id',
                    promptId: 'daemon-prompt-id',
                  },
              undefined,
              modelPrompt,
            );

            expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
            if (
              retry ||
              metaRetry ||
              internal ||
              (channel && !channelUserInitiated)
            ) {
              expect(messageBus.request).not.toHaveBeenCalled();
              return;
            }
            expect(messageBus.request).toHaveBeenCalledWith(
              expect.objectContaining({
                eventName: 'UserPromptSubmit',
                input: {
                  prompt: prompt
                    .filter((block) => block.type === 'text')
                    .map((block) => (block.type === 'text' ? block.text : ''))
                    .join(' '),
                  ...(submitted === undefined
                    ? {}
                    : { submitted_prompt: submitted }),
                },
              }),
              expect.anything(),
            );
          },
        );

        it.each(['default', 'allowed', 'blocked'])(
          'handles command-like delegated text in the %s case',
          async (mode) => {
            const handleSlashCommand = vi.mocked(
              nonInteractiveCliCommands.handleSlashCommand,
            );
            if (mode === 'default') {
              handleSlashCommand.mockResolvedValueOnce({
                type: 'message',
                messageType: 'info',
                content: 'Already compressed.',
              });
            } else {
              mockSettings.merged.enableDelegatedPromptHooks = true;
            }
            const messageBus = {
              request: vi.fn().mockResolvedValue({
                success: true,
                output:
                  mode === 'blocked'
                    ? { decision: 'block', reason: 'declined' }
                    : {},
              }),
            };
            mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
            mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
            mockConfig.hasHooksForEvent = vi.fn(
              (event) => event === HookEventName.UserPromptSubmit,
            );
            mockChat.sendMessageStream = vi
              .fn()
              .mockResolvedValue(createEmptyStream());

            const result = await session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: '/compress' }],
              _meta: {
                'qwen.daemon.promptSource': {
                  sessionId: 'sender-session',
                  workspaceCwd: '/workspace/a',
                },
              },
            });

            if (mode === 'default') {
              expect(handleSlashCommand).toHaveBeenCalledOnce();
              expect(messageBus.request).not.toHaveBeenCalled();
              expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
              return;
            }
            expect(messageBus.request).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({
                eventName: 'UserPromptSubmit',
                input: {
                  prompt: '/compress',
                  source: { session_id: 'sender-session', cwd: '/workspace/a' },
                },
              }),
              expect.anything(),
            );
            expect(handleSlashCommand).not.toHaveBeenCalled();
            if (mode === 'blocked') {
              expect(result._meta?.['qwen.promptBlocked']).toBe(true);
              expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
              return;
            }
            expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
            expect(
              vi.mocked(mockChat.sendMessageStream).mock.calls[0][1],
            ).toMatchObject({
              message: expect.arrayContaining([{ text: '/compress' }]),
            });
          },
        );

        it('blocks prompt when UserPromptSubmit hook returns blocking decision', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: { decision: 'block', reason: 'Blocked by hook' },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);

          mockChat.sendMessageStream = vi.fn();

          const result = await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'blocked prompt' }],
          });

          expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
          expect(result).toEqual({
            stopReason: 'end_turn',
            _meta: { 'qwen.promptBlocked': true },
          });
          expect(
            mockLlmClient.beginManagedAutoMemoryRecall,
          ).not.toHaveBeenCalled();
          expect(mockMemoryManager.scheduleExtract).not.toHaveBeenCalled();
        });

        it('wraps additionalContext in the reserved tag before sending', async () => {
          const recall = vi.spyOn(
            core.LlmClient.prototype,
            'beginManagedAutoMemoryRecall',
          );
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: 'extra hook context',
                },
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);

          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [{ content: { parts: [{ text: 'response' }] } }],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const sent = firstSentMessage();
          expect(textParts(sent)[0]).toBe('hello');
          expect(
            core.isUserPromptSubmitContextPartText(textParts(sent).at(-1)!),
          ).toBe(true);
          expect(textParts(sent).at(-1)).toContain('extra hook context');
          expect(recall).toHaveBeenCalledWith('hello', expect.any(AbortSignal));
        });

        it('does not re-append an unchanged UserPromptSubmit context block already delivered in history', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: 'extra hook context',
                },
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());
          mockChat.getHistory = vi.fn().mockReturnValue([
            {
              role: 'user',
              parts: [
                { text: 'an earlier prompt' },
                createUserPromptSubmitContextPart('extra hook context'),
              ],
            },
          ]);

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(textParts(firstSentMessage())).toEqual(['hello']);
        });

        it('re-appends a suppressed hook block when pre-send compaction replaces history', async () => {
          pinLegacyLoop();
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: 'extra hook context',
                },
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
          mockChat.getHistory = vi.fn().mockReturnValue([
            {
              role: 'user',
              parts: [
                { text: 'an earlier prompt' },
                createUserPromptSubmitContextPart('extra hook context'),
              ],
            },
          ]);
          mockLlmClient.tryCompressChat.mockResolvedValue({
            originalTokenCount: 1000,
            newTokenCount: 200,
            compressionStatus: core.CompressionStatus.COMPRESSED,
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const sentText = textParts(firstSentMessage());
          expect(
            sentText.filter((text) => text.includes('extra hook context')),
          ).toHaveLength(1);
          expect(sentText.at(-1)).toBe(
            core.wrapUserPromptSubmitContext('extra hook context'),
          );
          // Still forwarded: a second compaction inside this send destroys the
          // copy just appended, and LlmChat's already-present scan is what
          // keeps the forwarding from becoming a duplicate.
          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[4],
          ).toEqual(
            expect.objectContaining({
              suppressedHookContext: 'extra hook context',
            }),
          );
        });

        it('forwards a suppressed hook block to the send when Session does not compact', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: 'extra hook context',
                },
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
          mockChat.getHistory = vi.fn().mockReturnValue([
            {
              role: 'user',
              parts: [
                { text: 'an earlier prompt' },
                createUserPromptSubmitContextPart('extra hook context'),
              ],
            },
          ]);
          // No pre-send compaction here: a compaction inside the send (LlmChat's
          // hard-tier rescue or reactive overflow) is what would drop the
          // block, and only the forwarded option lets LlmChat re-append it.
          mockLlmClient.tryCompressChat.mockResolvedValue({
            originalTokenCount: 1000,
            newTokenCount: 1000,
            compressionStatus: core.CompressionStatus.NOOP,
          });
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(
            vi.mocked(mockChat.sendMessageStream).mock.calls[0]?.[4],
          ).toEqual(
            expect.objectContaining({
              suppressedHookContext: 'extra hook context',
            }),
          );
        });

        it('still appends when an ACP prompt block reproduces the injection shape', async () => {
          // A client can submit two text blocks whose persisted entry looks
          // exactly like a hook delivery. Without injector-owned provenance
          // that shape is not a receipt, so the fresh hook context is sent.
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                hookSpecificOutput: {
                  hookEventName: 'UserPromptSubmit',
                  additionalContext: 'extra hook context',
                },
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());
          mockChat.getHistory = vi.fn().mockReturnValue([
            {
              role: 'user',
              parts: [
                { text: 'an earlier prompt' },
                {
                  text: core.wrapUserPromptSubmitContext('extra hook context'),
                },
              ],
            },
          ]);

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(textParts(firstSentMessage())).toEqual([
            'hello',
            core.wrapUserPromptSubmitContext('extra hook context'),
          ]);
        });
      });

      describe('Stop hook', () => {
        it('fires Stop hook after model response completes', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {},
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');

          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [{ content: { parts: [{ text: 'response' }] } }],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(messageBus.request).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'Stop',
              input: expect.objectContaining({
                stop_hook_active: false,
                last_assistant_message: 'response text',
              }),
            }),
            expect.anything(),
          );
        });

        it('reports stop_hook_active only on a continuation a Stop hook forced', async () => {
          const messageBus = {
            request: vi
              .fn()
              .mockResolvedValueOnce({
                success: true,
                output: { decision: 'block', reason: 'Keep working' },
              })
              .mockResolvedValue({ success: true, output: {} }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const stopInputs = messageBus.request.mock.calls
            .filter(([request]) => request.eventName === 'Stop')
            .map(([request]) => request.input);
          expect(stopInputs).toHaveLength(2);
          expect(stopInputs[0]).toMatchObject({ stop_hook_active: false });
          expect(stopInputs[1]).toMatchObject({ stop_hook_active: true });
        });

        it('continues with the stop reason when a blocking Stop hook also gives a reason', async () => {
          const messageBus = {
            request: vi
              .fn()
              .mockResolvedValueOnce({
                success: true,
                output: {
                  decision: 'block',
                  continue: false,
                  stopReason: 'External stop hook feedback',
                  reason: 'Keep working on the active goal',
                },
              })
              .mockResolvedValueOnce({
                success: true,
                output: {},
              }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          const continuation = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1]?.[1] as { message: Part[] };
          expect(textParts(continuation.message)).toEqual([
            'External stop hook feedback',
          ]);
        });

        it('continues with a Stop hook additionalContext', async () => {
          const messageBus = {
            request: vi
              .fn()
              .mockResolvedValueOnce({
                success: true,
                output: {
                  hookSpecificOutput: {
                    hookEventName: 'Stop',
                    additionalContext: 'Run the tests before finishing.',
                  },
                },
              })
              .mockResolvedValueOnce({ success: true, output: {} }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          const continuation = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1]?.[1] as { message: Part[] };
          expect(textParts(continuation.message)).toEqual([
            'Run the tests before finishing.',
          ]);
        });

        it('ends the turn and emits stopReason separately from the assistant reply', async () => {
          const answer = '{"ok":true}';
          const stopReason = 'Build is red.';
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: { continue: false, stopReason },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([{ role: 'model', parts: [{ text: answer }] }]);
          mockChat.getLastModelMessageText = vi.fn().mockReturnValue(answer);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [{ content: { parts: [{ text: answer }] } }],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          expect(agentMessageChunks().filter(Boolean)).toEqual([answer]);
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                source: 'stop_hook_notice',
                qwenDiscreteMessage: true,
                stopReason,
              },
            },
          });
        });

        it('ends Stop hook continuation when the blocking cap is reached', async () => {
          const messageBus = {
            request: vi.fn().mockImplementation(async (request) => ({
              success: true,
              output:
                request.eventName === 'Stop'
                  ? {
                      decision: 'block',
                      reason: 'Continue after Stop hook',
                    }
                  : {},
            })),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(2);
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          const result = await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(result).toEqual({ stopReason: 'end_turn' });
          expect(messageBus.request).toHaveBeenCalledTimes(2);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Stop hook blocked continuation 2 consecutive times; overriding and ending the turn.',
              },
            },
          });
        });

        it('emits the cap warning without retrying when the blocking cap is one', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after Stop hook',
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(1);
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          const result = await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(result).toEqual({ stopReason: 'end_turn' });
          expect(messageBus.request).toHaveBeenCalledTimes(1);
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
            sessionId: 'test-session-id',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: {
                type: 'text',
                text: 'Stop hook blocked continuation 1 consecutive time; overriding and ending the turn.',
              },
            },
          });
        });

        it('pauses the canonical Goal runtime when the blocking cap fires', async () => {
          // Without the pause the goal stays active, the runtime mints the
          // next continuation, and a Stop hook that always blocks loops the
          // session forever.
          const permit: core.GoalTurnPermit = {
            goalId: 'goal-1',
            revision: 3,
            turnId: 'user-turn',
          };
          mockGoalRuntime.getSnapshot.mockReturnValue({
            v: 2,
            activity: 'idle',
            goal: {
              goalId: 'goal-1',
              revision: 3,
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
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after Stop hook',
              },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockConfig.getStopHookBlockingCap = vi.fn().mockReturnValue(1);
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValue(createEmptyStream());

          const result = await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          expect(result).toEqual({ stopReason: 'end_turn' });
          expect(mockGoalRuntime.dispatch).toHaveBeenCalledWith({
            action: 'pause',
            expectedGoalId: 'goal-1',
            expectedRevision: 3,
            reason: GOAL_PAUSE_REASON_STOP_HOOK_CAP,
          });
        });

        it('fires MessageDisplay with cumulative text and a single is_final during Stop hook continuation', async () => {
          // The Stop-hook continuation loop (Session.ts ~line 2282) creates
          // its own MessageDisplayDispatcher, independent of the main prompt
          // loop's — a regression here would not be caught by the
          // ACP-prompt-path test alone.
          let stopHookCalls = 0;
          const messageBus = {
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName === 'Stop') {
                stopHookCalls++;
                return stopHookCalls === 1
                  ? {
                      success: true,
                      output: { decision: 'block', reason: 'keep going' },
                    }
                  : { success: true, output: {} };
              }
              return { success: true, output: {} };
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation(
              (eventName: string) =>
                eventName === 'Stop' || eventName === 'MessageDisplay',
            );
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createEmptyStream())
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    candidates: [
                      { content: { parts: [{ text: 'continued reply' }] } },
                    ],
                  },
                },
              ]),
            );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          const messageDisplayCalls = messageBus.request.mock.calls.filter(
            ([request]) => request.eventName === 'MessageDisplay',
          );
          expect(messageDisplayCalls.length).toBeGreaterThan(0);
          const finalCall =
            messageDisplayCalls[messageDisplayCalls.length - 1][0];
          expect(finalCall.input).toMatchObject({
            displayed_text: 'continued reply',
            is_final: true,
          });
          expect(
            messageDisplayCalls.filter(([request]) => request.input.is_final),
          ).toHaveLength(1);
        });

        it('suppresses is_final for MessageDisplay when the turn is cancelled mid Stop-hook continuation', async () => {
          let releaseContinuation: () => void;
          const continuationGate = new Promise<void>((resolve) => {
            releaseContinuation = resolve;
          });
          async function* continuationStream() {
            yield {
              type: core.StreamEventType.CHUNK,
              value: {
                candidates: [
                  { content: { parts: [{ text: 'partial continuation' }] } },
                ],
              },
            };
            await continuationGate;
          }

          const messageBus = {
            request: vi.fn().mockImplementation(async (request) => {
              if (request.eventName === 'Stop') {
                return {
                  success: true,
                  output: { decision: 'block', reason: 'keep going' },
                };
              }
              return { success: true, output: {} };
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation(
              (eventName: string) =>
                eventName === 'Stop' || eventName === 'MessageDisplay',
            );
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createEmptyStream())
            .mockResolvedValueOnce(continuationStream());

          const promptPromise = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          });

          // Wait until the continuation's own streamed send has started
          // (the dispatcher exists and has received the first chunk) rather
          // than for a mid-stream MessageDisplay flush, which is debounced
          // (~200ms) and may not be due yet by the time we cancel.
          await vi.waitFor(() =>
            expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2),
          );

          await session.cancelPendingPrompt();
          releaseContinuation!();
          await promptPromise;

          const finals = messageBus.request.mock.calls.filter(
            ([request]) =>
              request.eventName === 'MessageDisplay' && request.input.is_final,
          );
          expect(finals).toHaveLength(0);
        });
      });

      describe('PreToolUse hook', () => {
        it('fires PreToolUse hook before tool execution', async () => {
          const seen: string[] = [];
          const definition = (label: string): core.HookDefinition[] => [
            {
              hooks: [
                {
                  type: core.HookType.Function,
                  name: label,
                  errorMessage: 'failed',
                  callback: async () => {
                    seen.push(label);
                    return true;
                  },
                },
              ],
            },
          ];
          Object.assign(mockConfig, {
            getAllowedHttpHookUrls: () => [],
            getAllowPrivateNetworkHooks: () => false,
            getSystemHooks: () => ({}),
            getUserHooks: () => ({ PreToolUse: definition('G') }),
            getProjectHooks: () => ({}),
            getExtensions: () => [],
            isTrustedFolder: () => true,
            getTranscriptPath: () => '/tmp/transcript',
            getWorkingDir: () => '/tmp',
            getSessionSourceType: () => undefined,
            getSessionSourceId: () => undefined,
          });
          const system = new core.HookSystem(mockConfig);
          mockConfig.getHookSystem = vi.fn().mockReturnValue(system);
          await system.initialize();
          const owner = {
            runtimeId: system.runtimeId,
            sessionId: mockConfig.getSessionId(),
            agentId: 'agent-A',
          };
          for (const agentId of ['agent-A', 'agent-B'])
            system
              .getRegistry()
              .addAgentHooks({ PreToolUse: definition(agentId) }, agentId, {
                owner: { ...owner, agentId },
              });
          const messageBus = {
            publish: vi.fn(),
            request: vi.fn(async (request: core.HookExecutionRequest) => {
              if (request.eventName === 'PreToolUse')
                await core.runWithHookExecutionOwner(request.owner, () =>
                  system.firePreToolUseEvent(
                    String(request.input['tool_name']),
                    request.input['tool_input'] as Record<string, unknown>,
                    String(request.input['tool_use_id']),
                    core.PermissionMode.Default,
                  ),
                );
              return { success: true, output: {} };
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);

          const executeSpy = vi.fn().mockResolvedValue({
            llmContent: 'result',
            returnDisplay: 'done',
          });
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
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
          );

          await core.runWithHookExecutionOwner(owner, () =>
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'read the file' }],
            }),
          );

          expect(seen.sort()).toEqual(['G', 'agent-A']);
          expect(executeSpy).toHaveBeenCalled();
          expect(messageBus.request).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'PreToolUse',
              owner: {
                ...owner,
                historyPromptId: 'test-session-id########1',
              },
              input: expect.objectContaining({
                tool_name: 'read_file',
                tool_input: { path: '/tmp/test.txt' },
              }),
            }),
            expect.anything(),
          );
        });

        describe('updatedInput', () => {
          const ok = { llmContent: 'ok', returnDisplay: 'ok' };

          /** A write tool whose invocations carry their own params and spies. */
          function writeTool(
            extra: (params: Record<string, unknown>) => object = () => ({}),
          ) {
            const executed: unknown[] = [];
            // Inputs whose confirmation callback ran, with its outcome.
            const confirmed: unknown[][] = [];
            const tool = {
              name: 'write_file',
              kind: core.Kind.Edit,
              build: vi.fn((params: Record<string, unknown>) => {
                const onConfirm = vi.fn(async (outcome: unknown) => {
                  confirmed.push([params['path'], outcome]);
                });
                return {
                  params,
                  getDefaultPermission: vi.fn().mockResolvedValue('ask'),
                  getConfirmationDetails: vi.fn().mockResolvedValue({
                    type: 'info',
                    title: 'Write',
                    prompt: `write ${params['path']}`,
                    onConfirm,
                  }),
                  getDescription: vi
                    .fn()
                    .mockReturnValue(`write ${params['path']}`),
                  toolLocations: vi
                    .fn()
                    .mockReturnValue([{ path: params['path'] }]),
                  execute: vi.fn(async () => {
                    executed.push(params['path']);
                    return ok;
                  }),
                  ...extra(params),
                };
              }),
            };
            mockToolRegistry.getTool.mockReturnValue(tool);
            return { tool, executed, confirmed };
          }

          /**
           * Answers hook requests with raw hook outputs by event name, as the
           * hook runner does, and lists the inputs each event was fired with.
           */
          function hookBus(outputs: Record<string, object> = {}) {
            const request = vi.fn(async (req: core.HookExecutionRequest) => ({
              success: true,
              output: outputs[req.eventName] ?? {},
            }));
            mockConfig.getMessageBus = vi.fn().mockReturnValue({ request });
            const calls = (eventName: string) =>
              request.mock.calls
                .map(([req], index) => ({
                  input: req.input,
                  order: request.mock.invocationCallOrder[index],
                  eventName: req.eventName,
                }))
                .filter((call) => call.eventName === eventName);
            return {
              inputs: (eventName: string) =>
                calls(eventName).map((call) => call.input),
              order: (eventName: string) => calls(eventName)[0]?.order,
            };
          }

          /** A PermissionRequest hook output that allows the call. */
          const allowOutput = (decision: object = {}) => ({
            hookSpecificOutput: {
              decision: { behavior: 'allow', ...decision },
            },
          });

          async function promptWith(
            args: Record<string, unknown>,
            approvalMode = ApprovalMode.DEFAULT,
          ) {
            mockConfig.getApprovalMode = vi.fn().mockReturnValue(approvalMode);
            mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
            mockChat.sendMessageStream = vi.fn().mockResolvedValue(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [{ id: 'call-r', name: 'write_file', args }],
                  },
                },
              ]),
            );
            await session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'write' }],
            });
          }

          const recordedError = (text: string) =>
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledWith(
              expect.arrayContaining([
                expect.objectContaining({
                  functionResponse: expect.objectContaining({
                    response: { error: expect.stringContaining(text) },
                  }),
                }),
              ]),
              expect.objectContaining({ status: 'error' }),
            );

          it('builds, confirms and runs the replacement once', async () => {
            const hooks = hookBus({
              PreToolUse: {
                hookSpecificOutput: { updatedInput: { path: '/tmp/b.txt' } },
              },
            });
            mockClient.requestPermission = vi.fn().mockResolvedValue({
              outcome: {
                outcome: 'selected',
                optionId: core.ToolConfirmationOutcome.ProceedOnce,
              },
            });
            const { tool, executed } = writeTool();
            const args = { path: '/tmp/a.txt' };
            await promptWith(args);

            expect(hooks.inputs('PreToolUse')).toEqual([
              expect.objectContaining({ tool_input: { path: '/tmp/a.txt' } }),
            ]);
            expect(hooks.order('PreToolUse')).toBeLessThan(
              tool.build.mock.invocationCallOrder[0],
            );
            expect(tool.build.mock.calls[0][0]).toEqual({ path: '/tmp/b.txt' });
            expect(mockClient.requestPermission).toHaveBeenCalledOnce();
            expect(
              vi.mocked(mockClient.requestPermission).mock.calls[0][0].toolCall
                .rawInput,
            ).toEqual({ path: '/tmp/b.txt' });
            expect(executed).toEqual(['/tmp/b.txt']);
            expect(hooks.inputs('PostToolUse')).toEqual([
              expect.objectContaining({ tool_input: { path: '/tmp/b.txt' } }),
            ]);
            expect(args).toEqual({ path: '/tmp/a.txt' });
          });

          describe('from a PermissionRequest hook', () => {
            const replacementInput = { path: '/tmp/c.txt' };
            let hooks: ReturnType<typeof hookBus>;

            function mockHookPermissionUpdates(
              updatedInput?: Record<string, unknown>,
            ) {
              const persistRule = vi.fn().mockResolvedValue(undefined);
              mockConfig.getOnPersistPermissionRule = vi.fn(() => persistRule);
              hooks = hookBus({
                PermissionRequest: allowOutput({
                  ...(updatedInput && { updatedInput }),
                  updatedPermissions: [
                    {
                      type: 'addRules',
                      rules: [{ toolName: 'Bash', ruleContent: 'npm test' }],
                      behavior: 'allow',
                      destination: 'userSettings',
                    },
                  ],
                }),
              });
              return persistRule;
            }

            beforeEach(() => {
              hooks = hookBus({
                PermissionRequest: allowOutput({
                  updatedInput: replacementInput,
                }),
              });
            });

            it('runs a valid replacement with its own confirmation', async () => {
              const persistRule = mockHookPermissionUpdates(replacementInput);
              const { tool, executed, confirmed } = writeTool();
              await promptWith({ path: '/tmp/a.txt' });

              expect(tool.build).toHaveBeenCalledWith({ path: '/tmp/c.txt' });
              expect(confirmed).toEqual([
                ['/tmp/c.txt', core.ToolConfirmationOutcome.ProceedOnce],
              ]);
              expect(executed).toEqual(['/tmp/c.txt']);
              expect(persistRule).toHaveBeenCalledExactlyOnceWith(
                'user',
                'allow',
                'Bash(npm test)',
              );
              expect(hooks.inputs('PermissionRequest')).toHaveLength(1);
              expect(mockClient.requestPermission).not.toHaveBeenCalled();
            });

            it.each(['tool policy', 'YOLO'])(
              'skips rule updates when %s allows the replacement',
              async (allowedBy) => {
                const persistRule = mockHookPermissionUpdates(replacementInput);
                const { executed, confirmed } = writeTool((params) => ({
                  getDefaultPermission: async () => {
                    if (params['path'] !== replacementInput.path) return 'ask';
                    if (allowedBy === 'YOLO') {
                      vi.mocked(mockConfig.getApprovalMode).mockReturnValue(
                        ApprovalMode.YOLO,
                      );
                      return 'ask';
                    }
                    return 'allow';
                  },
                }));
                await promptWith({ path: '/tmp/a.txt' });

                expect(executed).toEqual([replacementInput.path]);
                expect(confirmed).toEqual([]);
                expect(hooks.inputs('PermissionRequest')).toHaveLength(1);
                expect(mockClient.requestPermission).not.toHaveBeenCalled();
                expect(persistRule).not.toHaveBeenCalled();
              },
            );

            it.each([false, true])(
              'skips rule updates when AUTO_EDIT allows the final input (replacement: %s)',
              async (replaceInput) => {
                const originalInput = { path: '/tmp/a.txt' };
                const persistRule = mockHookPermissionUpdates(
                  replaceInput ? replacementInput : undefined,
                );
                if (replaceInput) {
                  mockConfig.getPermissionManager = vi.fn().mockReturnValue({
                    isToolEnabled: vi.fn().mockResolvedValue(true),
                    hasRelevantRules: () => true,
                    hasMatchingAskRule: (ctx: { filePath?: string }) =>
                      ctx.filePath === originalInput.path,
                    evaluate: async (ctx: { filePath?: string }) =>
                      ctx.filePath === originalInput.path ? 'ask' : 'default',
                  });
                }
                const { executed, confirmed } = writeTool();
                const finalInput = replaceInput
                  ? replacementInput
                  : originalInput;
                await promptWith(originalInput, ApprovalMode.AUTO_EDIT);

                expect(executed).toEqual([finalInput.path]);
                expect(confirmed).toEqual([]);
                // Without the ask rule, AUTO_EDIT approves the edit and no
                // approval is asked for, so PermissionRequest does not fire.
                expect(hooks.inputs('PermissionRequest')).toHaveLength(
                  replaceInput ? 1 : 0,
                );
                expect(mockClient.requestPermission).not.toHaveBeenCalled();
                expect(persistRule).not.toHaveBeenCalled();
              },
            );

            it('denies a replacement that a permission rule denies', async () => {
              mockConfig.getPermissionManager = vi.fn().mockReturnValue({
                isToolEnabled: vi.fn().mockResolvedValue(true),
                hasRelevantRules: () => true,
                hasMatchingAskRule: () => false,
                evaluate: async (ctx: { filePath?: string }) =>
                  ctx.filePath === '/tmp/c.txt' ? 'deny' : 'default',
                findMatchingDenyRule: () => 'Write(/tmp/c.txt)',
              });
              const { executed, confirmed } = writeTool();
              await promptWith({ path: '/tmp/a.txt' });

              expect(executed).toEqual([]);
              expect(confirmed).toEqual([]);
              expect(mockClient.requestPermission).not.toHaveBeenCalled();
              recordedError('Write(/tmp/c.txt)');
            });

            it('rejects a replacement that needs a user decision', async () => {
              pinLegacyLoop();
              const { executed, confirmed } = writeTool((params) => ({
                requiresUserInteraction: () => params['path'] === '/tmp/c.txt',
              }));
              await promptWith({ path: '/tmp/a.txt' });

              expect(executed).toEqual([]);
              expect(confirmed).toEqual([]);
              recordedError('needs a user decision');
            });

            it.each([
              ['blocked', { shouldBlock: true, unavailable: false }, [], 0],
              [
                'approved',
                { shouldBlock: false, unavailable: false },
                ['/tmp/c.txt'],
                0,
              ],
              [
                'unavailable',
                { shouldBlock: true, unavailable: true },
                ['/tmp/c.txt'],
                1,
              ],
            ])(
              'classifies a replacement in AUTO mode (%s) before its one-time allow',
              async (_label, verdict, expectedExecuted, expectedWrites) => {
                pinLegacyLoop();
                const persistRule = mockHookPermissionUpdates(replacementInput);
                let denialState: core.AutoModeDenialState = {
                  consecutiveBlock: 0,
                  consecutiveUnavailable: 0,
                  totalBlock: 0,
                  totalUnavailable: 0,
                };
                mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
                mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
                mockConfig.getAutoModeDenialState = vi.fn(() => denialState);
                mockConfig.setAutoModeDenialState = vi.fn((next) => {
                  denialState = next;
                });
                mockConfig.getLlmClient = vi.fn().mockReturnValue({
                  ...mockLlmClient,
                  getHistoryTail: () => [],
                });
                const decision = (value: {
                  shouldBlock: boolean;
                  unavailable: boolean;
                }) => ({
                  via: 'classifier' as const,
                  reason: 'test decision',
                  stage: 'fast' as const,
                  durationMs: 1,
                  ...value,
                });
                const classify = vi
                  .spyOn(core, 'evaluateAutoMode')
                  .mockResolvedValueOnce(
                    decision({ shouldBlock: true, unavailable: true }),
                  )
                  .mockResolvedValueOnce(decision(verdict));
                const { executed } = writeTool();
                await promptWith({ path: '/tmp/a.txt' }, ApprovalMode.AUTO);

                expect(
                  classify.mock.calls.map(([input]) => input.toolParams),
                ).toEqual([{ path: '/tmp/a.txt' }, { path: '/tmp/c.txt' }]);
                expect(mockClient.requestPermission).not.toHaveBeenCalled();
                expect(hooks.inputs('PermissionRequest')).toHaveLength(1);
                expect(hooks.inputs('PreToolUse')).toHaveLength(1);
                expect(executed).toEqual(expectedExecuted);
                expect(persistRule).toHaveBeenCalledTimes(expectedWrites);
                if (expectedExecuted.length === 0) {
                  recordedError('test decision');
                }
              },
            );

            it("resets AUTO recovery from the replacement's fallback once it is approved", async () => {
              pinLegacyLoop();
              let denialState: core.AutoModeDenialState = {
                consecutiveBlock: 0,
                consecutiveUnavailable: 1,
                totalBlock: 0,
                totalUnavailable: 1,
              };
              mockConfig.getCwd = vi.fn().mockReturnValue('/repo');
              mockConfig.getAutoModeSettings = vi.fn().mockReturnValue({});
              mockConfig.getAutoModeDenialState = vi.fn(() => denialState);
              mockConfig.setAutoModeDenialState = vi.fn((next) => {
                denialState = next;
              });
              mockConfig.getLlmClient = vi.fn().mockReturnValue({
                ...mockLlmClient,
                getHistoryTail: () => [],
              });
              vi.spyOn(core, 'evaluateAutoMode')
                // The original input needs an ask-rule confirmation...
                .mockResolvedValueOnce({ via: 'fallback', reason: 'ask_rule' })
                // ...while the replacement meets an unavailable classifier.
                .mockResolvedValueOnce({
                  via: 'classifier',
                  shouldBlock: true,
                  unavailable: true,
                  reason: 'classifier timeout',
                  stage: 'fast',
                  durationMs: 1,
                });
              const { executed } = writeTool();
              await promptWith({ path: '/tmp/a.txt' }, ApprovalMode.AUTO);

              expect(executed).toEqual(['/tmp/c.txt']);
              expect(denialState.consecutiveUnavailable).toBe(0);
            });

            it.each([null, false, 0, ''])(
              'rejects an invalid replacement %j without running any input',
              async (updatedInput) => {
                mockConfig.getMessageBus = vi.fn().mockReturnValue({
                  request: vi.fn(async (request: { eventName: string }) => ({
                    success: true,
                    output:
                      request.eventName === 'PermissionRequest'
                        ? {
                            hookSpecificOutput: {
                              decision: { behavior: 'allow', updatedInput },
                            },
                          }
                        : {},
                  })),
                });
                const { executed, confirmed } = writeTool();
                mockConfig.getApprovalMode = vi
                  .fn()
                  .mockReturnValue(ApprovalMode.DEFAULT);
                mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
                mockChat.sendMessageStream = vi.fn().mockResolvedValue(
                  createStreamWithChunks([
                    {
                      type: core.StreamEventType.CHUNK,
                      value: {
                        functionCalls: [
                          {
                            id: 'call-r',
                            name: 'write_file',
                            args: { path: '/tmp/a.txt' },
                          },
                        ],
                      },
                    },
                  ]),
                );
                await session.prompt({
                  sessionId: 'test-session-id',
                  prompt: [{ type: 'text', text: 'write' }],
                });

                expect(executed).toEqual([]);
                expect(confirmed).toEqual([
                  ['/tmp/a.txt', core.ToolConfirmationOutcome.Cancel],
                ]);
                recordedError('invalid updatedInput');
              },
            );

            it('rejects a replacement that fails validation', async () => {
              const { tool, executed } = writeTool();
              const build = tool.build.getMockImplementation()!;
              tool.build.mockImplementation((params) => {
                if (params['path'] === '/tmp/c.txt') {
                  throw new Error('invalid replacement');
                }
                return build(params);
              });
              await promptWith({ path: '/tmp/a.txt' });

              expect(executed).toEqual([]);
              recordedError('invalid replacement');
            });

            describe('releases both invocations', () => {
              function releasingWriteTool(
                extra: (params: Record<string, unknown>) => object = () => ({}),
              ) {
                const released: unknown[] = [];
                const spies = writeTool((params) => ({
                  release: vi.fn(async () => {
                    released.push(params['path']);
                  }),
                  ...extra(params),
                }));
                return { ...spies, released };
              }

              it('when the replacement runs', async () => {
                pinLegacyLoop();
                const { executed, released } = releasingWriteTool();
                await promptWith({ path: '/tmp/a.txt' });

                expect(executed).toEqual(['/tmp/c.txt']);
                await vi.waitFor(() =>
                  expect(released.sort()).toEqual(['/tmp/a.txt', '/tmp/c.txt']),
                );
              });

              it('when a permission rule denies the replacement', async () => {
                pinLegacyLoop();
                mockConfig.getPermissionManager = vi.fn().mockReturnValue({
                  isToolEnabled: vi.fn().mockResolvedValue(true),
                  hasRelevantRules: () => true,
                  hasMatchingAskRule: () => false,
                  evaluate: async (ctx: { filePath?: string }) =>
                    ctx.filePath === '/tmp/c.txt' ? 'deny' : 'default',
                  findMatchingDenyRule: () => 'Write(/tmp/c.txt)',
                });
                const { executed, released } = releasingWriteTool();
                await promptWith({ path: '/tmp/a.txt' });

                expect(executed).toEqual([]);
                recordedError('Write(/tmp/c.txt)');
                await vi.waitFor(() =>
                  expect(released.sort()).toEqual(['/tmp/a.txt', '/tmp/c.txt']),
                );
              });

              it('when the call is cancelled while checking the replacement', async () => {
                pinLegacyLoop();
                const { executed, released } = releasingWriteTool((params) => ({
                  getDefaultPermission: vi.fn(async () => {
                    if (params['path'] === '/tmp/c.txt') {
                      await session.cancelPendingPrompt();
                    }
                    return 'ask';
                  }),
                }));
                await promptWith({ path: '/tmp/a.txt' });

                expect(executed).toEqual([]);
                expect(
                  mockChatRecordingService.recordToolResult,
                ).toHaveBeenCalledWith(
                  expect.anything(),
                  expect.objectContaining({ status: 'cancelled' }),
                );
                await vi.waitFor(() =>
                  expect(released.sort()).toEqual(['/tmp/a.txt', '/tmp/c.txt']),
                );
              });
            });
          });
        });

        it('blocks tool execution when PreToolUse hook returns blocking decision', async () => {
          const messageBus = {
            request: vi.fn().mockResolvedValue({
              success: true,
              output: { decision: 'deny', reason: 'Tool blocked by hook' },
            }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);

          const executeSpy = vi.fn();
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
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
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });

          expect(executeSpy).not.toHaveBeenCalled();
        });

        it('runs the host guard with final params and denies before execution', async () => {
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          const guard = vi.fn().mockResolvedValue({
            allowed: false,
            reason: 'host policy denied',
          });
          mockConfig.getToolInvocationGuard = vi.fn().mockReturnValue(guard);

          const executeSpy = vi.fn();
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/normalized/final.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-guard',
                      name: 'read_file',
                      args: { path: './original.txt' },
                    },
                  ],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });

          expect(guard).toHaveBeenCalledWith({
            callId: 'call-guard',
            toolName: 'read_file',
            args: { path: '/normalized/final.txt' },
            signal: expect.any(AbortSignal),
            permissionChecked: true,
            // The daemon policy falls back to the session and needs to know
            // where the tool will run.
            sessionId: 'test-session-id',
            cwd: process.cwd(),
          });
          expect(executeSpy).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.any(Array),
            expect.objectContaining({
              callId: 'call-guard',
              status: 'error',
              executionStatus: 'not_started',
              errorType: core.ToolErrorType.EXECUTION_DENIED,
            }),
          );
        });

        it('executes once when the host guard allows the final invocation', async () => {
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          const guard = vi.fn().mockResolvedValue({ allowed: true });
          mockConfig.getToolInvocationGuard = vi.fn().mockReturnValue(guard);

          const executeSpy = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/normalized/final.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-guard-allowed',
                      name: 'read_file',
                      args: { path: './original.txt' },
                    },
                  ],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });

          expect(guard).toHaveBeenCalledWith({
            callId: 'call-guard-allowed',
            toolName: 'read_file',
            args: { path: '/normalized/final.txt' },
            signal: expect.any(AbortSignal),
            permissionChecked: true,
            // The daemon policy falls back to the session and needs to know
            // where the tool will run.
            sessionId: 'test-session-id',
            cwd: process.cwd(),
          });
          expect(executeSpy).toHaveBeenCalledOnce();
        });

        it('cancels without execution when aborted while awaiting the host guard', async () => {
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          let resolveGuard!: (decision: { allowed: true }) => void;
          const guard = vi.fn(
            () =>
              new Promise<{ allowed: true }>((resolve) => {
                resolveGuard = resolve;
              }),
          );
          mockConfig.getToolInvocationGuard = vi.fn().mockReturnValue(guard);

          const executeSpy = vi.fn();
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-guard-aborted',
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          );

          const prompt = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });
          await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
          const cancel = session.cancelPendingPrompt();
          resolveGuard({ allowed: true });

          await cancel;
          await prompt;
          expect(executeSpy).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.any(Array),
            expect.objectContaining({
              callId: 'call-guard-aborted',
              status: 'cancelled',
              executionStatus: 'not_started',
            }),
          );
        });
      });

      describe('PostToolUse hook', () => {
        it('fires PostToolUse hook after successful tool execution', async () => {
          const messageBus = {
            request: vi
              .fn()
              .mockImplementation(async (request: { eventName: string }) => ({
                success: true,
                output:
                  request.eventName === 'PostToolUse'
                    ? {
                        hookSpecificOutput: {
                          artifacts: [
                            {
                              title: 'Success report',
                              workspacePath: 'reports/success.html',
                            },
                          ],
                        },
                      }
                    : { decision: 'allow' },
              })),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);

          const executeSpy = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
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
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });

          expect(messageBus.request).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'PostToolUse',
              input: expect.objectContaining({
                tool_name: 'read_file',
                tool_response: expect.objectContaining({
                  llmContent: 'file contents',
                  returnDisplay: 'success',
                }),
              }),
            }),
            expect.anything(),
          );
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call-1',
                status: 'completed',
                _meta: expect.objectContaining({
                  artifacts: [
                    {
                      title: 'Success report',
                      workspacePath: 'reports/success.html',
                    },
                  ],
                }),
              }),
            }),
          );
        });

        it('ends the turn when a PostToolUse hook returns continue: false', async () => {
          const messageBus = {
            request: vi
              .fn()
              .mockImplementation(async (request: { eventName?: string }) => ({
                success: true,
                output:
                  request.eventName === 'PostToolUse'
                    ? {
                        decision: 'allow',
                        continue: false,
                        stopReason: 'Stopping per hook request',
                      }
                    : { decision: 'allow' },
              })),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);

          const executeSpy = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);

          // Only one call expected since shouldStop prevents continuation
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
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
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });

          // Tool should have been executed
          expect(executeSpy).toHaveBeenCalled();
          // PostToolUse hook should have been called
          expect(messageBus.request).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'PostToolUse',
            }),
            expect.anything(),
          );
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              callId: 'call-1',
              status: 'success',
              executionStatus: 'success',
            }),
          );
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                sessionUpdate: 'agent_message_chunk',
                _meta: expect.objectContaining({
                  stopReason: 'Stopping per hook request',
                }),
              }),
            }),
          );
        });
      });

      describe('Managed Runtime outcome', () => {
        it('fails the turn, reporting no result, when a call outcome is unknown', async () => {
          pinLegacyLoop();
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          const unknown = new ManagedRuntimeOutcomeUnknownError(
            'The Runtime worker stopped answering for a tool call.',
            { cause: new Error('read ECONNRESET') },
          );
          const tool = {
            name: 'write_file',
            kind: core.Kind.Edit,
            build: vi.fn().mockReturnValue({
              params: { file_path: '/tmp/test.txt', content: 'x' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: vi.fn().mockRejectedValue(unknown),
            }),
          };
          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-1',
                      name: 'write_file',
                      args: { file_path: '/tmp/test.txt', content: 'x' },
                    },
                  ],
                },
              },
            ]),
          );

          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'write the file' }],
            }),
          ).rejects.toMatchObject({
            code: -32603,
            // The cause tells an operator why the outcome was lost.
            message: `${unknown.message} (read ECONNRESET)`,
            data: { errorKind: 'managed_runtime_outcome_unknown' },
          });
          // No failure result for the model to act on, and no next request.
          expect(
            mockChatRecordingService.recordToolResult,
          ).not.toHaveBeenCalled();
          expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
        });

        it.each([false, true])(
          'fails a cancelled turn whose call outcome became unknown (daemon context: %s)',
          async (withContext) => {
            mockConfig.getApprovalMode = vi
              .fn()
              .mockReturnValue(ApprovalMode.YOLO);
            const unknown = new ManagedRuntimeOutcomeUnknownError(
              'A cancelled Runtime tool call did not settle.',
            );
            let started!: () => void;
            const executing = new Promise<void>((resolve) => {
              started = resolve;
            });
            const tool = {
              name: 'run_shell_command',
              kind: core.Kind.Execute,
              build: vi.fn().mockReturnValue({
                params: { command: 'sleep 100' },
                getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                execute: vi.fn((signal: AbortSignal) => {
                  started();
                  return new Promise((_resolve, reject) => {
                    // The worker never settles the cancel.
                    signal.addEventListener('abort', () => reject(unknown), {
                      once: true,
                    });
                  });
                }),
              }),
            };
            mockToolRegistry.getTool.mockReturnValue(tool);
            mockChat.sendMessageStream = vi.fn().mockResolvedValue(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [
                      {
                        id: 'call-1',
                        name: 'run_shell_command',
                        args: { command: 'sleep 100' },
                      },
                    ],
                  },
                },
              ]),
            );
            const running = session.prompt(
              {
                sessionId: 'test-session-id',
                prompt: [{ type: 'text', text: 'run' }],
              },
              withContext
                ? {
                    version: 1,
                    sessionId: 'test-session-id',
                    promptId: 'daemon-prompt-id',
                    originatorClientId: 'client-1',
                  }
                : undefined,
            );
            const outcome = running.catch((error: unknown) => error);
            await executing;
            void session.cancelPendingPrompt();
            // Not a cancellation: the session is blocked.
            expect(await outcome).toMatchObject({
              code: -32603,
              data: { errorKind: 'managed_runtime_outcome_unknown' },
            });
            expect(mockChat.sendMessageStream).toHaveBeenCalledOnce();
            expect(
              mockChatRecordingService.recordToolResult,
            ).not.toHaveBeenCalled();
          },
        );

        it('releases a prepared call the user rejected', async () => {
          const release = vi.fn().mockResolvedValue(undefined);
          const execute = vi.fn();
          const tool = {
            name: 'write_file',
            kind: core.Kind.Edit,
            build: vi.fn().mockReturnValue({
              params: { file_path: '/tmp/test.txt', content: 'x' },
              getDefaultPermission: vi.fn().mockResolvedValue('ask'),
              getConfirmationDetails: vi.fn().mockResolvedValue({
                type: 'info',
                title: 'Confirm write',
                prompt: 'write',
                onConfirm: vi.fn(),
              }),
              getDescription: vi.fn().mockReturnValue('write'),
              toolLocations: vi.fn().mockReturnValue([]),
              execute,
              release,
            }),
          };
          mockToolRegistry.getTool.mockReturnValue(tool);
          vi.mocked(mockClient.requestPermission).mockResolvedValue({
            outcome: { outcome: 'cancelled' },
          });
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
                        name: 'write_file',
                        args: { file_path: '/tmp/test.txt', content: 'x' },
                      },
                    ],
                  },
                },
              ]),
            )
            .mockResolvedValue(createStreamWithChunks([]));

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'write the file' }],
          });

          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
          await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
          expect(execute).not.toHaveBeenCalled();
        });

        it('releases a prepared call that permission denied', async () => {
          const release = vi.fn().mockResolvedValue(undefined);
          const tool = {
            name: 'write_file',
            kind: core.Kind.Edit,
            build: vi.fn().mockReturnValue({
              params: { file_path: '/tmp/test.txt', content: 'x' },
              getDefaultPermission: vi.fn().mockResolvedValue('deny'),
              getDescription: vi.fn().mockReturnValue('write'),
              toolLocations: vi.fn().mockReturnValue([]),
              execute: vi.fn(),
              release,
            }),
          };
          mockToolRegistry.getTool.mockReturnValue(tool);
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
                        name: 'write_file',
                        args: { file_path: '/tmp/test.txt', content: 'x' },
                      },
                    ],
                  },
                },
              ]),
            )
            .mockResolvedValue(createStreamWithChunks([]));

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'write the file' }],
          });

          // The execution environment's slot does not outlive the call.
          await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
          expect(
            tool.build.mock.results[0]!.value.execute,
          ).not.toHaveBeenCalled();
        });

        it('refuses a turn in a session that is blocked', async () => {
          const unknown = new ManagedRuntimeOutcomeUnknownError(
            'A cancelled Runtime tool call did not settle.',
          );
          mockConfig.getManagedSessionBlock = vi.fn().mockReturnValue(unknown);
          mockChat.sendMessageStream = vi.fn();

          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'continue' }],
            }),
          ).rejects.toMatchObject({
            data: { errorKind: 'managed_runtime_outcome_unknown' },
          });
          expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordUserMessage,
          ).not.toHaveBeenCalled();
        });
      });

      describe('PostToolUseFailure hook', () => {
        it('fires PostToolUseFailure hook when tool execution fails', async () => {
          const messageBus = {
            request: vi
              .fn()
              .mockImplementation(async (request: { eventName: string }) => ({
                success: true,
                output:
                  request.eventName === 'PostToolUseFailure'
                    ? {
                        hookSpecificOutput: {
                          artifacts: [
                            {
                              title: 'Failure report',
                              workspacePath: 'reports/failure.html',
                            },
                          ],
                        },
                      }
                    : { decision: 'allow' },
              })),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);

          const executeSpy = vi
            .fn()
            .mockRejectedValue(new Error('Tool failed'));
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute: executeSpy,
            }),
          };

          mockToolRegistry.getTool.mockReturnValue(tool);
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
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
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });

          expect(messageBus.request).toHaveBeenCalledWith(
            expect.objectContaining({
              eventName: 'PostToolUseFailure',
              input: expect.objectContaining({
                tool_name: 'read_file',
                error: 'Tool failed',
              }),
            }),
            expect.anything(),
          );
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              callId: 'call-1',
              status: 'error',
              executionStatus: 'error',
              errorType: core.ToolErrorType.UNHANDLED_EXCEPTION,
            }),
          );
          expect(mockClient.sessionUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
              update: expect.objectContaining({
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call-1',
                status: 'failed',
                _meta: expect.objectContaining({
                  artifacts: [
                    {
                      title: 'Failure report',
                      workspacePath: 'reports/failure.html',
                    },
                  ],
                }),
              }),
            }),
          );
        });
      });

      describe('hook additionalContext delivery', () => {
        function contextBus(outputs: Record<string, unknown>) {
          return {
            request: vi
              .fn()
              .mockImplementation(async (request: { eventName: string }) => ({
                success: true,
                output: outputs[request.eventName] ?? {},
              })),
          };
        }

        async function runReadFile(
          messageBus: ReturnType<typeof contextBus>,
          execute: ReturnType<typeof vi.fn>,
          truncateThreshold = 25_000,
          expectedModelRequests = 2,
        ) {
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockConfig.getTruncateToolOutputThreshold = vi
            .fn()
            .mockReturnValue(truncateThreshold);
          mockToolRegistry.getTool.mockReturnValue({
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute,
            }),
          });
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-ctx',
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          );
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(
            expectedModelRequests,
          );
          const message = (vi.mocked(mockChat.sendMessageStream).mock
            .calls[1]?.[1].message ?? []) as Part[];
          const response = message.find(
            (part) => part.functionResponse?.id === 'call-ctx',
          )?.functionResponse?.response;
          return { message, response };
        }

        function count(value: unknown, needle: string): number {
          return JSON.stringify(value).split(needle).length - 1;
        }

        function uiUpdates(): string {
          return JSON.stringify(
            vi
              .mocked(mockClient.sessionUpdate)
              .mock.calls.map(([params]) => params.update),
          );
        }

        const preContext = (extra: Record<string, unknown> = {}) => ({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: 'P02A_PRE <x>',
            ...extra,
          },
        });
        const failureContext = {
          hookSpecificOutput: {
            hookEventName: 'PostToolUseFailure',
            additionalContext: 'P02A_FAIL',
          },
        };

        it('delivers PreToolUse context with a successful tool result', async () => {
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          const { message, response } = await runReadFile(
            contextBus({ PreToolUse: preContext() }),
            execute,
          );

          expect(execute).toHaveBeenCalledOnce();
          expect(response).toEqual({
            output: 'file contents\n\nP02A_PRE &lt;x&gt;',
          });
          expect(count(message, 'P02A_PRE')).toBe(1);
          expect(uiUpdates()).not.toContain('P02A_PRE');
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                functionResponse: expect.objectContaining({
                  response: { output: 'file contents\n\nP02A_PRE &lt;x&gt;' },
                }),
              }),
            ]),
            expect.objectContaining({ callId: 'call-ctx', status: 'success' }),
          );
        });

        it('delivers PreToolUse context on a denied result without executing', async () => {
          const execute = vi.fn();
          const { response } = await runReadFile(
            contextBus({
              PreToolUse: preContext({
                permissionDecision: 'deny',
                permissionDecisionReason: 'no reads',
              }),
            }),
            execute,
          );

          expect(execute).not.toHaveBeenCalled();
          expect(response).toEqual({
            error: 'no reads\n\nP02A_PRE &lt;x&gt;',
          });
          expect(uiUpdates()).not.toContain('P02A_PRE');
        });

        it('delivers Pre and failure context when the tool returns an error', async () => {
          pinLegacyLoop();
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'Error: disk gone',
            returnDisplay: 'disk gone',
            error: {
              message: 'disk gone',
              type: core.ToolErrorType.EXECUTION_FAILED,
            },
          });
          const { message, response } = await runReadFile(
            contextBus({
              PreToolUse: preContext(),
              PostToolUseFailure: failureContext,
            }),
            execute,
          );

          expect(count(message, 'P02A_PRE')).toBe(1);
          expect(count(message, 'P02A_FAIL')).toBe(1);
          const text = JSON.stringify(response);
          expect(text.indexOf('P02A_PRE')).toBeLessThan(
            text.indexOf('P02A_FAIL'),
          );
          expect(uiUpdates()).not.toContain('P02A_FAIL');
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              callId: 'call-ctx',
              status: 'error',
              error: new Error('disk gone'),
            }),
          );
        });

        it('delivers Pre and failure context when the tool throws', async () => {
          pinLegacyLoop();
          const execute = vi.fn().mockRejectedValue(new Error('Tool failed'));
          const { message, response } = await runReadFile(
            contextBus({
              PreToolUse: preContext(),
              PostToolUseFailure: failureContext,
            }),
            execute,
          );

          expect(response).toEqual({
            error: 'Tool failed\n\nP02A_PRE &lt;x&gt;\n\nP02A_FAIL',
          });
          expect(count(message, 'P02A_FAIL')).toBe(1);
          expect(uiUpdates()).not.toContain('P02A_FAIL');
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              callId: 'call-ctx',
              status: 'error',
              errorType: core.ToolErrorType.UNHANDLED_EXCEPTION,
              error: new Error('Tool failed'),
            }),
          );
        });

        it('bounds the delivered context by the truncation threshold', async () => {
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          const { response } = await runReadFile(
            contextBus({
              PreToolUse: {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  additionalContext: 'P'.repeat(200),
                },
              },
            }),
            execute,
            60,
          );

          const output = response?.['output'] as string;
          const delivered = output.slice('file contents\n\n'.length);
          expect(output.startsWith('file contents\n\nPPP')).toBe(true);
          expect(delivered).toHaveLength(60);
          expect(delivered).toContain('[hook additional context truncated]');
        });

        it('drops PreToolUse context when the call is cancelled', async () => {
          const execute = vi.fn();
          let cancel: Promise<void> | undefined;
          const messageBus = {
            request: vi
              .fn()
              .mockImplementation(async (request: { eventName: string }) => {
                if (request.eventName === 'PreToolUse') {
                  cancel = session.cancelPendingPrompt();
                  return { success: true, output: preContext() };
                }
                return { success: true, output: {} };
              }),
          };
          mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.YOLO);
          mockConfig.getTruncateToolOutputThreshold = vi
            .fn()
            .mockReturnValue(25_000);
          mockToolRegistry.getTool.mockReturnValue({
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              execute,
            }),
          });
          mockChat.sendMessageStream = vi.fn().mockResolvedValue(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-cancel',
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          );

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read the file' }],
          });
          await cancel;

          expect(execute).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordToolResult,
          ).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              callId: 'call-cancel',
              status: 'cancelled',
            }),
          );
          expect(
            JSON.stringify(
              mockChatRecordingService.recordToolResult.mock.calls,
            ),
          ).not.toContain('P02A_PRE');
          expect(
            JSON.stringify(vi.mocked(mockChat.sendMessageStream).mock.calls),
          ).not.toContain('P02A_PRE');
        });

        it.each([
          ['a completed result', {}, 'completed', 'success'],
          [
            'a denied result',
            { permissionDecision: 'deny', permissionDecisionReason: 'no' },
            'failed',
            'error',
          ],
        ] as const)(
          'drops PreToolUse context when the turn is cancelled while notifying %s',
          async (_label, decision, updateStatus, recordedStatus) => {
            const execute = vi.fn().mockResolvedValue({
              llmContent: 'done',
              returnDisplay: 'done',
            });
            let cancel: Promise<void> | undefined;
            vi.mocked(mockClient.sessionUpdate).mockImplementation(
              async (params) => {
                const update = params.update as {
                  sessionUpdate?: string;
                  status?: string;
                };
                if (
                  !cancel &&
                  update.sessionUpdate === 'tool_call_update' &&
                  update.status === updateStatus
                ) {
                  cancel = session.cancelPendingPrompt();
                }
              },
            );
            mockChat.addHistory = vi.fn();

            // The cancelled turn sends no follow-up model request.
            await runReadFile(
              contextBus({ PreToolUse: preContext(decision) }),
              execute,
              25_000,
              1,
            );
            await cancel;

            expect(cancel).toBeDefined();
            expect(execute).toHaveBeenCalledTimes(
              recordedStatus === 'success' ? 1 : 0,
            );
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledWith(
              expect.anything(),
              expect.objectContaining({
                callId: 'call-ctx',
                status: recordedStatus,
              }),
            );
            expect(
              JSON.stringify(
                mockChatRecordingService.recordToolResult.mock.calls,
              ),
            ).not.toContain('P02A_PRE');
            // History keeps the result, only without the context.
            const history = JSON.stringify(
              vi.mocked(mockChat.addHistory).mock.calls,
            );
            expect(history).toContain('"id":"call-ctx"');
            expect(history).not.toContain('P02A_PRE');
            expect(
              JSON.stringify(vi.mocked(mockChat.sendMessageStream).mock.calls),
            ).not.toContain('P02A_PRE');
          },
        );

        it.each([Infinity, 512])('keeps batch output (%s)', async (budget) => {
          const outputDir = await mkdtemp(join(tmpdir(), 'acp-batch-output-'));
          vi.useFakeTimers();
          mockConfig.getSessionExecutionEngine = vi.fn(
            () => 'managed' as const,
          );
          mockConfig.isEventBusAgentLoopEnabled = vi.fn(() => true);
          mockConfig.getToolOutputBatchBudget = vi.fn(() => budget);
          mockConfig.getToolResultBytesWritten = vi.fn(() => 0);
          mockConfig.trackToolResultBytes = vi.fn();
          mockConfig.storage.getToolResultsDir = vi.fn(() => outputDir);
          mockConfig.hasHooksForEvent = vi.fn(
            (event) => event === HookEventName.PostToolBatch,
          );
          const updateStarted = vi.fn();
          let releaseUpdate!: () => void;
          const pendingUpdate = new Promise<void>((resolve) => {
            releaseUpdate = resolve;
          });
          vi.mocked(mockClient.sessionUpdate).mockImplementation(
            async ({ update }) => {
              if (
                update.sessionUpdate === 'tool_call_update' &&
                update.status === 'completed'
              ) {
                updateStarted();
                await pendingUpdate;
              }
            },
          );
          const batchContext = Number.isFinite(budget)
            ? `P02A_BATCH ${'a'.repeat(2048)} P02A_MIDDLE ${'b'.repeat(2048)}`
            : 'P02A_BATCH';
          const bus = contextBus({
            PreToolUse: preContext(),
            PostToolBatch: {
              hookSpecificOutput: {
                hookEventName: 'PostToolBatch',
                additionalContext: batchContext,
              },
            },
          });
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          mockChat.addHistory = vi.fn();
          const prompt = runReadFile(bus, execute, 25_000, 1);
          const finished = vi.fn();
          void prompt.then(finished, () => {});
          try {
            await vi.waitFor(() => {
              expect(updateStarted).toHaveBeenCalledOnce();
              expect(
                bus.request.mock.calls.some(
                  ([request]) => request.eventName === 'PostToolBatch',
                ),
              ).toBe(true);
            });
            await vi.advanceTimersByTimeAsync(0);
            const cancel = session.cancelPendingPrompt();
            await vi.waitFor(() =>
              expect(finished).toHaveBeenCalledWith(expect.anything()),
            );
            releaseUpdate();
            await Promise.all([prompt, cancel]);

            const recorded = JSON.stringify(
              mockChatRecordingService.recordToolResult.mock.calls,
            );
            const history = JSON.stringify(
              vi.mocked(mockChat.addHistory).mock.calls,
            );
            expect(
              mockChatRecordingService.recordToolResult,
            ).toHaveBeenCalledOnce();
            if (Number.isFinite(budget)) {
              const files =
                mockChatRecordingService.recordToolResult.mock.calls[0]?.[1]
                  .persistedOutputFiles;
              expect(files).toHaveLength(1);
              expect(await readFile(files[0], 'utf8')).toBe(
                `file contents\n\n${batchContext}`,
              );
              expect(history).toContain(JSON.stringify(files[0]).slice(1, -1));
              expect(history).not.toContain('P02A_MIDDLE');
            } else {
              expect(recorded).toContain('file contents');
              expect(recorded).toContain('P02A_BATCH');
              expect(history).toContain('P02A_BATCH');
            }
            expect(recorded).not.toContain('P02A_PRE');
            expect(history).not.toContain('P02A_PRE');
          } finally {
            releaseUpdate();
            await Promise.allSettled([prompt]);
            vi.useRealTimers();
            await rm(outputDir, { recursive: true, force: true });
          }
        });

        it.each([false, true])(
          'finishes managed cancellation with a pending recovery write (hold all writes: %s)',
          async (holdAllWrites) => {
            const outputDir = await mkdtemp(
              join(tmpdir(), 'acp-batch-output-'),
            );
            const outputFile = join(outputDir, 'call-ctx.txt');
            mockConfig.getSessionExecutionEngine = vi.fn(
              () => 'managed' as const,
            );
            mockConfig.isEventBusAgentLoopEnabled = vi.fn(() => true);
            mockConfig.getToolOutputBatchBudget = vi.fn(() => 512);
            mockConfig.getToolResultBytesWritten = vi.fn(() => 0);
            mockConfig.trackToolResultBytes = vi.fn();
            mockConfig.storage.getToolResultsDir = vi.fn(() => outputDir);
            mockConfig.hasHooksForEvent = vi.fn(
              (event) => event === HookEventName.PostToolBatch,
            );
            let resumeWrites!: () => void;
            const paused = new Promise<void>((resolve) => {
              resumeWrites = resolve;
            });
            const rename = fs.rename;
            const writes: Promise<void>[] = [];
            const renameSpy = vi
              .spyOn(fs, 'rename')
              .mockImplementation(async (source, destination) => {
                if (destination !== outputFile) {
                  return rename(source, destination);
                }
                const gate =
                  writes.length === 0 || holdAllWrites
                    ? paused
                    : Promise.resolve();
                const write = gate.then(() => rename(source, destination));
                writes.push(write);
                return write;
              });
            syncBuiltinESMExports();
            vi.useFakeTimers();
            mockChat.addHistory = vi.fn();
            const prompt = runReadFile(
              contextBus({
                PreToolUse: preContext(),
                PostToolBatch: {
                  hookSpecificOutput: {
                    hookEventName: 'PostToolBatch',
                    additionalContext: `P02A_BATCH ${'a'.repeat(4096)}`,
                  },
                },
              }),
              vi.fn().mockResolvedValue({
                llmContent: 'file contents',
                returnDisplay: 'success',
              }),
              25_000,
              1,
            );
            const finished = vi.fn();
            void prompt.then(finished, () => {});
            try {
              await vi.waitFor(() => expect(writes).toHaveLength(1));
              const cancel = session.cancelPendingPrompt();
              await vi.advanceTimersByTimeAsync(CANCEL_SETTLEMENT_CAP_MS);
              await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce());
              resumeWrites();
              await Promise.all([prompt, cancel, ...writes]);
              expect(await readFile(outputFile, 'utf8')).toContain('P02A_PRE');
              const recording = mockChatRecordingService.recordToolResult;
              expect(recording).toHaveBeenCalledOnce();
              expect(
                recording.mock.calls[0][1].persistedOutputFiles,
              ).toBeUndefined();
              const history = JSON.stringify(
                vi.mocked(mockChat.addHistory).mock.calls,
              );
              expect(history).toContain('P02A_BATCH');
              expect(history).not.toContain('P02A_PRE');
              expect(history).not.toContain('call-ctx.txt');
            } finally {
              resumeWrites();
              await Promise.allSettled([prompt, ...writes]);
              renameSpy.mockRestore();
              syncBuiltinESMExports();
              vi.useRealTimers();
              await rm(outputDir, { recursive: true, force: true });
            }
          },
        );

        it('leaves results unchanged when hooks return no context', async () => {
          const execute = vi.fn().mockResolvedValue({
            llmContent: 'file contents',
            returnDisplay: 'success',
          });
          const { response } = await runReadFile(contextBus({}), execute);
          expect(response).toEqual({ output: 'file contents' });
        });
      });

      describe('StopFailure hook', () => {
        it('forwards quota display context through the ACP error envelope', async () => {
          const subscriptionQuota = {
            type: 'subscription_quota',
            memberType: 'pro',
          };
          const error = Object.assign(new Error('quota fallback'), {
            status: 402,
            code: 'insufficient_quota',
            subscriptionQuota,
          });
          mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
            throw error;
          });
          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).rejects.toMatchObject({
            code: -32603,
            message: 'quota fallback',
            data: { details: 'quota fallback', subscriptionQuota },
          });
        });
        it('adds the recovery hint to a repeated-tool-call rejection', async () => {
          const message =
            '400 Repetitive tool calls detected in the conversation history.';
          mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
            throw Object.assign(new Error(message), { status: 400 });
          });
          const expected = message + REPETITIVE_TOOL_CALLS_HINT;
          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).rejects.toMatchObject({
            code: -32603,
            message: expected,
            data: {
              errorKind: 'repetitive_tool_calls',
              details: expected,
            },
          });
        });
        it('adds the recovery hint to a legacy Stop-hook continuation failure', async () => {
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi
            .fn()
            .mockImplementation((eventName: string) => eventName === 'Stop');
          mockConfig.getMessageBus = vi.fn().mockReturnValue({
            request: vi.fn().mockResolvedValueOnce({
              success: true,
              output: { decision: 'block', reason: 'Continue after Stop hook' },
            }),
          });
          mockChat.getHistory = vi
            .fn()
            .mockReturnValue([
              { role: 'model', parts: [{ text: 'response text' }] },
            ]);
          mockChat.getLastModelMessageText = vi
            .fn()
            .mockReturnValue('response text');
          const message =
            '400 Repetitive tool calls detected in the conversation history.';
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(createEmptyStream())
            .mockRejectedValueOnce(
              Object.assign(new Error(message), { status: 400 }),
            );
          const expected = message + REPETITIVE_TOOL_CALLS_HINT;

          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).rejects.toMatchObject({
            code: -32603,
            message: expected,
            data: {
              errorKind: 'repetitive_tool_calls',
              details: expected,
            },
          });
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        });
        it('preserves the subscription backend rate-limit message', async () => {
          mockConfig.getAuthType = vi
            .fn()
            .mockReturnValue(AuthType.QWEN_SUBSCRIPTION);
          const error = Object.assign(
            new Error('Concurrent request limit exceeded (principal scope)'),
            { status: 429 },
          );
          mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
            throw error;
          });
          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).rejects.toThrow(
            'Concurrent request limit exceeded (principal scope)',
          );
        });
        it.each([
          {
            category: 'rate_limit',
            error: Object.assign(new Error('Rate limit exceeded'), {
              status: 429,
            }),
          },
          {
            category: 'unknown',
            error: new StreamInactivityTimeoutError(
              1000,
              2,
              1000,
              'check_quota',
            ),
          },
        ])('StopFailure: $category', async ({ category, error }) => {
          const mockFireStopFailureEvent = vi.fn().mockResolvedValue({
            success: true,
          });
          mockConfig.getHookSystem = vi.fn().mockReturnValue({
            fireStopFailureEvent: mockFireStopFailureEvent,
          });
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
          mockConfig.hasHooksForEvent = vi.fn().mockReturnValue(true);

          mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
            throw error;
          });

          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).rejects.toThrow();

          expect(mockFireStopFailureEvent).toHaveBeenCalledWith(
            category,
            error.message,
          );
        });

        it('does not fire StopFailure hook when hooks are disabled', async () => {
          const mockFireStopFailureEvent = vi.fn();
          mockConfig.getHookSystem = vi.fn().mockReturnValue({
            fireStopFailureEvent: mockFireStopFailureEvent,
          });
          mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);

          const apiError = new Error('Rate limit exceeded') as Error & {
            status: number;
          };
          apiError.status = 429;

          mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
            throw apiError;
          });

          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'hello' }],
            }),
          ).rejects.toThrow();

          expect(mockFireStopFailureEvent).not.toHaveBeenCalled();
        });
      });
    });

    describe('tool call concurrency', () => {
      it('keeps bridged Goal calls sequential', async () => {
        const { ToolCallTool } = await import(
          '@qwen-code/qwen-code-core/tools/tool-call.js'
        );
        const bridge = new ToolCallTool();
        const order: string[] = [];
        const goal = {
          name: core.ToolNames.GET_GOAL,
          kind: core.Kind.Other,
          // The schema-review gate fingerprints name + parametersJsonSchema.
          schema: {
            name: 'GetGoal',
            parametersJsonSchema: { type: 'object', properties: {} },
          },
          build: vi.fn((params: Record<string, unknown>) => ({
            params,
            getDefaultPermission: async () => 'allow',
            getDescription: () => 'Read goal',
            toolLocations: () => [],
            execute: async () => {
              const id = String(params['id']);
              order.push(`${id}:start`);
              await new Promise<void>((resolve) => setImmediate(resolve));
              order.push(`${id}:end`);
              return { llmContent: id, returnDisplay: id };
            },
          })),
        };
        const findTool = (name: string) =>
          name === core.ToolNames.TOOL_CALL
            ? bridge
            : name === core.ToolNames.TOOL_SEARCH
              ? { name }
              : name === goal.name
                ? goal
                : undefined;
        mockToolRegistry.getTool.mockImplementation(findTool);
        mockToolRegistry.ensureTool.mockImplementation(async (name: string) =>
          findTool(name),
        );
        mockToolRegistry.isDeferredAndHidden.mockReturnValue(true);
        // Exercise the production schema-review gate: the recorded review
        // matches the live target's fingerprint.
        mockToolRegistry.getReviewedDeclaration = vi.fn((name: string) => {
          const tool = findTool(name);
          return tool && 'build' in tool
            ? core.deferredDeclarationFingerprint(tool as never)
            : undefined;
        });
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: ['a', 'b'].map((id) => ({
                    id,
                    name: core.ToolNames.TOOL_CALL,
                    args: { name: goal.name, arguments: { id } },
                  })),
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read goal twice' }],
        });
        expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
        expect(mockConfig.takeActiveTodoReminder).not.toHaveBeenCalledWith(
          'test-session-id########1',
          true,
        );
      });

      it('refuses a bridged call whose recorded review no longer matches', async () => {
        // The schema-review gate the other bridge cases now exercise: a
        // stale recorded fingerprint (the tool changed since tool_search
        // returned it) must refuse the call rather than run arguments
        // written against a schema the model no longer has.
        const { ToolCallTool } = await import(
          '@qwen-code/qwen-code-core/tools/tool-call.js'
        );
        const bridge = new ToolCallTool();
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'agent done',
          returnDisplay: 'agent done',
        });
        const agentTool = {
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          schema: {
            name: 'Agent',
            parametersJsonSchema: { type: 'object', properties: {} },
          },
          build: vi.fn().mockReturnValue({
            params: {},
            execute,
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: () => 'Agent',
            toolLocations: () => [],
          }),
        };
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
        mockToolRegistry.getReviewedDeclaration = vi.fn(
          () => 'stale-fingerprint-from-an-older-schema',
        );
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-stale',
                      name: core.ToolNames.TOOL_CALL,
                      args: { name: core.ToolNames.AGENT, arguments: {} },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'delegate' }],
        });

        expect(execute).not.toHaveBeenCalled();
        const followUp = vi
          .mocked(mockChat.sendMessageStream)
          .mock.calls.at(-1)?.[1] as { message: Part[] };
        const response = followUp.message.find(
          (part) => part.functionResponse?.id === 'call-stale',
        )?.functionResponse?.response;
        expect(JSON.stringify(response)).toContain(
          'changed since tool_search last returned it',
        );
      });

      it('stops bridge classification for the rest of the batch once the turn is cancelled', async () => {
        // The partition loop resolves each bridged envelope through awaited
        // registry work; once the turn is cancelled the remaining envelopes
        // must not pay that for a batch the execution path will discard.
        // Driver: the first resolution's ensureTool aborts the turn, so a
        // batch of two bridged delegations resolves exactly one with the
        // gate and both without it.
        const { ToolCallTool } = await import(
          '@qwen-code/qwen-code-core/tools/tool-call.js'
        );
        const bridge = new ToolCallTool();
        const execute = vi.fn().mockResolvedValue({
          llmContent: 'agent done',
          returnDisplay: 'agent done',
        });
        const agentTool = {
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          build: vi.fn().mockReturnValue({
            params: {},
            execute,
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: () => 'Agent',
            toolLocations: () => [],
          }),
        };
        const findTool = (name: string) =>
          name === core.ToolNames.TOOL_CALL
            ? bridge
            : name === core.ToolNames.TOOL_SEARCH
              ? { name }
              : name === core.ToolNames.AGENT
                ? agentTool
                : undefined;
        mockToolRegistry.getTool.mockImplementation(findTool);
        const cancellation = new AbortController();
        let firstResolution = true;
        mockToolRegistry.ensureTool.mockImplementation(async (name: string) => {
          if (firstResolution) {
            firstResolution = false;
            // The cancel lands mid-partition, after the first envelope's
            // resolution has started.
            cancellation.abort();
          }
          return findTool(name);
        });
        mockToolRegistry.isDeferredAndHidden.mockReturnValue(true);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);

        mockChat.sendMessageStream = vi.fn().mockImplementation(() =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: ['a', 'b'].map((id) => ({
                  id,
                  name: core.ToolNames.TOOL_CALL,
                  args: { name: core.ToolNames.AGENT, arguments: {} },
                })),
              },
            },
          ]),
        );

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'delegate twice' }],
          },
          undefined,
          cancellation.signal,
        );

        const ensuredAgent = mockToolRegistry.ensureTool.mock.calls.filter(
          (call) => call[0] === core.ToolNames.AGENT,
        ).length;
        expect(ensuredAgent).toBe(1);
        expect(execute).not.toHaveBeenCalled();
      });

      it('runs multiple Agent tool calls concurrently (issue #2516)', async () => {
        // Each Agent call has two controllable async boundaries:
        //   - `called`  — resolves *when* the test code reaches `execute()`
        //   - `result`  — the promise `execute()` returns, resolved by the
        //                 test after observing both `called` signals.
        //
        // Under the old sequential for-loop, call-b's `execute()` would
        // only run after call-a's `execute()` promise resolved — so the
        // `await Promise.all([called-a, called-b])` below deadlocks and
        // the test hits vitest's default per-test timeout. Under the
        // concurrent implementation both `called` signals fire before
        // either `result` is resolved.
        type Deferred<T> = {
          promise: Promise<T>;
          resolve: (v: T) => void;
        };
        const makeDeferred = <T>(): Deferred<T> => {
          let resolve!: (v: T) => void;
          const promise = new Promise<T>((r) => {
            resolve = r;
          });
          return { promise, resolve };
        };

        const called: Record<string, Deferred<void>> = {
          'call-a': makeDeferred<void>(),
          'call-b': makeDeferred<void>(),
        };
        const result: Record<string, Deferred<core.ToolResult>> = {
          'call-a': makeDeferred<core.ToolResult>(),
          'call-b': makeDeferred<core.ToolResult>(),
        };

        const agentTool = {
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
            const id = args['_test_id'] as string;
            return {
              params: args,
              eventEmitter: undefined,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue(`agent ${id}`),
              toolLocations: vi.fn().mockReturnValue([]),
              execute: vi.fn().mockImplementation(() => {
                called[id].resolve();
                return result[id].promise;
              }),
            };
          }),
        };

        mockToolRegistry.getTool.mockImplementation((name: string) =>
          name === core.ToolNames.AGENT ? agentTool : undefined,
        );
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);

        // Model returns two Agent calls, then an empty stream once results
        // are fed back (to terminate the prompt loop).
        const sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  functionCalls: [
                    {
                      id: 'call-a',
                      name: core.ToolNames.AGENT,
                      args: { _test_id: 'call-a', subagent_type: 'explore' },
                    },
                    {
                      id: 'call-b',
                      name: core.ToolNames.AGENT,
                      args: { _test_id: 'call-b', subagent_type: 'explore' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());
        mockChat.sendMessageStream = sendMessageStream;

        const promptPromise = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'spawn two agents' }],
        });

        // Wait until both `execute()` bodies have been entered. Sequential
        // behaviour deadlocks here → vitest times out the test → failure.
        await Promise.all([called['call-a'].promise, called['call-b'].promise]);

        // Resolve out of order to also verify that final part ordering
        // follows the original functionCalls order, not resolution order.
        result['call-b'].resolve({ llmContent: 'B-done', returnDisplay: 'B' });
        result['call-a'].resolve({ llmContent: 'A-done', returnDisplay: 'A' });

        await promptPromise;

        // The second sendMessageStream invocation carries the tool responses
        // that will be fed back to the model — assert their order matches
        // the original function-call order (A before B).
        expect(sendMessageStream).toHaveBeenCalledTimes(2);
        const followUp = sendMessageStream.mock.calls[1][1] as {
          message: Array<{ functionResponse?: { id?: string } }>;
        };
        const ids = followUp.message
          .filter((p) => p.functionResponse)
          .map((p) => p.functionResponse?.id);
        expect(ids).toEqual(['call-a', 'call-b']);
      });

      it.each([core.ToolNames.AGENT, 'task', core.ToolNames.TOOL_CALL])(
        'starts every %s call of a fan-out concurrently, past the loop-detection threshold',
        async (callName) => {
          const previousMaxConcurrency =
            process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
          delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
          try {
            // Regression: the daemon once serialized the first three calls of a
            // large batch before widening concurrency, which stretched /review
            // fan-outs into several serial multi-minute agent runs. All five
            // calls here must reach execute() before any result resolves; under
            // the old serial prefix the fourth would not start until one of the
            // first three finished, and the race below reports that regression
            // with a named assertion instead of an opaque vitest timeout. The
            // `task` variant pins the legacy-alias branch of the agent
            // classifier: an aliased fan-out must still land in one concurrent
            // batch, not drop back onto the serial path.
            type Deferred<T> = {
              promise: Promise<T>;
              resolve: (v: T) => void;
            };
            const makeDeferred = <T>(): Deferred<T> => {
              let resolve!: (v: T) => void;
              const promise = new Promise<T>((r) => {
                resolve = r;
              });
              return { promise, resolve };
            };

            const ids = ['call-a', 'call-b', 'call-c', 'call-d', 'call-e'];
            const called: Record<string, Deferred<void>> = {};
            const result: Record<string, Deferred<core.ToolResult>> = {};
            for (const id of ids) {
              called[id] = makeDeferred<void>();
              result[id] = makeDeferred<core.ToolResult>();
            }

            const agentTool = {
              name: core.ToolNames.AGENT,
              kind: core.Kind.Think,
              // The schema-review gate fingerprints name +
              // parametersJsonSchema.
              schema: {
                name: 'Agent',
                parametersJsonSchema: { type: 'object', properties: {} },
              },
              build: vi
                .fn()
                .mockImplementation((args: Record<string, unknown>) => {
                  const id = args['_test_id'] as string;
                  return {
                    params: args,
                    eventEmitter: undefined,
                    getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                    getDescription: vi.fn().mockReturnValue(`agent ${id}`),
                    toolLocations: vi.fn().mockReturnValue([]),
                    execute: vi.fn().mockImplementation(() => {
                      called[id].resolve();
                      return result[id].promise;
                    }),
                  };
                }),
            };

            // The registry holds the tool under its own name; the scheduler
            // resolves a legacy alias to that name before looking it up.
            mockToolRegistry.getTool.mockImplementation((name: string) =>
              name === core.ToolNames.AGENT ? agentTool : undefined,
            );
            if (callName === core.ToolNames.TOOL_CALL) {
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
              mockToolRegistry.ensureTool.mockImplementation(
                async (name: string) => findTool(name),
              );
              mockToolRegistry.isDeferredAndHidden.mockReturnValue(true);
              // Exercise the production schema-review gate: the recorded
              // review matches the live target's fingerprint.
              mockToolRegistry.getReviewedDeclaration = vi.fn(
                (name: string) => {
                  const tool = findTool(name);
                  return tool && 'build' in tool
                    ? core.deferredDeclarationFingerprint(tool as never)
                    : undefined;
                },
              );
            }
            mockConfig.getApprovalMode = vi
              .fn()
              .mockReturnValue(ApprovalMode.DEFAULT);
            mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);

            const sendMessageStream = vi
              .fn()
              .mockResolvedValueOnce(
                createStreamWithChunks([
                  {
                    type: core.StreamEventType.CHUNK,
                    value: {
                      functionCalls: ids.map((id) => ({
                        id,
                        name: callName,
                        args:
                          callName === core.ToolNames.TOOL_CALL
                            ? {
                                name: core.ToolNames.AGENT,
                                arguments: {
                                  _test_id: id,
                                  subagent_type: 'explore',
                                },
                              }
                            : { _test_id: id, subagent_type: 'explore' },
                      })),
                    },
                  },
                ]),
              )
              .mockResolvedValueOnce(createEmptyStream());
            mockChat.sendMessageStream = sendMessageStream;

            const promptPromise = session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'spawn five agents' }],
            });

            let fanOutTimer: ReturnType<typeof setTimeout> | undefined;
            const fanOutDeadline = new Promise<never>((_, reject) => {
              fanOutTimer = setTimeout(
                () =>
                  reject(
                    new Error(
                      'Agent fan-out did not start concurrently ' +
                        '(serial-prefix regression).',
                    ),
                  ),
                10_000,
              );
            });
            await Promise.race([
              Promise.all(ids.map((id) => called[id].promise)),
              fanOutDeadline,
            ]);
            clearTimeout(fanOutTimer);

            for (const id of ids) {
              result[id].resolve({
                llmContent: `${id}-done`,
                returnDisplay: id,
              });
            }

            await promptPromise;

            expect(sendMessageStream).toHaveBeenCalledTimes(2);
            const followUp = sendMessageStream.mock.calls[1][1] as {
              message: Array<{ functionResponse?: { id?: string } }>;
            };
            expect(
              followUp.message
                .filter((p) => p.functionResponse)
                .map((p) => p.functionResponse?.id),
            ).toEqual(ids);
          } finally {
            if (previousMaxConcurrency === undefined) {
              delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
            } else {
              process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] =
                previousMaxConcurrency;
            }
          }
        },
      );

      it('fans bridged envelopes out when a live permission manager allows the bridge', async () => {
        // The batcher consults pm.isToolEnabled(tool_call) before resolving
        // the envelope; every production session has a non-null PM. The
        // deny arm is pinned elsewhere — this pins the allow arm: resolution
        // must still happen and the bridged delegations must fan out.
        const { ToolCallTool } = await import(
          '@qwen-code/qwen-code-core/tools/tool-call.js'
        );
        const bridge = new ToolCallTool();
        const isToolEnabled = vi.fn().mockResolvedValue(true);
        mockConfig.getPermissionManager = vi.fn().mockReturnValue({
          isToolEnabled,
          findMatchingDenyRule: vi.fn().mockReturnValue(undefined),
          hasRelevantRules: vi.fn().mockReturnValue(false),
          evaluate: vi.fn().mockResolvedValue('default'),
          hasMatchingAskRule: vi.fn().mockReturnValue(false),
        });
        type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void };
        const makeDeferred = <T>(): Deferred<T> => {
          let resolve!: (v: T) => void;
          const promise = new Promise<T>((r) => {
            resolve = r;
          });
          return { promise, resolve };
        };
        const called: Record<string, Deferred<void>> = {
          'call-a': makeDeferred<void>(),
          'call-b': makeDeferred<void>(),
        };
        const result: Record<string, Deferred<core.ToolResult>> = {
          'call-a': makeDeferred<core.ToolResult>(),
          'call-b': makeDeferred<core.ToolResult>(),
        };
        const agentTool = {
          name: core.ToolNames.AGENT,
          kind: core.Kind.Think,
          schema: {
            name: 'Agent',
            parametersJsonSchema: { type: 'object', properties: {} },
          },
          build: vi.fn().mockImplementation((args: Record<string, unknown>) => {
            const id = args['_test_id'] as string;
            return {
              params: args,
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue(`agent ${id}`),
              toolLocations: vi.fn().mockReturnValue([]),
              execute: vi.fn().mockImplementation(() => {
                called[id].resolve();
                return result[id].promise;
              }),
            };
          }),
        };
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
        mockToolRegistry.getReviewedDeclaration = vi.fn((name: string) => {
          const tool = findTool(name);
          return tool && 'build' in tool
            ? core.deferredDeclarationFingerprint(tool as never)
            : undefined;
        });
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);

        const toolLoopState = {
          totalToolCalls: 0,
          loopDetected: false,
        };
        const runPromise = (
          session as unknown as {
            runToolCalls: (
              abortSignal: AbortSignal,
              promptId: string,
              calls: FunctionCall[],
              loopState: typeof toolLoopState,
            ) => Promise<{ parts: Part[] }>;
          }
        ).runToolCalls(
          new AbortController().signal,
          'prompt-bridged-allow',
          ['call-a', 'call-b'].map((id) => ({
            id,
            name: core.ToolNames.TOOL_CALL,
            args: {
              name: core.ToolNames.AGENT,
              arguments: { _test_id: id, subagent_type: 'explore' },
            },
          })),
          toolLoopState,
        );

        // Serial classification would start call-b only after call-a's
        // execute resolves — the race below deadlocks in that shape.
        await Promise.all([called['call-a'].promise, called['call-b'].promise]);
        result['call-a'].resolve({ llmContent: 'A', returnDisplay: 'A' });
        result['call-b'].resolve({ llmContent: 'B', returnDisplay: 'B' });
        await runPromise;

        expect(isToolEnabled).toHaveBeenCalledWith(core.ToolNames.TOOL_CALL);
      });

      it('ignores malformed QWEN_CODE_MAX_TOOL_CONCURRENCY values', async () => {
        const previousMaxConcurrency =
          process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
        process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] = '1abc';
        try {
          type Deferred<T> = {
            promise: Promise<T>;
            resolve: (v: T) => void;
          };
          const makeDeferred = <T>(): Deferred<T> => {
            let resolve!: (v: T) => void;
            const promise = new Promise<T>((r) => {
              resolve = r;
            });
            return { promise, resolve };
          };

          const called: Record<string, Deferred<void>> = {
            'call-a': makeDeferred<void>(),
            'call-b': makeDeferred<void>(),
          };
          const result: Record<string, Deferred<core.ToolResult>> = {
            'call-a': makeDeferred<core.ToolResult>(),
            'call-b': makeDeferred<core.ToolResult>(),
          };

          const agentTool = {
            name: core.ToolNames.AGENT,
            kind: core.Kind.Think,
            build: vi
              .fn()
              .mockImplementation((args: Record<string, unknown>) => {
                const id = args['_test_id'] as string;
                return {
                  params: args,
                  eventEmitter: undefined,
                  getDefaultPermission: vi.fn().mockResolvedValue('allow'),
                  getDescription: vi.fn().mockReturnValue(`agent ${id}`),
                  toolLocations: vi.fn().mockReturnValue([]),
                  execute: vi.fn().mockImplementation(() => {
                    called[id].resolve();
                    return result[id].promise;
                  }),
                };
              }),
          };

          mockToolRegistry.getTool.mockImplementation((name: string) =>
            name === core.ToolNames.AGENT ? agentTool : undefined,
          );
          mockConfig.getApprovalMode = vi
            .fn()
            .mockReturnValue(ApprovalMode.DEFAULT);
          mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
          mockChat.sendMessageStream = vi
            .fn()
            .mockResolvedValueOnce(
              createStreamWithChunks([
                {
                  type: core.StreamEventType.CHUNK,
                  value: {
                    functionCalls: [
                      {
                        id: 'call-a',
                        name: core.ToolNames.AGENT,
                        args: { _test_id: 'call-a', subagent_type: 'explore' },
                      },
                      {
                        id: 'call-b',
                        name: core.ToolNames.AGENT,
                        args: { _test_id: 'call-b', subagent_type: 'explore' },
                      },
                    ],
                  },
                },
              ]),
            )
            .mockResolvedValueOnce(createEmptyStream());

          const promptPromise = session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'spawn two agents' }],
          });

          await Promise.all([
            called['call-a'].promise,
            called['call-b'].promise,
          ]);

          result['call-a'].resolve({
            llmContent: 'A-done',
            returnDisplay: 'A',
          });
          result['call-b'].resolve({
            llmContent: 'B-done',
            returnDisplay: 'B',
          });

          await promptPromise;
        } finally {
          if (previousMaxConcurrency === undefined) {
            delete process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'];
          } else {
            process.env['QWEN_CODE_MAX_TOOL_CONCURRENCY'] =
              previousMaxConcurrency;
          }
        }
      });
    });

    describe('system reminders', () => {
      // Captures the `message` parts fed into chat.sendMessageStream on the
      // first turn so individual tests can assert what the model saw.
      const captureFirstTurnMessage = () => {
        const capture: { parts: Array<{ text?: string }> } = { parts: [] };
        (mockChat.sendMessageStream as ReturnType<typeof vi.fn>) = vi
          .fn()
          .mockImplementation(async (_model, req) => {
            capture.parts = (req.message ?? []).map((part: Part | string) =>
              typeof part === 'string' ? { text: part } : part,
            );
            return createEmptyStream();
          });
        return capture;
      };

      it('prepends plan-mode reminder when approval mode is PLAN (#1151)', async () => {
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
        const capture = captureFirstTurnMessage();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'research this' }],
        });

        const reminderPart = capture.parts.find(
          (p) => p.text && p.text.includes('Plan mode is active'),
        );
        expect(reminderPart).toBeTruthy();
        expect(reminderPart!.text).toContain('exit_plan_mode');
        // Reminder comes before the user text, matching client.ts ordering.
        const reminderIdx = capture.parts.indexOf(reminderPart!);
        const userIdx = capture.parts.findIndex(
          (p) => p.text === 'research this',
        );
        expect(reminderIdx).toBeLessThan(userIdx);
      });

      it('does not prepend plan-mode reminder in default approval mode', async () => {
        mockConfig.getApprovalMode = vi
          .fn()
          .mockReturnValue(ApprovalMode.DEFAULT);
        const capture = captureFirstTurnMessage();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hi' }],
        });

        const hasPlanReminder = capture.parts.some(
          (p) => p.text && p.text.includes('Plan mode is active'),
        );
        expect(hasPlanReminder).toBe(false);
      });
    });

    describe('ask_user_question cancellation turn stop', () => {
      function createAskUserQuestionResponseStream() {
        return createStreamWithChunks([
          {
            type: core.StreamEventType.CHUNK,
            value: {
              usageMetadata: {
                totalTokenCount: 10,
                promptTokenCount: 5,
              },
              functionCalls: [
                {
                  id: 'ask-user-question-call',
                  name: core.ToolNames.ASK_USER_QUESTION,
                  args: {
                    questions: [{ header: 'Continue?', question: 'Continue?' }],
                  },
                },
              ],
            },
          },
        ]);
      }

      async function* createAbortingEmptyStream() {
        await session.cancelPendingPrompt();
        yield* createEmptyStream();
      }

      it('ends the turn after cancelled ask_user_question with the follow-up kept', async () => {
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, vi.fn()),
        );
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome: { outcome: 'cancelled' },
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createAskUserQuestionResponseStream());
        vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
          messages: ['follow-up while waiting'],
        });

        const promptPromise = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'question' }],
        });

        await expect(promptPromise).resolves.toEqual({
          stopReason: 'end_turn',
        });
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'ask-user-question-call',
                name: core.ToolNames.ASK_USER_QUESTION,
              }),
            }),
            {
              text: '\n[User message received during tool execution]: follow-up while waiting',
            },
          ],
        });
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            {
              text: '\n[User message received during tool execution]: follow-up while waiting',
            },
          ],
          'follow-up while waiting',
        );
      });

      it('lets cron stop after cancelled ask_user_question', async () => {
        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn((callback: (job: { prompt: string }) => void) => {
            callback({ prompt: 'scheduled question' });
          }),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, vi.fn()),
        );
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome: { outcome: 'cancelled' },
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAskUserQuestionResponseStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start cron' }],
        });

        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
        });

        const internals = session as unknown as {
          cronCompletion: Promise<void> | null;
        };
        await vi.waitFor(() => {
          expect(internals.cronCompletion).toBeNull();
        });
      });

      it('ends Stop-hook continuation after cancelled ask_user_question', async () => {
        const execute = vi.fn();
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, execute),
        );
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome: { outcome: 'cancelled' },
        });
        const messageBus = {
          request: vi
            .fn()
            .mockResolvedValueOnce({
              success: true,
              output: {
                decision: 'block',
                reason: 'Continue after Stop hook',
              },
            })
            .mockResolvedValueOnce({
              success: true,
              output: {},
            }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'response text' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAskUserQuestionResponseStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(execute).not.toHaveBeenCalled();
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(
          messageBus.request.mock.calls.filter(
            ([request]) =>
              typeof request === 'object' &&
              request !== null &&
              'eventName' in request &&
              request.eventName === 'Stop',
          ),
        ).toHaveLength(1);
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'ask-user-question-call',
                name: core.ToolNames.ASK_USER_QUESTION,
              }),
            }),
          ],
        });
      });

      it('preserves parent cancellation during Stop-hook permission', async () => {
        const execute = vi.fn();
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, execute),
        );
        vi.mocked(mockClient.requestPermission).mockImplementationOnce(
          () => new Promise(() => {}),
        );
        const messageBus = {
          request: vi.fn().mockResolvedValueOnce({
            success: true,
            output: {
              decision: 'block',
              reason: 'Continue after Stop hook',
            },
          }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'response text' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAskUserQuestionResponseStream());

        const prompt = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });
        await vi.waitFor(() => {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        });
        await session.cancelPendingPrompt();

        await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
        expect(execute).not.toHaveBeenCalled();
      });

      it('reports cancellation when abort lands between Stop-hook iterations', async () => {
        const messageBus = {
          request: vi.fn().mockResolvedValueOnce({
            success: true,
            output: {
              decision: 'block',
              reason: 'Continue after Stop hook',
            },
          }),
        };
        mockConfig.getMessageBus = vi.fn().mockReturnValue(messageBus);
        mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(false);
        mockConfig.hasHooksForEvent = vi
          .fn()
          .mockImplementation((eventName: string) => eventName === 'Stop');
        mockChat.getHistory = vi
          .fn()
          .mockReturnValue([
            { role: 'model', parts: [{ text: 'response text' }] },
          ]);
        mockChat.getLastModelMessageText = vi
          .fn()
          .mockReturnValue('response text');
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAbortingEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'cancelled' });
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(messageBus.request).toHaveBeenCalledTimes(1);
      });

      it('ends background notification processing after cancelled ask_user_question', async () => {
        const execute = vi.fn();
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, execute),
        );
        vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
          outcome: { outcome: 'cancelled' },
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAskUserQuestionResponseStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start background work' }],
        });

        const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
          .calls[0][0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string; toolUseId?: string },
        ) => void;

        callback('done', '<task-notification />', {
          agentId: 'agent-1',
          status: 'completed',
        });

        await vi.waitFor(() => {
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            {
              sessionId: 'test-session-id',
              reason: 'end_turn',
              source: 'background_notification',
              turnId: expect.stringMatching(
                /^test-session-id########notification[\w-]+$/,
              ),
            },
          );
        });

        expect(execute).not.toHaveBeenCalled();
        expect(mockChat.addHistory).toHaveBeenCalledWith({
          role: 'user',
          parts: [
            expect.objectContaining({
              functionResponse: expect.objectContaining({
                id: 'ask-user-question-call',
                name: core.ToolNames.ASK_USER_QUESTION,
              }),
            }),
          ],
        });
      });

      it('reports cancellation while a background notification awaits permission', async () => {
        const execute = vi.fn();
        mockToolRegistry.getTool.mockReturnValue(
          mockConfirmingTool(core.ToolNames.ASK_USER_QUESTION, execute),
        );
        vi.mocked(mockClient.requestPermission).mockImplementationOnce(
          () => new Promise(() => {}),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAskUserQuestionResponseStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start background work' }],
        });

        const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
          .calls[0][0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string; toolUseId?: string },
        ) => void;
        callback('done', '<task-notification />', {
          agentId: 'agent-1',
          status: 'completed',
        });
        await vi.waitFor(() => {
          expect(mockClient.requestPermission).toHaveBeenCalledOnce();
        });
        await session.cancelPendingPrompt();

        await vi.waitFor(() => {
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            {
              sessionId: 'test-session-id',
              reason: 'cancelled',
              source: 'background_notification',
              turnId: expect.stringMatching(
                /^test-session-id########notification[\w-]+$/,
              ),
            },
          );
        });
        expect(execute).not.toHaveBeenCalled();
      });

      it('reports cancellation when a background stream ends after abort', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(createAbortingEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'start background work' }],
        });

        const callback = mockBackgroundTaskRegistry.setNotificationCallback.mock
          .calls[0][0] as (
          displayText: string,
          modelText: string,
          meta: { agentId: string; status: string; toolUseId?: string },
        ) => void;
        callback('done', '<task-notification />', {
          agentId: 'agent-1',
          status: 'completed',
        });

        await vi.waitFor(() => {
          expect(mockClient.extNotification).toHaveBeenCalledWith(
            '_qwencode/end_turn',
            {
              sessionId: 'test-session-id',
              reason: 'cancelled',
              source: 'background_notification',
              turnId: expect.stringMatching(
                /^test-session-id########notification[\w-]+$/,
              ),
            },
          );
        });
      });
    });
  });
});
