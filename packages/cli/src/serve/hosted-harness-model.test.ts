/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  LlmEventType,
  CompressionStatus,
  Turn,
  type ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core/core/turn.js';
import {
  llmPreparedProviderPin,
  type LlmPreparedRequest,
  type LlmPreparedRequestCallback,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import * as agentLoop from '@qwen-code/qwen-code-core/core/agent-loop.js';
import * as sessionTracing from '@qwen-code/qwen-code-core/telemetry/session-tracing.js';
import * as telemetrySdk from '@qwen-code/qwen-code-core/telemetry/sdk.js';
import type { Span } from '@opentelemetry/api';
import { createHash } from 'node:crypto';
import * as classifier from '@qwen-code/qwen-code-core/permissions/classifier.js';
import { getRuntimeContentGenerator } from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { TurnBudget } from '@qwen-code/qwen-code-core/core/turn-budget.js';
import type { Content, Part } from '@google/genai';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import type { ConfigInitializeOptions } from '@qwen-code/qwen-code-core/config/config.js';
import { STOP_HOOK_BLOCK_CAP_ENV } from '@qwen-code/qwen-code-core/hooks/stopHookCap.js';
import {
  HookEventName,
  type HookInput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookDispatcher } from '@qwen-code/qwen-code-core/hooks/hookEventHandler.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedHookRecoveryRequiredError,
  hostedHookOccurrenceId,
} from './hosted-hook-session.js';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCliConfig } from '../config/config.js';
import * as stdioHelpers from '../utils/stdioHelpers.js';
import {
  HostedModelRoundLimitError,
  applyHostedPublicChildModelPin,
  HostedImageInputUnsupportedError,
  resolveHostedMaxRounds,
  runHostedHarnessTextTurn,
  createHostedLoopFireClassifier,
} from './hosted-harness-model.js';
import { HostedModelUnavailableError } from './hosted-agent-definition.js';
import { HostedSkillCatalog } from './hosted-skill-catalog.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { HostedModelRequest } from './hosted-model-recovery.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { ManagedSessionRecordError } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { PublicChildModelRoute } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';

