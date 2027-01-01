/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HookRegistry, type HookRegistryConfig } from './hookRegistry.js';
import { HookPlanner } from './hookPlanner.js';
import { HookEventHandler } from './hookEventHandler.js';
import { HookRunner } from './hookRunner.js';
import { HookAggregator } from './hookAggregator.js';
import { SessionHooksManager } from './sessionHooksManager.js';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
  PermissionMode,
  type CommandHookConfig,
  type HookDefinition,
  type HookExecutionResult,
  type HookInput,
} from './types.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';

vi.mock('../telemetry/loggers.js', () => ({
  logHookCall: vi.fn(),
}));

const cmd = (
  command: string,
  extra: Partial<CommandHookConfig> = {},
): CommandHookConfig => ({
  type: HookType.Command,
  command,
  ...extra,
});

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createMockConfig(
  published: Array<Record<string, unknown>> = [],
): Config {
  return {
    getSessionId: () => 'session-scoped-seq',
    getWorkingDir: () => '/tmp/workspace',
    getProjectRoot: () => '/tmp/workspace',
    getTranscriptPath: () => '/tmp/transcript.jsonl',
    getApprovalMode: () => ApprovalMode.DEFAULT,
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getDisableAllHooks: () => false,
    isExplicitlyTrustedFolder: () => true,
    getMessageBus: () => ({
      publish: (msg: Record<string, unknown>) => {
        published.push(msg);
      },
    }),
  } as unknown as Config;
}

function createRegistryConfig(
  overrides: Partial<HookRegistryConfig> = {},
): HookRegistryConfig {
  return {
    getProjectRoot: () => '/tmp/workspace',
    isTrustedFolder: () => true,
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
    ...overrides,
  };
}

