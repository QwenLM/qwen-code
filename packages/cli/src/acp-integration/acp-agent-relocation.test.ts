/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mockConnectionState,
  mockExecuteBtwGeneration,
  mockExecuteGeneration,
  realFsPromises,
} from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  makeSessionSettings,
  bootInitializedAcpAgent,
  bootAcpAgent,
  lastSessionMock,
  mockConfig,
  withEmptyTrustedFolders,
  bootRelocatableSession,
  managedConversationExpectation,
} from './__tests__/acp-agent-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { BTW_STREAM_TIMEOUT_MS } from './btw-generation.js';
import { getConversationDirectoryName } from '../utils/conversation-directory-identity.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { SESSION_ARTIFACT_PERSISTENCE_VERSION } from '@qwen-code/qwen-code-core';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { loadCliConfig } from '../config/config.js';
import { registerCreateSubSessionTool } from './session/Session.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  SESSION_INITIAL_CWD_META_KEY,
  SESSION_INITIALIZATION_DEADLINE_META_KEY,
  WORKTREE_MCP_DEFER_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';

const materializeLazyWorktreeMock = vi.hoisted(() => vi.fn());
const hasDeferredLazyPathMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(true),
);
vi.mock(
  '@qwen-code/qwen-code-core/services/lazy-worktree.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/lazy-worktree.js')
    >()),
    materializeLazyWorktree: materializeLazyWorktreeMock,
    hasDeferredLazyPath: hasDeferredLazyPathMock,
  }),
);

