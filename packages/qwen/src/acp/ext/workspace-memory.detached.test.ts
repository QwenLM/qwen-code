/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { Config } from '@qwen-code/core';
import {
  createWorkspaceMemoryHandlers,
  type WorkspaceMemoryHost,
  type WorkspaceMemoryModelRequest,
} from './workspace-memory.js';

function createFakeConfig(options: {
  sessionId?: string;
  cwd: string;
  projectMemoryDir: string;
  autoMemoryEnabled?: boolean;
  projectScopeEnabled?: boolean;
  userScopeEnabled?: boolean;
  dispose?: () => Promise<void>;
}): Config {
  const autoMemoryEnabled = options.autoMemoryEnabled ?? true;
  const projectScopeEnabled = options.projectScopeEnabled ?? true;
  const userScopeEnabled = options.userScopeEnabled ?? true;
  return {
    getSessionId: () => options.sessionId ?? 'detached-1',
    getWorkingDir: () => options.cwd,
    getTargetDir: () => options.cwd,
    isAutoMemoryEnabled: () =>
      autoMemoryEnabled && (projectScopeEnabled || userScopeEnabled),
    isAutoMemoryProjectScopeEnabled: () =>
      autoMemoryEnabled && projectScopeEnabled,
    isAutoMemoryUserScopeEnabled: () => autoMemoryEnabled && userScopeEnabled,
    dispose: options.dispose ?? vi.fn(async () => {}),
    storage: {
      getProjectMemoryTempDir: () => options.projectMemoryDir,
    },
  } as unknown as Config;
}

const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');

