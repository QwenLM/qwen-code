/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type {
  AssistantMessage,
  QueryEvent,
  QueryParams,
  SDKMessage,
  SDKPromptSuggestionMessage,
  Terminal,
} from '@qwen-code/core';
import type { PromptSuggestionFeatureConfig } from '../../../../../core/src/config-service/features/promptSuggestion.js';
import type { TryGeneratePromptSuggestionRequest } from '../../../../../core/src/services/promptSuggestionService.js';
import type {
  SessionQueryRunner,
  SessionQueryRunnerConfig,
} from './sessionQueryRunner.js';

const mockQuery = vi.hoisted(() =>
  vi.fn<(params: QueryParams) => AsyncGenerator<QueryEvent, Terminal>>(),
);

const promptSuggestionMocks = vi.hoisted(() => {
  const source = {
    current: {
      enabled: true,
      mode: 'legacy',
      forkEnabled: false,
    } as PromptSuggestionFeatureConfig,
    listeners: new Set<(config: PromptSuggestionFeatureConfig) => void>(),
  };
  const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
  return {
    source,
    unsubscribes,
    getConfig: vi.fn(() => ({ ...source.current })),
    capture:
      vi.fn<
        typeof import('@qwen-code/core').capturePromptSuggestionForkSource
      >(),
    subscribe: vi.fn(
      (listener: (config: PromptSuggestionFeatureConfig) => void) => {
        source.listeners.add(listener);
        const unsubscribe = vi.fn(() => {
          source.listeners.delete(listener);
        });
        unsubscribes.push(unsubscribe);
        return unsubscribe;
      },
    ),
    generate:
      vi.fn<
        (
          request: TryGeneratePromptSuggestionRequest,
        ) => Promise<SDKPromptSuggestionMessage | null>
      >(),
  };
});

vi.mock('@qwen-code/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/core')>()),
  getPromptSuggestionFeatureConfig: promptSuggestionMocks.getConfig,
  capturePromptSuggestionForkSource: promptSuggestionMocks.capture,
  subscribePromptSuggestionFeatureGate: promptSuggestionMocks.subscribe,
  tryGeneratePromptSuggestion: promptSuggestionMocks.generate,
}));

vi.mock('../../../../../core/src/core/agent-loop.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  query: mockQuery,
}));

let core: typeof import('@qwen-code/core');
let conversions: typeof import('../../../../../core/src/protocol/transcript/conversions.js');
let cloneUsage: typeof import('../../../../../core/src/protocol/provider/empty-usage.js').cloneUsage;
let modelResolution: typeof import('../../../../../core/src/test-utils/model-resolution.js');
let SessionQueryRunnerCtor: typeof SessionQueryRunner;

beforeAll(async () => {
  // test-setup 已经加载 core；重载后 runner 才会绑定到脚本化的 query。
  vi.resetModules();
  // Load the Core mock first to avoid binding its consumer to unmocked exports.
  const pkg = await import('@qwen-code/core');
  const [messages, usage, resolution] = await Promise.all([
    import('../../../../../core/src/protocol/transcript/conversions.js'),
    import('../../../../../core/src/protocol/provider/empty-usage.js'),
    import('../../../../../core/src/test-utils/model-resolution.js'),
  ]);
  const runner = await import('./sessionQueryRunner.js');
  core = pkg;
  conversions = messages;
  cloneUsage = usage.cloneUsage;
  modelResolution = resolution;
  SessionQueryRunnerCtor = runner.SessionQueryRunner;
});

beforeEach(() => {
  mockQuery.mockReset();
  promptSuggestionMocks.source.current = {
    enabled: true,
    mode: 'legacy',
    forkEnabled: false,
  };
  promptSuggestionMocks.source.listeners.clear();
  promptSuggestionMocks.unsubscribes.length = 0;
  promptSuggestionMocks.getConfig.mockClear();
  promptSuggestionMocks.subscribe.mockClear();
  promptSuggestionMocks.generate.mockReset();
  promptSuggestionMocks.capture.mockReset();
  promptSuggestionMocks.generate.mockResolvedValue(null);
});

