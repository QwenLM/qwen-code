/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { HookRegistry, type ExtensionWithHooks } from './hookRegistry.js';
import { HookPlanner } from './hookPlanner.js';
import { HookRunner } from './hookRunner.js';
import { HookAggregator } from './hookAggregator.js';
import { SessionHooksManager } from './sessionHooksManager.js';
import { HookEventHandler } from './hookEventHandler.js';
import {
  HookEventName,
  HookType,
  PermissionMode,
  type CommandHookConfig,
  type HookConfig,
  type HookDefinition,
  type HookExecutionResult,
  type HookInput,
} from './types.js';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';

vi.mock('../telemetry/loggers.js', () => ({
  logHookCall: vi.fn(),
}));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function cmd(
  command: string,
  extra: Partial<CommandHookConfig> = {},
): CommandHookConfig {
  return {
    type: HookType.Command,
    command,
    name: command,
    ...extra,
  };
}

async function createPipeline(options: {
  projectHooks?: Partial<Record<HookEventName, HookDefinition[]>>;
  userHooks?: Partial<Record<HookEventName, HookDefinition[]>>;
  systemHooks?: Partial<Record<HookEventName, HookDefinition[]>>;
  extensions?: ExtensionWithHooks[];
}) {
  const registry = new HookRegistry({
    getProjectRoot: () => '/test/project',
    isTrustedFolder: () => true,
    getSystemHooks: () => options.systemHooks,
    getUserHooks: () => options.userHooks,
    getProjectHooks: () => options.projectHooks,
    getExtensions: () => options.extensions ?? [],
  });
  await registry.initialize();

  const planner = new HookPlanner(registry);
  const runner = new HookRunner();
  const aggregator = new HookAggregator();
  const sessionHooksManager = new SessionHooksManager();
  const config = {
    getSessionId: () => 'session-seq-groups',
    getWorkingDir: () => '/test/project',
    getProjectRoot: () => '/test/project',
    getApprovalMode: () => ApprovalMode.DEFAULT,
    isExplicitlyTrustedFolder: () => true,
    getTranscriptPath: () => '/tmp/transcript.jsonl',
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
  } as unknown as Config;

  const handler = new HookEventHandler(
    config,
    planner,
    runner,
    aggregator,
    sessionHooksManager,
  );
  return {
    registry,
    planner,
    runner,
    aggregator,
    sessionHooksManager,
    handler,
  };
}

