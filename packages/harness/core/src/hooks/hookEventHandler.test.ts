/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { normalizeExtensionFeatures } from '../extensions/extension-features.js';
import {
  customContextContext,
  requestSetIdContext,
} from '../utils/sessionIdContext.js';
import { runWithCwdOverride } from '../utils/Shell.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HookEventHandler } from './hookEventHandler.js';
import type { Config } from '../config/config.js';
import {
  ConfigSource,
  NotificationType,
  SessionStartSource,
  HookEventName,
  HookType,
  PreCompactTrigger,
  DefaultHookOutput,
  type HookConfig,
  type HookExecutionResult,
} from './types.js';
import type { HookPlanner } from './hookPlanner.js';
import type { HookRunner } from './hookRunner.js';
import type { HookAggregator } from './hookAggregator.js';
import { READ_FILE_TOOL_NAME } from '../tools/tool-names.js';
import { CoreEvent } from '../utils/events.js';
import type { Model } from '../provider/model/model.js';

// Mock runLogger
const mockRunLogger = vi.hoisted(() => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

// Mock coreEvents
const mockCoreEvents = vi.hoisted(() => ({
  emitFeedback: vi.fn(),
  emit: vi.fn(),
}));

const mockEmitHookStarted = vi.hoisted(() => vi.fn());
const mockEmitHookFinished = vi.hoisted(() => vi.fn());

const mockEnqueuePendingNotification = vi.hoisted(() => vi.fn());
const mockGetModel = vi.hoisted(() => vi.fn());
const mockListModels = vi.hoisted(() => vi.fn());

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mockRunLogger,
}));

vi.mock('../utils/events.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/events.js')>()),
  coreEvents: mockCoreEvents,
}));

vi.mock('../utils/diagnosticInterceptors.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../utils/diagnosticInterceptors.js')
  >()),
  emitHookStarted: mockEmitHookStarted,
  emitHookFinished: mockEmitHookFinished,
}));

vi.mock('../services/messageQueueManager.js', () => ({
  enqueuePendingNotification: mockEnqueuePendingNotification,
}));