afterEach(() => vi.unstubAllEnvs());

const MODEL_KEY = 'test-model';

function createRunnerConfig(
  overrides: Partial<SessionQueryRunnerConfig> = {},
): SessionQueryRunnerConfig {
  const sessionId = overrides.sessionId ?? 'task-notification-session';
  return {
    sessionId,
    promptSurface: 'sdk',
    customSystemPrompt: 'task notification test',
    defaultModel: MODEL_KEY,
    permissionMode: 'acceptEdits',
    config: {
      getSessionId: () => sessionId,
      noteGoalHumanInput: vi.fn(),
      storage: {
        getProjectTempDir: () => os.tmpdir(),
        getPlansDir: () => os.tmpdir(),
      },
      getPermissionMode: () => 'acceptEdits',
      getModel: () => MODEL_KEY,
      getBusinessType: () => undefined,
      getBusinessModelKey: () => undefined,
      getModelProviderManager: () => ({
        getModel: async () => modelResolution.testProviderModel(MODEL_KEY),
      }),
      getReasoningEffort: () => undefined,
      getCliReasoningEffort: () => undefined,
      getSkillManager: () => ({ getModelVisibleSkills: () => [] }),
      getToolRegistry: () => ({ hasToolEnabled: () => false }),
      getToolExecutor: () => undefined,
      ...modelResolution.testRequestConfig(),
      getSkillListingMaxDescChars: () => 80,
      getSkillListingBudgetFraction: () => 0.1,
      getSkillVisibilityOverrides: () => undefined,
      getMemoryContextManager: () => undefined,
      getFileHistoryManager: () => undefined,
      isWorkflowsEnabled: () => false,
      getWorkflowKeywordTriggerEnabled: () => false,
      isUltracodeActive: () => false,
      isTasksEnabled: () => false,
      getSessionPersistence: () => false,
      getProjectRoot: () => os.tmpdir(),
      getTargetDir: () => os.tmpdir(),
      getWorkingDir: () => os.tmpdir(),
      onSkillChange: vi.fn().mockReturnValue(() => undefined),
      registerForkContextAccessors: vi.fn(),
      registerSessionRuntimeBinding: vi.fn(),
    } as unknown as SessionQueryRunnerConfig['config'],
    hookCoordinator: {
      fireBefore: vi.fn().mockResolvedValue(null),
      fireAfter: vi.fn().mockResolvedValue(null),
      fireStopFailure: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
    },
    toolRegistryFactory: {
      create: vi.fn().mockReturnValue({
        getSchema: () => [],
      }),
    },
    sessionStateStoreFactory: (sessionId, { persist }) =>
      new core.SessionStateStore({
        projectRoot: os.tmpdir(),
        sessionId,
        configHomeDir: path.join(
          os.tmpdir(),
          `qwen-task-notification-${process.pid}`,
        ),
        keyProvider: { getMasterKey: async () => Buffer.alloc(32, 7) },
        persist,
      }),
    ...overrides,
  };
}

function makeAssistant(id: string, text: string): AssistantMessage {
  return conversions.createAssistantMessage({
    messageId: id,
    model: MODEL_KEY,
    blocks: [{ type: 'text', text }],
  });
}

function makeTerminal(): Terminal {
  return {
    reason: 'end_turn',
    numTurns: 2,
    usage: cloneUsage(),
    durationMs: 1,
  };
}

