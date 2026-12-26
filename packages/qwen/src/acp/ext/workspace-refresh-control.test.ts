/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigSource,
  QwenSubscriptionSession,
  type Config,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getProjectHooksRuntimeState,
  handleProjectHooksApprove,
  handleWorkspaceHooksReload,
  hashProjectHooksBlock,
  normalizeProjectRoot,
  persistHookApproval,
  syncSessionProjectHooks,
  type HookDecisionOverride,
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
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createTempDir(prefix = 'qwen-hook-approvals-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createTempApprovalsPath(): Promise<string> {
  return path.join(await createTempDir(), 'hookApprovals.json');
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

  it('refreshes plugins and skills for a targeted session, emits refreshed commands, and propagates failures', async () => {
    const events: string[] = [];
    const reloadPlugins = vi.fn(async () => {
      events.push('reloadPlugins');
      return {
        plugins: [],
        commands: [
          { name: 'ext-cmd', description: 'Ext', argumentHint: '<file>' },
        ],
      };
    });
    const reloadSkills = vi.fn(async () => ({ skills: [] }));
    const emitAvailableCommands = vi.fn(async () => {
      events.push('emitAvailableCommands');
    });
    const host = {
      getActiveSessionIds: () => ['s1'],
      isLive: (id: string) => id === 's1',
      reloadPlugins,
      reloadSkills,
      emitAvailableCommands,
    };

    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 's1' }, host),
    ).resolves.toEqual({ ok: true });
    expect(reloadPlugins).toHaveBeenCalledExactlyOnceWith('s1');
    expect(reloadSkills).not.toHaveBeenCalled();
    expect(emitAvailableCommands).toHaveBeenCalledExactlyOnceWith('s1', [
      { name: 'ext-cmd', description: 'Ext', input: { hint: '<file>' } },
    ]);
    expect(events).toEqual(['reloadPlugins', 'emitAvailableCommands']);

    reloadPlugins.mockClear();
    reloadSkills.mockClear();
    emitAvailableCommands.mockClear();
    await expect(
      handleWorkspaceExtensionsRefresh(
        { sessionId: 's1', skillsOnly: true, refreshBootstrap: false },
        host,
      ),
    ).resolves.toEqual({ ok: true });
    expect(reloadPlugins).not.toHaveBeenCalled();
    expect(reloadSkills).toHaveBeenCalledExactlyOnceWith('s1');
    expect(emitAvailableCommands).not.toHaveBeenCalled();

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
    trusted?: boolean;
    projectHooks?: Record<string, unknown>;
    mergedSettings?: Record<string, unknown>;
    reloadError?: Error;
  }) {
    const hookInitialize = vi.fn(async () => {});
    const registerHook = vi.fn();
    const updateHookDefinitions = vi.fn();
    const setAllHooksDisabled = vi.fn();
    const reloadHooks = vi.fn(async () => {
      if (opts.reloadError) throw opts.reloadError;
    });
    const config = {
      getSessionArtifactProjectRoot: () => opts.projectRoot,
      getTargetDir: () => opts.targetDir ?? opts.projectRoot,
      getWorkingDir: () => opts.targetDir ?? opts.projectRoot,
      isTrustedFolder: () => opts.trusted ?? false,
      getProjectHooks: () => opts.projectHooks,
      reloadHooks,
      updateHookDefinitions,
      setAllHooksDisabled,
      getLoadedSettings: () => ({ merged: opts.mergedSettings ?? {} }),
      getHookSystem: () => ({
        initialize: hookInitialize,
        getRegistry: () => ({
          getAllHooks: () => [],
          registerHook,
        }),
      }),
    } as unknown as Config;
    return {
      config,
      reloadHooks,
      updateHookDefinitions,
      setAllHooksDisabled,
      hookInitialize,
      registerHook,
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
      `{\n  // hand-edited comment\n  ${JSON.stringify(normalizeProjectRoot('/work/other'))}: { "hash": "h0", "status": "approved" },\n  "futureMeta": { "v": 2 }\n}\n`,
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

  it('persists decision, enforces hash-bound approval/rejection, syncs disableAllHooks in both directions, and respects external disk updates', async () => {
    const approvalsPath = await createTempApprovalsPath();
    const repoRoot = await createTempDir('qwen-hooks-repo-');
    const hooksV1 = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo v1' }] }],
    };
    const hooksV2 = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo v2' }] }],
    };
    await mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    await writeFile(
      path.join(repoRoot, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: hooksV1 }),
    );
    const hashV1 = hashProjectHooksBlock(hooksV1, {
      files: {},
      settings: null,
    });

    const sameWorkspace = makeMockConfig({
      projectRoot: repoRoot,
      targetDir: path.join(repoRoot, 'subdir'),
      trusted: false,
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
    const decisionOverrides = new Map<string, HookDecisionOverride>();

    // Reject persists and suppresses live sessions in this workspace only.
    await expect(
      handleProjectHooksApprove(
        { cwd: repoRoot, decision: 'reject', hash: hashV1 },
        host,
        decisionOverrides,
      ),
    ).resolves.toEqual({ decision: 'reject', reloaded: true });

    expect(JSON.parse(await readFile(approvalsPath, 'utf8'))).toEqual({
      [normalizeProjectRoot(repoRoot)]: { hash: hashV1, status: 'rejected' },
    });
    expect(sameWorkspace.reloadHooks).toHaveBeenCalledWith('manual');
    expect(sameWorkspace.setAllHooksDisabled).toHaveBeenLastCalledWith(false);
    expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(sameWorkspace.hookInitialize).toHaveBeenCalledWith({
      emitToFeed: false,
    });
    expect(getProjectHooksRuntimeState(sameWorkspace.config)).toBe(
      'suppressed',
    );
    expect(otherWorkspace.reloadHooks).not.toHaveBeenCalled();

    // Syncing disableAllHooks true and legacy hooksConfig.enabled: false.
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
    expect(sameWorkspace.setAllHooksDisabled).toHaveBeenLastCalledWith(true);
    expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });

    (
      sameWorkspace.config as unknown as {
        getLoadedSettings: () => { merged: Record<string, unknown> };
      }
    ).getLoadedSettings = () => ({
      merged: { hooksConfig: { enabled: false } },
    });
    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
    ).resolves.toEqual({ reloaded: true });
    expect(sameWorkspace.setAllHooksDisabled).toHaveBeenLastCalledWith(true);

    (
      sameWorkspace.config as unknown as {
        getLoadedSettings: () => { merged: Record<string, unknown> };
      }
    ).getLoadedSettings = () => ({ merged: { disableAllHooks: false } });
    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
    ).resolves.toEqual({ reloaded: true });
    expect(sameWorkspace.setAllHooksDisabled).toHaveBeenLastCalledWith(false);

    // Hash-bound approval registers project hooks on an untrusted folder without elevating trust.
    sameWorkspace.updateHookDefinitions.mockClear();
    sameWorkspace.registerHook.mockClear();
    await expect(
      handleProjectHooksApprove(
        { cwd: repoRoot, decision: 'approve', hash: hashV1 },
        host,
        decisionOverrides,
      ),
    ).resolves.toEqual({ decision: 'approve', reloaded: true });
    expect(sameWorkspace.updateHookDefinitions).not.toHaveBeenCalled();
    expect(getProjectHooksRuntimeState(sameWorkspace.config)).toBe('approved');
    expect(sameWorkspace.registerHook).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'command',
        command: 'echo v1',
        source: ConfigSource.Project,
      }),
      'PreToolUse',
      expect.objectContaining({ source: ConfigSource.Project }),
    );

    // External disk update (e.g. CLI /hooks) overrides prior hash-bound approval on reload.
    await persistHookApproval(repoRoot, 'rejected', hashV1, approvalsPath);
    sameWorkspace.updateHookDefinitions.mockClear();
    sameWorkspace.hookInitialize.mockClear();
    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
    ).resolves.toEqual({ reloaded: true });
    expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(sameWorkspace.hookInitialize).toHaveBeenCalledWith({
      emitToFeed: false,
    });

    // Hash-less approval overrides current disk record until disk or hooks change.
    sameWorkspace.updateHookDefinitions.mockClear();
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

    // Mutating .qwen/settings.json to hooksV2 invalidates prior approval (hash mismatch -> pending -> suppressed).
    await persistHookApproval(repoRoot, 'approved', hashV1, approvalsPath);
    await writeFile(
      path.join(repoRoot, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: hooksV2 }),
    );
    sameWorkspace.updateHookDefinitions.mockClear();
    sameWorkspace.hookInitialize.mockClear();
    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
    ).resolves.toEqual({ reloaded: true });
    expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(sameWorkspace.hookInitialize).toHaveBeenCalledWith({
      emitToFeed: false,
    });

    // A newly opened session synced from disk also respects persisted rejection even when trusted.
    const hashV2 = hashProjectHooksBlock(hooksV2, {
      files: {},
      settings: null,
    });
    await persistHookApproval(repoRoot, 'rejected', hashV2, approvalsPath);
    const freshTrusted = makeMockConfig({
      projectRoot: repoRoot,
      trusted: true,
    });
    await syncSessionProjectHooks(freshTrusted.config, { approvalsPath });
    expect(freshTrusted.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(freshTrusted.hookInitialize).toHaveBeenCalledWith({
      emitToFeed: false,
    });
    expect(getProjectHooksRuntimeState(freshTrusted.config)).toBe('suppressed');
  });

  it('fails closed on corrupt hookApprovals.json and rejects approve when live reload fails', async () => {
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

    const target = makeMockConfig({
      projectRoot: '/work/corrupt',
      trusted: true,
    });
    await writeFile(approvalsPath, '{invalid', 'utf8');
    await expect(
      handleWorkspaceHooksReload(
        { cwd: '/work/corrupt' },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: () => target.config,
          getApprovalsPath: () => approvalsPath,
        },
      ),
    ).resolves.toEqual({ reloaded: false });
    expect(target.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(target.hookInitialize).toHaveBeenCalledWith({ emitToFeed: false });

    const failing = makeMockConfig({
      projectRoot: '/work/fail',
      reloadError: new Error('bad json'),
    });
    const cleanApprovals = await createTempApprovalsPath();
    await expect(
      handleWorkspaceHooksReload(
        { cwd: '/work/fail' },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: () => failing.config,
          getApprovalsPath: () => cleanApprovals,
        },
      ),
    ).resolves.toEqual({ reloaded: false });

    await expect(
      handleProjectHooksApprove(
        { cwd: '/work/fail', decision: 'approve', hash: 'h1' },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: () => failing.config,
          getApprovalsPath: () => cleanApprovals,
        },
      ),
    ).rejects.toThrow('bad json');
  });
});

