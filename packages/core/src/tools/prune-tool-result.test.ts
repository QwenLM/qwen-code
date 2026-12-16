/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import {
  runWithAgentChat,
  runWithAgentContext,
} from '../agents/runtime/agent-context.js';
import type { Config } from '../config/config.js';
import type { LlmChat } from '../core/llm-chat.js';
import { LlmClient } from '../core/client.js';
import { ToolErrorType } from './tool-error.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { Kind } from './tools.js';
import { PruneToolResultTool } from './prune-tool-result.js';

function makeMockChat(initialHistory: Content[]) {
  let history = initialHistory;
  const completedToolCallIds = ['c1'];
  const chat = {
    getHistoryShallow: vi.fn(() => history),
    getHistory: vi.fn(() => history),
    getCompletedToolCallIds: vi.fn(() => completedToolCallIds),
    setHistory: vi.fn((next: Content[]) => {
      history = next;
    }),
  };
  return {
    chat: chat as unknown as LlmChat,
    spies: chat,
    getCurrentHistory: () => history,
  };
}

function makeClientConfig(mainChat: LlmChat) {
  const recordMicrocompaction = vi.fn();
  const invalidateByPath = vi.fn();
  const markReadEvictedFromHistory = vi.fn(() => false);
  const clearCache = vi.fn();
  const markMemoryBodiesEvictedFromHistory = vi.fn();
  const markAllMemoryBodiesEvictedFromHistory = vi.fn();

  const config = {
    getProjectRoot: () => '/repo',
    getTargetDir: () => '/repo',
    getClearContextOnIdle: () => ({
      toolResultsThresholdMinutes: 60,
      toolResultsNumToKeep: 5,
    }),
    getChatRecordingService: () => ({ recordMicrocompaction }),
    getFileReadCache: () => ({
      clear: clearCache,
      invalidateByPath,
      markReadEvictedFromHistory,
    }),
    getExecutionEnvironment: () => undefined,
    getMemoryManager: () => ({
      markMemoryBodiesEvictedFromHistory,
      markAllMemoryBodiesEvictedFromHistory,
    }),
  } as unknown as Config;

  const client = new LlmClient(config);
  (client as unknown as { chat: LlmChat }).chat = mainChat;
  (config as unknown as { getGeminiClient: () => LlmClient }).getGeminiClient =
    () => client;

  return {
    config,
    client,
    recordMicrocompaction,
    invalidateByPath,
    clearCache,
    markMemoryBodiesEvictedFromHistory,
  };
}