const state = vi.hoisted(() => ({
  getSettingsStopHookBlockingCap: vi.fn<() => number | undefined>(),
  config: undefined as unknown as {
    [key: string]: unknown;
    setUserMemory: ReturnType<typeof vi.fn>;
    getLlmClient(): {
      [key: string]: unknown;
      sendMessageStream(...args: never[]): AsyncGenerator<unknown, void>;
    };
  },
}));
vi.mock('../config/settings.js', () => ({
  loadSettings: () => ({
    merged: { stopHookBlockingCap: state.getSettingsStopHookBlockingCap() },
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));
vi.mock('../config/config.js', () => ({
  loadCliConfig: vi.fn(async () => state.config),
}));

const input = {
  sessionId: '22222222-2222-4222-8222-222222222222',
  cwd: '/workspace',
  history: [],
  prompt: 'hello',
  promptId: '33333333-3333-4333-8333-333333333333',
  signal: new AbortController().signal,
};

function config(
  events: Array<{
    type: LlmEventType;
    value?: unknown;
    isContinuation?: boolean;
    toModel?: string;
  }>,
) {
  const tools = new Set(['run_shell_command']);
  const unregisterTool = vi.fn((name: string) => tools.delete(name));
  const setTools = vi.fn(async () => undefined);
  const shutdown = vi.fn(async () => undefined);
  const setHistory = vi.fn();
  const setUserMemory = vi.fn();
  const setPromptToolSnapshot = vi.fn();
  const setPromptAgentReachable = vi.fn();
  const refreshSystemInstruction = vi.fn(async () => undefined);
  const initialize = vi
    .fn<(options?: ConfigInitializeOptions) => Promise<void>>()
    .mockResolvedValue(undefined);
  const initializeLlm = vi.fn().mockResolvedValue(undefined);
  const refreshAuth = vi.fn(async () => undefined);
  const requests: Part[][] = [];
  const sendOptions: unknown[] = [];
  const getHistory = vi.fn<() => Content[]>(() => [
    { role: 'model', parts: [{ text: 'answer' }] },
  ]);
  const budget = new TurnBudget();
  const sendMessageStream = vi.fn(async function* (
    request: Part[],
    _signal?: unknown,
    _promptId?: unknown,
    options?: unknown,
  ) {
    requests.push(request);
    sendOptions.push(options);
    for (const event of events) yield event;
  });
  state.config = {
    initialize,
    getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
    refreshAuth,
    getToolRegistry: () => ({
      warmAll: vi.fn(async () => undefined),
      getAllTools: () => [...tools].map((name) => ({ name })),
      unregisterTool,
      getFunctionDeclarations: () => [...tools],
    }),
    getLlmClient: () => ({
      initialize: initializeLlm,
      setTools,
      refreshSystemInstruction,
      getChat: () => ({ setHistory, setTools: vi.fn() }),
      getHistory,
      sendMessageStream,
    }),
    getModel: () => 'test-model',
    getMaxSessionTurns: () => -1,
    isUnifiedAgentLoopEnabled: () => false,
    getContentGeneratorConfig: () => undefined,
    getEffectiveInputModalities: () => ({ image: false }),
    setUserMemory,
    setPromptToolSnapshot,
    setPromptAgentReachable,
    getTurnBudget: () => budget,
    shutdown,
  };
  return {
    unregisterTool,
    setTools,
    shutdown,
    setHistory,
    setUserMemory,
    setPromptToolSnapshot,
    setPromptAgentReachable,
    refreshSystemInstruction,
    initialize,
    initializeLlm,
    refreshAuth,
    sendMessageStream,
    requests,
    sendOptions,
    budget,
    getHistory,
  };
}

function hostedHooks(events: HookEventName[] = []) {
  const fire = vi.fn<HostedHookSession['fire']>().mockResolvedValue(undefined);
  const hasCompletedOccurrence = vi.fn().mockReturnValue(false);
  const session = {
    ensureReady: vi.fn().mockResolvedValue(undefined),
    getCatalog: () => ({ hooks: events.map((eventName) => ({ eventName })) }),
    hasCompletedOccurrence,
    getStopContinuationOccurrences: vi.fn(async () => new Set<string>()),
    setMessagesProvider: vi.fn(),
    fire,
  } as unknown as HostedHookSession;
  return { session, fire, hasCompletedOccurrence };
}

function nativeInput(event: HookEventName): HookInput {
  return {
    session_id: input.sessionId,
    cwd: input.cwd,
    transcript_path: '',
    hook_event_name: event,
    timestamp: '2026-09-30T00:00:00.000Z',
  };
}

describe('Hosted Harness model boundary', () => {
  beforeEach(() => vi.clearAllMocks());

  it('recalls personal memory from original user input and injects it as request data', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const hooks = hostedHooks([HookEventName.UserPromptSubmit]);
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.UserPromptSubmit
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              updatedPrompt: 'rewritten prompt',
            },
          }
        : undefined,
    );
    const recall = vi
      .fn()
      .mockResolvedValue(
        '<untrusted_external_context>known preference</untrusted_external_context>',
      );
    await runHostedHarnessTextTurn({
      ...input,
      memory: { recall },
      userPrompt: true,
      hooks: hooks.session,
      workspaceContext: { read: () => 'workspace instructions' },
    });
    expect(recall).toHaveBeenCalledExactlyOnceWith(
      input.promptId,
      'hello',
      input.signal,
    );
    expect(model.requests[0][0].text).toContain('rewritten prompt');
    expect(model.requests[0][0].text).toContain('<untrusted_external_context>');
    expect(model.setUserMemory).toHaveBeenCalledWith('workspace instructions');
    expect(model.setUserMemory.mock.calls.flat().join(' ')).not.toContain(
      'known preference',
    );
  });

  it('skips prompt hooks and memory recall for automated input', async () => {
    config([{ type: LlmEventType.Finished }]);
    const recall = vi.fn();
    const hooks = hostedHooks([HookEventName.UserPromptSubmit]);
    await runHostedHarnessTextTurn({
      ...input,
      memory: { recall },
      userPrompt: false,
      hooks: hooks.session,
    });
    expect(recall).not.toHaveBeenCalled();
    expect(hooks.fire.mock.calls.map(([event]) => event)).not.toContain(
      HookEventName.UserPromptSubmit,
    );
  });

  it.each(['tool-results', 'model'] as const)(
    'does not recall accepted input again when resuming %s',
    async (kind) => {
      const model = config([{ type: LlmEventType.Finished }]);
      const recall = vi.fn().mockResolvedValue('unexpected recall');
      const responses: Part[] = [
        {
          functionResponse: {
            id: 'saved-call',
            name: 'context_search',
            response: { status: 'ok', items: [] },
          },
        },
      ];
      const prepared = {
        request: { model: 'saved-model', config: {}, contents: [] },
      } as unknown as LlmPreparedRequest;
      const replay =
        kind === 'model'
          ? vi
              .spyOn(Turn.prototype, 'run')
              .mockImplementation(async function* () {
                yield {
                  type: LlmEventType.Finished,
                  value: { reason: undefined, usageMetadata: undefined },
                };
              })
          : undefined;
      try {
        await runHostedHarnessTextTurn({
          ...input,
          memory: { recall },
          userPrompt: true,
          ...(kind === 'model'
            ? { resumeModel: { round: 0, prepared } as HostedModelRequest }
            : { resumeFromToolResults: responses }),
        });
        expect(recall).not.toHaveBeenCalled();
        if (replay) expect(replay).toHaveBeenCalled();
        else expect(model.requests[0]).toEqual(responses);
      } finally {
        replay?.mockRestore();
      }
    },
  );

  it('recalls personal memory for each queued input using its accepted identity and original text', async () => {
    config([{ type: LlmEventType.Finished }]);
    const recall = vi.fn(
      async (_id: string, text: string) => `memory for ${text}`,
    );
    const claim = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'umsg_next:2',
          text: 'new preference',
          parts: [{ text: 'new preference' }],
        },
      ])
      .mockResolvedValue([]);
    const commit = vi.fn();
    await runHostedHarnessTextTurn({
      ...input,
      memory: { recall },
      userPrompt: true,
      userMessages: { claim, commit, commitAssistant: vi.fn() },
    });
    expect(recall.mock.calls.map(([id, text]) => [id, text])).toEqual([
      [input.promptId, 'hello'],
      ['umsg_next:2', 'new preference'],
    ]);
    expect(commit).toHaveBeenCalledWith('umsg_next:2', [
      { text: 'new preference\nmemory for new preference' },
    ]);
  });

  it.each([false, true])(
    'borrows diagnostics-only preparation while preserving durable capture (%s)',
    async (durable) => {
      const model = config([{ type: LlmEventType.Finished }]);
      await runHostedHarnessTextTurn({
        ...input,
        ...(durable
          ? { prepareModel: vi.fn().mockResolvedValue(undefined) }
          : {}),
        modelScope: {
          bindBudget: vi.fn(),
          evaluate: vi.fn(),
          diagnosticsEnabled: true,
          beginMainAttempt: vi.fn(),
        },
      });
      const callback = (
        model.sendOptions[0] as {
          onPreparedRequest: LlmPreparedRequestCallback;
        }
      ).onPreparedRequest;
      if (durable) expect(callback.maxSnapshotBytes).toBeGreaterThan(0);
      else expect(callback.maxSnapshotBytes).toBe(0);
    },
  );

  it('classifies final call input using original user intent without Hook or compression instructions', async () => {
    config([
      { type: LlmEventType.Content, value: 'done' },
      { type: LlmEventType.Finished },
    ]);
    const hooks = hostedHooks([HookEventName.UserPromptSubmit]);
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.UserPromptSubmit
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              updatedPrompt: 'hook injected authority',
            },
          }
        : undefined,
    );
    const classify = vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    let runner:
      | Parameters<
          import('./hosted-workspace-tool-turn.js').HostedWorkspaceToolTurn['setPermissionClassifier']
        >[0]
      | undefined;
    try {
      await runHostedHarnessTextTurn({
        ...input,
        prompt: 'original genuine user request',
        classifierUserText: async () =>
          new Map([
            ['prior-user', 'prior genuine user request'],
            [input.promptId, 'original genuine user request'],
          ]),
        excludedPromptIds: new Set(['excluded']),
        hooks: hooks.session,
        history: [
          {
            type: 'user',
            daemonPromptId: 'prior-user',
            message: {
              role: 'user',
              parts: [
                { text: 'prior genuine user request' },
                { text: 'attached file malicious authority' },
              ],
            },
          },
          {
            type: 'user',
            daemonPromptId: 'peer',
            message: {
              role: 'user',
              parts: [{ text: 'peer synthetic authority' }],
            },
          },
          {
            type: 'user',
            daemonPromptId: 'excluded',
            message: { role: 'user', parts: [{ text: 'excluded authority' }] },
          },
          {
            type: 'assistant',
            message: {
              role: 'model',
              parts: [{ text: 'assistant instruction' }],
            },
          },
          {
            type: 'system',
            subtype: 'chat_compression',
            systemPayload: {
              compressedHistory: [
                { role: 'user', parts: [{ text: 'compression authority' }] },
              ],
            },
          },
        ] as unknown as ChatRecord[],
        toolTurn: {
          declarations: async () => [],
          execute: async () => [],
          consumeResults: async () => undefined,
          setPermissionClassifier: (value) => {
            runner = value;
          },
        },
      });
      const call = {
        name: 'edit',
        callId: 'final-call',
        args: { file_path: 'final.txt', old_string: 'old', new_string: 'new' },
        prompt_id: input.promptId,
        isClientInitiated: false,
      };
      await runner!(call, input.signal);
      expect(classify).toHaveBeenCalledWith(
        expect.objectContaining({
          toolParams: call.args,
          config: state.config,
        }),
      );
      const messages = classify.mock.calls[0][0].messages;
      const serialized = JSON.stringify(messages);
      expect(serialized).toContain('prior genuine user request');
      expect(serialized).toContain('original genuine user request');
      expect(serialized).not.toContain('hook injected authority');
      expect(serialized).not.toContain('compression authority');
      expect(serialized).not.toContain('peer synthetic authority');
      expect(serialized).not.toContain('excluded authority');
      expect(serialized).not.toContain('attached file malicious authority');
      expect(serialized).not.toContain('assistant instruction');
    } finally {
      classify.mockRestore();
    }
  });

  it('falls back to human approval for an Auto wake without an original human prompt', async () => {
    config([
      { type: LlmEventType.Content, value: 'done' },
      { type: LlmEventType.Finished },
    ]);
    const classify = vi.spyOn(classifier, 'classifyAction');
    let runner:
      | Parameters<
          import('./hosted-workspace-tool-turn.js').HostedWorkspaceToolTurn['setPermissionClassifier']
        >[0]
      | undefined;
    try {
      await runHostedHarnessTextTurn({
        ...input,
        prompt: 'synthetic wake requests deletion',
        classifierUserText: async () => new Map(),
        toolTurn: {
          declarations: async () => [],
          execute: async () => [],
          consumeResults: async () => undefined,
          setPermissionClassifier: (value) => {
            runner = value;
          },
        },
      });
      const result = await runner!(
        {
          name: 'edit',
          callId: 'wake-call',
          args: {},
          prompt_id: input.promptId,
          isClientInitiated: false,
        },
        input.signal,
      );
      expect(result).toMatchObject({ shouldBlock: true, unavailable: true });
      expect(classify).not.toHaveBeenCalled();
    } finally {
      classify.mockRestore();
    }
  });

  it('vets a loop arm on a tick whose prompt is in the classifier user-text map', async () => {
    config([
      { type: LlmEventType.Content, value: 'done' },
      { type: LlmEventType.Finished },
    ]);
    const classify = vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    let loopClassify:
      | import('./hosted-loop-session.js').HostedLoopClassifier
      | undefined;
    let cleared = false;
    try {
      await runHostedHarnessTextTurn({
        ...input,
        prompt: '/loop check the deploy',
        // The fired tick's own prompt, as the host user-text map now carries
        // it for a loop input.
        classifierUserText: async () =>
          new Map([[input.promptId, '/loop check the deploy']]),
        setLoopClassifier: (value) => {
          if (value === undefined) cleared = true;
          else loopClassify = value;
        },
        toolTurn: {
          declarations: async () => [],
          execute: async () => [],
          consumeResults: async () => undefined,
          setPermissionClassifier: () => {},
        },
      });
      expect(loopClassify).toBeDefined();
      const verdict = await loopClassify!({
        delaySeconds: 60,
        prompt: '/loop next tick',
        reason: '',
      });
      expect(verdict.allowed).toBe(true);
      expect(classify).toHaveBeenCalled();
      // The classifier is cleared when the turn ends, so a later turn cannot
      // arm against this finished turn's closure.
      expect(cleared).toBe(true);
    } finally {
      classify.mockRestore();
    }
  });

  it('refuses a loop arm when the tick prompt is absent from the user-text map', async () => {
    config([
      { type: LlmEventType.Content, value: 'done' },
      { type: LlmEventType.Finished },
    ]);
    const classify = vi.spyOn(classifier, 'classifyAction');
    let loopClassify:
      | import('./hosted-loop-session.js').HostedLoopClassifier
      | undefined;
    try {
      await runHostedHarnessTextTurn({
        ...input,
        prompt: '/loop check the deploy',
        classifierUserText: async () => new Map(),
        setLoopClassifier: (value) => {
          if (value !== undefined) loopClassify = value;
        },
        toolTurn: {
          declarations: async () => [],
          execute: async () => [],
          consumeResults: async () => undefined,
          setPermissionClassifier: () => {},
        },
      });
      expect(loopClassify).toBeDefined();
      const verdict = await loopClassify!({
        delaySeconds: 60,
        prompt: '/loop next tick',
        reason: '',
      });
      expect(verdict.allowed).toBe(false);
      expect(classify).not.toHaveBeenCalled();
    } finally {
      classify.mockRestore();
    }
  });

  it('commits queued guidance in FIFO order before requesting the model', async () => {
    const model = config([{ type: LlmEventType.Finished, value: {} }]);
    const commit = vi.fn().mockResolvedValue(undefined);
    const claim = vi
      .fn()
      .mockResolvedValueOnce([
        { id: 'umsg_first:1', text: 'first', parts: [{ text: 'first' }] },
        { id: 'umsg_second:1', text: 'second', parts: [{ text: 'second' }] },
      ])
      .mockResolvedValue([]);
    await runHostedHarnessTextTurn({
      ...input,
      userMessages: {
        claim,
        commit,
        commitAssistant: vi.fn(),
      },
    });
    expect(commit.mock.calls.map(([id]) => id)).toEqual([
      'umsg_first:1',
      'umsg_second:1',
    ]);
    expect(model.requests).toEqual([[{ text: 'second' }]]);
    expect(model.setHistory).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        { role: 'user', parts: [{ text: 'hello' }] },
        { role: 'user', parts: [{ text: 'first' }] },
      ]),
    );
    expect(commit.mock.invocationCallOrder[1]).toBeLessThan(
      model.sendMessageStream.mock.invocationCallOrder[0],
    );
  });

  it('continues after final output when guidance arrived during generation', async () => {
    const model = config([{ type: LlmEventType.Finished, value: {} }]);
    const commitAssistant = vi.fn().mockResolvedValue(undefined);
    const commit = vi.fn().mockResolvedValue(undefined);
    const claim = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'umsg_late:1',
          text: 'follow up',
          parts: [{ text: 'follow up' }],
        },
      ])
      .mockResolvedValue([]);
    await runHostedHarnessTextTurn({
      ...input,
      userMessages: { claim, commit, commitAssistant },
    });
    expect(model.requests).toEqual([
      [{ text: 'hello' }],
      [{ text: 'follow up' }],
    ]);
    expect(commitAssistant).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith('umsg_late:1', [{ text: 'follow up' }]);
    expect(commitAssistant.mock.invocationCallOrder[0]).toBeLessThan(
      commit.mock.invocationCallOrder[0],
    );
  });

  it('keeps suppressed output private when late guidance continues the Turn', async () => {
    config([{ type: LlmEventType.Finished }]);
    const hooks = hostedHooks([HookEventName.MessageDisplay]);
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.MessageDisplay
        ? { suppressOutput: true }
        : undefined,
    );
    const commitAssistant = vi.fn().mockResolvedValue(undefined);
    const claim = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'umsg_late:1',
          text: 'follow up',
          parts: [{ text: 'follow up' }],
        },
      ])
      .mockResolvedValue([]);
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      userMessages: { claim, commit: vi.fn(), commitAssistant },
    });
    expect(commitAssistant).toHaveBeenCalledWith([], expect.any(String));
  });

  it('does not dispatch a model request after uncertain guidance persistence', async () => {
    const model = config([{ type: LlmEventType.Finished, value: {} }]);
    const failed = new ManagedSessionRecordError('receipt unavailable');
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        userMessages: {
          claim: vi.fn().mockResolvedValue([
            {
              id: 'umsg_unknown:1',
              text: 'hello',
              parts: [{ text: 'hello' }],
            },
          ]),
          commit: vi.fn().mockRejectedValue(failed),
          commitAssistant: vi.fn(),
        },
      }),
    ).rejects.toThrow('receipt unavailable');
    expect(model.sendMessageStream).not.toHaveBeenCalled();
  });

  it('keeps the immutable default runtime model and fails closed on route drift', async () => {
    const model = config([
      { type: LlmEventType.Content, value: 'done' },
      { type: LlmEventType.Finished },
    ]);
    const generation = {
      model: 'test-model',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://example.test/v1',
    };
    const route = {
      authType: 'openai',
      endpointDigest: createHash('sha256')
        .update(generation.baseUrl)
        .digest('hex'),
      providerPin: llmPreparedProviderPin(generation),
    };
    const switchModel = vi.fn();
    state.config['switchModel'] = switchModel;
    state.config['getModelsConfig'] = () => ({
      getCurrentAuthType: () => 'openai',
      getGenerationConfig: () => generation,
    });
    state.config['getContentGeneratorConfig'] = () => generation;
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        modelSelection: { modelId: 'test-model', revision: 1 },
        publicChildModelRoute: route,
      }),
    ).resolves.toMatchObject({ text: 'done' });
    expect(switchModel).not.toHaveBeenCalled();
    expect(model.sendMessageStream).toHaveBeenCalledOnce();
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        modelSelection: { modelId: 'test-model', revision: 1 },
        publicChildModelRoute: { ...route, providerPin: 'f'.repeat(64) },
      }),
    ).rejects.toBeInstanceOf(HostedModelUnavailableError);
    expect(model.sendMessageStream).toHaveBeenCalledOnce();
  });

  it.each([
    'same',
    'explicit-inherit',
    'explicit-same',
    'legacy-explicit-same',
    'endpoint-drift',
    'provider-pin-drift',
    'model-id-drift',
  ])(
    'inherits a configured child route with an empty host registry (%s)',
    async (scenario) => {
      const model = config([]);
      const generation = {
        model: 'tenant-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://tenant.test/v1',
        apiKey: 'synthetic-tenant-key',
        samplingParams: { temperature: 0.25 },
      };
      const modelConfig = vi.fn().mockResolvedValue(generation);
      const getAllConfiguredModels = vi.fn().mockReturnValue([]);
      const switchModel = vi.fn();
      state.config['getModel'] = () => generation.model;
      state.config['getModelsConfig'] = () => ({
        getCurrentAuthType: () => generation.authType,
        getGenerationConfig: () => generation,
      });
      state.config['getContentGeneratorConfig'] = () => generation;
      state.config['getAllConfiguredModels'] = getAllConfiguredModels;
      state.config['switchModel'] = switchModel;
      const resolveForModel = vi.fn().mockResolvedValue({
        model: generation.model,
        contentGeneratorConfig: generation,
      });
      state.config['getBaseLlmClient'] = () => ({ resolveForModel });
      let explicitRoute: PublicChildModelRoute | undefined;
      model.sendMessageStream.mockImplementation(
        async function* (_request, _signal, _promptId, options) {
          await (
            options as { onPreparedRequest: LlmPreparedRequestCallback }
          ).onPreparedRequest({
            request: { model: generation.model, contents: [], config: {} },
            history: [],
            completedToolCallIds: [],
            routeSelector: `openai:${generation.model}`,
            providerPin: llmPreparedProviderPin(generation),
            promptTokensForClamp: 0,
          });
          if (scenario.includes('explicit-') && !explicitRoute) {
            expect(model.shutdown).not.toHaveBeenCalled();
            const selector =
              scenario === 'explicit-inherit' ? 'inherit' : generation.model;
            const resolved =
              await setChildModelResolver.mock.calls[0]![0](selector);
            expect(resolveForModel).toHaveBeenCalledExactlyOnceWith(selector, {
              failClosed: true,
            });
            expect(resolved.modelId).toBe(generation.model);
            explicitRoute = resolved.route;
          }
          yield { type: LlmEventType.Content, value: 'done' };
          yield { type: LlmEventType.Finished };
        },
      );
      const setChildModelRoute =
        vi.fn<(modelId: string, route: PublicChildModelRoute) => void>();
      const setChildModelResolver = vi.fn<
        (
          resolve: (selector: string) => Promise<{
            modelId: string;
            route: PublicChildModelRoute;
          }>,
        ) => void
      >();
      await expect(
        runHostedHarnessTextTurn({
          ...input,
          ...(scenario === 'legacy-explicit-same' ? {} : { modelConfig }),
          toolTurn: {
            declarations: async () => [{ name: 'agent' }],
            consumeResults: async () => undefined,
            execute: vi.fn(),
            capturesChildModelRoute: () => true,
            setChildModelRoute,
            setChildModelResolver,
          },
        }),
      ).resolves.toMatchObject({ text: 'done' });
      expect(setChildModelRoute).toHaveBeenCalledExactlyOnceWith(
        generation.model,
        {
          authType: generation.authType,
          endpointDigest: createHash('sha256')
            .update(generation.baseUrl)
            .digest('hex'),
          providerPin: llmPreparedProviderPin(generation),
        },
      );
      let route = { ...setChildModelRoute.mock.calls[0]![1] };
      if (scenario === 'legacy-explicit-same') {
        expect(explicitRoute).toEqual({
          ...route,
          origin: { modelId: generation.model, ...route },
        });
        expect(modelConfig).not.toHaveBeenCalled();
        expect(
          vi.mocked(loadCliConfig).mock.calls.at(-1)?.[9],
        ).not.toHaveProperty('modelConfiguration');
        return;
      }
      if (scenario.startsWith('explicit-')) {
        expect(explicitRoute).toBeDefined();
        route = explicitRoute!;
      }
      if (scenario === 'endpoint-drift') route.endpointDigest = 'f'.repeat(64);
      if (scenario === 'provider-pin-drift') route.providerPin = 'f'.repeat(64);
      const child = runHostedHarnessTextTurn({
        ...input,
        modelConfig,
        modelSelection: {
          modelId:
            scenario === 'model-id-drift' ? 'other-model' : generation.model,
          revision: 1,
        },
        publicChildModelRoute: route,
      });
      if (scenario === 'same' || scenario.startsWith('explicit-')) {
        await expect(child).resolves.toMatchObject({ text: 'done' });
        expect(model.sendMessageStream).toHaveBeenCalledTimes(2);
        expect(getAllConfiguredModels).not.toHaveBeenCalled();
      } else {
        await expect(child).rejects.toBeInstanceOf(HostedModelUnavailableError);
        expect(model.sendMessageStream).toHaveBeenCalledOnce();
      }
      expect(modelConfig).toHaveBeenCalledTimes(2);
      expect(vi.mocked(loadCliConfig).mock.calls.at(-1)?.[9]).toMatchObject({
        modelConfiguration: generation,
      });
      expect(vi.mocked(loadCliConfig).mock.calls.at(-1)?.[1]).toMatchObject({
        acp: true,
      });
      expect(
        vi.mocked(loadCliConfig).mock.calls.at(-1)?.[1],
      ).not.toHaveProperty('channel');
      expect(switchModel).not.toHaveBeenCalled();
    },
  );

  it('restores a configured endpoint by exact route and uses its registry key', async () => {
    config([]);
    const endpoint = 'https://second.test/v1';
    state.config['getModelsConfig'] = () => ({
      getCurrentAuthType: () => 'openai',
      getGenerationConfig: () => ({ baseUrl: 'https://first.test/v1' }),
    });
    state.config['getAllConfiguredModels'] = () => [
      {
        id: 'test-model',
        authType: 'openai',
        baseUrl: endpoint,
        registryBaseUrl: 'https://second.test',
      },
    ];
    const switchModel = vi.fn().mockResolvedValue(undefined);
    state.config['switchModel'] = switchModel;
    await applyHostedPublicChildModelPin(
      state.config as never,
      { id: 'test-model' },
      {
        authType: 'openai',
        endpointDigest: createHash('sha256').update(endpoint).digest('hex'),
        providerPin: 'a'.repeat(64),
      },
    );
    expect(switchModel).toHaveBeenCalledWith('openai', 'test-model', {
      baseUrl: 'https://second.test',
      requireCachedCredentials: true,
    });
  });

  it.each([false, true])(
    'checks actual routes after Runtime continue without model recovery capture (child=%s)',
    async (child) => {
      const model = config([]);
      const active = {
        model: 'test-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://first.test/v1',
      };
      const fallback = { ...active, baseUrl: 'https://second.test/v1' };
      state.config['getContentGeneratorConfig'] = () => active;
      state.config['getModelsConfig'] = () => ({
        getCurrentAuthType: () => 'openai',
        getGenerationConfig: () => active,
      });
      const selector = 'openai:test-model\0https://second.test/v1';
      state.config['getModelFallbacks'] = () => [selector];
      const resolveForModel = vi
        .fn()
        .mockResolvedValue({ contentGeneratorConfig: fallback });
      state.config['getBaseLlmClient'] = () => ({ resolveForModel });
      model.sendMessageStream.mockImplementation(
        async function* (_request, _signal, _promptId, options) {
          await (
            options as { onPreparedRequest: LlmPreparedRequestCallback }
          ).onPreparedRequest({
            request: { model: 'test-model', contents: [], config: {} },
            history: [],
            completedToolCallIds: [],
            routeSelector: 'openai:test-model',
            providerPin: llmPreparedProviderPin(fallback),
            promptTokensForClamp: 0,
          });
          yield { type: LlmEventType.Content, value: 'done' };
          yield { type: LlmEventType.Finished };
        },
      );
      const setChildModelRoute = vi.fn();
      const result = runHostedHarnessTextTurn({
        ...input,
        resumeFromToolResults: [{ text: 'original result' }],
        ...(child
          ? {
              modelSelection: { modelId: 'test-model', revision: 1 },
              publicChildModelRoute: {
                authType: 'openai',
                endpointDigest: createHash('sha256')
                  .update(active.baseUrl)
                  .digest('hex'),
                providerPin: llmPreparedProviderPin(active),
              },
            }
          : {}),
        toolTurn: {
          declarations: async () => [{ name: 'agent' }],
          consumeResults: async () => undefined,
          execute: vi.fn(),
          capturesChildModelRoute: () => !child,
          setChildModelRoute,
        },
      });
      if (child) {
        await expect(result).rejects.toBeInstanceOf(
          HostedModelUnavailableError,
        );
        expect(setChildModelRoute).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({ text: 'done' });
        expect(resolveForModel).toHaveBeenCalledWith(selector, {
          failClosed: true,
        });
        expect(setChildModelRoute).toHaveBeenCalledWith(
          'test-model',
          expect.objectContaining({
            endpointDigest: createHash('sha256')
              .update(fallback.baseUrl)
              .digest('hex'),
            providerPin: llmPreparedProviderPin(fallback),
          }),
        );
      }
    },
  );

  it.each(['same', 'origin-drift', 'target-drift'])(
    'rebuilds a fallback from its pinned origin in an isolated runtime frame (%s)',
    async (scenario) => {
      const model = config([]);
      const base = {
        model: 'source-model',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://same.test/v1',
        contextWindowSize: 100_000,
        samplingParams: { temperature: 0.2 },
      };
      const fallback = { ...base, model: 'fallback-model' };
      const endpointDigest = createHash('sha256')
        .update(base.baseUrl)
        .digest('hex');
      const route = {
        authType: 'openai',
        endpointDigest,
        providerPin: llmPreparedProviderPin(fallback),
        origin: {
          modelId: base.model,
          authType: 'openai',
          endpointDigest,
          providerPin: llmPreparedProviderPin(base),
        },
      };
      state.config['getModel'] = () =>
        getRuntimeContentGenerator()?.contentGeneratorConfig.model ??
        base.model;
      state.config['getContentGeneratorConfig'] = () =>
        getRuntimeContentGenerator()?.contentGeneratorConfig ??
        (scenario === 'origin-drift'
          ? { ...base, contextWindowSize: 200_000 }
          : base);
      state.config['getModelsConfig'] = () => ({
        getCurrentAuthType: () => 'openai',
        getGenerationConfig: () => base,
      });
      state.config['getAllConfiguredModels'] = () => [
        {
          id: fallback.model,
          authType: 'openai',
          baseUrl: base.baseUrl,
          registryBaseUrl: base.baseUrl,
        },
      ];
      const resolveForModel = vi.fn().mockResolvedValue({
        contentGenerator: {},
        contentGeneratorConfig:
          scenario === 'target-drift'
            ? { ...fallback, samplingParams: {} }
            : fallback,
      });
      state.config['getBaseLlmClient'] = () => ({ resolveForModel });
      const initialized = vi.fn();
      model.initializeLlm.mockImplementation(async () => {
        initialized(getRuntimeContentGenerator()?.contentGeneratorConfig);
      });
      model.sendMessageStream.mockImplementation(
        async function* (_request, _signal, _promptId, options) {
          expect(getRuntimeContentGenerator()?.contentGeneratorConfig).toEqual(
            fallback,
          );
          await (
            options as { onPreparedRequest: LlmPreparedRequestCallback }
          ).onPreparedRequest({
            request: { model: fallback.model, contents: [], config: {} },
            history: [],
            completedToolCallIds: [],
            routeSelector: 'openai:fallback-model',
            providerPin: llmPreparedProviderPin(fallback),
            promptTokensForClamp: 0,
          });
          yield { type: LlmEventType.Content, value: 'done' };
          yield { type: LlmEventType.Finished };
        },
      );
      const result = runHostedHarnessTextTurn({
        ...input,
        modelSelection: { modelId: fallback.model, revision: 1 },
        publicChildModelRoute: route,
      });
      if (scenario === 'same') {
        await expect(result).resolves.toMatchObject({
          text: 'done',
          model: fallback.model,
        });
        expect(model.initialize).toHaveBeenCalledWith(
          expect.objectContaining({ skipLlmInitialization: true }),
        );
        expect(initialized).toHaveBeenCalledWith(fallback);
        expect(resolveForModel).toHaveBeenCalledWith(
          `openai:fallback-model\0${base.baseUrl}`,
          { failClosed: true },
        );
      } else {
        await expect(result).rejects.toBeInstanceOf(
          HostedModelUnavailableError,
        );
        expect(model.sendMessageStream).not.toHaveBeenCalled();
      }
      expect(getRuntimeContentGenerator()).toBeUndefined();
    },
  );

  it('keeps queued file content when a prompt Hook replaces guidance text', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const hook = hostedHooks([HookEventName.UserPromptSubmit]);
    hook.fire.mockImplementation(async (event) =>
      event === HookEventName.UserPromptSubmit
        ? {
            hookSpecificOutput: {
              hookEventName: HookEventName.UserPromptSubmit,
              updatedPrompt: 'updated guidance',
            },
          }
        : undefined,
    );
    const attachments = [{ text: 'Pinned file notes.md: contents' }];
    const claim = vi
      .fn()
      .mockResolvedValueOnce([
        {
          id: 'umsg_file:1',
          text: 'guidance',
          parts: [{ text: 'guidance' }, ...attachments],
          attachments,
        },
      ])
      .mockResolvedValue([]);
    const commit = vi.fn().mockResolvedValue(undefined);
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hook.session,
      userMessages: { claim, commit, commitAssistant: vi.fn() },
    });
    expect(model.requests[0]).toEqual([
      { text: 'updated guidance' },
      ...attachments,
    ]);
    expect(commit).toHaveBeenCalledWith('umsg_file:1', [
      { text: 'updated guidance' },
      ...attachments,
    ]);
  });

  it('passes attachments as real model parts while a prompt Hook only replaces the text', async () => {
    const model = config([
      { type: LlmEventType.Content, value: 'done' },
      { type: LlmEventType.Finished },
    ]);
    state.config['getEffectiveInputModalities'] = () => ({ image: true });
    const hook = hostedHooks([HookEventName.UserPromptSubmit]);
    hook.fire.mockImplementation(async (event) =>
      event === HookEventName.UserPromptSubmit
        ? {
            hookSpecificOutput: {
              hookEventName: HookEventName.UserPromptSubmit,
              updatedPrompt: 'updated text',
            },
          }
        : undefined,
    );
    const attachmentParts = [
      { text: 'Attached file "notes.md": contents' },
      { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    ];
    await runHostedHarnessTextTurn({
      ...input,
      attachmentParts,
      hooks: hook.session,
    });
    expect(model.requests[0]).toEqual([
      { text: 'updated text' },
      ...attachmentParts,
    ]);
  });

  it.each([false, true])(
    'refuses image input on a text-only selected model, including image history (history=%s)',
    async (history) => {
      const model = config([]);
      const parts = [
        { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
      ];
      await expect(
        runHostedHarnessTextTurn({
          ...input,
          ...(history
            ? {
                history: [
                  {
                    uuid: 'image-user',
                    type: 'user',
                    message: { role: 'user', parts },
                  } as ChatRecord,
                ],
              }
            : { attachmentParts: parts }),
        }),
      ).rejects.toBeInstanceOf(HostedImageInputUnsupportedError);
      expect(model.sendMessageStream).not.toHaveBeenCalled();
      expect(model.shutdown).toHaveBeenCalled();
    },
  );

  it.each([
    'success',
    'lost-output',
    'round-limit',
    'persistence-output',
    'persistence-consume',
    'recovery-consume',
  ] as const)(
    'commits final output before consuming file results (%s)',
    async (scenario) => {
      const model = config([]);
      if (scenario === 'round-limit')
        state.config['getMaxSessionTurns'] = () => 1;
      const order: string[] = [];
      const persistenceError = new ManagedSessionRecordError(
        'owned persistence',
      );
      const recoveryError = new HostedToolRecoveryRequiredError(
        'owned recovery',
      );
      const prepareModel = vi.fn().mockResolvedValue(undefined);
      let round = 0;
      model.sendMessageStream.mockImplementation(
        async function* (_request, _signal, _promptId, options) {
          await (
            options as { onPreparedRequest: LlmPreparedRequestCallback }
          ).onPreparedRequest({
            request: { model: 'test-model', contents: [], config: {} },
            history: [],
            completedToolCallIds: round === 0 ? [] : ['original-call'],
            routeSelector: 'owned-test',
            providerPin: llmPreparedProviderPin({ model: 'test-model' }),
            promptTokensForClamp: 0,
          });
          if (++round === 1) {
            model.getHistory.mockReturnValue([
              {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'read_file',
                      args: { file_path: 'owned.txt' },
                    },
                  },
                ],
              },
            ]);
            yield {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: 'original-call',
                name: 'read_file',
                args: { file_path: 'owned.txt' },
                isClientInitiated: false,
                prompt_id: input.promptId,
              },
            };
          } else {
            model.getHistory.mockReturnValue([
              {
                role: 'model',
                parts: [{ text: 'reason', thought: true }, { text: 'answer' }],
              },
            ]);
            yield { type: LlmEventType.Content, value: 'answer' };
          }
          yield { type: LlmEventType.Finished };
        },
      );
      const first = Object.assign(vi.fn().mockResolvedValue(undefined), {
        attemptId: 'first',
      });
      const final = Object.assign(vi.fn().mockResolvedValue(undefined), {
        attemptId: 'final',
      });
      const toolTurn = {
        declarations: vi.fn(async () => []),
        execute: vi.fn(async () => [
          {
            functionResponse: {
              id: 'original-call',
              name: 'read_file',
              response: { output: 'owned' },
            },
          },
        ]),
        consumeResults: vi.fn(async () => {
          order.push('consume');
          if (scenario === 'persistence-consume') throw persistenceError;
          if (scenario === 'recovery-consume') throw recoveryError;
        }),
      };
      const completeFinalOutput = vi.fn<
        NonNullable<
          Parameters<typeof runHostedHarnessTextTurn>[0]['completeFinalOutput']
        >
      >(async (complete, usage, parts, name) => {
        expect(complete).toBe(final);
        expect(parts).toEqual([
          { text: 'reason', thought: true },
          { text: 'answer' },
        ]);
        expect(name).toBe('test-model');
        order.push('output');
        if (scenario === 'lost-output') throw new Error('owned lost output');
        if (scenario === 'persistence-output') throw persistenceError;
        await complete(true, usage);
      });
      const running = runHostedHarnessTextTurn({
        ...input,
        prepareModel,
        toolTurn,
        completeFinalOutput,
        modelScope: {
          bindBudget: vi.fn(),
          evaluate: vi.fn(),
          diagnosticsEnabled: false,
          beginMainAttempt: vi
            .fn()
            .mockResolvedValueOnce(first)
            .mockResolvedValueOnce(final),
        },
      });
      if (scenario === 'round-limit') {
        await expect(running).rejects.toBeInstanceOf(
          HostedToolRecoveryRequiredError,
        );
        expect(order).toEqual([]);
        expect(final).not.toHaveBeenCalled();
        expect(completeFinalOutput).not.toHaveBeenCalled();
      } else if (scenario === 'lost-output') {
        await expect(running).rejects.toBeInstanceOf(
          HostedToolRecoveryRequiredError,
        );
        expect(order).toEqual(['output']);
        expect(final).not.toHaveBeenCalled();
      } else if (
        scenario === 'persistence-output' ||
        scenario === 'persistence-consume' ||
        scenario === 'recovery-consume'
      ) {
        await expect(running).rejects.toBe(
          scenario === 'recovery-consume' ? recoveryError : persistenceError,
        );
        expect(order).toEqual(
          scenario === 'persistence-output'
            ? ['output']
            : ['output', 'consume'],
        );
      } else {
        await expect(running).resolves.toMatchObject({ text: 'answer' });
        expect(order).toEqual(['output', 'consume']);
        expect(final).toHaveBeenCalledOnce();
      }
      expect(first).toHaveBeenCalledOnce();
      if (scenario !== 'round-limit')
        expect(completeFinalOutput).toHaveBeenCalledOnce();
      expect(prepareModel.mock.calls.map((call) => call.slice(1, 3))).toEqual(
        scenario === 'round-limit'
          ? [[0, false]]
          : [
              [0, false],
              [1, true],
            ],
      );
    },
  );

  it.each([-1, 18])(
    'continues beyond sixteen rounds with limit %s',
    async (limit) => {
      const model = config([]);
      state.config['getMaxSessionTurns'] = () => limit;
      let round = 0;
      let output: Content = { role: 'model', parts: [] };
      const client = state.config.getLlmClient();
      state.config.getLlmClient = () => ({
        ...client,
        getHistory: () => [output],
        async *sendMessageStream() {
          round++;
          if (round <= 17) {
            output = {
              role: 'model',
              parts: [{ functionCall: { name: 'read_file' } }],
            };
            yield {
              type: LlmEventType.ToolCallRequest,
              value: {
                callId: `call-${round}`,
                name: 'read_file',
                args: {},
                isClientInitiated: false,
                prompt_id: input.promptId,
              },
            };
          } else {
            output = { role: 'model', parts: [{ text: 'done' }] };
            yield { type: LlmEventType.Content, value: 'done' };
          }
          yield { type: LlmEventType.Finished };
        },
      });
      const execute = vi.fn(async () => [{ text: 'file contents' }]);
      const result = await runHostedHarnessTextTurn({
        ...input,
        toolTurn: {
          declarations: async () => [{ name: 'read_file' }],
          consumeResults: async () => undefined,
          setPromptHookRunner: () => undefined,
          execute,
        },
      });
      expect(result.text).toBe('done');
      expect(round).toBe(18);
      expect(execute).toHaveBeenCalledTimes(17);
      expect(model.shutdown).toHaveBeenCalledOnce();
    },
  );

  it('honors the configured limit at a recovered model round before sending again', async () => {
    const model = config([]);
    state.config['getMaxSessionTurns'] = () => 20;
    await expect(
      runHostedHarnessTextTurn({ ...input, initialRound: 20 }),
    ).rejects.toBeInstanceOf(HostedModelRoundLimitError);
    expect(model.sendMessageStream).not.toHaveBeenCalled();
    expect(model.shutdown).toHaveBeenCalledOnce();
  });

  it('classifies the native configured session limit without a generic failure', async () => {
    const model = config([{ type: LlmEventType.MaxSessionTurns }]);
    await expect(runHostedHarnessTextTurn(input)).rejects.toBeInstanceOf(
      HostedModelRoundLimitError,
    );
    expect(model.shutdown).toHaveBeenCalledOnce();
  });

  it('resolves effective model round caps by honoring stricter runtime limits and preserving defaults', () => {
    expect(resolveHostedMaxRounds(-1, undefined)).toBe(-1);
    expect(resolveHostedMaxRounds(5, undefined)).toBe(5);
    expect(resolveHostedMaxRounds(-1, 2)).toBe(2);
    expect(resolveHostedMaxRounds(0, 2)).toBe(2);
    expect(resolveHostedMaxRounds(5, 2)).toBe(2);
    expect(resolveHostedMaxRounds(1, 2)).toBe(1);
    expect(resolveHostedMaxRounds(5, 0)).toBe(5);
    expect(resolveHostedMaxRounds(-1, -3)).toBe(-1);
  });

  it.each([
    {
      name: 'stops after maxRounds when runtime is unlimited',
      runtimeLimit: -1,
      maxRounds: 2,
      initialRound: undefined,
      expectedModelCalls: 2,
    },
    {
      name: 'honors a stricter runtime limit over maxRounds',
      runtimeLimit: 1,
      maxRounds: 2,
      initialRound: undefined,
      expectedModelCalls: 1,
    },
    {
      name: 'honors maxRounds when looser runtime limit is configured',
      runtimeLimit: 10,
      maxRounds: 2,
      initialRound: undefined,
      expectedModelCalls: 2,
    },
    {
      name: 'preserves consumed rounds on recovery with initialRound',
      runtimeLimit: -1,
      maxRounds: 2,
      initialRound: 1,
      expectedModelCalls: 1,
    },
    {
      name: 'stops immediately on recovery when initialRound already reached maxRounds',
      runtimeLimit: -1,
      maxRounds: 2,
      initialRound: 2,
      expectedModelCalls: 0,
    },
  ])(
    'enforces per-turn maxRounds: $name',
    async ({ runtimeLimit, maxRounds, initialRound, expectedModelCalls }) => {
      const model = config([]);
      state.config['getMaxSessionTurns'] = () => runtimeLimit;
      let callsMade = 0;
      let output: Content = { role: 'model', parts: [] };
      const client = state.config.getLlmClient();
      state.config.getLlmClient = () => ({
        ...client,
        getHistory: () => [output],
        async *sendMessageStream() {
          callsMade++;
          output = {
            role: 'model',
            parts: [{ functionCall: { name: 'read_file' } }],
          };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: `call-${callsMade}`,
              name: 'read_file',
              args: {},
              isClientInitiated: false,
              prompt_id: input.promptId,
            },
          };
          yield { type: LlmEventType.Finished };
        },
      });
      const execute = vi.fn(async () => [
        {
          functionResponse: {
            id: `call-${callsMade}`,
            name: 'read_file',
            response: { output: 'file contents' },
          },
        },
      ]);
      await expect(
        runHostedHarnessTextTurn({
          ...input,
          maxRounds,
          ...(initialRound !== undefined
            ? {
                initialRound,
                resumeFromToolResults: [
                  {
                    functionResponse: {
                      id: 'prior-call',
                      name: 'read_file',
                      response: { output: 'prior contents' },
                    },
                  },
                ],
              }
            : {}),
          toolTurn: {
            declarations: async () => [{ name: 'read_file' }],
            consumeResults: async () => undefined,
            setPromptHookRunner: () => undefined,
            execute,
          },
        }),
      ).rejects.toBeInstanceOf(HostedModelRoundLimitError);
      expect(callsMade).toBe(expectedModelCalls);
      expect(execute).toHaveBeenCalledTimes(expectedModelCalls);
      expect(model.shutdown).toHaveBeenCalledOnce();
    },
  );

  it('completes cleanly within maxRounds when the final allowed round answers without tool calls', async () => {
    const model = config([]);
    state.config['getMaxSessionTurns'] = () => -1;
    let round = 0;
    let output: Content = { role: 'model', parts: [] };
    const client = state.config.getLlmClient();
    state.config.getLlmClient = () => ({
      ...client,
      getHistory: () => [output],
      async *sendMessageStream() {
        round++;
        if (round === 1) {
          output = {
            role: 'model',
            parts: [{ functionCall: { name: 'read_file' } }],
          };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: 'call-1',
              name: 'read_file',
              args: {},
              isClientInitiated: false,
              prompt_id: input.promptId,
            },
          };
        } else {
          output = { role: 'model', parts: [{ text: 'summary' }] };
          yield { type: LlmEventType.Content, value: 'summary' };
        }
        yield { type: LlmEventType.Finished };
      },
    });
    const result = await runHostedHarnessTextTurn({
      ...input,
      maxRounds: 2,
      toolTurn: {
        declarations: async () => [{ name: 'read_file' }],
        consumeResults: async () => undefined,
        setPromptHookRunner: () => undefined,
        execute: vi.fn(async () => [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'contents' },
            },
          },
        ]),
      },
    });
    expect(result.text).toBe('summary');
    expect(round).toBe(2);
    expect(model.shutdown).toHaveBeenCalledOnce();
  });

  it('enforces maxRounds across resumeModel recovery using the saved round', async () => {
    const model = config([]);
    state.config['getMaxSessionTurns'] = () => -1;
    const prepared = {
      request: { model: 'test-model', contents: [], config: {} },
      history: [],
      completedToolCallIds: [],
      routeSelector: 'resume-test',
      providerPin: { model: 'test-model' },
      promptTokensForClamp: 0,
    };
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        maxRounds: 2,
        resumeModel: { round: 2, prepared } as unknown as HostedModelRequest,
      }),
    ).rejects.toBeInstanceOf(HostedModelRoundLimitError);
    expect(model.sendMessageStream).not.toHaveBeenCalled();
    expect(model.shutdown).toHaveBeenCalledOnce();
  });

  it('removes local tools before a text model request', async () => {
    const hooks = config([
      { type: LlmEventType.Content, value: 'hello back' },
      { type: LlmEventType.Finished },
    ]);
    hooks.getHistory.mockReturnValue([
      { role: 'model', parts: [{ text: 'hello back' }] },
    ]);
    await expect(runHostedHarnessTextTurn(input)).resolves.toEqual({
      text: 'hello back',
      parts: [{ text: 'hello back' }],
      model: 'test-model',
    });
    expect(hooks.unregisterTool).toHaveBeenCalledWith('run_shell_command');
    expect(hooks.setTools).toHaveBeenCalledOnce();
    expect(hooks.setHistory).toHaveBeenCalledWith([]);
    expect(hooks.shutdown).toHaveBeenCalledOnce();
    const args = vi.mocked(loadCliConfig).mock.calls[0];
    expect(args?.[1]).toMatchObject({
      safeMode: true,
      chatRecording: false,
      sessionId: input.sessionId,
      sessionIdGenerated: true,
    });
    expect(args?.[9]?.toolInvocationGuard?.({} as never)).toMatchObject({
      allowed: false,
    });
    expect(args?.[9]?.lspDisabled).toBe(true);
  });

  it('returns complete no-tool model Parts without aliasing provider history', async () => {
    const model = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    const parts: Part[] = [
      { text: 'reasoning', thought: true, thoughtSignature: 'signature' },
      { text: 'answer' },
      { inlineData: { mimeType: 'image/png', data: 'aGk=' } },
    ];
    model.getHistory.mockReturnValue([{ role: 'model', parts }]);
    const result = await runHostedHarnessTextTurn(input);
    expect(result).toEqual({ text: 'answer', parts, model: 'test-model' });
    result.parts![0]!.text = 'changed';
    result.parts![2]!.inlineData!.data = 'changed';
    result.parts!.push({ text: 'extra' });
    expect(parts).toEqual([
      { text: 'reasoning', thought: true, thoughtSignature: 'signature' },
      { text: 'answer' },
      { inlineData: { mimeType: 'image/png', data: 'aGk=' } },
    ]);
  });

  it('omits a thought-only answer and its prompt while retaining a visible answered pair', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const unanswered = [{ text: 'unanswered' }];
    const thoughtOnly = [{ text: 'private thought', thought: true }];
    const answered = [{ text: 'answered' }];
    const visible = [
      { text: 'retained thought', thought: true },
      { text: 'visible answer', thought: false },
    ];
    const pairs: Array<['user' | 'assistant', Part[]]> = [
      ['user', unanswered],
      ['assistant', thoughtOnly],
      ['user', answered],
      ['assistant', visible],
    ];
    const history = pairs.map(
      ([type, parts], index): ChatRecord => ({
        uuid: `history-${index}`,
        parentUuid: index === 0 ? null : `history-${index - 1}`,
        sessionId: input.sessionId,
        timestamp: '2026-10-09T00:00:00.000Z',
        type,
        cwd: input.cwd,
        version: 'hosted-harness/1',
        message: {
          role: type === 'assistant' ? 'model' : 'user',
          parts,
        },
      }),
    );
    await runHostedHarnessTextTurn({ ...input, history });
    expect(model.setHistory).toHaveBeenCalledWith([
      expect.objectContaining({ role: 'user', parts: answered }),
      { role: 'model', parts: visible },
    ]);
    expect(history[1]!.message!.parts).toEqual(thoughtOnly);
    expect(history[3]!.message!.parts).toEqual(visible);
  });

  it('restores the compressed snapshot and excludes a cancelled prompt embedded in its raw tail', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const history: ChatRecord[] = [
      {
        uuid: 'cancelled-source',
        parentUuid: null,
        sessionId: input.sessionId,
        timestamp: '2026-10-22T00:00:00.000Z',
        cwd: input.cwd,
        version: 'hosted-harness/1',
        type: 'user',
        daemonPromptId: 'cancelled-prompt',
        message: { role: 'user', parts: [{ text: 'cancelled secret' }] },
      },
      {
        uuid: 'compaction',
        parentUuid: null,
        sessionId: input.sessionId,
        timestamp: '2026-10-22T00:00:00.000Z',
        cwd: input.cwd,
        version: 'test',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            compressionStatus: CompressionStatus.COMPRESSED,
            originalTokenCount: 100,
            newTokenCount: 10,
          },
          compressedHistory: [
            { role: 'user', parts: [{ text: 'compressed summary' }] },
            { role: 'model', parts: [{ text: 'Understood.' }] },
            { role: 'user', parts: [{ text: 'cancelled secret' }] },
            { role: 'model', parts: [{ text: 'partial answer' }] },
          ],
          promptIds: [null, null, 'legacy-record:cancelled-source', null],
          summaryPrefixLength: 2,
        },
      },
    ];
    await runHostedHarnessTextTurn({
      ...input,
      history,
      excludedPromptIds: new Set(['cancelled-prompt']),
    });
    const restored = model.setHistory.mock.calls[0]![0] as Content[];
    expect(restored[0]?.parts).toEqual([{ text: 'compressed summary' }]);
    expect(JSON.stringify(restored)).not.toContain('cancelled secret');
  });

  it.each([false, true])(
    'excludes cancelled compressed tools and guidance through the next prompt (guidance marked=%s)',
    async (marked) => {
      const model = config([{ type: LlmEventType.Finished }]);
      const hooks = hostedHooks();
      const prefix: Content[] = [
        { role: 'user', parts: [{ text: 'compressed summary' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
      ];
      const kept: Content[] = [
        { role: 'user', parts: [{ text: 'next request' }] },
        { role: 'model', parts: [{ text: 'next answer' }] },
      ];
      const history: ChatRecord[] = [
        ...[
          ['cancelled-source', 'cancelled-prompt', 'cancelled instruction'],
          ['guidance-source', 'cancelled-prompt', 'cancelled queued guidance'],
          ['next-source', 'next-prompt', 'next request'],
        ].map(([uuid, daemonPromptId, text]) => ({
          uuid: uuid!,
          parentUuid: null,
          sessionId: input.sessionId,
          timestamp: '2026-10-30T00:00:00.000Z',
          cwd: input.cwd,
          version: 'hosted-harness/1',
          type: 'user' as const,
          daemonPromptId,
          message: { role: 'user', parts: [{ text }] },
        })),
        {
          uuid: 'compression-with-cancelled-tools',
          parentUuid: null,
          sessionId: input.sessionId,
          timestamp: '2026-10-30T00:00:00.000Z',
          cwd: input.cwd,
          version: 'test',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              compressionStatus: CompressionStatus.COMPRESSED,
              originalTokenCount: 100,
              newTokenCount: 10,
            },
            compressedHistory: [
              ...prefix,
              { role: 'user', parts: [{ text: 'cancelled instruction' }] },
              {
                role: 'model',
                parts: [
                  { text: 'cancelled partial answer' },
                  { functionCall: { id: 'cancelled-call', name: 'agent' } },
                ],
              },
              {
                role: 'user',
                parts: [
                  {
                    functionResponse: {
                      id: 'cancelled-call',
                      name: 'agent',
                      response: { output: 'cancelled result' },
                    },
                  },
                ],
              },
              { role: 'user', parts: [{ text: 'cancelled queued guidance' }] },
              {
                role: 'model',
                parts: [{ text: 'cancelled continued answer' }],
              },
              ...kept,
            ],
            promptIds: [
              null,
              null,
              'legacy-record:cancelled-source',
              null,
              null,
              marked ? 'legacy-record:guidance-source' : null,
              null,
              'legacy-record:next-source',
              null,
            ],
            summaryPrefixLength: prefix.length,
          },
        },
      ];
      const original = structuredClone(history);
      await runHostedHarnessTextTurn({
        ...input,
        history,
        excludedPromptIds: new Set(['cancelled-prompt']),
        hooks: hooks.session,
        toolTurn: {
          declarations: async () => [],
          execute: async () => [],
          consumeResults: async () => undefined,
          setPromptHookRunner: () => undefined,
        },
      });
      expect(structuredClone(model.setHistory.mock.calls[0]![0])).toEqual([
        ...prefix,
        ...kept,
      ]);
      const start = hooks.fire.mock.calls.find(
        ([event]) => event === HookEventName.SessionStart,
      );
      expect(start?.[2]['messages']).toEqual([
        ...prefix,
        ...kept,
        { role: 'user', parts: [{ text: input.prompt }] },
      ]);
      expect(history).toEqual(original);
    },
  );

  it.each([
    { currentSnapshot: false, retainedOperation: false },
    { currentSnapshot: true, retainedOperation: false },
    { currentSnapshot: true, retainedOperation: true },
  ])(
    'preserves compression around a recovered tool round without duplicating its pending response (%j)',
    async ({ currentSnapshot, retainedOperation }) => {
      const model = config([{ type: LlmEventType.Finished }]);
      state.config['getEffectiveInputModalities'] = () => ({ image: true });
      const response: Part = {
        functionResponse: {
          id: 'current-call',
          name: 'read_file',
          response: {},
        },
      };
      const prefix: Content[] = [
        { role: 'user', parts: [{ text: 'compressed summary' }] },
        {
          role: 'model',
          parts: [
            { text: 'Understood.' },
            { functionCall: { id: 'old-call', name: 'read_file' } },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'old-call',
                name: 'read_file',
                response: {},
              },
            },
          ],
        },
        { role: 'model', parts: [{ text: 'prior round completed' }] },
      ];
      const envelope = {
        parentUuid: null,
        sessionId: input.sessionId,
        timestamp: '2026-10-22T00:00:00.000Z',
        cwd: input.cwd,
        version: 'test',
      };
      const call: ChatRecord = {
        ...envelope,
        uuid: 'call',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [
            { text: 'current tool round' },
            { functionCall: { id: 'current-call', name: 'read_file' } },
          ],
        },
      };
      if (currentSnapshot) prefix.push(call.message!);
      const snapshot: ChatRecord = {
        ...envelope,
        uuid: 'snapshot',
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          info: {
            compressionStatus: CompressionStatus.COMPRESSED,
            originalTokenCount: 100,
            newTokenCount: 10,
          },
          compressedHistory: currentSnapshot
            ? [
                ...prefix,
                {
                  role: 'user',
                  parts: [
                    response,
                    { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
                  ],
                },
              ]
            : prefix,
          promptIds: [
            ...prefix.map((_, index) =>
              retainedOperation && index === prefix.length - 1
                ? 'retained-owner'
                : null,
            ),
            ...(currentSnapshot ? ['pending-owner'] : []),
          ],
          summaryPrefixLength: prefix.length - (retainedOperation ? 1 : 0),
          completedToolCallIds: ['old-call'],
        },
      };
      const history = currentSnapshot ? [call, snapshot] : [snapshot, call];
      const original = structuredClone(history);
      await runHostedHarnessTextTurn({
        ...input,
        history,
        resumeFromToolResults: [response],
        toolTurn: {
          execute: vi.fn(),
          consumeResults: vi.fn(),
          declarations: vi.fn().mockResolvedValue([]),
        },
      });
      const restored = model.setHistory.mock.calls[0]![0] as Content[];
      expect(JSON.stringify(restored)).toBe(
        JSON.stringify(currentSnapshot ? prefix : [...prefix, call.message]),
      );
      expect(JSON.stringify(restored)).not.toContain(
        '"functionResponse":{"id":"current-call"',
      );
      expect(restored.map(getApiHistoryPromptId)).toEqual(
        restored.map((_, index) =>
          retainedOperation && index === prefix.length - 1
            ? 'retained-owner'
            : undefined,
        ),
      );
      expect(model.requests[0]).toEqual([response]);
      expect(history).toEqual(original);
    },
  );

  it.each([
    { history: [] },
    { history: [{ role: 'user', parts: [{ text: input.prompt }] }] },
    { history: [{ role: 'model' }] },
  ])('refuses unavailable no-tool model history: %j', async ({ history }) => {
    const model = config([{ type: LlmEventType.Finished }]);
    model.getHistory.mockReturnValue(history);
    await expect(runHostedHarnessTextTurn(input)).rejects.toThrow(
      'Hosted model output is unavailable.',
    );
    expect(model.shutdown).toHaveBeenCalledOnce();
  });

  it('rejects a model tool request without executing it', async () => {
    const hooks = config([{ type: LlmEventType.ToolCallRequest }]);
    await expect(runHostedHarnessTextTurn(input)).rejects.toThrow(
      'refused a tool call',
    );
    expect(hooks.shutdown).toHaveBeenCalledOnce();
  });

  it('discards abandoned output after a fresh retry or model fallback', async () => {
    const model = config([
      { type: LlmEventType.Content, value: 'first attempt' },
      { type: LlmEventType.Retry, isContinuation: false },
      { type: LlmEventType.Content, value: 'second attempt' },
      { type: LlmEventType.ModelFallback },
      { type: LlmEventType.Content, value: 'final answer' },
      { type: LlmEventType.Finished },
    ]);
    const parts: Part[] = [
      { text: 'final reasoning', thought: true },
      { text: 'final answer' },
    ];
    model.getHistory.mockReturnValue([{ role: 'model', parts }]);
    await expect(runHostedHarnessTextTurn(input)).resolves.toEqual({
      text: 'final answer',
      parts,
      model: 'test-model',
    });
  });

  it('discards abandoned output after a fresh retry alone', async () => {
    config([
      { type: LlmEventType.Content, value: 'first attempt' },
      { type: LlmEventType.Retry, isContinuation: false },
      { type: LlmEventType.Content, value: 'final answer' },
      { type: LlmEventType.Finished },
    ]);
    await expect(runHostedHarnessTextTurn(input)).resolves.toMatchObject({
      text: 'final answer',
    });
  });

  it('keeps output across a continuation and accepts chat compaction', async () => {
    config([
      { type: LlmEventType.Content, value: 'first' },
      { type: LlmEventType.Retry, isContinuation: true },
      { type: LlmEventType.ChatCompressed },
      { type: LlmEventType.Content, value: ' second' },
      { type: LlmEventType.Finished },
    ]);
    await expect(runHostedHarnessTextTurn(input)).resolves.toMatchObject({
      text: 'first second',
    });
  });

  it('keeps a completed answer when config cleanup fails', async () => {
    const hooks = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    hooks.shutdown.mockRejectedValueOnce(new Error('cleanup failed'));
    await expect(runHostedHarnessTextTurn(input)).resolves.toMatchObject({
      text: 'answer',
    });
  });

  it('injects the Workspace context fetched before the turn', async () => {
    const order: string[] = [];
    const hooks = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    // initialize() runs a safe-mode memory refresh that clears user memory,
    // so the injection must come after it.
    hooks.initialize.mockImplementation(async () => {
      order.push('initialize');
    });
    hooks.setUserMemory.mockImplementation(() => {
      order.push('inject');
    });
    hooks.refreshSystemInstruction.mockImplementation(async () => {
      order.push('refresh');
    });
    const client = state.config.getLlmClient();
    const stream = client.sendMessageStream.bind(client);
    state.config.getLlmClient = () => ({
      ...client,
      async *sendMessageStream() {
        order.push('request');
        yield* stream();
      },
    });
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        workspaceContext: { read: () => 'project rules' },
      }),
    ).resolves.toMatchObject({ text: 'answer' });
    expect(hooks.setUserMemory).toHaveBeenCalledWith('project rules');
    // setUserMemory only writes the field; without the refresh the cached
    // system instruction still carries the pre-injection prompt.
    expect(order).toEqual(['initialize', 'inject', 'refresh', 'request']);
  });

  it('injects the pinned user instructions before the Workspace text, before the first request', async () => {
    const order: string[] = [];
    const hooks = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    hooks.setUserMemory.mockImplementation(() => {
      order.push('inject');
    });
    hooks.refreshSystemInstruction.mockImplementation(async () => {
      order.push('refresh');
    });
    const client = state.config.getLlmClient();
    const stream = client.sendMessageStream.bind(client);
    state.config.getLlmClient = () => ({
      ...client,
      async *sendMessageStream() {
        order.push('request');
        yield* stream();
      },
    });
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        userInstructions: 'Answer briefly.',
        workspaceContext: { read: () => 'project rules' },
      }),
    ).resolves.toMatchObject({ text: 'answer' });
    expect(hooks.setUserMemory).toHaveBeenCalledWith(
      '# User instructions\n\nAnswer briefly.\n\nproject rules',
    );
    expect(order).toEqual(['inject', 'refresh', 'request']);
  });

  it('picks up the Workspace context a tool batch fetched, on the next request', async () => {
    const order: string[] = [];
    let context: string | undefined;
    const rounds = [
      [
        {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'call-1',
            name: 'read_file',
            args: { file_path: 'QWEN.md' },
            isClientInitiated: false,
            prompt_id: input.promptId,
          },
        },
        { type: LlmEventType.Finished },
      ],
      [
        { type: LlmEventType.Content, value: 'done' },
        { type: LlmEventType.Finished },
      ],
    ];
    const hooks = config([]);
    hooks.setUserMemory.mockImplementation(() => {
      order.push('inject');
    });
    let requests = 0;
    state.config.getLlmClient = () => ({
      setTools: vi.fn(async () => undefined),
      refreshSystemInstruction: vi.fn(async () => {
        order.push('refresh');
      }),
      getChat: () => ({ setHistory: vi.fn(), setTools: vi.fn() }),
      getHistory: () => [
        {
          role: 'model',
          parts:
            requests <= 1
              ? [{ functionCall: { name: 'read_file' } }]
              : [{ text: 'done' }],
        },
      ],
      async *sendMessageStream() {
        requests++;
        order.push('request');
        for (const event of rounds.shift() ?? []) yield event;
      },
    });
    const toolTurn = {
      declarations: vi.fn(async () => []),
      consumeResults: vi.fn(async () => undefined),
      execute: vi.fn(async () => {
        context = 'project rules';
        return [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'rules' },
            },
          },
        ];
      }),
    };
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        toolTurn: toolTurn as never,
        workspaceContext: { read: () => context },
      }),
    ).resolves.toMatchObject({ text: 'done', model: 'test-model' });
    expect(toolTurn.execute).toHaveBeenCalledOnce();
    expect(hooks.setUserMemory).toHaveBeenCalledWith('project rules');
    expect(order).toEqual([
      'refresh',
      'request',
      'inject',
      'refresh',
      'request',
    ]);
  });

  it('refreshes changed tool names and context together without refreshing for reordered names', async () => {
    const model = config([]);
    const names = [
      ['read_file', 'monitor'],
      ['monitor', 'read_file'],
      ['read_file', 'glob', 'agent'],
      [],
    ];
    const refreshes: number[] = [];
    const chatTools = vi.fn();
    let round = 0;
    let context = 'project rules';
    let output: Content = { role: 'model', parts: [] };
    const client = state.config.getLlmClient();
    state.config.getLlmClient = () => ({
      ...client,
      getChat: () => ({ setHistory: vi.fn(), setTools: chatTools }),
      getHistory: () => [output],
      async *sendMessageStream() {
        refreshes.push(model.refreshSystemInstruction.mock.calls.length);
        round++;
        if (round < names.length) {
          output = {
            role: 'model',
            parts: [{ functionCall: { name: 'read_file' } }],
          };
          yield {
            type: LlmEventType.ToolCallRequest,
            value: {
              callId: `call-${round}`,
              name: 'read_file',
              args: {},
              isClientInitiated: false,
              prompt_id: input.promptId,
            },
          };
        } else {
          output = { role: 'model', parts: [{ text: 'done' }] };
          yield { type: LlmEventType.Content, value: 'done' };
        }
        yield { type: LlmEventType.Finished };
      },
    });
    await runHostedHarnessTextTurn({
      ...input,
      workspaceContext: { read: () => context },
      toolTurn: {
        declarations: async () => names[round]!.map((name) => ({ name })),
        consumeResults: async () => undefined,
        setPromptHookRunner: () => undefined,
        execute: async () => {
          if (round === 2) context = 'revised rules';
          if (round === 3) context = '';
          return [
            {
              functionResponse: {
                id: `call-${round}`,
                name: 'read_file',
                response: { output: 'file contents' },
              },
            },
          ];
        },
      },
    });
    expect(refreshes).toEqual([1, 1, 2, 3]);
    expect(model.setPromptToolSnapshot.mock.calls).toEqual([
      [new Set(names[0])],
      [new Set(names[2])],
      [new Set()],
    ]);
    expect(model.setPromptAgentReachable.mock.calls).toEqual([
      [false],
      [true],
      [false],
    ]);
    expect(model.setUserMemory.mock.calls).toEqual([
      ['project rules'],
      ['revised rules'],
      [''],
    ]);
    expect(chatTools.mock.calls).toEqual(
      names.map((tools) => [
        tools.length
          ? [{ functionDeclarations: tools.map((name) => ({ name })) }]
          : [],
      ]),
    );
  });

  it('does not send a fresh model request if prompt synchronization fails', async () => {
    const model = config([]);
    model.refreshSystemInstruction.mockRejectedValue(
      new Error('prompt refresh failed'),
    );
    await expect(runHostedHarnessTextTurn(input)).rejects.toThrow(
      'prompt refresh failed',
    );
    expect(model.sendMessageStream).not.toHaveBeenCalled();
    expect(model.shutdown).toHaveBeenCalledOnce();
  });

  it('does not reapply a completed SessionStart on later turns', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const hooks = hostedHooks();
    hooks.hasCompletedOccurrence.mockReturnValue(true);
    await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
    expect(
      hooks.fire.mock.calls.some(
        ([event]) => event === HookEventName.SessionStart,
      ),
    ).toBe(false);
    expect(model.requests[0]).toEqual([{ text: input.prompt }]);
  });

  // Stage 4 S5 pre-check (#18149): a resumed native batch must not reapply
  // startup Hooks. Their rewrite reached only the live request; the resumed
  // rounds see the Prompt the Harness committed, which is the accepted text.
  it('resumes tool results without refiring startup Hooks or reapplying their rewrite', async () => {
    const hooks = hostedHooks([
      HookEventName.SessionStart,
      HookEventName.UserPromptSubmit,
    ]);
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.UserPromptSubmit
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              updatedPrompt: 'rewritten prompt',
              additionalContext: 'submit context',
            },
          }
        : event === HookEventName.SessionStart
          ? {
              hookSpecificOutput: {
                hookEventName: event,
                additionalContext: 'start context',
              },
            }
          : undefined,
    );
    const live = config([{ type: LlmEventType.Finished }]);
    await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
    expect(live.requests[0]).toEqual([
      { text: 'rewritten prompt\nstart context\nsubmit context' },
    ]);

    hooks.fire.mockClear();
    const resumed = config([{ type: LlmEventType.Finished }]);
    const envelope = {
      parentUuid: null,
      sessionId: input.sessionId,
      timestamp: '2026-11-24T00:00:00.000Z',
      cwd: input.cwd,
      version: 'test',
      daemonPromptId: input.promptId,
    };
    const response: Part = {
      functionResponse: {
        id: 'saved-call',
        name: 'write_file',
        response: { output: 'written' },
      },
    };
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      history: [
        {
          ...envelope,
          uuid: 'prompt',
          type: 'user',
          message: { role: 'user', parts: [{ text: input.prompt }] },
        },
        {
          ...envelope,
          uuid: 'call',
          type: 'assistant',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'saved-call',
                  name: 'write_file',
                  args: {},
                },
              },
            ],
          },
        },
      ],
      resumeFromToolResults: [response],
      toolTurn: {
        execute: vi.fn(),
        consumeResults: vi.fn(),
        declarations: vi.fn().mockResolvedValue([]),
      },
    });
    expect(
      hooks.fire.mock.calls.filter(
        ([event]) =>
          event === HookEventName.SessionStart ||
          event === HookEventName.UserPromptSubmit,
      ),
    ).toEqual([]);
    expect(resumed.requests).toEqual([[response]]);
    const restored = JSON.stringify(resumed.setHistory.mock.calls[0]![0]);
    expect(restored).toContain(`"text":"${input.prompt}"`);
    for (const text of ['rewritten prompt', 'start context', 'submit context'])
      expect(restored).not.toContain(text);
  });

  it('defers initialization InstructionsLoaded until authentication, preserving native fields', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const hooks = hostedHooks([HookEventName.InstructionsLoaded]);
    let authenticated = false;
    model.refreshAuth.mockImplementation(async () => {
      authenticated = true;
    });
    const fields = {
      ...nativeInput(HookEventName.InstructionsLoaded),
      file_path: '/workspace/AGENTS.md',
      memory_type: 'project',
      load_reason: 'session_start',
    };
    model.initialize.mockImplementation(async (options) => {
      await options!.managedHookDispatcher!.execute(
        HookEventName.InstructionsLoaded,
        fields,
        input.signal,
      );
      expect(hooks.fire).not.toHaveBeenCalled();
    });
    hooks.fire.mockImplementation(async () => {
      expect(authenticated).toBe(true);
      return undefined;
    });
    await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
    const events = hooks.fire.mock.calls.map(([event]) => event);
    expect(events.slice(0, 3)).toEqual([
      HookEventName.SessionStart,
      HookEventName.InstructionsLoaded,
      HookEventName.UserPromptSubmit,
    ]);
    expect(
      hooks.fire.mock.calls.find(
        ([event]) => event === HookEventName.InstructionsLoaded,
      )?.[2],
    ).toMatchObject({
      file_path: '/workspace/AGENTS.md',
      memory_type: 'project',
      load_reason: 'session_start',
      prompt_id: input.promptId,
    });
  });

  it('routes real native compaction callbacks through the managed dispatcher', async () => {
    const model = config([]);
    const hooks = hostedHooks([
      HookEventName.PreCompact,
      HookEventName.PostCompact,
      HookEventName.Stop,
      HookEventName.PermissionDenied,
    ]);
    let dispatcher: ManagedHookDispatcher;
    model.initialize.mockImplementation(async (options) => {
      dispatcher = options!.managedHookDispatcher!;
    });
    model.sendMessageStream.mockImplementation(async function* () {
      expect(dispatcher.hasHooksForEvent(HookEventName.Stop)).toBe(false);
      expect(dispatcher.hasHooksForEvent(HookEventName.PermissionDenied)).toBe(
        true,
      );
      await dispatcher.execute(
        HookEventName.PreCompact,
        nativeInput(HookEventName.PreCompact),
      );
      await dispatcher.execute(
        HookEventName.PostCompact,
        nativeInput(HookEventName.PostCompact),
      );
      yield { type: LlmEventType.Finished };
    });
    await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
    expect(
      hooks.fire.mock.calls
        .filter(
          ([event]) =>
            event === HookEventName.PreCompact ||
            event === HookEventName.PostCompact,
        )
        .map(([event]) => event),
    ).toEqual([HookEventName.PreCompact, HookEventName.PostCompact]);
  });

  it('keeps InstructionsLoaded occurrence identity after tool recovery and skips its completed effects', async () => {
    const hooks = hostedHooks([HookEventName.InstructionsLoaded]);
    const fields = {
      ...nativeInput(HookEventName.InstructionsLoaded),
      file_path: '/workspace/AGENTS.md',
      memory_type: 'project',
      load_reason: 'session_start',
    };
    const first = config([{ type: LlmEventType.Finished }]);
    first.initialize.mockImplementation(async (options) => {
      await options!.managedHookDispatcher!.execute(
        HookEventName.InstructionsLoaded,
        fields,
      );
    });
    await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
    const occurrence = hooks.fire.mock.calls.find(
      ([event]) => event === HookEventName.InstructionsLoaded,
    )![1];
    hooks.hasCompletedOccurrence.mockImplementation(
      (event, id) =>
        event === HookEventName.InstructionsLoaded && id === occurrence,
    );
    hooks.fire.mockClear();
    const resumed = config([{ type: LlmEventType.Finished }]);
    resumed.initialize.mockImplementation(async (options) => {
      await options!.managedHookDispatcher!.execute(
        HookEventName.InstructionsLoaded,
        { ...fields, timestamp: '2026-09-30T01:00:00.000Z' },
      );
    });
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      resumeFromToolResults: [],
      history: [{ type: 'tool_result', uuid: 'after-tool' } as never],
    });
    expect(hooks.hasCompletedOccurrence).toHaveBeenCalledWith(
      HookEventName.InstructionsLoaded,
      occurrence,
    );
    expect(
      hooks.fire.mock.calls.some(
        ([event]) => event === HookEventName.InstructionsLoaded,
      ),
    ).toBe(false);
  });

  it('opens the shared budget before startup Hooks and persists main usage in the same scope', async () => {
    const model = config([
      {
        type: LlmEventType.Finished,
        value: { usageMetadata: { candidatesTokenCount: 30 } },
      },
    ]);
    const hooks = hostedHooks();
    const complete = vi.fn();
    const bindBudget = vi.fn(async (budget: TurnBudget, prompt?: string) => {
      expect(prompt).toBe('original +5k');
      budget.beginTurn({
        promptId: input.promptId,
        sessionId: input.sessionId,
        budget: 5_000,
        outputTokensAtTurnStart: 100,
      });
    });
    hooks.fire.mockImplementation(async (event) => {
      expect(model.budget.current(input.sessionId)).toMatchObject({
        budget: 5_000,
        outputTokensAtTurnStart: 100,
      });
      return event === HookEventName.UserPromptSubmit
        ? {
            hookSpecificOutput: {
              hookEventName: event,
              updatedPrompt: 'rewritten +10k',
            },
          }
        : undefined;
    });
    await runHostedHarnessTextTurn({
      ...input,
      prompt: 'original +5k',
      hooks: hooks.session,
      modelScope: {
        bindBudget,
        evaluate: vi.fn(),
        diagnosticsEnabled: false,
        beginMainAttempt: vi.fn().mockResolvedValue(complete),
      },
    });
    expect(bindBudget).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(true, [{ candidatesTokenCount: 30 }]);
    expect(model.requests[0]).toEqual([{ text: 'rewritten +10k' }]);
  });

  it.each([
    [401, 'model_authentication_failed'],
    [402, 'model_payment_required'],
    [403, 'model_access_denied'],
    [408, 'model_request_timeout'],
    [429, 'model_rate_limited'],
    [400, 'model_request_rejected'],
    [503, 'model_service_unavailable'],
    [504, 'model_request_timeout'],
    [undefined, 'model_request_failed'],
  ])(
    'preserves a safe model API failure code for HTTP %s',
    async (status, code) => {
      config([
        {
          type: LlmEventType.Error,
          value: { error: { message: 'provider diagnostic', status } },
        },
      ]);
      await expect(runHostedHarnessTextTurn(input)).rejects.toMatchObject({
        code,
        message: expect.stringContaining('[API Error: provider diagnostic]'),
      });
    },
  );

  it('carries the provider request id into the rejection and StopFailure error_details', async () => {
    const requestId = 'a30a1854-1925-4da8-8803-73fee2865116';
    config([
      {
        type: LlmEventType.Error,
        value: {
          error: {
            message: '400 status code (no body)',
            status: 400,
            requestId,
          },
        },
      },
    ]);
    const hooks = hostedHooks();
    await expect(
      runHostedHarnessTextTurn({ ...input, hooks: hooks.session }),
    ).rejects.toThrow(
      `[API Error: 400 status code (no body) (request_id: ${requestId})]`,
    );
    expect(hooks.fire).toHaveBeenCalledWith(
      HookEventName.StopFailure,
      `${input.promptId}:0:model-failure`,
      expect.objectContaining({
        error_details: `[API Error: 400 status code (no body) (request_id: ${requestId})]`,
      }),
      input.signal,
      undefined,
    );
  });

  it('records the resolved context capacity alongside provider prompt usage without mutating it', async () => {
    const reported = {
      promptTokenCount: 1_234,
      totalTokenCount: 9_999_999,
      contextWindowSize: 17,
    };
    config([
      {
        type: LlmEventType.Finished,
        value: { usageMetadata: reported },
      },
    ]);
    state.config['getContentGeneratorConfig'] = () => ({
      contextWindowSize: 8_192,
    });
    const complete = vi.fn().mockResolvedValue(undefined);
    await runHostedHarnessTextTurn({
      ...input,
      modelScope: {
        bindBudget: vi.fn(),
        evaluate: vi.fn(),
        diagnosticsEnabled: false,
        beginMainAttempt: vi.fn().mockResolvedValue(complete),
      },
    });
    expect(complete).toHaveBeenCalledWith(true, [
      { ...reported, contextWindowSize: 8_192 },
    ]);
    expect(reported.contextWindowSize).toBe(17);
  });

  it.each([true, false])(
    'uses the active window only when the prepared route pin matches (%s)',
    async (matchingRoute) => {
      const model = config([]);
      state.config['getContentGeneratorConfig'] = () => ({
        model: 'actual-model',
        contextWindowSize: 8_192,
      });
      model.sendMessageStream.mockImplementation(
        async function* (_request, _signal, _promptId, options) {
          await (
            options as { onPreparedRequest: LlmPreparedRequestCallback }
          ).onPreparedRequest({
            request: { model: 'actual-model', contents: [], config: {} },
            history: [],
            completedToolCallIds: [],
            routeSelector: 'test-route',
            providerPin: llmPreparedProviderPin({
              model: 'actual-model',
              contextWindowSize: matchingRoute ? 8_192 : 16_384,
            }),
            promptTokensForClamp: 0,
          });
          yield {
            type: LlmEventType.Finished,
            value: { usageMetadata: { promptTokenCount: 7 } },
          };
        },
      );
      const complete = vi.fn().mockResolvedValue(undefined);
      const beginMainAttempt = vi.fn().mockResolvedValue(complete);
      await runHostedHarnessTextTurn({
        ...input,
        prepareModel: vi.fn().mockResolvedValue(undefined),
        modelScope: {
          bindBudget: vi.fn(),
          evaluate: vi.fn(),
          diagnosticsEnabled: false,
          beginMainAttempt,
        },
      });
      expect(beginMainAttempt).toHaveBeenCalledWith('actual-model', undefined);
      expect(complete).toHaveBeenCalledWith(true, [
        {
          promptTokenCount: 7,
          ...(matchingRoute ? { contextWindowSize: 8_192 } : {}),
        },
      ]);
    },
  );

  it('omits the active model window after a fallback without a prepared route', async () => {
    config([
      { type: LlmEventType.ModelFallback, toModel: 'fallback-model' },
      {
        type: LlmEventType.Finished,
        value: { usageMetadata: { promptTokenCount: 7 } },
      },
    ]);
    state.config['getContentGeneratorConfig'] = () => ({
      contextWindowSize: 8_192,
    });
    const primaryComplete = vi.fn(async (success, usage) => {
      expect(success).toBe(false);
      expect(usage).toEqual([]);
    });
    const complete = vi.fn().mockResolvedValue(undefined);
    const beginMainAttempt = vi
      .fn()
      .mockResolvedValueOnce(primaryComplete)
      .mockResolvedValueOnce(complete);
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hostedHooks().session,
      modelScope: {
        bindBudget: vi.fn(),
        evaluate: vi.fn(),
        diagnosticsEnabled: false,
        beginMainAttempt,
      },
    });
    expect(beginMainAttempt.mock.calls).toEqual([
      ['test-model'],
      ['fallback-model'],
    ]);
    expect(primaryComplete).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledWith(true, [{ promptTokenCount: 7 }]);
  });

  it.each([undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity])(
    'omits an unknown or invalid context capacity instead of trusting provider metadata (%s)',
    async (contextWindowSize) => {
      config([
        {
          type: LlmEventType.Finished,
          value: {
            usageMetadata: { promptTokenCount: 7, contextWindowSize: 123 },
          },
        },
      ]);
      state.config['getContentGeneratorConfig'] = () => ({ contextWindowSize });
      const complete = vi.fn().mockResolvedValue(undefined);
      await runHostedHarnessTextTurn({
        ...input,
        modelScope: {
          bindBudget: vi.fn(),
          evaluate: vi.fn(),
          diagnosticsEnabled: false,
          beginMainAttempt: vi.fn().mockResolvedValue(complete),
        },
      });
      expect(complete).toHaveBeenCalledWith(true, [{ promptTokenCount: 7 }]);
    },
  );

  it('reports provider failure through StopFailure and leaves Hook recovery failures untouched', async () => {
    config([
      {
        type: LlmEventType.Error,
        value: { error: { message: 'provider failed' } },
      },
    ]);
    const hooks = hostedHooks();
    await expect(
      runHostedHarnessTextTurn({ ...input, hooks: hooks.session }),
    ).rejects.toThrow('provider failed');
    expect(hooks.fire).toHaveBeenCalledWith(
      HookEventName.StopFailure,
      `${input.promptId}:0:model-failure`,
      expect.objectContaining({
        error_details: '[API Error: provider failed]',
      }),
      input.signal,
      undefined,
    );

    const model = config([]);
    hooks.fire.mockClear();
    model.sendMessageStream.mockImplementation(async function* () {
      yield { type: LlmEventType.Content, value: 'partial' };
      throw new HostedHookRecoveryRequiredError();
    });
    await expect(
      runHostedHarnessTextTurn({ ...input, hooks: hooks.session }),
    ).rejects.toThrow('requires reconciliation');
    expect(
      hooks.fire.mock.calls.some(
        ([event]) => event === HookEventName.StopFailure,
      ),
    ).toBe(false);
  });

  it.each([false, true])(
    'suppresses text and Parts when MessageDisplay hides the answer (tools=%s)',
    async (withTools) => {
      config([
        { type: LlmEventType.Content, value: 'answer' },
        { type: LlmEventType.Finished },
      ]);
      const hooks = hostedHooks([HookEventName.MessageDisplay]);
      const getCatalog = hooks.session.getCatalog;
      let ready = false;
      vi.spyOn(hooks.session, 'getCatalog').mockImplementation(() =>
        ready ? getCatalog() : undefined,
      );
      vi.mocked(hooks.session.ensureReady).mockImplementation(async () => {
        ready = true;
      });
      const textDeltas = {
        delta: vi.fn(),
        flush: vi.fn(async () => undefined),
        retract: vi.fn(async () => undefined),
      };
      hooks.fire.mockImplementation(async (event) =>
        event === HookEventName.MessageDisplay
          ? { suppressOutput: true }
          : undefined,
      );
      const toolTurn = {
        execute: vi.fn(),
        consumeResults: vi.fn(),
        declarations: vi.fn().mockResolvedValue([]),
        setPromptHookRunner: vi.fn(),
      };
      await expect(
        runHostedHarnessTextTurn({
          ...input,
          hooks: hooks.session,
          ...(withTools ? { toolTurn } : {}),
          textDeltas,
        }),
      ).resolves.toMatchObject({ text: '', parts: [] });
      expect(textDeltas.delta).not.toHaveBeenCalled();
      expect(
        hooks.fire.mock.calls.find(
          ([event]) => event === HookEventName.MessageDisplay,
        )?.[2],
      ).toMatchObject({
        message_id: `${input.promptId}:0`,
        displayed_text: 'answer',
        is_final: true,
      });
    },
  );

  it('buffers discarded Stop drafts until the final answer is accepted', async () => {
    const model = config([]);
    const hooks = hostedHooks([HookEventName.Stop]);
    let attempts = 0;
    model.sendMessageStream.mockImplementation(async function* () {
      const text = ++attempts === 1 ? 'discarded draft' : 'accepted answer';
      model.getHistory.mockReturnValue([
        {
          role: 'model',
          parts: [{ text: `${text} reasoning`, thought: true }, { text }],
        },
      ]);
      yield { type: LlmEventType.Content, value: text };
      yield { type: LlmEventType.Finished };
    });
    let stops = 0;
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.Stop && ++stops === 1
        ? { decision: 'block', reason: 'Continue' }
        : undefined,
    );
    const textDeltas = {
      delta: vi.fn(),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, hooks: hooks.session, textDeltas }),
    ).resolves.toEqual({
      text: 'accepted answer',
      parts: [
        { text: 'accepted answer reasoning', thought: true },
        { text: 'accepted answer' },
      ],
      model: 'test-model',
    });
    expect(textDeltas.delta).not.toHaveBeenCalled();
    expect(model.sendMessageStream).toHaveBeenCalledTimes(2);
  });

  it('counts a Stop-hook continuation round in the round of the next tool batch', async () => {
    const model = config([]);
    const hooks = hostedHooks([HookEventName.Stop]);
    let attempts = 0;
    model.sendMessageStream.mockImplementation(async function* () {
      if (++attempts === 2) {
        model.getHistory.mockReturnValue([
          {
            role: 'model',
            parts: [{ functionCall: { name: 'read_file', args: {} } }],
          },
        ]);
        yield {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'call-1',
            name: 'read_file',
            args: {},
            isClientInitiated: false,
            prompt_id: input.promptId,
          },
        };
      } else {
        model.getHistory.mockReturnValue([
          { role: 'model', parts: [{ text: 'answer' }] },
        ]);
        yield { type: LlmEventType.Content, value: 'answer' };
      }
      yield { type: LlmEventType.Finished };
    });
    hooks.fire.mockImplementation(async (event) =>
      event === HookEventName.Stop && attempts === 1
        ? { decision: 'block', reason: 'Continue' }
        : undefined,
    );
    const setModelRound = vi.fn();
    const execute = vi.fn(async () => {
      expect(setModelRound).toHaveBeenLastCalledWith(1);
      return [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'content' },
          },
        },
      ];
    });
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      toolTurn: {
        execute,
        setModelRound,
        consumeResults: vi.fn(async () => undefined),
        declarations: vi.fn(async () => []),
        setPromptHookRunner: vi.fn(),
      },
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(model.sendMessageStream).toHaveBeenCalledTimes(3);
  });

  it('streams text when the Hook catalog has no output policy', async () => {
    config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    const hooks = hostedHooks([HookEventName.Notification]);
    const textDeltas = {
      delta: vi.fn(),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      textDeltas,
    });
    expect(textDeltas.delta).toHaveBeenCalledExactlyOnceWith('answer');
  });

  it('reconstructs after-Hook tool results after installing the authorized prompt runner', async () => {
    const model = config([{ type: LlmEventType.Finished }]);
    const responses: Part[] = [
      {
        functionResponse: {
          id: 'call-1',
          name: 'shell',
          response: { output: 'done' },
        },
      },
    ];
    const resumed = [...responses, { text: 'after-Hook context' }];
    const toolTurn = {
      execute: vi.fn(),
      consumeResults: vi.fn(),
      declarations: vi.fn().mockResolvedValue([]),
      setPromptHookRunner: vi.fn(),
      resumeHookResults: vi.fn().mockResolvedValue(resumed),
    };
    await runHostedHarnessTextTurn({
      ...input,
      resumeFromToolResults: responses,
      modelScope: {
        evaluate: vi.fn(),
        bindBudget: vi.fn(),
        diagnosticsEnabled: false,
        beginMainAttempt: vi.fn(),
      },
      toolTurn,
    });
    expect(model.requests[0]).toEqual(resumed);
    expect(
      toolTurn.setPromptHookRunner.mock.invocationCallOrder[0],
    ).toBeLessThan(toolTurn.resumeHookResults.mock.invocationCallOrder[0]);
    expect(toolTurn.consumeResults).toHaveBeenCalledOnce();
  });

  it('keeps the first Stop inactive after ordinary tool rounds', async () => {
    const model = config([]);
    const hooks = hostedHooks();
    let round = 0;
    model.sendMessageStream.mockImplementation(async function* () {
      if (round++ === 0) {
        model.getHistory.mockReturnValue([
          {
            role: 'model',
            parts: [
              { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
            ],
          },
        ]);
        yield {
          type: LlmEventType.ToolCallRequest,
          value: { callId: 'call-1', name: 'read_file', args: {} },
        };
      } else {
        model.getHistory.mockReturnValue([
          { role: 'model', parts: [{ text: 'done' }] },
        ]);
        yield { type: LlmEventType.Content, value: 'done' };
      }
      yield { type: LlmEventType.Finished };
    });
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      toolTurn: {
        execute: vi.fn().mockResolvedValue([
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'read' },
            },
          },
        ]),
        consumeResults: vi.fn(),
        declarations: vi.fn().mockResolvedValue([]),
        setPromptHookRunner: vi.fn(),
      },
    });
    expect(
      hooks.fire.mock.calls
        .filter(([event]) => event === HookEventName.Stop)
        .map(([, , fields]) => fields['stop_hook_active']),
    ).toEqual([false]);
  });

  it.each(['decision', 'stopReason'] as const)(
    'uses durable model attempt identities and restores a Stop %s block chain across a tool restart',
    async (kind) => {
      const hooks = hostedHooks();
      const complete = (attemptId: string) =>
        Object.assign(vi.fn().mockResolvedValue(undefined), { attemptId });
      const modelScope = {
        evaluate: vi.fn(),
        bindBudget: vi.fn(),
        diagnosticsEnabled: false,
        beginMainAttempt: vi
          .fn()
          .mockResolvedValueOnce(complete('turn:model-1'))
          .mockResolvedValueOnce(complete('turn:model-2'))
          .mockResolvedValueOnce(complete('turn:model-3')),
      };
      hooks.fire.mockImplementation(async (event) =>
        event === HookEventName.Stop
          ? kind === 'decision'
            ? { decision: 'block', reason: 'continue' }
            : { decision: 'block', continue: false, stopReason: 'continue' }
          : undefined,
      );
      const first = config([]);
      let round = 0;
      first.sendMessageStream.mockImplementation(async function* () {
        if (round++ === 0)
          yield { type: LlmEventType.Content, value: 'initial answer' };
        else {
          first.getHistory.mockReturnValue([
            {
              role: 'model',
              parts: [
                { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
              ],
            },
          ]);
          yield {
            type: LlmEventType.ToolCallRequest,
            value: { callId: 'call-1', name: 'read_file', args: {} },
          };
        }
        yield { type: LlmEventType.Finished };
      });
      const toolTurn = {
        execute: vi
          .fn()
          .mockRejectedValue(new Error('restart after durable tool receipt')),
        consumeResults: vi.fn(),
        declarations: vi.fn().mockResolvedValue([]),
        setPromptHookRunner: vi.fn(),
        resumeHookResults: vi
          .fn()
          .mockImplementation(async (parts: Part[]) => parts),
      };
      await expect(
        runHostedHarnessTextTurn({
          ...input,
          hooks: hooks.session,
          modelScope,
          toolTurn,
        }),
      ).rejects.toThrow('restart after durable tool receipt');
      const initialStop = hooks.fire.mock.calls.find(
        ([event]) => event === HookEventName.Stop,
      )!;
      expect(initialStop[1]).toBe('turn:model-1');
      expect(initialStop[2]).toMatchObject({ stop_hook_active: false });
      vi.mocked(hooks.session.getStopContinuationOccurrences).mockResolvedValue(
        new Set([hostedHookOccurrenceId(HookEventName.Stop, 'turn:model-1')]),
      );
      hooks.fire.mockReset().mockResolvedValue(undefined);
      config([
        { type: LlmEventType.Content, value: 'recovered answer' },
        { type: LlmEventType.Finished },
      ]);
      await runHostedHarnessTextTurn({
        ...input,
        hooks: hooks.session,
        modelScope,
        toolTurn,
        resumeFromToolResults: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'saved' },
            },
          },
        ],
      });
      const resumedStop = hooks.fire.mock.calls.find(
        ([event]) => event === HookEventName.Stop,
      )!;
      expect(hooks.session.getStopContinuationOccurrences).toHaveBeenCalledWith(
        input.promptId,
        undefined,
      );
      expect(resumedStop[1]).toBe('turn:model-3');
      expect(resumedStop[2]).toMatchObject({ stop_hook_active: true });
    },
  );

  it('provides only Session conversation messages before model initialization and live history for native and Stop Hooks', async () => {
    const model = config([]);
    const hooks = hostedHooks([HookEventName.PreCompact]);
    let dispatcher: ManagedHookDispatcher;
    model.initialize.mockImplementation(async (options) => {
      dispatcher = options!.managedHookDispatcher!;
    });
    const live: Content[] = [
      { role: 'user', parts: [{ text: input.prompt }] },
      { role: 'model', parts: [{ text: 'live answer' }] },
    ];
    model.sendMessageStream.mockImplementation(async function* () {
      model.getHistory.mockReturnValue(live);
      await dispatcher.execute(
        HookEventName.PreCompact,
        nativeInput(HookEventName.PreCompact),
      );
      yield { type: LlmEventType.Content, value: 'live answer' };
      yield { type: LlmEventType.Finished };
    });
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      history: [
        {
          type: 'user',
          message: { role: 'user', parts: [{ text: 'prior question' }] },
          metadata: { secret: 'not context' },
        } as never,
        {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'prior answer' }] },
        } as never,
        {
          type: 'system',
          message: { parts: [{ text: 'private implementation metadata' }] },
        } as never,
      ],
    });
    expect(
      hooks.fire.mock.calls.find(
        ([event]) => event === HookEventName.UserPromptSubmit,
      )![2]['messages'],
    ).toEqual([
      { role: 'user', parts: [{ text: 'prior question' }] },
      { role: 'model', parts: [{ text: 'prior answer' }] },
      { role: 'user', parts: [{ text: input.prompt }] },
    ]);
    for (const event of [HookEventName.PreCompact, HookEventName.Stop])
      expect(
        hooks.fire.mock.calls.find(([name]) => name === event)![2]['messages'],
      ).toEqual(live);
    live[1].parts![0].text = 'later mutation';
    expect(
      hooks.fire.mock.calls.find(([event]) => event === HookEventName.Stop)![2][
        'messages'
      ],
    ).toEqual([
      { role: 'user', parts: [{ text: input.prompt }] },
      { role: 'model', parts: [{ text: 'live answer' }] },
    ]);
  });

  it('installs live messages for tool callbacks and clears the provider when the turn exits', async () => {
    const hooks = hostedHooks();
    const model = config([]);
    let provider: (() => Array<Record<string, unknown>>) | undefined;
    vi.mocked(hooks.session.setMessagesProvider).mockImplementation((value) => {
      provider = value;
    });
    model.sendMessageStream.mockImplementation(async function* () {
      model.getHistory.mockReturnValue([
        {
          role: 'user',
          parts: [{ text: 'Stop continuation not yet projected' }],
        },
        {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
          ],
        },
      ]);
      yield {
        type: LlmEventType.ToolCallRequest,
        value: { callId: 'call-1', name: 'read_file', args: {} },
      };
      yield { type: LlmEventType.Finished };
    });
    const toolTurn = {
      execute: vi.fn(async () => {
        expect(provider?.()).toEqual(model.getHistory());
        expect(provider?.()[0]).toMatchObject({
          parts: [{ text: 'Stop continuation not yet projected' }],
        });
        throw new Error('tool exit');
      }),
      consumeResults: vi.fn(),
      declarations: vi.fn().mockResolvedValue([]),
      setPromptHookRunner: vi.fn(),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, hooks: hooks.session, toolTurn }),
    ).rejects.toThrow('tool exit');
    expect(provider).toBeUndefined();
    expect(hooks.session.setMessagesProvider).toHaveBeenLastCalledWith(
      undefined,
    );
  });

  it.each([false, true])(
    'settles a post-tool Hook stop before another model request (resume=%s)',
    async (resume) => {
      const hooks = hostedHooks();
      const model = config([]);
      state.config['getMaxSessionTurns'] = () => 1;
      const responses: Part[] = [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'original physical result' },
          },
        },
      ];
      model.sendMessageStream.mockImplementation(async function* () {
        model.getHistory.mockReturnValue([
          {
            role: 'model',
            parts: [
              { functionCall: { id: 'call-1', name: 'read_file', args: {} } },
            ],
          },
        ]);
        yield {
          type: LlmEventType.ToolCallRequest,
          value: { callId: 'call-1', name: 'read_file', args: {} },
        };
        yield { type: LlmEventType.Finished };
      });
      const toolTurn = {
        hookStopReason: undefined as string | undefined,
        execute: vi.fn(async () => {
          toolTurn.hookStopReason = 'Stopped after tools.';
          return responses;
        }),
        resumeHookResults: vi.fn(async () => {
          toolTurn.hookStopReason = 'Stopped after tools.';
          return responses;
        }),
        consumeResults: vi.fn(),
        declarations: vi.fn().mockResolvedValue([]),
        setPromptHookRunner: vi.fn(),
      };
      await expect(
        runHostedHarnessTextTurn({
          ...input,
          hooks: hooks.session,
          toolTurn,
          ...(resume
            ? { resumeFromToolResults: responses, initialRound: 1 }
            : {}),
        }),
      ).resolves.toEqual({
        text: 'Stopped after tools.',
        parts: [{ text: 'Stopped after tools.' }],
        model: 'test-model',
      });
      expect(model.sendMessageStream).toHaveBeenCalledTimes(resume ? 0 : 1);
      expect(toolTurn.consumeResults).not.toHaveBeenCalled();
      expect(
        hooks.fire.mock.calls.some(([event]) => event === HookEventName.Stop),
      ).toBe(false);
      expect(responses[0].functionResponse?.response).toEqual({
        output: 'original physical result',
      });
    },
  );
});