describe('QwenAgent MCP SSE/HTTP support', () => {
  it('publishes a session with Generated UI disabled before pending MCP discovery settles', async () => {
    const { Config } = await vi.importActual<
      typeof import('@qwen-code/qwen-code-core/config/config.js')
    >('@qwen-code/qwen-code-core/config/config.js');
    let finishDiscovery!: () => void;
    const discovery = new Promise<void>((resolve) => {
      finishDiscovery = resolve;
    });
    const refreshMcpServers = vi.fn().mockResolvedValue(undefined);
    const config = Object.assign(await setupSessionMocks('pending-mcp'), {
      bundledGeneratedUiActive: true,
      bundledGeneratedUiSetting: true,
      getBundledGeneratedUiStatus() {
        return { version: 1, enabled: this.bundledGeneratedUiSetting };
      },
      applyGeneratedUiSetting: Config.prototype.applyGeneratedUiSetting,
      waitForMcpReady: () => discovery,
      refreshMcpServers,
    });
    const settings = makeSessionSettings({
      mcpServers: {},
      experimental: { generatedUi: true },
    });
    vi.mocked(loadSettings).mockReturnValue(settings);
    let finishRegistration!: () => void;
    vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRegistration = resolve;
      }),
    );
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'expected-capability',
    );
    const creation = agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
      _meta: { [SESSION_INITIALIZATION_DEADLINE_META_KEY]: Date.now() + 2_000 },
    });
    let published = false;
    const publishing = creation.then(
      (response) => {
        published = true;
        return response;
      },
      () => undefined,
    );
    try {
      await vi.waitFor(() =>
        expect(registerCreateSubSessionTool).toHaveBeenCalled(),
      );
      const setTools = config.getLlmClient().setTools;
      setTools.mockClear();
      settings.merged.experimental = { generatedUi: false };
      await agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
        cwd: '/tmp',
        generatedUiOnly: true,
      });
      finishRegistration();
      await vi.waitFor(() => expect(published).toBe(true));
      await expect(publishing).resolves.toMatchObject({
        _meta: { generatedUi: { enabled: false } },
      });
      expect(setTools).toHaveBeenCalled();
      expect(refreshMcpServers).not.toHaveBeenCalled();
      finishDiscovery();
      await vi.waitFor(() => expect(refreshMcpServers).toHaveBeenCalledOnce());
    } finally {
      finishRegistration();
      finishDiscovery();
      await publishing;
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('enables Generated UI when Settings changes before startup determines availability', async () => {
    const settings = makeSessionSettings({
      mcpServers: {},
      experimental: { generatedUi: false },
    });
    const config = await setupSessionMocks('generated-ui-before-availability');
    vi.mocked(loadSettings).mockReturnValue(settings);
    let finishExtensions!: () => void;
    const extensionsReady = new Promise<void>((resolve) => {
      finishExtensions = resolve;
    });
    let enabled = false;
    Object.assign(config, {
      getBundledGeneratedUiStatus: () => ({ version: 1 as const, enabled }),
      needsGeneratedUiRestart: () => false,
    });
    vi.mocked(config.initialize).mockImplementation(async () => {
      const loadArgs = vi.mocked(loadCliConfig).mock.lastCall!;
      const startupValue = loadArgs[0].experimental?.generatedUi;
      const hostPolicy = loadArgs[9];
      await extensionsReady;
      enabled =
        (hostPolicy?.readGeneratedUiStartupSetting?.(true) ?? startupValue) ===
        true;
    });
    const { agent, agentPromise } = await bootInitializedAcpAgent(
      makeSessionSettings(),
      'expected-capability',
      true,
    );
    const creation = agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      await vi.waitFor(() => expect(config.initialize).toHaveBeenCalled());
      settings.merged.experimental = { generatedUi: true };
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
          cwd: '/tmp',
          generatedUiOnly: true,
        }),
      ).resolves.toEqual({ restartRequired: false });
      finishExtensions();
      await expect(creation).resolves.toMatchObject({
        _meta: { generatedUi: { enabled: true } },
      });
    } finally {
      finishExtensions();
      await creation.catch(() => {});
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each([true, false])(
    'reports the restart requirement of an unpublished session (supports Generated UI: %s)',
    async (supported) => {
      const settings = makeSessionSettings({
        mcpServers: {},
        experimental: { generatedUi: false },
      });
      Object.assign(await setupSessionMocks('pending-disabled-generated-ui'), {
        getBundledGeneratedUiStatus: () =>
          ({ version: 1, enabled: false, reason: 'setting-disabled' }) as const,
        needsGeneratedUiRestart: () => supported,
      });
      vi.mocked(loadSettings).mockReturnValue(settings);
      let finishRegistration!: () => void;
      vi.mocked(registerCreateSubSessionTool).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishRegistration = resolve;
        }),
      );
      const { agent, agentPromise } = await bootAcpAgent();
      const creation = agent.newSession({ cwd: '/tmp', mcpServers: [] });
      try {
        await vi.waitFor(() =>
          expect(registerCreateSubSessionTool).toHaveBeenCalled(),
        );
        settings.merged.experimental = { generatedUi: true };
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
            cwd: '/tmp',
            generatedUiOnly: true,
          }),
        ).resolves.toEqual({ restartRequired: supported });
        finishRegistration();
        await expect(creation).resolves.toMatchObject({
          _meta: {
            generatedUi: { enabled: false, reason: 'setting-disabled' },
          },
        });
      } finally {
        finishRegistration();
        await creation.catch(() => {});
        mockConnectionState.resolve();
        await agentPromise;
      }
    },
  );

  it('does not re-clear live plan state on a same-value Session Workflow write', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: true,
      }),
    ).resolves.toEqual({ enabled: true, sessionsUpdated: 1 });
    const providerCalls = vi.mocked(
      innerConfig.setSessionWorkflowEnabledProvider,
    );
    expect(providerCalls).toHaveBeenCalledTimes(1);
    expect(lastSessionMock?.clearActiveTodoPlanRevision).toHaveBeenCalledOnce();

    // A same-value write (the settings POST routes push the post-write
    // effective value, which a system-scope settings file can make equal to
    // the already-pinned override) must not re-pin the provider or clear
    // every live session's active plan revision again.
    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: true,
      }),
    ).resolves.toEqual({ enabled: true, sessionsUpdated: 0 });
    expect(providerCalls).toHaveBeenCalledTimes(1);
    expect(lastSessionMock?.clearActiveTodoPlanRevision).toHaveBeenCalledOnce();

    // A genuine flip still applies to every live session.
    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: false,
      }),
    ).resolves.toEqual({ enabled: false, sessionsUpdated: 1 });
    expect(providerCalls).toHaveBeenCalledTimes(2);
    expect(providerCalls.mock.calls.at(-1)?.[0]?.()).toBe(false);
    expect(lastSessionMock?.clearActiveTodoPlanRevision).toHaveBeenCalledTimes(
      2,
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('does not clear live plan state when a first Session Workflow write matches the effective gate', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    // A system-scope settings file pins the gate on: the live session
    // already derives gate=true from settings while the daemon-held
    // override is still `undefined` (a workspace write shadowed by the
    // system scope pushes the unchanged effective value true).
    Object.assign(innerConfig, {
      isSessionWorkflowEnabled: vi.fn().mockReturnValue(true),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: true,
      }),
    ).resolves.toEqual({ enabled: true, sessionsUpdated: 0 });
    expect(
      innerConfig.setSessionWorkflowEnabledProvider,
    ).not.toHaveBeenCalled();
    expect(lastSessionMock?.clearActiveTodoPlanRevision).not.toHaveBeenCalled();

    // A genuine flip from the same starting point still applies.
    await expect(
      agent.extMethod('qwen/control/workspace/session-workflow', {
        enabled: false,
      }),
    ).resolves.toEqual({ enabled: false, sessionsUpdated: 1 });
    const provider = vi
      .mocked(innerConfig.setSessionWorkflowEnabledProvider)
      .mock.calls.at(-1)?.[0];
    expect(provider?.()).toBe(false);
    expect(lastSessionMock?.clearActiveTodoPlanRevision).toHaveBeenCalledOnce();

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('defers MCP discovery for a worktree session until relocation', async () => {
    const innerConfig = await setupSessionMocks('worktree-mcp-session');
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
      _meta: { [WORKTREE_MCP_DEFER_META_KEY]: true },
    });

    expect(innerConfig.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ skipMcpDiscovery: true }),
    );

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('initializes directly in validated initialCwd from a trusted parent without deferring MCP', async () => {
    const previousServeEnv = process.env['QWEN_CODE_SERVE'];
    delete process.env['QWEN_CODE_SERVE'];
    const tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-init-cwd-')),
    );
    const wtRoot = path.join(tmpRoot, '.qwen', 'worktrees');
    const wtDir = path.join(wtRoot, 'one-step');
    await fs.mkdir(wtDir, { recursive: true });
    try {
      const innerConfig = await setupSessionMocks('worktree-one-step-session');
      const { agent, agentPromise } = await bootInitializedAcpAgent(
        makeSessionSettings(),
        'trusted-parent-cap',
      );
      const { loadCliConfig } = await import('../config/config.js');
      vi.mocked(loadCliConfig).mockClear();

      const resp = await agent.newSession({
        cwd: tmpRoot,
        mcpServers: [],
        _meta: {
          [WORKTREE_MCP_DEFER_META_KEY]: true,
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: wtDir,
            allowedRoots: [wtRoot],
          },
        },
      });

      expect(vi.mocked(loadCliConfig)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        tmpRoot,
        undefined,
        expect.anything(),
        expect.anything(),
        expect.anything(),
        undefined,
        true,
        expect.objectContaining({ initialWorkingDir: wtDir }),
        expect.anything(),
        expect.anything(),
        // No workspace-scope allowedBaseUrls in the session settings.
        false,
      );
      expect(innerConfig.initialize).toHaveBeenCalledWith(
        expect.not.objectContaining({ skipMcpDiscovery: true }),
      );
      expect(resp).toMatchObject({
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: wtDir,
        },
      });

      mockConnectionState.resolve();
      await agentPromise;
    } finally {
      if (previousServeEnv === undefined) delete process.env['QWEN_CODE_SERVE'];
      else process.env['QWEN_CODE_SERVE'] = previousServeEnv;
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: 'restrictive sandbox',
      patch: { isRestrictiveSandbox: () => true },
      expected: { code: -32003, data: { errorKind: 'restrictive_sandbox' } },
    },
    {
      label: 'remote execution environment',
      patch: { getExecutionEnvironment: () => ({ type: 'ssh' }) },
      expected: {
        message: expect.stringContaining('remote execution environment'),
      },
    },
  ])(
    'rejects initialCwd inside newSession before config.initialize when $label is active',
    async ({ patch, expected }) => {
      const previousServeEnv = process.env['QWEN_CODE_SERVE'];
      delete process.env['QWEN_CODE_SERVE'];
      const tmpRoot = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-init-deny-')),
      );
      const wtRoot = path.join(tmpRoot, '.qwen', 'worktrees');
      const wtDir = path.join(wtRoot, 'blocked');
      await fs.mkdir(wtDir, { recursive: true });
      try {
        const innerConfig = await setupSessionMocks('worktree-blocked-session');
        Object.assign(innerConfig, patch);
        const { agent, agentPromise } = await bootInitializedAcpAgent(
          makeSessionSettings(),
          'trusted-parent-cap',
        );

        await expect(
          agent.newSession({
            cwd: tmpRoot,
            mcpServers: [],
            _meta: {
              [SESSION_INITIAL_CWD_META_KEY]: {
                path: wtDir,
                allowedRoots: [wtRoot],
              },
            },
          }),
        ).rejects.toMatchObject(expected);
        expect(innerConfig.initialize).not.toHaveBeenCalled();

        mockConnectionState.resolve();
        await agentPromise;
      } finally {
        if (previousServeEnv === undefined)
          delete process.env['QWEN_CODE_SERVE'];
        else process.env['QWEN_CODE_SERVE'] = previousServeEnv;
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    },
  );

  it('dispatches BTW generation through its context-aware helper and actual child deadline', async () => {
    const sessionId = 'btw-positive-dispatch';
    const innerConfig = await setupSessionMocks(sessionId);
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    mockExecuteBtwGeneration.mockResolvedValueOnce({
      model: 'main',
      modelSource: 'main',
      inputTokens: 3,
      outputTokens: 2,
    });
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
          sessionId,
          requestId: 'btw-request',
          prompt: 'Why?',
          purpose: 'btw',
        }),
      ).resolves.toEqual({
        sessionId,
        requestId: 'btw-request',
        model: 'main',
        modelSource: 'main',
        inputTokens: 3,
        outputTokens: 2,
      });
      expect(mockExecuteBtwGeneration).toHaveBeenCalledExactlyOnceWith(
        innerConfig,
        'Why?',
        expect.any(AbortSignal),
        expect.any(Function),
      );
      expect(mockExecuteGeneration).not.toHaveBeenCalled();
      expect(timeout).toHaveBeenCalledWith(BTW_STREAM_TIMEOUT_MS);
      expect(BTW_STREAM_TIMEOUT_MS).toBeGreaterThan(300_000);
    } finally {
      timeout.mockRestore();
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('rejects SSH workspace relocation and local runtime mutations before dispatch', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    const relocateWorkingDirectory = vi.fn();
    Object.assign(innerConfig, {
      getExecutionEnvironment: vi.fn().mockReturnValue({}),
      relocateWorkingDirectory,
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: '/nonexistent-ssh-local-target',
        }),
      ).rejects.toThrow('unavailable for SSH workspaces');
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
          sessionId,
          name: 'unsafe',
        }),
      ).rejects.toThrow('unavailable for SSH workspaces');
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionSideTask, {
          sessionId,
          name: 'Side task',
        }),
      ).rejects.toMatchObject({
        message: 'This operation is unavailable for SSH workspaces.',
        errorKind: 'unsupported_operation',
      });
      mockExecuteBtwGeneration.mockResolvedValue({
        model: 'main',
        modelSource: 'main',
      });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
          sessionId,
          requestId: 'ssh-btw-request',
          prompt: 'Why?',
          purpose: 'btw',
        }),
      ).rejects.toMatchObject({
        message: 'This operation is unavailable for SSH workspaces.',
        errorKind: 'unsupported_operation',
      });
      expect(mockExecuteBtwGeneration).not.toHaveBeenCalled();
      mockExecuteGeneration.mockResolvedValueOnce({
        model: 'generic',
        modelSource: 'main',
      });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionGenerationStart, {
          sessionId,
          requestId: 'ssh-generic-request',
          prompt: 'Generate text',
        }),
      ).resolves.toMatchObject({ model: 'generic', modelSource: 'main' });
      expect(relocateWorkingDirectory).not.toHaveBeenCalled();
      Object.assign(mockConfig, {
        getExecutionEnvironment: vi.fn().mockReturnValue({}),
      });
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {}),
      ).rejects.toThrow('unavailable for SSH workspaces');
      await expect(
        agent.extMethod('qwen/settings/setCoreValue', {
          path: 'hooks',
          value: {},
        }),
      ).rejects.toThrow('unavailable for SSH workspaces');
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it.each(['same', 'changed', 'failed'])(
    'releases deferred automatic work only after a successful %s cwd operation',
    async (outcome) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      const directory = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-cwd-restore-')),
      );
      const target =
        outcome === 'same' ? directory : path.join(directory, 'nested');
      await fs.mkdir(target, { recursive: true });
      const innerConfig = await setupSessionMocks(sessionId);
      Object.assign(innerConfig, {
        getTargetDir: vi.fn().mockReturnValue(directory),
        isRestrictiveSandbox: vi.fn().mockReturnValue(false),
        relocateWorkingDirectory:
          outcome === 'failed'
            ? vi.fn().mockRejectedValue(new Error('relocation rejected'))
            : vi.fn().mockResolvedValue({}),
      });
      Object.assign(innerConfig.getLlmClient(), {
        addWorkingDirectoryChangedContext: vi.fn().mockResolvedValue(undefined),
      });
      const { agent, agentPromise } = await bootAcpAgent();
      try {
        await agent.newSession({ cwd: directory, mcpServers: [] });
        const releaseGate = vi.fn();
        lastSessionMock!.beginCloseIfAvailable.mockReturnValue(releaseGate);
        const operation = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: target,
        });
        if (outcome === 'failed') {
          await expect(operation).rejects.toThrow('relocation rejected');
          expect(
            lastSessionMock!.releaseAutomaticWorkAfterCwdRestore,
          ).not.toHaveBeenCalled();
        } else {
          await expect(operation).resolves.toMatchObject({ newCwd: target });
          expect(
            lastSessionMock!.releaseAutomaticWorkAfterCwdRestore,
          ).toHaveBeenCalledOnce();
          expect(releaseGate.mock.invocationCallOrder[0]).toBeLessThan(
            lastSessionMock!.releaseAutomaticWorkAfterCwdRestore.mock
              .invocationCallOrder[0]!,
          );
        }
        expect(releaseGate).toHaveBeenCalledOnce();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
        await fs.rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('settles active turns before a working-directory change', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const targetDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-session-cwd-'),
    );
    const canonicalTargetDir = await fs.realpath(targetDir);
    const innerConfig = await setupSessionMocks(sessionId);
    const relocateWorkingDirectory = vi.fn().mockResolvedValue({});
    Object.assign(innerConfig, {
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      relocateWorkingDirectory,
    });
    Object.assign(innerConfig.getLlmClient(), {
      addWorkingDirectoryChangedContext: vi.fn().mockResolvedValue(undefined),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: targetDir,
        }),
      ).resolves.toMatchObject({
        previousCwd: '/tmp',
        newCwd: canonicalTargetDir,
      });
      expect(
        lastSessionMock?.waitForActiveTurnsToSettle,
      ).toHaveBeenCalledOnce();
      expect(lastSessionMock?.beginCloseIfAvailable).toHaveBeenCalledOnce();
      expect(
        lastSessionMock?.waitForActiveTurnsToSettle.mock.invocationCallOrder[0],
      ).toBeLessThan(relocateWorkingDirectory.mock.invocationCallOrder[0]!);
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each([
    'inside',
    'dotdot-child',
    'sibling',
    'symlink',
    'missing',
    'file',
    'outside-noop',
  ] as const)(
    'enforces ordinary session cd containment for %s targets without Git',
    async (targetKind) => {
      await withEmptyTrustedFolders(async (directory) => {
        const root = path.join(directory, 'workspace');
        const inside = path.join(root, 'session-a');
        // A legal child whose NAME starts with `..`: `path.relative` spells it
        // `..config`, which a bare startsWith('..') escape test reads as a walk
        // out of the root (#19588).
        const dotdotChild = path.join(root, '..config');
        const sibling = path.join(directory, 'workspace-other');
        const linked = path.join(root, 'escaped');
        const file = path.join(root, 'not-a-directory');
        await fs.mkdir(inside, { recursive: true });
        await fs.mkdir(dotdotChild, { recursive: true });
        await fs.mkdir(sibling);
        await fs.writeFile(file, 'not a directory');
        if (targetKind === 'symlink') {
          await fs.symlink(
            sibling,
            linked,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        }
        const canonicalRoot = await fs.realpath(root);
        const targetPath = {
          inside,
          'dotdot-child': dotdotChild,
          sibling,
          symlink: linked,
          missing: path.join(root, 'missing'),
          file,
          'outside-noop': sibling,
        }[targetKind]!;
        const { agent, agentPromise, sessionId, innerConfig } =
          await bootRelocatableSession(makeSessionSettings({ mcpServers: {} }));
        if (targetKind === 'outside-noop') {
          innerConfig.getTargetDir.mockReturnValue(await fs.realpath(sibling));
        }

        try {
          const relocation = agent.extMethod(
            SERVE_CONTROL_EXT_METHODS.sessionCd,
            {
              sessionId,
              path: targetPath,
              allowedRoots: [canonicalRoot],
            },
          );
          if (targetKind === 'inside' || targetKind === 'dotdot-child') {
            const canonicalTarget = await fs.realpath(targetPath);
            await expect(relocation).resolves.toMatchObject({
              newCwd: canonicalTarget,
            });
            expect(
              innerConfig.relocateWorkingDirectory,
            ).toHaveBeenCalledExactlyOnceWith(
              canonicalTarget,
              canonicalTarget,
              { skipProcessChdir: true, skipArtifactMigration: true },
            );
          } else {
            await expect(relocation).rejects.toMatchObject({
              data: {
                errorKind:
                  targetKind === 'missing' || targetKind === 'file'
                    ? 'directory_not_found'
                    : 'containment_violation',
              },
            });
            expect(innerConfig.relocateWorkingDirectory).not.toHaveBeenCalled();
          }
        } finally {
          mockConnectionState.resolve();
          await agentPromise;
        }
      });
    },
  );

  it.each(['lazy-root', 'workspace-root'])(
    'materializes a deferred worktree directory before the first cd into it from %s',
    async (currentDirKind) => {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-')),
      );
      const worktree = path.join(root, '.qwen/worktrees/lazy');
      const target = path.join(worktree, 'src');
      await fs.mkdir(
        path.dirname(path.join(root, '.git/worktrees/lazy/qwen-lazy')),
        {
          recursive: true,
        },
      );
      await fs.writeFile(
        path.join(root, '.git/worktrees/lazy/qwen-lazy'),
        'pending',
      );
      await fs.mkdir(worktree, { recursive: true });
      materializeLazyWorktreeMock.mockReset();
      hasDeferredLazyPathMock.mockResolvedValue(true);
      materializeLazyWorktreeMock.mockImplementation(async () => {
        await fs.mkdir(target, { recursive: true });
      });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(makeSessionSettings({ mcpServers: {} }));
      innerConfig.getTargetDir.mockReturnValue(
        currentDirKind === 'lazy-root' ? worktree : root,
      );
      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: target,
            allowedRoots: [root],
          }),
        ).resolves.toMatchObject({ newCwd: target });
        expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(worktree);
        expect(
          innerConfig.relocateWorkingDirectory,
        ).toHaveBeenCalledExactlyOnceWith(target, target, {
          skipProcessChdir: true,
          skipArtifactMigration: true,
        });
      } finally {
        materializeLazyWorktreeMock.mockReset();
        mockConnectionState.resolve();
        await agentPromise;
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses to move a Managed session, whose Runtime worker is bound to its directory', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const targetDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-managed-cwd-'),
    );
    const innerConfig = await setupSessionMocks(sessionId);
    const relocateWorkingDirectory = vi.fn().mockResolvedValue({});
    Object.assign(innerConfig, {
      getSessionExecutionEngine: vi.fn().mockReturnValue('managed'),
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      relocateWorkingDirectory,
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: targetDir,
        }),
      ).rejects.toMatchObject({
        message: 'A Managed session cannot change its directory.',
        errorKind: 'unsupported_operation',
      });
      // Refused before the session is drained.
      expect(lastSessionMock?.beginCloseIfAvailable).not.toHaveBeenCalled();
      expect(relocateWorkingDirectory).not.toHaveBeenCalled();
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('reports an MCP refresh warning after changing the working directory', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const targetDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-mcp-refresh-cwd-'),
    );
    const canonicalTargetDir = await fs.realpath(targetDir);
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      relocateWorkingDirectory: vi.fn().mockResolvedValue({
        mcpRefreshError: new Error('MCP failed'),
      }),
    });
    Object.assign(innerConfig.getLlmClient(), {
      addWorkingDirectoryChangedContext: vi.fn().mockResolvedValue(undefined),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: targetDir,
        }),
      ).resolves.toEqual({
        previousCwd: '/tmp',
        newCwd: canonicalTargetDir,
        warnings: ['MCP refresh failed: MCP failed'],
      });
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it.each(['success', 'failure', 'cancelled', 'partial-failure'])(
    'invalidates private ancestor replies across a %s cwd transition',
    async (outcome) => {
      const sessionId = '11111111-1111-1111-1111-111111111111';
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ancestor-cd-')),
      );
      const target = path.join(root, 'nested');
      await fs.mkdir(target);
      let currentDir = root;
      const innerConfig = await setupSessionMocks(sessionId);
      let releaseCd!: () => void;
      const cdBlocked = new Promise<void>((resolve) => {
        releaseCd = resolve;
      });
      let enteredCd!: () => void;
      const cdEntered = new Promise<void>((resolve) => {
        enteredCd = resolve;
      });
      Object.assign(innerConfig, {
        getTargetDir: vi.fn(() => currentDir),
        isRestrictiveSandbox: vi.fn().mockReturnValue(false),
        relocateWorkingDirectory: vi.fn(async () => {
          currentDir = target;
          enteredCd();
          await cdBlocked;
          if (outcome !== 'success') {
            if (outcome !== 'partial-failure') currentDir = root;
            throw new Error('cd ' + outcome);
          }
          return {};
        }),
      });
      Object.assign(innerConfig.getLlmClient(), {
        addWorkingDirectoryChangedContext: vi.fn().mockResolvedValue(undefined),
      });
      const extMethod = vi.fn().mockResolvedValue({ v: 1, trusted: [true] });
      const { agent, agentPromise } = await bootAcpAgent(
        { privateParentCapability: 'private-parent' },
        extMethod,
      );
      try {
        await agent.initialize({
          clientCapabilities: {},
          _meta: { 'qwen-code/private-parent-capability': 'private-parent' },
        });
        await agent.newSession({ cwd: root, mcpServers: [] });
        const provider =
          vi.mocked(loadCliConfig).mock.calls[0]![9]!
            .workflowAncestorTrustProvider!;
        let releaseTrust!: (value: Record<string, unknown>) => void;
        extMethod.mockReturnValueOnce(
          new Promise((resolve) => {
            releaseTrust = resolve;
          }),
        );
        const pending = provider([path.dirname(root)], root);
        const cd = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: target,
        });
        const settledCd = cd.then(
          () => undefined,
          () => undefined,
        );
        await cdEntered;
        releaseTrust({ v: 1, trusted: [true] });
        await expect(pending).resolves.toEqual([false]);
        extMethod.mockClear();
        await expect(provider([root], target)).resolves.toEqual([false]);
        expect(extMethod).not.toHaveBeenCalled();
        releaseCd();
        if (outcome === 'success')
          await expect(cd).resolves.toMatchObject({ newCwd: target });
        else await expect(cd).rejects.toThrow('cd ' + outcome);
        await settledCd;
        if (outcome === 'partial-failure') {
          extMethod.mockClear();
          await expect(provider([path.dirname(root)], root)).resolves.toEqual([
            false,
          ]);
          expect(extMethod).not.toHaveBeenCalled();
        }
        await expect(
          provider([path.dirname(currentDir)], currentDir),
        ).resolves.toEqual([true]);
      } finally {
        releaseCd();
        mockConnectionState.resolve();
        await agentPromise;
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  it('rechecks a no-op working-directory change after a concurrent relocation', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const oldDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-todo-guard-cwd-old-'),
    );
    const targetDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-todo-guard-cwd-new-'),
    );
    const canonicalOldDir = await fs.realpath(oldDir);
    const canonicalTargetDir = await fs.realpath(targetDir);
    const innerConfig = await setupSessionMocks(sessionId);
    let currentDir = canonicalOldDir;
    let markFirstRelocationStarted!: () => void;
    const firstRelocationStarted = new Promise<void>((resolve) => {
      markFirstRelocationStarted = resolve;
    });
    let releaseFirstRelocation!: () => void;
    const firstRelocationGate = new Promise<void>((resolve) => {
      releaseFirstRelocation = resolve;
    });
    const relocateWorkingDirectory = vi.fn(async (target: string) => {
      if (target === canonicalTargetDir) {
        markFirstRelocationStarted();
        await firstRelocationGate;
      }
      currentDir = target;
      return {};
    });
    Object.assign(innerConfig, {
      getTargetDir: vi.fn(() => currentDir),
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      relocateWorkingDirectory,
    });
    Object.assign(innerConfig.getLlmClient(), {
      addWorkingDirectoryChangedContext: vi.fn().mockResolvedValue(undefined),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: canonicalOldDir, mcpServers: [] });

    let gateHeld = false;
    let gateCompletion = Promise.resolve();
    let resolveGateCompletion: (() => void) | undefined;
    lastSessionMock!.beginCloseIfAvailable.mockImplementation(() => {
      if (gateHeld) return null;
      gateHeld = true;
      gateCompletion = new Promise<void>((resolve) => {
        resolveGateCompletion = resolve;
      });
      return () => {
        gateHeld = false;
        resolveGateCompletion?.();
      };
    });
    (lastSessionMock as typeof lastSessionMock & {
      waitForCloseGateToRelease: ReturnType<typeof vi.fn>;
    })!.waitForCloseGateToRelease.mockImplementation(() => gateCompletion);

    try {
      const first = agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
        sessionId,
        path: targetDir,
      });
      await firstRelocationStarted;

      let secondSettled = false;
      const second = agent
        .extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: oldDir,
        })
        .finally(() => {
          secondSettled = true;
        });
      await Promise.resolve();
      expect(secondSettled).toBe(false);

      releaseFirstRelocation();
      await expect(first).resolves.toMatchObject({
        previousCwd: canonicalOldDir,
        newCwd: canonicalTargetDir,
      });
      await expect(second).resolves.toMatchObject({
        previousCwd: canonicalTargetDir,
        newCwd: canonicalOldDir,
      });
      expect(currentDir).toBe(canonicalOldDir);
      expect(
        relocateWorkingDirectory.mock.calls.map(([target]) => target),
      ).toEqual([canonicalTargetDir, canonicalOldDir]);
    } finally {
      await fs.rm(oldDir, { recursive: true, force: true });
      await fs.rm(targetDir, { recursive: true, force: true });
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('releases the close gate when working-directory relocation fails', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const targetDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-session-cwd-failure-'),
    );
    const innerConfig = await setupSessionMocks(sessionId);
    Object.assign(innerConfig, {
      getTargetDir: vi.fn().mockReturnValue('/tmp'),
      isRestrictiveSandbox: vi.fn().mockReturnValue(false),
      relocateWorkingDirectory: vi
        .fn()
        .mockRejectedValue(new Error('relocation failed')),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });

    const releaseClose = vi.fn();
    lastSessionMock!.beginCloseIfAvailable.mockReturnValue(releaseClose);

    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
          sessionId,
          path: targetDir,
        }),
      ).rejects.toThrow('relocation failed');
      expect(releaseClose).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(targetDir, { recursive: true, force: true });
    }

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('allows a private Live managed relocation without a global folder trust rule', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, 'conversation-managed');
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const canonicalRoot = await fs.realpath(root);
      const canonicalTarget = await fs.realpath(target);
      const settings = makeSessionSettings({
        mcpServers: {},
        security: { folderTrust: { enabled: true } },
      });
      const { agent, agentPromise, sessionId } = await bootRelocatableSession(
        settings,
        'expected-capability',
      );

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: canonicalTarget,
            allowedRoots: [canonicalRoot],
            managedRelocation: 'live-conversation',
          }),
        ).resolves.toMatchObject({ newCwd: canonicalTarget });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('requires an exact managed directory expectation for standalone relocation', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const settings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(settings, 'expected-capability');
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, getConversationDirectoryName(sessionId));
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      innerConfig.getSessionSourceType.mockReturnValue('standalone');

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: target,
            allowedRoots: [root],
            managedRelocation: 'live-conversation',
          }),
        ).rejects.toThrow(
          'Standalone relocation requires an exact managed directory expectation',
        );
        expect(innerConfig.relocateWorkingDirectory).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('revalidates an exact standalone directory identity around relocation', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const settings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(settings, 'expected-capability');
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, getConversationDirectoryName(sessionId));
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const expectation = await managedConversationExpectation(root, sessionId);
      innerConfig.getSessionSourceType.mockReturnValue('standalone');
      innerConfig.getTargetDir.mockReturnValue(expectation.child.canonicalPath);

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: expectation.child.canonicalPath,
            allowedRoots: [expectation.root.canonicalPath],
            managedRelocation: 'live-conversation',
            conversationDirectoryExpectation: expectation,
          }),
        ).resolves.toMatchObject({
          newCwd: expectation.child.canonicalPath,
        });
        await expect(
          agent.extMethod(
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingCommit,
            {
              sessionId,
              conversationDirectoryExpectation: expectation,
            },
          ),
        ).resolves.toEqual({ sessionId, committed: true });
        await expect(
          agent.extMethod(
            SERVE_CONTROL_EXT_METHODS.sessionManagedConversationBindingRelease,
            {
              sessionId,
              conversationDirectoryExpectation: expectation,
            },
          ),
        ).resolves.toEqual({ sessionId, released: true });
        expect(innerConfig.relocateWorkingDirectory).toHaveBeenCalledWith(
          expectation.child.canonicalPath,
          expectation.child.canonicalPath,
          { skipProcessChdir: true, skipArtifactMigration: true },
        );
        expect(
          lastSessionMock?.installPendingManagedConversationBinding,
        ).toHaveBeenCalledOnce();
        expect(
          lastSessionMock?.commitManagedConversationBinding,
        ).toHaveBeenCalledWith(expectation);
        expect(
          lastSessionMock?.releaseManagedConversationBinding,
        ).toHaveBeenCalledWith(expectation);
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it.each([0, Number.MAX_SAFE_INTEGER + 1])(
    'degrades instead of rejecting an unverifiable standalone inode %s',
    async (inode) => {
      // Mirrors the conversation-directory-identity degradation test: on a
      // volume whose file IDs are not verifiable (FAT-style ino 0, or a
      // Windows ID past the safe-integer range) the expectation builds
      // with inode 0 and sessionCd must resolve — a predicate that
      // unconditionally claims verifiability fails the parity check and
      // reintroduces the 'working directory identity is compromised'
      // rejection this PR removes.
      await withEmptyTrustedFolders(async (directory) => {
        const settings = makeSessionSettings({ mcpServers: {} });
        const { agent, agentPromise, sessionId, innerConfig } =
          await bootRelocatableSession(settings, 'expected-capability');
        const root = path.join(directory, 'Conversations');
        const target = path.join(root, getConversationDirectoryName(sessionId));
        await fs.mkdir(target, { recursive: true, mode: 0o700 });
        const realLstat = realFsPromises.lstat;
        vi.mocked(fs.lstat).mockImplementation((async (p: string) => {
          const stats = await realLstat(p);
          return {
            ...stats,
            ino: inode,
            isDirectory: () => stats.isDirectory(),
            isSymbolicLink: () => stats.isSymbolicLink(),
          } as Stats;
        }) as unknown as typeof fs.lstat);
        try {
          const expectation = await managedConversationExpectation(
            root,
            sessionId,
          );
          expect(expectation.root.inode).toBe(0);
          expect(expectation.child.inode).toBe(0);
          innerConfig.getSessionSourceType.mockReturnValue('standalone');
          innerConfig.getTargetDir.mockReturnValue(
            expectation.child.canonicalPath,
          );

          await expect(
            agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
              sessionId,
              path: expectation.child.canonicalPath,
              allowedRoots: [expectation.root.canonicalPath],
              managedRelocation: 'live-conversation',
              conversationDirectoryExpectation: expectation,
            }),
          ).resolves.toMatchObject({
            newCwd: expectation.child.canonicalPath,
          });
        } finally {
          vi.mocked(fs.lstat).mockRestore();
          mockConnectionState.resolve();
          await agentPromise;
        }
      });
    },
  );

  it('rejects standalone relocation while child-local background work is active', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const settings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(settings, 'expected-capability');
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, getConversationDirectoryName(sessionId));
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const expectation = await managedConversationExpectation(root, sessionId);
      innerConfig.getSessionSourceType.mockReturnValue('standalone');
      lastSessionMock?.hasStandaloneRelocationBlockers.mockReturnValue(true);

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: expectation.child.canonicalPath,
            allowedRoots: [expectation.root.canonicalPath],
            managedRelocation: 'live-conversation',
            conversationDirectoryExpectation: expectation,
          }),
        ).rejects.toMatchObject({
          data: { errorKind: 'session_busy' },
        });
        expect(innerConfig.relocateWorkingDirectory).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('rejects a standalone directory identity replaced during Config relocation', async (ctx) => {
    await withEmptyTrustedFolders(async (directory) => {
      const settings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(settings, 'expected-capability');
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, getConversationDirectoryName(sessionId));
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const expectation = await managedConversationExpectation(root, sessionId);
      if (expectation.child.inode === 0) {
        mockConnectionState.resolve();
        await agentPromise;
        ctx.skip();
        return;
      }
      innerConfig.getSessionSourceType.mockReturnValue('standalone');
      innerConfig.relocateWorkingDirectory.mockImplementation(async () => {
        const previous = `${expectation.child.canonicalPath}.previous`;
        const replacement = `${expectation.child.canonicalPath}.replacement`;
        await fs.mkdir(replacement, { mode: 0o700 });
        await fs.rename(expectation.child.canonicalPath, previous);
        await fs.rename(replacement, expectation.child.canonicalPath);
        return {};
      });

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: expectation.child.canonicalPath,
            allowedRoots: [expectation.root.canonicalPath],
            managedRelocation: 'live-conversation',
            conversationDirectoryExpectation: expectation,
          }),
        ).rejects.toThrow(
          'The standalone working directory identity is compromised.',
        );
        expect(innerConfig.relocateWorkingDirectory).toHaveBeenCalledOnce();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('rejects a stale standalone directory identity before Config mutation', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const settings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(settings, 'expected-capability');
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, getConversationDirectoryName(sessionId));
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const expectation = await managedConversationExpectation(root, sessionId);
      innerConfig.getSessionSourceType.mockReturnValue('standalone');

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: expectation.child.canonicalPath,
            allowedRoots: [expectation.root.canonicalPath],
            managedRelocation: 'live-conversation',
            conversationDirectoryExpectation: {
              ...expectation,
              child: {
                ...expectation.child,
                inode: expectation.child.inode + 1,
              },
            },
          }),
        ).rejects.toThrow(
          'The standalone working directory identity is compromised.',
        );
        expect(innerConfig.relocateWorkingDirectory).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('reports a missing standalone root as recreatable', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const settings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(settings, 'expected-capability');
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, getConversationDirectoryName(sessionId));
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const expectation = await managedConversationExpectation(root, sessionId);
      innerConfig.getSessionSourceType.mockReturnValue('standalone');
      await fs.rename(root, `${root}.missing`);

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: expectation.child.canonicalPath,
            allowedRoots: [expectation.root.canonicalPath],
            managedRelocation: 'live-conversation',
            conversationDirectoryExpectation: expectation,
          }),
        ).rejects.toMatchObject({
          data: { errorKind: 'working_directory_missing' },
        });
        expect(innerConfig.relocateWorkingDirectory).not.toHaveBeenCalled();
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('keeps ordinary cd subject to global folder trust for a private parent', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, 'conversation-ordinary');
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const canonicalRoot = await fs.realpath(root);
      const canonicalTarget = await fs.realpath(target);
      const settings = makeSessionSettings({
        mcpServers: {},
        security: { folderTrust: { enabled: true } },
      });
      const { agent, agentPromise, sessionId } = await bootRelocatableSession(
        settings,
        'expected-capability',
      );

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: canonicalTarget,
            allowedRoots: [canonicalRoot],
          }),
        ).rejects.toThrow('Directory not trusted');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('resolves the cd trust gate from the session workspace, not the stale this.settings cache', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, 'conversation-cross-workspace');
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const canonicalRoot = await fs.realpath(root);
      const canonicalTarget = await fs.realpath(target);
      // Session A's workspace enables folder trust.
      const aSettings = makeSessionSettings({
        mcpServers: {},
        security: { folderTrust: { enabled: true } },
      });
      const { agent, agentPromise, sessionId } = await bootRelocatableSession(
        aSettings,
        'expected-capability',
      );
      // A different workspace's activity has since refreshed the agent's
      // "latest loaded" cache to a workspace that DISABLES folder trust.
      // Reading that cache in the cd gate (the pre-fix bug) would switch off
      // session A's trust check and admit the untrusted cd; the fix reads
      // config.getFolderTrust() (A's admission-workspace flag), so the gate
      // still enforces.
      (agent as unknown as { settings: LoadedSettings }).settings =
        makeSessionSettings({
          mcpServers: {},
          security: { folderTrust: { enabled: false } },
        });

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: canonicalTarget,
            allowedRoots: [canonicalRoot],
          }),
        ).rejects.toThrow('Directory not trusted');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('does not gate cd when the session workspace disables folder trust, even if the stale cache enables it', async () => {
    // Mirror of the test above. Session A's own workspace DISABLES folder
    // trust, while the stale `this.settings` cache holds a trust-ENABLED
    // workspace. The gate must follow A's own settings and NOT gate the cd —
    // otherwise a gate that OR-combined both sources would fail closed and
    // spuriously reject an ordinary cd for a session whose workspace never
    // asked for trust enforcement.
    await withEmptyTrustedFolders(async (directory) => {
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, 'conversation-trust-disabled');
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const canonicalRoot = await fs.realpath(root);
      const canonicalTarget = await fs.realpath(target);
      // Session A's workspace disables folder trust.
      const aSettings = makeSessionSettings({ mcpServers: {} });
      const { agent, agentPromise, sessionId } = await bootRelocatableSession(
        aSettings,
        'expected-capability',
      );
      (agent as unknown as { settings: LoadedSettings }).settings =
        makeSessionSettings({
          mcpServers: {},
          security: { folderTrust: { enabled: true } },
        });

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: canonicalTarget,
            allowedRoots: [canonicalRoot],
          }),
        ).resolves.toMatchObject({ newCwd: canonicalTarget });
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('keeps the cd trust gate armed after the cwd drifts into a settings-less subdirectory', async () => {
    // The gate must bind folder-trust to the ADMISSION workspace, not re-read
    // it from the current cwd: a prior cd moves targetDir into a subdirectory
    // that carries no `.qwen/settings.json`, so a cwd-keyed read would resolve
    // disabled (isFolderTrustEnabled defaults to false) and disarm the gate
    // for the rest of the session. config.getFolderTrust() stays true, so an
    // untrusted cd is still rejected.
    await withEmptyTrustedFolders(async (directory) => {
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, 'conversation-subtree-drift');
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const canonicalRoot = await fs.realpath(root);
      const canonicalTarget = await fs.realpath(target);
      const aSettings = makeSessionSettings({
        mcpServers: {},
        security: { folderTrust: { enabled: true } },
      });
      const { agent, agentPromise, sessionId, innerConfig } =
        await bootRelocatableSession(aSettings, 'expected-capability');
      // cwd has drifted into a subdirectory whose settings disable folder
      // trust. A cwd-keyed gate would read this and skip; the admission-bound
      // config.getFolderTrust() must not.
      innerConfig.getTargetDir.mockReturnValue('/tmp/sub');
      vi.mocked(loadSettings).mockImplementation((cwd?: string) =>
        cwd === '/tmp/sub'
          ? makeSessionSettings({ mcpServers: {} })
          : aSettings,
      );

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: canonicalTarget,
            allowedRoots: [canonicalRoot],
          }),
        ).rejects.toThrow('Directory not trusted');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it('rejects a Live managed relocation from a non-private ACP parent', async () => {
    await withEmptyTrustedFolders(async (directory) => {
      const root = path.join(directory, 'Conversations');
      const target = path.join(root, 'conversation-untrusted-parent');
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const canonicalRoot = await fs.realpath(root);
      const canonicalTarget = await fs.realpath(target);
      const settings = makeSessionSettings({
        mcpServers: {},
        security: { folderTrust: { enabled: true } },
      });
      const { agent, agentPromise, sessionId } =
        await bootRelocatableSession(settings);

      try {
        await expect(
          agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
            sessionId,
            path: canonicalTarget,
            allowedRoots: [canonicalRoot],
            managedRelocation: 'live-conversation',
          }),
        ).rejects.toThrow('trusted private ACP parent');
      } finally {
        mockConnectionState.resolve();
        await agentPromise;
      }
    });
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a Live managed relocation through a non-private allowed root',
    async () => {
      await withEmptyTrustedFolders(async (directory) => {
        const root = path.join(directory, 'Conversations');
        const target = path.join(root, 'conversation-public-root');
        await fs.mkdir(target, { recursive: true, mode: 0o700 });
        const canonicalRoot = await fs.realpath(root);
        const canonicalTarget = await fs.realpath(target);
        await fs.chmod(canonicalRoot, 0o755);
        const settings = makeSessionSettings({
          mcpServers: {},
          security: { folderTrust: { enabled: true } },
        });
        const { agent, agentPromise, sessionId } = await bootRelocatableSession(
          settings,
          'expected-capability',
        );

        try {
          await expect(
            agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
              sessionId,
              path: canonicalTarget,
              allowedRoots: [canonicalRoot],
              managedRelocation: 'live-conversation',
            }),
          ).rejects.toThrow('owner-only allowed root');
        } finally {
          mockConnectionState.resolve();
          await agentPromise;
        }
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a Live managed relocation through a symlinked allowed root',
    async () => {
      await withEmptyTrustedFolders(async (directory) => {
        const realRoot = path.join(directory, 'real-root');
        const target = path.join(realRoot, 'conversation-symlinked-root');
        await fs.mkdir(target, { recursive: true, mode: 0o700 });
        const linkedRoot = path.join(directory, 'Conversations');
        await fs.symlink(realRoot, linkedRoot);
        const canonicalTarget = await fs.realpath(target);
        const settings = makeSessionSettings({
          mcpServers: {},
          security: { folderTrust: { enabled: true } },
        });
        const { agent, agentPromise, sessionId } = await bootRelocatableSession(
          settings,
          'expected-capability',
        );

        try {
          await expect(
            agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionCd, {
              sessionId,
              path: canonicalTarget,
              allowedRoots: [linkedRoot],
              managedRelocation: 'live-conversation',
            }),
          ).rejects.toThrow('owner-only allowed root');
        } finally {
          mockConnectionState.resolve();
          await agentPromise;
        }
      });
    },
  );

  it('sessionArtifactsPersist rejects a missing session id', async () => {
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        kind: 'event',
        payload: {},
      }),
    ).rejects.toThrowError(/Invalid or missing sessionId/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionArtifactsPersist rejects an invalid kind', async () => {
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId: 'session-A',
        kind: 'other',
        payload: {},
      }),
    ).rejects.toThrowError(/Invalid or missing artifact persist kind/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionArtifactsPersist rejects a missing payload', async () => {
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId: 'session-A',
        kind: 'event',
      }),
    ).rejects.toThrowError(/Invalid or missing artifact persist payload/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionArtifactsPersist rejects a missing live session', async () => {
    const { agent, agentPromise } = await bootAcpAgent();

    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId: 'session-A',
        kind: 'event',
        payload: {
          v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
          sessionId: 'session-A',
          sequence: 1,
          recordedAt: '2026-07-04T00:00:00.000Z',
          changes: [],
        },
      }),
    ).rejects.toThrowError(/Session not found for id: session-A/);

    mockConnectionState.resolve();
    await agentPromise;
  });

  it('sessionArtifactsPersist rejects when chat recording is unavailable', async () => {
    const sessionId = 'session-A';
    const innerConfig = await setupSessionMocks(sessionId);
    innerConfig.getChatRecordingService = vi.fn().mockReturnValue(undefined);
    const { agent, agentPromise } = await bootAcpAgent();

    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    await expect(
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionArtifactsPersist, {
        sessionId,
        kind: 'event',
        payload: {
          v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
          sessionId,
          sequence: 1,
          recordedAt: '2026-07-04T00:00:00.000Z',
          changes: [],
        },
      }),
    ).rejects.toThrowError(/Chat recording service unavailable/);

    mockConnectionState.resolve();
    await agentPromise;
  });
});
