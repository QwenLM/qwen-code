/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareLocalProjectTarget } from '../../runtime/local-project-target.js';
import { createWorkspaceGitCloner } from '../workspace-git-clone.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  createApp,
  createMockRegistry,
  createRemovalController,
  makeRuntime,
} from './workspace-management-test-fixtures.js';

vi.mock('node:fs/promises', { spy: true });

describe('Desktop project operations', () => {
  let root: string;
  let store: WorkspaceRegistrationStore;
  let primary: ReturnType<typeof makeRuntime>;

  beforeEach(async () => {
    root = await mkdtemp(join(realpathSync.native(tmpdir()), 'qwen-project-'));
    const cwd = join(root, 'primary');
    await mkdir(cwd);
    primary = makeRuntime(cwd, { primary: true, removable: false });
    store = new WorkspaceRegistrationStore(cwd, join(root, 'home'));
  });

  afterEach(async () => {
    vi.mocked(stat).mockRestore();
    await rm(root, { recursive: true, force: true });
  });

  function setup(overrides: Parameters<typeof createApp>[0] = {}) {
    return createApp({
      workspaceRegistry: createMockRegistry([primary]),
      workspaceRegistrationStore: store,
      runtimeRemoval: createRemovalController(),
      createWorkspaceRuntime: vi.fn(async (cwd: string) =>
        makeRuntime(cwd, { trusted: false }),
      ),
      ...overrides,
    });
  }

  it('registers an existing folder with normal trust and persists its name', async () => {
    const { handle } = setup();
    const path = join(root, 'existing');
    await mkdir(path);
    const created = await handle.projectOperation(
      { action: 'create', kind: 'existing', path, name: 'Example' },
      () => {},
    );
    expect(created).toMatchObject({
      changed: true,
      persisted: true,
      project: { path, name: 'Example', trusted: false },
    });
    expect((await store.read()).workspaces).toEqual([path]);
    expect(
      await handle.projectOperation({ action: 'list' }, () => {}),
    ).toMatchObject({
      projects: [
        expect.objectContaining({ path: primary.workspaceCwd }),
        expect.objectContaining({ path, name: 'Example' }),
      ],
    });
  });

  it('lists unavailable visible projects and omits internal ones', async () => {
    const registry = createMockRegistry([primary]);
    const base = registry.listAllEntries()[0]!;
    vi.spyOn(registry, 'listAllEntries').mockReturnValue([
      base,
      {
        ...base,
        workspaceId: 'blocked',
        state: 'blocked',
        primary: false,
        removable: true,
        current: undefined,
      },
      {
        ...base,
        workspaceId: 'starting',
        state: 'transitioning',
        primary: false,
        current: undefined,
      },
      { ...base, workspaceId: 'internal', internal: true },
    ]);
    const { handle } = setup({ workspaceRegistry: registry });
    const result = await handle.projectOperation({ action: 'list' }, () => {});
    expect(result.projects).toEqual([
      expect.objectContaining({ id: primary.workspaceId }),
      expect.objectContaining({
        id: 'blocked',
        trusted: false,
        removable: false,
      }),
      expect.objectContaining({
        id: 'starting',
        trusted: false,
        removable: false,
      }),
    ]);
  });

  it('reports that renaming the primary is limited to the current run', async () => {
    const { handle } = setup();
    expect(
      await handle.projectOperation(
        { action: 'rename', id: primary.workspaceId, name: 'Current run' },
        () => {},
      ),
    ).toMatchObject({
      changed: true,
      persisted: false,
      project: { name: 'Current run' },
      message: expect.stringContaining('until the daemon restarts'),
    });
    expect((await store.read()).workspaces).toEqual([]);
  });

  it('does not register a folder replaced after project approval', async () => {
    const { handle } = setup();
    const path = join(root, 'existing');
    await mkdir(path);
    const approved = prepareLocalProjectTarget(path, 'existing');
    await rename(path, join(root, 'previous'));
    await mkdir(path);
    const result = await handle.projectOperation(
      { action: 'create', kind: 'existing', ...approved },
      () => {},
    );
    expect(result).toHaveProperty('code');
    expect((await store.read()).workspaces).toEqual([]);
  });

  it('creates only the approved folder and reports its path on persistence failure', async () => {
    const { handle } = setup();
    const path = join(root, 'empty');
    vi.spyOn(store, 'add').mockRejectedValueOnce(new Error('disk full'));
    expect(
      await handle.projectOperation(
        { action: 'create', kind: 'empty', path },
        () => {},
      ),
    ).toMatchObject({
      path,
      persisted: false,
      code: 'workspace_registration_store_error',
    });
    expect(await readdir(path)).toEqual([]);
    const second = await handle.projectOperation(
      { action: 'create', kind: 'empty', path },
      () => {},
    );
    expect(second).toMatchObject({ code: 'target_exists' });
    expect(
      await handle.projectOperation(
        { action: 'create', kind: 'existing', path },
        () => {},
      ),
    ).toMatchObject({ persisted: true });
  });

  it('does not persist or publish if the chat loses authority at runtime creation', async () => {
    const path = join(root, 'existing');
    await mkdir(path);
    let active = true;
    const { handle, deps } = setup({
      createWorkspaceRuntime: vi.fn(async (cwd: string) => {
        active = false;
        return makeRuntime(cwd);
      }),
    });
    const result = await handle.projectOperation(
      { action: 'create', kind: 'existing', path },
      () => {
        if (!active) throw new Error('Prompt ended');
      },
    );
    expect(result).toMatchObject({
      code: 'workspace_registration_store_error',
    });
    expect(deps.workspaceRegistry.getByWorkspaceCwd(path)).toBeUndefined();
    expect((await store.read()).workspaces).toEqual([]);
  });

  it('uses the registered workspace identity for rename and non-forced removal', async () => {
    const { handle, deps } = setup();
    const path = join(root, 'existing');
    await mkdir(path);
    await writeFile(join(path, 'sentinel'), 'leave project files in place');
    const created = await handle.projectOperation(
      { action: 'create', kind: 'existing', path },
      () => {},
    );
    const id = created.project!.id;
    expect(
      await handle.projectOperation(
        { action: 'rename', id, name: 'New' },
        () => {},
      ),
    ).toMatchObject({ changed: true, project: { name: 'New' } });
    const getActivity = vi.mocked(deps.runtimeRemoval!.getActivity);
    getActivity.mockReturnValueOnce({
      pendingSessionStarts: 1,
      channelWorkers: 0,
      voiceSessions: 0,
    });
    expect(
      await handle.projectOperation({ action: 'remove', id }, () => {}),
    ).toMatchObject({ code: 'workspace_busy' });
    expect(
      await handle.projectOperation({ action: 'remove', id }, () => {}),
    ).toMatchObject({ changed: true, path });
    expect((await store.read()).workspaces).toEqual([]);
    expect(await readdir(path)).toEqual(['sentinel']);
  });

  it('registers a completed Git clone through the shared workspace admission', async () => {
    const run = vi.fn(async ({ target }: { target: string }) => {
      await writeFile(join(target, 'cloned'), 'contents');
    });
    const { handle } = setup({
      workspaceGitCloner: createWorkspaceGitCloner({ runner: { run } }),
    });
    const path = join(root, 'git-project');
    expect(
      await handle.projectOperation(
        {
          action: 'create',
          kind: 'git',
          path,
          url: 'https://user:secret@example.com/repo',
        },
        () => {},
      ),
    ).toMatchObject({ code: 'invalid_url' });
    expect(run).not.toHaveBeenCalled();
    const result = await handle.projectOperation(
      { action: 'create', kind: 'git', path, url: 'https://example.com/repo' },
      () => {},
    );
    expect(result).toMatchObject({
      jobId: expect.any(String),
      persisted: true,
      project: { path, trusted: false },
    });
    expect(await readdir(path)).toEqual(['cloned']);
  });

  it.each(['empty', 'git'] as const)(
    'keeps the %s target reserved until its own registration starts',
    async (kind) => {
      const { handle } = setup({
        workspaceGitCloner: createWorkspaceGitCloner({
          runner: { run: async () => {} },
        }),
      });
      const parent = join(root, 'project-parent');
      const path = join(parent, 'project');
      await mkdir(parent);
      const fs =
        await vi.importActual<typeof import('node:fs/promises')>(
          'node:fs/promises',
        );
      let statEntered!: () => void;
      let resumeStat!: () => void;
      const entered = new Promise<void>((resolve) => {
        statEntered = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        resumeStat = resolve;
      });
      let paused = false;
      vi.mocked(stat).mockImplementation((async (
        ...args: Parameters<typeof stat>
      ) => {
        if (args[0] === path && !paused) {
          paused = true;
          statEntered();
          await resume;
        }
        return fs.stat(...args);
      }) as typeof stat);

      const creating = handle.projectOperation(
        {
          action: 'create',
          kind,
          path,
          ...(kind === 'git' && { url: 'https://example.com/repo' }),
        },
        () => {},
      );
      try {
        await entered;
        for (const competingPath of [path, parent]) {
          expect(
            await handle.projectOperation(
              { action: 'create', kind: 'existing', path: competingPath },
              () => {},
            ),
          ).toMatchObject({ code: 'workspace_nested' });
        }
      } finally {
        resumeStat();
        await creating;
      }
      expect(await creating).toMatchObject({
        changed: true,
        persisted: true,
        project: { path },
      });
      expect((await store.read()).workspaces).toEqual([path]);
    },
  );

  it('cancels an unfinished Git clone and does not register it', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const runnerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { handle } = setup({
      workspaceGitCloner: createWorkspaceGitCloner({
        runner: {
          run: ({ signal }) =>
            new Promise<void>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
              started();
            }),
        },
      }),
    });
    const path = join(root, 'cancelled');
    const pending = handle.projectOperation(
      { action: 'create', kind: 'git', path, url: 'https://example.com/repo' },
      () => {},
      controller.signal,
    );
    await runnerStarted;
    controller.abort();
    expect(await pending).toMatchObject({ path, code: 'clone_cancelled' });
    expect((await store.read()).workspaces).toEqual([]);
    await expect(readdir(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
