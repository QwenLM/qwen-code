/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, type Mock } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { LoopEventBus } from '@qwen-code/qwen-code-core/event-bus/bus.js';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
  type Turn,
} from '@qwen-code/qwen-code-core/core/turn.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import type { LoadedSettings } from './config/settings.js';
import type { ModSession } from './services/mod-session.js';

/**
 * Rows for the headless streaming-dispatch gate. Kept beside the probe so the
 * oversized `nonInteractiveCli.test.ts` only carries a compact parameterised
 * suite (diff-scoped test file size guard).
 */
export const STREAMING_DISPATCH_GATE_ROWS = [
  {
    label:
      'enables streaming dispatch when budget is unlimited (-1) and no Mod tool hooks are active',
    maxToolCalls: -1,
    hasModToolHooks: false,
    expectStreamingEvent: true,
  },
  {
    label: 'disables streaming dispatch when finite budget is 0',
    maxToolCalls: 0,
    hasModToolHooks: false,
    expectStreamingEvent: false,
  },
  {
    label: 'disables streaming dispatch when finite budget is positive (2)',
    maxToolCalls: 2,
    hasModToolHooks: false,
    expectStreamingEvent: false,
  },
  {
    label: 'disables streaming dispatch when Mod tool hooks are active',
    maxToolCalls: -1,
    hasModToolHooks: true,
    expectStreamingEvent: false,
  },
] as const;

/**
 * Production awaits `initialize` before it reads the gate and calls
 * `flushLogs` / `flushOutput` on the way out, so a partial stub would abort the
 * run before the gate and make the row vacuously pass.
 */
function makeModToolHookSession(): ModSession {
  return {
    hasToolHooks: true,
    initialize: vi.fn().mockResolvedValue(undefined),
    flushLogs: vi.fn(),
    flushOutput: vi.fn().mockResolvedValue(undefined),
    discardSubmittedPrompts: vi.fn(),
    notePersonPrompt: vi.fn(),
    submitPrompt: vi.fn(() => ({ text: '', context: undefined })),
    hasSubmittedPrompts: vi.fn(() => false),
    takeSubmittedPrompt: vi.fn(() => undefined),
    syncSession: vi.fn().mockResolvedValue(undefined),
    toolCall: vi.fn(),
    startTurn: vi.fn(() => ({
      onText: vi.fn(),
      onToolStart: vi.fn(),
      onToolEnd: vi.fn(),
      finish: vi.fn(),
    })),
  } as unknown as ModSession;
}

export interface StreamingDispatchProbeDeps {
  config: Config;
  settings: LoadedSettings;
  llmClient: { sendMessageStream: Mock };
  executeToolCallMock: Mock;
  createStreamFromEvents: (
    events: ServerLlmStreamEvent[],
  ) => AsyncGenerator<ServerLlmStreamEvent, Turn | undefined>;
  answerStream: () => AsyncGenerator<ServerLlmStreamEvent, Turn | undefined>;
}

export interface StreamingDispatchProbeResult {
  runError: unknown;
  reachedModel: boolean;
  modInitializeCalled: boolean;
  publishedToolCallCount: number;
}

/**
 * Drive one real `runNonInteractive` turn and report whether the kernel
 * published `llm.tool_call`, which is the observable of the streaming gate.
 */
export async function probeStreamingDispatchGate(
  row: { maxToolCalls: number; hasModToolHooks: boolean },
  deps: StreamingDispatchProbeDeps,
): Promise<StreamingDispatchProbeResult> {
  const { config, settings, llmClient, executeToolCallMock } = deps;
  vi.mocked(config.getMaxToolCalls).mockReturnValue(row.maxToolCalls);
  Object.assign(config, {
    isEventBusAgentLoopEnabled: vi.fn(() => true),
    isStreamingToolDispatchEnabled: vi.fn(() => true),
    getSessionExecutionEngine: vi.fn(() => undefined),
  });

  const modSession = row.hasModToolHooks ? makeModToolHookSession() : undefined;
  const publishSpy = vi.spyOn(LoopEventBus.prototype, 'publish');
  llmClient.sendMessageStream
    .mockReturnValueOnce(
      deps.createStreamFromEvents([
        {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'budget-gate-call',
            name: 'read_file',
            args: { file_path: '/tmp/a.txt' },
            isClientInitiated: false,
            prompt_id: 'prompt-streaming-budget',
            streamingReady: true,
          },
        },
      ]),
    )
    .mockReturnValueOnce(deps.answerStream());

  // The Mod executor runs tools through `executeToolCall`, which the host
  // suite mocks; without a result the row would die in tool settlement
  // instead of exercising the gate.
  executeToolCallMock.mockResolvedValue({
    callId: 'budget-gate-call',
    responseParts: [{ text: 'gate tool execution' }],
    resultDisplay: 'gate',
    error: undefined,
    errorType: undefined,
    executionStatus: 'success',
  });

  let runError: unknown;
  try {
    await runNonInteractive(
      config,
      settings,
      'Check budget gate',
      'prompt-streaming-budget',
      modSession ? { modSession } : undefined,
    );
  } catch (error) {
    runError = error;
  }

  const result: StreamingDispatchProbeResult = {
    runError,
    reachedModel: llmClient.sendMessageStream.mock.calls.length > 0,
    modInitializeCalled:
      modSession !== undefined &&
      vi.mocked(modSession.initialize).mock.calls.length > 0,
    publishedToolCallCount: publishSpy.mock.calls.filter(
      ([ev]) => ev.type === 'llm.tool_call',
    ).length,
  };
  publishSpy.mockRestore();
  return result;
}