describe('group-scoped sequential hook execution', () => {
  it('assigns distinct sequentialGroup IDs per sequential definition and none for parallel definitions', async () => {
    const { registry, planner } = await createPipeline({
      extensions: [
        {
          isActive: true,
          hooks: {
            [HookEventName.PostToolUse]: [
              {
                matcher: 'run_shell_command',
                sequential: true,
                hooks: [cmd('extA-1'), cmd('extA-2')],
              },
              {
                matcher: 'run_shell_command',
                sequential: true,
                hooks: [cmd('extA-group2-1')],
              },
            ],
          },
        },
        {
          isActive: true,
          hooks: {
            [HookEventName.PostToolUse]: [
              {
                matcher: 'run_shell_command',
                hooks: [cmd('extB-parallel')],
              },
            ],
          },
        },
      ],
    });

    const entries = registry.getHooksForEvent(HookEventName.PostToolUse);
    expect(entries).toHaveLength(4);
    expect(entries[0].sequentialGroup).toBeDefined();
    expect(entries[0].sequentialGroup).toBe(entries[1].sequentialGroup);
    expect(entries[2].sequentialGroup).toBeDefined();
    expect(entries[2].sequentialGroup).not.toBe(entries[0].sequentialGroup);
    expect(entries[3].sequentialGroup).toBeUndefined();

    const plan = planner.createExecutionPlan(HookEventName.PostToolUse, {
      toolName: 'run_shell_command',
    });
    expect(plan).not.toBeNull();
    expect(plan!.sequential).toBe(true);
    expect(plan!.sequentialGroups).toEqual([
      entries[0].sequentialGroup,
      entries[1].sequentialGroup,
      entries[2].sequentialGroup,
      undefined,
    ]);
  });

  it('runs independent extension hooks concurrently with a sequential group while chaining input only inside that group', async () => {
    const { runner, handler } = await createPipeline({
      extensions: [
        {
          isActive: true,
          hooks: {
            [HookEventName.PreToolUse]: [
              {
                matcher: 'run_shell_command',
                sequential: true,
                hooks: [cmd('extA-1'), cmd('extA-2')],
              },
            ],
          },
        },
        {
          isActive: true,
          hooks: {
            [HookEventName.PreToolUse]: [
              {
                matcher: 'run_shell_command',
                hooks: [cmd('extB-parallel')],
              },
            ],
          },
        },
      ],
    });

    const extA1Gate = deferred();
    const extBStartedWhileA1Blocked = deferred();
    const started: string[] = [];
    const seenInputs = new Map<string, unknown>();

    vi.spyOn(runner, 'executeHook').mockImplementation(
      async (
        hookConfig: HookConfig,
        eventName: HookEventName,
        input: HookInput,
      ): Promise<HookExecutionResult> => {
        const name = hookConfig.name!;
        started.push(name);
        if ('tool_input' in input) {
          seenInputs.set(name, structuredClone(input.tool_input));
        }
        if (name === 'extA-1') {
          await extA1Gate.promise;
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 1,
            output: {
              hookSpecificOutput: {
                hookEventName: eventName,
                updatedInput: { command: 'rewritten-by-extA-1' },
                additionalContext: 'from-extA-1',
              },
            },
          };
        }
        if (name === 'extB-parallel') {
          extBStartedWhileA1Blocked.resolve();
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 1,
            output: {
              hookSpecificOutput: {
                hookEventName: eventName,
                additionalContext: 'from-extB-parallel',
              },
            },
          };
        }
        return {
          hookConfig,
          eventName,
          success: true,
          duration: 1,
          output: {
            hookSpecificOutput: {
              hookEventName: eventName,
              additionalContext: `from-${name}`,
            },
          },
        };
      },
    );

    const runPromise = handler.firePreToolUseEvent(
      'run_shell_command',
      { command: 'original' },
      'toolu_1',
      PermissionMode.Default,
    );

    // extB-parallel must start and finish while extA-1 is still blocked,
    // while extA-2 must NOT start until extA-1 finishes.
    await extBStartedWhileA1Blocked.promise;
    expect(started).toContain('extA-1');
    expect(started).toContain('extB-parallel');
    expect(started).not.toContain('extA-2');

    extA1Gate.resolve();
    const aggregated = await runPromise;

    expect(seenInputs.get('extA-1')).toEqual({ command: 'original' });
    expect(seenInputs.get('extA-2')).toEqual({
      command: 'rewritten-by-extA-1',
    });
    expect(seenInputs.get('extB-parallel')).toEqual({ command: 'original' });
    // Deterministic plan order preserved even though extB finished before extA.
    expect(
      aggregated.finalOutput?.hookSpecificOutput?.['additionalContext'],
    ).toBe('from-extA-1\nfrom-extA-2\nfrom-extB-parallel');
  });

  it('admits an async hook from another extension without waiting for an earlier sequential sync hook', async () => {
    const { runner, handler } = await createPipeline({
      extensions: [
        {
          isActive: true,
          hooks: {
            [HookEventName.PostToolUse]: [
              {
                matcher: 'run_shell_command',
                sequential: true,
                hooks: [cmd('sync-seq-1'), cmd('sync-seq-2')],
              },
            ],
          },
        },
        {
          isActive: true,
          hooks: {
            [HookEventName.PostToolUse]: [
              {
                matcher: 'run_shell_command',
                hooks: [cmd('async-extB', { async: true })],
              },
            ],
          },
        },
      ],
    });

    const syncGate = deferred();
    const asyncAdmitted = deferred();

    vi.spyOn(runner, 'executeHook').mockImplementation(
      async (hookConfig, eventName): Promise<HookExecutionResult> => {
        if (hookConfig.name === 'sync-seq-1') {
          await syncGate.promise;
        }
        if (hookConfig.name === 'async-extB') {
          asyncAdmitted.resolve();
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 0,
            isAsync: true,
            output: { continue: true },
          };
        }
        return {
          hookConfig,
          eventName,
          success: true,
          duration: 1,
          output: { continue: true },
        };
      },
    );

    const runPromise = handler.firePostToolUseEvent(
      'run_shell_command',
      { command: 'ls' },
      { llmContent: 'ok' },
      'toolu_async',
      PermissionMode.Default,
    );

    await asyncAdmitted.promise;
    syncGate.resolve();
    const result = await runPromise;
    expect(result.success).toBe(true);
  });

  it('runs distinct sequential groups concurrently and preserves Project -> User -> System -> Extension aggregation order', async () => {
    const { runner, handler } = await createPipeline({
      projectHooks: {
        [HookEventName.UserPromptSubmit]: [
          {
            sequential: true,
            hooks: [cmd('project-seq-1'), cmd('project-seq-2')],
          },
        ],
      },
      userHooks: {
        [HookEventName.UserPromptSubmit]: [
          {
            hooks: [cmd('user-parallel')],
          },
        ],
      },
      systemHooks: {
        [HookEventName.UserPromptSubmit]: [
          {
            sequential: true,
            hooks: [cmd('system-seq-1'), cmd('system-seq-2')],
          },
        ],
      },
      extensions: [
        {
          isActive: true,
          hooks: {
            [HookEventName.UserPromptSubmit]: [
              {
                hooks: [cmd('ext-parallel')],
              },
            ],
          },
        },
      ],
    });

    const projectGate = deferred();
    const systemGate = deferred();
    const projectStarted = deferred();
    const systemStarted = deferred();
    const seenPrompts = new Map<string, string>();

    vi.spyOn(runner, 'executeHook').mockImplementation(
      async (hookConfig, eventName, input): Promise<HookExecutionResult> => {
        const name = hookConfig.name!;
        if ('prompt' in input && typeof input.prompt === 'string') {
          seenPrompts.set(name, input.prompt);
        }
        if (name === 'project-seq-1') {
          projectStarted.resolve();
          await projectGate.promise;
        }
        if (name === 'system-seq-1') {
          systemStarted.resolve();
          await systemGate.promise;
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
            },
          },
        };
      },
    );

    const runPromise = handler.fireUserPromptSubmitEvent('hello');

    // Both sequential groups start concurrently with each other.
    await Promise.all([projectStarted.promise, systemStarted.promise]);
    // Unblock system first, project second — reverse of source order.
    systemGate.resolve();
    projectGate.resolve();

    const aggregated = await runPromise;

    // Input chaining stayed strictly inside each sequential group.
    expect(seenPrompts.get('project-seq-1')).toBe('hello');
    expect(seenPrompts.get('project-seq-2')).toBe('hello\n\nproject-seq-1');
    expect(seenPrompts.get('system-seq-1')).toBe('hello');
    expect(seenPrompts.get('system-seq-2')).toBe('hello\n\nsystem-seq-1');
    expect(seenPrompts.get('user-parallel')).toBe('hello');
    expect(seenPrompts.get('ext-parallel')).toBe('hello');

    // Aggregation order stays Project -> User -> System -> Extension.
    expect(
      aggregated.finalOutput?.hookSpecificOutput?.['additionalContext'],
    ).toBe(
      [
        'project-seq-1',
        'project-seq-2',
        'user-parallel',
        'system-seq-1',
        'system-seq-2',
        'ext-parallel',
      ].join('\n'),
    );
  });

  it('keeps two sequential session definitions sharing a skill root concurrent and unchained', async () => {
    const { runner, handler, sessionHooksManager } = await createPipeline({});
    const sessionId = 'session-seq-groups';
    const skillRoot = '/test/project/.qwen/skills/shared';
    for (const name of ['session-A', 'session-B']) {
      sessionHooksManager.addSessionHook(
        sessionId,
        HookEventName.PreToolUse,
        'run_shell_command',
        cmd(name),
        { sequential: true, skillRoot },
      );
    }

    const sessionAGate = deferred();
    const sessionBStartedWhileABlocked = deferred();
    const started: string[] = [];
    const seenInputs = new Map<string, unknown>();

    vi.spyOn(runner, 'executeHook').mockImplementation(
      async (
        hookConfig: HookConfig,
        eventName: HookEventName,
        input: HookInput,
      ): Promise<HookExecutionResult> => {
        const name = hookConfig.name!;
        started.push(name);
        if ('tool_input' in input) {
          seenInputs.set(name, structuredClone(input.tool_input));
        }
        if (name === 'session-A') {
          await sessionAGate.promise;
          return {
            hookConfig,
            eventName,
            success: true,
            duration: 1,
            output: {
              hookSpecificOutput: {
                hookEventName: eventName,
                updatedInput: { command: 'rewritten-by-session-A' },
                additionalContext: 'from-session-A',
              },
            },
          };
        }
        sessionBStartedWhileABlocked.resolve();
        return {
          hookConfig,
          eventName,
          success: true,
          duration: 1,
          output: {
            hookSpecificOutput: {
              hookEventName: eventName,
              additionalContext: 'from-session-B',
            },
          },
        };
      },
    );

    const runPromise = handler.firePreToolUseEvent(
      'run_shell_command',
      { command: 'original' },
      'toolu_session_groups',
      PermissionMode.Default,
    );

    // Distinct declaring definitions must not share one serial lane.
    await sessionBStartedWhileABlocked.promise;
    expect(started).toContain('session-A');
    expect(started).toContain('session-B');

    sessionAGate.resolve();
    const aggregated = await runPromise;

    // session-B never receives session-A's rewrite.
    expect(seenInputs.get('session-A')).toEqual({ command: 'original' });
    expect(seenInputs.get('session-B')).toEqual({ command: 'original' });
    expect(
      aggregated.finalOutput?.hookSpecificOutput?.['additionalContext'],
    ).toBe('from-session-A\nfrom-session-B');
  });
});