describe('handleWorkspaceModelProvidersReload', () => {
  it('reloads model config, applies refreshed subscription models, handles cached/fresh/error warnings, and decouples per-session listModels', async () => {
    let model1 = 'openai/gpt-4o';
    let sessionModels: string[] = ['qwen-subscription/qwen3.8-max'];
    const replaceCustomProviderSettings1 = vi.fn(
      async (providers: Record<string, unknown>) => {
        const sub = providers['qwen-subscription'] as
          | { models?: Array<{ model: string }> }
          | undefined;
        if (sub?.models) {
          sessionModels = sub.models.map((m) => `qwen-subscription/${m.model}`);
        }
        return { status: 'active' as const };
      },
    );
    const listModels1 = vi.fn(async () => sessionModels);
    const config1 = {
      getModel: () => model1,
      getLoadedSettings: () => ({ merged: { providers: {} } }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        model1 = 'anthropic/claude-sonnet';
      }),
      replaceCustomProviderSettings: replaceCustomProviderSettings1,
      getModelProviderManager: () => ({ listModels: listModels1 }),
    } as unknown as Config;

    let modelEmpty = 'openai/gpt-4o';
    const configEmpty = {
      getModel: () => modelEmpty,
      getLoadedSettings: () => ({ merged: { providers: {} } }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        modelEmpty = '';
      }),
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    } as unknown as Config;

    const configFail = {
      getModel: () => 'openai/gpt-4o-mini',
      getLoadedSettings: () => ({ merged: {} }),
      reloadModelConfigFromDisk: vi.fn(async () => {
        throw new Error('malformed settings');
      }),
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['s1', config1],
      ['sEmpty', configEmpty],
      ['sFail', configFail],
    ]);
    const emitModelUpdate = vi.fn();

    const isSignedInSpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'isSignedIn')
      .mockReturnValue(true);
    const getModelsSpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getModels')
      .mockRejectedValueOnce(new Error('network down'));

    // Signed-in error returns SUBSCRIPTION_MODELS_UNAVAILABLE; empty nextModel does not emit.
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1', 'sEmpty', 'sFail'],
          getSessionConfig: (id) => map.get(id),
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 2,
      configsFailed: 1,
      modelCatalogWarning: SUBSCRIPTION_MODELS_UNAVAILABLE,
    });
    expect(listModels1).toHaveBeenCalledWith({ skipCache: true });
    expect(emitModelUpdate).toHaveBeenCalledExactlyOnceWith('s1', {
      currentModelId: 'anthropic/claude-sonnet',
    });

    // Signed-in fresh catalog (cached: false) applies new models via replaceCustomProviderSettings with no warning.
    getModelsSpy.mockResolvedValueOnce({
      models: ['qwen3.8-max', 'qwen3.9-new'],
      cached: false,
    });
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(replaceCustomProviderSettings1).toHaveBeenCalledOnce();
    expect(sessionModels).toContain('qwen-subscription/qwen3.9-new');

    // Signed-in cached catalog returns SUBSCRIPTION_MODELS_CACHED and still applies models.
    getModelsSpy.mockResolvedValueOnce({
      models: ['qwen3.8-max'],
      cached: true,
    });
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
      modelCatalogWarning: SUBSCRIPTION_MODELS_CACHED,
    });

    // Signed-in without refreshModels does not hit subscription catalog.
    getModelsSpy.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        {},
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(getModelsSpy).not.toHaveBeenCalled();

    // Signed-in with both refreshModels and subscriptionSignedOut does not fetch catalog.
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true, subscriptionSignedOut: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(getModelsSpy).not.toHaveBeenCalled();

    // Unsigned-in refreshModels still refreshes per-session listModels without a subscription warning.
    isSignedInSpy.mockReturnValue(false);
    listModels1.mockClear();
    await expect(
      handleWorkspaceModelProvidersReload(
        { refreshModels: true },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: (id) => map.get(id),
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 1,
      configsFailed: 0,
    });
    expect(listModels1).toHaveBeenCalledWith({ skipCache: true });
    expect(getModelsSpy).not.toHaveBeenCalled();
  });

  it('reloads all sessions on subscriptionSignedOut while cancelling, stopping, and notifying only subscription sessions', async () => {
    const prefixOnlyReload = vi.fn(async () => {});
    const prefixOnlyListModels = vi.fn(async () => []);
    const prefixOnlyConfig = {
      getModel: () => 'qwen-subscription/qwen3.8-max',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'openai' } } },
      }),
      reloadModelConfigFromDisk: prefixOnlyReload,
      getModelProviderManager: () => ({ listModels: prefixOnlyListModels }),
    } as unknown as Config;

    const authOnlyReload = vi.fn(async () => {});
    const authOnlyConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'qwen-subscription' } } },
      }),
      reloadModelConfigFromDisk: authOnlyReload,
      getModelProviderManager: () => ({ listModels: vi.fn(async () => []) }),
    } as unknown as Config;

    const customReload = vi.fn(async () => {});
    const customListModels = vi.fn(async () => []);
    const customConfig = {
      getModel: () => 'openai/gpt-4o',
      getLoadedSettings: () => ({
        merged: { security: { auth: { selectedType: 'openai' } } },
      }),
      reloadModelConfigFromDisk: customReload,
      getModelProviderManager: () => ({ listModels: customListModels }),
    } as unknown as Config;

    const map = new Map<string, Config>([
      ['sub-prefix', prefixOnlyConfig],
      ['sub-auth', authOnlyConfig],
      ['custom', customConfig],
    ]);
    const cancelActiveTurn = vi.fn(async () => {});
    const stopBackgroundTasks = vi.fn(async () => {});
    const emitModelUpdate = vi.fn();

    await expect(
      handleWorkspaceModelProvidersReload(
        { subscriptionSignedOut: true },
        {
          getActiveSessionIds: () => ['sub-prefix', 'sub-auth', 'custom'],
          getSessionConfig: (id) => map.get(id),
          cancelActiveTurn,
          stopBackgroundTasks,
          emitModelUpdate,
        },
      ),
    ).resolves.toEqual({
      configsRefreshed: 3,
      configsFailed: 0,
    });

    expect(cancelActiveTurn).toHaveBeenCalledTimes(2);
    expect(cancelActiveTurn).toHaveBeenCalledWith('sub-prefix');
    expect(cancelActiveTurn).toHaveBeenCalledWith('sub-auth');
    expect(cancelActiveTurn).not.toHaveBeenCalledWith('custom');

    expect(stopBackgroundTasks).toHaveBeenCalledTimes(2);
    expect(stopBackgroundTasks).toHaveBeenCalledWith('sub-prefix');
    expect(stopBackgroundTasks).toHaveBeenCalledWith('sub-auth');

    expect(prefixOnlyReload).toHaveBeenCalledOnce();
    expect(authOnlyReload).toHaveBeenCalledOnce();
    expect(customReload).toHaveBeenCalledOnce();
    expect(prefixOnlyListModels).toHaveBeenCalledWith({ skipCache: true });
    expect(customListModels).toHaveBeenCalledWith({ skipCache: true });

    expect(emitModelUpdate).toHaveBeenCalledTimes(2);
    expect(emitModelUpdate).toHaveBeenCalledWith('sub-prefix', {
      currentModelId: 'qwen-subscription/qwen3.8-max',
      subscriptionSignedOut: true,
    });
    expect(emitModelUpdate).toHaveBeenCalledWith('sub-auth', {
      currentModelId: 'openai/gpt-4o',
      subscriptionSignedOut: true,
    });
  });
});