describe('SessionQueryRunner background notifications', () => {
  it('projects notification input and follow-up output after a completed turn', async () => {
    mockQuery.mockImplementation(async function* () {
      yield makeAssistant('response', 'Background task finished');
      return makeTerminal();
    });
    const runner = new SessionQueryRunnerCtor(createRunnerConfig());
    try {
      const first: SDKMessage[] = [];
      for await (const frame of runner.submitMessage('Start background task', {
        promptSuggestions: false,
      })) first.push(frame);
      expect(first.at(-1)).toMatchObject({ type: 'result', subtype: 'success' });
      for (const status of ['<status>completed</status>', '']) {
        const frames: SDKMessage[] = [];
        for await (const frame of runner.submitMessage(
          `<task-notification><task-id>task-1</task-id><output-file></output-file>${status}<summary>Done</summary></task-notification>`,
          {
            commandMode: 'task-notification',
            isMeta: true,
            promptSuggestions: false,
          },
        )) frames.push(frame);
        expect(frames.find((frame) => frame.type === 'user')).toMatchObject({
          isSynthetic: true,
          origin: { kind: 'task-notification' },
        });
        expect(frames.some((frame) => frame.type === 'assistant')).toBe(true);
        expect(frames.at(-1)).toMatchObject({
          type: 'result',
          origin: { kind: 'task-notification' },
        });
        expect(frames.some((frame) =>
          frame.type === 'system' && frame.subtype === 'task_notification',
        )).toBe(status !== '');
      }
    } finally {
      runner.dispose();
    }
  });

  it.each([
    undefined,
    { kind: 'human' as const },
    {
      kind: 'task-notification' as const,
      taskType: 'local_bash' as const,
      producer: 'session-task' as const,
    },
  ])(
    'does not duplicate or promote non-projected notification XML to a task event (origin=%j)',
    async (origin) => {
      mockQuery.mockImplementation(async function* () {
        yield makeAssistant('response', 'Received text');
        return makeTerminal();
      });
      const runner = new SessionQueryRunnerCtor(createRunnerConfig());
      try {
        const frames: SDKMessage[] = [];
        for await (const frame of runner.submitMessage(
          '<task-notification><task-id>pasted</task-id><output-file></output-file><status>completed</status><summary>User text</summary></task-notification>',
          { origin, promptSuggestions: false },
        )) frames.push(frame);
        expect(frames.some((frame) =>
          frame.type === 'system' && frame.subtype === 'task_notification',
        )).toBe(false);
      } finally {
        runner.dispose();
      }
    },
  );

  it('unpacks batched local_bash task-notifications into separate user messages in a single model query', async () => {
    mockQuery.mockImplementation(async function* () {
      yield makeAssistant('batched-response', 'Both commands finished');
      return makeTerminal();
    });
    const runner = new SessionQueryRunnerCtor(createRunnerConfig());
    try {
      const frames: SDKMessage[] = [];
      for await (const frame of runner.submitMessage(
        [
          {
            type: 'text',
            text: '<task-notification><task-id>b1</task-id><output-file>/tmp/b1.output</output-file><status>completed</status><summary>First done</summary></task-notification>',
          },
          {
            type: 'text',
            text: '<task-notification><task-id>b2</task-id><output-file>/tmp/b2.output</output-file><status>completed</status><summary>Second done</summary></task-notification>',
          },
        ],
        {
          commandMode: 'task-notification',
          isMeta: true,
          origin: {
            kind: 'task-notification',
            taskType: 'local_bash',
            producer: 'session-task',
          },
          promptSuggestions: false,
        },
      )) {
        frames.push(frame);
      }

      expect(mockQuery).toHaveBeenCalledOnce();
      const userFrames = frames.filter((frame) => frame.type === 'user');
      expect(userFrames).toHaveLength(2);
      expect(
        frames.some(
          (frame) =>
            frame.type === 'system' && frame.subtype === 'task_notification',
        ),
      ).toBe(false);
    } finally {
      runner.dispose();
    }
  });
});

