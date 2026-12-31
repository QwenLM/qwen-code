/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import * as classifier from '@qwen-code/qwen-code-core/permissions/classifier.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import type { Content } from '@google/genai';
import type { ConfigInitializeOptions } from '@qwen-code/qwen-code-core/config/config.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runHostedHarnessTextTurn } from './hosted-harness-model.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';

const state = vi.hoisted(() => ({
  config: undefined as unknown as {
    [key: string]: unknown;
  },
}));

vi.mock('./support/config/config.js', () => ({
  loadCliConfig: vi.fn(async () => state.config),
}));

const input = {
  sessionId: '22222222-2222-4222-8222-222222222222',
  cwd: '/workspace',
  history: [],
  prompt: 'continue',
  promptId: '33333333-3333-4333-8333-333333333333',
  signal: new AbortController().signal,
};

function installConfig() {
  const tools = new Set(['edit']);
  const budget = new TurnBudget();
  const sendMessageStream = vi.fn(async function* () {
    yield { type: LlmEventType.Content, value: 'done' };
    yield { type: LlmEventType.Finished };
  });
  const getHistory = vi.fn<() => Content[]>(() => [
    { role: 'model', parts: [{ text: 'answer' }] },
  ]);
  const initialize = vi
    .fn<(options?: ConfigInitializeOptions) => Promise<void>>()
    .mockResolvedValue(undefined);
  const refreshAuth = vi.fn(async () => undefined);
  state.config = {
    initialize,
    getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
    refreshAuth,
    getToolRegistry: () => ({
      warmAll: vi.fn(async () => undefined),
      getAllTools: () => [...tools].map((name) => ({ name })),
      unregisterTool: vi.fn((name: string) => tools.delete(name)),
      getFunctionDeclarations: () => [...tools],
    }),
    getLlmClient: () => ({
      initialize: vi.fn().mockResolvedValue(undefined),
      setTools: vi.fn(async () => undefined),
      refreshSystemInstruction: vi.fn(async () => undefined),
      getChat: () => ({ setHistory: vi.fn(), setTools: vi.fn() }),
      getHistory,
      getHistoryTail: (count: number) => getHistory().slice(-count),
      sendMessageStream,
    }),
    getModel: () => 'test-model',
    getMaxSessionTurns: () => -1,
    getMaxToolCallsPerTurn: () => 1000,
    getContentGeneratorConfig: () => undefined,
    getEffectiveInputModalities: () => ({ image: false }),
    setUserMemory: vi.fn(),
    setPromptToolSnapshot: vi.fn(),
    setPromptAgentReachable: vi.fn(),
    getTurnBudget: () => budget,
    shutdown: vi.fn(async () => undefined),
  };
}

describe('hosted harness long-session permission intent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installConfig();
  });
  afterEach(() => vi.restoreAllMocks());

  it('forwards earlier user intent for >40-message hosted permissions', async () => {
    const grant = 'Please edit notes.txt once local tests pass.';
    const classify = vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    let permissionClassifier:
      | Parameters<
          import('./hosted-workspace-tool-turn.js').HostedWorkspaceToolTurn['setPermissionClassifier']
        >[0]
      | undefined;

    const history: Array<Record<string, unknown>> = [
      {
        type: 'user',
        daemonPromptId: 'prior',
        message: { role: 'user', parts: [{ text: grant }] },
      },
      ...Array.from({ length: 41 }, (_, index) => ({
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: `call-${index}`,
                name: ToolNames.READ_FILE,
                args: { file_path: `/workspace/file-${index}.ts` },
              },
            },
          ],
        },
      })),
    ];

    await runHostedHarnessTextTurn({
      ...input,
      classifierUserText: async () =>
        new Map([
          ['prior', grant],
          [input.promptId, 'continue'],
        ]),
      history: history as unknown as ChatRecord[],
      toolTurn: {
        declarations: async () => [],
        execute: async () => [],
        consumeResults: async () => undefined,
        setPermissionClassifier: (value) => {
          permissionClassifier = value;
        },
      },
    });

    expect(permissionClassifier).toBeDefined();
    await permissionClassifier!(
      {
        name: ToolNames.EDIT,
        callId: 'edit-call',
        args: { file_path: 'notes.txt', old_string: 'a', new_string: 'b' },
        prompt_id: input.promptId,
        isClientInitiated: false,
      },
      input.signal,
    );

    expect(classify).toHaveBeenCalledTimes(1);
    const request = classify.mock.calls[0]![0];
    expect(request.messages.length).toBeGreaterThan(40);
    expect(request.earlierUserIntent?.entries).toEqual([
      { ordinal: 1, text: grant },
    ]);
  });
});
