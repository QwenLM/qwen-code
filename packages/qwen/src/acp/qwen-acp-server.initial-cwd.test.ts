/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  access,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  LoadSessionRequest,
  ResumeSessionRequest,
} from '@agentclientprotocol/sdk';
import {
  PRIVATE_PARENT_CAPABILITY_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
  SESSION_INITIAL_CWD_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';
import { AcpServer } from '@qwen-code/cli/acp';
import {
  Config,
  getCwd,
  getOriginalCwd,
  getSessionTranscriptPath,
  listSameRepoTranscriptSessions,
  ModelTransportManager,
  resolveSameRepoTranscriptSession,
  runWithShellSession,
} from '@qwen-code/core';
import { LoadedSettings, type MergedSettings } from '@qwen-code/resource';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
  type SetupQwenAcpServerOptions,
} from './qwen-acp-server.test-helpers.js';

const CAPABILITY = 'parent-secret';
const SESSION_ID = '11111111-1111-4111-8111-11111111111a';
const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');

interface FakeLiveConfig {
  readonly storage: { getProjectRoot: () => string };
  getPermissionMode: () => string;
  isPlanMode: () => boolean;
  getTargetDir: () => string;
  setTargetDir: (dir: string) => void;
  getWorkingDir: () => string;
  setWorkingDir?: (dir: string) => void;
  getSessionArtifactProjectRoot: () => string;
  getWorkspaceContext: () => {
    getDirectories: () => string[];
    setDirectories: (dirs: readonly string[]) => void;
  };
  refreshRuntimeWorkspaceServices: ReturnType<typeof vi.fn>;
  getFileHistoryManager: () => { rebaseCwd: ReturnType<typeof vi.fn> };
}

function makeFakeLiveConfig(
  initialRoot: string,
  options?: {
    readonly extraDirs?: readonly string[];
    readonly allowWorkingDirMutation?: boolean;
  },
): FakeLiveConfig {
  let targetDir = initialRoot;
  let workingDir = initialRoot;
  let directories = [initialRoot, ...(options?.extraDirs ?? [])];
  const rebaseCwd = vi.fn();
  const refreshRuntimeWorkspaceServices = vi.fn();
  const allowMutation = options?.allowWorkingDirMutation ?? true;
  return {
    storage: { getProjectRoot: () => initialRoot },
    getPermissionMode: () => 'default',
    isPlanMode: () => false,
    getTargetDir: () => targetDir,
    setTargetDir: (dir: string) => {
      if (allowMutation) targetDir = dir;
    },
    getWorkingDir: () => workingDir,
    ...(allowMutation
      ? {
          setWorkingDir: (dir: string) => {
            workingDir = dir;
          },
        }
      : {}),
    getSessionArtifactProjectRoot: () => targetDir,
    getWorkspaceContext: () => ({
      getDirectories: () => directories,
      setDirectories: (dirs: readonly string[]) => {
        directories = [...dirs];
      },
    }),
    refreshRuntimeWorkspaceServices,
    getFileHistoryManager: () => ({ rebaseCwd }),
  };
}

async function initTrustedServer(
  options: Omit<SetupQwenAcpServerOptions, 'parentCapability'> = {},
) {
  const ctx = setupQwenAcpServer({
    parentCapability: CAPABILITY,
    ...options,
  });
  await ctx.server.initialize({
    protocolVersion: 1,
    _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: CAPABILITY },
  });
  return ctx;
}

