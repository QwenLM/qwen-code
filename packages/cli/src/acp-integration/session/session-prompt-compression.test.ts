/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  debugLoggerWarnSpy,
  debugLoggerDebugSpy,
  runVisionBridgeSpy,
  createEmptyStream,
  createStreamWithChunks,
  createOverLimitUsageSendStream,
  setupVisionRouteOverrideMocks,
  expectCompressBeforeSend,
  mockChat,
  mockConfig,
  mockClient,
  mockSettings,
  session,
  mockChatRecordingService,
  mockLlmClient,
  mockBackgroundTaskRegistry,
  mockToolRegistry,
  firstSentMessage,
  textParts,
  setTestSession,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Session } from './Session.js';
import * as sessionReferences from './session-references.js';

import { TEXT_ATTACHMENT_METADATA } from '@qwen-code/qwen-code-core/services/text-attachment-context.js';
import { markApiHistoryPrompt } from '@qwen-code/qwen-code-core/services/session-api-history.js';

import type { Content, Part } from '@google/genai';
import type { LlmChat } from '@qwen-code/qwen-code-core';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';

import type { PromptRequest } from '@agentclientprotocol/sdk';

import * as nonInteractiveCliCommands from '../../nonInteractiveCliCommands.js';
import { CommandKind } from '../../ui/commands/types.js';