describe('SessionQueryRunner SDK prompt suggestion delivery', () => {
  function makeSuggestion(): SDKPromptSuggestionMessage {
    return {
      type: 'prompt_suggestion',
      suggestion: 'Run the targeted tests',
      uuid: 'suggestion-uuid',
      session_id: 'task-notification-session',
    };
  }

  function setFeatureConfig(
    config: PromptSuggestionFeatureConfig,
    notify = true,
  ): void {
    promptSuggestionMocks.source.current = config;
    if (notify) {
      for (const listener of promptSuggestionMocks.source.listeners) {
        listener(config);
      }
    }
  }

  function expectSubscriptionCleaned(): void {
    expect(promptSuggestionMocks.subscribe).toHaveBeenCalledOnce();
    expect(promptSuggestionMocks.unsubscribes).toHaveLength(1);
    expect(promptSuggestionMocks.unsubscribes[0]).toHaveBeenCalledOnce();
    expect(promptSuggestionMocks.source.listeners.size).toBe(0);
  }

  async function runSuggestionTurn(
    check: (turn: {
      frames: SDKMessage[];
      result: SDKMessage;
      runner: SessionQueryRunner;
      stream: ReturnType<SessionQueryRunner['submitMessage']>;
      readFrame: () => Promise<SDKMessage>;
      finish: () => Promise<SDKMessage>;
      flushCount: () => number;
    }) => Promise<void>,
    terminal: Terminal = makeTerminal(),
    promptSuggestionAppend?: string,
  ): Promise<void> {
    vi.stubEnv(core.ENV_EMIT_SESSION_STATE_EVENTS, 'true');
    mockQuery.mockImplementation(async function* (options) {
      options.onCacheSafeSnapshot?.({
        modelResolution: modelResolution.testModelResolution(MODEL_KEY),
        model: MODEL_KEY,
        forkContextMessages: [],
        toolSchemas: [],
      });
      yield {
        type: 'stream_event',
        event: {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Main answer' },
        },
      };
      yield makeAssistant('main-response', 'Main answer');
      return terminal;
    });
    const runnerConfig = createRunnerConfig();
    const runner = new SessionQueryRunnerCtor(runnerConfig);
    const flush = vi.spyOn(
      runner as unknown as { flushSessionUsageState: () => Promise<void> },
      'flushSessionUsageState',
    );
    const stream = runner.submitMessage('Complete the main task', {
      promptSuggestions: true,
      promptSuggestionAppend,
    });
    const frames: SDKMessage[] = [];
    const readFrame = async (): Promise<SDKMessage> => {
      const next = await stream.next();
      if (next.done) throw new Error('Expected another SDK frame');
      frames.push(next.value);
      return next.value;
    };
    try {
      let result = await readFrame();
      while (result.type !== 'result') result = await readFrame();
      expect(result).toMatchObject({
        type: 'result',
        subtype: 'success',
        result: 'Main answer',
        num_turns: 2,
      });
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: 'system',
          subtype: 'session_state_changed',
          state: 'running',
        }),
      );
      expect(mockQuery).toHaveBeenCalledOnce();
      expect(promptSuggestionMocks.generate).not.toHaveBeenCalled();
      expect(promptSuggestionMocks.subscribe).not.toHaveBeenCalled();
      expect(flush).toHaveBeenCalledOnce();

      const finish = async (): Promise<SDKMessage> => {
        const idle = await readFrame();
        expect(idle).toMatchObject({
          type: 'system',
          subtype: 'session_state_changed',
          state: 'idle',
        });
        // Cleanup and the supplementary flush must happen before idle delivery.
        expectSubscriptionCleaned();
        expect(flush).toHaveBeenCalledTimes(2);
        expect(await stream.next()).toEqual({ done: true, value: undefined });
        expect(frames.filter((frame) => frame.type === 'result')).toEqual([
          result,
        ]);
        expect(mockQuery).toHaveBeenCalledOnce();
        expect(promptSuggestionMocks.generate).toHaveBeenCalledOnce();
        expect(promptSuggestionMocks.generate).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: runnerConfig.sessionId,
            signal: expect.any(AbortSignal),
          }),
        );
        return idle;
      };
      await check({
        frames,
        result,
        runner,
        stream,
        readFrame,
        finish,
        flushCount: () => flush.mock.calls.length,
      });
    } finally {
      try {
        await stream.return(undefined);
      } finally {
        runner.dispose();
        flush.mockRestore();
      }
    }
  }

  it.each([undefined, 'Suggest a next step.', ''])(
    'passes a recommendation append of %j with CLI attribution',
    async (promptSuggestionAppend) => {
      vi.stubEnv(core.ENV_AGENT_SDK_ENTRYPOINT, undefined);
      setFeatureConfig({ enabled: true, mode: 'shared', forkEnabled: false });
      await runSuggestionTurn(
        async ({ finish }) => {
          await finish();
          expect(promptSuggestionMocks.generate).toHaveBeenCalledWith(
            expect.objectContaining({
              businessInfo: expect.objectContaining({ product: 'cli' }),
              promptSuggestionAppend,
            }),
          );
        },
        makeTerminal(),
        promptSuggestionAppend,
      );
    },
  );

  it.each([
    { refresh: 'tools', phase: 'before generation' },
    { refresh: 'system prompt', phase: 'before generation' },
    { refresh: 'tools', phase: 'during generation' },
    { refresh: 'system prompt', phase: 'during generation' },
  ])(
    'delivers the captured fork after refreshing $refresh $phase',
    async ({ refresh, phase }) => {
      setFeatureConfig({ enabled: true, mode: 'shared', forkEnabled: true });
      const candidate = makeSuggestion();
      promptSuggestionMocks.capture.mockImplementation((config) => ({
        config,
        snapshot: {} as NonNullable<
          ReturnType<typeof promptSuggestionMocks.capture>
        >['snapshot'],
      }));
      await runSuggestionTurn(async ({ runner, readFrame, finish }) => {
        const refreshContext = () =>
          runner.refreshRuntimeContext({
            refreshTools: refresh === 'tools',
            refreshSystemPrompt: refresh === 'system prompt',
          });
        expect(promptSuggestionMocks.capture).toHaveBeenCalledOnce();
        const source = promptSuggestionMocks.capture.mock.results[0].value;
        promptSuggestionMocks.generate.mockImplementation(
          async ({ forkSource }) => {
            expect(forkSource).toBe(source);
            if (phase === 'during generation') refreshContext();
            return candidate;
          },
        );
        if (phase === 'before generation') refreshContext();
        expect(await readFrame()).toEqual(candidate);
        await finish();
      });
    },
  );

  it.each([
    'unchanged conversation',
    'history replacement',
    'new user input',
    'turn cancellation',
  ])(
    'delivers a completed suggestion only for an unchanged conversation (%s)',
    async (change) => {
      setFeatureConfig({ enabled: true, mode: 'shared', forkEnabled: true });
      promptSuggestionMocks.capture.mockImplementation((config) => ({
        config,
        snapshot: {} as NonNullable<
          ReturnType<typeof promptSuggestionMocks.capture>
        >['snapshot'],
      }));
      await runSuggestionTurn(async ({ runner, frames, readFrame, finish }) => {
        const source = promptSuggestionMocks.capture.mock.results[0].value;
        expect(source).toBeDefined();
        promptSuggestionMocks.generate.mockImplementation(
          async ({ forkSource }) => {
            expect(forkSource).toBe(source);
            if (change === 'history replacement')
              runner.replaceMessages([...runner.getMessages()]);
            if (change === 'new user input') runner.cancelPromptSuggestion();
            if (change === 'turn cancellation') runner.abort();
            return makeSuggestion();
          },
        );
        if (change === 'unchanged conversation')
          expect(await readFrame()).toEqual(makeSuggestion());
        await finish();
        expect(frames.some((frame) => frame.type === 'prompt_suggestion')).toBe(
          change === 'unchanged conversation',
        );
      });
    },
  );

  it.each([
    { mode: 'legacy', forkEnabled: false },
    { mode: 'legacy', forkEnabled: true },
    { mode: 'shared', forkEnabled: false },
    { mode: 'shared', forkEnabled: true },
  ] as const)(
    'skips fork capture after hook_stopped in $mode with forkEnabled=$forkEnabled',
    async ({ mode, forkEnabled }) => {
      setFeatureConfig({ enabled: true, mode, forkEnabled });
      const candidate = makeSuggestion();
      promptSuggestionMocks.generate.mockResolvedValueOnce(candidate);
      await runSuggestionTurn(
        async ({ frames, readFrame, finish }) => {
          expect(promptSuggestionMocks.capture).not.toHaveBeenCalled();
          if (!forkEnabled) expect(await readFrame()).toEqual(candidate);
          await finish();
          expect(
            promptSuggestionMocks.generate.mock.calls[0][0].forkSource,
          ).toBeUndefined();
          expect(
            frames.filter((frame) => frame.type === 'prompt_suggestion'),
          ).toEqual(forkEnabled ? [] : [candidate]);
        },
        { ...makeTerminal(), terminalDetail: 'hook_stopped' },
      );
    },
  );

  it('delivers result → suggestion → idle and retains its subscription through yield', async () => {
    const candidate = makeSuggestion();
    promptSuggestionMocks.generate.mockImplementation(() =>
      Promise.resolve(candidate),
    );
    await runSuggestionTurn(
      async ({ frames, result, readFrame, finish, flushCount }) => {
        expect(await readFrame()).toEqual(candidate);
        expect(promptSuggestionMocks.source.listeners.size).toBe(1);
        expect(promptSuggestionMocks.unsubscribes[0]).not.toHaveBeenCalled();
        expect(promptSuggestionMocks.getConfig).toHaveBeenCalledTimes(2);
        expect(
          promptSuggestionMocks.generate.mock.calls[0][0].signal?.aborted,
        ).toBe(false);
        expect(flushCount()).toBe(1);
        const idle = await finish();
        expect(frames.slice(frames.indexOf(result))).toEqual([
          result,
          candidate,
          idle,
        ]);
      },
    );
  });

  it.each([
    {
      name: 'QCS disables suggestions',
      changes: [{ enabled: false, mode: 'legacy', forkEnabled: false }],
      notify: true,
    },
    {
      name: 'QCS switches legacy to shared',
      changes: [{ enabled: true, mode: 'shared', forkEnabled: false }],
      notify: true,
    },
    {
      name: 'QCS switches away from legacy and back',
      changes: [
        { enabled: true, mode: 'shared', forkEnabled: false },
        { enabled: true, mode: 'legacy', forkEnabled: false },
      ],
      notify: true,
    },
    {
      name: 'only fork enrollment changes',
      changes: [{ enabled: true, mode: 'legacy', forkEnabled: true }],
      notify: true,
    },
    {
      name: 'only fork enrollment changes without notifying subscribers',
      changes: [{ enabled: true, mode: 'legacy', forkEnabled: true }],
      notify: false,
    },
    {
      name: 'mode changes without notifying subscribers',
      changes: [{ enabled: true, mode: 'shared', forkEnabled: false }],
      notify: false,
    },
    {
      name: 'enabled changes without notifying subscribers',
      changes: [{ enabled: false, mode: 'legacy', forkEnabled: false }],
      notify: false,
    },
  ] satisfies Array<{
    name: string;
    changes: PromptSuggestionFeatureConfig[];
    notify: boolean;
  }>)(
    'does not deliver an already resolved suggestion when $name',
    async ({ changes, notify }) => {
      const candidate = makeSuggestion();
      let listenerCountInDeliveryWindow: number | undefined;
      let abortedBeforeChange: boolean | undefined;
      promptSuggestionMocks.generate.mockImplementation((request) => {
        // The configuration changes after Core settles but before SDK delivery.
        const completed = Promise.resolve(candidate);
        queueMicrotask(() => {
          listenerCountInDeliveryWindow =
            promptSuggestionMocks.source.listeners.size;
          abortedBeforeChange = request.signal?.aborted;
          for (const config of changes) setFeatureConfig(config, notify);
        });
        return completed;
      });
      await runSuggestionTurn(async ({ frames, result, finish }) => {
        const idle = await finish();
        expect(frames.slice(frames.indexOf(result))).toEqual([result, idle]);
        expect(frames.some((frame) => frame.type === 'prompt_suggestion')).toBe(
          false,
        );
        expect(listenerCountInDeliveryWindow).toBe(1);
        expect(abortedBeforeChange).toBe(false);
        expect(
          promptSuggestionMocks.generate.mock.calls[0][0].signal?.aborted,
        ).toBe(notify);
        expect(promptSuggestionMocks.getConfig).toHaveBeenCalledTimes(2);
        expect(promptSuggestionMocks.source.current).toEqual(changes.at(-1));
      });
    },
  );

  it('cleans up and flushes usage before idle when generation returns null', async () => {
    await runSuggestionTurn(async ({ frames, result, finish }) => {
      const idle = await finish();
      expect(frames.slice(frames.indexOf(result))).toEqual([result, idle]);
    });
  });

  it('unsubscribes and flushes when the consumer closes at the suggestion yield', async () => {
    const candidate = makeSuggestion();
    promptSuggestionMocks.generate.mockImplementation(() =>
      Promise.resolve(candidate),
    );
    await runSuggestionTurn(
      async ({ frames, result, stream, readFrame, flushCount }) => {
        expect(await readFrame()).toEqual(candidate);
        expect(promptSuggestionMocks.source.listeners.size).toBe(1);
        expect(flushCount()).toBe(1);
        expect(await stream.return(undefined)).toEqual({
          done: true,
          value: undefined,
        });
        expectSubscriptionCleaned();
        expect(flushCount()).toBe(2);
        expect(frames.slice(frames.indexOf(result))).toEqual([
          result,
          candidate,
        ]);
      },
    );
  });
});

