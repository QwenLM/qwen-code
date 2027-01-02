/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptResponse } from '@agentclientprotocol/sdk';
import {
  CHILD_NOTIFICATIONS,
  PERMISSIONS_SET_RULES_METHOD,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer } from '@qwen-code/cli/acp';
import { ConfigSource, CoreEvent, coreEvents } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hashProjectHooksBlock,
  persistHookApproval,
} from './ext/workspace-hooks-control.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

const ID = '11111111-1111-4111-8111-11111111111a';

function attachMockSessionState(
  server: unknown,
  sessionId: string,
  state: {
    active: boolean;
    disposed?: boolean;
    sendAvailableCommands: () => Promise<void>;
  },
): void {
  const sessions = (
    server as {
      sessions?: Map<
        string,
        {
          active: boolean;
          disposed?: boolean;
          host: {
            sendAvailableCommands: () => Promise<void>;
            dispose: () => Promise<void>;
          };
        }
      >;
    }
  ).sessions;
  sessions?.set(sessionId, {
    active: state.active,
    disposed: state.disposed ?? false,
    host: {
      sendAvailableCommands: state.sendAvailableCommands,
      dispose: vi.fn(async () => {}),
    },
  });
}

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('QwenAcpServer workspace refresh control methods', () => {
  it('wires workspace refresh methods and rejects malformed workspace changes', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-refresh-'));
    const approvalsPath = path.join(dir, 'hookApprovals.json');
    const prevApprovalsPath = process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = approvalsPath;
    try {
      const { server, live, manager, extNotification, sessionUpdate } =
        setupQwenAcpServer({
          parentCapability: 'secret',
        });
      live.add(ID);
      const sendAvailableCommands = vi.fn(async () => {});
      attachMockSessionState(server, ID, {
        active: false,
        sendAvailableCommands,
      });
      const reloadSkills = vi.fn(async () => ({ skills: [] }));
      const reloadPlugins = vi.fn(async () => ({
        plugins: [],
        commands: [
          { name: 'help', description: 'CLI only' },
          { name: 'plugin-cmd', description: 'From extension' },
        ],
        error_count: 0,
      }));
      const reloadHooks = vi.fn(async () => {});
      const setAllHooksDisabled = vi.fn();
      const reloadModelConfigFromDisk = vi.fn(async () => {});
      const refreshRuntimeContext = vi.fn();
      const stopTask = vi.fn(async () => ({}));
      const listModels = vi.fn(async () => []);
      const mockConfig = {
        getSessionArtifactProjectRoot: () => dir,
        getTargetDir: () => dir,
        isTrustedFolder: () => true,
        getModel: () => 'qwen-subscription/qwen3.8-max',
        getLoadedSettings: () => ({
          merged: {
            disableAllHooks: true,
            security: { auth: { selectedType: 'qwen-subscription' } },
          },
        }),
        reloadHooks,
        setAllHooksDisabled,
        updateHookDefinitions: vi.fn(),
        getHookSystem: () => ({ initialize: vi.fn(async () => {}) }),
        reloadModelConfigFromDisk,
        getModelProviderManager: () => ({ listModels }),
      };

      Object.assign(manager, {
        getActiveSessionIds: () => [ID],
        get: (id: string) =>
          id === ID
            ? {
                requireConfig: () => mockConfig,
                peekQueryRunner: () => ({ refreshRuntimeContext }),
                taskRegistry: {
                  all: () => [{ id: 'task-1', status: 'running' }],
                },
              }
            : undefined,
        reloadSkills,
        reloadPlugins,
        stopTask,
      });
      vi.spyOn(
        server as unknown as { getCallContext(id: string): unknown },
        'getCallContext',
      ).mockReturnValue({ signal: new AbortController().signal });

      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {}),
      ).resolves.toEqual({
        sessionsRefreshed: 1,
        sessionsFailed: 0,
        configsRefreshed: 1,
        configsFailed: 0,
        reason: 'all',
      });
      expect(reloadSkills).toHaveBeenCalledOnce();

      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceExtensionsRefresh, {
          sessionId: ID,
        }),
      ).resolves.toEqual({ ok: true });
      expect(reloadPlugins).toHaveBeenCalledOnce();
      // Uses AcpSessionHost.sendAvailableCommands() (ACP-filtered) instead of
      // forwarding the unfiltered SDK snapshot directly to sessionUpdate.
      expect(sendAvailableCommands).toHaveBeenCalledOnce();
      expect(sessionUpdate).not.toHaveBeenCalled();

      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.projectHooksApprove, {
          cwd: dir,
          decision: 'approve',
          hash: 'abc123',
        }),
      ).resolves.toEqual({ decision: 'approve', reloaded: true });
      expect(reloadHooks).toHaveBeenCalledWith('manual');
      expect(setAllHooksDisabled).toHaveBeenCalledWith(true);

      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceHooksReload, {
          cwd: dir,
        }),
      ).resolves.toEqual({ reloaded: true });

      await expect(
        server.extMethod(
          SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
          { subscriptionSignedOut: true },
        ),
      ).resolves.toEqual({ configsRefreshed: 1, configsFailed: 0 });
      expect(stopTask).toHaveBeenCalledWith(expect.anything(), ID, 'task-1');
      expect(reloadModelConfigFromDisk).toHaveBeenCalledOnce();
      expect(refreshRuntimeContext).toHaveBeenCalledWith({
        resetModelRouting: true,
      });
      expect(extNotification).toHaveBeenCalledWith(
        CHILD_NOTIFICATIONS.modelUpdate,
        {
          v: 1,
          sessionId: ID,
          currentModelId: 'qwen-subscription/qwen3.8-max',
          subscriptionSignedOut: true,
        },
      );

      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {
          modelPreferencesOnly: true,
        }),
      ).rejects.toMatchObject({ code: -32601 });
      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {}),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        server.extMethod(PERMISSIONS_SET_RULES_METHOD, {}),
      ).rejects.toMatchObject({ code: -32601 });
    } finally {
      if (prevApprovalsPath === undefined) {
        delete process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
      } else {
        process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = prevApprovalsPath;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('enforces persisted hook approvals on sessionOpened and HookDiagnosticsChanged, and routes pre-prompt commandsChanged through sendAvailableCommands', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-hooks-open-'));
    const approvalsPath = path.join(dir, 'hookApprovals.json');
    const prevApprovalsPath = process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = approvalsPath;
    try {
      const hooks = {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo hi' }] }],
      };
      await mkdir(path.join(dir, '.qwen'), { recursive: true });
      await writeFile(
        path.join(dir, '.qwen', 'settings.json'),
        JSON.stringify({ hooks }),
      );
      const hash = hashProjectHooksBlock(hooks, { files: {}, settings: null });
      await persistHookApproval(dir, 'rejected', hash, approvalsPath);

      const { server, live, manager, emitManagerEvent, sessionUpdate } =
        setupQwenAcpServer({
          parentCapability: 'secret',
        });
      live.add(ID);
      const sendAvailableCommands = vi.fn(async () => {});
      attachMockSessionState(server, ID, {
        active: false,
        sendAvailableCommands,
      });

      const updateHookDefinitions = vi.fn();
      const initialize = vi.fn(async () => {});
      const registerHook = vi.fn();
      const refreshFileWatcher = vi.fn();
      const mockConfig = {
        getSessionArtifactProjectRoot: () => dir,
        getTargetDir: () => dir,
        isTrustedFolder: () => true,
        updateHookDefinitions,
        getHookSystem: () => ({
          initialize,
          refreshFileWatcher,
          getRegistry: () => ({
            getAllHooks: () => [],
            registerHook,
          }),
        }),
      };
      Object.assign(manager, {
        get: (id: string) =>
          id === ID ? { requireConfig: () => mockConfig } : undefined,
      });

      emitManagerEvent({ type: 'sessionOpened', sessionId: ID });
      await Promise.resolve();
      expect(updateHookDefinitions).toHaveBeenCalledWith({ projectHooks: {} });
      expect(initialize).toHaveBeenCalledWith({ emitToFeed: false });
      expect(registerHook).not.toHaveBeenCalled();

      // Approved hooks on an untrusted folder register with ConfigSource.Project.
      await persistHookApproval(dir, 'approved', hash, approvalsPath);
      mockConfig.isTrustedFolder = () => false;
      updateHookDefinitions.mockClear();
      emitManagerEvent({ type: 'sessionOpened', sessionId: ID });
      await Promise.resolve();
      expect(updateHookDefinitions).not.toHaveBeenCalled();
      expect(registerHook).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'command',
          command: 'echo hi',
          source: ConfigSource.Project,
        }),
        'PreToolUse',
        expect.objectContaining({ source: ConfigSource.Project }),
      );
      expect(refreshFileWatcher).toHaveBeenCalledOnce();

      // A background settings reload emits HookDiagnosticsChanged; approved hooks are re-registered.
      registerHook.mockClear();
      coreEvents.emit(CoreEvent.HookDiagnosticsChanged, { sessionId: ID });
      await Promise.resolve();
      expect(registerHook).toHaveBeenCalledOnce();

      // Pre-prompt commandsChanged uses AcpSessionHost.sendAvailableCommands() (not raw sessionUpdate).
      (
        server as unknown as {
          onThreadEvent(id: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(ID, {
        kind: 'notice',
        notice: {
          kind: 'commandsChanged',
          commands: [
            { name: 'help', description: 'CLI only' },
            { name: 'live-skill', description: 'Added skill' },
          ],
        },
      });
      await Promise.resolve();
      expect(sendAvailableCommands).toHaveBeenCalledOnce();
      expect(sessionUpdate).not.toHaveBeenCalled();

      // Active sessions already emit via AcpSessionHost.handleNotice — no duplicate emit here.
      sendAvailableCommands.mockClear();
      attachMockSessionState(server, ID, {
        active: true,
        sendAvailableCommands,
      });
      (
        server as unknown as {
          onThreadEvent(id: string, event: Record<string, unknown>): void;
        }
      ).onThreadEvent(ID, {
        kind: 'notice',
        notice: { kind: 'commandsChanged', commands: [] },
      });
      await Promise.resolve();
      expect(sendAvailableCommands).not.toHaveBeenCalled();
    } finally {
      if (prevApprovalsPath === undefined) {
        delete process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
      } else {
        process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = prevApprovalsPath;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('waits for an active turn to settle and tolerates an uninitialized taskRegistry during subscriptionSignedOut', async () => {
    const { server, live, manager } = setupQwenAcpServer({
      parentCapability: 'secret',
    });
    live.add(ID);

    const events: string[] = [];
    let releasePrompt!: () => void;
    const promptBlocked = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });

    vi.spyOn(AcpServer.prototype, 'prompt').mockImplementation(async () => {
      await promptBlocked;
      events.push('prompt-settled');
      return { stopReason: 'cancelled' } satisfies PromptResponse;
    });
    vi.spyOn(AcpServer.prototype, 'cancel').mockImplementation(async () => {
      events.push('cancel-called');
      queueMicrotask(() => releasePrompt());
    });

    const mockConfig = {
      getModel: () => 'qwen-subscription/qwen3.8-max',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'qwen-subscription' } } },
      }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        events.push('reload-called');
      }),
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    };

    Object.assign(manager, {
      getActiveSessionIds: () => [ID],
      get: (id: string) =>
        id === ID
          ? {
              requireConfig: () => mockConfig,
              get taskRegistry() {
                throw new Error('taskRegistry not initialized');
              },
            }
          : undefined,
    });

    const inFlight = server.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: 'hi' }],
    });
    await Promise.resolve();

    await expect(
      server.extMethod(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { subscriptionSignedOut: true },
      ),
    ).resolves.toEqual({ configsRefreshed: 1, configsFailed: 0 });
    await inFlight;

    expect(events).toEqual([
      'cancel-called',
      'prompt-settled',
      'reload-called',
    ]);
  });
});
