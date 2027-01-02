/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockDebugLogger,
  mockExtensionManagerState,
} from './__tests__/acp-agent-mocks.js';
import {
  makeMemorySettings,
  mockConfig,
  mockArgv,
  capturedAgentFactory,
  type AgentLike,
  makeCoreSettings,
  bootCoreSettingsAgent,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, symlinkSync, unlinkSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runAcpAgent } from './acpAgent.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { updateOutputLanguageFile } from '@qwen-code/serve/support/i18n/languageUtils.js';

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('qwen/settings extension methods read and update user memory settings', async () => {
    const settings = makeMemorySettings(
      {
        enableManagedAutoMemory: false,
        enableManagedAutoDream: 'invalid',
      },
      {
        enableManagedAutoMemory: true,
        enableManagedAutoDream: true,
      },
    );
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await expect(agent.extMethod('qwen/settings/getPath', {})).resolves.toEqual(
      {
        path: '/home/test/.qwen/settings.json',
      },
    );
    await expect(
      agent.extMethod('qwen/settings/getMemory', {}),
    ).resolves.toEqual({
      settings: {
        enableManagedAutoMemory: true,
        enableManagedAutoDream: true,
        enableAutoSkill: false,
        autoSkillConfirm: true,
        enableTeamMemory: false,
        enableTeamMemorySync: false,
      },
    });
    await expect(
      agent.extMethod('qwen/settings/getMemoryPaths', {
        cwd: '/tmp/qwen-memory-cwd-test',
        projectRoot: '/tmp/qwen-memory-root-test',
      }),
    ).resolves.toEqual({
      paths: {
        userMemoryFile: path.join('/tmp/qwen-global-test', 'QWEN.md'),
        projectMemoryFile: path.join('/tmp/qwen-memory-cwd-test', 'QWEN.md'),
        autoMemoryDir: '/tmp/qwen-memory-root-test/.qwen/memory',
      },
    });
    await expect(
      agent.extMethod('qwen/settings/setMemory', {
        updates: {
          enableManagedAutoDream: true,
          enableAutoSkill: true,
        },
      }),
    ).resolves.toEqual({
      settings: {
        enableManagedAutoMemory: true,
        enableManagedAutoDream: true,
        enableAutoSkill: true,
        autoSkillConfirm: true,
        enableTeamMemory: false,
        enableTeamMemorySync: false,
      },
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'memory.enableManagedAutoDream',
      true,
    );
    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'memory.enableAutoSkill',
      true,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings setCoreValue syncs output language rule file', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    await agent.extMethod('qwen/settings/setCoreValue', {
      scope: 'user',
      key: 'general.outputLanguage',
      value: 'Japanese',
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'general.outputLanguage',
      'Japanese',
    );
    expect(updateOutputLanguageFile).toHaveBeenCalledWith('Japanese');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings setCoreValue still resolves when the output language rule file write fails', async () => {
    const settings = makeCoreSettings();
    vi.mocked(loadSettings).mockReturnValue(settings);
    const agentPromise = runAcpAgent(mockConfig, settings, mockArgv);

    await vi.waitFor(() => expect(capturedAgentFactory).toBeDefined());

    const agent = capturedAgentFactory!({
      get closed() {
        return mockConnectionState.promise;
      },
    }) as AgentLike;

    // output-language.md is a best-effort mirror of an already-persisted
    // setting, so a filesystem failure here (EACCES/EROFS on an unwritable
    // ~/.qwen) must not fail the whole route. `mockImplementationOnce` keeps
    // the throwing implementation from leaking into later tests, since
    // `beforeEach` only clears call records and not implementations.
    vi.mocked(updateOutputLanguageFile).mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    await agent.extMethod('qwen/settings/setCoreValue', {
      scope: 'user',
      key: 'general.outputLanguage',
      value: 'Japanese',
    });

    // Reaching this line is the point: the route resolved instead of rejecting
    // with an opaque internal error.
    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'general.outputLanguage',
      'Japanese',
    );
    // The setting stayed persisted at user scope - no rollback.
    expect(settings.user.settings['general']).toEqual({
      outputLanguage: 'Japanese',
    });
    expect(updateOutputLanguageFile).toHaveBeenCalledWith('Japanese');
    // ...and the swallowed failure was logged rather than lost.
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      'Failed to write output-language.md:',
      expect.any(Error),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings getCore resolves the bootstrap target dir when cwd and sessionId are omitted', async () => {
    const settings = makeCoreSettings();
    // The no-sessionId fallback is the branch every in-repo caller actually
    // takes (`serve/workspace-service/index.ts` sends `cwd` and no
    // `sessionId`). Pin it with a distinct target dir so a revert to
    // `process.cwd()` goes red.
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/boot-workspace-pin');
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod('qwen/settings/getCore', {});
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      '/boot-workspace-pin',
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings handlers resolve the active session target dir when cwd is omitted', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // The bootstrap Config stays at the project root (`mockConfig`); the
    // requesting session's own Config points at a worktree. Its live cwd has
    // moved into a subdirectory (post `session/cd`), but its bound storage
    // still resolves the admission worktree root — that stable root, not the
    // live cwd, is what the handlers must load settings for.
    const worktreeRoot = '/work/project/.qwen/worktrees/slug-a';
    const autoMemoryDir = '/runtime/projects/launch/memory';
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      'worktree-session',
      {
        getId: () => 'worktree-session',
        getConfig: () => ({
          ...mockConfig,
          getTargetDir: vi
            .fn()
            .mockReturnValue(`${worktreeRoot}/packages/core`),
          getProjectRoot: () => `${worktreeRoot}/packages/core`,
          getProjectAutoMemoryRoot: () => autoMemoryDir,
          storage: { getProjectRoot: () => worktreeRoot },
        }),
      },
    );

    await agent.extMethod('qwen/settings/getCore', {
      sessionId: 'worktree-session',
    });
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      worktreeRoot,
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );
    expect(vi.mocked(ExtensionManager)).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceDir: worktreeRoot }),
    );

    await agent.extMethod('qwen/settings/setCoreValue', {
      sessionId: 'worktree-session',
      scope: 'workspace',
      key: 'model.name',
      value: 'qwen3.7-max',
    });
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      worktreeRoot,
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    // MCP and hook writes are workspace-global by contract: their status and
    // reload routes resolve only the bootstrap workspace, so these handlers
    // deliberately do not resolve `sessionId` — a session-scoped write would
    // be answered "saved" while no route ever lists or applies it.
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/boot-workspace');

    await agent.extMethod('qwen/settings/setMcpServer', {
      sessionId: 'worktree-session',
      scope: 'workspace',
      name: 'local',
      server: {
        transport: 'stdio',
        command: 'node',
        versionNegotiation: 'auto',
      },
    });
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      '/boot-workspace',
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    await agent.extMethod('qwen/settings/setHook', {
      sessionId: 'worktree-session',
      scope: 'workspace',
      event: 'PreToolUse',
      hook: { hooks: [{ type: 'command', command: 'echo hi' }] },
    });
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      '/boot-workspace',
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    // getMemoryPaths must resolve through the same helper as getMemory /
    // setMemory, so the project memory file points at the worktree rather
    // than the daemon's boot directory.
    const memoryPaths = (await agent.extMethod('qwen/settings/getMemoryPaths', {
      sessionId: 'worktree-session',
    })) as { paths: { projectMemoryFile: string; autoMemoryDir: string } };
    expect(memoryPaths.paths.projectMemoryFile).toBe(
      path.join(worktreeRoot, 'QWEN.md'),
    );
    expect(memoryPaths.paths.autoMemoryDir).toBe(autoMemoryDir);

    // An explicit cwd still wins over the session target dir.
    await agent.extMethod('qwen/settings/getCore', { cwd: '/explicit' });
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      '/explicit',
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not repoint the process-wide settings cache for a session-scoped read', async () => {
    const bootstrapSettings = makeCoreSettings();
    const worktreeSettings = makeCoreSettings();
    const { agent, agentPromise } =
      await bootCoreSettingsAgent(bootstrapSettings);

    const worktreeRoot = '/work/project/.qwen/worktrees/slug-a';
    vi.mocked(loadSettings).mockImplementation(
      (cwd) =>
        (path.resolve(cwd ?? '') === path.resolve(worktreeRoot)
          ? worktreeSettings
          : bootstrapSettings) as LoadedSettings,
    );

    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      'worktree-session',
      {
        getId: () => 'worktree-session',
        getConfig: () => ({
          ...mockConfig,
          getTargetDir: vi.fn().mockReturnValue(worktreeRoot),
          storage: { getProjectRoot: () => worktreeRoot },
        }),
      },
    );

    await agent.extMethod('qwen/settings/getCore', {
      sessionId: 'worktree-session',
    });

    // A bare sessionId read must stay request-local: the process-wide cache
    // (read by workspaceReload / getPath / workspace status) must still hold
    // the bootstrap workspace's instance, not the worktree's.
    expect((agent as unknown as { settings: LoadedSettings }).settings).toBe(
      bootstrapSettings,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not fan out a workspace-scoped setRules delta to sessions in other workspaces', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const worktreeRoot = '/work/project/.qwen/worktrees/slug-a';
    const otherRoot = '/work/project';
    const requestingPm = {
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    };
    const otherPm = {
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    };
    const sessions = (agent as unknown as { sessions: Map<string, unknown> })
      .sessions;
    sessions.set('worktree-session', {
      getId: () => 'worktree-session',
      getConfig: () => ({
        ...mockConfig,
        // The requesting session has `session/cd`-ed into a subdirectory:
        // its live cwd differs from its admission root. The workspace filter
        // must key on the stable admission root (`storage.getProjectRoot()`),
        // not the live `getTargetDir()`, or the requesting session would be
        // skipped by its own fan-out.
        getTargetDir: vi.fn().mockReturnValue(`${worktreeRoot}/packages/core`),
        storage: { getProjectRoot: () => worktreeRoot },
        getPermissionManager: () => requestingPm,
      }),
    });
    sessions.set('other-session', {
      getId: () => 'other-session',
      getConfig: () => ({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue(otherRoot),
        storage: { getProjectRoot: () => otherRoot },
        getPermissionManager: () => otherPm,
      }),
    });

    await agent.extMethod('qwen/permissions/setRules', {
      sessionId: 'worktree-session',
      scope: 'workspace',
      ruleType: 'allow',
      rules: ['Bash(git push:*)'],
    });

    // The requesting session's manager is synced; the other workspace's is not.
    expect(requestingPm.addPersistentRule).toHaveBeenCalledWith(
      'Bash(git push:*)',
      'allow',
    );
    expect(otherPm.addPersistentRule).not.toHaveBeenCalled();
    expect(otherPm.removePersistentRule).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('rejects a workspace change with an invalid revision or kind', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
        v: 1,
        revision: 1.5,
        kind: 'permissions',
      }),
    ).rejects.toThrow('Invalid workspace change');
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
        v: 1,
        revision: 1,
        kind: 42,
      }),
    ).rejects.toThrow('Invalid workspace change');
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
        v: 1,
        revision: 1,
        kind: 'bogus',
      }),
    ).rejects.toThrow('Unknown workspace change kind: bogus');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('delivers a user-scope permission change to a worktree session', async () => {
    let mergedSettings: Record<string, unknown> = {
      permissions: { allow: [], ask: [], deny: [] },
    };
    let userSettings: Record<string, unknown> = {
      permissions: { allow: [], ask: [], deny: [] },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      forScope: vi.fn(() => ({ settings: userSettings })),
      reloadScopesFromDiskAtomically: vi.fn(() => {
        userSettings = {
          permissions: { allow: [], ask: [], deny: ['Bash(rm -rf:*)'] },
        };
        mergedSettings = {
          permissions: { allow: [], ask: [], deny: ['Bash(rm -rf:*)'] },
        };
        return true;
      }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const root = '/work/project';
    const worktreeRoot = `${root}/.qwen/worktrees/slug-a`;
    const makeManager = () => ({
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    });
    const rootManager = makeManager();
    const worktreeManager = makeManager();
    const sessions = (agent as unknown as { sessions: Map<string, unknown> })
      .sessions;
    const liveSession = (
      id: string,
      admissionRoot: string,
      manager: ReturnType<typeof makeManager>,
    ) => ({
      getId: () => id,
      isIdle: () => true,
      cancelPendingPrompt: vi.fn(),
      getConfig: () => ({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue(admissionRoot),
        storage: { getProjectRoot: () => admissionRoot },
        getPermissionManager: () => manager,
      }),
    });
    sessions.set(
      'root-session',
      liveSession('root-session', root, rootManager),
    );
    sessions.set(
      'worktree-session',
      liveSession('worktree-session', worktreeRoot, worktreeManager),
    );

    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
      v: 1,
      revision: 1,
      kind: 'permissions',
      tightening: true,
      cwd: root,
      scope: 'user',
    });

    expect(rootManager.addPersistentRule).toHaveBeenCalledWith(
      'Bash(rm -rf:*)',
      'deny',
    );
    expect(worktreeManager.addPersistentRule).toHaveBeenCalledWith(
      'Bash(rm -rf:*)',
      'deny',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('keeps a workspace-scope permission change out of a worktree session', async () => {
    let mergedSettings: Record<string, unknown> = {
      permissions: { allow: [], ask: [], deny: [] },
    };
    let workspaceSettings: Record<string, unknown> = {
      permissions: { allow: [], ask: [], deny: [] },
    };
    const settings = {
      get merged() {
        return mergedSettings;
      },
      forScope: vi.fn(() => ({ settings: workspaceSettings })),
      reloadScopesFromDiskAtomically: vi.fn(() => {
        workspaceSettings = {
          permissions: { allow: [], ask: [], deny: ['Bash(git push:*)'] },
        };
        mergedSettings = {
          permissions: { allow: [], ask: [], deny: ['Bash(git push:*)'] },
        };
        return true;
      }),
      getSystemHooks: vi.fn().mockReturnValue(undefined),
      getUserHooks: vi.fn().mockReturnValue({}),
      getProjectHooks: vi.fn().mockReturnValue({}),
    } as unknown as LoadedSettings;
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const root = '/work/project';
    const worktreeRoot = `${root}/.qwen/worktrees/slug-a`;
    const makeManager = () => ({
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    });
    const rootManager = makeManager();
    const worktreeManager = makeManager();
    const sessions = (agent as unknown as { sessions: Map<string, unknown> })
      .sessions;
    const liveSession = (
      id: string,
      admissionRoot: string,
      manager: ReturnType<typeof makeManager>,
    ) => ({
      getId: () => id,
      isIdle: () => true,
      cancelPendingPrompt: vi.fn(),
      getConfig: () => ({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue(admissionRoot),
        storage: { getProjectRoot: () => admissionRoot },
        getPermissionManager: () => manager,
      }),
    });
    sessions.set(
      'root-session',
      liveSession('root-session', root, rootManager),
    );
    sessions.set(
      'worktree-session',
      liveSession('worktree-session', worktreeRoot, worktreeManager),
    );

    await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {
      v: 1,
      revision: 1,
      kind: 'permissions',
      tightening: true,
      cwd: root,
      scope: 'workspace',
    });

    expect(rootManager.addPersistentRule).toHaveBeenCalledWith(
      'Bash(git push:*)',
      'deny',
    );
    expect(worktreeManager.addPersistentRule).not.toHaveBeenCalled();
    expect(worktreeManager.removePersistentRule).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('fans out a workspace-scoped grant across a different path spelling of the same directory', async () => {
    // The admission root and the request's cwd can name one directory through
    // a symlink (macOS /tmp vs /private/tmp) or case; a string compare would
    // turn a revocation written with the other spelling into a silent no-op
    // on the live session while the caller is told it saved. Pin BOTH
    // directions, and the removal direction is the reported failure mode.
    const realRoot = mkdtempSync(path.join(os.tmpdir(), 'qwen-acp-canon-'));
    const linkRoot = path.join(
      os.tmpdir(),
      `qwen-acp-canon-link-${process.pid}`,
    );
    symlinkSync(realRoot, linkRoot, 'dir');

    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const livePm = {
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    };
    (agent as unknown as { sessions: Map<string, unknown> }).sessions.set(
      'linked-session',
      {
        getId: () => 'linked-session',
        getConfig: () => ({
          ...mockConfig,
          getTargetDir: vi.fn().mockReturnValue(linkRoot),
          storage: { getProjectRoot: () => linkRoot },
          getPermissionManager: () => livePm,
        }),
      },
    );

    try {
      // Grant written under the symlinked spelling reaches the session
      // admitted under it.
      await agent.extMethod('qwen/permissions/setRules', {
        cwd: linkRoot,
        scope: 'workspace',
        ruleType: 'allow',
        rules: ['Bash(git push:*)'],
      });
      expect(livePm.addPersistentRule).toHaveBeenCalledWith(
        'Bash(git push:*)',
        'allow',
      );

      // The revocation names the same directory by its realpath: it must
      // still reach the live manager (the reported bug was this direction).
      await agent.extMethod('qwen/permissions/setRules', {
        cwd: realRoot,
        scope: 'workspace',
        ruleType: 'allow',
        rules: [],
      });
      expect(livePm.removePersistentRule).toHaveBeenCalledWith(
        'Bash(git push:*)',
        'allow',
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
      unlinkSync(linkRoot);
    }
  });

  it('treats an empty-string cwd as absent for the workspace-global handlers', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    vi.mocked(mockConfig.getTargetDir).mockReturnValue('/boot-workspace');

    await agent.extMethod('qwen/settings/setMcpServer', {
      cwd: '',
      scope: 'workspace',
      name: 'local',
      server: {
        transport: 'stdio',
        command: 'node',
        versionNegotiation: 'auto',
      },
    });

    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      '/boot-workspace',
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('a user-scoped setRules delta still fans out daemon-wide across workspaces', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const worktreeRoot = '/work/project/.qwen/worktrees/slug-a';
    const otherRoot = '/work/project';
    const requestingPm = {
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    };
    const otherPm = {
      addPersistentRule: vi.fn(),
      removePersistentRule: vi.fn(),
    };
    const sessions = (agent as unknown as { sessions: Map<string, unknown> })
      .sessions;
    sessions.set('worktree-session', {
      getId: () => 'worktree-session',
      getConfig: () => ({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue(worktreeRoot),
        storage: { getProjectRoot: () => worktreeRoot },
        getPermissionManager: () => requestingPm,
      }),
    });
    sessions.set('other-session', {
      getId: () => 'other-session',
      getConfig: () => ({
        ...mockConfig,
        getTargetDir: vi.fn().mockReturnValue(otherRoot),
        storage: { getProjectRoot: () => otherRoot },
        getPermissionManager: () => otherPm,
      }),
    });

    await agent.extMethod('qwen/permissions/setRules', {
      sessionId: 'worktree-session',
      scope: 'user',
      ruleType: 'allow',
      rules: ['Bash(git push:*)'],
    });

    // User scope is genuinely process-wide: the delta must reach the other
    // workspace's live manager too, so removing the Workspace guard from the
    // filter (making it unconditional) turns this red.
    expect(requestingPm.addPersistentRule).toHaveBeenCalledWith(
      'Bash(git push:*)',
      'allow',
    );
    expect(otherPm.addPersistentRule).toHaveBeenCalledWith(
      'Bash(git push:*)',
      'allow',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules rejects an unresolvable sessionId instead of retargeting the bootstrap workspace', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // An unknown, not-yet-published or already-removed session must fail loud:
    // falling back to the daemon's bootstrap workspace would silently persist a
    // workspace-scoped rule into a workspace the caller never selected.
    vi.mocked(loadSettings).mockClear();
    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        sessionId: 'missing-session',
        scope: 'workspace',
        ruleType: 'allow',
        rules: ['Bash(git:*)'],
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'session_not_found' },
    });
    expect(vi.mocked(loadSettings)).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/getCore honors an explicit cwd over an unresolvable sessionId', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // A request that names its workspace explicitly must resolve against that
    // cwd even when the sessionId is stale/unpublished; the sessionId lookup is
    // only needed when cwd is absent.
    await agent.extMethod('qwen/settings/getCore', {
      cwd: '/explicit',
      sessionId: 'missing-session',
    });
    expect(vi.mocked(loadSettings)).toHaveBeenLastCalledWith(
      '/explicit',
      expect.objectContaining({
        consumeCorruptionEnvVars: true,
        skipLoadEnvironment: true,
      }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/setRules rejects a malformed sessionId instead of silently retargeting the bootstrap workspace', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // A present-but-malformed sessionId is a caller error, not "absent":
    // treating it as absent would persist against the daemon's bootstrap
    // workspace while the caller believes it addressed a specific session.
    vi.mocked(loadSettings).mockClear();
    await expect(
      agent.extMethod('qwen/permissions/setRules', {
        sessionId: 12345,
        scope: 'workspace',
        ruleType: 'allow',
        rules: ['Bash(git:*)'],
      }),
    ).rejects.toThrow('Invalid sessionId: expected a non-empty string');
    expect(vi.mocked(loadSettings)).not.toHaveBeenCalled();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/permissions/getSettings returns user workspace merged and trust state', async () => {
    const settings = makeCoreSettings();
    settings.setValue(SettingScope.User, 'permissions.allow', [
      'ShellTool(git status)',
    ]);
    settings.setValue(SettingScope.Workspace, 'permissions.allow', [
      'ShellTool(npm test)',
    ]);
    settings.setValue(SettingScope.Workspace, 'permissions.deny', [
      'ReadFileTool(**/.env)',
    ]);
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = await agent.extMethod('qwen/permissions/getSettings', {});

    expect(result).toEqual({
      v: 1,
      user: {
        path: '/home/test/.qwen/settings.json',
        rules: {
          allow: ['ShellTool(git status)'],
          ask: [],
          deny: [],
        },
      },
      workspace: {
        path: '/work/.qwen/settings.json',
        rules: {
          allow: ['ShellTool(npm test)'],
          ask: [],
          deny: ['ReadFileTool(**/.env)'],
        },
      },
      merged: {
        allow: ['ShellTool(git status)', 'ShellTool(npm test)'],
        ask: [],
        deny: ['ReadFileTool(**/.env)'],
      },
      isTrusted: true,
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/getCore returns user, workspace, and merged views', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await expect(
      agent.extMethod('qwen/settings/getCore', {}),
    ).resolves.toMatchObject({
      user: expect.objectContaining({ values: expect.anything() }),
      workspace: expect.objectContaining({ values: expect.anything() }),
      merged: expect.objectContaining({ values: expect.anything() }),
    });

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setCoreValue clears model.baseUrl when setting model.name', async () => {
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    await agent.extMethod('qwen/settings/setCoreValue', {
      scope: 'user',
      key: 'model.name',
      value: 'qwen3.7-max',
    });

    expect(settings.setValue).toHaveBeenCalledWith(
      'User',
      'model.name',
      'qwen3.7-max',
    );
    // Id-only selection must clear the paired baseUrl disambiguator (tombstone).
    expect(settings.setValue).toHaveBeenCalledWith('User', 'model.baseUrl', '');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/getCore excludes untrusted workspace integrations from merged view', async () => {
    const settings = makeCoreSettings();
    (settings as { isTrusted: boolean }).isTrusted = false;
    (settings.user.settings as Record<string, unknown>)['mcpServers'] = {
      userServer: { command: 'node' },
    };
    (settings.workspace.settings as Record<string, unknown>)['mcpServers'] = {
      workspaceServer: { command: 'python' },
    };
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo user' }] }],
    };
    (settings.workspace.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo workspace' }] }],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
      workspace: { mcpServers: Array<{ name: string }> };
      merged: {
        mcpServers: Array<{ name: string }>;
        hooks: Array<{
          scope: string;
          hook: { hooks: Array<{ command: string }> };
        }>;
      };
    };

    expect(result.workspace.mcpServers.map((entry) => entry.name)).toContain(
      'workspaceServer',
    );
    expect(result.merged.mcpServers.map((entry) => entry.name)).toEqual([
      'userServer',
    ]);
    expect(result.merged.hooks).toEqual([
      expect.objectContaining({
        scope: 'user',
        hook: expect.objectContaining({
          hooks: [expect.objectContaining({ command: 'echo user' })],
        }),
      }),
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/getCore excludes inactive extension integrations from merged view', async () => {
    mockExtensionManagerState.extensions = [
      {
        id: 'active-ext',
        name: 'active-ext',
        version: '1.0.0',
        isActive: true,
        path: '/ext/active',
        commands: [],
        skills: [],
        settings: [],
        config: {
          mcpServers: { activeServer: { command: 'node' } },
        },
        hooks: {
          PreToolUse: [
            { hooks: [{ type: 'command', command: 'echo active' }] },
          ],
        },
      },
      {
        id: 'disabled-ext',
        name: 'disabled-ext',
        version: '1.0.0',
        isActive: false,
        path: '/ext/disabled',
        commands: [],
        skills: [],
        settings: [],
        config: {
          mcpServers: { disabledServer: { command: 'python' } },
        },
        hooks: {
          PreToolUse: [
            { hooks: [{ type: 'command', command: 'echo disabled' }] },
          ],
        },
      },
    ];
    const settings = makeCoreSettings();
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
      merged: {
        mcpServers: Array<{ name: string }>;
        hooks: Array<{ extensionName?: string }>;
      };
      extensions: Array<{ name: string; isActive: boolean }>;
    };

    expect(result.extensions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'disabled-ext', isActive: false }),
      ]),
    );
    expect(result.merged.mcpServers.map((entry) => entry.name)).toEqual([
      'activeServer',
    ]);
    expect(result.merged.hooks.map((entry) => entry.extensionName)).toEqual([
      'active-ext',
    ]);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/getCore redacts MCP server env/header secrets', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['mcpServers'] = {
      secure: {
        command: 'node',
        env: { GITHUB_TOKEN: 'ghp_realsecret_value' },
      },
      remote: {
        httpUrl: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer supersecret' },
      },
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
      user: {
        mcpServers: Array<{
          name: string;
          server: {
            env?: Record<string, string>;
            headers?: Record<string, string>;
          };
        }>;
      };
    };
    const byName = Object.fromEntries(
      result.user.mcpServers.map((entry) => [entry.name, entry.server]),
    );
    // Keys are preserved, values are masked.
    expect(byName['secure']!.env).toEqual({ GITHUB_TOKEN: '__redacted__' });
    expect(byName['remote']!.headers).toEqual({
      Authorization: '__redacted__',
    });
    // The plaintext secrets must not appear anywhere in the response.
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('ghp_realsecret_value');
    expect(serialized).not.toContain('supersecret');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/getCore redacts hook env/header secrets', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [
        {
          hooks: [
            {
              type: 'command',
              command: 'notify',
              env: { SLACK_TOKEN: 'xoxb-realsecret' },
            },
          ],
        },
      ],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    const result = await agent.extMethod('qwen/settings/getCore', {});
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('xoxb-realsecret');
    expect(serialized).toContain('__redacted__');

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings/setHook restores a redacted hook secret instead of persisting the sentinel', async () => {
    const settings = makeCoreSettings();
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [
        {
          hooks: [
            {
              type: 'command',
              command: 'notify',
              env: { SLACK_TOKEN: 'xoxb-realsecret' },
            },
          ],
        },
      ],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);

    // Client echoes back the masked env while editing the command in place.
    await agent.extMethod('qwen/settings/setHook', {
      scope: 'user',
      event: 'PreToolUse',
      index: 0,
      hook: {
        hooks: [
          {
            type: 'command',
            command: 'notify --loud',
            env: { SLACK_TOKEN: '__redacted__' },
          },
        ],
      },
    });

    const persisted = vi
      .mocked(settings.setValue)
      .mock.calls.find((call) => call[1] === 'hooks')?.[2] as {
      PreToolUse: Array<{ hooks: Array<{ env: Record<string, string> }> }>;
    };
    expect(persisted.PreToolUse[0]!.hooks[0]!.env['SLACK_TOKEN']).toBe(
      'xoxb-realsecret',
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('qwen/settings preserves configured exec arguments through a hook edit', async () => {
    const settings = makeCoreSettings();
    const args = ['${HOOK_SCRIPT}', ' with spaces ', ''];
    const command = '${HOOK_INTERPRETER}';
    const hooks = [
      { type: 'command', command, args, requiresCheckout: false },
      {
        type: 'command',
        command: 'standalone',
        args: [],
        requiresCheckout: true,
      },
    ];
    const sibling = { type: 'command', command: 'node', args };
    (settings.user.originalSettings as Record<string, unknown>) = {
      hooks: { PreToolUse: [{ hooks }, { hooks: [sibling] }] },
    };
    (settings.user.settings as Record<string, unknown>)['hooks'] = {
      PreToolUse: [
        {
          hooks: [
            {
              type: 'command',
              command: 'node',
              requiresCheckout: false,
              args: ['resolved-script.js', ' with spaces ', ''],
              argsForDisplay: args,
            },
            hooks[1],
          ],
        },
        {
          hooks: [
            { ...sibling, args: ['resolved-script.js'], argsForDisplay: args },
          ],
        },
      ],
    };
    const { agent, agentPromise } = await bootCoreSettingsAgent(settings);
    try {
      const result = (await agent.extMethod('qwen/settings/getCore', {})) as {
        user: {
          hooks: Array<{ hook: { hooks: Array<Record<string, unknown>> } }>;
        };
      };
      const definition = result.user.hooks[0]!.hook;
      expect(definition.hooks).toMatchObject(hooks);
      expect(JSON.stringify(result)).not.toContain('resolved-script.js');

      definition.hooks[0]!['description'] = 'Edited description';
      await agent.extMethod('qwen/settings/setHook', {
        scope: 'user',
        event: 'PreToolUse',
        index: 0,
        hook: definition,
      });
      expect(settings.setValue).toHaveBeenCalledWith(
        SettingScope.User,
        'hooks',
        {
          PreToolUse: [
            {
              hooks: [
                { ...hooks[0], description: 'Edited description' },
                hooks[1],
              ],
            },
            { hooks: [sibling] },
          ],
        },
      );
      expect(settings.reloadScopeFromDisk).toHaveBeenCalledWith(
        SettingScope.User,
      );
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
