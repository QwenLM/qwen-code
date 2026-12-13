/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { ApprovalMode, Config } from '../config/config.js';
import type { ContentGenerator } from './contentGenerator.js';
import { LlmClient, SendMessageType } from './client.js';
import { LlmChat } from './llm-chat.js';
import { uiTelemetryService } from '../telemetry/uiTelemetry.js';
import {
  MessageBusType,
  type HookExecutionRequest,
} from '../confirmation-bus/types.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';

describe('LlmClient Stop hook contextUsage isolation', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'stop-hook-context-isolation-')),
    );
    uiTelemetryService.reset();
  });

  afterEach(() => {
    uiTelemetryService.reset();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('uses the session own chat prompt token count rather than process-global uiTelemetryService', async () => {
    const config = new Config({
      sessionId: 'session-stop-a',
      cwd: tempDir,
      targetDir: tempDir,
      model: 'test-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      disableAllHooks: false,
      overrideExtensions: [],
    });

    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'test-model',
      contextWindowSize: 200_000,
    });
    vi.spyOn(config, 'hasHooksForEvent').mockImplementation(
      (eventName) => eventName === 'Stop',
    );

    const stopRequests: HookExecutionRequest[] = [];
    const mockMessageBus = {
      request: vi.fn(async (req: HookExecutionRequest) => {
        if (req.type === MessageBusType.HOOK_EXECUTION_REQUEST) {
          stopRequests.push(req);
        }
        return {
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: 'corr-1',
          success: true,
          stopHookCount: 1,
        };
      }),
    } as unknown as MessageBus;
    vi.spyOn(config, 'getMessageBus').mockReturnValue(mockMessageBus);

    const fakeGenerator = {
      generateContentStream: vi.fn(async () => {
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'done from A' }] },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 12_345,
              candidatesTokenCount: 20,
              totalTokenCount: 12_365,
            },
          } as unknown as GenerateContentResponse;
          // Simulate a concurrent sibling session completing in the same ACP
          // process and overwriting the process-global prompt token counter
          // right before session A fires its Stop hook.
          uiTelemetryService.setLastPromptTokenCount(99_999);
        }
        return stream();
      }),
      generateContent: vi.fn(),
      countTokens: vi.fn(async () => ({ totalTokens: 0 })),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    vi.spyOn(config, 'getContentGenerator').mockReturnValue(fakeGenerator);
    const chat = new LlmChat(config, {}, [], undefined, uiTelemetryService);
    const client = new LlmClient(config);
    client['chat'] = chat;

    const stream = client.sendMessageStream(
      [{ text: 'hello' }],
      new AbortController().signal,
      'prompt-stop-isolation',
    );
    while (!(await stream.next()).done) {
      // Drain turn events until Stop hook executes.
    }

    expect(stopRequests).toHaveLength(1);
    expect(stopRequests[0]!.eventName).toBe('Stop');
    expect(stopRequests[0]!.input).toMatchObject({
      input_tokens: 12_345,
      context_limit: 200_000,
      context_usage: 12_345 / 200_000,
    });
    // Passive read must not overwrite the process-global telemetry counter.
    expect(uiTelemetryService.getLastPromptTokenCount()).toBe(99_999);
  });

  it('preserves Stop hook contextUsage on a per-turn modelOverride while staying isolated from global telemetry', async () => {
    const config = new Config({
      sessionId: 'session-stop-override',
      cwd: tempDir,
      targetDir: tempDir,
      model: 'primary-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      disableAllHooks: false,
      overrideExtensions: [],
    });

    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'primary-model',
      contextWindowSize: 200_000,
    });
    vi.spyOn(config, 'hasHooksForEvent').mockImplementation(
      (eventName) => eventName === 'Stop',
    );

    const stopRequests: HookExecutionRequest[] = [];
    const mockMessageBus = {
      request: vi.fn(async (req: HookExecutionRequest) => {
        if (req.type === MessageBusType.HOOK_EXECUTION_REQUEST) {
          stopRequests.push(req);
        }
        return {
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: 'corr-override',
          success: true,
          stopHookCount: 1,
        };
      }),
    } as unknown as MessageBus;
    vi.spyOn(config, 'getMessageBus').mockReturnValue(mockMessageBus);

    const fakeGenerator = {
      generateContentStream: vi.fn(async () => {
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'done from override' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 5_000,
              candidatesTokenCount: 15,
              totalTokenCount: 5_015,
            },
          } as unknown as GenerateContentResponse;
          uiTelemetryService.setLastPromptTokenCount(99_999);
        }
        return stream();
      }),
      generateContent: vi.fn(),
      countTokens: vi.fn(async () => ({ totalTokens: 0 })),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    vi.spyOn(config, 'getContentGenerator').mockReturnValue(fakeGenerator);
    const chat = new LlmChat(config, {}, [], undefined, uiTelemetryService);
    const client = new LlmClient(config);
    client['chat'] = chat;

    const stream = client.sendMessageStream(
      [{ text: 'inspect image' }],
      new AbortController().signal,
      'prompt-stop-override',
      {
        type: SendMessageType.UserQuery,
        modelOverride: 'vision-override-model',
      },
    );
    while (!(await stream.next()).done) {
      // Drain turn events until Stop hook executes.
    }

    expect(stopRequests).toHaveLength(1);
    expect(stopRequests[0]!.input).toMatchObject({
      input_tokens: 5_000,
      context_limit: 200_000,
      context_usage: 5_000 / 200_000,
    });
    // Default active-route peek stays 0 when only the override route reported,
    // while useLastRoute=true returns the override turn's count without reading
    // or mutating the process-global telemetry counter.
    expect(chat.peekLastPromptTokenCount()).toBe(0);
    expect(chat.peekLastPromptTokenCount(true)).toBe(5_000);
    expect(uiTelemetryService.getLastPromptTokenCount()).toBe(99_999);
  });

  it('reports the override turn count rather than a prior active-route count on normal-then-override turns', async () => {
    const config = new Config({
      sessionId: 'session-stop-normal-then-override',
      cwd: tempDir,
      targetDir: tempDir,
      model: 'primary-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      disableAllHooks: false,
      overrideExtensions: [],
    });

    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'primary-model',
      contextWindowSize: 200_000,
    });
    vi.spyOn(config, 'hasHooksForEvent').mockImplementation(
      (eventName) => eventName === 'Stop',
    );

    const stopRequests: HookExecutionRequest[] = [];
    const mockMessageBus = {
      request: vi.fn(async (req: HookExecutionRequest) => {
        if (req.type === MessageBusType.HOOK_EXECUTION_REQUEST) {
          stopRequests.push(req);
        }
        return {
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: `corr-${stopRequests.length}`,
          success: true,
          stopHookCount: 1,
        };
      }),
    } as unknown as MessageBus;
    vi.spyOn(config, 'getMessageBus').mockReturnValue(mockMessageBus);

    let callIndex = 0;
    const fakeGenerator = {
      generateContentStream: vi.fn(async () => {
        callIndex += 1;
        const promptTokenCount = callIndex === 1 ? 5_000 : 6_000;
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: `reply-${callIndex}` }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount,
              candidatesTokenCount: 10,
              totalTokenCount: promptTokenCount + 10,
            },
          } as unknown as GenerateContentResponse;
          uiTelemetryService.setLastPromptTokenCount(99_999);
        }
        return stream();
      }),
      generateContent: vi.fn(),
      countTokens: vi.fn(async () => ({ totalTokens: 0 })),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    vi.spyOn(config, 'getContentGenerator').mockReturnValue(fakeGenerator);
    const chat = new LlmChat(config, {}, [], undefined, uiTelemetryService);
    const client = new LlmClient(config);
    client['chat'] = chat;

    const drain = async (
      promptId: string,
      options?: Parameters<LlmClient['sendMessageStream']>[3],
    ) => {
      const stream = client.sendMessageStream(
        [{ text: promptId }],
        new AbortController().signal,
        promptId,
        options,
      );
      while (!(await stream.next()).done) {
        // Drain turn events until Stop hook executes.
      }
    };

    await drain('prompt-normal');
    await drain('prompt-override', {
      type: SendMessageType.UserQuery,
      modelOverride: 'vision-override-model',
    });

    expect(stopRequests).toHaveLength(2);
    expect(stopRequests[0]!.input).toMatchObject({
      input_tokens: 5_000,
      context_limit: 200_000,
      context_usage: 5_000 / 200_000,
    });
    expect(stopRequests[1]!.input).toMatchObject({
      input_tokens: 6_000,
      context_limit: 200_000,
      context_usage: 6_000 / 200_000,
    });
    // Default active-route peek still sees the active route's retained 5_000,
    // while useLastRoute=true sees the override turn's 6_000.
    expect(chat.peekLastPromptTokenCount()).toBe(5_000);
    expect(chat.peekLastPromptTokenCount(true)).toBe(6_000);
    expect(uiTelemetryService.getLastPromptTokenCount()).toBe(99_999);
  });

  it('keeps per-turn usage on the Stop-hook continuation that follows an override turn', async () => {
    const config = new Config({
      sessionId: 'session-stop-override-continuation',
      cwd: tempDir,
      targetDir: tempDir,
      model: 'primary-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      disableAllHooks: false,
      overrideExtensions: [],
    });

    vi.spyOn(config, 'getContentGeneratorConfig').mockReturnValue({
      model: 'primary-model',
      contextWindowSize: 200_000,
    });
    vi.spyOn(config, 'hasHooksForEvent').mockImplementation(
      (eventName) => eventName === 'Stop',
    );

    // The continuation is a fresh send whose options carry no modelOverride,
    // so its own request must repopulate the active route the hook reads.
    const stopRequests: HookExecutionRequest[] = [];
    const mockMessageBus = {
      request: vi.fn(async (req: HookExecutionRequest) => {
        if (req.type === MessageBusType.HOOK_EXECUTION_REQUEST) {
          stopRequests.push(req);
        }
        return {
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: `corr-cont-${stopRequests.length}`,
          success: true,
          stopHookCount: 1,
          ...(stopRequests.length === 1
            ? {
                output: {
                  hookSpecificOutput: {
                    hookEventName: 'Stop',
                    additionalContext: 'Run the tests before finishing.',
                  },
                },
              }
            : {}),
        };
      }),
    } as unknown as MessageBus;
    vi.spyOn(config, 'getMessageBus').mockReturnValue(mockMessageBus);

    let callIndex = 0;
    const fakeGenerator = {
      generateContentStream: vi.fn(async () => {
        callIndex += 1;
        const promptTokenCount = callIndex === 1 ? 5_000 : 6_000;
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: `reply-${callIndex}` }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount,
              candidatesTokenCount: 10,
              totalTokenCount: promptTokenCount + 10,
            },
          } as unknown as GenerateContentResponse;
          uiTelemetryService.setLastPromptTokenCount(99_999);
        }
        return stream();
      }),
      generateContent: vi.fn(),
      countTokens: vi.fn(async () => ({ totalTokens: 0 })),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;

    vi.spyOn(config, 'getContentGenerator').mockReturnValue(fakeGenerator);
    const chat = new LlmChat(config, {}, [], undefined, uiTelemetryService);
    const client = new LlmClient(config);
    client['chat'] = chat;

    const stream = client.sendMessageStream(
      [{ text: 'inspect image' }],
      new AbortController().signal,
      'prompt-override-continuation',
      {
        type: SendMessageType.UserQuery,
        modelOverride: 'vision-override-model',
      },
    );
    while (!(await stream.next()).done) {
      // Drain both the override turn and its Stop-hook continuation.
    }

    expect(stopRequests).toHaveLength(2);
    expect(stopRequests[0]!.input).toMatchObject({
      input_tokens: 5_000,
      context_usage: 5_000 / 200_000,
    });
    expect(stopRequests[1]!.input).toMatchObject({
      stop_hook_active: true,
      input_tokens: 6_000,
      context_usage: 6_000 / 200_000,
    });
    expect(uiTelemetryService.getLastPromptTokenCount()).toBe(99_999);
  });
});