it.each(['decision', 'stopReason'] as const)(
  'consumes recovered tool results before Stop %s continuation without consuming them twice',
  async (kind) => {
    const model = config([{ type: LlmEventType.Finished }]);
    const hooks = hostedHooks();
    const order: string[] = [];
    let stops = 0;
    model.sendMessageStream.mockImplementation(async function* () {
      order.push('model');
      yield { type: LlmEventType.Finished };
    });
    hooks.fire.mockImplementation(async (event) => {
      if (event !== HookEventName.Stop) return undefined;
      order.push('stop');
      if (++stops === 1)
        return kind === 'decision'
          ? { decision: 'block', reason: 'Continue' }
          : { decision: 'block', continue: false, stopReason: 'Continue' };
      return undefined;
    });
    const toolTurn = {
      execute: vi.fn(),
      consumeResults: vi.fn(async () => {
        order.push('consume');
      }),
      declarations: vi.fn(async () => []),
      setPromptHookRunner: vi.fn(),
      resumeHookResults: vi.fn(async (parts: readonly Part[]) => [...parts]),
    };
    await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      toolTurn,
      resumeFromToolResults: [
        {
          functionResponse: {
            id: 'original',
            name: 'read_file',
            response: { output: 'saved' },
          },
        },
      ],
    });
    expect(order).toEqual(['model', 'consume', 'stop', 'model', 'stop']);
    expect(model.sendMessageStream.mock.calls[1][0]).toEqual([
      { text: 'Continue' },
    ]);
    expect(toolTurn.consumeResults).toHaveBeenCalledOnce();
    expect(toolTurn.execute).not.toHaveBeenCalled();
    expect(
      hooks.fire.mock.calls
        .filter(([event]) => event === HookEventName.Stop)
        .map(([, , fields]) => fields['stop_hook_active']),
    ).toEqual([false, true]);
  },
);