describe('PruneToolResultTool', () => {
  it('declares deferred Think tool metadata and validates required params', () => {
    const config = {} as Config;
    const tool = new PruneToolResultTool(config);

    expect(tool.name).toBe(ToolNames.PRUNE_TOOL_RESULT);
    expect(tool.displayName).toBe(ToolDisplayNames.PRUNE_TOOL_RESULT);
    expect(tool.kind).toBe(Kind.Think);
    expect(tool.shouldDefer).toBe(true);
    expect(tool.alwaysLoad).toBe(false);

    expect(() => tool.build({ call_id: '   ', summary: 'irrelevant' })).toThrow(
      /call_id/i,
    );
    expect(() => tool.build({ call_id: 'c1', summary: '   ' })).toThrow(
      /summary/i,
    );
  });

  it('prunes a current-turn tool result through LlmClient, records edit, and disarms read cache', async () => {
    const initialHistory: Content[] = [
      { role: 'user', parts: [{ text: 'check repo' }] },
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'c1',
              name: ToolNames.READ_FILE,
              args: { file_path: '/repo/dist/bundle.js' },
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
              name: ToolNames.READ_FILE,
              response: { output: 'minified '.repeat(500) },
            },
          },
        ],
      },
    ];

    const { chat, spies, getCurrentHistory } = makeMockChat(initialHistory);
    const { config, recordMicrocompaction, invalidateByPath } =
      makeClientConfig(chat);

    const tool = new PruneToolResultTool(config);
    const invocation = tool.build({
      call_id: 'c1',
      summary: 'minified dist/bundle.js, not source code',
    });

    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.returnDisplay).toContain('Pruned c1');
    expect(result.returnDisplay).toContain(
      '[Pruned] minified dist/bundle.js, not source code',
    );
    expect(spies.setHistory).toHaveBeenCalledTimes(1);
    expect(
      getCurrentHistory()[2]?.parts?.[0]?.functionResponse?.response?.[
        'output'
      ],
    ).toBe('[Pruned] minified dist/bundle.js, not source code');
    expect(recordMicrocompaction).toHaveBeenCalledTimes(1);
    expect(invalidateByPath).toHaveBeenCalledWith('/repo/dist/bundle.js');
  });

  it('applies a prune that saves no estimated tokens without inflating it', async () => {
    // A 100-char output and the 99-char replacement both estimate 25 tokens.
    const summary = 's'.repeat(90);
    const initialHistory: Content[] = [
      { role: 'user', parts: [{ text: 'run search' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'c1', name: ToolNames.GREP, args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'c1',
              name: ToolNames.GREP,
              response: { output: 'z'.repeat(100) },
            },
          },
        ],
      },
    ];

    const { chat, spies, getCurrentHistory } = makeMockChat(initialHistory);
    const { config } = makeClientConfig(chat);

    const tool = new PruneToolResultTool(config);
    const invocation = tool.build({ call_id: 'c1', summary });

    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(spies.setHistory).toHaveBeenCalledTimes(1);
    expect(
      getCurrentHistory()[2]?.parts?.[0]?.functionResponse?.response?.[
        'output'
      ],
    ).toBe(`[Pruned] ${summary}`);
    expect(result.returnDisplay).toContain('(~0 tokens saved)');
    expect(result.llmContent).toContain('(~0 tokens saved)');
  });

  it('returns an invalid-params error when pruning is rejected', async () => {
    const initialHistory: Content[] = [
      { role: 'user', parts: [{ text: 'turn 1' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'c1', name: ToolNames.GREP, args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'c1',
              name: ToolNames.GREP,
              response: { output: 'junk '.repeat(400) },
            },
          },
        ],
      },
      { role: 'model', parts: [{ text: 'done' }] },
      { role: 'user', parts: [{ text: 'turn 2' }] },
    ];

    const { chat, spies } = makeMockChat(initialHistory);
    const { config, recordMicrocompaction } = makeClientConfig(chat);

    const tool = new PruneToolResultTool(config);
    const invocation = tool.build({
      call_id: 'c1',
      summary: 'earlier turn junk',
    });

    const result = await invocation.execute(new AbortController().signal);
    expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
    expect(result.error?.message).toContain('earlier turn');
    expect(spies.setHistory).not.toHaveBeenCalled();
    expect(recordMicrocompaction).not.toHaveBeenCalled();
  });

  it('scopes pruning to the active subagent chat without touching main chat or transcript', async () => {
    const mainHistory: Content[] = [
      { role: 'user', parts: [{ text: 'main prompt' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'c1', name: ToolNames.GREP, args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'c1',
              name: ToolNames.GREP,
              response: { output: 'main output '.repeat(200) },
            },
          },
        ],
      },
    ];
    const subHistory: Content[] = [
      { role: 'user', parts: [{ text: 'subagent prompt' }] },
      {
        role: 'model',
        parts: [{ functionCall: { id: 'c1', name: ToolNames.GREP, args: {} } }],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'c1',
              name: ToolNames.GREP,
              response: { output: 'subagent junk '.repeat(200) },
            },
          },
        ],
      },
    ];

    const main = makeMockChat(mainHistory);
    const sub = makeMockChat(subHistory);
    const { config, recordMicrocompaction } = makeClientConfig(main.chat);
    const tool = new PruneToolResultTool(config);
    const invocation = tool.build({
      call_id: 'c1',
      summary: 'subagent junk pruned',
    });

    const result = await runWithAgentContext('agent-1', () =>
      runWithAgentChat(sub.chat, () =>
        invocation.execute(new AbortController().signal),
      ),
    );

    expect(result.error).toBeUndefined();
    expect(sub.spies.setHistory).toHaveBeenCalledTimes(1);
    expect(
      sub.getCurrentHistory()[2]?.parts?.[0]?.functionResponse?.response?.[
        'output'
      ],
    ).toBe('[Pruned] subagent junk pruned');
    expect(main.spies.setHistory).not.toHaveBeenCalled();
    expect(recordMicrocompaction).not.toHaveBeenCalled();
  });

  it('refuses to touch main chat when inside an agent context with no agent chat', async () => {
    const main = makeMockChat([]);
    const { config } = makeClientConfig(main.chat);
    const tool = new PruneToolResultTool(config);
    const invocation = tool.build({
      call_id: 'c1',
      summary: 'should fail',
    });

    const result = await runWithAgentContext('agent-orphan', () =>
      invocation.execute(new AbortController().signal),
    );

    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(main.spies.setHistory).not.toHaveBeenCalled();
  });
});
