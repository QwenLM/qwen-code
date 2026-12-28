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
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer, type QwenAcpServerOptions } from './qwen-acp-server.js';

const ID = '11111111-1111-4111-8111-11111111111a';

const createdServers: QwenAcpServer[] = [];
const tempDirs: string[] = [];

async function makeSandbox() {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-w2-')),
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

function setup(options: Partial<QwenAcpServerOptions> = {}) {
  const live = new Set<string>();
  const setLanguage = vi.fn(async () => ({ language: 'Chinese' }));
  const setLanguageForAllSessions = vi.fn(() =>
    [...live].map((sessionId) => ({ sessionId, ok: true })),
  );
  const addDirectories = vi.fn(async () => ({
    added: [],
    failed: [],
    directories: [],
  }));
  const removeDirectories = vi.fn(async () => ({
    removed: [],
    failed: [],
    directories: [],
  }));
  const manager = {
    provideHost: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    isLive: (id: string) => live.has(id),
    getActiveSessionIds: () => [...live],
    setLanguage,
    setLanguageForAllSessions,
    addDirectories,
    removeDirectories,
    shutdown: vi.fn(async () => {}),
  };
  const server = new QwenAcpServer(
    {
      argv: {},
      connection: {
        extNotification: vi.fn(async () => {}),
        sessionUpdate: vi.fn(async () => {}),
      },
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    { parentCapability: undefined, toolGuardInstalled: false, ...options },
  );
  vi.spyOn(
    server as unknown as { getCallContext(id: string): unknown },
    'getCallContext',
  ).mockReturnValue({ signal: new AbortController().signal });
  createdServers.push(server);
  return {
    server,
    live,
    setLanguage,
    setLanguageForAllSessions,
    addDirectories,
    removeDirectories,
  };
}

afterEach(async () => {
  while (createdServers.length > 0) await createdServers.pop()?.dispose();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('QwenAcpServer W2 language and workspace directory control methods', () => {
  it('wires qwen/control/session/language to ThreadManager.setLanguage and persists 0.28 settings', async () => {
    const { project, qwenHome } = await makeSandbox();
    const { server, live, setLanguage } = setup({ primaryDirectory: project });
    live.add(ID);

    const result = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.sessionLanguage,
      {
        sessionId: ID,
        language: 'zh',
        syncOutputLanguage: true,
      },
    );

    expect(result).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
      refreshed: true,
    });
    expect(setLanguage).toHaveBeenCalledWith(expect.anything(), ID, 'Chinese');
    const saved = JSON.parse(
      await readFile(path.join(qwenHome, 'settings.json'), 'utf8'),
    ) as { general?: { language?: string; outputLanguage?: string } };
    expect(saved.general).toEqual({
      language: 'zh',
      outputLanguage: 'Chinese',
    });
  });

  it('wires qwen/control/user/language to ThreadManager.setLanguageForAllSessions', async () => {
    const { project } = await makeSandbox();
    const { server, live, setLanguageForAllSessions } = setup({
      primaryDirectory: project,
    });

    // Cold workspace (no live sessions)
    expect(
      await server.extMethod(SERVE_CONTROL_EXT_METHODS.userLanguage, {
        language: 'zh',
        syncOutputLanguage: true,
      }),
    ).toEqual({ language: 'zh', sessions: 0, failed: 0 });
    expect(setLanguageForAllSessions).toHaveBeenCalledWith('Chinese');

    // Live session
    live.add(ID);
    expect(
      await server.extMethod(SERVE_CONTROL_EXT_METHODS.userLanguage, {
        language: 'auto',
        syncOutputLanguage: true,
      }),
    ).toEqual({ language: expect.any(String), sessions: 1, failed: 0 });
    expect(setLanguageForAllSessions).toHaveBeenLastCalledWith(null);
  });

  it('wires qwen/control/workspace/directories to ThreadManager add/remove with persist', async () => {
    const { project, extra } = await makeSandbox();
    const { server, live, addDirectories, removeDirectories } = setup({
      primaryDirectory: project,
    });
    live.add(ID);

    const added = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
      { action: 'add', path: extra },
    );
    expect(added).toEqual({
      primaryDirectory: project,
      directories: [extra],
      changed: true,
      warnings: [],
    });
    expect(addDirectories).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      [extra],
      { persist: true },
    );

    const removed = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceDirectories,
      { action: 'remove', path: extra },
    );
    expect(removed).toEqual({
      primaryDirectory: project,
      directories: [],
      changed: true,
      warnings: [],
    });
    expect(removeDirectories).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      [extra],
      { persist: true },
    );
  });

  it('acknowledges qwen/control/workspace/change directories fan-out on sibling shards without persisting', async () => {
    const { project, extra } = await makeSandbox();
    const { server, live, addDirectories, removeDirectories } = setup({
      primaryDirectory: project,
    });
    live.add(ID);

    const addAck = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceChange,
      {
        v: 1,
        revision: 0,
        kind: 'directories',
        tightening: false,
        cwd: project,
        action: 'add',
        path: extra,
      },
    );
    expect(addAck).toEqual({
      v: 1,
      revision: 0,
      acknowledged: true,
      warnings: [],
    });
    expect(addDirectories).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      [extra],
      { persist: false },
    );

    const removeAck = await server.extMethod(
      SERVE_CONTROL_EXT_METHODS.workspaceChange,
      {
        v: 1,
        revision: 0,
        kind: 'directories',
        tightening: false,
        cwd: project,
        action: 'remove',
        path: extra,
      },
    );
    expect(removeAck).toEqual({
      v: 1,
      revision: 0,
      acknowledged: true,
      warnings: [],
    });
    expect(removeDirectories).toHaveBeenCalledWith(
      expect.anything(),
      ID,
      [extra],
      { persist: false },
    );

    await expect(
      server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
        v: 1,
        revision: 1,
        kind: 'permissions',
        tightening: false,
        cwd: project,
      }),
    ).rejects.toMatchObject({ code: -32601 });
  });

  it('aligns folder-trust gating with standalone vs daemon-spawned ACP sessions', async () => {
    const { project, qwenHome, extra } = await makeSandbox();
    await mkdir(path.join(project, '.qwen'), { recursive: true });
    await writeFile(
      path.join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    await writeFile(
      path.join(qwenHome, 'trustedFolders.json'),
      JSON.stringify({ [project]: 'DO_NOT_TRUST' }),
    );
    await writeFile(
      path.join(project, '.qwen', 'settings.json'),
      JSON.stringify({ general: { outputLanguage: 'Chinese' } }),
    );

    // Standalone ACP (no parentCapability): matches headless session trust.
    const standalone = setup({
      primaryDirectory: project,
      parentCapability: undefined,
    });
    standalone.live.add(ID);
    await standalone.server.extMethod(SERVE_CONTROL_EXT_METHODS.userLanguage, {
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(standalone.setLanguageForAllSessions).toHaveBeenCalledWith(
      'Chinese',
    );

    // Daemon-spawned ACP (parentCapability set): gates by legacyFolderTrust.
    const daemon = setup({
      primaryDirectory: project,
      parentCapability: 'daemon-secret',
    });
    daemon.live.add(ID);
    await daemon.server.extMethod(SERVE_CONTROL_EXT_METHODS.userLanguage, {
      language: 'en',
      syncOutputLanguage: true,
      scope: 'workspace',
      outputOnly: true,
    });
    expect(daemon.setLanguageForAllSessions).toHaveBeenCalledWith(null);
    await expect(
      daemon.server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceDirectories, {
        action: 'add',
        path: extra,
      }),
    ).rejects.toMatchObject({
      code: -32005,
      data: { errorKind: 'untrusted_workspace' },
    });
  });
});