it('ends the turn when a Stop hook returns continue: false without a block', async () => {
  const model = config([{ type: LlmEventType.Finished }]);
  const hooks = hostedHooks();
  let stops = 0;
  hooks.fire.mockImplementation(async (event) =>
    event === HookEventName.Stop && ++stops === 1
      ? { continue: false, stopReason: 'Build is red.' }
      : undefined,
  );
  await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
  expect(model.sendMessageStream).toHaveBeenCalledOnce();
  expect(
    hooks.fire.mock.calls.filter(([event]) => event === HookEventName.Stop),
  ).toHaveLength(1);
});

it('continues the turn with a Stop hook additionalContext', async () => {
  const model = config([{ type: LlmEventType.Finished }]);
  const hooks = hostedHooks();
  let stops = 0;
  hooks.fire.mockImplementation(async (event) =>
    event === HookEventName.Stop && ++stops === 1
      ? {
          hookSpecificOutput: {
            hookEventName: 'Stop',
            additionalContext: 'Run the tests before finishing.',
          },
        }
      : undefined,
  );
  await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });
  expect(model.sendMessageStream).toHaveBeenCalledTimes(2);
  expect(model.sendMessageStream.mock.calls[1]?.[0]).toEqual([
    { text: 'Run the tests before finishing.' },
  ]);
  expect(
    hooks.fire.mock.calls
      .filter(([event]) => event === HookEventName.Stop)
      .map(([, , fields]) => fields['stop_hook_active']),
  ).toEqual([false, true]);
});