describe('Scoped sequential hooks (local)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('HookRegistry and HookPlanner group assignment', () => {
    it('assigns distinct sequentialGroupId per sequential HookDefinition and undefined for parallel ones', async () => {
      const registry = new HookRegistry(
        createRegistryConfig({
          getProjectHooks: () => ({
            [HookEventName.PostToolUse]: [
              {
                matcher: 'Bash',
                sequential: true,
                hooks: [cmd('p-seq-1'), cmd('p-seq-2')],
              },
              {
                matcher: 'Bash',
                hooks: [cmd('p-par-1')],
              },
            ],
          }),
          getExtensions: () => [
            {
              isActive: true,
              hooks: {
                [HookEventName.PostToolUse]: [
                  {
                    matcher: 'Bash',
                    sequential: true,
                    hooks: [cmd('ext1-seq-1'), cmd('ext1-seq-2')],
                  },
                  {
                    matcher: 'Bash',
                    sequential: true,
                    hooks: [cmd('ext1-seq2-1')],
                  },
                ],
              },
            },
            {
              isActive: true,
              hooks: {
                [HookEventName.PostToolUse]: [
                  {
                    matcher: 'Bash',
                    sequential: false,
                    hooks: [cmd('ext2-par-1')],
                  },
                ],
              },
            },
          ],
        }),
      );
      await registry.initialize();

      const planner = new HookPlanner(registry);
      const plan = planner.createExecutionPlan(HookEventName.PostToolUse, {
        toolName: 'run_shell_command',
      });

      expect(plan).not.toBeNull();
      expect(plan!.sequential).toBe(true);
      expect(
        plan!.hookConfigs.map((h) => (h as CommandHookConfig).command),
      ).toEqual([
        'p-seq-1',
        'p-seq-2',
        'p-par-1',
        'ext1-seq-1',
        'ext1-seq-2',
        'ext1-seq2-1',
        'ext2-par-1',
      ]);

      const groupIds = plan!.sequentialGroupIds!;
      expect(groupIds).toHaveLength(7);
      expect(groupIds[0]).toBeDefined();
      expect(groupIds[0]).toBe(groupIds[1]);
      expect(groupIds[2]).toBeUndefined();
      expect(groupIds[3]).toBeDefined();
      expect(groupIds[3]).toBe(groupIds[4]);
      expect(groupIds[3]).not.toBe(groupIds[0]);
      expect(groupIds[5]).toBeDefined();
      expect(groupIds[5]).not.toBe(groupIds[3]);
      expect(groupIds[6]).toBeUndefined();
    });

    it('preserves in-memory disable toggles across reloadConfiguredHooks', async () => {
      const registry = new HookRegistry(
        createRegistryConfig({
          getProjectHooks: () => ({
            [HookEventName.PostToolUse]: [
              {
                sequential: true,
                hooks: [
                  cmd('step-1', { name: 'step-1' }),
                  cmd('step-2', { name: 'step-2' }),
                ],
              },
            ],
          }),
        }),
      );
      await registry.initialize();
      registry.setHookEnabled('step-1', false);
      await registry.reloadConfiguredHooks();

      const entries = registry.getHooksForEvent(HookEventName.PostToolUse);
      expect(entries).toHaveLength(1);
      expect((entries[0].config as CommandHookConfig).command).toBe('step-2');
      expect(entries[0].sequentialGroupId).toBeDefined();
    });

    it('falls back to __legacy__ when an entry has sequential=true without sequentialGroupId', () => {
      const mockRegistry = {
        getHooksForEvent: () => [
          {
            config: cmd('legacy-1'),
            source: HooksConfigSource.Project,
            eventName: HookEventName.PostToolUse,
            sequential: true,
            enabled: true,
          },
          {
            config: cmd('par-1'),
            source: HooksConfigSource.Extensions,
            eventName: HookEventName.PostToolUse,
            sequential: false,
            enabled: true,
          },
        ],
      } as unknown as HookRegistry;

      const plan = new HookPlanner(mockRegistry).createExecutionPlan(
        HookEventName.PostToolUse,
      );
      expect(plan?.sequentialGroupIds).toEqual(['__legacy__', undefined]);
    });
  });

  describe('HookEventHandler concurrent group execution', () => {
    async function setupHandler(
      registryConfig: HookRegistryConfig,
      published: Array<Record<string, unknown>> = [],
    ) {
      const registry = new HookRegistry(registryConfig);
      await registry.initialize();
      const planner = new HookPlanner(registry);
      const runner = new HookRunner();
      const aggregator = new HookAggregator();
      const sessionHooks = new SessionHooksManager();
      const handler = new HookEventHandler(
        createMockConfig(published),
        planner,
        runner,
        aggregator,
        sessionHooks,
      );
      return { handler, runner, sessionHooks };
    }

    it('runs independent sequential groups, parallel hooks, and async hooks concurrently while serializing within each group', async () => {
      const { handler, runner } = await setupHandler(
        createRegistryConfig({
          getExtensions: () => [
            {
              isActive: true,
              hooks: {
                [HookEventName.PostToolUse]: [
                  {
                    sequential: true,
                    hooks: [cmd('a1'), cmd('a2')],
                  },
                ],
              },
            },
            {
              isActive: true,
              hooks: {
                [HookEventName.PostToolUse]: [
                  {
                    sequential: true,
                    hooks: [cmd('b1'), cmd('b2')],
                  },
                ],
              },
            },
            {
              isActive: true,
              hooks: {
                [HookEventName.PostToolUse]: [
                  {
                    hooks: [cmd('p1'), cmd('async1', { async: true })],
                  },
                ],
              },
            },
          ],
        }),
      );

      const started: string[] = [];
      const firstWaveGate = createDeferred();
      const releases = new Map<string, ReturnType<typeof createDeferred>>();
      for (const name of ['a1', 'b1', 'p1', 'async1']) {
        releases.set(name, createDeferred());
      }

      vi.spyOn(runner, 'executeHook').mockImplementation(
        async (hookConfig, eventName): Promise<HookExecutionResult> => {
          const name = (hookConfig as CommandHookConfig).command;
          started.push(name);
          if (
            ['a1', 'b1', 'p1', 'async1'].every((id) => started.includes(id))
          ) {
            firstWaveGate.resolve();
          }
          const gate = releases.get(name);
          if (gate) {
            await gate.promise;
          }
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 1,
            ...(name === 'async1' ? { isAsync: true } : {}),
          };
        },
      );

      const firing = handler.firePostToolUseEvent(
        'run_shell_command',
        { command: 'echo hi' },
        { llmContent: 'hi' },
        'toolu_1',
        PermissionMode.Default,
      );

      // Every independent group's entry point plus parallel & async hooks must
      // start before any of them finishes.
      await firstWaveGate.promise;
      expect(started).not.toContain('a2');
      expect(started).not.toContain('b2');

      for (const gate of releases.values()) {
        gate.resolve();
      }
      const result = await firing;
      expect(result.success).toBe(true);
      expect(started.indexOf('a1')).toBeLessThan(started.indexOf('a2'));
      expect(started.indexOf('b1')).toBeLessThan(started.indexOf('b2'));
    });

    it('chains input only within each sequential group and keeps concurrent groups isolated', async () => {
      const { handler, runner } = await setupHandler(
        createRegistryConfig({
          getProjectHooks: () => ({
            [HookEventName.PostToolUse]: [
              {
                sequential: true,
                hooks: [cmd('groupA-1'), cmd('groupA-2')],
              },
            ],
          }),
          getExtensions: () => [
            {
              isActive: true,
              hooks: {
                [HookEventName.PostToolUse]: [
                  {
                    sequential: true,
                    hooks: [cmd('groupB-1'), cmd('groupB-2')],
                  },
                  {
                    hooks: [cmd('parallel-audit')],
                  },
                ],
              },
            },
          ],
        }),
      );

      const seenLlmContent = new Map<string, unknown>();
      vi.spyOn(runner, 'executeHook').mockImplementation(
        async (
          hookConfig,
          eventName,
          input: HookInput,
        ): Promise<HookExecutionResult> => {
          const name = (hookConfig as CommandHookConfig).command;
          const llmContent = (
            input as { tool_response?: { llmContent?: unknown } }
          ).tool_response?.llmContent;
          seenLlmContent.set(name, llmContent);
          if (name === 'groupA-1') {
            return {
              hookConfig,
              eventName,
              success: true,
              duration: 1,
              output: {
                hookSpecificOutput: {
                  hookEventName: eventName,
                  updatedToolOutput: { llmContent: 'redacted-by-A' },
                },
              },
            };
          }
          if (name === 'groupB-1') {
            return {
              hookConfig,
              eventName,
              success: true,
              duration: 1,
              output: {
                hookSpecificOutput: {
                  hookEventName: eventName,
                  updatedToolOutput: { llmContent: 'rewritten-by-B' },
                },
              },
            };
          }
          return { hookConfig, eventName, success: true, duration: 1 };
        },
      );

      await handler.firePostToolUseEvent(
        'run_shell_command',
        { command: 'cat secret' },
        { llmContent: 'raw-secret' },
        'toolu_2',
        PermissionMode.Default,
      );

      expect(seenLlmContent.get('groupA-1')).toBe('raw-secret');
      expect(seenLlmContent.get('groupA-2')).toBe('redacted-by-A');
      expect(seenLlmContent.get('groupB-1')).toBe('raw-secret');
      expect(seenLlmContent.get('groupB-2')).toBe('rewritten-by-B');
      expect(seenLlmContent.get('parallel-audit')).toBe('raw-secret');
    });

    it('aggregates outputs in canonical Project -> User -> System -> Extensions -> Session order even when later sources finish first', async () => {
      const { handler, runner, sessionHooks } = await setupHandler(
        createRegistryConfig({
          getProjectHooks: () => ({
            [HookEventName.PreToolUse]: [
              { sequential: true, hooks: [cmd('project-slow')] },
            ],
          }),
          getUserHooks: () => ({
            [HookEventName.PreToolUse]: [{ hooks: [cmd('user-fast')] }],
          }),
          getSystemHooks: () => ({
            [HookEventName.PreToolUse]: [{ hooks: [cmd('system-fast')] }],
          }),
          getExtensions: () => [
            {
              isActive: true,
              hooks: {
                [HookEventName.PreToolUse]: [
                  { sequential: true, hooks: [cmd('ext-fast')] },
                ],
              },
            },
          ],
        }),
      );
      sessionHooks.addSessionHook(
        'session-scoped-seq',
        HookEventName.PreToolUse,
        '*',
        cmd('session-fast'),
      );

      const projectRelease = createDeferred();
      let fastCompleted = 0;

      vi.spyOn(runner, 'executeHook').mockImplementation(
        async (hookConfig, eventName): Promise<HookExecutionResult> => {
          const name = (hookConfig as CommandHookConfig).command;
          if (name === 'project-slow') {
            await projectRelease.promise;
          } else {
            fastCompleted += 1;
            if (fastCompleted === 4) {
              projectRelease.resolve();
            }
          }
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 1,
            output: {
              hookSpecificOutput: {
                hookEventName: eventName,
                additionalContext: name,
                updatedInput: { winner: name },
              },
            },
          };
        },
      );

      const aggregated = await handler.firePreToolUseEvent(
        'read_file',
        { file_path: 'a.txt' },
        'toolu_3',
        PermissionMode.Default,
      );

      // Even though project-slow finished LAST, canonical order places
      // Project -> User -> System -> Extension -> Session.
      expect(
        aggregated.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('project-slow\nuser-fast\nsystem-fast\next-fast\nsession-fast');
      expect(
        aggregated.finalOutput?.hookSpecificOutput?.['updatedInput'],
      ).toEqual({ winner: 'session-fast' });
    });

    it('defers PreToolUse if only for subsequent hooks in a sequential group and keeps progress indices aligned when skipped', async () => {
      const published: Array<Record<string, unknown>> = [];
      const { handler, runner } = await setupHandler(
        createRegistryConfig({
          getProjectHooks: () => ({
            [HookEventName.PreToolUse]: [
              {
                sequential: true,
                hooks: [
                  cmd('rewrite'),
                  cmd('skip-draft', { if: 'Edit(notes/draft.md)' }),
                  cmd('run-prepared', { if: 'Edit(notes/prepared.md)' }),
                ],
              },
              {
                hooks: [
                  cmd('par-skip', { if: 'Edit(notes/prepared.md)' }),
                  cmd('par-run', { if: 'Edit(notes/draft.md)' }),
                ],
              },
            ],
          }),
        }),
        published,
      );

      const ran: Array<[string, unknown]> = [];
      vi.spyOn(runner, 'executeHook').mockImplementation(
        async (hookConfig, eventName, input): Promise<HookExecutionResult> => {
          const name = (hookConfig as CommandHookConfig).command;
          ran.push([name, (input as { tool_input?: unknown }).tool_input]);
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 1,
            ...(name === 'rewrite'
              ? {
                  output: {
                    hookSpecificOutput: {
                      hookEventName: eventName,
                      updatedInput: { file_path: 'notes/prepared.md' },
                    },
                  },
                }
              : {}),
            ...(name === 'run-prepared'
              ? {
                  output: {
                    hookSpecificOutput: {
                      hookEventName: eventName,
                      additionalContext: 'from-prepared',
                    },
                  },
                }
              : {}),
            ...(name === 'par-run'
              ? {
                  output: {
                    hookSpecificOutput: {
                      hookEventName: eventName,
                      additionalContext: 'from-par',
                    },
                  },
                }
              : {}),
          };
        },
      );

      const aggregated = await handler.firePreToolUseEvent(
        'write_file',
        { file_path: 'notes/draft.md' },
        'toolu_4',
        PermissionMode.Default,
      );

      // par-skip is excluded upfront; skip-draft is skipped after rewrite.
      expect(ran).toEqual(
        expect.arrayContaining([
          ['rewrite', { file_path: 'notes/draft.md' }],
          ['run-prepared', { file_path: 'notes/prepared.md' }],
          ['par-run', { file_path: 'notes/draft.md' }],
        ]),
      );
      expect(ran).toHaveLength(3);
      // Aggregation keeps canonical order: run-prepared (index 2) before par-run (index 3).
      expect(
        aggregated.finalOutput?.hookSpecificOutput?.['additionalContext'],
      ).toBe('from-prepared\nfrom-par');

      const progress = published.filter(
        (m) => m['type'] === MessageBusType.HOOK_PROGRESS,
      );
      const startedIndices = progress
        .filter((m) => m['phase'] === 'start')
        .map((m) => [m['hookName'], m['index'], m['total']]);
      expect(startedIndices).toEqual(
        expect.arrayContaining([
          ['rewrite', 0, 4],
          ['run-prepared', 2, 4],
          ['par-run', 3, 4],
        ]),
      );
      // Every started hook emits a matching end with the exact same invocationId.
      const starts = progress.filter((m) => m['phase'] === 'start');
      const ends = progress.filter((m) => m['phase'] === 'end');
      expect(starts).toHaveLength(3);
      expect(ends).toHaveLength(3);
      expect(new Set(ends.map((m) => m['invocationId']))).toEqual(
        new Set(starts.map((m) => m['invocationId'])),
      );
    });

    it('isolates sequential session hooks from registry hooks while serializing sequential session hooks together', async () => {
      const { handler, runner, sessionHooks } = await setupHandler(
        createRegistryConfig({
          getProjectHooks: () => ({
            [HookEventName.UserPromptSubmit]: [
              { hooks: [cmd('reg-par')] },
            ] as HookDefinition[],
          }),
        }),
      );
      sessionHooks.addSessionHook(
        'session-scoped-seq',
        HookEventName.UserPromptSubmit,
        '*',
        cmd('sess-seq-1'),
        { sequential: true },
      );
      sessionHooks.addSessionHook(
        'session-scoped-seq',
        HookEventName.UserPromptSubmit,
        '*',
        cmd('sess-seq-2'),
        { sequential: true },
      );

      const started: string[] = [];
      const concurrentGate = createDeferred();
      const releaseSess1 = createDeferred();
      const seenPrompts = new Map<string, string>();

      vi.spyOn(runner, 'executeHook').mockImplementation(
        async (hookConfig, eventName, input): Promise<HookExecutionResult> => {
          const name = (hookConfig as CommandHookConfig).command;
          started.push(name);
          seenPrompts.set(name, (input as { prompt?: string }).prompt ?? '');
          if (started.includes('reg-par') && started.includes('sess-seq-1')) {
            concurrentGate.resolve();
          }
          if (name === 'sess-seq-1') {
            await releaseSess1.promise;
            return {
              hookConfig,
              eventName,
              success: true,
              duration: 1,
              output: {
                hookSpecificOutput: {
                  hookEventName: eventName,
                  additionalContext: 'sess-ctx',
                },
              },
            };
          }
          return { hookConfig, eventName, success: true, duration: 1 };
        },
      );

      const firing = handler.fireUserPromptSubmitEvent('hello');
      await concurrentGate.promise;
      expect(started).not.toContain('sess-seq-2');
      releaseSess1.resolve();
      await firing;

      expect(seenPrompts.get('reg-par')).toBe('hello');
      expect(seenPrompts.get('sess-seq-1')).toBe('hello');
      expect(seenPrompts.get('sess-seq-2')).toBe('hello\n\nsess-ctx');
    });
  });
});
