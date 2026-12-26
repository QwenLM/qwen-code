/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  handleProjectHooksApprove,
  handleWorkspaceHooksReload,
  normalizeProjectRoot,
  persistHookApproval,
  type HookApprovalDecision,
} from './workspace-hooks-control.js';
import {
  handleWorkspaceModelProvidersReload,
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
} from './workspace-model-providers-reload.js';
import {
  handleWorkspaceExtensionsRefresh,
  handleWorkspaceSkillsRefresh,
} from './workspace-refresh-control.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createTempApprovalsPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'qwen-hook-approvals-'));
  tempDirs.push(dir);
  return path.join(dir, 'hookApprovals.json');
}

describe('handleWorkspaceSkillsRefresh', () => {
  it('validates parameters', async () => {
    const host = {
      getActiveSessionIds: () => ['s1'],
      isLive: (id: string) => id === 's1',
      reloadSkills: vi.fn(async () => ({ skills: [] })),
    };

    await expect(
      handleWorkspaceSkillsRefresh({ includeUserSettings: 'yes' }, host),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      handleWorkspaceSkillsRefresh({ reason: 'invalid' }, host),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      handleWorkspaceSkillsRefresh(
        { reason: 'content', includeUserSettings: true },
        host,
      ),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      handleWorkspaceSkillsRefresh({ sessionIds: [''] }, host),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      handleWorkspaceSkillsRefresh({ sessionIds: ['missing'] }, host),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('fans out reloadSkills across live sessions and reports partial failures', async () => {
    const reloadSkills = vi.fn(async (sessionId: string) => {
      if (sessionId === 's2') throw new Error('disk error');
      return { skills: [] };
    });
    const host = {
      getActiveSessionIds: () => ['s1', 's2', 's3'],
      isLive: () => true,
      reloadSkills,
    };

    await expect(handleWorkspaceSkillsRefresh({}, host)).resolves.toEqual({
      sessionsRefreshed: 2,
      sessionsFailed: 1,
      configsRefreshed: 2,
      configsFailed: 1,
      reason: 'all',
    });
    expect(reloadSkills).toHaveBeenCalledTimes(3);
  });

  it('reports zero config counts when reason is settings and deduplicates sessionIds', async () => {
    const uuid = '11111111-1111-4111-8111-11111111111a';
    const reloadSkills = vi.fn(async () => ({ skills: [] }));
    const host = {
      getActiveSessionIds: () => [uuid, 's2'],
      isLive: (id: string) => id === uuid,
      reloadSkills,
    };

    await expect(
      handleWorkspaceSkillsRefresh(
        { reason: 'settings', sessionIds: [uuid, ` ${uuid.toUpperCase()} `] },
        host,
      ),
    ).resolves.toEqual({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'settings',
    });
    expect(reloadSkills).toHaveBeenCalledExactlyOnceWith(uuid);

    await expect(
      handleWorkspaceSkillsRefresh({ reason: 'all', sessionIds: [] }, host),
    ).resolves.toEqual({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
  });
});

describe('handleWorkspaceExtensionsRefresh', () => {
  it('validates parameters', async () => {
    const host = {
      getActiveSessionIds: () => ['s1'],
      isLive: (id: string) => id === 's1',
      reloadPlugins: vi.fn(async () => ({})),
      reloadSkills: vi.fn(async () => ({})),
    };

    await expect(
      handleWorkspaceExtensionsRefresh({ skillsOnly: 'true' }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleWorkspaceExtensionsRefresh({ refreshBootstrap: 1 }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: '' }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 'missing' }, host),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('refreshes plugins and skills for a targeted session and propagates failures', async () => {
    const reloadPlugins = vi.fn(async () => ({ plugins: [] }));
    const reloadSkills = vi.fn(async () => ({ skills: [] }));
    const host = {
      getActiveSessionIds: () => ['s1'],
      isLive: (id: string) => id === 's1',
      reloadPlugins,
      reloadSkills,
    };

    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 's1' }, host),
    ).resolves.toEqual({ ok: true });
    expect(reloadPlugins).toHaveBeenCalledExactlyOnceWith('s1');
    expect(reloadSkills).not.toHaveBeenCalled();

    reloadPlugins.mockClear();
    reloadSkills.mockClear();
    await expect(
      handleWorkspaceExtensionsRefresh(
        { sessionId: 's1', skillsOnly: true, refreshBootstrap: false },
        host,
      ),
    ).resolves.toEqual({ ok: true });
    expect(reloadPlugins).not.toHaveBeenCalled();
    expect(reloadSkills).toHaveBeenCalledExactlyOnceWith('s1');

    reloadPlugins.mockRejectedValueOnce(new Error('plugin load failed'));
    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 's1' }, host),
    ).rejects.toThrow('plugin load failed');
  });

  it('fans out across all live sessions when sessionId is omitted', async () => {
    const reloadPlugins = vi.fn(async (id: string) => {
      if (id === 's2') throw new Error('failed');
      return {};
    });
    const reloadSkills = vi.fn(async () => ({}));
    const host = {
      getActiveSessionIds: () => ['s1', 's2'],
      isLive: () => true,
      reloadPlugins,
      reloadSkills,
    };

    await expect(handleWorkspaceExtensionsRefresh({}, host)).resolves.toEqual({
      ok: false,
      sessionsRefreshed: 1,
      sessionsFailed: 1,
    });
  });
});

describe('workspace hooks approve and reload', () => {
  function makeMockConfig(opts: {
    projectRoot: string;
    targetDir?: string;
    mergedSettings?: Record<string, unknown>;
    reloadError?: Error;
  }) {
    const hookInitialize = vi.fn(async () => {});
    const updateHookDefinitions = vi.fn();
    const setAllHooksDisabled = vi.fn();
    const reloadHooks = vi.fn(async () => {
      if (opts.reloadError) throw opts.reloadError;
    });
    const config = {
      getSessionArtifactProjectRoot: () => opts.projectRoot,
      getTargetDir: () => opts.targetDir ?? opts.projectRoot,
      getWorkingDir: () => opts.targetDir ?? opts.projectRoot,
      reloadHooks,
      updateHookDefinitions,
      setAllHooksDisabled,
      getLoadedSettings: () => ({ merged: opts.mergedSettings ?? {} }),
      getHookSystem: () => ({ initialize: hookInitialize }),
    } as unknown as Config;
    return {
      config,
      reloadHooks,
      updateHookDefinitions,
      setAllHooksDisabled,
      hookInitialize,
    };
  }

  it('validates approve params', async () => {
    const host = {
      getActiveSessionIds: () => [],
      getSessionConfig: () => undefined,
    };

    await expect(
      handleProjectHooksApprove({ decision: 'maybe' }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleProjectHooksApprove({ decision: 'approve', hash: 123 }, host),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      handleProjectHooksApprove({ decision: 'approve', hash: '' }, host),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('refuses to overwrite corrupt hookApprovals.json, strips comments, preserves unknown entries, and skips no-op rewrites', async () => {
    const approvalsPath = await createTempApprovalsPath();
    await writeFile(approvalsPath, '{invalid json', 'utf8');
    await expect(
      persistHookApproval('/work/repo', 'approved', 'h1', approvalsPath),
    ).rejects.toThrow();
    expect(await readFile(approvalsPath, 'utf8')).toBe('{invalid json');

    await writeFile(
      approvalsPath,
      `{\n  // hand-edited comment\n  "${normalizeProjectRoot('/work/other')}": { "hash": "h0", "status": "approved" },\n  "futureMeta": { "v": 2 }\n}\n`,
      'utf8',
    );
    await persistHookApproval('/work/repo', 'approved', 'h1', approvalsPath);
    await persistHookApproval('/work/repo', 'approved', 'h1', approvalsPath);
    expect(JSON.parse(await readFile(approvalsPath, 'utf8'))).toEqual({
      [normalizeProjectRoot('/work/other')]: { hash: 'h0', status: 'approved' },
      futureMeta: { v: 2 },
      [normalizeProjectRoot('/work/repo')]: { hash: 'h1', status: 'approved' },
    });
  });

  it('persists decision, scopes reloads by workspace root, and suppresses rejected project hooks', async () => {
    const approvalsPath = await createTempApprovalsPath();
    const repoRoot = '/work/repo';
    const sameWorkspace = makeMockConfig({
      projectRoot: repoRoot,
      targetDir: '/work/repo/subdir',
      mergedSettings: { disableAllHooks: false },
    });
    const otherWorkspace = makeMockConfig({
      projectRoot: '/work/other',
      mergedSettings: { disableAllHooks: false },
    });
    const configs = new Map<string, Config>([
      ['s1', sameWorkspace.config],
      ['s2', otherWorkspace.config],
    ]);
    const host = {
      getActiveSessionIds: () => ['s1', 's2'],
      getSessionConfig: (id: string) => configs.get(id),
      getApprovalsPath: () => approvalsPath,
    };
    const decisionOverrides = new Map<string, HookApprovalDecision>();

    await expect(
      handleProjectHooksApprove(
        { cwd: repoRoot, decision: 'reject', hash: 'hash-1' },
        host,
        decisionOverrides,
      ),
    ).resolves.toEqual({ decision: 'reject', reloaded: true });

    const persisted = JSON.parse(await readFile(approvalsPath, 'utf8'));
    expect(persisted).toEqual({
      [normalizeProjectRoot(repoRoot)]: { hash: 'hash-1', status: 'rejected' },
    });
    expect(sameWorkspace.reloadHooks).toHaveBeenCalledWith('manual');
    expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(sameWorkspace.hookInitialize).toHaveBeenCalledWith({
      emitToFeed: false,
    });
    expect(otherWorkspace.reloadHooks).not.toHaveBeenCalled();

    // Subsequent reload preserves the persisted rejection and syncs disableAllHooks.
    sameWorkspace.reloadHooks.mockClear();
    sameWorkspace.updateHookDefinitions.mockClear();
    sameWorkspace.hookInitialize.mockClear();
    (
      sameWorkspace.config as unknown as {
        getLoadedSettings: () => { merged: Record<string, unknown> };
      }
    ).getLoadedSettings = () => ({ merged: { disableAllHooks: true } });

    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
    ).resolves.toEqual({ reloaded: true });
    expect(sameWorkspace.reloadHooks).toHaveBeenCalledWith('manual');
    expect(sameWorkspace.setAllHooksDisabled).toHaveBeenLastCalledWith(true);
    expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(sameWorkspace.hookInitialize).toHaveBeenCalledWith({
      emitToFeed: false,
    });

    // Hash-less approval overrides a stale disk rejection during subsequent reloads.
    sameWorkspace.updateHookDefinitions.mockClear();
    sameWorkspace.hookInitialize.mockClear();
    await expect(
      handleProjectHooksApprove(
        { cwd: repoRoot, decision: 'approve' },
        host,
        decisionOverrides,
      ),
    ).resolves.toEqual({ decision: 'approve', reloaded: true });
    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
    ).resolves.toEqual({ reloaded: true });
    expect(sameWorkspace.updateHookDefinitions).not.toHaveBeenCalled();

    // Hash-bound approval persists approved status.
    await expect(
      handleProjectHooksApprove(
        { cwd: repoRoot, decision: 'approve', hash: 'hash-2' },
        host,
        decisionOverrides,
      ),
    ).resolves.toEqual({ decision: 'approve', reloaded: true });
    expect(
      JSON.parse(await readFile(approvalsPath, 'utf8'))[
        normalizeProjectRoot(repoRoot)
      ],
    ).toEqual({ hash: 'hash-2', status: 'approved' });
  });

  it('reports reloaded: true when no sessions match and false when reload fails', async () => {
    const approvalsPath = await createTempApprovalsPath();
    await expect(
      handleWorkspaceHooksReload(
        { cwd: '/work/empty' },
        {
          getActiveSessionIds: () => [],
          getSessionConfig: () => undefined,
          getApprovalsPath: () => approvalsPath,
        },
      ),
    ).resolves.toEqual({ reloaded: true });

    const failing = makeMockConfig({
      projectRoot: '/work/fail',
      reloadError: new Error('bad json'),
    });
    await expect(
      handleWorkspaceHooksReload(
        { cwd: '/work/fail' },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: () => failing.config,
          getApprovalsPath: () => approvalsPath,
        },
      ),
    ).resolves.toEqual({ reloaded: false });
  });
});

describe('handleWorkspaceModelProvidersReload', () => {
  it('reloads model config across live sessions, emits model updates, and reports subscription catalog warnings only when signed in', async () => {
    let model1 = 'openai/gpt-4o';
    const listModels1 = vi.fn(async () => []);
    const config1 = {
      getModel: () => model1,
      getLoadedSettings: () => ({ merged: {} }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        model1 = 'anthropic/claude-sonnet';
      }),
      getModelProviderManager: () => ({ listModels: listModels1 }),
    } as unknown as Config;

    const listModels2 = vi.fn(async () => {
      throw new Error('network down');
    });
    const config2 = {
      getModel: () => 'qwen-subscription/qwen3.8-max',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'qwen-subscription' } } },
      }),
      reloadModelConfigFromDisk: vi.fn(async () => {}),
      getModelProviderManager: () => ({ listModels: listModels2 }),
    } as unknown as Config;

    const config3 = {
      getModel: () => 'openai/gpt-4o-mini',
      getLoadedSettings: () => ({ merged: {} }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        throw new Error('malformed settings');
      }),
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['s1', config1],
      ['s2', config2],
      ['s3', config3],
    ]);
    const emitModelUpdate = vi.fn();

    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1', 's2', 's3'],
          getSessionConfig: (id) => map.get(id),
          isSubscriptionSignedIn: () => true,
          refreshSubscriptionCatalog: async () => {
            throw new Error('network down');
          },
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 2,
      configsFailed: 1,
      modelCatalogWarning: SUBSCRIPTION_MODELS_UNAVAILABLE,
    });

    expect(listModels1).toHaveBeenCalledWith({ skipCache: true });
    expect(listModels2).toHaveBeenCalledWith({ skipCache: true });
    expect(emitModelUpdate).toHaveBeenCalledExactlyOnceWith('s1', {
      currentModelId: 'anthropic/claude-sonnet',
    });

    // Cached subscription catalog returns SUBSCRIPTION_MODELS_CACHED.
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s2'],
          getSessionConfig: (id) => map.get(id),
          isSubscriptionSignedIn: () => true,
          refreshSubscriptionCatalog: async () => ({ cached: true }),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
      modelCatalogWarning: SUBSCRIPTION_MODELS_CACHED,
    });

    // Unsigned-in users never receive a Qwen Subscription warning.
    listModels2.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s2'],
          getSessionConfig: (id) => map.get(id),
          isSubscriptionSignedIn: () => false,
          refreshSubscriptionCatalog: vi.fn(),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(listModels2).not.toHaveBeenCalled();
  });

  it('cancels turns, stops tasks, reloads, and notifies only subscription sessions on subscriptionSignedOut', async () => {
    const subReload = vi.fn(async () => {});
    const subListModels = vi.fn(async () => []);
    const subConfig = {
      getModel: () => 'qwen-subscription/qwen3.8-max',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'qwen-subscription' } } },
      }),
      reloadModelConfigFromDisk: subReload,
      getModelProviderManager: () => ({ listModels: subListModels }),
    } as unknown as Config;

    const customReload = vi.fn(async () => {});
    const customConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'openai' } } },
      }),
      reloadModelConfigFromDisk: customReload,
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['sub', subConfig],
      ['custom', customConfig],
    ]);
    const cancelActiveTurn = vi.fn(async () => {});
    const stopBackgroundTasks = vi.fn(async () => {});
    const emitModelUpdate = vi.fn();

    await expect(
      handleWorkspaceModelProvidersReload(
        { subscriptionSignedOut: true },
        {
          getActiveSessionIds: () => ['sub', 'custom'],
          getSessionConfig: (id) => map.get(id),
          cancelActiveTurn,
          stopBackgroundTasks,
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });

    expect(cancelActiveTurn).toHaveBeenCalledExactlyOnceWith('sub');
    expect(stopBackgroundTasks).toHaveBeenCalledExactlyOnceWith('sub');
    expect(subReload).toHaveBeenCalledOnce();
    expect(subListModels).toHaveBeenCalledWith({ skipCache: true });
    expect(customReload).not.toHaveBeenCalled();
    expect(emitModelUpdate).toHaveBeenCalledExactlyOnceWith('sub', {
      currentModelId: 'qwen-subscription/qwen3.8-max',
      subscriptionSignedOut: true,
    });
  });
});