import { DAEMON_INPUT_ANNOTATIONS_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';

describe('Session', () => {
  setupSessionTests();

  describe('prompt', () => {
    describe('auto-compress', () => {
      it('runs automatic compression before sending an ACP prompt', async () => {
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledWith(
          'test-session-id########1',
          false,
          expect.any(AbortSignal),
        );

        const sendMessageStream = mockChat.sendMessageStream as ReturnType<
          typeof vi.fn
        >;
        expectCompressBeforeSend(
          mockLlmClient.tryCompressChat,
          sendMessageStream,
          0,
        );
      });

      it('uses the current chat after automatic compression replaces it', async () => {
        const compressedChat = {
          sendMessageStream: vi.fn().mockResolvedValue(createEmptyStream()),
          addHistory: vi.fn(),
          getHistory: vi.fn().mockReturnValue([]),
          getHistoryShallow: vi.fn().mockReturnValue([]),
          getLastModelMessageText: vi.fn().mockReturnValue(''),
        } as unknown as LlmChat;

        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        mockLlmClient.tryCompressChat.mockImplementation(async () => {
          mockLlmClient.getChat.mockReturnValue(compressedChat);
          return {
            originalTokenCount: 1000,
            newTokenCount: 200,
            compressionStatus: core.CompressionStatus.COMPRESSED,
          };
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(compressedChat.sendMessageStream).toHaveBeenCalledWith(
          'qwen3-code-plus',
          {
            message: expect.any(Array),
            config: { abortSignal: expect.any(AbortSignal) },
          },
          'test-session-id########1',
          undefined,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: 'test-session-id########1',
          },
        );
      });

      it('describes an automatic notes rollover without claiming a summary', async () => {
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 1200,
          newTokenCount: 450,
          compressionStatus: core.CompressionStatus.COMPRESSED,
          strategy: 'notes',
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Started a new context from local notes (1200 to 450 tokens). Earlier evidence remains available in session history.',
            },
          },
        });
      });

      it('emits an ACP-visible update when automatic compression succeeds', async () => {
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 1200,
          newTokenCount: 450,
          compressionStatus: core.CompressionStatus.COMPRESSED,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'IMPORTANT: This conversation approached the input token limit for qwen3-code-plus. ' +
                'A compressed context will be sent for future messages (compressed from: 1200 to 450 tokens).',
            },
          },
        });
      });

      it('labels the notice as screenshot-triggered when triggerReason is image_overflow', async () => {
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 1200,
          newTokenCount: 450,
          compressionStatus: core.CompressionStatus.COMPRESSED,
          triggerReason: 'image_overflow',
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'IMPORTANT: This conversation accumulated enough tool screenshots to trigger compaction for qwen3-code-plus. ' +
                'A compressed context will be sent for future messages (compressed from: 1200 to 450 tokens).',
            },
          },
        });
      });

      it('marks estimated compression counts in the ACP notice (#9309)', async () => {
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 26600,
          newTokenCount: 14500,
          originalTokenCountIsEstimated: true,
          newTokenCountIsEstimated: false,
          compressionStatus: core.CompressionStatus.COMPRESSED,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'IMPORTANT: This conversation approached the input token limit for qwen3-code-plus. ' +
                'A compressed context will be sent for future messages (compressed from: ~26600 to 14500 tokens).',
            },
          },
        });
      });

      it('continues sending when automatic compression fails', async () => {
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledWith(
          'test-session-id########1',
          false,
          expect.any(AbortSignal),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          'qwen3-code-plus',
          {
            message: expect.any(Array),
            config: { abortSignal: expect.any(AbortSignal) },
          },
          'test-session-id########1',
          undefined,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: 'test-session-id########1',
          },
        );
      });

      it('does not use global UI telemetry when compression fails before local token counts exist', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        vi.spyOn(
          core.uiTelemetryService,
          'getLastPromptTokenCount',
        ).mockReturnValue(101);
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith(
          expect.objectContaining({
            update: expect.objectContaining({
              sessionUpdate: 'agent_message_chunk',
              content: expect.objectContaining({
                text: expect.stringContaining('Session token limit exceeded'),
              }),
            }),
          }),
        );
      });

      it('does not drop a route-B send using a stale route-A token count after a model switch (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        // ACP model switches keep the same LlmChat instance, so only the
        // route identity changes — the chat-instance reset in the session's
        // token cache never fires (#9529, follow-up to #9454/#9506).
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        // Prompt 1 on route A: an API-reported count lands in the session's
        // private token cache.
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        // Switch to route B on the same chat instance.
        routeIdentity = 'route-b';

        // Prompt 2 on route B reaches the session-token-limit gate without
        // compression info (compression throws), so the gate falls back to the
        // cached count. The stale route-A count (101 > 100) must not drop a
        // route-B send.
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('still intercepts a same-route send whose recorded count exceeds the session token limit (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        // The route never changes, so the route-scoped cache must keep the
        // recorded count and let the gate trip exactly as it did before #9529.
        mockConfig.getModelRouteIdentity = vi.fn(() => 'route-a');

        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        // Same route, compression throws → the gate reads the recorded
        // same-route count (101 > 100) and must still drop the send.
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'requestRoute=route-a, activeModel=qwen3-code-plus',
          ),
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('does not drop a returning route send on a stale count after in-send compression rewrote the history (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        // Prompt 1 on route A: an API-reported over-limit count (101) lands
        // in the session's route-scoped cache.
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  usageMetadata: {
                    totalTokenCount: 101,
                    promptTokenCount: 101,
                  },
                },
              },
            ]),
          )
          // Prompt 2 on route B trips an in-send compression inside
          // LlmChat.sendMessageStream (hard-tier rescue / reactive
          // overflow). LlmChat clears its own keyed counts when it
          // surfaces the COMPRESSED event; the session's fallback cache
          // must be invalidated at the same point, or route A's stale
          // pre-compression count survives the rewrite.
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.COMPRESSED,
                info: {
                  originalTokenCount: 101,
                  newTokenCount: 40,
                  compressionStatus: core.CompressionStatus.COMPRESSED,
                },
              },
            ]),
          )
          // Prompt 3 back on route A: an empty stream.
          .mockResolvedValueOnce(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        // Switch to route B on the same chat instance; its send compresses
        // in-send.
        routeIdentity = 'route-b';
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        // Back to route A while compression fails (rate limited): the gate
        // falls back to the cache, which must no longer hold route A's
        // stale pre-compression count (101 > 100) — the shared history was
        // rewritten to 40 tokens by route B's in-send compression, so the
        // send must go out.
        routeIdentity = 'route-a';
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'third' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(3);
      });

      it('does not drop a send using another route token count (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        routeIdentity = 'route-b';
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('does not drop a runtime-scoped override using the active route count (#9529)', async () => {
        const resolveForModel = setupVisionRouteOverrideMocks(mockConfig);

        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockRejectedValueOnce(new Error('compression rate limited'));
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'primary route' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [
              { type: 'text', text: 'look at this' },
              { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
            ],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(resolveForModel).toHaveBeenCalledWith(
          'vision-agent\0https://vision.example.com/v1',
          {
            failClosed: true,
          },
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('fails closed when runtime-scoped route resolution rejects (#9529)', async () => {
        setupVisionRouteOverrideMocks(
          mockConfig,
          vi.fn().mockRejectedValue(new Error('runtime unavailable')),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [
              { type: 'text', text: 'look at this' },
              { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
            ],
          }),
        ).rejects.toThrow('runtime unavailable');

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('records an override send usage under the override route so the next same-override send trips the gate (#9529)', async () => {
        // Full-turn vision selector: an image turn is sent under the \0 exact
        // route override — a different route than the active one, driven
        // through fullTurnModelOverride, which Session.prompt consumes.
        setupVisionRouteOverrideMocks(mockConfig);

        const visionPrompt: PromptRequest = {
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: 'look at this' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          ],
        };

        // First override send goes out (compression info under the limit) and
        // streams usage metadata over the limit; the count must be recorded
        // under the override route key, not the active route's.
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(session.prompt(visionPrompt)).resolves.toEqual({
          stopReason: 'end_turn',
        });
        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          'vision-agent\0https://vision.example.com/v1\0',
          expect.any(Object),
          expect.any(String),
          undefined,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: 'test-session-id########1',
          },
        );

        // Second same-override send: compression throws, so the gate falls
        // back to the cached count — which must be the first send's 101
        // recorded under the override route (101 > 100 → drop). If the record
        // had gone under the active route instead, the override-route cache
        // would be empty and this send would wrongly go out.
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );

        await expect(session.prompt(visionPrompt)).resolves.toEqual({
          stopReason: 'max_tokens',
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('records a Stop-hook continuation usage under the continuation request route so the next same-route send trips the gate (#9529)', async () => {
        setupVisionRouteOverrideMocks(mockConfig);
        // The Stop hook blocks the first end-turn so the over-limit usage
        // arrives on the continuation send inside #runStopContinuation; the
        // second hook call lets the turn finish.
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

        const visionPrompt: PromptRequest = {
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: 'look at this' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          ],
        };

        // The primary override send completes without usage metadata; the
        // continuation send then streams the over-limit usage, which must be
        // recorded under the continuation's request route (the override
        // route), not the active route's.
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  candidates: [
                    {
                      content: { parts: [{ text: 'response text' }] },
                      finishReason: 'STOP',
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  usageMetadata: {
                    totalTokenCount: 101,
                    promptTokenCount: 101,
                  },
                },
              },
            ]),
          );

        await expect(session.prompt(visionPrompt)).resolves.toEqual({
          stopReason: 'end_turn',
        });
        // Both sends went out under the \0 exact-route override.
        expect(mockChat.sendMessageStream).toHaveBeenCalledWith(
          'vision-agent\0https://vision.example.com/v1\0',
          expect.any(Object),
          expect.any(String),
          undefined,
          {
            isSessionTurn: true,
            retractToolCallsOnRetry: true,
            promptId: expect.any(String),
          },
        );
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);

        // Next same-override send: compression throws, so the gate falls
        // back to the cached count — which must be the continuation send's
        // 101 recorded under the override route (101 > 100 → drop). If the
        // continuation record had gone under the active route instead, the
        // override-route cache would be empty and this send would wrongly
        // go out.
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );

        await expect(session.prompt(visionPrompt)).resolves.toEqual({
          stopReason: 'max_tokens',
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('retains a returning route token count after an A-B-A switch (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        routeIdentity = 'route-b';
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        routeIdentity = 'route-a';
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'third' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('records a cron tick usage under the request route even if the route switches mid-stream (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        const scheduler = {
          size: 1,
          hasPendingWork: true,
          start: vi.fn((callback: (job: { prompt: string }) => void) => {
            callback({ prompt: 'scheduled prompt' });
          }),
          stop: vi.fn(),
          getExitSummary: vi.fn().mockReturnValue(undefined),
        };
        mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
        mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);

        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            (async function* () {
              yield {
                type: core.StreamEventType.CHUNK,
                value: {
                  usageMetadata: {
                    totalTokenCount: 101,
                    promptTokenCount: 101,
                  },
                },
              };
              // A model switch landing between request and record: the
              // request route key was captured before this stream started,
              // so the over-limit usage above must still be keyed under it.
              routeIdentity = 'route-b';
            })(),
          );

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          const internals = session as unknown as {
            lastPromptTokenCount: number;
            lastPromptTokenCountRouteKey: string | undefined;
          };
          expect(internals.lastPromptTokenCountRouteKey).toBe('route-a');
          expect(internals.lastPromptTokenCount).toBe(101);
        });
      });

      it('records a background-notification usage under the request route even if the route switches mid-stream (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(
            (async function* () {
              yield {
                type: core.StreamEventType.CHUNK,
                value: {
                  usageMetadata: {
                    totalTokenCount: 101,
                    promptTokenCount: 101,
                  },
                },
              };
              // A model switch landing between request and record: the
              // request route key was captured before this stream started,
              // so the over-limit usage above must still be keyed under it.
              routeIdentity = 'route-b';
            })(),
          );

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

        callback(
          'Background agent "worker" completed.',
          '<task-notification><status>completed</status></task-notification>',
          {
            agentId: 'agent-1',
            status: 'completed',
            toolUseId: 'tool-1',
          },
        );

        await vi.waitFor(() => {
          expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
          const internals = session as unknown as {
            lastPromptTokenCount: number;
            lastPromptTokenCountRouteKey: string | undefined;
          };
          expect(internals.lastPromptTokenCountRouteKey).toBe('route-a');
          expect(internals.lastPromptTokenCount).toBe(101);
        });
      });

      it('evicts the oldest route count once the retained-route budget is exhausted (#9529)', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-0';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);

        // Record an over-limit count under nine distinct route keys on the
        // same chat instance — one more than the retained-route budget, so
        // the oldest entry must be evicted instead of growing unbounded.
        const sendStreamMock = vi.fn();
        for (let i = 1; i <= 9; i += 1) {
          sendStreamMock.mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  usageMetadata: {
                    totalTokenCount: 101,
                    promptTokenCount: 101,
                  },
                },
              },
            ]),
          );
        }
        sendStreamMock.mockResolvedValueOnce(createEmptyStream());
        mockChat.sendMessageStream = sendStreamMock;

        for (let i = 1; i <= 9; i += 1) {
          routeIdentity = `route-${i}`;
          mockLlmClient.tryCompressChat.mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          });
          await expect(
            session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: `prompt ${i}` }],
            }),
          ).resolves.toEqual({ stopReason: 'end_turn' });
        }

        // The evicted oldest route (route-1) reads back no cached count, so
        // a send on it must go out instead of tripping the gate.
        routeIdentity = 'route-1';
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'evicted route' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        // A retained route (route-2) still trips the gate from the cache.
        routeIdentity = 'route-2';
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'retained route' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        // Nine recording sends plus the evicted-route send; the
        // retained-route send was dropped by the gate.
        expect(sendStreamMock).toHaveBeenCalledTimes(10);
      });

      it('returns cancelled when automatic compression is aborted', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat.mockImplementation(
          async (_promptId: string, _force: boolean, signal: AbortSignal) =>
            new Promise((_, reject) => {
              signal.addEventListener('abort', () => {
                const abortError = new Error('aborted');
                abortError.name = 'AbortError';
                reject(abortError);
              });
            }),
        );
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        const promptPromise = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });
        await vi.waitFor(() => {
          expect(mockLlmClient.tryCompressChat).toHaveBeenCalled();
        });

        await session.cancelPendingPrompt();

        await expect(promptPromise).resolves.toEqual({
          stopReason: 'cancelled',
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockChat.addHistory).toHaveBeenCalledWith(
          expect.objectContaining({
            role: 'user',
            parts: expect.any(Array),
          }),
        );
        expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'Session token limit exceeded: 101 tokens > 100 limit. ' +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          },
        });
      });

      it('returns cancelled when a cancel lands in the override route-key resolution window (#9529)', async () => {
        // First override send records an over-limit count under the
        // override route; on the second same-override send the route-key
        // resolution outlives a cancel. The abort re-check after the
        // resolution must win over the session-token-limit gate (101 > 100
        // cached), which would otherwise mislabel the cancel as
        // 'max_tokens' and drop the user turn from history.
        setupVisionRouteOverrideMocks(mockConfig);

        const visionPrompt: PromptRequest = {
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: 'look at this' },
            { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
          ],
        };

        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(session.prompt(visionPrompt)).resolves.toEqual({
          stopReason: 'end_turn',
        });

        // Second same-override send: compression fails so the gate falls
        // back to the cached over-limit count, and the route-key
        // resolution hangs until released — the cancel lands inside that
        // window and the resolver settles only afterwards.
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(
          new Error('compression rate limited'),
        );
        let releaseRouteResolution!: () => void;
        const resolveForModel = vi.fn().mockImplementation(
          () =>
            new Promise<{
              contentGenerator: Record<string, never>;
              contentGeneratorConfig: { model: string };
              model: string;
            }>((resolve) => {
              releaseRouteResolution = () =>
                resolve({
                  contentGenerator: {},
                  contentGeneratorConfig: { model: 'vision-agent' },
                  model: 'vision-agent',
                });
            }),
        );
        mockConfig.getBaseLlmClient = vi
          .fn()
          .mockReturnValue({ resolveForModel });

        const promptPromise = session.prompt(visionPrompt);
        await vi.waitFor(() => {
          expect(resolveForModel).toHaveBeenCalled();
        });

        await session.cancelPendingPrompt();
        releaseRouteResolution();

        await expect(promptPromise).resolves.toEqual({
          stopReason: 'cancelled',
        });
        // The send never went out; the cancelled user turn was restored to
        // history and no token-limit diagnostic was emitted.
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(mockChat.addHistory).toHaveBeenCalledWith(
          expect.objectContaining({
            role: 'user',
            parts: expect.any(Array),
          }),
        );
        expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'Session token limit exceeded: 101 tokens > 100 limit. ' +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          },
        });
      });

      it('surfaces an automatic compression AbortError without an aborted signal', async () => {
        const error = new Error('compression transport aborted unexpectedly');
        error.name = 'AbortError';
        mockLlmClient.tryCompressChat.mockRejectedValueOnce(error);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).rejects.toThrow('compression transport aborted unexpectedly');

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('uses compression token info instead of global UI telemetry for the session limit', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        vi.spyOn(
          core.uiTelemetryService,
          'getLastPromptTokenCount',
        ).mockReturnValue(999);
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 50,
          newTokenCount: 50,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('falls back to the previous prompt token count when compression returns zero token info', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat.mockResolvedValue({
          originalTokenCount: 0,
          newTokenCount: 0,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('does not gate on the pre-compression count when compressed token info is zero', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockResolvedValueOnce({
            originalTokenCount: 1200,
            newTokenCount: 0,
            compressionStatus: core.CompressionStatus.COMPRESSED,
          });
        mockChat.sendMessageStream = createOverLimitUsageSendStream();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'first' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        // The second send arrives with a successful COMPRESSED whose fresh
        // count is unknown (0). The compression just rewrote the shared
        // history, so the previously recorded count (101) measures
        // destroyed history and must not drop the send — mirroring
        // LlmChat, which clears its keyed counts on COMPRESSED (#9529).
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'second' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('records prompt token count instead of total token count for later session-limit checks', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 0,
            newTokenCount: 0,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockRejectedValueOnce(new Error('compression unavailable'));
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(
            createStreamWithChunks([
              {
                type: core.StreamEventType.CHUNK,
                value: {
                  usageMetadata: {
                    totalTokenCount: 500,
                    promptTokenCount: 50,
                  },
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'long response' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'next prompt' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('resets session-local route counts when the active chat instance changes', async () => {
        const clearedChat = {
          sendMessageStream: vi.fn().mockResolvedValue(createEmptyStream()),
          addHistory: vi.fn(),
          getHistory: vi.fn().mockReturnValue([]),
          getHistoryShallow: vi.fn().mockReturnValue([]),
          getLastModelMessageText: vi.fn().mockReturnValue(''),
        } as unknown as LlmChat;
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        let routeIdentity = 'route-a';
        mockConfig.getModelRouteIdentity = vi.fn(() => routeIdentity);
        mockLlmClient.tryCompressChat
          .mockResolvedValueOnce({
            originalTokenCount: 50,
            newTokenCount: 50,
            compressionStatus: core.CompressionStatus.NOOP,
          })
          .mockRejectedValueOnce(new Error('compression unavailable'))
          .mockRejectedValueOnce(new Error('compression unavailable'));
        mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                usageMetadata: {
                  totalTokenCount: 500,
                  promptTokenCount: 101,
                },
              },
            },
          ]),
        );

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'before clear' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        mockLlmClient.getChat.mockReturnValue(clearedChat);
        routeIdentity = 'route-b';

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'after clear' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        routeIdentity = 'route-a';
        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'back to route A' }],
          }),
        ).resolves.toEqual({ stopReason: 'end_turn' });

        expect(clearedChat.sendMessageStream).toHaveBeenCalledTimes(2);
      });

      it('continues sending when the compression notification fails', async () => {
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 1200,
          newTokenCount: 450,
          compressionStatus: core.CompressionStatus.COMPRESSED,
        });
        mockClient.sessionUpdate = vi
          .fn()
          .mockResolvedValueOnce(undefined) // emitUserMessage
          .mockRejectedValueOnce(new Error('client disconnected'));
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'hello' }],
        });

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
      });

      it('stops before sending when the compressed prompt exceeds the session token limit', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 1200,
          newTokenCount: 101,
          compressionStatus: core.CompressionStatus.COMPRESSED,
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(mockLlmClient.tryCompressChat).toHaveBeenCalled();
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockChat.addHistory).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).not.toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'IMPORTANT: This conversation approached the input token limit for qwen3-code-plus. ' +
                'A compressed context will be sent for future messages (compressed from: 1200 to 101 tokens).',
            },
          },
        });
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text:
                'Session token limit exceeded: 101 tokens > 100 limit. ' +
                'Please start a new session or increase the sessionTokenLimit in your settings.json.',
            },
          },
        });
      });

      it('stops without throwing when the token-limit diagnostic fails', async () => {
        mockConfig.getSessionTokenLimit = vi.fn().mockReturnValue(100);
        mockLlmClient.tryCompressChat.mockResolvedValueOnce({
          originalTokenCount: 101,
          newTokenCount: 101,
          compressionStatus: core.CompressionStatus.NOOP,
        });
        mockClient.sessionUpdate = vi
          .fn()
          .mockResolvedValueOnce(undefined) // emitUserMessage
          .mockRejectedValueOnce(new Error('client disconnected'));
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'hello' }],
          }),
        ).resolves.toEqual({ stopReason: 'max_tokens' });

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockChat.addHistory).not.toHaveBeenCalled();
      });

      it('also runs automatic compression before tool response follow-up sends', async () => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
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

        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.tryCompressChat).toHaveBeenCalledTimes(2);
        expect(mockLlmClient.tryCompressChat).toHaveBeenNthCalledWith(
          2,
          'test-session-id########1',
          false,
          expect.any(AbortSignal),
        );

        const sendMessageStream = mockChat.sendMessageStream as ReturnType<
          typeof vi.fn
        >;
        expectCompressBeforeSend(
          mockLlmClient.tryCompressChat,
          sendMessageStream,
          1,
        );
      });

      it.each([false, true])('keeps mid-turn input (stop=%s)', async (stop) => {
        const text = '  please also check @session:Prior  ';
        const referenceId = '1933f6ea-19cb-4dd7-a676-3d40f5786825';
        const references = [{ session_id: referenceId, title: 'Prior' }];
        let startLookup!: () => void;
        let finishLookup!: (value: typeof references) => void;
        const lookupStarted = new Promise<void>((resolve) => {
          startLookup = resolve;
        });
        const unfinishedLookup = new Promise<typeof references>((resolve) => {
          finishLookup = resolve;
        });
        const resolveReference = vi
          .spyOn(sessionReferences, 'resolveSessionReferences')
          .mockImplementation(async () => {
            startLookup();
            return stop ? unfinishedLookup : references;
          });
        const todoReminder =
          '<system-reminder>unfinished todo: check tests</system-reminder>';
        const activeTodoReminders = new Map<string, string>();
        vi.mocked(mockConfig.takeActiveTodoReminder).mockImplementation(
          (promptId) => activeTodoReminders.get(promptId),
        );
        vi.mocked(mockConfig.setActiveTodoReminder).mockImplementation(
          (promptId, reminder) => {
            if (reminder) activeTodoReminders.set(promptId, reminder);
          },
        );
        const executeSpy = vi.fn().mockImplementation(async () => {
          const promptId = core.promptIdContext.getStore();
          if (promptId) {
            mockConfig.setActiveTodoReminder(promptId, todoReminder);
          }
          return {
            llmContent: 'file contents',
            returnDisplay: 'file contents',
          };
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        let readSessionTool: sessionReferences.ReadSessionTool | undefined;
        mockToolRegistry.registerTool.mockImplementation((value) => {
          readSessionTool = value;
        });
        mockToolRegistry.getTool.mockImplementation((name: string) =>
          name === sessionReferences.READ_SESSION_TOOL_NAME
            ? readSessionTool
            : tool,
        );
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          messages: [text],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        const turn = session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          },
          { version: 1, sessionId: 'test-session-id', promptId: 'rpc-drain' },
        );
        const midTurnPart = {
          text: `\n[User message received during tool execution]: ${text}`,
        };
        if (stop) {
          await lookupStarted;
          await session.cancelPendingPrompt();
          expect(await turn).toMatchObject({ stopReason: 'cancelled' });
          finishLookup(references);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(mockToolRegistry.registerTool).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith([midTurnPart], text);
          return;
        }
        await turn;

        expect(mockClient.extMethod).toHaveBeenCalledWith(
          'craft/drainMidTurnQueue',
          {
            sessionId: 'test-session-id',
            promptId: 'rpc-drain',
          },
        );
        const secondCall = vi.mocked(mockChat.sendMessageStream).mock.calls[1];
        const nextMessage = secondCall?.[1].message as Part[];
        const functionResponseIndex = nextMessage.findIndex(
          (part) => part.functionResponse !== undefined,
        );
        const reminderIndex = nextMessage.findIndex(
          (part) => part.text === todoReminder,
        );
        const midTurnIndex = nextMessage.findIndex(
          (part) => part.text === midTurnPart.text,
        );
        expect(functionResponseIndex).toBeGreaterThanOrEqual(0);
        expect(reminderIndex).toBeGreaterThan(functionResponseIndex);
        expect(midTurnIndex).toBeGreaterThan(reminderIndex);
        const reference = nextMessage[midTurnIndex + 1];
        expect(reference).toEqual({
          text: expect.stringContaining(JSON.stringify(references)),
        });
        expect(mockToolRegistry.unregisterTool).toHaveBeenCalledWith(
          'read_session',
        );
        expect(resolveReference).toHaveBeenCalledWith(
          text,
          mockConfig,
          expect.any(AbortSignal),
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith([midTurnPart, reference], text);
      });

      it('injects drained structured mid-turn user messages with images', async () => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
        mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
          id: 'vision-agent',
          baseUrl: 'https://vision.example.com/v1',
          agentCapable: true,
        });
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                { type: 'text', text: 'please inspect this image' },
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'iVBORw0KGgo=',
                },
                {
                  type: 'resource',
                  resource: {
                    uri: 'attachment:///mixed-notes.txt',
                    mimeType: 'text/plain',
                    text: 'mixed private contents',
                  },
                },
                {
                  type: 'resource',
                  resource: {
                    uri: 'attachment:///mixed.pdf',
                    mimeType: 'application/pdf',
                    blob: 'AP8B',
                  },
                },
                {
                  type: 'audio',
                  mimeType: 'audio/wav',
                  data: 'UklGRgAAAA==',
                },
                {
                  type: 'image',
                  mimeType: 'text/html',
                  data: '<script>alert(1)</script>',
                },
                {
                  type: 'audio',
                  mimeType: 'text/plain',
                  data: 'not-audio',
                },
                {
                  type: 'video',
                  mimeType: 'video/mp4',
                  data: 'not-supported',
                },
              ],
              displayText: 'please inspect this image',
              attachmentReferences: [
                {
                  type: 'image',
                  attachmentId: 'image-1',
                  mimeType: 'image/png',
                  size: 8,
                },
                {
                  type: 'resource',
                  attachmentId: 'mixed-notes.txt',
                  mimeType: 'text/plain',
                  size: 22,
                },
                {
                  type: 'resource',
                  attachmentId: 'mixed.pdf',
                  mimeType: 'application/pdf',
                  size: 3,
                },
              ],
            },
            {
              content: [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'cHVyZS1pbWFnZQ==',
                  _meta: {
                    'qwen.daemon.attachmentContext':
                      'Attachment absolutePath: /tmp/image-2.png',
                  },
                },
              ],
              displayText: '',
              attachmentReferences: [
                {
                  type: 'image',
                  attachmentId: 'image-2',
                  mimeType: 'image/png',
                  size: 10,
                },
              ],
            },
            {
              content: [
                { type: 'text', text: 'inspect notes' },
                {
                  type: 'resource',
                  resource: {
                    uri: 'attachment:///notes.txt',
                    mimeType: 'text/plain',
                    text: 'private attachment contents',
                  },
                  _meta: {
                    'qwen.daemon.attachmentPath': path.join(
                      os.tmpdir(),
                      'notes.txt',
                    ),
                  },
                },
              ],
              displayText: 'inspect notes',
              attachmentReferences: [
                {
                  type: 'resource',
                  attachmentId: 'notes.txt',
                  mimeType: 'text/plain',
                  size: 27,
                },
              ],
            },
            {
              content: [
                {
                  type: 'resource',
                  resource: {
                    uri: 'attachment:///inline-only.txt',
                    mimeType: 'text/plain',
                    text: 'inline only contents',
                  },
                },
              ],
              displayText: '',
            },
          ],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        debugLoggerWarnSpy.mockClear();
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read file' }],
        });

        const audioFallbackPart = {
          text: '[Voice bridge could not transcribe attached audio: no voice model is configured. The audio content is unavailable; do not assume or invent what it says.]',
        };
        const midTurnParts: Part[] = [
          {
            text: '\n[User message received during tool execution]: please inspect this image@attachment:///mixed-notes.txt@attachment:///mixed.pdf',
          },
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'iVBORw0KGgo=',
            },
          },
          {
            inlineData: {
              mimeType: 'application/pdf',
              data: 'AP8B',
            },
          },
          audioFallbackPart,
        ];
        const secondCall = vi.mocked(mockChat.sendMessageStream).mock.calls[1];
        expect(secondCall?.[0]).toBe(
          'vision-agent\0https://vision.example.com/v1\0',
        );
        expect(secondCall?.[1].message).toEqual(
          expect.arrayContaining(midTurnParts),
        );
        expect(secondCall?.[1].message).toContainEqual({
          text: 'Attachment absolutePath: /tmp/image-2.png',
        });
        expect(secondCall?.[1].message).toContainEqual({
          text: 'File: attachment:///notes.txt\nprivate attachment contents',
          partMetadata: {
            [TEXT_ATTACHMENT_METADATA]: {
              uri: 'attachment:///notes.txt',
              absolutePath: path.join(os.tmpdir(), 'notes.txt'),
            },
          },
        });
        expect(runVisionBridgeSpy).not.toHaveBeenCalled();
        expect(secondCall?.[1].message).not.toEqual(
          expect.arrayContaining([
            {
              inlineData: {
                mimeType: 'text/html',
                data: '<script>alert(1)</script>',
              },
            },
          ]),
        );
        expect(secondCall?.[1].message).not.toEqual(
          expect.arrayContaining([
            {
              inlineData: {
                mimeType: 'text/plain',
                data: 'not-audio',
              },
            },
          ]),
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [midTurnParts[0], midTurnParts[3]],
          'please inspect this image',
          undefined,
          [
            {
              type: 'image',
              attachmentId: 'image-1',
              mimeType: 'image/png',
              size: 8,
            },
            {
              type: 'resource',
              attachmentId: 'mixed-notes.txt',
              mimeType: 'text/plain',
              size: 22,
            },
            {
              type: 'resource',
              attachmentId: 'mixed.pdf',
              mimeType: 'application/pdf',
              size: 3,
            },
          ],
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            {
              text: '\n[User message received during tool execution]: @attachment:///inline-only.txt',
            },
            {
              text: 'File: attachment:///inline-only.txt\ninline only contents',
            },
          ],
          '[User message with attachments]',
          undefined,
          undefined,
          { hasInlineTextAttachment: true, hasReferencedFileExpansion: false },
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage.mock.calls.flatMap(
            ([parts]) => parts,
          ),
        ).not.toContainEqual({
          text: 'File: attachment:///notes.txt\nprivate attachment contents',
        });
        expect(
          mockChatRecordingService.recordMidTurnUserMessage.mock.calls.flatMap(
            ([parts]) => parts,
          ),
        ).not.toContainEqual({
          text: 'File: attachment:///mixed-notes.txt\nmixed private contents',
        });
        expect(
          mockChatRecordingService.recordMidTurnUserMessage.mock.calls.flatMap(
            ([parts]) => parts,
          ),
        ).not.toContainEqual({
          inlineData: {
            mimeType: 'application/pdf',
            data: 'AP8B',
          },
        });
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            {
              text: expect.stringContaining(
                JSON.stringify(path.join(os.tmpdir(), 'notes.txt')),
              ),
            },
            {
              text: '\n[User message received during tool execution]: inspect notes@attachment:///notes.txt',
            },
          ],
          'inspect notes',
          undefined,
          [
            {
              type: 'resource',
              attachmentId: 'notes.txt',
              mimeType: 'text/plain',
              size: 27,
            },
          ],
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            { text: '\n[User message received during tool execution]: ' },
            { text: 'Attachment absolutePath: /tmp/image-2.png' },
          ],
          '',
          undefined,
          [
            {
              type: 'image',
              attachmentId: 'image-2',
              mimeType: 'image/png',
              size: 10,
            },
          ],
        );
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          'Unknown ContentBlock type: video',
        );
      });

      it.each(['inline image', 'image @ path'] as const)(
        'lets the vision bridge own the timeout for a mid-turn %s',
        async (source) => {
          const tempDir =
            source === 'image @ path'
              ? await fs.realpath(
                  await fs.mkdtemp(
                    path.join(os.tmpdir(), 'qwen-acp-mid-turn-image-'),
                  ),
                )
              : undefined;
          const imagePath = tempDir
            ? path.join(tempDir, 'image.png')
            : undefined;
          if (tempDir && imagePath) {
            await fs.writeFile(imagePath, 'image');
            mockConfig.getProjectRoot = vi.fn().mockReturnValue(tempDir);
            mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
              isPathWithinWorkspace: (pathSpec: string) =>
                path
                  .resolve(tempDir, pathSpec)
                  .startsWith(`${tempDir}${path.sep}`),
            });
          }
          const tool = {
            name: 'read_file',
            kind: core.Kind.Read,
            build: vi.fn().mockReturnValue({
              params: { path: '/tmp/test.txt' },
              getDefaultPermission: vi.fn().mockResolvedValue('allow'),
              getDescription: vi.fn().mockReturnValue('Read file'),
              toolLocations: vi.fn().mockReturnValue([]),
              execute: vi.fn().mockResolvedValue({
                llmContent: 'file contents',
                returnDisplay: 'file contents',
              }),
            }),
          };
          const timeoutController = new AbortController();
          const timeoutSpy = vi
            .spyOn(AbortSignal, 'timeout')
            .mockReturnValue(timeoutController.signal);
          const bridgeResult = {
            applied: true,
            status: 'ok' as const,
            parts: [{ text: '[transcribed image]' }],
            transcript: '[transcribed image]',
            convertedCount: 1,
            omittedCount: 0,
            modelId: 'vision-bridge',
          };
          let bridgeSignal: AbortSignal | undefined;
          let resolutionSignal: AbortSignal | undefined;
          let bridgeStarted!: () => void;
          let resolveBridge!: (result: typeof bridgeResult) => void;
          const bridgeStartedPromise = new Promise<void>((resolve) => {
            bridgeStarted = resolve;
          });
          const readManyFilesSpy = imagePath
            ? vi
                .spyOn(core, 'readManyFiles')
                .mockImplementation(async (_config, readOptions) => {
                  resolutionSignal = readOptions.signal;
                  return {
                    contentParts: {
                      inlineData: {
                        mimeType: 'image/png',
                        data: 'iVBORw0KGgo=',
                      },
                    },
                  } as Awaited<ReturnType<typeof core.readManyFiles>>;
                })
            : undefined;

          try {
            mockToolRegistry.getTool.mockReturnValue(tool);
            mockConfig.getApprovalMode = vi
              .fn()
              .mockReturnValue(ApprovalMode.YOLO);
            mockConfig.getEffectiveInputModalities = vi
              .fn()
              .mockReturnValue({});
            mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
              id: 'vision-bridge',
              baseUrl: 'https://vision.example.com/v1',
            });
            mockClient.extMethod = vi.fn().mockResolvedValue({
              items: [
                {
                  content: imagePath
                    ? [
                        {
                          type: 'text',
                          text: `please inspect @${imagePath}`,
                        },
                      ]
                    : [
                        { type: 'text', text: 'please inspect this image' },
                        {
                          type: 'image',
                          mimeType: 'image/png',
                          data: 'iVBORw0KGgo=',
                        },
                      ],
                  displayText: 'please inspect this image',
                },
              ],
            });
            runVisionBridgeSpy.mockImplementation(
              ({ signal }: { signal: AbortSignal }) =>
                new Promise((resolve) => {
                  bridgeSignal = signal;
                  resolveBridge = resolve;
                  bridgeStarted();
                }),
            );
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

            const prompt = session.prompt({
              sessionId: 'test-session-id',
              prompt: [{ type: 'text', text: 'read file' }],
            });
            await bridgeStartedPromise;
            timeoutController.abort(new Error('mid-turn resolution timed out'));

            const bridgeWasAborted = bridgeSignal?.aborted;
            resolveBridge(bridgeResult);
            await prompt;

            expect(bridgeWasAborted).toBe(false);
            if (resolutionSignal) expect(resolutionSignal.aborted).toBe(true);
            const secondCall = vi.mocked(mockChat.sendMessageStream).mock
              .calls[1];
            expect(
              textParts(secondCall?.[1].message as Part[]).some((text) =>
                text.includes('[transcribed image]'),
              ),
            ).toBe(true);
          } finally {
            timeoutSpy.mockRestore();
            readManyFilesSpy?.mockRestore();
            if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
          }
        },
      );

      it('records inline-media-only mid-turn messages with a placeholder display text', async () => {
        // An inline image with no text and no references must not record an
        // empty displayText: resume and replay would otherwise fall back to
        // the raw internal prefix carried by the recorded parts.
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
        mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
          id: 'vision-agent',
          baseUrl: 'https://vision.example.com/v1',
          agentCapable: true,
        });
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'aW5saW5lLW9ubHk=',
                },
              ],
              displayText: '',
            },
          ],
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

        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            {
              text: '\n[User message received during tool execution]: [User message with attachments]',
            },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'aW5saW5lLW9ubHk=',
              },
            },
          ],
          '[User message with attachments]',
        );
      });

      it('records a partially-referenced mid-turn message with the placeholder, never an empty displayText', async () => {
        // A message whose media references cover only a SUBSET of its image
        // blocks will NOT persist references (#buildMidTurnParts' count gate).
        // The display-text gate must agree and emit the attachments
        // placeholder — never '' — or replay/resume fall back to the recorded
        // parts and leak the raw internal prefix.
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
        mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
          id: 'vision-agent',
          baseUrl: 'https://vision.example.com/v1',
          agentCapable: true,
        });
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'aW1nMQ==',
                },
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'aW1nMg==',
                },
              ],
              displayText: '',
              // One reference for two image blocks -> references will NOT be
              // persisted, so displayText must not be ''.
              attachmentReferences: [
                {
                  type: 'image',
                  attachmentId: 'ref-1',
                  mimeType: 'image/png',
                  size: 4,
                },
              ],
            },
          ],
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

        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            {
              text: '\n[User message received during tool execution]: [User message with attachments]',
            },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'aW1nMQ==',
              },
            },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'aW1nMg==',
              },
            },
          ],
          '[User message with attachments]',
        );
      });

      it('keeps uncovered audio bytes in the transcript record', async () => {
        // References are image-only: a drain whose only media block is audio
        // must NOT take the reference-recording path (the gate would strip
        // the audio bytes the model is about to see).
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getEffectiveInputModalities = vi
          .fn()
          .mockReturnValue({ audio: true });
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                { type: 'text', text: 'voice note' },
                {
                  type: 'audio',
                  mimeType: 'audio/wav',
                  data: 'UklGRgAAAA==',
                },
              ],
              displayText: 'voice note',
              attachmentReferences: [
                {
                  type: 'image',
                  attachmentId: 'image-1',
                  mimeType: 'image/png',
                  size: 4,
                },
              ],
            },
          ],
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

        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith(
          [
            {
              text: '\n[User message received during tool execution]: voice note',
            },
            {
              inlineData: {
                mimeType: 'audio/wav',
                data: 'UklGRgAAAA==',
              },
            },
          ],
          'voice note',
        );
      });

      it('keeps @-mentioned image bytes in the record when references cover only the drained image', async () => {
        // The reference-recording path must strip only the inline bytes the
        // references replace — never the extra inline parts #resolvePrompt
        // adds for @-mentioned files, which the model also sees.
        const tempDir = await fs.realpath(
          await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-midturn-media-')),
        );
        const mentionedPath = path.join(tempDir, 'mentioned.png');
        await fs.writeFile(mentionedPath, 'image');
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
        mockConfig.getProjectRoot = vi.fn().mockReturnValue(tempDir);
        mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
          isPathWithinWorkspace: (pathSpec: string) =>
            path.resolve(tempDir, pathSpec).startsWith(`${tempDir}${path.sep}`),
        });
        const readManyFilesSpy = vi
          .spyOn(core, 'readManyFiles')
          .mockResolvedValue({
            contentParts: {
              inlineData: { mimeType: 'image/png', data: 'bWVudGlvbmVk' },
            },
          } as Awaited<ReturnType<typeof core.readManyFiles>>);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                { type: 'text', text: `compare with @${mentionedPath}` },
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'iVBORw0KGgo=',
                },
              ],
              displayText: 'compare with image',
              attachmentReferences: [
                {
                  type: 'image',
                  attachmentId: 'image-1',
                  mimeType: 'image/png',
                  size: 8,
                },
              ],
            },
          ],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          });

          expect(readManyFilesSpy).toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith(
            expect.arrayContaining([
              {
                inlineData: { mimeType: 'image/png', data: 'bWVudGlvbmVk' },
              },
            ]),
            'compare with image',
            undefined,
            [
              {
                type: 'image',
                attachmentId: 'image-1',
                mimeType: 'image/png',
                size: 8,
              },
            ],
          );
        } finally {
          readManyFilesSpy.mockRestore();
          await fs.rm(tempDir, { recursive: true, force: true });
        }
      });

      it('keeps later structured mid-turn messages when one resolution fails', async () => {
        const clampSpy = vi
          .spyOn(core, 'clampInlineMediaPart')
          .mockImplementation(() => {
            throw new Error('image decode failed');
          });
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'iVBORw0KGgo=',
                },
              ],
              displayText: 'please inspect this image',
            },
            {
              content: [{ type: 'text', text: 'safe follow-up' }],
              displayText: 'safe follow-up',
            },
          ],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        try {
          debugLoggerWarnSpy.mockClear();
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          });

          const fallbackPart = {
            text: '\n[User message received during tool execution]: please inspect this image',
          };
          const attachmentFailurePart = {
            text: '[Attachment could not be processed]',
          };
          const followUpPart = {
            text: '\n[User message received during tool execution]: safe follow-up',
          };
          const secondCall = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1];
          expect(secondCall?.[1].message).toEqual(
            expect.arrayContaining([
              fallbackPart,
              attachmentFailurePart,
              followUpPart,
            ]),
          );
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith(
            [fallbackPart, attachmentFailurePart],
            'please inspect this image',
          );
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith([followUpPart], 'safe follow-up');
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'Failed to resolve mid-turn message: image decode failed',
          );
        } finally {
          clampSpy.mockRestore();
        }
      });

      it('adds a fallback marker when audio resolution fails', async () => {
        const clampSpy = vi
          .spyOn(core, 'clampInlineMediaPart')
          .mockImplementation(() => {
            throw new Error('audio decode failed');
          });
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                {
                  type: 'audio',
                  mimeType: 'audio/wav',
                  data: 'UklGRgAAAA==',
                },
              ],
              displayText: 'please listen to this audio',
            },
          ],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        try {
          debugLoggerWarnSpy.mockClear();
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          });

          const fallbackPart = {
            text: '\n[User message received during tool execution]: please listen to this audio',
          };
          const attachmentFailurePart = {
            text: '[Attachment could not be processed]',
          };
          const secondCall = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1];

          expect(secondCall?.[1].message).toEqual(
            expect.arrayContaining([fallbackPart, attachmentFailurePart]),
          );
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith(
            [fallbackPart, attachmentFailurePart],
            'please listen to this audio',
          );
          expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
            'Failed to resolve mid-turn message: audio decode failed',
          );
        } finally {
          clampSpy.mockRestore();
        }
      });

      it('caps structured mid-turn drain items', async () => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: Array.from({ length: 12 }, (_value, index) => ({
            content: [{ type: 'text', text: `mid-turn ${index}` }],
            displayText: `mid-turn ${index}`,
          })),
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        debugLoggerWarnSpy.mockClear();
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read file' }],
        });

        const secondCall = vi.mocked(mockChat.sendMessageStream).mock.calls[1];
        expect(secondCall?.[1].message).toEqual(
          expect.arrayContaining([
            {
              text: '\n[User message received during tool execution]: mid-turn 0',
            },
            {
              text: '\n[User message received during tool execution]: mid-turn 9',
            },
          ]),
        );
        expect(secondCall?.[1].message).not.toEqual(
          expect.arrayContaining([
            {
              text: '\n[User message received during tool execution]: mid-turn 10',
            },
          ]),
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledTimes(10);
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          'Mid-turn drain response had 12 item(s); processing first 10',
        );
      });

      it('stops draining mid-turn messages when structured resolution is aborted', async () => {
        let promptSignalAborted = false;
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockConfig.getEffectiveInputModalities = vi.fn().mockReturnValue({});
        mockConfig.getDefaultVisionBridgeModel = vi.fn().mockReturnValue({
          id: 'vision-bridge',
          baseUrl: 'https://vision.example.com/v1',
        });
        runVisionBridgeSpy.mockImplementation(async () => {
          const pendingPrompt = (
            session as unknown as { pendingPrompt: AbortController | null }
          ).pendingPrompt;
          pendingPrompt?.abort();
          promptSignalAborted = pendingPrompt?.signal.aborted ?? false;
          return {
            applied: false,
            status: 'skipped',
            convertedCount: 0,
            omittedCount: 0,
          };
        });
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [{ type: 'text', text: 'already queued' }],
              displayText: 'already queued',
            },
            {
              content: [
                {
                  type: 'image',
                  mimeType: 'image/png',
                  data: 'iVBORw0KGgo=',
                },
              ],
              displayText: 'inspect this image',
            },
            {
              content: [{ type: 'text', text: 'should not be processed' }],
              displayText: 'should not be processed',
            },
          ],
        });
        mockChat.sendMessageStream = vi.fn().mockResolvedValueOnce(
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
          prompt: [{ type: 'text', text: 'read file' }],
        });

        const retainedMidTurnPart = {
          text: '\n[User message received during tool execution]: already queued',
        };
        const abortedMidTurnPart = {
          text: '\n[User message received during tool execution]: inspect this image',
        };
        const skippedMidTurnPart = {
          text: '\n[User message received during tool execution]: should not be processed',
        };
        const preservedMessage = vi.mocked(mockChat.addHistory).mock
          .calls[0]?.[0] as Content | undefined;

        expect(promptSignalAborted).toBe(true);
        expect(runVisionBridgeSpy).toHaveBeenCalledTimes(1);
        expect(mockChat.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(preservedMessage?.parts).toEqual(
          expect.arrayContaining([retainedMidTurnPart]),
        );
        expect(preservedMessage?.parts).not.toEqual(
          expect.arrayContaining([abortedMidTurnPart]),
        );
        expect(preservedMessage?.parts).not.toEqual(
          expect.arrayContaining([skippedMidTurnPart]),
        );
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith([retainedMidTurnPart], 'already queued');
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).not.toHaveBeenCalledWith(
          [skippedMidTurnPart],
          'should not be processed',
        );
      });

      it('logs unrecognized mid-turn drain response fields', async () => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          payload: ['safe follow-up'],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        debugLoggerWarnSpy.mockClear();
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read file' }],
        });

        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          "Mid-turn drain response had no recognized 'items' or 'messages' field; keys: payload",
        );
      });

      it('rejects mid-turn resource links and keeps valid messages in the same batch', async () => {
        const readManyFilesSpy = vi
          .spyOn(core, 'readManyFiles')
          .mockResolvedValue({
            contentParts: 'secret file',
            files: [],
          });
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                { type: 'text', text: 'mixed safe follow-up' },
                {
                  type: 'resource_link',
                  uri: 'file:///etc/passwd',
                  name: 'passwd',
                },
              ],
              displayText: 'mixed safe follow-up',
            },
            {
              content: [
                {
                  type: 'resource_link',
                  uri: 'file:///etc/passwd',
                  name: 'passwd',
                },
              ],
              displayText: 'secret file',
            },
            {
              content: [{ type: 'text', text: 'safe follow-up' }],
              displayText: 'safe follow-up',
            },
          ],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: 'read file' }],
          });

          const mixedMidTurnPart = {
            text: '\n[User message received during tool execution]: mixed safe follow-up',
          };
          const midTurnPart = {
            text: '\n[User message received during tool execution]: safe follow-up',
          };
          const secondCall = vi.mocked(mockChat.sendMessageStream).mock
            .calls[1];
          expect(secondCall?.[1].message).toEqual(
            expect.arrayContaining([mixedMidTurnPart, midTurnPart]),
          );
          expect(readManyFilesSpy).not.toHaveBeenCalled();
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith([mixedMidTurnPart], 'mixed safe follow-up');
          expect(
            mockChatRecordingService.recordMidTurnUserMessage,
          ).toHaveBeenCalledWith([midTurnPart], 'safe follow-up');
        } finally {
          readManyFilesSpy.mockRestore();
        }
      });

      it('accepts valid mid-turn embedded resources and drops invalid ones', async () => {
        const executeSpy = vi.fn().mockResolvedValue({
          llmContent: 'file contents',
          returnDisplay: 'file contents',
        });
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: executeSpy,
          }),
        };

        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi.fn().mockResolvedValue({
          items: [
            {
              content: [
                {
                  type: 'resource',
                  resource: {
                    uri: 'file:///notes.txt',
                    text: 'note contents',
                  },
                },
              ],
              displayText: 'read embedded notes',
            },
            {
              content: [
                {
                  type: 'resource',
                  resource: {
                    uri: 'file:///image.png',
                    mimeType: 'image/png',
                    blob: 'iVBORw0KGgo=',
                  },
                },
              ],
              displayText: 'read embedded image',
            },
            {
              content: [
                {
                  type: 'resource',
                  resource: {
                    uri: 'file:///invalid.txt',
                  },
                },
              ],
              displayText: 'invalid resource',
            },
            {
              content: [
                {
                  type: 'resource',
                  resource: {
                    uri: 'file:///huge.txt',
                    text: 'x'.repeat(100_001),
                  },
                },
              ],
              displayText: 'huge resource',
            },
          ],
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
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValueOnce(createEmptyStream());

        debugLoggerWarnSpy.mockClear();
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: 'read file' }],
        });

        const secondCall = vi.mocked(mockChat.sendMessageStream).mock.calls[1];
        expect(secondCall?.[1].message).toEqual(
          expect.arrayContaining([
            {
              text: '\n[User message received during tool execution]: @file:///notes.txt',
            },
            {
              text: 'File: file:///notes.txt\nnote contents',
            },
            {
              text: '\n[User message received during tool execution]: @file:///image.png',
            },
            {
              inlineData: {
                mimeType: 'image/png',
                data: 'iVBORw0KGgo=',
              },
            },
          ]),
        );
        expect(secondCall?.[1].message).not.toEqual(
          expect.arrayContaining([
            {
              text: '\n[User message received during tool execution]: invalid resource',
            },
            {
              text: '\n[User message received during tool execution]: huge resource',
            },
          ]),
        );
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          'Dropped 1 invalid mid-turn content block(s): "invalid resource"',
        );
        expect(debugLoggerWarnSpy).toHaveBeenCalledWith(
          'Dropped 1 invalid mid-turn content block(s): "huge resource"',
        );
      });

      it('latches mid-turn drain off after a permanent (-32601) error', async () => {
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
          }),
        };
        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        // The ACP SDK rejects with a raw JSON-RPC error object, not an Error.
        mockClient.extMethod = vi
          .fn()
          .mockRejectedValue({ code: -32601, message: 'Method not found' });

        const toolCallStream = () =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'c',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream());

        const prompt = {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text' as const, text: 'read file' }],
        };
        await session.prompt(prompt);
        await session.prompt(prompt);

        // After the permanent error the latch trips, so the drain extMethod is
        // attempted only on the first tool batch, not the second.
        const drainCalls = vi
          .mocked(mockClient.extMethod)
          .mock.calls.filter((call) => call[0] === 'craft/drainMidTurnQueue');
        expect(drainCalls).toHaveLength(1);
      });

      it('latches mid-turn drain off after repeated timeouts when the client never responds', async () => {
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
          }),
        };
        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        // A non-conforming client that silently drops unknown methods: the
        // drain request never settles. The turn must not hang on it.
        mockClient.extMethod = vi.fn().mockReturnValue(new Promise(() => {}));

        const toolCallStream = () =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'c',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]);
        // Four prompts, each with one tool batch. The first three time out
        // (consecutive-strike budget), the fourth must skip the drain.
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream());

        const prompt = {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text' as const, text: 'read file' }],
        };
        await session.prompt(prompt);
        await session.prompt(prompt);
        await session.prompt(prompt);
        await session.prompt(prompt);

        // Three consecutive timeouts trip the latch, so the never-answered
        // extMethod is attempted on the first three tool batches only.
        const drainCalls = vi
          .mocked(mockClient.extMethod)
          .mock.calls.filter((call) => call[0] === 'craft/drainMidTurnQueue');
        expect(drainCalls).toHaveLength(3);
      }, 20_000);

      it('resets the timeout strike count when a drain succeeds', async () => {
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
          }),
        };
        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        // Timeout, success, then timeouts: the success must reset the strike
        // count, so the latch needs three NEW consecutive timeouts to trip.
        mockClient.extMethod = vi
          .fn()
          .mockReturnValueOnce(new Promise(() => {}))
          .mockResolvedValueOnce({ messages: [] })
          .mockReturnValue(new Promise(() => {}));

        const toolCallStream = () =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'c',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]);
        const streamMock = vi.fn();
        for (let i = 0; i < 5; i++) {
          streamMock
            .mockResolvedValueOnce(toolCallStream())
            .mockResolvedValueOnce(createEmptyStream());
        }
        mockChat.sendMessageStream = streamMock;

        const prompt = {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text' as const, text: 'read file' }],
        };
        for (let i = 0; i < 5; i++) {
          await session.prompt(prompt);
        }

        // Strikes: timeout(1), success(reset to 0), timeout(1), timeout(2),
        // timeout(3 -> latch). All five batches attempt the drain; without
        // the reset the latch would trip on the fourth batch and the fifth
        // attempt would be skipped.
        const drainCalls = vi
          .mocked(mockClient.extMethod)
          .mock.calls.filter((call) => call[0] === 'craft/drainMidTurnQueue');
        expect(drainCalls).toHaveLength(5);
      }, 30_000);

      it('recovers a drain that timed out and injects it on the next batch', async () => {
        // The daemon answers the drain (splices + SSE-publishes, so the browser
        // already deduped) but we time out waiting. The late response must not be
        // discarded — it is recovered and injected on the NEXT batch instead of
        // being lost from both queues.
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
          }),
        };
        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);

        // Prompt 1's drain: a promise we resolve LATE (after the timeout fires)
        // with the messages the daemon drained. Prompt 2's drain: empty.
        let resolveLate: (value: { messages: string[] }) => void = () => {};
        const latePromise = new Promise<{ messages: string[] }>((res) => {
          resolveLate = res;
        });
        let drainCalls = 0;
        mockClient.extMethod = vi.fn((method: string) => {
          if (method !== 'craft/drainMidTurnQueue') return Promise.resolve({});
          drainCalls += 1;
          return drainCalls === 1
            ? latePromise
            : Promise.resolve({ messages: [] });
        });

        const toolCallStream = () =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'c',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]);
        const streamMock = vi.fn();
        for (let i = 0; i < 2; i++) {
          streamMock
            .mockResolvedValueOnce(toolCallStream())
            .mockResolvedValueOnce(createEmptyStream());
        }
        mockChat.sendMessageStream = streamMock;

        const prompt = {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text' as const, text: 'read file' }],
        };

        // Prompt 1: the drain times out (latePromise still pending). Nothing is
        // injected yet.
        await session.prompt(prompt);

        // The daemon's answer finally arrives. The timeout branch's handler
        // stashes it for recovery; flush microtasks so the push lands.
        resolveLate({ messages: ['please also check tests'] });
        await new Promise((r) => setTimeout(r, 0));

        // Prompt 2: the drain flushes the recovered message into this batch.
        await session.prompt(prompt);

        const midTurnPart = {
          text: '\n[User message received during tool execution]: please also check tests',
        };
        // Injected into prompt 2's follow-up (4th sendMessageStream call), not
        // prompt 1's (which timed out with nothing to inject).
        const calls = vi.mocked(mockChat.sendMessageStream).mock.calls;
        expect(calls[1]?.[1].message).not.toEqual(
          expect.arrayContaining([midTurnPart]),
        );
        expect(calls[3]?.[1].message).toEqual(
          expect.arrayContaining([midTurnPart]),
        );
        // Recorded exactly once, at injection time.
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledTimes(1);
        expect(
          mockChatRecordingService.recordMidTurnUserMessage,
        ).toHaveBeenCalledWith([midTurnPart], 'please also check tests');
      }, 20_000);

      it('keeps a logger failure inside late drain recovery from escaping', async () => {
        // Regression for the timeout branch's `.catch(() => {})` guard: the
        // recovery is best-effort by construction, and anything thrown after
        // the drain race — the debug logger among them — would escape a bare
        // `void` as an unhandled rejection and end the daemon process. Same
        // shape as the recovery test above, but the module-graph logger mock
        // faults exactly on the recovery's own debug line, and the run must
        // surface zero escaped rejections (vitest fails a file on one).
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
          }),
        };
        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);

        let resolveLate: (value: { messages: string[] }) => void = () => {};
        const latePromise = new Promise<{ messages: string[] }>((res) => {
          resolveLate = res;
        });
        let drainCalls = 0;
        mockClient.extMethod = vi.fn((method: string) => {
          if (method !== 'craft/drainMidTurnQueue') return Promise.resolve({});
          drainCalls += 1;
          return drainCalls === 1
            ? latePromise
            : Promise.resolve({ messages: [] });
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
                      id: 'c',
                      name: 'read_file',
                      args: { path: '/tmp/test.txt' },
                    },
                  ],
                },
              },
            ]),
          )
          .mockResolvedValue(createEmptyStream());

        // Fault through the module graph (sessionIdContext.run in a real turn
        // bypasses any process-wide logger session): the recovery's own debug
        // line throws, everything else logs normally.
        debugLoggerDebugSpy.mockImplementation((message: unknown) => {
          if (
            typeof message === 'string' &&
            message.includes('timed-out drain')
          ) {
            throw new Error('debug logger unavailable');
          }
        });

        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text' as const, text: 'read file' }],
          });

          // The daemon's late answer lands; flush so the recovery race
          // settles and its throwing logger call runs inside this test.
          resolveLate({ messages: ['late message'] });
          await new Promise((r) => setTimeout(r, 0));
          await new Promise((r) => setImmediate(r));

          // The recovery did reach its debug line (the fault actually fired).
          expect(debugLoggerDebugSpy).toHaveBeenCalledWith(
            expect.stringContaining('timed-out drain'),
          );
          expect(unhandled).not.toHaveBeenCalled();
        } finally {
          process.off('unhandledRejection', unhandled);
          debugLoggerDebugSpy.mockImplementation(() => {});
        }
      }, 20_000);

      it('keeps mid-turn drain enabled after a transient error', async () => {
        const tool = {
          name: 'read_file',
          kind: core.Kind.Read,
          build: vi.fn().mockReturnValue({
            params: { path: '/tmp/test.txt' },
            getDefaultPermission: vi.fn().mockResolvedValue('allow'),
            getDescription: vi.fn().mockReturnValue('Read file'),
            toolLocations: vi.fn().mockReturnValue([]),
            execute: vi
              .fn()
              .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' }),
          }),
        };
        mockToolRegistry.getTool.mockReturnValue(tool);
        mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
        mockClient.extMethod = vi
          .fn()
          .mockRejectedValue({ code: -32000, message: 'temporary failure' });

        const toolCallStream = () =>
          createStreamWithChunks([
            {
              type: core.StreamEventType.CHUNK,
              value: {
                functionCalls: [
                  {
                    id: 'c',
                    name: 'read_file',
                    args: { path: '/tmp/test.txt' },
                  },
                ],
              },
            },
          ]);
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream())
          .mockResolvedValueOnce(toolCallStream())
          .mockResolvedValueOnce(createEmptyStream());

        const prompt = {
          sessionId: 'test-session-id',
          prompt: [{ type: 'text' as const, text: 'read file' }],
        };
        await session.prompt(prompt);
        await session.prompt(prompt);

        // A transient error must NOT latch: the drain is retried on the second
        // tool batch.
        const drainCalls = vi
          .mocked(mockClient.extMethod)
          .mock.calls.filter((call) => call[0] === 'craft/drainMidTurnQueue');
        expect(drainCalls).toHaveLength(2);
      });

      it('does not auto-compress slash commands handled without a model send', async () => {
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'message',
          messageType: 'info',
          content: 'Already compressed.',
        });
        mockChat.sendMessageStream = vi.fn();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress' }],
        });

        expect(mockLlmClient.tryCompressChat).not.toHaveBeenCalled();
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockConfig.startActiveTodoWorkChain).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Already compressed.' },
            _meta: { source: 'slash_command' },
          },
        });
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith(
          expect.objectContaining({ rawCommand: '/compress' }),
        );
      });

      it('does not duplicate notes compression invocation records on daemon retry', async () => {
        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValue({
          type: 'message',
          messageType: 'info',
          content: 'New context started.',
          resolvedCommand: { name: 'compress', kind: CommandKind.BUILT_IN },
        });
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress' }],
          _meta: { 'qwen.daemon.retry': true },
        });
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).not.toHaveBeenCalledWith(
          expect.objectContaining({ phase: 'invocation' }),
        );
      });

      it('keeps built-in notes compression from invalidating its checkpoint', async () => {
        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async () => {
          expect(
            mockChatRecordingService.recordUserMessage,
          ).not.toHaveBeenCalled();
          return {
            type: 'message',
            messageType: 'info',
            content: 'New context started.',
            resolvedCommand: { name: 'compress', kind: CommandKind.BUILT_IN },
          };
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress' }],
        });

        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith({
          phase: 'invocation',
          rawCommand: '/compress',
          sentToModel: false,
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('Nov5 R2-1 notes summarize alias preserves the checkpoint', async () => {
        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async () => {
          expect(
            mockChatRecordingService.recordUserMessage,
          ).not.toHaveBeenCalled();
          return {
            type: 'message',
            messageType: 'info',
            content: 'New context started.',
            resolvedCommand: { name: 'compress', kind: CommandKind.BUILT_IN },
          };
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/summarize' }],
        });

        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith({
          phase: 'invocation',
          rawCommand: '/summarize',
          sentToModel: false,
        });
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
      });

      it('binds a custom compress prompt and attachments to notes observation before sending', async () => {
        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        mockChatRecordingService.recordUserMessage.mockReturnValue(
          'notes-input',
        );
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'Expanded custom prompt' }],
          resolvedCommand: { name: 'compress', kind: CommandKind.FILE },
        });
        mockChat.sendMessageStream = vi.fn().mockImplementation(async () => {
          expect(mockChatRecordingService.bindNotesInput).toHaveBeenCalled();
          return createEmptyStream();
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: '/compress inspect this' },
            { type: 'image', mimeType: 'image/png', data: 'QUJD' },
          ],
        });

        expect(
          mockChatRecordingService.recordUserMessage,
        ).toHaveBeenCalledOnce();
        expect(firstSentMessage()).toEqual([
          { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
          { text: 'Expanded custom prompt' },
        ]);
        const boundInput: Content = {
          role: 'user',
          parts: firstSentMessage(),
        };
        const promptId =
          mockChatRecordingService.recordUserMessage.mock.calls[0][3];
        expect(promptId).toMatch(/^test-session-id########\d+$/);
        markApiHistoryPrompt(boundInput, promptId);
        expect(mockChatRecordingService.bindNotesInput).toHaveBeenCalledWith(
          'notes-input',
          boundInput,
        );
        expect(mockChatRecordingService.releaseNotesInput).toHaveBeenCalledWith(
          'notes-input',
        );
        expect(mockLlmClient.tryCompressChat).not.toHaveBeenCalled();
      });

      it('persists attachment references and resource links for a custom compress command', async () => {
        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'Expanded custom prompt' }],
          resolvedCommand: { name: 'compress', kind: CommandKind.FILE },
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockResolvedValue(createEmptyStream());
        const reference = {
          type: 'image' as const,
          attachmentId: 'image-1',
          mimeType: 'image/png',
          size: 3,
        };
        const link = {
          type: 'resource_link' as const,
          uri: 'file:///tmp/spec.md',
          name: 'spec.md',
        };
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress inspect' }, link],
          _meta: { 'qwen.daemon.attachmentReferences': [reference] },
        });
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          '/compress inspect',
          undefined,
          expect.objectContaining({
            attachmentReferences: [reference],
            resourceLinks: [link],
          }),
          expect.any(String),
          undefined,
        );
      });

      it('releases a notes observation marker when an expanded command is cancelled before sending', async () => {
        mockConfig.getChatCompression = vi
          .fn()
          .mockReturnValue({ strategy: 'notes' });
        mockChatRecordingService.recordUserMessage.mockReturnValue(
          'cancelled-input',
        );
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async (_input, controller) => {
          controller.abort();
          return {
            type: 'submit_prompt',
            content: [{ text: 'Expanded prompt' }],
          };
        });

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '/custom' }],
          }),
        ).resolves.toEqual({ stopReason: 'cancelled' });

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(mockChatRecordingService.releaseNotesInput).toHaveBeenCalledWith(
          'cancelled-input',
        );
      });

      it('forwards export artifacts to live output and persisted command history', async () => {
        const artifacts = [
          {
            kind: 'file' as const,
            storage: 'workspace' as const,
            title: 'export.md',
            workspacePath: 'export.md',
            mimeType: 'text/markdown; charset=utf-8',
            sizeBytes: 42,
          },
        ];
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'message',
          messageType: 'info',
          content: 'Exported.',
          artifacts,
        });
        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/export md' }],
        });
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Exported.' },
            _meta: { source: 'slash_command', sessionArtifacts: artifacts },
          },
        });
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            phase: 'result',
            rawCommand: '/export md',
            outputHistoryItems: [
              {
                type: 'assistant',
                text: 'Exported.',
                sessionArtifacts: artifacts,
              },
            ],
          }),
        );
      });

      it('returns a structured standalone-policy error for a blocked slash command', async () => {
        session.dispose();
        vi.mocked(mockConfig.getSessionSourceType).mockReturnValue(
          'standalone',
        );
        vi.mocked(mockConfig.getTargetDir).mockReturnValue('/managed/child');
        setTestSession(
          new Session('test-session-id', mockConfig, mockClient, mockSettings),
        );
        const expectation = {
          canonicalSessionId: 'test-session-id',
          root: { canonicalPath: '/managed', device: 1, inode: 2 },
          child: {
            name: 'child',
            canonicalPath: '/managed/child',
            device: 1,
            inode: 3,
          },
        };
        session.installPendingManagedConversationBinding(
          expectation,
          vi.fn().mockResolvedValue(undefined),
        );
        await session.commitManagedConversationBinding(expectation);
        await session.releaseManagedConversationBinding(expectation);
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'unsupported',
          reason: 'The command "/export" is not available here.',
          originalType: 'unsupported_action',
        });
        mockChat.sendMessageStream = vi.fn();

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '/export' }],
          }),
        ).rejects.toMatchObject({
          data: { errorKind: 'unsupported_action' },
        });

        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(
          nonInteractiveCliCommands.handleSlashCommand,
        ).toHaveBeenCalledWith(
          '/export',
          expect.anything(),
          mockConfig,
          mockSettings,
          expect.anything(),
          expect.objectContaining({
            allowSessionReset: false,
            allowWorkspaceSettingsWrite: false,
            persistModelSelection: false,
            blockedBuiltinCommandNames: expect.arrayContaining(['export']),
          }),
        );
      });

      it('does not record /advisor in the ACP transcript', async () => {
        const finishedSpy = vi
          .spyOn(core, 'logConversationFinishedEvent')
          .mockImplementation(() => {});
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'message',
          messageType: 'info',
          content: 'Review complete.',
          resolvedCommand: {
            name: 'advisor',
            kind: CommandKind.BUILT_IN,
          },
        });
        mockChatRecordingService.recordUserMessage.mockClear();
        mockChatRecordingService.recordSlashCommand.mockClear();

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/advisor' }],
        });

        expect(
          mockChatRecordingService.recordUserMessage,
        ).not.toHaveBeenCalled();
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).not.toHaveBeenCalled();
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Review complete.' },
            _meta: { source: 'slash_command' },
          },
        });
        expect(finishedSpy).toHaveBeenCalledTimes(1);
      });

      it('keeps replay records for other ACP slash-command messages', async () => {
        const finishedSpy = vi
          .spyOn(core, 'logConversationFinishedEvent')
          .mockImplementation(() => {});
        let finish!: () => void;
        const delayed = new Promise<void>((resolve) => {
          finish = resolve;
        });
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async () => {
          markStarted();
          await delayed;
          return {
            type: 'message',
            messageType: 'info',
            content: 'Side answer.',
          };
        });
        mockChatRecordingService.recordUserMessage.mockClear();
        mockChatRecordingService.recordSlashCommand.mockClear();

        const prompt = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/btw question' }],
        });
        await started;
        await session.cancelPendingPrompt();
        finish();

        await expect(prompt).resolves.toEqual({ stopReason: 'end_turn' });

        expect(finishedSpy).toHaveBeenCalledTimes(1);
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          '/btw question',
          undefined,
          undefined,
          expect.stringContaining('test-session-id########'),
          undefined,
        );
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith(
          expect.objectContaining({ rawCommand: '/btw question' }),
        );
        expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Side answer.' },
            _meta: { source: 'slash_command' },
          },
        });
      });

      it('returns cancelled when /advisor finishes after cancellation', async () => {
        const finishedSpy = vi
          .spyOn(core, 'logConversationFinishedEvent')
          .mockImplementation(() => {});
        let markStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async (_input, abortController) => {
          markStarted();
          await new Promise<void>((resolve) => {
            abortController.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          return {
            type: 'message',
            messageType: 'error',
            content: 'Advisor review failed: aborted',
            resolvedCommand: {
              name: 'advisor',
              kind: CommandKind.BUILT_IN,
            },
          };
        });

        const prompt = session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/advisor' }],
        });
        await started;
        await session.cancelPendingPrompt();

        await expect(prompt).resolves.toEqual({ stopReason: 'cancelled' });
        expect(finishedSpy).toHaveBeenCalledTimes(1);
      });

      it('records completion when /advisor returns an error message', async () => {
        const finishedSpy = vi
          .spyOn(core, 'logConversationFinishedEvent')
          .mockImplementation(() => {});
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'message',
          messageType: 'error',
          content: 'Advisor review failed: provider rejected schema',
          resolvedCommand: {
            name: 'advisor',
            kind: CommandKind.BUILT_IN,
          },
        });

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '/advisor' }],
          }),
        ).rejects.toThrow('Advisor review failed: provider rejected schema');

        expect(finishedSpy).toHaveBeenCalledTimes(1);
      });

      it('records a custom command shadowing the advisor name', async () => {
        // R18-6: the recording gate must classify by the RESOLVED command,
        // not the raw token — a user-defined `advisor` command keeps its
        // user-turn record while the built-in advisor's is skipped.
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'Shadowed advisor prompt' }],
          resolvedCommand: {
            name: 'advisor',
            kind: CommandKind.FILE,
          },
        });
        mockChat.sendMessageStream = vi
          .fn()
          .mockReturnValue(createEmptyStream());
        mockChatRecordingService.recordUserMessage.mockClear();

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '/advisor check my work' }],
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'daemon-advisor',
          },
        );

        // No display projection and no annotations ⇒ no `systemPayload`:
        // pins the deferred branch's no-payload arm so a regression to
        // unconditional payload recording fails here.
        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          '/advisor check my work',
          undefined,
          undefined,
          expect.stringContaining('test-session-id########'),
          'daemon-advisor',
        );
      });

      it('records input annotations for a deferred custom advisor command', async () => {
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'Shadowed advisor prompt' }],
          resolvedCommand: {
            name: 'advisor',
            kind: CommandKind.FILE,
          },
        });
        mockChatRecordingService.recordUserMessage.mockClear();

        await session.prompt(
          {
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '/advisor check my work' }],
            _meta: {
              [DAEMON_INPUT_ANNOTATIONS_META_KEY]: [
                {
                  type: 'reference',
                  start: 15,
                  end: 22,
                  text: 'my work',
                  reference: { id: 'work', kind: 'file', value: 'work' },
                },
              ],
            },
          },
          {
            version: 1,
            sessionId: 'test-session-id',
            promptId: 'daemon-advisor',
          },
        );

        expect(mockChatRecordingService.recordUserMessage).toHaveBeenCalledWith(
          '/advisor check my work',
          undefined,
          {
            displayText: '/advisor check my work',
            hookContext: '',
            inputAnnotations: [
              {
                type: 'reference',
                start: 15,
                end: 22,
                text: 'my work',
                reference: { id: 'work', kind: 'file', value: 'work' },
              },
            ],
          },
          expect.stringContaining('test-session-id########'),
          'daemon-advisor',
        );
      });

      it.each([
        ['skill', CommandKind.SKILL],
        ['custom command', CommandKind.FILE],
      ])(
        'keeps attachments when a %s expands into a model prompt',
        async (_, kind) => {
          vi.mocked(
            nonInteractiveCliCommands.handleSlashCommand,
          ).mockResolvedValueOnce({
            type: 'submit_prompt',
            content: [{ text: 'Expanded skill prompt' }],
            resolvedCommand: {
              name: 'price-sheet',
              kind,
            },
          });

          await session.prompt({
            sessionId: 'test-session-id',
            prompt: [
              { type: 'text', text: '/price-sheet update these prices' },
              { type: 'image', mimeType: 'image/png', data: 'QUJD' },
              {
                type: 'resource',
                resource: {
                  uri: 'attachment:///notes.txt',
                  mimeType: 'text/plain',
                  text: 'hello',
                },
              },
            ],
          });

          expect(firstSentMessage()).toEqual([
            { text: '@attachment:///notes.txt' },
            { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
            { text: 'File: attachment:///notes.txt\nhello' },
            { text: 'Expanded skill prompt' },
          ]);
        },
      );

      it('does not forward attachments from built-in commands', async () => {
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'Expanded built-in prompt' }],
          resolvedCommand: {
            name: 'remember',
            kind: CommandKind.BUILT_IN,
          },
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [
            { type: 'text', text: '/remember this' },
            { type: 'image', mimeType: 'image/png', data: 'QUJD' },
          ],
        });

        expect(firstSentMessage()).toEqual([
          { text: 'Expanded built-in prompt' },
        ]);
      });

      it('preserves an expanded slash prompt cancelled before model send', async () => {
        const finishedSpy = vi
          .spyOn(core, 'logConversationFinishedEvent')
          .mockImplementation(() => {});
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockImplementationOnce(async (_input, abortController) => {
          abortController.abort();
          return {
            type: 'submit_prompt',
            content: [{ text: 'Expanded prompt' }],
          };
        });

        await expect(
          session.prompt({
            sessionId: 'test-session-id',
            prompt: [{ type: 'text', text: '/custom' }],
          }),
        ).resolves.toEqual({ stopReason: 'cancelled' });

        expect(mockChat.addHistory).toHaveBeenCalledWith(
          expect.objectContaining({
            role: 'user',
            parts: [{ text: 'Expanded prompt' }],
          }),
        );
        expect(mockChat.sendMessageStream).not.toHaveBeenCalled();
        expect(finishedSpy).toHaveBeenCalledTimes(1);
      });

      it('marks streamed slash-command messages with their source', async () => {
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'stream_messages',
          messages: (async function* () {
            yield {
              messageType: 'info' as const,
              content: 'Compressing context...',
            };
            yield {
              messageType: 'info' as const,
              content: 'Context compressed.',
            };
          })(),
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress' }],
        });

        expect(mockClient.sessionUpdate).toHaveBeenNthCalledWith(1, {
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Compressing context...' },
            _meta: { source: 'slash_command' },
          },
        });
        expect(mockClient.sessionUpdate).toHaveBeenNthCalledWith(2, {
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Context compressed.' },
            _meta: { source: 'slash_command' },
          },
        });
      });

      it('tags the stacked-skill overflow notice for channel replies', async () => {
        const notice =
          'Only the first 5 skills were loaded. Additional /skill tokens were treated as prompt text.';
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'submit_prompt',
          content: [{ text: 'Expanded prompt' }],
          stackedSkillOverflow: notice,
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/skill a /skill b' }],
        });

        expect(mockClient.sessionUpdate).toHaveBeenNthCalledWith(1, {
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: notice },
            _meta: { source: 'slash_command', turnNotice: true },
          },
        });
      });

      it('forwards the structured compression result and records it for replay', async () => {
        const compression = {
          phase: 'done' as const,
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: true,
        };
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'stream_messages',
          messages: (async function* () {
            yield {
              messageType: 'info' as const,
              content: 'Compressing context...',
              contextCompression: { phase: 'progress' as const },
            };
            yield {
              messageType: 'info' as const,
              content: 'Context compressed (200 -> ~100).',
              contextCompression: compression,
            };
          })(),
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress' }],
        });

        // The English sentence still reaches text-only ACP hosts; the payload
        // rides alongside it for hosts that render the result themselves.
        expect(mockClient.sessionUpdate).toHaveBeenNthCalledWith(2, {
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Context compressed (200 -> ~100).',
            },
            _meta: { source: 'slash_command', contextCompression: compression },
          },
        });
        // Replay rebuilds the structured line from the record, so it travels
        // with the joined text rather than replacing it.
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            outputHistoryItems: [
              {
                type: 'assistant',
                text: 'Compressing context...\nContext compressed (200 -> ~100).',
                contextCompression: compression,
              },
            ],
          }),
        );
      });

      it('carries a compression notice on its own meta key and record item', async () => {
        const notice = { phase: 'notice' as const, instructionsLimit: 2000 };
        const compression = {
          phase: 'done' as const,
          originalTokenCount: 200,
          newTokenCount: 100,
          originalTokenCountIsEstimated: false,
          newTokenCountIsEstimated: false,
        };
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'stream_messages',
          messages: (async function* () {
            yield {
              messageType: 'info' as const,
              content: 'Compression instructions were truncated to 2000 chars.',
              contextCompressionNotice: notice,
            };
            yield {
              messageType: 'info' as const,
              content: 'Compressing context...',
              contextCompression: { phase: 'progress' as const },
            };
            yield {
              messageType: 'info' as const,
              content: 'Context compressed (200 -> 100).',
              contextCompression: compression,
            };
          })(),
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress' }],
        });

        // The notice rides its own `_meta` key: the reducer folds this turn into
        // one block and spreads `_meta` key by key, so a shared key would hide
        // the note behind the compression payload that follows.
        expect(mockClient.sessionUpdate).toHaveBeenNthCalledWith(1, {
          sessionId: 'test-session-id',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'Compression instructions were truncated to 2000 chars.',
            },
            _meta: {
              source: 'slash_command',
              contextCompressionNotice: notice,
            },
          },
        });
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            outputHistoryItems: [
              {
                type: 'assistant',
                // Newline kept so the folded block still reads as two lines.
                text: 'Compression instructions were truncated to 2000 chars.\n',
                contextCompressionNotice: notice,
              },
              {
                type: 'assistant',
                text: 'Compressing context...\nContext compressed (200 -> 100).',
                contextCompression: compression,
              },
            ],
          }),
        );
      });

      it('records a terminal no-op result for replay', async () => {
        vi.mocked(
          nonInteractiveCliCommands.handleSlashCommand,
        ).mockResolvedValueOnce({
          type: 'stream_messages',
          messages: (async function* () {
            yield {
              messageType: 'info' as const,
              content: 'Compressing context (fast)...',
              contextCompression: { phase: 'progress' as const },
            };
            yield {
              messageType: 'info' as const,
              content: 'No compression needed.',
              contextCompression: { phase: 'noop' as const },
            };
          })(),
        });

        await session.prompt({
          sessionId: 'test-session-id',
          prompt: [{ type: 'text', text: '/compress-fast' }],
        });

        // The no-op is terminal, so it is recorded like the result: replay
        // rebuilds the row in the client's language instead of leaving the
        // joined English sentences.
        expect(
          mockChatRecordingService.recordSlashCommand,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            outputHistoryItems: [
              {
                type: 'assistant',
                text: 'Compressing context (fast)...\nNo compression needed.',
                contextCompression: { phase: 'noop' },
              },
            ],
          }),
        );
      });
    });
  });
});
