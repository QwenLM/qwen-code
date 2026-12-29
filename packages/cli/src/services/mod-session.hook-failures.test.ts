/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import type {
  ModLog,
  ModSessionFacts,
} from '@qwen-code/qwen-code-core/mods/types.js';
import { ModSession } from './mod-session.js';

const mocks = vi.hoisted(() => ({ load: vi.fn(), create: vi.fn() }));
vi.mock('@qwen-code/qwen-code-core/mods/discovery.js', () => ({
  loadModSource: mocks.load,
  loadModDependencies: vi.fn(async () => []),
}));
vi.mock('@qwen-code/qwen-code-core/mods/runtime.js', () => ({
  ModRuntime: { createGroup: mocks.create },
}));

describe('Mod hook failures', () => {
  const sessions: ModSession[] = [];

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
    vi.resetAllMocks();
  });

  async function start({
    terminal = false,
    linked = false,
    failed = [] as Array<[string, string]>,
    skipped = [] as Array<[string, string[]]>,
    crash = false,
  } = {}) {
    const sessionId = vi.fn(() => 'session-1');
    const disableAllHooks = vi.fn(() => false);
    const extension = {
      id: 'id',
      name: 'example',
      version: '1.0.0',
      path: '/mod',
      isActive: true,
      installMetadata: { type: linked ? 'link' : 'local', source: '/mod' },
    };
    const config = {
      getSessionId: sessionId,
      getTargetDir: () => '/workspace',
      getProjectRoot: () => '/workspace',
      getModel: () => 'model',
      getCliVersion: () => '1.2.3',
      getOutputFormat: () => OutputFormat.JSON,
      getExtensions: () => [extension],
      isInteractive: () => terminal,
      getExperimentalZedIntegration: () => false,
      isTrustedFolder: () => true,
      getDisableAllHooks: disableAllHooks,
      getBareMode: () => false,
      isSafeMode: () => false,
      getExecutionEnvironment: () => undefined,
      getExecutionEnvironmentFactory: () => undefined,
      getHookSystem: () => undefined,
      getSandbox: () => undefined,
      isSessionAgentSession: () => false,
      getChatRecordingService: () => undefined,
      getContentGeneratorConfig: () => undefined,
      getResumedSessionData: () => undefined,
    };
    const runtime = {
      hasToolHooks: false,
      stopped: undefined as string | undefined,
      failed: new Map(failed),
      skipped: new Map(skipped),
      turnHooks: { start: false, complete: [] },
      promptHooks: [],
      getCommands: () => [],
      end: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
    };
    mocks.load.mockResolvedValue({
      root: '/mod',
      entry: '/mod/entry.js',
      source: 'export function register() {}',
      dependencies: [],
    });
    if (crash) mocks.create.mockRejectedValue(new Error('worker died'));
    else mocks.create.mockResolvedValue(runtime);
    const told: string[] = [];
    const session = new ModSession(
      config as unknown as Config,
      terminal
        ? {
            surface: 'terminal',
            log: ({ text }) => told.push(text),
            presentation: () => ({ isFullscreen: false, columns: 80 }),
          }
        : {
            emitSystemMessage: (_type: string, data?: unknown) =>
              told.push((data as { text: string }).text),
          },
    );
    sessions.push(session);
    const loading = session.initialize(new AbortController().signal);
    if (crash) await expect(loading).rejects.toThrow('worker died');
    else await loading;
    session.flushLogs();
    told.length = 0;
    const emit = mocks.create.mock.lastCall![2] as (
      entry: ModLog,
      plugin: string,
    ) => void;
    return {
      session,
      sessionId,
      facts: mocks.create.mock.lastCall![7] as () => ModSessionFacts,
      disableAllHooks,
      extension,
      runtime,
      told,
      fail: (text: string) =>
        emit({ to: 'debug', hookFailed: true, text }, 'example'),
      status: () => session.status('example'),
    };
  }

  it('counts them for the extension manager and keeps the terminal calm', async () => {
    const { session, status, fail, told } = await start({
      terminal: true,
      skipped: [['id', ['ui.key (unknown name)']]],
    });
    fail('tool.call hook skipped: Error: one');
    fail('turn.start hook skipped: Error: two');
    expect(told).toEqual([]);
    expect(status()).toEqual({
      problem: undefined,
      skipped: ['ui.key (unknown name)'],
      hookFailures: 2,
      lastHookFailure: 'turn.start hook skipped: Error: two',
    });
    expect(session.status('no-mod')).toBeUndefined();
  });

  it('tells the author of a linked Mod each one once, up to ten in a session', async () => {
    const { session, sessionId, status, fail, told } = await start({
      terminal: true,
      linked: true,
    });
    fail('tool.call hook skipped: Error: one');
    fail('tool.call hook skipped: Error: one');
    expect(told).toEqual(['tool.call hook skipped: Error: one']);
    for (let i = 0; i < 20; i++) fail(`turn.start hook skipped: ${i}`);
    expect(told).toHaveLength(10);
    expect(status()!.hookFailures).toBe(22);

    sessionId.mockReturnValue('session-2');
    await session.syncSession('clear');
    expect(status()!.hookFailures).toBe(0);
    told.length = 0;
    fail('tool.call hook skipped: Error: one');
    expect(told).toEqual(['tool.call hook skipped: Error: one']);
  });

  it('tells a headless run each one once', async () => {
    const { fail, told } = await start();
    fail('tool.call hook skipped: Error: one');
    fail('tool.call hook skipped: Error: one');
    expect(told).toEqual(['tool.call hook skipped: Error: one']);
  });

  it('advances the worker conversation even when hooks are disabled', async () => {
    const { session, sessionId, facts, disableAllHooks, runtime } = await start(
      {
        terminal: true,
      },
    );
    const initial = facts();
    disableAllHooks.mockReturnValue(true);
    sessionId.mockReturnValue('session-2');
    await session.syncSession('resume');
    sessionId.mockReturnValue(initial.id);
    await session.syncSession('resume');

    expect(runtime.end).not.toHaveBeenCalled();
    expect(facts()).toMatchObject({
      id: initial.id,
      generation: (initial.generation ?? 0) + 2,
    });
  });

  it('says why a Mod does not run', async () => {
    const left = await start({ failed: [['id', 'Error: BROKEN']] });
    expect(left.status()!.problem).toBe('Error: BROKEN');

    const running = await start();
    expect(running.status()!.problem).toBeUndefined();
    running.disableAllHooks.mockReturnValue(true);
    expect(running.status()!.problem).toBe(
      'All hooks are disabled by disableAllHooks.',
    );
    running.disableAllHooks.mockReturnValue(false);
    expect(running.status()!.problem).toBeUndefined();
    running.runtime.stopped = 'Mod worker exited (1).';
    expect(running.status()!.problem).toBe('Mod worker exited (1).');

    const chained = await start();
    chained.extension.isActive = false;
    chained.runtime.stopped = 'Mod worker exited (0).';
    expect(chained.status()!.problem).toContain(
      'another Mod was disabled or removed',
    );

    const group = await start({ crash: true });
    expect(group.status()!.problem).toBe('Error: worker died');
  });
});