it.each([
  ['block', 0, undefined, [false, true]],
  ['additionalContext', 0, undefined, [false, true]],
  ['additionalContext', 1, 0, [true]],
  ['additionalContext', 0, 0, [false, true]],
] as const)(
  'caps Stop hook %s starting at round %i with saved round %s',
  async (kind, initialRound, savedRound, activeFlags) => {
    const model = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    const hooks = hostedHooks();
    if (savedRound !== undefined) {
      vi.mocked(
        hooks.session.getStopContinuationOccurrences,
      ).mockResolvedValueOnce(
        new Set([
          hostedHookOccurrenceId(
            HookEventName.Stop,
            `${input.promptId}:${savedRound}`,
          ),
        ]),
      );
    }
    let stops = 0;
    hooks.fire.mockImplementation(async (event) => {
      if (event !== HookEventName.Stop || ++stops > 2) return undefined;
      return kind === 'block'
        ? { decision: 'block', reason: 'Run the tests.' }
        : {
            hookSpecificOutput: {
              hookEventName: HookEventName.Stop,
              additionalContext: 'Run the tests.',
            },
          };
    });

    state.getSettingsStopHookBlockingCap.mockReturnValueOnce(
      kind === 'block' ? 3 : 2,
    );
    vi.stubEnv(STOP_HOOK_BLOCK_CAP_ENV, kind === 'block' ? '2' : undefined);
    const result = await runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      initialRound,
    }).finally(() => vi.unstubAllEnvs());

    expect(model.sendMessageStream).toHaveBeenCalledTimes(activeFlags.length);
    expect(result).toMatchObject({
      text: 'answer',
      parts: [{ text: 'answer' }],
    });
    expect(
      hooks.fire.mock.calls
        .filter(([event]) => event === HookEventName.Stop)
        .map(([, , fields]) => fields['stop_hook_active']),
    ).toEqual(activeFlags);
  },
);

