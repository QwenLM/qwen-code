/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/core';
import {
  resolveExactWorkspaceConfig,
  resolveRequestedWorkspaceCwd,
  withWorkspaceConfig,
  type WorkspaceConfigHost,
} from './workspace-config.js';

function makeConfig(
  cwd: string,
  dispose = vi.fn(async () => {}),
): {
  config: Config;
  dispose: ReturnType<typeof vi.fn>;
} {
  return {
    dispose,
    config: {
      getWorkingDir: () => cwd,
      getTargetDir: () => cwd,
      dispose,
    } as unknown as Config,
  };
}

describe('workspace-config', () => {
  let root: string;
  let workspaceA: string;
  let workspaceB: string;
  let symlinkA: string;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-cfg-')),
    );
    workspaceA = path.join(root, 'workspace-a');
    workspaceB = path.join(root, 'workspace-b');
    symlinkA = path.join(root, 'workspace-a-link');
    await Promise.all([
      fs.mkdir(workspaceA, { recursive: true }),
      fs.mkdir(workspaceB, { recursive: true }),
    ]);
    await fs.symlink(workspaceA, symlinkA);
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('normalizes requested cwd and falls back to primary directory when omitted', () => {
    expect(resolveRequestedWorkspaceCwd(undefined, ` ${workspaceA} `)).toBe(
      workspaceA,
    );
    expect(resolveRequestedWorkspaceCwd(` ${workspaceB} `, workspaceA)).toBe(
      workspaceB,
    );
    expect(resolveRequestedWorkspaceCwd('   ', workspaceA)).toBe('');
    expect(resolveRequestedWorkspaceCwd(123, workspaceA)).toBe('');
  });

  it('reuses a matching live session (including via symlink) without creating or disposing a detached Config', async () => {
    const live = makeConfig(workspaceA);
    const createDetachedConfig = vi.fn();
    const host: WorkspaceConfigHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: (id) => (id === 's1' ? live.config : undefined),
      getPrimaryDirectory: () => workspaceA,
      createDetachedConfig,
    };

    const result = await withWorkspaceConfig(
      symlinkA,
      host,
      async ({ config, detached, workspaceCwd }) => ({
        config,
        detached,
        workspaceCwd,
      }),
    );

    expect(result).toEqual({
      config: live.config,
      detached: false,
      workspaceCwd: symlinkA,
    });
    expect(createDetachedConfig).not.toHaveBeenCalled();
    expect(live.dispose).not.toHaveBeenCalled();
  });

  it('never borrows a live session from another workspace and always disposes the detached Config', async () => {
    const otherLive = makeConfig(workspaceB);
    const detachedA = makeConfig(workspaceA);
    const createDetachedConfig = vi.fn(async () => detachedA.config);
    const host: WorkspaceConfigHost = {
      getActiveSessionIds: () => ['s-other'],
      getSessionConfig: (id) =>
        id === 's-other' ? otherLive.config : undefined,
      getPrimaryDirectory: () => workspaceB,
      createDetachedConfig,
    };

    expect(
      resolveExactWorkspaceConfig(workspaceA, host).config,
    ).toBeUndefined();

    const ok = await withWorkspaceConfig(
      workspaceA,
      host,
      async ({ config, detached }) => {
        expect(config).toBe(detachedA.config);
        expect(detached).toBe(true);
        return 'done';
      },
    );
    expect(ok).toBe('done');
    expect(createDetachedConfig).toHaveBeenCalledWith(workspaceA);
    expect(detachedA.dispose).toHaveBeenCalledTimes(1);
    expect(otherLive.dispose).not.toHaveBeenCalled();
  });

  it('disposes the detached Config when the callback throws', async () => {
    const detached = makeConfig(workspaceA);
    const host: WorkspaceConfigHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      getPrimaryDirectory: () => workspaceA,
      createDetachedConfig: vi.fn(async () => detached.config),
    };

    await expect(
      withWorkspaceConfig(workspaceA, host, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(detached.dispose).toHaveBeenCalledTimes(1);
  });

  it('returns undefined when no matching session and no detached factory exist', async () => {
    const host: WorkspaceConfigHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      getPrimaryDirectory: () => workspaceA,
    };

    await expect(
      withWorkspaceConfig(workspaceA, host, async () => 'nope'),
    ).resolves.toBeUndefined();
  });

  it('disposes the detached Config if signal aborts during creation', async () => {
    const detached = makeConfig(workspaceA);
    const abort = new AbortController();
    const run = vi.fn(async () => 'should not run');
    const host: WorkspaceConfigHost = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
      getPrimaryDirectory: () => workspaceA,
      createDetachedConfig: vi.fn(async () => {
        abort.abort();
        return detached.config;
      }),
    };

    await expect(
      withWorkspaceConfig(workspaceA, host, run, abort.signal),
    ).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    expect(detached.dispose).toHaveBeenCalledTimes(1);
  });
});