describe('SessionQueryRunner request model requirements', () => {
  it.each([
    { options: {}, expected: undefined },
    { options: { model: 'one-off' }, expected: { key: 'one-off' } },
    {
      options: { reasoningEffort: 'low' as const },
      expected: { key: undefined, config: { reasoning: { effort: 'low' } } },
    },
    {
      options: {
        thinkingBudget: 0,
        maxOutputTokens: 321,
        contextWindow: 128000,
      },
      expected: {
        key: undefined,
        config: {
          reasoning: { thinking: { type: 'disabled' } },
          context: { maxOutputTokens: 321, contextWindow: 128000 },
        },
      },
    },
  ])(
    'forwards only the current request requirements: $options',
    async ({ options, expected }) => {
      mockQuery.mockImplementation(async function* () {
        yield makeAssistant('response', 'OK');
        return makeTerminal();
      });
      const runner = new SessionQueryRunnerCtor(createRunnerConfig());
      try {
        const frames: SDKMessage[] = [];
        for await (const frame of runner.submitMessage('Hello', {
          promptSuggestions: false,
          ...options,
        }))
          frames.push(frame);
        expect(frames.at(-1)).toMatchObject({
          type: 'result',
          subtype: 'success',
        });
        expect(mockQuery).toHaveBeenCalledOnce();
        const params = mockQuery.mock.calls[0]![0];
        expect(params).not.toHaveProperty('modelOverride');
        const override = params.querySelection;
        if (expected === undefined) expect(override).toBeUndefined();
        else expect(override).toMatchObject(expected);
      } finally {
        runner.dispose();
      }
    },
  );
});
