/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import type { BaseLlmClient } from '../core/baseLlmClient.js';
import type { Config } from '../config/config.js';
import type { LlmChat } from '../core/llm-chat.js';
import { CompressionStatus } from '../core/turn.js';
import { ChatCompressionService } from './chatCompressionService.js';

function textOf(contents: Content[]): string {
  return contents
    .flatMap((c) => c.parts ?? [])
    .map((p) => p.text ?? '')
    .join('\n');
}

function pollingHistory(): Content[] {
  return [
    { role: 'user', parts: [{ text: 'Monitor job demo until it finishes' }] },
    {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'c1',
            name: 'get_status',
            args: { job: 'demo' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'c1',
            name: 'get_status',
            response: { output: 'queued' },
          },
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'c2',
            name: 'get_status',
            args: { job: 'demo' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'c2',
            name: 'get_status',
            response: { output: 'running' },
          },
        },
      ],
    },
    {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'c3',
            name: 'get_status',
            args: { job: 'demo' },
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'c3',
            name: 'get_status',
            response: { output: 'done' },
          },
        },
      ],
    },
  ];
}

describe('ChatCompressionService repetitive tool calls recovery (#20673)', () => {
  let service: ChatCompressionService;
  let mockConfig: Config;

  beforeEach(() => {
    service = new ChatCompressionService();
    mockConfig = {
      getModel: vi.fn().mockReturnValue('qwen3.7-plus'),
      getCompactionModel: vi.fn().mockReturnValue(undefined),
      getChatCompression: vi.fn().mockReturnValue({}),
      getAutoCompactThreshold: vi.fn().mockReturnValue(undefined),
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        model: 'qwen3.7-plus',
        authType: AuthType.USE_OPENAI,
        contextWindowSize: 128_000,
      }),
      getModelRouteIdentity: vi.fn().mockReturnValue('openai:qwen3.7-plus'),
      getDebugLogger: vi.fn().mockReturnValue({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
      getHookSystem: vi.fn().mockReturnValue(undefined),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      getApprovalMode: vi.fn().mockReturnValue(undefined),
      getBackgroundTaskRegistry: vi.fn().mockReturnValue(undefined),
      getMemoryManager: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('session-1'),
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getAutoMemoryContext: vi.fn().mockReturnValue(''),
      getBaseLlmClient: vi.fn(),
    } as unknown as Config;
  });

  function makeChat(history: Content[]): LlmChat {
    return {
      isForkedChat: false,
      getHistoryShallow: vi.fn().mockReturnValue(history),
      peekHistory: vi.fn().mockReturnValue(history),
      getGenerationConfig: vi.fn().mockReturnValue({}),
      getLastPromptTokenCount: vi.fn().mockReturnValue(120),
      getLastOutputTokenCount: vi.fn().mockReturnValue(20),
      isLastPromptTokenCountEstimated: vi.fn().mockReturnValue(false),
    } as unknown as LlmChat;
  }

  it('folds completed tool calls, skips cache sharing, and succeeds on short polling history', async () => {
    const capturedCalls: Array<{
      contents: Content[];
      promptCacheSharing?: boolean;
    }> = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      capturedCalls.push({
        contents: args.contents,
        promptCacheSharing: args.promptCacheSharing,
      });
      const hasToolCall = (args.contents as Content[]).some((c) =>
        c.parts?.some((p) => Boolean(p.functionCall)),
      );
      if (hasToolCall) {
        throw Object.assign(
          new Error(
            '400 Repetitive tool calls detected in the conversation history.',
          ),
          { status: 400 },
        );
      }
      return {
        text:
          '<state_snapshot><overall_goal>Monitor job demo</overall_goal>' +
          '<current_state>Job demo completed with status: done. ' +
          'Transitions observed: queued -> running -> done.</current_state></state_snapshot>',
        usage: {
          promptTokenCount: 250,
          candidatesTokenCount: 80,
          totalTokenCount: 330,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const history = pollingHistory();
    const result = await service.compress(makeChat(history), {
      promptId: 'repetitive-short',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount: 120,
      trigger: 'auto',
      repetitiveToolCalls: true,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.triggerReason).toBe('repetitive_tool_calls');
    expect(capturedCalls).toHaveLength(1);
    expect(capturedCalls[0]!.promptCacheSharing).toBeFalsy();
    const sentText = textOf(capturedCalls[0]!.contents);
    expect(sentText).toContain('queued');
    expect(sentText).toContain('running');
    expect(sentText).toContain('#3 (latest): done');
    expect(
      result.newHistory!.some((c) =>
        c.parts?.some((p) => Boolean(p.functionCall || p.functionResponse)),
      ),
    ).toBe(false);
  });

  it('retries once with folded tool calls when a manual /compress side-query is rejected for repetitive tool calls', async () => {
    const capturedCalls: Content[][] = [];
    const generateText = vi.fn().mockImplementation(async (args) => {
      capturedCalls.push(args.contents);
      const repeatedCount = (args.contents as Content[]).filter((c) =>
        c.parts?.some((p) => p.functionCall?.name === 'get_status'),
      ).length;
      if (repeatedCount >= 2) {
        throw Object.assign(
          new Error(
            '400 Repetitive tool calls detected in the conversation history.',
          ),
          { status: 400 },
        );
      }
      return {
        text: '<state_snapshot><current_state>Job demo status is done.</current_state></state_snapshot>',
        usage: {
          promptTokenCount: 200,
          candidatesTokenCount: 40,
          totalTokenCount: 240,
        },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await service.compress(makeChat(pollingHistory()), {
      promptId: 'manual-compress-repetitive',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount: 120,
      trigger: 'manual',
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(capturedCalls).toHaveLength(2);
    expect(
      capturedCalls[0]!.some((c) =>
        c.parts?.some((p) => p.functionCall?.name === 'get_status'),
      ),
    ).toBe(true);
    expect(
      capturedCalls[1]!.some((c) =>
        c.parts?.some((p) => Boolean(p.functionCall)),
      ),
    ).toBe(false);
    expect(textOf(capturedCalls[1]!)).toContain('#3 (latest): done');
  });

  it('admits a summary larger than the short polling history it replaces', async () => {
    const generateText = vi.fn().mockResolvedValue({
      text:
        '<state_snapshot><overall_goal>Monitor job demo until it finishes</overall_goal>' +
        '<current_state>' +
        'get_status({"job":"demo"}) was polled three times, in execution order. ' +
        '#1 returned "queued": the scheduler had accepted the job but no worker had claimed it yet. ' +
        '#2 returned "running": a worker had claimed the job and it was mid-execution, reporting no partial output. ' +
        '#3 (latest) returned "done": the job finished successfully, so no further polling is required. ' +
        'No other tool was called and no error was observed at any point, so the only outstanding work is to ' +
        'report the final status of job demo to the user from the latest completed result.' +
        '</current_state></state_snapshot>',
      usage: {
        promptTokenCount: 250,
        candidatesTokenCount: 320,
        totalTokenCount: 570,
      },
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await service.compress(makeChat(pollingHistory()), {
      promptId: 'repetitive-inflated-summary',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount: 120,
      trigger: 'auto',
      repetitiveToolCalls: true,
    });

    // A structured summary of a three-call polling loop can be larger than the
    // terse turns it replaces. Rejecting it as inflated would leave the
    // rejected sequence in place with no automatic way out, so this trigger
    // admits any summary that still fits the model's window.
    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.info.triggerReason).toBe('repetitive_tool_calls');
    expect(result.info.newTokenCount).toBeGreaterThan(
      result.info.originalTokenCount,
    );
  });
});
