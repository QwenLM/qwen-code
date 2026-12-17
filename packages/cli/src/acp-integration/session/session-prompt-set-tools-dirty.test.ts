/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEmptyStream,
  mockChat,
  mockConfig,
  mockLlmClient,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';

const daemonContext = {
  version: 1 as const,
  sessionId: 'test-session-id',
  promptId: 'prompt-1',
};

describe('Session.prompt turn-scoped setTools dirty check', () => {
  setupSessionTests();

  let waiter: Parameters<Config['setAsyncUserQuestionWaiter']>[0];
  let toolsRef: unknown[];
  const setWaiter = vi.fn<Config['setAsyncUserQuestionWaiter']>();

  beforeEach(() => {
    waiter = undefined;
    toolsRef = [{ functionDeclarations: [] }];
    setWaiter.mockReset().mockImplementation((next) => {
      const changed = Boolean(waiter) !== Boolean(next);
      waiter = next;
      return changed;
    });

    mockConfig.isUnifiedAgentLoopEnabled = vi.fn(() => true);
    mockConfig.isEventBusAgentLoopEnabled = vi.fn(() => true);
    mockConfig.getAsyncUserQuestionHostSupported = vi.fn(() => true);
    mockConfig.setAsyncUserQuestionWaiter = setWaiter;
    mockConfig.getAsyncUserQuestionWaiter = vi.fn(() => waiter);

    const registered: string[] = [
      ToolNames.ASK_USER_QUESTION,
      ToolNames.ASK_USER_QUESTION_ASYNC,
      ToolNames.WAIT_FOR_USER_INPUT,
    ];
    const registeredTools = new Map(
      registered.map((name) => [
        name,
        {
          name,
          description: `desc:${name}`,
          parameterSchema: { type: 'object' },
        },
      ]),
    );
    mockToolRegistry.getAllToolNames = vi.fn(() => registered);
    mockToolRegistry.getTool = vi.fn(
      (name: string) => registeredTools.get(name) as never,
    );
    Object.assign(mockToolRegistry, {
      getDeferredToolSummary: vi.fn(() => []),
      isDeferredToolRevealed: vi.fn(() => false),
      getMcpServerInstructions: vi.fn(() => new Map()),
    });

    Object.assign(mockChat, {
      getGenerationConfig: vi.fn(() => ({ tools: toolsRef })),
    });
    mockLlmClient.setTools = vi.fn(async () => {
      toolsRef = [{ functionDeclarations: [...registered] }];
    });
    Object.assign(mockLlmClient, {
      admitUserPrompt: vi.fn().mockResolvedValue({ blocked: false }),
      sendMessageStream: vi.fn().mockImplementation(createEmptyStream),
    });
  });

  it('skips redundant setTools across consecutive async-question prompts and refreshes on state change', async () => {
    // Turn 1: first async-question prompt -> declares tools once, clears waiter in finally.
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'turn 1' }],
        _meta: { 'qwen.asyncUserQuestions': true },
      },
      daemonContext,
    );
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(1);
    expect(setWaiter).toHaveBeenLastCalledWith(undefined);

    // Turn 2: steady-state async-question prompt -> skips setTools completely.
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'turn 2' }],
        _meta: { 'qwen.asyncUserQuestions': true },
      },
      { ...daemonContext, promptId: 'prompt-2' },
    );
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(1);
    expect(setWaiter).toHaveBeenLastCalledWith(undefined);

    // Turn 3: non-async prompt -> refreshes setTools to strip async-question tools.
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'turn 3' }],
      },
      { ...daemonContext, promptId: 'prompt-3' },
    );
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(2);

    // Turn 4: another non-async prompt -> stays skipped.
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'turn 4' }],
      },
      { ...daemonContext, promptId: 'prompt-4' },
    );
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(2);

    // Turn 5: re-arms async questions -> runs setTools once.
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'turn 5' }],
        _meta: { 'qwen.asyncUserQuestions': true },
      },
      { ...daemonContext, promptId: 'prompt-5' },
    );
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(3);

    // External setTools replaces chat.generationConfig.tools ref -> Turn 6 detects drift and re-syncs.
    toolsRef = [{ functionDeclarations: ['external-mcp-update'] }];
    await session.prompt(
      {
        sessionId: 'test-session-id',
        prompt: [{ type: 'text', text: 'turn 6' }],
        _meta: { 'qwen.asyncUserQuestions': true },
      },
      { ...daemonContext, promptId: 'prompt-6' },
    );
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(4);
  });
});
