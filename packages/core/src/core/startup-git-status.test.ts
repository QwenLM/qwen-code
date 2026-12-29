/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { Content } from '@google/genai';

vi.mock('../utils/getFolderStructure.js', () => ({
  getFolderStructure: vi.fn().mockResolvedValue('Mock Folder Structure'),
}));
import {
  getInitialChatHistory,
  insertStartupGitStatusIntoHistory,
  wrapSystemReminder,
} from './environmentContext.js';
import {
  StartupGitStatusCoordinator,
  type StartupGitStatusChatLike,
} from './startup-git-status.js';
import {
  ClientGitStatusState,
  type GitStatusConfigLike,
} from '../utils/git-status-cache.js';
import type { Config } from '../config/config.js';
import { ToolNames } from '../tools/tool-names.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeChat(initialHistory: Content[]): StartupGitStatusChatLike & {
  history: Content[];
  updateCalls: number;
} {
  const fake = {
    history: initialHistory,
    updateCalls: 0,
    updateStartupPrelude(updater: (history: Content[]) => Content[]) {
      const next = updater(fake.history);
      if (next !== fake.history) {
        fake.updateCalls += 1;
        fake.history = next;
      }
    },
  };
  return fake;
}

describe('insertStartupGitStatusIntoHistory', () => {
  it('matches eager getInitialChatHistory across all 32 startup-prelude combinations', async () => {
    const gitStatus =
      'Git snapshot at conversation start.\n```text\ngit: Current branch: main\n```';
    const extraHistories: Array<Content[] | undefined> = [
      undefined,
      [{ role: 'user', parts: [{ text: 'hello' }] }],
    ];

    for (const hasMcp of [false, true]) {
      for (const hasSkills of [false, true]) {
        for (const hasAgents of [false, true]) {
          for (const hasStartup of [false, true]) {
            for (const hasDeferred of [false, true]) {
              for (const extraHistory of extraHistories) {
                const toolRegistry = {
                  warmAll: vi.fn().mockResolvedValue(undefined),
                  getAllToolNames: vi
                    .fn()
                    .mockReturnValue(hasSkills ? [ToolNames.SKILL] : []),
                  getMcpServerInstructions: vi
                    .fn()
                    .mockReturnValue(
                      hasMcp
                        ? new Map([['demo', 'Use demo server carefully.']])
                        : new Map(),
                    ),
                  getDeferredToolSummary: vi.fn().mockReturnValue(
                    hasDeferred
                      ? [
                          {
                            name: 'web_fetch',
                            description: 'Fetch a URL',
                          },
                        ]
                      : [],
                  ),
                  isDeferredToolRevealed: vi.fn().mockReturnValue(false),
                  getTool: vi.fn().mockReturnValue({}),
                };
                const skillManager = hasSkills
                  ? {
                      listSkills: vi.fn().mockResolvedValue([
                        {
                          name: 'review',
                          description: 'Review code',
                          level: 'project',
                        },
                      ]),
                    }
                  : undefined;
                const config = {
                  getToolRegistry: () => toolRegistry,
                  getSkipStartupContext: () => !hasStartup,
                  getSkillManager: () => skillManager,
                  getExecutionEnvironment: () => undefined,
                  getShellExecutionSandbox: () => undefined,
                  getWorkingDir: () => '/repo',
                  getWorkspaceContext: () => ({
                    getDirectories: () => ['/repo'],
                  }),
                  getFileService: () => ({}),
                  getAutoMemoryEnabled: () => false,
                } as unknown as Config;
                const agents = hasAgents
                  ? [{ name: 'Explore', description: 'Explore repo' }]
                  : undefined;

                const [eagerHistory] = await getInitialChatHistory(
                  config,
                  extraHistory,
                  { agents, gitStatus },
                );
                const [deferredBase] = await getInitialChatHistory(
                  config,
                  extraHistory,
                  { agents, gitStatus: null },
                );
                const hasPrelude =
                  deferredBase.length > (extraHistory?.length ?? 0);
                const patchedHistory = insertStartupGitStatusIntoHistory(
                  deferredBase,
                  gitStatus,
                  { hasStartupPrelude: hasPrelude },
                );

                expect(patchedHistory).toEqual(eagerHistory);
              }
            }
          }
        }
      }
    }
  });

  it('prepends a new prelude when hasStartupPrelude is false even if extraHistory[0] is a system reminder', () => {
    const existingReminder: Content = {
      role: 'user',
      parts: [{ text: wrapSystemReminder('Prior reminder from transcript') }],
    };
    const result = insertStartupGitStatusIntoHistory(
      [existingReminder],
      'Git snapshot',
      { hasStartupPrelude: false },
    );

    expect(result).toEqual([
      { role: 'user', parts: [{ text: wrapSystemReminder('Git snapshot') }] },
      existingReminder,
    ]);
  });

  it('is idempotent when the exact git snapshot is already present', () => {
    const history: Content[] = [
      {
        role: 'user',
        parts: [
          { text: wrapSystemReminder('Startup context') },
          { text: wrapSystemReminder('Git snapshot') },
        ],
      },
    ];
    const result = insertStartupGitStatusIntoHistory(history, 'Git snapshot', {
      hasStartupPrelude: true,
    });
    expect(result).toBe(history);
  });
});