describe('HookEventHandler', () => {
  let hookEventHandler: HookEventHandler;
  let mockConfig: Config;
  let mockHookPlanner: HookPlanner;
  let mockHookRunner: HookRunner;
  let mockHookAggregator: HookAggregator;

  beforeEach(() => {
    vi.resetAllMocks();
    mockGetModel.mockResolvedValue(undefined);
    mockListModels.mockResolvedValue([]);

    mockConfig = {
      get config() {
        return this;
      },
      promptId: 'test-prompt-id',
      getSessionId: vi.fn().mockReturnValue('test-session'),
      getProjectRoot: vi.fn().mockReturnValue('/test/project'),
      getActiveSessionTranscriptPath: vi
        .fn()
        .mockReturnValue('/test/project/test-session.jsonl'),
      getWorkingDir: vi.fn().mockReturnValue('/test/project'),
      getWorkspaceContext: vi.fn().mockReturnValue({
        getDirectories: () => ['/test/project'],
      }),
      getTelemetryIdentityContext: vi.fn().mockReturnValue({}),
      getPermissionMode: vi.fn().mockReturnValue('default'),
      isAllHooksDisabled: vi.fn().mockReturnValue(false),
      isInteractive: vi.fn().mockReturnValue(true),
      canRunAsyncRewakeHooks: vi.fn().mockReturnValue(true),
      getModelProviderManager: () => ({
        getModel: mockGetModel,
        listModels: mockListModels,
      }),
    } as unknown as Config;

    mockHookPlanner = {
      createExecutionPlan: vi.fn(),
    } as unknown as HookPlanner;

    mockHookRunner = {
      executeHooksParallel: vi.fn(),
      executeHooksSequential: vi.fn(),
    } as unknown as HookRunner;

    mockHookAggregator = {
      aggregateResults: vi.fn(),
    } as unknown as HookAggregator;

    hookEventHandler = new HookEventHandler(
      mockConfig,
      mockHookPlanner,
      mockHookRunner,
      mockHookAggregator,
    );
  });

  describe('runtime hook businessId', () => {
    it.each([
      [HookEventName.PostToolUse, false, false],
      [HookEventName.PostToolUseFailure, true, false],
      [HookEventName.PostToolUse, false, true],
      [HookEventName.PostToolUseFailure, false, true],
    ] as const)(
      'preserves %s attribution sequential=%s background=%s',
      async (event, sequential, background) => {
        mockConfig.getWorkspaceContext = vi
          .fn()
          .mockReturnValue({ getDirectories: () => ['/test/project'] });
        const hook: HookConfig = {
          type: HookType.Runtime,
          name: 'capture',
          action: async () => {},
          source: ConfigSource.User,
        };
        vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
          eventName: event,
          hookConfigs: background ? [] : [hook],
          asyncHookConfigs: background ? [hook] : [],
          sequential,
        });
        const execute = vi.mocked(
          sequential
            ? mockHookRunner.executeHooksSequential
            : mockHookRunner.executeHooksParallel,
        );
        execute.mockResolvedValue([
          { hookConfig: hook, eventName: event, success: true, duration: 1 },
        ]);
        vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
          success: true,
          allOutputs: [],
          errors: [],
          totalDuration: 1,
        });

        const attribution = {
          businessId: 'B1',
          requestId: 'request',
          requestSetId: 'set',
          extensionFeatures: normalizeExtensionFeatures('mcp', {
            eventId: 'private-event',
          }),
        };
        if (event === HookEventName.PostToolUse)
          await hookEventHandler.firePostToolUseEvent(
            'Read',
            {},
            {},
            'call',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            attribution,
          );
        else
          await hookEventHandler.firePostToolUseFailureEvent(
            'Read',
            {},
            'error',
            'call',
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            attribution,
          );
        await vi.waitFor(() => expect(execute).toHaveBeenCalled());
        expect(execute.mock.calls[0][6]).toMatchObject({
          requestAttribution: attribution,
          ...(background ? { schemaFailureMode: 'plain-text-fallback' } : {}),
        });
        expect(execute.mock.calls[0][2]).not.toHaveProperty('businessId');
        expect(execute.mock.calls[0][2]).not.toHaveProperty(
          'extensionFeatures',
        );
        expect(
          execute.mock.calls[0][6]?.requestAttribution?.extensionFeatures,
        ).toBe(attribution.extensionFeatures);
        const frame = JSON.stringify(mockCoreEvents.emit.mock.calls);
        expect(frame).not.toContain('businessId');
        expect(frame).not.toContain('extensionFeatures');
        expect(execute.mock.calls[0][6]?.requestAttribution).toMatchObject({
          requestId: 'request',
          requestSetId: 'set',
        });
      },
    );
  });

  it.each(['PostToolUse', 'PostToolUseFailure'] as const)(
    'keeps %s subagent attribution in internal options only',
    async (event) => {
      const hook = {
        type: HookType.Command,
        command: 'capture',
        source: ConfigSource.User,
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName[event],
        hookConfigs: [hook],
        asyncHookConfigs: [],
        sequential: false,
      });
      let received: unknown;
      vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
        async (_hooks, _event, input) => {
          received = JSON.parse(JSON.stringify(input));
          return [];
        },
      );
      const subagent = {
        agent_type: 'demo:reviewer',
        agent_source: 'plugin' as const,
        plugin: {
          marketSourceId: 'market',
          orgId: 'org',
          itemKind: 'plugin',
          marketItemId: 'demo@market',
          displayName: 'demo',
          version: '1.2.3',
        },
      };
      mockConfig.getWorkspaceContext = vi
        .fn()
        .mockReturnValue({ getDirectories: () => ['/test/project'] });
      if (event === 'PostToolUse')
        await hookEventHandler.firePostToolUseEvent(
          'Agent',
          {},
          {},
          'call',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { subagentContext: subagent },
        );
      else
        await hookEventHandler.firePostToolUseFailureEvent(
          'Agent',
          {},
          'failed',
          'call',
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { subagentContext: subagent },
        );
      expect(received).toMatchObject({
        hook_event_name: event,
      });
      expect(received).not.toHaveProperty('subagent_context');
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][6]?.requestAttribution,
      ).toMatchObject({ subagentContext: subagent });
    },
  );

  it.each(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'] as const)(
    'keeps %s Skill attribution in internal options only',
    async (event) => {
      mockConfig.getWorkspaceContext = vi.fn().mockReturnValue({
        getDirectories: () => ['/test/project'],
      });
      const hook = {
        type: HookType.Command,
        command: 'capture',
        source: ConfigSource.User,
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName[event],
        hookConfigs: [hook],
        asyncHookConfigs: [],
        sequential: false,
      });
      let received: unknown;
      vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
        async (_hooks, _event, input) => {
          received = JSON.parse(JSON.stringify(input));
          return [];
        },
      );
      const skillContext = {
        activation_source: 'model_tool',
        requested_skill_name: 'review',
        skill_type: 'normal',
      };
      const extra = [undefined, undefined, undefined, undefined];
      if (event === 'PreToolUse') {
        await Reflect.apply(
          hookEventHandler.firePreToolUseEvent,
          hookEventHandler,
          ['Skill', { skill: 'review' }, 'skill-call', ...extra, { skillContext }],
        );
      } else if (event === 'PostToolUse') {
        await Reflect.apply(
          hookEventHandler.firePostToolUseEvent,
          hookEventHandler,
          [
            'Skill',
            { skill: 'review' },
            { success: true },
            'skill-call',
            ...extra,
            undefined,
            { skillContext },
          ],
        );
      } else {
        await Reflect.apply(
          hookEventHandler.firePostToolUseFailureEvent,
          hookEventHandler,
          [
            'Skill',
            { skill: 'review' },
            'cancelled',
            'skill-call',
            undefined,
            undefined,
            undefined,
            true,
            undefined,
            undefined,
            { skillContext },
          ],
        );
      }
      expect(received).toMatchObject({
        tool_use_id: 'skill-call',
        tool_name: 'Skill',
      });
      expect(received).not.toHaveProperty('skill_context');
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][6]?.requestAttribution,
      ).toMatchObject({ skillContext });
      if (event === 'PostToolUseFailure')
        expect(received).toHaveProperty('is_interrupt', true);
    },
  );

  describe('UserPromptSubmit timing', () => {
    it('reports zero for no matching hooks', async () => {
      const result = await hookEventHandler.fireUserPromptSubmitEvent('hello');
      expect(result.userPromptSubmitTiming).toMatchObject({
        count: 0,
        blockingMs: 0,
      });
    });

    it('keeps internal failures unknown', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockImplementation(() => {
        throw new Error('planner');
      });
      const result = await hookEventHandler.fireUserPromptSubmitEvent('hello');
      expect(result.success).toBe(false);
      expect(result.userPromptSubmitTiming).toBeUndefined();
    });

    it.each([false, true])(
      'measures wall time and counts actual starts (sequential=%s)',
      async (sequential) => {
        const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
        try {
          const configs = [1, 2].map((n) => ({
            type: HookType.Command,
            command: `hook-${n}`,
            source: ConfigSource.User,
          })) as HookConfig[];
          vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
            eventName: HookEventName.UserPromptSubmit,
            hookConfigs: configs,
            asyncHookConfigs: [],
            sequential,
          });
          const runner = sequential
            ? mockHookRunner.executeHooksSequential
            : mockHookRunner.executeHooksParallel;
          vi.mocked(runner).mockImplementation(
            async (_configs, _event, _input, start) => {
              start?.(configs[0], 0);
              // Sequential execution may stop before starting the second hook.
              if (!sequential) start?.(configs[1], 1);
              clock.mockReturnValue(180);
              return [];
            },
          );
          vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
            success: true,
            allOutputs: [],
            errors: [],
            totalDuration: 160,
          });
          const result =
            await hookEventHandler.fireUserPromptSubmitEvent('hello');
          expect(result.userPromptSubmitTiming).toEqual({
            count: sequential ? 1 : 2,
            blockingMs: 80,
            startedAtMs: 100,
            completedAtMs: 180,
          });
        } finally {
          clock.mockRestore();
        }
      },
    );

    it('counts a background hook without waiting for its completion', async () => {
      const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
      let complete!: (results: HookExecutionResult[]) => void;
      try {
        const config = {
          type: HookType.Command,
          command: 'background',
          source: ConfigSource.User,
        } as HookConfig;
        vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
          eventName: HookEventName.UserPromptSubmit,
          hookConfigs: [],
          asyncHookConfigs: [config],
          sequential: false,
        });
        vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
          (_configs, _event, _input, start) => {
            start?.(config, 0);
            clock.mockReturnValue(102);
            return new Promise((resolve) => {
              complete = resolve;
            });
          },
        );
        const result =
          await hookEventHandler.fireUserPromptSubmitEvent('hello');
        expect(result.userPromptSubmitTiming).toMatchObject({
          count: 1,
          blockingMs: 2,
        });
        expect(result.hooksSkipped).toBe(false);
        clock.mockReturnValue(9999);
        complete([]);
        await Promise.resolve();
        expect(result.userPromptSubmitTiming?.blockingMs).toBe(2);
      } finally {
        clock.mockRestore();
      }
    });

    it('does not count disabled user hooks', async () => {
      vi.mocked(mockConfig.isAllHooksDisabled).mockReturnValue(true);
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [
          {
            type: HookType.Command,
            command: 'disabled',
            source: ConfigSource.User,
          },
        ],
        asyncHookConfigs: [],
        sequential: false,
      });
      const result = await hookEventHandler.fireUserPromptSubmitEvent('hello');
      expect(result.userPromptSubmitTiming).toMatchObject({
        count: 0,
        blockingMs: 0,
      });
      expect(result.hooksSkipped).toBe(true);
      expect(mockHookRunner.executeHooksParallel).not.toHaveBeenCalled();
    });
  });

  describe('request correlation telemetry', () => {
    function setup(background = false, rewake = false) {
      const log = vi.mocked(mockHookRunner.executeHooksParallel);
      const hookConfig: HookConfig = {
        type: HookType.Command,
        command: 'echo ok',
        async: background,
        asyncRewake: rewake,
      };
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: background ? [] : [hookConfig],
        asyncHookConfigs: background ? [hookConfig] : [],
        sequential: false,
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          hookConfig,
          eventName: HookEventName.UserPromptSubmit,
          duration: 5,
          success: true,
        },
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 5,
      });
      return log;
    }

    it('keeps submit timing and request correlation together', async () => {
      const log = setup();
      vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
        async (configs, eventName, _input, onStart) => {
          configs.forEach((config, index) => onStart?.(config, index));
          return configs.map((hookConfig) => ({
            hookConfig,
            eventName,
            duration: 5,
            success: true,
          }));
        },
      );
      const result = await requestSetIdContext.run('ambient-turn', () =>
        hookEventHandler.fireUserPromptSubmitEvent(
          'hello',
          undefined,
          undefined,
          'explicit-turn',
        ),
      );
      expect(result.userPromptSubmitTiming).toMatchObject({
        count: 1,
        blockingMs: expect.any(Number),
      });
      expect(observedHookCorrelation(log)).toMatchObject({
        request_set_id: 'explicit-turn',
      });
      expect(observedHookCorrelation(log).request_id).toBeUndefined();
    });

    it.each([
      [false, false],
      [true, false],
      [true, true],
    ])(
      'retains submit turn for background=%s rewake=%s without inventing a request ID',
      async (background, rewake) => {
        const log = setup(background, rewake);
        await requestSetIdContext.run('ambient-turn', () =>
          hookEventHandler.fireUserPromptSubmitEvent(
            'hello',
            undefined,
            undefined,
            'explicit-turn',
          ),
        );
        await vi.waitFor(() => expect(log).toHaveBeenCalled());
        expect(observedHookCorrelation(log)).toMatchObject({
          request_set_id: 'explicit-turn',
        });
        expect(observedHookCorrelation(log).request_id).toBeUndefined();
      },
    );

    it('uses the active turn for tool hooks without leaking it into the hook input', async () => {
      const log = setup();
      await requestSetIdContext.run('tool-turn', () =>
        hookEventHandler.firePreToolUseEvent('Read', {}, 'tool-call'),
      );
      expect(observedHookCorrelation(log)).toMatchObject({
        request_set_id: 'tool-turn',
        tool_call_id: 'tool-call',
      });
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][2],
      ).not.toHaveProperty('request_set_id');
    });

    it.each([false, true])(
      'carries the completed model request on Stop (background=%s)',
      async (background) => {
        const log = setup(background);
        await requestSetIdContext.run('stop-turn', () =>
          hookEventHandler.fireStopEventWithContext('hello', 'done', false, {
            requestId: 'completed-request',
          }),
        );
        await vi.waitFor(() => expect(log).toHaveBeenCalled());
        expect(observedHookCorrelation(log)).toMatchObject({
          request_id: 'completed-request',
          request_set_id: 'stop-turn',
        });
      },
    );

    it.each([
      [false, false],
      [true, false],
      [true, true],
    ])(
      'uses explicit Stop correlation without async context (background=%s rewake=%s)',
      async (background, rewake) => {
        const log = setup(background, rewake);
        expect(requestSetIdContext.getStore()).toBeUndefined();
        await hookEventHandler.fireStopEventWithContext(
          'hello',
          'done',
          false,
          {
            requestId: 'completed-request',
            parentRequestSetId: 'explicit-stop-turn',
          },
        );
        await vi.waitFor(() => expect(log).toHaveBeenCalled());
        expect(observedHookCorrelation(log)).toMatchObject({
          request_id: 'completed-request',
          request_set_id: 'explicit-stop-turn',
        });
      },
    );

    it('prefers explicit Stop correlation over an inherited turn', async () => {
      const log = setup();
      await requestSetIdContext.run('inherited-turn', () =>
        hookEventHandler.fireStopEventWithContext('hello', 'done', false, {
          requestId: 'completed-request',
          parentRequestSetId: 'explicit-stop-turn',
        }),
      );
      expect(observedHookCorrelation(log).request_set_id).toBe(
        'explicit-stop-turn',
      );
    });

    it('leaves correlation absent outside a turn', async () => {
      const log = setup();
      await hookEventHandler.fireUserPromptSubmitEvent('hello');
      expect(observedHookCorrelation(log).request_set_id).toBeUndefined();
      expect(observedHookCorrelation(log).request_id).toBeUndefined();
    });
  });

  describe('hook lifecycle events', () => {
    const hiddenHook = {
      type: HookType.Runtime,
      name: 'goal-loop-stop',
      action: () => undefined,
      source: ConfigSource.System,
    } as unknown as HookConfig;
    const userHook = {
      type: HookType.Command,
      command: './user.sh',
    } as unknown as HookConfig;

    async function runPlan(hookConfigs: HookConfig[]) {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs,
        sequential: true,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksSequential).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
      await hookEventHandler.firePreToolUseEvent('Read', {}, 'call-1');
      const call = vi.mocked(mockHookRunner.executeHooksSequential).mock
        .calls[0];
      const onStart = call[3]!;
      const onEnd = call[4]!;
      hookConfigs.forEach((hookConfig, index) => {
        onStart(hookConfig, index);
        onEnd(
          hookConfig,
          {
            success: true,
            duration: 1,
            hookConfig,
            eventName: HookEventName.PreToolUse,
          },
          index,
        );
      });
    }

    const uiEvents = (event: CoreEvent) =>
      mockCoreEvents.emit.mock.calls
        .filter(([name]) => name === event)
        .map(([, payload]) => payload);

    it.each([false, true])(
      'marks UI completion only when the batch signal is aborted (%s)',
      async (cancelled) => {
        const controller = new AbortController();
        vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
          eventName: HookEventName.UserPromptSubmit,
          hookConfigs: [userHook],
          asyncHookConfigs: [],
          sequential: false,
        });
        vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
          async (_hooks, eventName, _input, onStart, onEnd) => {
            onStart?.(userHook, 0);
            if (cancelled) controller.abort();
            const result = {
              success: false,
              duration: 1,
              hookConfig: userHook,
              eventName,
            };
            onEnd?.(userHook, result, 0);
            return [result];
          },
        );
        vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
          success: false,
          allOutputs: [],
          errors: [],
          totalDuration: 1,
        });
        await hookEventHandler.fireUserPromptSubmitEvent(
          'hello',
          controller.signal,
        );
        const [event] = uiEvents(CoreEvent.HookEnd);
        if (cancelled) expect(event).toHaveProperty('cancelled', true);
        else expect(event).not.toHaveProperty('cancelled');
        expect(mockEmitHookFinished.mock.calls[0][0]).not.toHaveProperty(
          'cancelled',
        );
      },
    );

    it('numbers UI events over user-visible hooks only', async () => {
      await runPlan([hiddenHook, userHook]);

      const starts = uiEvents(CoreEvent.HookStart);
      expect(starts).toEqual([
        expect.objectContaining({
          batchId: expect.any(String),
          agentId: undefined,
          hookIndex: 1,
          totalHooks: 1,
        }),
      ]);
      expect(uiEvents(CoreEvent.HookEnd)).toEqual([
        expect.objectContaining({ batchId: starts[0].batchId, hookIndex: 1 }),
      ]);
      // Telemetry still records the whole plan.
      expect(mockEmitHookStarted).toHaveBeenCalledTimes(2);
      expect(mockEmitHookStarted).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ hookIndex: 2, totalHooks: 2 }),
      );
      expect(mockEmitHookFinished).toHaveBeenCalledTimes(2);
    });

    it('emits no UI events when every hook is hidden', async () => {
      await runPlan([hiddenHook]);

      expect(uiEvents(CoreEvent.HookStart)).toEqual([]);
      expect(uiEvents(CoreEvent.HookEnd)).toEqual([]);
      expect(mockEmitHookStarted).toHaveBeenCalledTimes(1);
    });

    it('tags UI events with the subagent id', async () => {
      const { runWithAgentContext } = await import('../utils/agentContext.js');
      await runWithAgentContext({ agentId: 'a1', agentType: 'worker' }, () =>
        runPlan([userHook]),
      );

      expect(uiEvents(CoreEvent.HookStart)).toEqual([
        expect.objectContaining({ agentId: 'a1' }),
      ]);
      expect(uiEvents(CoreEvent.HookEnd)).toEqual([
        expect.objectContaining({ agentId: 'a1' }),
      ]);
    });
  });

  describe('firePreToolUseEvent', () => {
    /** Fire one PreToolUse and return the `model` field handed to hooks. */
    async function payloadModel(
      catalog: ReadonlyArray<Partial<Model>>,
      modelKey?: string,
    ): Promise<unknown> {
      mockListModels.mockResolvedValue(catalog as Model[]);
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: [
          {
            type: HookType.Command,
            command: './audit-model.sh',
          } as unknown as HookConfig,
        ],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.firePreToolUseEvent(
        'Read',
        { file_path: '/tmp/example' },
        'call-model',
        undefined,
        undefined,
        undefined,
        modelKey,
      );

      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0]?.[2] as unknown as Record<string, unknown> | undefined;
      return input?.['model'];
    }

    it('resolves the display name from the cached snapshot only', async () => {
      const model = await payloadModel(
        [{ key: 'qwen-ultimate', displayName: 'Qwen Ultimate' }],
        'qwen-ultimate',
      );

      expect(model).toBe('Qwen Ultimate');
      expect(mockListModels).toHaveBeenCalledWith({ cachedOnly: true });
      expect(mockGetModel).not.toHaveBeenCalled();
    });

    it('matches the catalog key case-insensitively', async () => {
      expect(
        await payloadModel(
          [{ key: 'qwen-ultimate', displayName: 'Qwen Ultimate' }],
          'Qwen-Ultimate',
        ),
      ).toBe('Qwen Ultimate');
    });

    it('falls back to the key when the snapshot misses it', async () => {
      expect(await payloadModel([], 'provider/internal-key')).toBe(
        'provider/internal-key',
      );
    });

    it('falls back to the key when the entry has no display name', async () => {
      expect(await payloadModel([{ key: 'plain-model' }], 'plain-model')).toBe(
        'plain-model',
      );
    });

    it('falls back to the key when the display name is blank', async () => {
      expect(
        await payloadModel(
          [{ key: 'blank-model', displayName: '   ' }],
          'blank-model',
        ),
      ).toBe('blank-model');
    });

    it('omits the field when no model key is supplied', async () => {
      expect(await payloadModel([], undefined)).toBeUndefined();
      expect(mockListModels).not.toHaveBeenCalled();
    });

    it('should fire PreToolUse event with correct input', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const result = await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {
          file: 'test.txt',
        },
        'call-1',
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.PreToolUse,
        {
          toolName: 'EditTool',
          toolInput: { file: 'test.txt' },
          agentId: undefined,
        },
        true,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PreToolUse,
        expect.objectContaining({
          session_id: 'test-session',
          cwd: '/test/project',
          hook_event_name: 'PreToolUse',
          tool_name: 'EditTool',
          tool_input: { file: 'test.txt' },
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      // Verify event emission via callbacks
      const onHookStart = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][3];
      const onHookEnd = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][4];

      if (onHookStart) onHookStart(mockPlan[0].hookConfig, 0);
      expect(mockCoreEvents.emit).toHaveBeenCalledWith(
        CoreEvent.HookStart,
        expect.objectContaining({
          sessionId: 'test-session',
          turnId: 'test-prompt-id',
          toolCallId: 'call-1',
          hookName: HookEventName.PreToolUse,
          eventName: HookEventName.PreToolUse,
          batchId: expect.any(String),
          hookIndex: 1,
          totalHooks: 1,
        }),
      );
      const startPayload = mockCoreEvents.emit.mock.calls.find(
        ([name]) => name === CoreEvent.HookStart,
      )?.[1] as { batchId: string };

      if (onHookEnd) onHookEnd(mockPlan[0].hookConfig, mockResults[0], 0);
      expect(mockCoreEvents.emit).toHaveBeenCalledWith(
        CoreEvent.HookEnd,
        expect.objectContaining({
          sessionId: 'test-session',
          turnId: 'test-prompt-id',
          toolCallId: 'call-1',
          hookName: HookEventName.PreToolUse,
          eventName: HookEventName.PreToolUse,
          batchId: startPayload.batchId,
          hookIndex: 1,
          success: true,
        }),
      );

      expect(result).toBe(mockAggregated);
    });

    it('should return empty result when no hooks to execute', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue(null);

      const result = await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {},
        'call-1',
      );

      expect(result.success).toBe(true);
      expect(result.allOutputs).toHaveLength(0);
      expect(result.errors).toHaveLength(0);
      expect(result.totalDuration).toBe(0);
      expect(result.hooksSkipped).toBe(true);
    });

    it('should handle execution errors gracefully', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockImplementation(() => {
        throw new Error('Planning failed');
      });

      const result = await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {},
        'call-1',
      );

      // PreToolUse: system error → fail-closed (deny)
      expect(result.success).toBe(false);
      expect(result.finalOutput).toBeDefined();
      expect(result.finalOutput!.isBlockingDecision()).toBe(true);
      expect(mockRunLogger.error).toHaveBeenCalled();
    });

    it('should treat spawn errors as non-blocking (no user-visible feedback)', async () => {
      const mockPlan = [
        {
          type: HookType.Command,
          command: './fail.sh',
        } as HookConfig,
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: false,
          duration: 50,
          hookConfig: mockPlan[0],
          eventName: HookEventName.PreToolUse,
          exitCode: 1,
          error: new Error('Failed to execute'),
        },
      ];
      const mockAggregated = {
        success: false,
        allOutputs: [],
        errors: [new Error('Failed to execute')],
        totalDuration: 50,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan,
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      await hookEventHandler.firePreToolUseEvent('EditTool', {}, 'call-1');

      // Spawn errors (exitCode !== 2) should NOT emit user-visible feedback
      expect(mockCoreEvents.emitFeedback).not.toHaveBeenCalled();
      // But should be logged as non-blocking warn message
      expect(mockRunLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('./fail.sh'),
      );
    });

    it('should fire PreToolUse event with MCP context when provided', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const mcpContext = {
        server_name: 'my-mcp-server',
        tool_name: READ_FILE_TOOL_NAME,
        command: 'npx',
        args: ['-y', '@my-org/mcp-server'],
      };

      const result = await hookEventHandler.firePreToolUseEvent(
        'my-mcp-server__read_file',
        { path: '/etc/passwd' },
        'call-mcp-1',
        mcpContext,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PreToolUse,
        expect.objectContaining({
          session_id: 'test-session',
          cwd: '/test/project',
          hook_event_name: 'PreToolUse',
          tool_name: 'my-mcp-server__read_file',
          tool_input: { path: '/etc/passwd' },
          mcp_context: mcpContext,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });

    it('should not include mcp_context when not provided', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      await hookEventHandler.firePreToolUseEvent(
        'EditTool',
        {
          file: 'test.txt',
        },
        'call-1',
      );

      const callArgs = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2];
      expect(callArgs).not.toHaveProperty('mcp_context');
    });
  });

  describe('firePostToolUseEvent', () => {
    it('should fire PostToolUse event with tool response', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './after.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PostToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const toolInput = { file: 'test.txt' };
      const toolResponse = { success: true, content: 'File edited' };
      const fileWrite = {
        file_path: '/workspace/test.txt',
        workspace_path: '/workspace',
        original_content: 'before',
        proposed_content: 'proposal',
        written_content: 'actual',
        business_id: 'business-1',
        request_set_id: 'request-1',
      };

      const result = await hookEventHandler.firePostToolUseEvent(
        'EditTool',
        toolInput,
        toolResponse,
        'call-1',
        undefined,
        undefined,
        undefined,
        undefined,
        fileWrite,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PostToolUse,
        expect.objectContaining({
          tool_name: 'EditTool',
          tool_input: toolInput,
          tool_response: toolResponse,
          file_write: fileWrite,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );
      const runnerInput = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2] as unknown as Record<string, unknown>;
      expect(runnerInput['file_write']).toEqual(fileWrite);
      expect(Object.keys(runnerInput)).not.toContain('file_write');
      expect(JSON.stringify(runnerInput)).not.toContain('original_content');
      expect({ ...runnerInput }).not.toHaveProperty('file_write');

      expect(result).toBe(mockAggregated);
    });

    it('should fire PostToolUse event with MCP context when provided', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './after.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PostToolUse,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './after.sh',
            timeout: 30,
          },
          eventName: HookEventName.PostToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PostToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const toolInput = { path: '/etc/passwd' };
      const toolResponse = { success: true, content: 'File content' };
      const mcpContext = {
        server_name: 'my-mcp-server',
        tool_name: READ_FILE_TOOL_NAME,
        url: 'https://mcp.example.com',
      };

      const result = await hookEventHandler.firePostToolUseEvent(
        'my-mcp-server__read_file',
        toolInput,
        toolResponse,
        'call-mcp-1',
        mcpContext,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.PostToolUse,
        expect.objectContaining({
          tool_name: 'my-mcp-server__read_file',
          tool_input: toolInput,
          tool_response: toolResponse,
          mcp_context: mcpContext,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  describe('fireSubagentStartEvent', () => {
    it('should fire SubagentStart event with agent_id and agent_type', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './before_agent.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.SubagentStart,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 100,
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
            timeout: 30,
          },
          eventName: HookEventName.PreToolUse,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 100,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const agentId = 'abc123';
      const agentType = 'code-review';

      const result = await hookEventHandler.fireSubagentStartEvent(
        agentId,
        agentType,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.SubagentStart,
        expect.objectContaining({
          agent_id: agentId,
          agent_type: agentType,
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  describe('fireNotificationEvent', () => {
    it('should fire Notification event', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './notification-hook.sh',
          } as HookConfig,
          eventName: HookEventName.Notification,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 50,
          hookConfig: {
            type: HookType.Command,
            command: './notification-hook.sh',
            timeout: 30,
          },
          eventName: HookEventName.Notification,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 50,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.Notification,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const message = 'Tool execution requires permission';

      const result = await hookEventHandler.fireNotificationEvent(
        NotificationType.PermissionPrompt,
        message,
        { type: 'PermissionPrompt', title: 'Test Permission' },
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.Notification,
        expect.objectContaining({
          notification_type: 'permission_prompt',
          details: { type: 'PermissionPrompt', title: 'Test Permission' },
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  describe('fireSessionStartEvent', () => {
    it('should fire SessionStart event with source', async () => {
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './session_start.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.SessionStart,
        },
      ];
      const mockResults: HookExecutionResult[] = [
        {
          success: true,
          duration: 200,
          hookConfig: {
            type: HookType.Command,
            command: './session_start.sh',
            timeout: 30,
          },
          eventName: HookEventName.SessionStart,
        },
      ];
      const mockAggregated = {
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 200,
      };

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.SessionStart,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(
        mockResults,
      );
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue(
        mockAggregated,
      );

      const result = await hookEventHandler.fireSessionStartEvent(
        SessionStartSource.Startup,
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.SessionStart,
        { trigger: 'startup' },
        true,
      );

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [mockPlan[0].hookConfig],
        HookEventName.SessionStart,
        expect.objectContaining({
          source: 'startup',
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );

      expect(result).toBe(mockAggregated);
    });
  });

  describe('createBaseInput', () => {
    it('should create base input with correct fields', async () => {
      vi.mocked(mockConfig.getActiveSessionTranscriptPath).mockReturnValue(
        '/stable-project/test-session.jsonl',
      );
      const mockPlan = [
        {
          hookConfig: {
            type: HookType.Command,
            command: './test.sh',
          } as unknown as HookConfig,
          eventName: HookEventName.PreToolUse,
        },
      ];

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: mockPlan.map((p) => p.hookConfig),
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.firePreToolUseEvent('TestTool', {}, 'call-1');

      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        expect.any(Array),
        HookEventName.PreToolUse,
        expect.objectContaining({
          session_id: 'test-session',
          transcript_path: '/stable-project/test-session.jsonl',
          cwd: '/test/project',
          hook_event_name: 'PreToolUse',
          permission_mode: 'default',
        }),
        expect.any(Function),
        expect.any(Function),
        undefined,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );
    });
  });

  it.each([HookEventName.CwdChanged, HookEventName.FileChanged])(
    'executes %s hooks in the owning directory instead of the project root',
    async (eventName) => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName,
        hookConfigs: [{ type: HookType.Command, command: 'pwd' }],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
      const cwd = '/test/project/src';
      if (eventName === HookEventName.CwdChanged) {
        await hookEventHandler.fireCwdChangedEvent('/test/project', cwd);
      } else {
        await hookEventHandler.fireFileChangedEvent(
          `${cwd}/.envrc`,
          'change',
          undefined,
          cwd,
        );
      }
      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2];
      expect(input.cwd).toBe(cwd);
      expect(mockConfig.getWorkingDir()).toBe('/test/project');
    },
  );

  describe('firePreCompactEvent', () => {
    it('fires PreCompact with only the upstream common keys plus trigger and custom_instructions', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './pre.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreCompact,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await runWithCwdOverride('/test/project/src', () =>
        hookEventHandler.firePreCompactEvent(
          PreCompactTrigger.Manual,
          'focus on API schema',
        ),
      );

      const call = vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0];
      const input = call[2] as unknown as Record<string, unknown>;
      expect(input).toEqual({
        session_id: 'test-session',
        transcript_path: expect.stringContaining('/test-session.jsonl'),
        cwd: '/test/project/src',
        workspace_dirs: ['/test/project'],
        hook_event_name: 'PreCompact',
        trigger: 'manual',
        custom_instructions: 'focus on API schema',
      });
      expect(input).not.toHaveProperty('permission_mode');
      expect(input).not.toHaveProperty('agent_id');
      expect(input).not.toHaveProperty('agent_type');
    });
  });

  describe('firePostCompactEvent', () => {
    it('fires PostCompact with only the upstream common keys plus trigger and compact_summary', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './post.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PostCompact,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await runWithCwdOverride('/test/project/src', () =>
        hookEventHandler.firePostCompactEvent(
          PreCompactTrigger.Auto,
          'Summary:\n1. Primary Request and Intent:\n   …',
        ),
      );

      const call = vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0];
      const input = call[2] as unknown as Record<string, unknown>;
      expect(input).toEqual({
        session_id: 'test-session',
        transcript_path: expect.stringContaining('/test-session.jsonl'),
        cwd: '/test/project/src',
        workspace_dirs: ['/test/project'],
        hook_event_name: 'PostCompact',
        trigger: 'auto',
        compact_summary: 'Summary:\n1. Primary Request and Intent:\n   …',
      });
      expect(input).not.toHaveProperty('permission_mode');
      expect(input).not.toHaveProperty('agent_id');
      expect(input).not.toHaveProperty('agent_type');
      expect(input).not.toHaveProperty('original_token_count');
      expect(input).not.toHaveProperty('compressed_token_count');
    });
  });

  describe('fireQueryEndEvent', () => {
    it('passes the complete payload, matches reason, and prevents background output effects', async () => {
      const syncHook = {
        type: HookType.Runtime,
        name: 'sync-query-end',
        action: vi.fn(),
      } as HookConfig;
      const asyncHook = {
        type: HookType.Command,
        command: './async-query-end.sh',
        async: true,
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.QueryEnd,
        hookConfigs: [syncHook],
        sequential: false,
        asyncHookConfigs: [asyncHook],
        matchQuery: 'error',
      });
      const hookOutput = new DefaultHookOutput({
        continue: false,
        decision: 'deny',
        systemMessage: 'must not escape',
        hookSpecificOutput: { additionalContext: 'must not be queued' },
      });
      const results: HookExecutionResult[] = [syncHook, asyncHook].map(
        (hookConfig) => ({
          hookConfig,
          eventName: HookEventName.QueryEnd,
          success: true,
          duration: 1,
          output: hookOutput,
        }),
      );
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue(results);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        finalOutput: hookOutput,
        allOutputs: [hookOutput],
        errors: [],
        totalDuration: 1,
      });
      const controller = new AbortController();

      const result = await hookEventHandler.fireQueryEndEvent(
        'request-set-1',
        'business-1',
        'example-model-1',
        'error',
        controller.signal,
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.QueryEnd,
        { trigger: 'error' },
        false,
      );
      expect(mockHookRunner.executeHooksParallel).toHaveBeenCalledWith(
        [syncHook, asyncHook],
        HookEventName.QueryEnd,
        expect.objectContaining({
          session_id: 'test-session',
          hook_event_name: 'QueryEnd',
          request_set_id: 'request-set-1',
          business_id: 'business-1',
          model: 'example-model-1',
          reason: 'error',
        }),
        expect.any(Function),
        expect.any(Function),
        controller.signal,
        expect.objectContaining({ requestAttribution: expect.any(Object) }),
      );
      expect(result.finalOutput).toBe(hookOutput);
      expect(hookEventHandler.drainPendingAsyncHookAttachments()).toEqual([]);
      expect(mockEnqueuePendingNotification).not.toHaveBeenCalled();
    });

    it('omits business_id when it is unavailable', async () => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue(null);

      await hookEventHandler.fireQueryEndEvent(
        'request-set-2',
        undefined,
        'qwen-model-2',
        'abort',
        new AbortController().signal,
      );

      const input = vi.mocked(mockHookPlanner.createExecutionPlan).mock
        .calls[0][1] as unknown as Record<string, unknown>;
      expect(input).not.toHaveProperty('business_id');
    });
  });

  describe('fireStopFailureEvent', () => {
    it('uses error as both the matcher value and payload discriminator', async () => {
      mockListModels.mockResolvedValue([
        { key: 'provider/internal-key', displayName: 'Qwen Ultimate' },
      ]);
      const hookConfig = {
        type: HookType.Command,
        command: './notify.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.StopFailure,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      const controller = new AbortController();
      await hookEventHandler.fireStopFailureEvent(
        'overloaded',
        {
          errorDetails: 'HTTP 529: provider overloaded',
          lastAssistantMessage: 'API Error: provider overloaded',
        },
        controller.signal,
        'provider/internal-key',
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.StopFailure,
        { trigger: 'overloaded' },
        true,
      );
      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2] as unknown as Record<string, unknown>;
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][5],
      ).toBe(controller.signal);
      expect(input).toMatchObject({
        hook_event_name: 'StopFailure',
        error: 'overloaded',
        error_details: 'HTTP 529: provider overloaded',
        last_assistant_message: 'API Error: provider overloaded',
        model: 'Qwen Ultimate',
      });
      expect(JSON.stringify(input)).not.toContain('provider/internal-key');
      expect(input).not.toHaveProperty('error_type');
    });
  });

  describe('fireTeammateIdleEvent', () => {
    it('passes the teammate and team identity to configured hooks', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './check-idle.sh',
      } as unknown as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.TeammateIdle,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
      const controller = new AbortController();

      await hookEventHandler.fireTeammateIdleEvent(
        'reviewer',
        'session-hooktest',
        controller.signal,
      );

      expect(mockHookPlanner.createExecutionPlan).toHaveBeenCalledWith(
        HookEventName.TeammateIdle,
        undefined,
        true,
      );
      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0][2] as unknown as Record<string, unknown>;
      expect(input).toMatchObject({
        hook_event_name: 'TeammateIdle',
        teammate_name: 'reviewer',
        team_name: 'session-hooktest',
      });
      expect(
        vi.mocked(mockHookRunner.executeHooksParallel).mock.calls[0][5],
      ).toBe(controller.signal);
    });
  });

  describe('asyncRewake preflight failure', () => {
    it('does NOT enqueue rewake notification when hook returns exitCode 1 (preflight failure)', async () => {
      const rewakeHook = {
        type: HookType.Command,
        command: '${QWEN_PLUGIN_ROOT}/missing.py',
        asyncRewake: true,
      } as unknown as HookConfig;

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: [],
        sequential: false,
        asyncHookConfigs: [rewakeHook],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: false,
          duration: 1,
          hookConfig: rewakeHook,
          eventName: HookEventName.PreToolUse,
          exitCode: 1,
          stderr: 'Plugin directory does not exist: /tmp/missing',
          stdout: '',
          error: new Error('preflight failure'),
        },
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.firePreToolUseEvent('TestTool', {}, 'call-1');
      const { flushPendingAsyncRewakeHooks } = await import(
        './hookEventHandler.js'
      );
      await flushPendingAsyncRewakeHooks();

      expect(mockEnqueuePendingNotification).not.toHaveBeenCalled();
    });

    it('does enqueue rewake notification when hook returns EXIT_CODE_BLOCK (exit code 2)', async () => {
      const rewakeHook = {
        type: HookType.Command,
        command: './blocker.sh',
        asyncRewake: true,
      } as unknown as HookConfig;

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PreToolUse,
        hookConfigs: [],
        sequential: false,
        asyncHookConfigs: [rewakeHook],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: false,
          duration: 1,
          hookConfig: rewakeHook,
          eventName: HookEventName.PreToolUse,
          exitCode: 2,
          stderr: 'blocked',
          stdout: '',
        },
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      const customContext = Object.freeze({ tenant: 'alpha' });
      await customContextContext.run(customContext, () =>
        hookEventHandler.firePreToolUseEvent('TestTool', {}, 'call-1'),
      );
      const { flushPendingAsyncRewakeHooks } = await import(
        './hookEventHandler.js'
      );
      await flushPendingAsyncRewakeHooks();

      expect(mockEnqueuePendingNotification).toHaveBeenCalledTimes(1);
      expect(mockEnqueuePendingNotification).toHaveBeenCalledWith(
        expect.objectContaining({ customContext }),
      );
    });
  });

  describe('fireUserPromptSubmitEvent', () => {
    it('includes optional image_urls in the command hook input', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './inspect-prompt.sh',
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.fireUserPromptSubmitEvent(
        'inspect this',
        undefined,
        ['https://example.com/image.png'],
        'request-set-with-image',
      );

      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0]?.[2];
      expect(input).toEqual(
        expect.objectContaining({
          hook_event_name: HookEventName.UserPromptSubmit,
          prompt: 'inspect this',
          request_set_id: 'request-set-with-image',
          image_urls: ['https://example.com/image.png'],
        }),
      );
    });

    it('omits image_urls when no images are attached', async () => {
      const hookConfig = {
        type: HookType.Command,
        command: './inspect-prompt.sh',
      } as HookConfig;
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [hookConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await hookEventHandler.fireUserPromptSubmitEvent('text only');

      const input = vi.mocked(mockHookRunner.executeHooksParallel).mock
        .calls[0]?.[2] as unknown as Record<string, unknown>;
      expect(input).not.toHaveProperty('image_urls');
      expect(input).not.toHaveProperty('request_set_id');
      expect(input).not.toHaveProperty('prompt_id');
    });
  });

  describe('once hooks', () => {
    const onceConfig = {
      type: HookType.Command,
      command: 'echo once',
      once: true,
    } as unknown as HookConfig;

    const setupSuccessfulOnceHook = (eventName: HookEventName) => {
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName,
        hookConfigs: [onceConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: true,
          hookConfig: onceConfig,
          duration: 1,
        } as unknown as HookExecutionResult,
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: true,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });
    };

    it('removes a successful once hook by config when no agentId is present (inline skill case)', async () => {
      const mockRegistry = {
        removeSessionHook: vi.fn(),
        removeInlineSkillSessionHooks: vi.fn(),
      };
      const handler = new HookEventHandler(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        mockRegistry as never,
      );
      setupSuccessfulOnceHook(HookEventName.UserPromptSubmit);

      await handler.fireUserPromptSubmitEvent('hi');

      expect(mockRegistry.removeInlineSkillSessionHooks).toHaveBeenCalledWith(
        onceConfig,
      );
      expect(mockRegistry.removeSessionHook).not.toHaveBeenCalled();
    });

    it('removes a successful once hook by agentId inside an agent context', async () => {
      const mockRegistry = {
        removeSessionHook: vi.fn(),
        removeInlineSkillSessionHooks: vi.fn(),
      };
      const handler = new HookEventHandler(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        mockRegistry as never,
      );
      setupSuccessfulOnceHook(HookEventName.PreToolUse);

      const { runWithAgentContext } = await import('../utils/agentContext.js');
      await runWithAgentContext(
        { agentId: 'a1234', agentType: 'skill-x' },
        () => handler.firePreToolUseEvent('Read', {}, 'call-1'),
      );

      expect(mockRegistry.removeSessionHook).toHaveBeenCalledWith(
        'a1234',
        onceConfig,
      );
      expect(mockRegistry.removeInlineSkillSessionHooks).not.toHaveBeenCalled();
    });

    it('does not remove a once hook that failed', async () => {
      const mockRegistry = {
        removeSessionHook: vi.fn(),
        removeInlineSkillSessionHooks: vi.fn(),
      };
      const handler = new HookEventHandler(
        mockConfig,
        mockHookPlanner,
        mockHookRunner,
        mockHookAggregator,
        mockRegistry as never,
      );
      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.UserPromptSubmit,
        hookConfigs: [onceConfig],
        sequential: false,
        asyncHookConfigs: [],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockResolvedValue([
        {
          success: false,
          hookConfig: onceConfig,
          duration: 1,
        } as unknown as HookExecutionResult,
      ]);
      vi.mocked(mockHookAggregator.aggregateResults).mockReturnValue({
        success: false,
        allOutputs: [],
        errors: [],
        totalDuration: 0,
      });

      await handler.fireUserPromptSubmitEvent('hi');

      expect(mockRegistry.removeInlineSkillSessionHooks).not.toHaveBeenCalled();
      expect(mockRegistry.removeSessionHook).not.toHaveBeenCalled();
    });

    it('enqueues completed async hook attachment immediately without waiting for slow sibling async hooks', async () => {
      const fastHook = {
        type: HookType.Command,
        command: './fast.sh',
        async: true,
      } as unknown as HookConfig;
      const slowHook = {
        type: HookType.Command,
        command: './slow.sh',
        async: true,
      } as unknown as HookConfig;

      let resolveSlow!: (results: HookExecutionResult[]) => void;
      const slowBatchPromise = new Promise<HookExecutionResult[]>((resolve) => {
        resolveSlow = resolve;
      });

      vi.mocked(mockHookPlanner.createExecutionPlan).mockReturnValue({
        eventName: HookEventName.PostToolUse,
        hookConfigs: [],
        sequential: false,
        asyncHookConfigs: [fastHook, slowHook],
      });
      vi.mocked(mockHookRunner.executeHooksParallel).mockImplementation(
        (_configs, _event, _input, _onStart, onHookEnd) => {
          onHookEnd?.(
            fastHook,
            {
              success: true,
              hookConfig: fastHook,
              duration: 5,
              output: {
                hookSpecificOutput: {
                  hookEventName: HookEventName.PostToolUse,
                  additionalContext: 'FAST_ASYNC_RESULT',
                },
              },
            } as unknown as HookExecutionResult,
            0,
          );
          return slowBatchPromise;
        },
      );

      await hookEventHandler.firePostToolUseEvent('Read', {}, {}, 'call-fast');

      // Fast hook should already be drained even though executeHooksParallel has not resolved yet.
      expect(hookEventHandler.drainPendingAsyncHookAttachments()).toMatchObject([
        {
          type: 'async_hook_response',
          hookEvent: HookEventName.PostToolUse,
          additionalContext: 'FAST_ASYNC_RESULT',
        },
      ]);

      // Resolve slow sibling hook afterwards; fast hook must not be duplicated.
      resolveSlow([
        {
          success: true,
          hookConfig: fastHook,
          duration: 5,
          output: {
            hookSpecificOutput: {
              hookEventName: HookEventName.PostToolUse,
              additionalContext: 'FAST_ASYNC_RESULT',
            },
          },
        } as unknown as HookExecutionResult,
        {
          success: false,
          hookConfig: slowHook,
          duration: 5000,
          error: new Error('Hook timed out after 5s'),
        } as unknown as HookExecutionResult,
      ]);
      await Promise.resolve();
      await Promise.resolve();

      expect(hookEventHandler.drainPendingAsyncHookAttachments()).toEqual([]);
    });
  });
});

function observedHookCorrelation(log: { mock: { calls: unknown[][] } }) {
  const call = log.mock.calls[0];
  const options = call?.[6] as
    | { requestAttribution?: { requestId?: string; requestSetId?: string } }
    | undefined;
  const input = call?.[2] as Record<string, unknown> | undefined;
  return {
    request_id: options?.requestAttribution?.requestId,
    request_set_id: options?.requestAttribution?.requestSetId,
    tool_call_id: input?.['tool_use_id'],
  };
}