describe('workspace memory handlers with detached Config', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let projectMemA: string;
  let projectMemB: string;
  let prevConfigHomeOverride: string | undefined;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-mem-detached-')),
    );
    workspaceA = path.join(root, 'workspace-a');
    workspaceB = path.join(root, 'workspace-b');
    projectMemA = path.join(root, 'qwen-home', 'projects', 'ws-a', 'memory');
    projectMemB = path.join(root, 'qwen-home', 'projects', 'ws-b', 'memory');
    await Promise.all([
      fs.mkdir(workspaceA, { recursive: true }),
      fs.mkdir(workspaceB, { recursive: true }),
      fs.mkdir(path.join(root, 'qwen-home'), { recursive: true }),
    ]);
    const globalObj = globalThis as Record<symbol, string | undefined>;
    prevConfigHomeOverride = globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = path.join(root, 'qwen-home');
  });

  afterEach(async () => {
    const globalObj = globalThis as Record<symbol, string | undefined>;
    if (prevConfigHomeOverride === undefined) {
      delete globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    } else {
      globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = prevConfigHomeOverride;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function setup(options: {
    sessions?: Array<{ id: string; config: Config }>;
    primaryDirectory?: string;
    isWorkspaceTrusted?: (dir: string) => boolean;
    createDetachedConfig?: (
      cwd: string,
      options?: { readonly skipRuntimeInit?: boolean },
    ) => Promise<Config>;
    runModel?: (req: WorkspaceMemoryModelRequest) => Promise<string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  }) {
    const map = new Map(
      (options.sessions ?? []).map(({ id, config }) => [id, config]),
    );
    const host: WorkspaceMemoryHost = {
      getActiveSessionIds: () => [...map.keys()],
      getSessionConfig: (id) => map.get(id),
      getPrimaryDirectory: () => options.primaryDirectory ?? workspaceA,
      isWorkspaceTrusted: options.isWorkspaceTrusted ?? (() => true),
      ...(options.createDetachedConfig
        ? { createDetachedConfig: options.createDetachedConfig }
        : {}),
      ...(options.runModel ? { runModel: options.runModel } : {}),
      ...(options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    };
    const entries = createWorkspaceMemoryHandlers(host);
    const table = Object.fromEntries(entries) as Record<
      string,
      (params: Record<string, unknown>) => Promise<unknown>
    >;
    return {
      availability: (params: Record<string, unknown>) =>
        table[SERVE_CONTROL_EXT_METHODS.workspaceMemoryRememberAvailability]!(
          params,
        ),
      remember: (params: Record<string, unknown>) =>
        table[SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember]!(params),
      forget: (params: Record<string, unknown>) =>
        table[SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget]!(params),
    };
  }

  it('supports availability, remember, and forget without an active session and always disposes detached Config', async () => {
    const disposes: Array<ReturnType<typeof vi.fn>> = [];
    const createDetachedConfig = vi.fn(async (cwd: string) => {
      const dispose = vi.fn(async () => {});
      disposes.push(dispose);
      return createFakeConfig({
        cwd,
        projectMemoryDir: projectMemA,
        dispose,
      });
    });

    const answers = [
      JSON.stringify({
        action: 'create',
        scope: 'project',
        name: 'deploy-target',
        description: 'Deploys to fly.io',
        type: 'project',
        content: 'Use fly.io for staging deploys.',
      }),
      JSON.stringify({ ids: ['project/deploy-target.md'] }),
    ];

    const api = setup({
      sessions: [],
      createDetachedConfig,
      runModel: async () => answers.shift()!,
    });

    await expect(api.availability({ cwd: workspaceA })).resolves.toEqual({
      available: true,
    });

    const remembered = await api.remember({
      cwd: workspaceA,
      content: 'We deploy staging to fly.io',
      contextMode: 'workspace',
      scope: 'project',
    });
    const expectedFile = path.join(projectMemA, 'deploy-target.md');
    expect(remembered).toMatchObject({
      filesTouched: [expectedFile],
      touchedScopes: ['project'],
    });
    expect(await fs.readFile(expectedFile, 'utf8')).toContain('fly.io');

    const forgotten = await api.forget({
      cwd: workspaceA,
      query: 'fly.io',
      scope: 'project',
    });
    expect(forgotten).toMatchObject({
      removedEntries: [{ filePath: expectedFile }],
      touchedScopes: ['project'],
    });
    await expect(fs.access(expectedFile)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    expect(createDetachedConfig).toHaveBeenCalledTimes(3);
    expect(createDetachedConfig).toHaveBeenNthCalledWith(1, workspaceA, {
      skipRuntimeInit: true,
    });
    expect(createDetachedConfig).toHaveBeenNthCalledWith(2, workspaceA);
    expect(createDetachedConfig).toHaveBeenNthCalledWith(3, workspaceA);
    expect(disposes).toHaveLength(3);
    for (const dispose of disposes) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
  });

  it('prefers matching live session, never borrows another workspace session, and disposes detached Config on error/timeout/abort', async () => {
    const liveDisposeB = vi.fn(async () => {});
    const liveConfigB = createFakeConfig({
      sessionId: 'session-b',
      cwd: workspaceB,
      projectMemoryDir: projectMemB,
      dispose: liveDisposeB,
    });

    const detachedDisposes: Array<ReturnType<typeof vi.fn>> = [];
    const createDetachedConfig = vi.fn(async (cwd: string) => {
      const dispose = vi.fn(async () => {});
      detachedDisposes.push(dispose);
      return createFakeConfig({
        cwd,
        projectMemoryDir: projectMemA,
        dispose,
      });
    });

    const abortController = new AbortController();
    let mode: 'error' | 'timeout' | 'abort' = 'error';
    let abortEntered!: () => void;
    const abortEnteredPromise = new Promise<void>((r) => (abortEntered = r));
    const api = setup({
      sessions: [{ id: 's-b', config: liveConfigB }],
      createDetachedConfig,
      timeoutMs: 25,
      signal: abortController.signal,
      runModel: async ({ signal }) => {
        if (mode === 'error') {
          throw new Error('model failed');
        }
        if (mode === 'abort') {
          abortEntered();
        }
        if (signal.aborted) {
          throw new Error('aborted');
        }
        return await new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
    });

    // Matching workspace B uses live session directly.
    await expect(api.availability({ cwd: workspaceB })).resolves.toEqual({
      available: true,
    });
    expect(createDetachedConfig).not.toHaveBeenCalled();

    // Workspace A must NOT borrow session B; creates detached Config and disposes on error.
    mode = 'error';
    await expect(
      api.remember({
        cwd: workspaceA,
        content: 'fact',
        contextMode: 'workspace',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_failed' },
    });

    // Timeout disposes detached Config.
    mode = 'timeout';
    await expect(
      api.remember({
        cwd: workspaceA,
        content: 'fact',
        contextMode: 'workspace',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_timeout' },
    });

    // External abort disposes detached Config.
    mode = 'abort';
    const inFlight = api.remember({
      cwd: workspaceA,
      content: 'fact',
      contextMode: 'workspace',
    });
    await abortEnteredPromise;
    abortController.abort();
    await expect(inFlight).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_failed' },
    });

    expect(createDetachedConfig).toHaveBeenCalledTimes(3);
    expect(createDetachedConfig).toHaveBeenCalledWith(workspaceA);
    for (const dispose of detachedDisposes) {
      expect(dispose).toHaveBeenCalledTimes(1);
    }
    expect(liveDisposeB).not.toHaveBeenCalled();
  });

  it('refuses untrusted workspaces without creating a detached Config', async () => {
    const createDetachedConfig = vi.fn();
    const api = setup({
      sessions: [],
      isWorkspaceTrusted: () => false,
      createDetachedConfig,
    });

    await expect(api.availability({ cwd: workspaceA })).resolves.toEqual({
      available: false,
    });
    await expect(
      api.remember({
        cwd: workspaceA,
        content: 'secret',
        contextMode: 'workspace',
      }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });
    await expect(
      api.forget({ cwd: workspaceA, query: 'secret' }),
    ).rejects.toMatchObject({
      code: -32009,
      data: { errorKind: 'managed_memory_unavailable' },
    });

    expect(createDetachedConfig).not.toHaveBeenCalled();
  });

  it('serializes concurrent writes to the same directory across live-session and detached-Config requests', async () => {
    const liveConfigA = createFakeConfig({
      sessionId: 'session-a',
      cwd: workspaceA,
      projectMemoryDir: projectMemA,
    });
    const detachedDisposeB = vi.fn(async () => {});
    const createDetachedConfig = vi.fn(async (cwd: string) =>
      createFakeConfig({
        sessionId: 'detached-b',
        cwd,
        projectMemoryDir: projectMemB,
        dispose: detachedDisposeB,
      }),
    );

    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((r) => (firstEntered = r));
    const releaseFirstPromise = new Promise<void>((r) => (releaseFirst = r));

    const api = setup({
      sessions: [{ id: 's-a', config: liveConfigA }],
      createDetachedConfig,
      runModel: async ({ prompt }) => {
        if (prompt.includes('LIVE-FACT')) {
          firstEntered();
          await releaseFirstPromise;
          return JSON.stringify({
            action: 'create',
            scope: 'user',
            name: 'from-live',
            description: 'From live session',
            type: 'user',
            content: 'Live session preference.',
          });
        }
        return JSON.stringify({
          action: 'create',
          scope: 'user',
          name: 'from-detached',
          description: 'From detached config',
          type: 'user',
          content: 'Detached config preference.',
        });
      },
    });

    const pLive = api.remember({
      cwd: workspaceA,
      content: 'LIVE-FACT',
      contextMode: 'clean',
      scope: 'user',
    });
    await firstEnteredPromise;
    const pDetached = api.remember({
      cwd: workspaceB,
      content: 'DETACHED-FACT',
      contextMode: 'clean',
      scope: 'user',
    });
    releaseFirst();

    await Promise.all([pLive, pDetached]);

    const userDir = path.join(root, 'qwen-home', 'memory');
    const index = await fs.readFile(path.join(userDir, 'MEMORY.md'), 'utf8');
    expect(index).toContain('from-live.md');
    expect(index).toContain('from-detached.md');
    expect(detachedDisposeB).toHaveBeenCalledTimes(1);
  });
});
