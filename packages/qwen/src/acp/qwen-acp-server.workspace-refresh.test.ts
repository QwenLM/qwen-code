/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PromptResponse } from '@agentclientprotocol/sdk';
import {
  CHILD_NOTIFICATIONS,
  PERMISSIONS_SET_RULES_METHOD,
  SERVE_CONTROL_EXT_METHODS,
} from '@qwen-code/acp-protocol/child/methods.js';
import { AcpServer, type AcpServerParams } from '@qwen-code/cli/acp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QwenAcpServer, type QwenAcpServerOptions } from './qwen-acp-server.js';

const ID = '11111111-1111-4111-8111-11111111111a';

const createdServers: QwenAcpServer[] = [];

function setup(options: Partial<QwenAcpServerOptions> = {}) {
  const live = new Set<string>();
  const extNotification = vi.fn(async () => {});
  const sessionUpdate = vi.fn(async () => {});
  const manager: Record<string, unknown> = {
    provideHost: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    isLive: (id: string) => live.has(id),
    requireSession: () => ({ persistSessionCheckpoint: vi.fn(async () => {}) }),
    close: vi.fn(async (id: string) => void live.delete(id)),
    shutdown: vi.fn(async () => {}),
  };
  const server = new QwenAcpServer(
    {
      argv: {},
      connection: { extNotification, sessionUpdate },
      manager,
      managerReady: Promise.resolve(),
    } as unknown as AcpServerParams,
    { parentCapability: undefined, toolGuardInstalled: false, ...options },
  );
  createdServers.push(server);
  return { server, live, manager, extNotification };
}

afterEach(async () => {
  while (createdServers.length > 0) await createdServers.pop()?.dispose();
  vi.restoreAllMocks();
});

describe('QwenAcpServer workspace refresh control methods', () => {
  it('wires skills, extensions, hooks, and model-providers refresh methods and keeps W2-4 unimplemented', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-acp-refresh-'));
    const approvalsPath = path.join(dir, 'hookApprovals.json');
    const prevApprovalsPath = process.env['QWEN_CODE_HOOK_APPROVALS_PATH'];
    process.env['QWEN_CODE_HOOK_APPROVALS_PATH'] = approvalsPath;
    try {
      const { server, live, manager, extNotification } = setup({
        parentCapability: 'secret',
      });
      live.add(ID);
      const reloadSkills = vi.fn(async () => ({ skills: [] }));
      const reloadPlugins = vi.fn(async () => ({ plugins: [] }));
      const reloadHooks = vi.fn(async () => {});
      const setAllHooksDisabled = vi.fn();
      const reloadModelConfigFromDisk = vi.fn(async () => {});
      const stopTask = vi.fn(async () => ({}));
      const listModels = vi.fn(async () => []);
      const mockConfig = {
        getSessionArtifactProjectRoot: () => dir,
        getTargetDir: () => dir,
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
      expect(extNotification).toHaveBeenCalledWith(
        CHILD_NOTIFICATIONS.modelUpdate,
        {
          v: 1,
          sessionId: ID,
          currentModelId: 'qwen-subscription/qwen3.8-max',
          subscriptionSignedOut: true,
        },
      );

      // W2-4 methods remain unimplemented in this PR.
      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceReload, {}),
      ).rejects.toMatchObject({ code: -32601 });
      await expect(
        server.extMethod(SERVE_CONTROL_EXT_METHODS.workspaceChange, {}),
      ).rejects.toMatchObject({ code: -32601 });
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

  it('waits for an active turn to settle and tolerates an uninitialized taskRegistry during subscriptionSignedOut', async () => {
    const { server, live, manager } = setup({ parentCapability: 'secret' });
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