describe('StartupGitStatusCoordinator', () => {
  const baseConfig: GitStatusConfigLike = { getCwd: () => '/repo' };

  it('returns immediate null while probe is pending and splices snapshot on ensureApplied', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);

    const probe = coordinator.begin(baseConfig);
    expect(coordinator.takeImmediate(probe)).toBeNull();

    const chat = createFakeChat([
      {
        role: 'user',
        parts: [{ text: wrapSystemReminder('Startup reminder') }],
      },
    ]);
    coordinator.bindChat(chat, probe, true);
    expect(chat.updateCalls).toBe(0);

    let applied = false;
    const applyPromise = coordinator.ensureApplied(chat).then(() => {
      applied = true;
    });
    await Promise.resolve();
    expect(applied).toBe(false);

    gate.resolve('Git snapshot A');
    await applyPromise;

    expect(applied).toBe(true);
    expect(chat.updateCalls).toBe(1);
    expect(chat.history[0]?.parts).toEqual([
      { text: wrapSystemReminder('Startup reminder') },
      { text: wrapSystemReminder('Git snapshot A') },
    ]);

    // Subsequent calls are no-ops.
    await coordinator.ensureApplied(chat);
    expect(chat.updateCalls).toBe(1);
  });

  it('commits immediately via applyIfSettled when probe finishes before startChat returns', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);

    const probe = coordinator.begin(baseConfig);
    expect(coordinator.takeImmediate(probe)).toBeNull();
    const chat = createFakeChat([
      {
        role: 'user',
        parts: [{ text: wrapSystemReminder('Startup reminder') }],
      },
    ]);
    coordinator.bindChat(chat, probe, true);

    gate.resolve('Git snapshot early');
    await probe.promise;
    coordinator.applyIfSettled(chat);

    expect(chat.updateCalls).toBe(1);
    expect(chat.history[0]?.parts?.[1]?.text).toBe(
      wrapSystemReminder('Git snapshot early'),
    );
  });

  it('discards stale probe on invalidate() so old snapshot never mutates chat', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);

    const probe = coordinator.begin(baseConfig);
    expect(coordinator.takeImmediate(probe)).toBeNull();
    const chat = createFakeChat([
      {
        role: 'user',
        parts: [{ text: wrapSystemReminder('Startup reminder') }],
      },
    ]);
    coordinator.bindChat(chat, probe, true);

    coordinator.invalidate();
    gate.resolve('Stale snapshot');
    await probe.promise;
    await coordinator.ensureApplied(chat);

    expect(chat.updateCalls).toBe(0);
    expect(chat.history[0]?.parts).toHaveLength(1);
  });

  it('returns cleanly on abort without dropping pending probe for the next turn', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);

    const probe = coordinator.begin(baseConfig);
    expect(coordinator.takeImmediate(probe)).toBeNull();
    const chat = createFakeChat([
      {
        role: 'user',
        parts: [{ text: wrapSystemReminder('Startup reminder') }],
      },
    ]);
    coordinator.bindChat(chat, probe, true);

    const ac = new AbortController();
    const abortedWait = coordinator.ensureApplied(chat, ac.signal);
    ac.abort();
    await abortedWait;
    expect(chat.updateCalls).toBe(0);

    gate.resolve('Git snapshot after abort');
    await coordinator.ensureApplied(chat);
    expect(chat.updateCalls).toBe(1);
    expect(chat.history[0]?.parts?.[1]?.text).toBe(
      wrapSystemReminder('Git snapshot after abort'),
    );
  });

  it('awaits in-flight probe in resolveForRefresh without calling fallbackSync and falls back if invalidated mid-await', async () => {
    const gate1 = deferred<string | null>();
    const state1 = new ClientGitStatusState(() => gate1.promise);
    const coordinator1 = new StartupGitStatusCoordinator(state1);
    const probe1 = coordinator1.begin(baseConfig);
    coordinator1.takeImmediate(probe1);
    const chat1 = createFakeChat([]);
    coordinator1.bindChat(chat1, probe1, false);
    const fallback1 = vi.fn(() => 'sync fallback');

    const refresh1 = coordinator1.resolveForRefresh(chat1, fallback1);
    gate1.resolve('Async snapshot');
    expect(await refresh1).toBe('Async snapshot');
    expect(fallback1).not.toHaveBeenCalled();

    // If invalidate() runs while resolveForRefresh is awaiting, fall back to fresh generation.
    const gate2 = deferred<string | null>();
    const state2 = new ClientGitStatusState(() => gate2.promise);
    const coordinator2 = new StartupGitStatusCoordinator(state2);
    const probe2 = coordinator2.begin(baseConfig);
    coordinator2.takeImmediate(probe2);
    const chat2 = createFakeChat([]);
    coordinator2.bindChat(chat2, probe2, false);
    const fallback2 = vi.fn(() => 'Fresh post-invalidate snapshot');

    const refresh2 = coordinator2.resolveForRefresh(chat2, fallback2);
    coordinator2.invalidate();
    gate2.resolve('Stale pre-invalidate snapshot');
    expect(await refresh2).toBe('Fresh post-invalidate snapshot');
    expect(fallback2).toHaveBeenCalledOnce();
  });

  it('swallows probe rejection without unhandled rejection and leaves history untouched', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);

    const probe = coordinator.begin(baseConfig);
    expect(coordinator.takeImmediate(probe)).toBeNull();
    const chat = createFakeChat([
      {
        role: 'user',
        parts: [{ text: wrapSystemReminder('Startup reminder') }],
      },
    ]);
    coordinator.bindChat(chat, probe, true);

    gate.reject(new Error('git binary missing'));
    await coordinator.ensureApplied(chat);
    expect(chat.updateCalls).toBe(0);
    expect(chat.history[0]?.parts).toHaveLength(1);
  });

  it('resolves after maxWaitMs without clearing pending so Turn 2 applies the snapshot once settled', async () => {
    vi.useFakeTimers();
    try {
      const gate = deferred<string | null>();
      const state = new ClientGitStatusState(() => gate.promise);
      const coordinator = new StartupGitStatusCoordinator(state);

      const probe = coordinator.begin(baseConfig);
      expect(coordinator.takeImmediate(probe)).toBeNull();
      const chat = createFakeChat([
        {
          role: 'user',
          parts: [{ text: wrapSystemReminder('Startup reminder') }],
        },
      ]);
      coordinator.bindChat(chat, probe, true);

      const ac = new AbortController();
      const turn1 = coordinator.ensureApplied(chat, ac.signal, {
        maxWaitMs: 25,
      });
      await vi.advanceTimersByTimeAsync(25);
      await turn1;
      expect(chat.updateCalls).toBe(0);

      // Probe finishes later; Turn 2 (without maxWaitMs) applies the pending snapshot.
      gate.resolve('Deferred git snapshot');
      await coordinator.ensureApplied(chat);
      expect(chat.updateCalls).toBe(1);
      expect(chat.history[0]?.parts?.[1]?.text).toBe(
        wrapSystemReminder('Deferred git snapshot'),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies immediately when probe settles within maxWaitMs and clears the timer', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);

    const probe = coordinator.begin(baseConfig);
    coordinator.takeImmediate(probe);
    const chat = createFakeChat([
      {
        role: 'user',
        parts: [{ text: wrapSystemReminder('Startup reminder') }],
      },
    ]);
    coordinator.bindChat(chat, probe, true);

    const wait = coordinator.ensureApplied(chat, undefined, { maxWaitMs: 500 });
    gate.resolve('Fast git snapshot');
    await wait;
    expect(chat.updateCalls).toBe(1);
    expect(chat.history[0]?.parts?.[1]?.text).toBe(
      wrapSystemReminder('Fast git snapshot'),
    );
  });

  it('maxWaitMs=0 applies immediately when settled and otherwise leaves pending intact for Turn 2', async () => {
    const gate = deferred<string | null>();
    const state = new ClientGitStatusState(() => gate.promise);
    const coordinator = new StartupGitStatusCoordinator(state);
    const probe = coordinator.begin(baseConfig);
    coordinator.takeImmediate(probe);
    const chat = createFakeChat([
      { role: 'user', parts: [{ text: wrapSystemReminder('Startup') }] },
    ]);
    coordinator.bindChat(chat, probe, true);

    await coordinator.ensureApplied(chat, undefined, { maxWaitMs: 0 });
    expect(chat.updateCalls).toBe(0);

    gate.resolve('Settled later');
    await probe.promise;
    await coordinator.ensureApplied(chat, undefined, { maxWaitMs: 0 });
    expect(chat.updateCalls).toBe(1);
    expect(chat.history[0]?.parts?.[1]?.text).toBe(
      wrapSystemReminder('Settled later'),
    );
  });
});