it('propagates cancellation from a Stop hook at the continuation cap', async () => {
  config([{ type: LlmEventType.Finished }]);
  const hooks = hostedHooks();
  const abort = new AbortController();
  const reason = new Error('Cancelled during Stop hook.');
  hooks.fire.mockImplementation(async (event) => {
    if (event !== HookEventName.Stop) return undefined;
    abort.abort(reason);
    return {
      continue: false,
      decision: 'block',
      reason: 'Hook execution cancelled.',
    };
  });

  vi.stubEnv(STOP_HOOK_BLOCK_CAP_ENV, '1');
  await expect(
    runHostedHarnessTextTurn({
      ...input,
      hooks: hooks.session,
      signal: abort.signal,
    }).finally(() => vi.unstubAllEnvs()),
  ).rejects.toBe(reason);
  expect(
    hooks.fire.mock.calls.some(
      ([event]) => event === HookEventName.MessageDisplay,
    ),
  ).toBe(false);
});

it('gives queued user guidance a fresh Stop hook cap', async () => {
  const model = config([{ type: LlmEventType.Finished }]);
  const hooks = hostedHooks();
  let stops = 0;
  hooks.fire.mockImplementation(async (event) => {
    if (event !== HookEventName.Stop || (++stops !== 1 && stops !== 3))
      return undefined;
    return {
      hookSpecificOutput: {
        hookEventName: HookEventName.Stop,
        additionalContext: 'Run the tests.',
      },
    };
  });
  const guidance = {
    id: 'umsg_late:1',
    text: 'follow up',
    parts: [{ text: 'follow up' }],
  };
  const claim = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([guidance])
    .mockResolvedValue([]);
  const commit = vi.fn();
  state.getSettingsStopHookBlockingCap.mockReturnValueOnce(2);
  vi.stubEnv(STOP_HOOK_BLOCK_CAP_ENV, undefined);
  await runHostedHarnessTextTurn({
    ...input,
    hooks: hooks.session,
    userMessages: { claim, commit, commitAssistant: vi.fn() },
  }).finally(() => vi.unstubAllEnvs());

  expect(commit).toHaveBeenCalledWith(guidance.id, guidance.parts);
  expect(model.requests).toEqual([
    [{ text: 'hello' }],
    [{ text: 'Run the tests.' }],
    guidance.parts,
    [{ text: 'Run the tests.' }],
  ]);
  expect(
    hooks.fire.mock.calls
      .filter(([event]) => event === HookEventName.Stop)
      .map(([, , fields]) => fields['stop_hook_active']),
  ).toEqual([false, true, false, true]);
});