describe('QwenAcpServer initialCwd (#22626)', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let subDir: string;
  let outsideDir: string;
  let originalHome: string | undefined;
  let originalQwenHome: string | undefined;
  let originalTrustedFoldersPath: string | undefined;
  let originalConfigHomeOverride: string | undefined;

  beforeEach(async () => {
    originalHome = process.env['HOME'];
    originalQwenHome = process.env['QWEN_HOME'];
    originalTrustedFoldersPath = process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    originalConfigHomeOverride = (
      globalThis as Record<symbol, string | undefined>
    )[CONFIG_HOME_DIR_OVERRIDE_KEY];
    tmpRoot = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-initial-cwd-')),
    );
    workspaceDir = path.join(tmpRoot, 'workspace');
    subDir = path.join(workspaceDir, 'packages', 'app');
    outsideDir = path.join(tmpRoot, 'outside');
    await mkdir(subDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    // Isolate folder-trust and transcript storage from the host's real home dir.
    const fakeHome = path.join(tmpRoot, 'home');
    await mkdir(fakeHome, { recursive: true });
    process.env['HOME'] = fakeHome;
    delete process.env['QWEN_HOME'];
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    (globalThis as Record<symbol, string | undefined>)[
      CONFIG_HOME_DIR_OVERRIDE_KEY
    ] = path.join(fakeHome, '.qwen');
  });

  afterEach(async () => {
    await disposeCreatedQwenAcpServers();
    vi.restoreAllMocks();
    if (originalConfigHomeOverride === undefined) {
      delete (globalThis as Record<symbol, string | undefined>)[
        CONFIG_HOME_DIR_OVERRIDE_KEY
      ];
    } else {
      (globalThis as Record<symbol, string | undefined>)[
        CONFIG_HOME_DIR_OVERRIDE_KEY
      ] = originalConfigHomeOverride;
    }
    if (originalHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = originalHome;
    }
    if (originalQwenHome === undefined) {
      delete process.env['QWEN_HOME'];
    } else {
      process.env['QWEN_HOME'] = originalQwenHome;
    }
    if (originalTrustedFoldersPath === undefined) {
      delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
    } else {
      process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] =
        originalTrustedFoldersPath;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('honors _meta["qwen.session.initialCwd"] in newSession while keeping storage anchored to workspaceCwd', async () => {
    const liveConfig = makeFakeLiveConfig(workspaceDir, {
      extraDirs: [outsideDir],
    });
    const { server } = await initTrustedServer({
      getLiveConfig: (id) => (id === SESSION_ID ? liveConfig : undefined),
    });
    const superNewSession = vi
      .spyOn(AcpServer.prototype, 'newSession')
      .mockResolvedValue({
        sessionId: SESSION_ID,
        _meta: { existingKey: true },
      });

    const response = await server.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });

    // Harness still opens with workspaceDir so Storage and transcript paths stay anchored there.
    expect(superNewSession).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(liveConfig.getWorkingDir()).toBe(subDir);
    expect(liveConfig.getTargetDir()).toBe(subDir);
    expect(liveConfig.getWorkspaceContext().getDirectories()).toEqual([
      subDir,
      outsideDir,
    ]);
    expect(liveConfig.storage.getProjectRoot()).toBe(workspaceDir);
    expect(liveConfig.getSessionArtifactProjectRoot()).toBe(workspaceDir);
    expect(liveConfig.refreshRuntimeWorkspaceServices).toHaveBeenCalledTimes(1);
    expect(liveConfig.getFileHistoryManager().rebaseCwd).toHaveBeenCalledWith(
      subDir,
    );
    expect(response.sessionId).toBe(SESSION_ID);
    expect(response._meta).toEqual({
      existingKey: true,
      [SESSION_INITIAL_CWD_META_KEY]: subDir,
    });
  });

  it('relocates isolated shell cwd on a real Harness Config while keeping storage anchored to workspaceDir', async () => {
    const emptyFile = () => ({ path: '', settings: {}, originalSettings: {} });
    const loadedSettings = new LoadedSettings(
      {
        merge: (user, project, trusted, local, flag) =>
          ({
            ...user,
            ...(trusted ? project : {}),
            ...(trusted ? local : {}),
            ...flag,
          }) as MergedSettings,
        runtimeValues: (value) => value,
        normalizeOriginal: () => {},
        resolveEnvironment: (value) => value,
        normalizeDisplaySettings: () => {},
        readFile: () => ({ settings: {}, originalSettings: {} }),
      },
      emptyFile(),
      emptyFile(),
      emptyFile(),
      false,
    );
    const realConfig = new Config({
      modelTransportManager: new ModelTransportManager([]),
      loadedSettings,
      cwd: workspaceDir,
      embeddingModel: 'test-embedding',
      targetDir: workspaceDir,
      debugMode: false,
      question: '',
      userMemory: '',
      sessionId: SESSION_ID,
      model: 'test-model',
      usageStatisticsEnabled: false,
      acpMode: true,
    });

    const { server } = await initTrustedServer({
      getLiveConfig: (id) => (id === SESSION_ID ? realConfig : undefined),
    });
    vi.spyOn(AcpServer.prototype, 'newSession').mockResolvedValue({
      sessionId: SESSION_ID,
    });

    const response = await server.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });

    expect(response._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);
    expect(realConfig.getWorkingDir()).toBe(subDir);
    expect(realConfig.getTargetDir()).toBe(subDir);
    expect(runWithShellSession(realConfig, getCwd)).toBe(subDir);
    expect(runWithShellSession(realConfig, getOriginalCwd)).toBe(subDir);
    expect(realConfig.storage.getProjectRoot()).toBe(workspaceDir);
    expect(realConfig.getSessionArtifactProjectRoot()).toBe(workspaceDir);
  });

  it('keeps transcripts restorable and listable in a non-git workspace after cold load without initialCwd', async () => {
    const liveConfig = makeFakeLiveConfig(workspaceDir);
    const { server } = await initTrustedServer({
      getLiveConfig: (id) => (id === SESSION_ID ? liveConfig : undefined),
    });
    const writtenPaths: string[] = [];
    vi.spyOn(AcpServer.prototype, 'newSession').mockImplementation(
      async (params) => {
        // Mirror Harness's transcript placement keyed on the cwd passed to AcpServer.
        const filePath = getSessionTranscriptPath(params.cwd, SESSION_ID);
        writtenPaths.push(filePath);
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(
          filePath,
          `${JSON.stringify({
            type: 'user',
            uuid: '22222222-2222-4222-8222-22222222222b',
            parentUuid: null,
            isSidechain: false,
            timestamp: new Date().toISOString(),
            cwd: params.cwd,
            sessionId: SESSION_ID,
            userType: 'external',
            version: '1.0.0',
            message: { role: 'user', content: 'hello from subdir' },
          })}\n`,
          'utf8',
        );
        return { sessionId: SESSION_ID };
      },
    );

    const created = await server.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });
    expect(created._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);

    const workspaceTranscript = getSessionTranscriptPath(
      workspaceDir,
      SESSION_ID,
    );
    const subDirTranscript = getSessionTranscriptPath(subDir, SESSION_ID);
    try {
      await expect(access(workspaceTranscript)).resolves.toBeUndefined();
      await expect(access(subDirTranscript)).rejects.toThrow();

      // Drive the real Harness non-git resolver and lister with workspaceDir only.
      const listed = await listSameRepoTranscriptSessions({
        currentProjectRoot: workspaceDir,
      });
      expect(listed.map((session) => session.id)).toContain(SESSION_ID);

      const resolved = await resolveSameRepoTranscriptSession(
        workspaceDir,
        SESSION_ID,
      );
      resolved.resumeCandidate?.attempt.finish();
      resolved.resumeAttempt?.finish();
      expect(resolved.sessionPath).toBe(workspaceTranscript);

      const superLoad = vi
        .spyOn(AcpServer.prototype, 'loadSession')
        .mockResolvedValue({});
      const loaded = await server.loadSession({
        sessionId: SESSION_ID,
        cwd: workspaceDir,
        mcpServers: [],
      });
      expect(superLoad).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: workspaceDir }),
      );
      expect(loaded._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
    } finally {
      await Promise.all(writtenPaths.map((file) => rm(file, { force: true })));
    }
  });

  it('checks requested sessionId collisions against workspaceCwd and initialCwd', async () => {
    const { server } = await initTrustedServer();
    const superNewSession = vi
      .spyOn(AcpServer.prototype, 'newSession')
      .mockResolvedValue({ sessionId: SESSION_ID });

    const transcriptPath = getSessionTranscriptPath(subDir, SESSION_ID);
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, '{}\n', 'utf8');
    try {
      await expect(
        server.newSession({
          cwd: workspaceDir,
          mcpServers: [],
          _meta: {
            [REQUESTED_SESSION_ID_META_KEY]: SESSION_ID,
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: subDir,
              allowedRoots: [workspaceDir],
            },
          },
        }),
      ).rejects.toMatchObject({ code: -32602 });
      expect(superNewSession).not.toHaveBeenCalled();
    } finally {
      await rm(transcriptPath, { force: true });
    }
  });

  it('honors and echoes initialCwd on loadSession and resumeSession when live session relocates', async () => {
    let liveConfig = makeFakeLiveConfig(workspaceDir);
    const { server } = await initTrustedServer({
      getLiveConfig: (id) => (id === SESSION_ID ? liveConfig : undefined),
    });
    const superLoad = vi
      .spyOn(AcpServer.prototype, 'loadSession')
      .mockResolvedValue({});
    const superResume = vi
      .spyOn(AcpServer.prototype, 'resumeSession')
      .mockResolvedValue({});

    const loadReq: LoadSessionRequest = {
      sessionId: SESSION_ID,
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    };
    const loadRes = await server.loadSession(loadReq);
    expect(superLoad).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(liveConfig.getWorkingDir()).toBe(subDir);
    expect(liveConfig.getSessionArtifactProjectRoot()).toBe(workspaceDir);
    expect(liveConfig.getFileHistoryManager().rebaseCwd).toHaveBeenCalledWith(
      subDir,
    );
    expect(loadRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);

    liveConfig = makeFakeLiveConfig(workspaceDir);
    const resumeReq: ResumeSessionRequest = {
      sessionId: SESSION_ID,
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    };
    const resumeRes = await server.resumeSession(resumeReq);
    expect(superResume).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(liveConfig.getWorkingDir()).toBe(subDir);
    expect(liveConfig.getSessionArtifactProjectRoot()).toBe(workspaceDir);
    expect(liveConfig.getFileHistoryManager().rebaseCwd).toHaveBeenCalledWith(
      subDir,
    );
    expect(resumeRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);
  });

  it('omits initialCwd echo when live session working directory does not match requested initialCwd', async () => {
    const pinnedConfig = makeFakeLiveConfig(workspaceDir, {
      allowWorkingDirMutation: false,
    });
    const { server } = await initTrustedServer({
      getLiveConfig: (id) => (id === SESSION_ID ? pinnedConfig : undefined),
    });
    vi.spyOn(AcpServer.prototype, 'loadSession').mockResolvedValue({});

    const loadRes = await server.loadSession({
      sessionId: SESSION_ID,
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });
    expect(pinnedConfig.getWorkingDir()).toBe(workspaceDir);
    expect(loadRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
  });

  it('falls back to subDir bucket on loadSession when a legacy transcript exists only in initialCwd', async () => {
    const { server } = await initTrustedServer();
    const superLoad = vi
      .spyOn(AcpServer.prototype, 'loadSession')
      .mockResolvedValue({});
    const subTranscript = getSessionTranscriptPath(subDir, SESSION_ID);
    await mkdir(path.dirname(subTranscript), { recursive: true });
    await writeFile(subTranscript, '{}\n', 'utf8');
    try {
      const loadRes = await server.loadSession({
        sessionId: SESSION_ID,
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: subDir,
            allowedRoots: [workspaceDir],
          },
        },
      });
      expect(superLoad).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: subDir }),
      );
      expect(loadRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(subDir);
    } finally {
      await rm(subTranscript, { force: true });
    }
  });

  it('truncates oversized initialCwd rejection messages to fit ACP JSON-RPC frame limits', async () => {
    const { server } = await initTrustedServer();
    const longMissing = path.join(workspaceDir, 'a'.repeat(1200));
    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: longMissing,
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = (err as { message?: string }).message ?? '';
      return (
        (err as { code?: number }).code === -32002 &&
        Buffer.byteLength(msg, 'utf8') <= 1024
      );
    });
  });

  it('ignores initialCwd when parent is standalone, pending verification, or rejected', async () => {
    const standaloneConfig = makeFakeLiveConfig(workspaceDir);
    const { server: standalone } = setupQwenAcpServer({
      parentCapability: undefined,
      getLiveConfig: (id) => (id === SESSION_ID ? standaloneConfig : undefined),
    });
    const superNewSession = vi
      .spyOn(AcpServer.prototype, 'newSession')
      .mockResolvedValue({ sessionId: SESSION_ID });

    const standaloneRes = await standalone.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });
    expect(superNewSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(standaloneConfig.getWorkingDir()).toBe(workspaceDir);
    expect(standaloneRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();

    // Pending parent (parentCapability configured, initialize never called).
    const pendingConfig = makeFakeLiveConfig(workspaceDir);
    const { server: pending } = setupQwenAcpServer({
      parentCapability: CAPABILITY,
      getLiveConfig: (id) => (id === SESSION_ID ? pendingConfig : undefined),
    });
    const pendingRes = await pending.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });
    expect(superNewSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(pendingConfig.getWorkingDir()).toBe(workspaceDir);
    expect(pendingRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();

    // Rejected parent (initialize called with wrong capability).
    const rejectedConfig = makeFakeLiveConfig(workspaceDir);
    const { server: rejected } = setupQwenAcpServer({
      parentCapability: CAPABILITY,
      getLiveConfig: (id) => (id === SESSION_ID ? rejectedConfig : undefined),
    });
    await expect(
      rejected.initialize({
        protocolVersion: 1,
        _meta: { [PRIVATE_PARENT_CAPABILITY_META_KEY]: 'wrong-secret' },
      }),
    ).rejects.toMatchObject({ code: -32602 });
    const rejectedRes = await rejected.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: {
          path: subDir,
          allowedRoots: [workspaceDir],
        },
      },
    });
    expect(superNewSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ cwd: workspaceDir }),
    );
    expect(rejectedConfig.getWorkingDir()).toBe(workspaceDir);
    expect(rejectedRes._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBeUndefined();
  });

  it.each([
    'not-an-object',
    { path: '' },
    { path: `${subDir}\0bad` },
    { path: subDir, allowedRoots: [] },
    { path: subDir, allowedRoots: [''] },
  ])('rejects malformed initialCwd payload %j with -32602', async (badMeta) => {
    const { server } = await initTrustedServer();
    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: { [SESSION_INITIAL_CWD_META_KEY]: badMeta },
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('rejects missing paths and regular files with directory_not_found (-32002)', async () => {
    const { server } = await initTrustedServer();
    const regularFile = path.join(workspaceDir, 'file.txt');
    await writeFile(regularFile, 'hi', 'utf8');

    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: path.join(workspaceDir, 'missing'),
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });

    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: regularFile,
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });
  });

  it('rejects direct and symlink escapes outside allowedRoots with containment_violation (-32004)', async () => {
    const { server } = await initTrustedServer();
    const escapeLink = path.join(workspaceDir, 'escape-link');
    await symlink(outsideDir, escapeLink);

    for (const target of [outsideDir, escapeLink]) {
      await expect(
        server.newSession({
          cwd: workspaceDir,
          mcpServers: [],
          _meta: {
            [SESSION_INITIAL_CWD_META_KEY]: {
              path: target,
              allowedRoots: [workspaceDir],
            },
          },
        }),
      ).rejects.toMatchObject({
        code: -32004,
        data: { errorKind: 'containment_violation', path: outsideDir },
      });
    }
  });

  it('skips containment when allowedRoots is omitted while still enforcing folder trust', async () => {
    const liveConfig = makeFakeLiveConfig(workspaceDir);
    const { server } = await initTrustedServer({
      getLiveConfig: (id) => (id === SESSION_ID ? liveConfig : undefined),
    });
    vi.spyOn(AcpServer.prototype, 'newSession').mockResolvedValue({
      sessionId: SESSION_ID,
    });

    // Folder trust disabled by default -> omitting allowedRoots allows outsideDir.
    const accepted = await server.newSession({
      cwd: workspaceDir,
      mcpServers: [],
      _meta: {
        [SESSION_INITIAL_CWD_META_KEY]: { path: outsideDir },
      },
    });
    expect(liveConfig.getWorkingDir()).toBe(outsideDir);
    expect(accepted._meta?.[SESSION_INITIAL_CWD_META_KEY]).toBe(outsideDir);

    // Enabling folder trust with outsideDir untrusted rejects even without allowedRoots.
    const qwenDir = path.join(process.env['HOME']!, '.qwen');
    await mkdir(qwenDir, { recursive: true });
    await writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
      'utf8',
    );
    await writeFile(
      path.join(qwenDir, 'trustedFolders.json'),
      JSON.stringify({ [outsideDir]: 'DO_NOT_TRUST' }),
      'utf8',
    );

    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: { path: outsideDir },
        },
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: outsideDir },
    });
  });

  it('rejects untrusted target directories with directory_not_trusted (-32001) when folder trust is enabled', async () => {
    const qwenDir = path.join(process.env['HOME']!, '.qwen');
    await mkdir(qwenDir, { recursive: true });
    await writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
      'utf8',
    );
    await writeFile(
      path.join(qwenDir, 'trustedFolders.json'),
      JSON.stringify({ [subDir]: 'DO_NOT_TRUST' }),
      'utf8',
    );

    const { server } = await initTrustedServer();
    await expect(
      server.newSession({
        cwd: workspaceDir,
        mcpServers: [],
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: subDir,
            allowedRoots: [workspaceDir],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: subDir },
    });
  });
});
