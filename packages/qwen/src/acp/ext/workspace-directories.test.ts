/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceDirectoriesHandler,
  handleWorkspaceDirectories,
  handleWorkspaceDirectoryChange,
  type WorkspaceDirectoriesHost,
} from './workspace-directories.js';

const tempDirs: string[] = [];

async function makeSandbox() {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-ws-dirs-')),
  );
  tempDirs.push(root);
  const home = path.join(root, 'home');
  const qwenHome = path.join(home, '.qwen');
  const project = path.join(root, 'project');
  const extra = path.join(root, 'extra');
  await Promise.all(
    [home, qwenHome, project, extra].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
  vi.stubEnv('HOME', home);
  vi.stubEnv('QWEN_HOME', qwenHome);
  return { root, home, qwenHome, project, extra };
}

function makeHost(
  project: string,
  overrides: Partial<WorkspaceDirectoriesHost> = {},
) {
  const addDirectories = vi.fn(async () => ({ failed: [], warnings: [] }));
  const removeDirectories = vi.fn(async () => ({ failed: [], warnings: [] }));
  const host: WorkspaceDirectoriesHost = {
    getPrimaryDirectory: () => project,
    getActiveSessionIds: () => [],
    addDirectories,
    removeDirectories,
    isTrusted: () => true,
    ...overrides,
  };
  return { host, addDirectories, removeDirectories };
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('qwen/control/workspace/directories', () => {
  it.each([
    { action: 'replace', path: '/tmp/a' },
    { action: 'add', path: '' },
    { action: 'add', path: '/tmp/bad\0path' },
    { action: 'add', path: 'relative/path' },
    { action: 'remove', path: '' },
  ])('rejects invalid params %j', async (params) => {
    const { project } = await makeSandbox();
    const { host } = makeHost(project);
    await expect(
      handleWorkspaceDirectories(params, host),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('rejects untrusted workspaces', async () => {
    const { project, extra } = await makeSandbox();

    await expect(
      handleWorkspaceDirectories(
        { action: 'add', path: extra },
        makeHost(project, { isTrusted: () => false }).host,
      ),
    ).rejects.toMatchObject({
      code: -32005,
      data: { errorKind: 'untrusted_workspace' },
    });
  });

  it('rejects home-rooted workspaces', async () => {
    const { home, extra } = await makeSandbox();
    const { host } = makeHost(home);
    await expect(
      handleWorkspaceDirectories({ action: 'add', path: extra }, host),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'directory_management_unsupported' },
    });
  });

  it('rejects workspaces whose .qwen config dir resolves to the global config dir', async () => {
    const { project, qwenHome, extra } = await makeSandbox();
    vi.stubEnv('QWEN_HOME', path.join(project, '.qwen'));
    await expect(
      handleWorkspaceDirectories(
        { action: 'add', path: extra },
        makeHost(project).host,
      ),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'directory_management_unsupported' },
    });

    vi.stubEnv('QWEN_HOME', qwenHome);
    await symlink(qwenHome, path.join(project, '.qwen'));
    await expect(
      handleWorkspaceDirectories(
        { action: 'add', path: extra },
        makeHost(project).host,
      ),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'directory_management_unsupported' },
    });
  });

  it('rejects adding missing directories, non-directories, and the primary directory', async () => {
    const { project } = await makeSandbox();
    const { host } = makeHost(project);

    await expect(
      handleWorkspaceDirectories(
        { action: 'add', path: path.join(project, 'missing') },
        host,
      ),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });

    const filePath = path.join(project, 'note.txt');
    await writeFile(filePath, 'hi');
    await expect(
      handleWorkspaceDirectories({ action: 'add', path: filePath }, host),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });

    await expect(
      handleWorkspaceDirectories({ action: 'add', path: project }, host),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'primary_directory' },
    });

    await expect(
      handleWorkspaceDirectories({ action: 'remove', path: project }, host),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'initial_directory' },
    });
  });

  it('adds, deduplicates, and removes extra directories in a cold workspace while migrating shadow permissions.additionalDirectories', async () => {
    const { root, project, extra } = await makeSandbox();
    const legacyExtra = path.join(root, 'legacy-extra');
    await mkdir(legacyExtra, { recursive: true });
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({ permissions: { additionalDirectories: [legacyExtra] } }),
    );
    const { host, addDirectories, removeDirectories } = makeHost(project);

    const added = await handleWorkspaceDirectories(
      { action: 'add', path: extra },
      host,
    );
    expect(added).toEqual({
      primaryDirectory: project,
      directories: [legacyExtra, extra],
      changed: true,
      warnings: [],
    });
    expect(addDirectories).not.toHaveBeenCalled();

    const persistedAfterAdd = JSON.parse(
      await readFile(settingsPath, 'utf8'),
    ) as Record<string, unknown>;
    expect(persistedAfterAdd['context']).toEqual({
      includeDirectories: [legacyExtra, extra],
    });
    expect(persistedAfterAdd['permissions']).toBeUndefined();

    const duplicate = await handleWorkspaceDirectories(
      { action: 'add', path: extra },
      host,
    );
    expect(duplicate).toEqual({
      primaryDirectory: project,
      directories: [legacyExtra, extra],
      changed: false,
      warnings: [],
    });

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: extra },
      host,
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [legacyExtra],
      changed: true,
      warnings: [],
    });
    expect(removeDirectories).not.toHaveBeenCalled();

    const persistedAfterRemove = JSON.parse(
      await readFile(settingsPath, 'utf8'),
    ) as Record<string, unknown>;
    expect(persistedAfterRemove['context']).toEqual({
      includeDirectories: [legacyExtra],
    });
  });

  it('preserves permissions.additionalDirectories alongside context.includeDirectories and supports removing kernel-only entries', async () => {
    const { root, project, extra } = await makeSandbox();
    const sub = path.join(project, 'sub');
    const addedDir = path.join(root, 'added-dir');
    await Promise.all([
      mkdir(sub, { recursive: true }),
      mkdir(addedDir, { recursive: true }),
    ]);
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({
        permissions: { additionalDirectories: [extra] },
        context: { includeDirectories: ['./sub'] },
      }),
    );
    const { host } = makeHost(project);

    const added = await handleWorkspaceDirectories(
      { action: 'add', path: addedDir },
      host,
    );
    expect(added).toEqual({
      primaryDirectory: project,
      directories: [sub, extra, addedDir],
      changed: true,
      warnings: [],
    });
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(saved['context']).toEqual({
      includeDirectories: ['./sub', extra, addedDir],
    });
    expect(saved['permissions']).toBeUndefined();

    // Removing a kernel-only entry removes it and clears the shadow key.
    await writeFile(
      settingsPath,
      JSON.stringify({ permissions: { additionalDirectories: [extra] } }),
    );
    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: extra },
      host,
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [],
      changed: true,
      warnings: [],
    });
    const savedAfterRemove = JSON.parse(
      await readFile(settingsPath, 'utf8'),
    ) as Record<string, unknown>;
    expect(savedAfterRemove['context']).toEqual({ includeDirectories: [] });
    expect(savedAfterRemove['permissions']).toBeUndefined();
  });

  it('announces unshadowed context.includeDirectories entries to existing live sessions when migrating off permissions.additionalDirectories', async () => {
    const { root, project, extra } = await makeSandbox();
    const sub = path.join(project, 'sub');
    const addedDir = path.join(root, 'added-dir');
    await Promise.all([
      mkdir(sub, { recursive: true }),
      mkdir(addedDir, { recursive: true }),
    ]);
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({
        permissions: { additionalDirectories: [extra] },
        context: { includeDirectories: ['./sub'] },
      }),
    );
    const { host, addDirectories, removeDirectories } = makeHost(project, {
      getActiveSessionIds: () => ['s1'],
    });

    const added = await handleWorkspaceDirectories(
      { action: 'add', path: addedDir },
      host,
    );
    expect(added.directories).toEqual([sub, extra, addedDir]);
    expect(addDirectories).toHaveBeenCalledWith('s1', [sub, addedDir], {
      persist: true,
    });

    // Removing the shadow entry also announces surviving unshadowed entries.
    addDirectories.mockClear();
    await writeFile(
      settingsPath,
      JSON.stringify({
        permissions: { additionalDirectories: [extra] },
        context: { includeDirectories: ['./sub'] },
      }),
    );
    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: extra },
      host,
    );
    expect(removed.directories).toEqual([sub]);
    expect(removeDirectories).toHaveBeenCalledWith('s1', [extra], {
      persist: true,
    });
    expect(addDirectories).toHaveBeenCalledWith('s1', [sub], {
      persist: false,
    });
  });

  it('matches and removes entries using ${VAR:-DEFAULT} and workspace .env placeholders', async () => {
    const { root, project } = await makeSandbox();
    const store = path.join(root, 'store');
    await mkdir(store, { recursive: true });
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({
        context: {
          includeDirectories: [`\${DATA_DIR:-${root}}/store`],
        },
      }),
    );
    const { host } = makeHost(project);

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: store },
      host,
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [],
      changed: true,
      warnings: [],
    });
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      context: { includeDirectories: string[] };
    };
    expect(saved.context.includeDirectories).toEqual([]);

    // Workspace .qwen/.env variables also expand when matching.
    await writeFile(
      path.join(project, '.qwen', '.env'),
      `CUSTOM_DATA_ROOT=${root}\n`,
    );
    await writeFile(
      settingsPath,
      JSON.stringify({
        context: { includeDirectories: ['${CUSTOM_DATA_ROOT}/store'] },
      }),
    );
    const removedFromDotEnv = await handleWorkspaceDirectories(
      { action: 'remove', path: store },
      host,
    );
    expect(removedFromDotEnv).toEqual({
      primaryDirectory: project,
      directories: [],
      changed: true,
      warnings: [],
    });
  });

  it('preserves original spelling of remaining entries and allows removing deleted directories', async () => {
    const { project, extra } = await makeSandbox();
    const kept = path.join(project, 'sub');
    const deleted = path.join(project, 'gone');
    await mkdir(kept, { recursive: true });
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({
        context: { includeDirectories: ['./sub', './gone'] },
      }),
    );
    const { host } = makeHost(project);

    const added = await handleWorkspaceDirectories(
      { action: 'add', path: extra },
      host,
    );
    expect(added.changed).toBe(true);
    expect(added.directories).toEqual([kept, deleted, extra]);

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: './gone' },
      host,
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [kept, extra],
      changed: true,
      warnings: [],
    });
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      context: { includeDirectories: string[] };
    };
    expect(saved.context.includeDirectories).toEqual(['./sub', extra]);
  });

  it('applies changes to all live sessions and surfaces per-session failures as warnings', async () => {
    const { project, extra } = await makeSandbox();
    const addDirectories = vi.fn(async (sid: string) =>
      sid === 's2'
        ? { failed: [], warnings: ['memory refresh skipped'] }
        : { failed: [], warnings: [] },
    );
    const removeDirectories = vi.fn(async (sid: string) =>
      sid === 's1'
        ? {
            failed: [
              {
                path: extra,
                error: `Cannot remove the working directory: ${extra}`,
              },
            ],
            warnings: [],
          }
        : { failed: [], warnings: [] },
    );
    const { host } = makeHost(project, {
      getActiveSessionIds: () => ['s1', 's2'],
      addDirectories,
      removeDirectories,
    });

    const added = await handleWorkspaceDirectories(
      { action: 'add', path: extra },
      host,
    );
    expect(addDirectories).toHaveBeenCalledWith('s1', [extra], {
      persist: true,
    });
    expect(addDirectories).toHaveBeenCalledWith('s2', [extra], {
      persist: true,
    });
    expect(added.warnings).toEqual(['memory refresh skipped']);

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: extra },
      host,
    );
    expect(removeDirectories).toHaveBeenCalledWith('s1', [extra], {
      persist: true,
    });
    expect(removeDirectories).toHaveBeenCalledWith('s2', [extra], {
      persist: true,
    });
    expect(removed.warnings).toEqual([
      `Cannot remove the working directory: ${extra}`,
    ]);
  });

  it('degrades throwing per-session directory mutations into warnings and still notifies remaining sessions', async () => {
    const { project, extra } = await makeSandbox();
    const addDirectories = vi.fn(async (sid: string) => {
      if (sid === 's2') throw new Error('EACCES');
      return { failed: [], warnings: [] };
    });
    const removeDirectories = vi.fn(async (sid: string) => {
      if (sid === 's2') throw new Error('EPERM');
      return { failed: [], warnings: [] };
    });
    const { host } = makeHost(project, {
      getActiveSessionIds: () => ['s1', 's2', 's3'],
      addDirectories,
      removeDirectories,
    });

    const added = await handleWorkspaceDirectories(
      { action: 'add', path: extra },
      host,
    );
    expect(added.changed).toBe(true);
    expect(added.warnings).toEqual(['EACCES']);
    expect(addDirectories).toHaveBeenCalledTimes(3);
    expect(addDirectories).toHaveBeenCalledWith('s1', [extra], {
      persist: true,
    });
    expect(addDirectories).toHaveBeenCalledWith('s3', [extra], {
      persist: true,
    });
    const saved = JSON.parse(
      await readFile(path.join(project, '.qwen', 'settings.json'), 'utf8'),
    ) as { context: { includeDirectories: string[] } };
    expect(saved.context.includeDirectories).toEqual([extra]);

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: extra },
      host,
    );
    expect(removed.changed).toBe(true);
    expect(removed.warnings).toEqual(['EPERM']);
    expect(removeDirectories).toHaveBeenCalledTimes(3);
    expect(removeDirectories).toHaveBeenCalledWith('s3', [extra], {
      persist: true,
    });
  });

  it('throws settings_reload_failed when workspace settings.json is malformed', async () => {
    const { project, extra } = await makeSandbox();
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, '{ invalid json');
    const { host } = makeHost(project);

    await expect(
      handleWorkspaceDirectories({ action: 'add', path: extra }, host),
    ).rejects.toMatchObject({
      code: -32603,
      data: { errorKind: 'settings_reload_failed' },
    });
  });

  it('removes a deleted relative entry via its canonical path even under a symlinked workspace root', async () => {
    const { root, project } = await makeSandbox();
    const linkedProject = path.join(root, 'project-link');
    await symlink(project, linkedProject);
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({ context: { includeDirectories: ['./gone'] } }),
    );
    const { host } = makeHost(linkedProject);

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: path.join(project, 'gone') },
      host,
    );
    expect(removed).toEqual({
      primaryDirectory: linkedProject,
      directories: [],
      changed: true,
      warnings: [],
    });
  });

  it('serializes concurrent workspace directory additions without dropping entries', async () => {
    const { root, project, extra } = await makeSandbox();
    const extraTwo = path.join(root, 'extra-two');
    await mkdir(extraTwo, { recursive: true });
    const handler = createWorkspaceDirectoriesHandler(makeHost(project).host);

    await Promise.all([
      handler({ action: 'add', path: extra }),
      handler({ action: 'add', path: extraTwo }),
    ]);

    const saved = JSON.parse(
      await readFile(path.join(project, '.qwen', 'settings.json'), 'utf8'),
    ) as { context: { includeDirectories: string[] } };
    expect(saved.context.includeDirectories).toEqual([extra, extraTwo]);
  });

  it('refuses to overwrite global settings when workspace .qwen/settings.json symlinks to it', async () => {
    const { project, qwenHome, extra } = await makeSandbox();
    const globalSettingsPath = path.join(qwenHome, 'settings.json');
    const globalOriginal = JSON.stringify({
      general: { language: 'zh' },
      permissions: { additionalDirectories: ['/global/only'] },
    });
    await writeFile(globalSettingsPath, globalOriginal);
    await mkdir(path.join(project, '.qwen'), { recursive: true });
    await symlink(
      globalSettingsPath,
      path.join(project, '.qwen', 'settings.json'),
    );

    await expect(
      handleWorkspaceDirectories(
        { action: 'add', path: extra },
        makeHost(project).host,
      ),
    ).rejects.toThrow(/outside its write scope/i);
    expect(await readFile(globalSettingsPath, 'utf8')).toBe(globalOriginal);
  });

  it('expands %userprofile% entries when deduplicating and removing directories', async () => {
    const { home, project } = await makeSandbox();
    const homeExtra = path.join(home, 'extra');
    await mkdir(homeExtra, { recursive: true });
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(
      settingsPath,
      JSON.stringify({
        context: { includeDirectories: ['%userprofile%/extra'] },
      }),
    );
    const { host } = makeHost(project);

    const dup = await handleWorkspaceDirectories(
      { action: 'add', path: homeExtra },
      host,
    );
    expect(dup).toEqual({
      primaryDirectory: project,
      directories: [homeExtra],
      changed: false,
      warnings: [],
    });

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: homeExtra },
      host,
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [],
      changed: true,
      warnings: [],
    });
  });

  it('treats a 0-byte workspace settings.json as empty on read instead of failing with settings_reload_failed', async () => {
    const { project, extra } = await makeSandbox();
    const settingsPath = path.join(project, '.qwen', 'settings.json');
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, '');

    const removed = await handleWorkspaceDirectories(
      { action: 'remove', path: extra },
      makeHost(project).host,
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [],
      changed: false,
      warnings: [],
    });
  });

  it('applies workspace/change directories on sibling shards without persisting and rejects unported kinds with -32601', async () => {
    const { project, extra } = await makeSandbox();
    const addDirectories = vi.fn(async () => ({ failed: [], warnings: [] }));
    const removeDirectories = vi.fn(async () => ({
      failed: [],
      warnings: ['busy'],
    }));
    const { host } = makeHost(project, {
      getActiveSessionIds: () => ['s1'],
      addDirectories,
      removeDirectories,
    });

    const addAck = await handleWorkspaceDirectoryChange(
      {
        v: 1,
        revision: 0,
        tightening: false,
        cwd: project,
        kind: 'directories',
        action: 'add',
        path: extra,
      },
      host,
    );
    expect(addAck).toEqual({
      v: 1,
      revision: 0,
      acknowledged: true,
      warnings: [],
    });
    expect(addDirectories).toHaveBeenCalledWith('s1', [extra], {
      persist: false,
    });

    const removeAck = await handleWorkspaceDirectoryChange(
      {
        v: 1,
        revision: 2,
        tightening: false,
        cwd: project,
        kind: 'directories',
        action: 'remove',
        path: extra,
      },
      host,
    );
    expect(removeAck).toEqual({
      v: 1,
      revision: 2,
      acknowledged: true,
      warnings: ['busy'],
    });
    expect(removeDirectories).toHaveBeenCalledWith('s1', [extra], {
      persist: false,
    });

    await expect(
      handleWorkspaceDirectoryChange(
        {
          v: 1,
          revision: 1,
          tightening: false,
          cwd: project,
          kind: 'permissions',
          scope: 'workspace',
        },
        host,
      ),
    ).rejects.toMatchObject({ code: -32601 });
  });
});