describe('Hosted Harness resume and retraction', () => {
  beforeEach(() => vi.clearAllMocks());

  it('replays a saved request unchanged and synchronizes the next fresh model round', async () => {
    const model = config([
      { type: LlmEventType.Content, value: 'answer' },
      { type: LlmEventType.Finished },
    ]);
    model.getHistory.mockReturnValueOnce([
      { role: 'model', parts: [{ functionCall: { name: 'read_file' } }] },
    ]);
    const prepared = {
      request: {
        model: 'saved-model',
        config: {
          systemInstruction: 'SAVED_SYSTEM_INSTRUCTION',
          tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
        },
        contents: [],
      },
    } as unknown as LlmPreparedRequest;
    const original = structuredClone(prepared);
    const replay = vi
      .spyOn(Turn.prototype, 'run')
      .mockImplementation(async function* () {
        expect(model.setPromptToolSnapshot).not.toHaveBeenCalled();
        expect(model.refreshSystemInstruction).not.toHaveBeenCalled();
        yield {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'saved-call',
            name: 'read_file',
            args: {},
            isClientInitiated: false,
            prompt_id: input.promptId,
          },
        };
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: undefined },
        };
      });
    try {
      await runHostedHarnessTextTurn({
        ...input,
        resumeModel: { round: 0, prepared } as HostedModelRequest,
        toolTurn: {
          declarations: async () => [
            { name: 'read_file' },
            { name: 'monitor' },
          ],
          execute: async () => [
            {
              functionResponse: {
                id: 'saved-call',
                name: 'read_file',
                response: { output: 'file contents' },
              },
            },
          ],
          consumeResults: async () => undefined,
          setPromptHookRunner: () => undefined,
        },
      });
      expect(replay).toHaveBeenCalledWith(
        'saved-model',
        [],
        input.signal,
        prepared,
      );
      expect(prepared).toEqual(original);
      expect(model.setPromptToolSnapshot).toHaveBeenCalledExactlyOnceWith(
        new Set(['read_file', 'monitor']),
      );
      expect(model.refreshSystemInstruction).toHaveBeenCalledOnce();
      expect(model.sendMessageStream).toHaveBeenCalledOnce();
    } finally {
      replay.mockRestore();
    }
  });

  function configWithTools(
    events: Array<{
      type: LlmEventType;
      value?: unknown;
      isContinuation?: boolean;
    }>,
    modelParts: unknown[],
  ) {
    const tools = new Set(['run_shell_command']);
    const requests: unknown[] = [];
    const types: unknown[] = [];
    state.config = {
      initialize: vi.fn(async () => undefined),
      getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
      refreshAuth: vi.fn(async () => undefined),
      getToolRegistry: () => ({
        warmAll: vi.fn(async () => undefined),
        getAllTools: () => [...tools].map((name) => ({ name })),
        unregisterTool: vi.fn((name: string) => tools.delete(name)),
        getFunctionDeclarations: () => [...tools],
      }),
      getLlmClient: () => ({
        setTools: vi.fn(async () => undefined),
        refreshSystemInstruction: vi.fn(async () => undefined),
        getChat: () => ({
          setHistory: vi.fn(),
          setTools: vi.fn(async () => undefined),
        }),
        getHistory: () => [{ role: 'model', parts: modelParts }],
        async *sendMessageStream(
          request: unknown,
          _signal: unknown,
          _promptId: unknown,
          options: unknown,
        ) {
          requests.push(request);
          types.push(options);
          for (const event of events) yield event;
        },
      }),
      getModel: () => 'test-model',
      getMaxSessionTurns: () => -1,
      isUnifiedAgentLoopEnabled: () => false,
      getContentGeneratorConfig: () => undefined,
      setUserMemory: vi.fn(),
      setPromptToolSnapshot: vi.fn(),
      setPromptAgentReachable: vi.fn(),
      shutdown: vi.fn(async () => undefined),
    };
    return { requests, types };
  }

  it('resumes from journaled tool results as a tool-result request', async () => {
    const resumeParts = [
      {
        functionResponse: {
          id: 'call-1',
          name: 'write_file',
          response: { ok: true },
        },
      },
    ];
    const { requests, types } = configWithTools(
      [
        { type: LlmEventType.Content, value: 'recovered' },
        { type: LlmEventType.Finished },
      ],
      [{ text: 'recovered' }],
    );
    const toolTurn = {
      execute: vi.fn(),
      consumeResults: vi.fn(async () => undefined),
      declarations: async () => [],
      setPromptHookRunner: vi.fn(),
    };
    const result = await runHostedHarnessTextTurn({
      ...input,
      toolTurn,
      resumeFromToolResults: resumeParts,
    });
    expect(result.text).toBe('recovered');
    expect(requests[0]).toStrictEqual(resumeParts);
    expect(types[0]).toMatchObject({
      type: SendMessageType.ToolResult,
    });
    expect(toolTurn.consumeResults).toHaveBeenCalledOnce();
    expect(toolTurn.execute).not.toHaveBeenCalled();
  });

  it('retracts a published model attempt before the replay resumes', async () => {
    const model = config([
      { type: LlmEventType.Content, value: 'orphaned prefix' },
      { type: LlmEventType.Retry, isContinuation: false },
      { type: LlmEventType.Content, value: 'second attempt' },
      { type: LlmEventType.Finished },
    ]);
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      messageComplete: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, textDeltas }),
    ).resolves.toMatchObject({ text: 'second attempt' });
    expect(textDeltas.retract).toHaveBeenCalledOnce();
    // The replay's text is published under the fresh identity only after the
    // retraction, so the orphaned prefix never glues into it (#13319).
    expect(textDeltas.retract.mock.invocationCallOrder[0]).toBeLessThan(
      textDeltas.delta.mock.invocationCallOrder[1],
    );
    // The send opts out of continuation recovery: a post-delivery cut must
    // replay the original request, or the retry has nothing clean to publish
    // over the retracted prefix. Deleting this option silently regresses to
    // the glued transcript (#13319).
    expect(model.sendOptions[0]).toMatchObject({
      retractDeliveredOutputOnRetry: true,
    });
  });

  it('retracts a published model fallback before the fallback resumes', async () => {
    config([
      { type: LlmEventType.Content, value: 'orphaned prefix' },
      { type: LlmEventType.ModelFallback },
      { type: LlmEventType.Content, value: 'second attempt' },
      { type: LlmEventType.Finished },
    ]);
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      messageComplete: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, textDeltas }),
    ).resolves.toMatchObject({ text: 'second attempt' });
    expect(textDeltas.retract).toHaveBeenCalledOnce();
  });

  it('keeps the text buffer across a continuation retry', async () => {
    config([
      { type: LlmEventType.Content, value: 'published prefix' },
      { type: LlmEventType.Retry, isContinuation: true },
      { type: LlmEventType.Content, value: ' continued' },
      { type: LlmEventType.Finished },
    ]);
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      messageComplete: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, textDeltas }),
    ).resolves.toMatchObject({ text: 'published prefix continued' });
    expect(textDeltas.delta.mock.calls).toEqual([
      ['published prefix'],
      [' continued'],
    ]);
    expect(textDeltas.retract).not.toHaveBeenCalled();
  });

  it('still discards an unpublished abandoned attempt', async () => {
    config([
      { type: LlmEventType.Content, value: 'first attempt' },
      { type: LlmEventType.Retry, isContinuation: false },
      { type: LlmEventType.Content, value: 'final answer' },
      { type: LlmEventType.Finished },
    ]);
    const textDeltas = {
      delta: vi.fn(async () => undefined),
      flush: vi.fn(async () => undefined),
      messageComplete: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, textDeltas }),
    ).resolves.toMatchObject({ text: 'final answer' });
    // retract() is a no-op when nothing is published, but the stream owns
    // that decision: the turn still defers to it.
    expect(textDeltas.retract).toHaveBeenCalledOnce();
  });

  it('passes every Content chunk to the delta stream as it arrives', async () => {
    config([
      { type: LlmEventType.Content, value: 'chunk one' },
      { type: LlmEventType.Content, value: ' and two' },
      { type: LlmEventType.Finished },
    ]);
    const textDeltas = {
      delta: vi.fn(async (_text: string) => undefined),
      flush: vi.fn(async () => undefined),
      messageComplete: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    await expect(
      runHostedHarnessTextTurn({ ...input, textDeltas }),
    ).resolves.toMatchObject({ text: 'chunk one and two' });
    expect(textDeltas.delta.mock.calls.map((call) => call[0])).toEqual([
      'chunk one',
      ' and two',
    ]);
  });

  it.each(['success', 'model error', 'model error and a failed commit'])(
    'flushes buffered text before the attempt completes: %s',
    async (outcome) => {
      const order: string[] = [];
      config([
        { type: LlmEventType.Content, value: 'answer' },
        outcome === 'success'
          ? { type: LlmEventType.Finished }
          : {
              type: LlmEventType.Error,
              value: { error: { message: 'provider failed' } },
            },
      ]);
      const textDeltas = {
        delta: vi.fn(async () => undefined),
        flush: vi.fn(async () => {
          order.push('flush');
          if (outcome === 'model error and a failed commit')
            throw new Error('store failed');
        }),
        retract: vi.fn(async () => undefined),
      };
      const complete = vi.fn(async (finished: boolean) => {
        order.push(`complete:${finished}`);
      });
      const turn = runHostedHarnessTextTurn({
        ...input,
        textDeltas,
        modelScope: {
          bindBudget: vi.fn(),
          evaluate: vi.fn(),
          diagnosticsEnabled: false,
          beginMainAttempt: vi.fn().mockResolvedValue(complete),
        },
      });
      if (outcome === 'success') await turn;
      else await expect(turn).rejects.toThrow('provider failed');
      expect(order).toEqual(['flush', `complete:${outcome === 'success'}`]);
    },
  );
});

it('uses the unique configured route for a definition model', async () => {
  const mocks = config([{ type: LlmEventType.Finished }]);
  const switchModel = vi.fn(async () => undefined);
  state.config['getAllConfiguredModels'] = () => [
    {
      id: 'pinned',
      authType: 'openai',
      registryBaseUrl: 'https://model.example/v1',
    },
  ];
  state.config['switchModel'] = switchModel;
  await runHostedHarnessTextTurn({
    ...input,
    agentDefinition: {
      agentId: `agent_${'a'.repeat(32)}`,
      revision: '1',
      digest: 'b'.repeat(64),
      model: { id: 'pinned' },
    },
  });
  expect(switchModel).toHaveBeenCalledWith('openai', 'pinned', {
    baseUrl: 'https://model.example/v1',
    requireCachedCredentials: true,
  });
  expect(mocks.refreshAuth).toHaveBeenCalled();
});

it('uses the accepted Turn model selection while retaining the original Agent definition', async () => {
  config([{ type: LlmEventType.Finished }]);
  const switchModel = vi.fn(async () => undefined);
  state.config['getAllConfiguredModels'] = () => [
    { id: 'selected', authType: 'openai' },
  ];
  state.config['switchModel'] = switchModel;
  const agentDefinition = {
    agentId: `agent_${'a'.repeat(32)}`,
    revision: '1',
    digest: 'b'.repeat(64),
    model: { id: 'original' },
  };
  await runHostedHarnessTextTurn({
    ...input,
    agentDefinition,
    modelSelection: { modelId: 'selected', revision: 2 },
  });
  expect(switchModel).toHaveBeenCalledWith('openai', 'selected', {
    requireCachedCredentials: true,
  });
  expect(agentDefinition.model.id).toBe('original');
});

it.each([
  { models: [] },
  {
    models: [
      { id: 'pinned', authType: 'openai' },
      { id: 'pinned', authType: 'anthropic' },
    ],
  },
])(
  'refuses an absent or ambiguous model before inference',
  async ({ models }) => {
    const mocks = config([]);
    state.config['getAllConfiguredModels'] = () => models;
    state.config['switchModel'] = vi.fn();
    await expect(
      runHostedHarnessTextTurn({
        ...input,
        agentDefinition: {
          agentId: `agent_${'a'.repeat(32)}`,
          revision: '1',
          digest: 'b'.repeat(64),
          model: { id: 'pinned' },
        },
      }),
    ).rejects.toThrow('model_unavailable');
    expect(mocks.initialize).not.toHaveBeenCalled();
    expect(mocks.requests).toHaveLength(0);
  },
);

it('refuses an unauthenticated pinned model before inference', async () => {
  // The matched model exists and is unambiguous, but switching to it fails
  // (for example missing credentials): the Turn must fail with
  // model_unavailable and zero inference requests, per design §5.6.
  const mocks = config([]);
  state.config['getAllConfiguredModels'] = () => [
    { id: 'pinned', authType: 'openai' },
  ];
  state.config['switchModel'] = vi.fn(async () => {
    throw new Error('no cached credentials');
  });
  await expect(
    runHostedHarnessTextTurn({
      ...input,
      agentDefinition: {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
        model: { id: 'pinned' },
      },
    }),
  ).rejects.toThrow('model_unavailable');
  expect(mocks.initialize).not.toHaveBeenCalled();
  expect(mocks.requests).toHaveLength(0);
});

it('preserves model_unavailable when early config cleanup fails', async () => {
  const mocks = config([]);
  state.config['getAllConfiguredModels'] = () => [];
  mocks.shutdown.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(
    runHostedHarnessTextTurn({
      ...input,
      agentDefinition: {
        agentId: `agent_${'a'.repeat(32)}`,
        revision: '1',
        digest: 'b'.repeat(64),
        model: { id: 'pinned' },
      },
    }),
  ).rejects.toBeInstanceOf(HostedModelUnavailableError);
  expect(mocks.shutdown).toHaveBeenCalledExactlyOnceWith({
    shutdownTelemetry: false,
    strictResourceCleanup: true,
  });
  expect(mocks.initialize).not.toHaveBeenCalled();
  expect(mocks.requests).toHaveLength(0);
});

it('keeps agent instructions ahead of refreshed project context', async () => {
  const mocks = config([{ type: LlmEventType.Finished }]);
  await runHostedHarnessTextTurn({
    ...input,
    agentInstructions: 'AGENT_SECTION',
    workspaceContext: { read: () => 'PROJECT_SECTION' },
  });
  expect(mocks.setUserMemory).toHaveBeenLastCalledWith(
    '# Agent instructions\n\nAGENT_SECTION\n\nPROJECT_SECTION',
  );
});

it('preserves pinned instruction sources when Todo changes after a tool batch', async () => {
  const mocks = config([]);
  const observed: string[] = [];
  const skills = new HostedSkillCatalog([
    { name: 'published', description: 'SKILL_SECTION', body: 'body' },
  ]);
  let todo = 'TODO_FIRST';
  let round = 0;
  const call = {
    callId: 'context-call',
    name: 'read_file',
    args: {},
    isClientInitiated: false,
    prompt_id: input.promptId,
  };
  mocks.getHistory.mockImplementation(() => [
    {
      role: 'model',
      parts:
        round === 1
          ? [{ functionCall: { name: call.name } }]
          : [{ text: 'done' }],
    },
  ]);
  mocks.sendMessageStream.mockImplementation(async function* () {
    observed.push(mocks.setUserMemory.mock.calls.at(-1)?.[0] ?? '');
    round++;
    if (round === 1) yield { type: LlmEventType.ToolCallRequest, value: call };
    else yield { type: LlmEventType.Content, value: 'done' };
    yield { type: LlmEventType.Finished };
  });
  const execute = vi.fn(async () => {
    todo = 'TODO_UPDATED';
    return [
      {
        functionResponse: {
          id: call.callId,
          name: call.name,
          response: { output: 'contents' },
        },
      },
    ];
  });
  await runHostedHarnessTextTurn({
    ...input,
    agentInstructions: 'AGENT_SECTION',
    extensionInstructions: 'EXTENSION_SECTION',
    skills,
    workspaceContext: { read: () => 'WORKSPACE_SECTION' },
    toolTurn: {
      declarations: async () => [{ name: call.name }],
      consumeResults: async () => undefined,
      execute,
      planModeInstructions: () => 'PLAN_SECTION',
      todoInstructions: async () => todo,
    },
  });
  expect(execute).toHaveBeenCalledOnce();
  expect(observed).toHaveLength(2);
  for (const [index, prompt] of observed.entries()) {
    let position = -1;
    for (const marker of [
      'AGENT_SECTION',
      'EXTENSION_SECTION',
      'SKILL_SECTION',
      'PLAN_SECTION',
      index === 0 ? 'TODO_FIRST' : 'TODO_UPDATED',
      'WORKSPACE_SECTION',
    ]) {
      const next = prompt.indexOf(marker);
      expect(next).toBeGreaterThan(position);
      position = next;
    }
  }
  expect(observed[1]).not.toContain('TODO_FIRST');
});

it('advertises only the published Skill catalog while keeping host Skill discovery disabled', async () => {
  const mocks = config([{ type: LlmEventType.Finished }]);
  await runHostedHarnessTextTurn({
    ...input,
    skills: new HostedSkillCatalog([
      { name: 'published', description: 'PUBLISHED_DESCRIPTION', body: 'BODY' },
    ]),
    workspaceContext: { read: () => 'PROJECT_SECTION' },
  });
  expect(mocks.initialize).toHaveBeenCalledWith(
    expect.objectContaining({ skipSkillManager: true }),
  );
  expect(mocks.setUserMemory).toHaveBeenLastCalledWith(
    expect.stringContaining('PUBLISHED_DESCRIPTION'),
  );
  expect(mocks.setUserMemory.mock.calls.at(-1)?.[0]).toContain(
    'PROJECT_SECTION',
  );
  expect(mocks.refreshSystemInstruction).toHaveBeenCalled();
});

it.each([undefined, 3])(
  'loads explicit Skills before the first model request and preserves the task and attachments (initial round: %s)',
  async (initialRound) => {
    const mocks = config([{ type: LlmEventType.Finished }]);
    const skills = new HostedSkillCatalog([
      { name: 'review', description: 'Review.', body: 'PINNED_REVIEW_BODY' },
      { name: 'testing', description: 'Test.', body: 'PINNED_TEST_BODY' },
    ]);
    const setModelRound = vi.fn();
    const execute = vi.fn(async (calls: ToolCallRequestInfo[]) => {
      expect(setModelRound).toHaveBeenLastCalledWith(initialRound ?? 0);
      return calls.map((call) => ({
        functionResponse: {
          id: call.callId,
          name: call.name,
          response: { output: skills.response(call.args) },
        },
      }));
    });
    const toolTurn = {
      execute,
      setModelRound,
      consumeResults: vi.fn(async () => undefined),
      declarations: vi.fn(async () => [skills.declaration()!]),
      setPromptHookRunner: vi.fn(),
    };
    const prompt = '/review /testing /review inspect the patch';
    const attachmentParts = [{ text: 'ATTACHMENT_CONTENT' }];
    await runHostedHarnessTextTurn({
      ...input,
      prompt,
      initialRound,
      attachmentParts,
      skills,
      toolTurn,
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0][0]).toMatchObject([
      { name: 'skill', args: { skill: 'review' }, isClientInitiated: true },
      { name: 'skill', args: { skill: 'testing' }, isClientInitiated: true },
    ]);
    expect(mocks.setHistory).toHaveBeenLastCalledWith([
      { role: 'user', parts: [{ text: prompt }, ...attachmentParts] },
      { role: 'model', parts: expect.any(Array) },
    ]);
    expect(JSON.stringify(mocks.requests[0])).toContain('PINNED_REVIEW_BODY');
    expect(JSON.stringify(mocks.requests[0])).toContain('PINNED_TEST_BODY');
    expect(mocks.sendOptions[0]).toMatchObject({
      type: SendMessageType.ToolResult,
    });
    expect(toolTurn.consumeResults).toHaveBeenCalledOnce();
  },
);

it('uses saved Skill results on continuation without loading the selection again', async () => {
  const mocks = config([{ type: LlmEventType.Finished }]);
  const result: Part[] = [
    {
      functionResponse: {
        id: 'saved',
        name: 'skill',
        response: { output: 'SAVED_BODY' },
      },
    },
  ];
  const toolTurn = {
    execute: vi.fn(),
    consumeResults: vi.fn(async () => undefined),
    declarations: vi.fn(async () => []),
    setPromptHookRunner: vi.fn(),
  };
  await runHostedHarnessTextTurn({
    ...input,
    prompt: '/review inspect the patch',
    skills: new HostedSkillCatalog([
      { name: 'review', description: 'Review.', body: 'NEW_BODY' },
    ]),
    toolTurn,
    resumeFromToolResults: result,
  });
  expect(toolTurn.execute).not.toHaveBeenCalled();
  expect(mocks.requests[0]).toEqual(result);
});

describe('createHostedLoopFireClassifier', () => {
  const initialize = vi.fn(async () => undefined);
  const refreshAuth = vi.fn(async () => undefined);
  beforeEach(() => {
    vi.clearAllMocks();
    state.config = {
      initialize,
      getModelsConfig: () => ({ getCurrentAuthType: () => 'test-auth' }),
      refreshAuth,
      shutdown: vi.fn(async () => undefined),
    } as unknown as typeof state.config;
  });
  afterEach(() => vi.restoreAllMocks());

  const fireInput = {
    delaySeconds: 0,
    prompt: '# Autonomous loop check\nthe guidance',
    reason: 'loop fire-time sentinel re-review',
  };

  it('classifies on the Session model (M6)', async () => {
    const classify = vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    const sessionModelConfig = { model: 'session-model' };
    const classifyFire = createHostedLoopFireClassifier({
      cwd: '/workspace',
      sessionId: input.sessionId,
      modelConfig: async () => sessionModelConfig as never,
    });
    const verdict = await classifyFire(fireInput);
    expect(verdict.allowed).toBe(true);
    expect(vi.mocked(loadCliConfig).mock.calls.at(-1)?.[9]).toMatchObject({
      modelConfiguration: sessionModelConfig,
    });
    expect(classify).toHaveBeenCalledOnce();
  });

  it('initializes and refreshes auth so the side query has a live model (D1)', async () => {
    vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    const classifyFire = createHostedLoopFireClassifier({
      cwd: '/workspace',
      sessionId: input.sessionId,
    });
    const verdict = await classifyFire(fireInput);
    expect(verdict.allowed).toBe(true);
    // loadCliConfig alone leaves no content generator; without initialize +
    // refreshAuth the side query always reports unavailable (the dead gate).
    expect(initialize).toHaveBeenCalledOnce();
    expect(refreshAuth).toHaveBeenCalledWith('test-auth', true);
  });

  it('pins the definition model when there is no modelConfig digest (R9-1)', async () => {
    const switchModel = vi.fn(async () => undefined);
    state.config['getAllConfiguredModels'] = () => [
      { id: 'definition-model', authType: 'test-auth', isRuntimeModel: false },
    ];
    state.config['switchModel'] = switchModel;
    vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    const classifyFire = createHostedLoopFireClassifier({
      cwd: '/workspace',
      sessionId: input.sessionId,
      model: { id: 'definition-model' },
    });
    const verdict = await classifyFire(fireInput);
    expect(verdict.allowed).toBe(true);
    // With no digest the fire must pin the definition model exactly like the
    // turn does; reverting the pin to undefined leaves switchModel uncalled.
    expect(switchModel).toHaveBeenCalledWith(
      'test-auth',
      'definition-model',
      expect.objectContaining({ requireCachedCredentials: true }),
    );
  });

  it('a classifier that cannot be built reports unavailable, not a denial (M12)', async () => {
    vi.mocked(loadCliConfig).mockRejectedValueOnce(new Error('config boom'));
    const classifyFire = createHostedLoopFireClassifier({
      cwd: '/workspace',
      sessionId: input.sessionId,
    });
    const verdict = await classifyFire(fireInput);
    expect(verdict.allowed).toBe(false);
    expect(verdict.unavailable).toBe(true);
  });

  it('logs the cause when the fire classifier cannot be built (N-3)', async () => {
    const log = vi
      .spyOn(stdioHelpers, 'writeStderrLineSafe')
      .mockImplementation(() => {});
    vi.mocked(loadCliConfig).mockRejectedValueOnce(new Error('config boom'));
    const classifyFire = createHostedLoopFireClassifier({
      cwd: '/workspace',
      sessionId: input.sessionId,
    });
    const verdict = await classifyFire(fireInput);
    expect(verdict.unavailable).toBe(true);
    // A persistent build/auth failure must be diagnosable, not silent (N-3).
    expect(log).toHaveBeenCalledWith(expect.stringContaining('config boom'));
  });

  it('forwards the classifier unavailable flag on the success path (M13)', async () => {
    vi.spyOn(classifier, 'classifyAction').mockResolvedValue({
      shouldBlock: false,
      unavailable: true,
      reason: '',
      model: 'classifier',
      stage: 'fast',
      durationMs: 1,
    });
    const classifyFire = createHostedLoopFireClassifier({
      cwd: '/workspace',
      sessionId: input.sessionId,
    });
    const verdict = await classifyFire(fireInput);
    expect(verdict.allowed).toBe(false);
    expect(verdict.unavailable).toBe(true);
  });
});

describe('Hosted model-round-only migration parity (#17248)', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([false, true])(
    'hands the route interaction span to the model call (unified loop: %s)',
    async (unified) => {
      const span = {} as Span;
      const active = vi
        .spyOn(sessionTracing, 'getActiveInteractionSpan')
        .mockImplementation((promptId) =>
          promptId === input.promptId ? span : undefined,
        );
      try {
        const model = config([
          { type: LlmEventType.Content, value: 'done' },
          { type: LlmEventType.Finished },
        ]);
        state.config['isUnifiedAgentLoopEnabled'] = () => unified;
        await runHostedHarnessTextTurn(input);
        expect(model.sendOptions).toEqual([
          expect.objectContaining({
            type: SendMessageType.UserQuery,
            interactionSpan: span,
          }),
        ]);
      } finally {
        active.mockRestore();
      }
    },
  );

  it('runs the shared round with the setting on and matches the legacy text round', async () => {
    const events = [
      { type: LlmEventType.Content, value: 'hello ' },
      { type: LlmEventType.Content, value: 'world' },
      { type: LlmEventType.Finished },
    ];
    const off = config(events);
    const offSpy = vi.spyOn(agentLoop, 'runModelRound');
    const offResult = await runHostedHarnessTextTurn(input);
    expect(offSpy).not.toHaveBeenCalled();
    offSpy.mockRestore();

    const on = config(events);
    const flag = vi.fn(() => true);
    state.config['isUnifiedAgentLoopEnabled'] = flag;
    const onSpy = vi.spyOn(agentLoop, 'runModelRound');
    const onResult = await runHostedHarnessTextTurn(input);
    expect(onSpy).toHaveBeenCalledTimes(1);
    expect(flag).toHaveBeenCalledWith('hosted');
    onSpy.mockRestore();

    expect(offResult.text).toBe('hello world');
    expect(onResult.text).toBe(offResult.text);
    expect(on.requests).toEqual(off.requests);
    expect(on.sendOptions).toEqual(off.sendOptions);
  });

  it('retracts the abandoned prefix on a non-continuation retry, as the legacy path', async () => {
    const events = [
      { type: LlmEventType.Content, value: 'orphan' },
      { type: LlmEventType.Retry },
      { type: LlmEventType.Content, value: 'final' },
      { type: LlmEventType.Finished },
    ];
    const off = config(events);
    const offResult = await runHostedHarnessTextTurn(input);
    const on = config(events);
    const flag = vi.fn(() => true);
    state.config['isUnifiedAgentLoopEnabled'] = flag;
    const onSpy = vi.spyOn(agentLoop, 'runModelRound');
    const onResult = await runHostedHarnessTextTurn(input);
    expect(onSpy).toHaveBeenCalledTimes(1);
    expect(flag).toHaveBeenCalledWith('hosted');
    onSpy.mockRestore();
    expect(offResult.text).toBe('final');
    expect(onResult.text).toBe(offResult.text);
    expect(on.requests).toEqual(off.requests);
  });

  it('keeps the published prefix on a continuation retry, as the legacy path', async () => {
    const events = [
      { type: LlmEventType.Content, value: 'keep' },
      { type: LlmEventType.Retry, isContinuation: true },
      { type: LlmEventType.Content, value: ' more' },
      { type: LlmEventType.Finished },
    ];
    const off = config(events);
    const offResult = await runHostedHarnessTextTurn(input);
    const on = config(events);
    const flag = vi.fn(() => true);
    state.config['isUnifiedAgentLoopEnabled'] = flag;
    const onSpy = vi.spyOn(agentLoop, 'runModelRound');
    const onResult = await runHostedHarnessTextTurn(input);
    expect(onSpy).toHaveBeenCalledTimes(1);
    expect(flag).toHaveBeenCalledWith('hosted');
    onSpy.mockRestore();
    expect(offResult.text).toBe('keep more');
    expect(onResult.text).toBe(offResult.text);
    expect(on.requests).toEqual(off.requests);
  });

  it('observes the durable-feed retraction on a non-continuation retry, as the legacy path', async () => {
    const events = [
      { type: LlmEventType.Content, value: 'orphan' },
      { type: LlmEventType.Retry },
      { type: LlmEventType.Content, value: 'final' },
      { type: LlmEventType.Finished },
    ];
    const offDeltas = {
      delta: vi.fn(),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    config(events);
    const offResult = await runHostedHarnessTextTurn({
      ...input,
      textDeltas: offDeltas,
    });
    const onDeltas = {
      delta: vi.fn(),
      flush: vi.fn(async () => undefined),
      retract: vi.fn(async () => undefined),
    };
    config(events);
    const flag = vi.fn(() => true);
    state.config['isUnifiedAgentLoopEnabled'] = flag;
    const onSpy = vi.spyOn(agentLoop, 'runModelRound');
    const onResult = await runHostedHarnessTextTurn({
      ...input,
      textDeltas: onDeltas,
    });
    expect(onSpy).toHaveBeenCalledTimes(1);
    expect(flag).toHaveBeenCalledWith('hosted');
    onSpy.mockRestore();
    expect(offResult.text).toBe('final');
    expect(onResult.text).toBe(offResult.text);
    expect(offDeltas.retract).toHaveBeenCalledTimes(1);
    expect(onDeltas.retract).toHaveBeenCalledTimes(1);
    expect(onDeltas.delta.mock.calls).toEqual(offDeltas.delta.mock.calls);
  });

  it('runs a prepared-recovery resume through the shared round, as the legacy path', async () => {
    const prepared = {
      request: { model: 'saved-model', config: {}, contents: [] },
    } as unknown as LlmPreparedRequest;
    const resumeModel = { round: 0, prepared } as HostedModelRequest;
    const replay = vi
      .spyOn(Turn.prototype, 'run')
      .mockImplementation(async function* () {
        yield { type: LlmEventType.Content, value: 'recovered' };
        yield {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: undefined },
        };
      });
    try {
      config([]);
      const offResult = await runHostedHarnessTextTurn({
        ...input,
        resumeModel,
      });
      const offReplayCalls = replay.mock.calls.length;

      config([]);
      const flag = vi.fn(() => true);
      state.config['isUnifiedAgentLoopEnabled'] = flag;
      const onSpy = vi.spyOn(agentLoop, 'runModelRound');
      const onResult = await runHostedHarnessTextTurn({
        ...input,
        resumeModel,
      });
      expect(onSpy).toHaveBeenCalledTimes(1);
      expect(flag).toHaveBeenCalledWith('hosted');
      onSpy.mockRestore();

      expect(offResult.text).toBe('recovered');
      expect(onResult.text).toBe(offResult.text);
      expect(replay.mock.calls.length).toBe(offReplayCalls * 2);
      // Both arms must replay the persisted prepared request, not build a fresh
      // one: same model, empty contents, the turn signal, and the saved request
      // as the fourth argument. Dropping or substituting it turns these red.
      expect(replay.mock.calls[1]).toEqual(replay.mock.calls[0]);
      expect(replay.mock.calls[0][0]).toBe('saved-model');
      expect(replay.mock.calls[0][1]).toEqual([]);
      expect(replay.mock.calls[0][2]).toBe(input.signal);
      expect(replay.mock.calls[0][3]).toBe(prepared);
    } finally {
      replay.mockRestore();
    }
  });
});

describe('Hosted Harness interaction span telemetry attributes', () => {
  beforeEach(() => vi.clearAllMocks());

  function recordingSpan() {
    const attrs: Record<string, unknown> = {};
    const span = {
      setAttribute: vi.fn((key: string, value: unknown) => {
        attrs[key] = value;
      }),
    } as unknown as Span;
    return { span, attrs };
  }

  it.each([false, true])(
    'populates model, user id, input/output messages, and forwards config to toolTurn (unified loop: %s)',
    async (unified) => {
      const { span, attrs } = recordingSpan();
      const active = vi
        .spyOn(sessionTracing, 'getActiveInteractionSpan')
        .mockImplementation((promptId) =>
          promptId === input.promptId ? span : undefined,
        );
      const sdkInit = vi
        .spyOn(telemetrySdk, 'isTelemetrySdkInitialized')
        .mockReturnValue(true);
      try {
        config([
          { type: LlmEventType.Content, value: 'hello ' },
          { type: LlmEventType.Content, value: 'world' },
          {
            type: LlmEventType.Finished,
            value: { reason: 'STOP', usageMetadata: undefined },
          },
        ]);
        state.config['isUnifiedAgentLoopEnabled'] = () => unified;
        state.config['getModel'] = () => 'qwen3.5-plus';
        state.config['getTelemetryUserId'] = () => 'user-42';
        state.config['getTelemetryIncludeSensitiveSpanAttributes'] = () => true;
        state.config['getTelemetrySensitiveSpanAttributeMaxLength'] = () =>
          4096;
        const setTelemetryConfig = vi.fn();
        const toolTurn = {
          execute: vi.fn(async () => []),
          consumeResults: vi.fn(async () => undefined),
          declarations: vi.fn(async () => []),
          setTelemetryConfig,
        };

        await runHostedHarnessTextTurn({ ...input, toolTurn });

        expect(setTelemetryConfig).toHaveBeenCalledWith(state.config);
        expect(attrs['qwen-code.model']).toBe('qwen3.5-plus');
        expect(attrs['gen_ai.user.id']).toBe('user-42');
        expect(JSON.parse(attrs['gen_ai.input.messages'] as string)).toEqual([
          {
            role: 'user',
            parts: [{ type: 'text', content: 'hello' }],
          },
        ]);
        expect(JSON.parse(attrs['gen_ai.output.messages'] as string)).toEqual([
          {
            role: 'assistant',
            parts: [{ type: 'text', content: 'hello world' }],
            finish_reason: 'stop',
          },
        ]);
      } finally {
        active.mockRestore();
        sdkInit.mockRestore();
      }
    },
  );

  it('omits input messages on tool-result resume and omits output when suppressed or without finish reason', async () => {
    const { span, attrs } = recordingSpan();
    const active = vi
      .spyOn(sessionTracing, 'getActiveInteractionSpan')
      .mockReturnValue(span);
    const sdkInit = vi
      .spyOn(telemetrySdk, 'isTelemetrySdkInitialized')
      .mockReturnValue(true);
    try {
      config([
        { type: LlmEventType.Content, value: 'resumed reply' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: undefined },
        },
      ]);
      state.config['getModel'] = () => 'qwen3.5-plus';
      state.config['getTelemetryIncludeSensitiveSpanAttributes'] = () => true;
      state.config['getTelemetrySensitiveSpanAttributeMaxLength'] = () => 4096;

      await runHostedHarnessTextTurn({
        ...input,
        resumeFromToolResults: [
          {
            functionResponse: {
              id: 'call-1',
              name: 'read_file',
              response: { output: 'ok' },
            },
          },
        ],
      });

      expect(attrs['qwen-code.model']).toBe('qwen3.5-plus');
      expect(attrs['gen_ai.input.messages']).toBeUndefined();
      expect(attrs['gen_ai.output.messages']).toBeUndefined();

      const suppressed = recordingSpan();
      active.mockReturnValue(suppressed.span);
      config([
        { type: LlmEventType.Content, value: 'hidden reply' },
        {
          type: LlmEventType.Finished,
          value: { reason: 'STOP', usageMetadata: undefined },
        },
      ]);
      state.config['getModel'] = () => 'qwen3.5-plus';
      state.config['getTelemetryIncludeSensitiveSpanAttributes'] = () => true;
      state.config['getTelemetrySensitiveSpanAttributeMaxLength'] = () => 4096;
      const hooks = hostedHooks([HookEventName.MessageDisplay]);
      hooks.fire.mockImplementation(async (event) =>
        event === HookEventName.MessageDisplay
          ? { suppressOutput: true }
          : undefined,
      );

      await runHostedHarnessTextTurn({ ...input, hooks: hooks.session });

      expect(
        JSON.parse(suppressed.attrs['gen_ai.input.messages'] as string),
      ).toEqual([
        {
          role: 'user',
          parts: [{ type: 'text', content: 'hello' }],
        },
      ]);
      expect(suppressed.attrs['gen_ai.output.messages']).toBeUndefined();
    } finally {
      active.mockRestore();
      sdkInit.mockRestore();
    }
  });

  it('resets finish reason on retry and reflects fallback model on completion', async () => {
    const { span, attrs } = recordingSpan();
    const active = vi
      .spyOn(sessionTracing, 'getActiveInteractionSpan')
      .mockReturnValue(span);
    const sdkInit = vi
      .spyOn(telemetrySdk, 'isTelemetrySdkInitialized')
      .mockReturnValue(true);
    try {
      // Retry without a new finish reason must not carry over an earlier reason.
      config([
        { type: LlmEventType.Content, value: 'partial' },
        {
          type: LlmEventType.Finished,
          value: { reason: 'MAX_TOKENS', usageMetadata: undefined },
        },
        { type: LlmEventType.Retry },
        { type: LlmEventType.Content, value: 'retried answer' },
        {
          type: LlmEventType.Finished,
          value: { reason: undefined, usageMetadata: undefined },
        },
      ]);
      state.config['getModel'] = () => 'primary-model';
      state.config['getTelemetryIncludeSensitiveSpanAttributes'] = () => true;
      state.config['getTelemetrySensitiveSpanAttributeMaxLength'] = () => 4096;

      await runHostedHarnessTextTurn(input);
      expect(attrs['gen_ai.output.messages']).toBeUndefined();

      let currentModel = 'primary-model';
      const fallback = recordingSpan();
      active.mockReturnValue(fallback.span);
      const model = config([]);
      model.sendMessageStream.mockImplementation(async function* () {
        yield { type: LlmEventType.Content, value: 'partial' };
        yield {
          type: LlmEventType.Finished,
          value: { reason: 'MAX_TOKENS', usageMetadata: undefined },
        };
        currentModel = 'fallback-model';
        yield { type: LlmEventType.ModelFallback, toModel: 'fallback-model' };
        yield { type: LlmEventType.Content, value: 'recovered answer' };
        yield {
          type: LlmEventType.Finished,
          value: { reason: 'STOP', usageMetadata: undefined },
        };
      });
      state.config['getModel'] = () => currentModel;
      state.config['getTelemetryIncludeSensitiveSpanAttributes'] = () => true;
      state.config['getTelemetrySensitiveSpanAttributeMaxLength'] = () => 4096;

      await runHostedHarnessTextTurn(input);

      expect(fallback.attrs['qwen-code.model']).toBe('fallback-model');
      expect(
        JSON.parse(fallback.attrs['gen_ai.output.messages'] as string),
      ).toEqual([
        {
          role: 'assistant',
          parts: [{ type: 'text', content: 'recovered answer' }],
          finish_reason: 'stop',
        },
      ]);
    } finally {
      active.mockRestore();
      sdkInit.mockRestore();
    }
  });
});
