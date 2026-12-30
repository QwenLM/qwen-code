/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ConfigSource,
  type Config,
  type HookRegistryEntry,
} from '@qwen-code/core';
import { hashProjectHooks } from '@qwen-code/serve/support/config/hook-approvals.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateProjectHooksRuntimeStateSync,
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

  it('refreshes plugins and skills for a targeted session, refreshes ACP commands, and surfaces error_count/failures', async () => {
    const events: string[] = [];
    const reloadPlugins = vi.fn(async () => {
      events.push('reloadPlugins');
      return { plugins: [], commands: [], error_count: 0 };
    });
    const reloadSkills = vi.fn(async () => ({ skills: [] }));
    const refreshAvailableCommands = vi.fn(async () => {
      events.push('refreshAvailableCommands');
    });
    const host = {
      getActiveSessionIds: () => ['s1'],
      isLive: (id: string) => id === 's1',
      reloadPlugins,
      reloadSkills,
      refreshAvailableCommands,
    };

    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 's1' }, host),
    ).resolves.toEqual({ ok: true });
    expect(reloadPlugins).toHaveBeenCalledExactlyOnceWith('s1');
    expect(reloadSkills).not.toHaveBeenCalled();
    expect(refreshAvailableCommands).toHaveBeenCalledExactlyOnceWith('s1');
    expect(events).toEqual(['reloadPlugins', 'refreshAvailableCommands']);

    // Partial plugin reload (error_count > 0) rejects targeted refresh.
    reloadPlugins.mockResolvedValueOnce({
      plugins: [],
      commands: [],
      error_count: 1,
    });
    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 's1' }, host),
    ).rejects.toThrow('1 error');

    reloadPlugins.mockClear();
    reloadSkills.mockClear();
    refreshAvailableCommands.mockClear();
    await expect(
      handleWorkspaceExtensionsRefresh(
        { sessionId: 's1', skillsOnly: true, refreshBootstrap: false },
        host,
      ),
    ).resolves.toEqual({ ok: true });
    expect(reloadPlugins).not.toHaveBeenCalled();
    expect(reloadSkills).toHaveBeenCalledExactlyOnceWith('s1');
    expect(refreshAvailableCommands).not.toHaveBeenCalled();

    reloadPlugins.mockRejectedValueOnce(new Error('plugin load failed'));
    await expect(
      handleWorkspaceExtensionsRefresh({ sessionId: 's1' }, host),
    ).rejects.toThrow('plugin load failed');
  });

  it('fans out across all live sessions and counts error_count > 0 as failed', async () => {
    const reloadPlugins = vi.fn(async (id: string) => {
      if (id === 's2') return { error_count: 2 };
      return { error_count: 0 };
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
    const registeredEntries: HookRegistryEntry[] = [];
    const hookInitialize = vi.fn(async () => {
      registeredEntries.length = 0;
    });
    const refreshFileWatcher = vi.fn();
    const registerHook = vi.fn(
      (
        hookConfig: unknown,
        eventName: string,
        options?: {
          matcher?: string;
          sequential?: boolean;
          source?: ConfigSource;
        },
      ) => {
        registeredEntries.push({
          config: hookConfig as HookRegistryEntry['config'],
          source: options?.source ?? ConfigSource.Runtime,
          eventName: eventName as HookRegistryEntry['eventName'],
          matcher: options?.matcher,
          sequential: options?.sequential,
          enabled: true,
        });
      },
    );
    const updateHookDefinitions = vi.fn();
    const setAllHooksDisabled = vi.fn();
    const reloadHooks = vi.fn(async () => {
      if (opts.reloadError) throw opts.reloadError;
      registeredEntries.length = 0;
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
        refreshFileWatcher,
        getRegistry: () => ({
          getAllHooks: () => [...registeredEntries],
          registerHook,
        }),
      }),
    } as unknown as Config;
    return {
      config,
      registeredEntries,
      reloadHooks,
      updateHookDefinitions,
      setAllHooksDisabled,
      hookInitialize,
      refreshFileWatcher,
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

  it.each([
    { command: '/opt/$$HOME/tool', args: [] },
    { command: 'node', args: ['$$HOME/tool'] },
    { command: 'node', args: ['plain'] },
    { command: 'echo $$HOME' },
  ])(
    'agrees with serve on approvals and trusted-folder rejections for %j',
    async (invocation) => {
      const root = await createTempDir();
      const approvalsPath = await createTempApprovalsPath();
      const hooks = {
        PreToolUse: [{ hooks: [{ type: 'command', ...invocation }] }],
      };
      const env = { files: {}, settings: null };
      const daemonHash = hashProjectHooks({ hooks, env });
      expect(hashProjectHooksBlock(hooks, env)).toBe(daemonHash);
      await mkdir(path.join(root, '.qwen'));
      await writeFile(
        path.join(root, '.qwen', 'settings.json'),
        JSON.stringify({ hooks }),
      );
      const config = {
        getTargetDir: () => root,
        isTrustedFolder: () => true,
      } as Config;
      await persistHookApproval(root, 'rejected', daemonHash, approvalsPath);
      expect(evaluateProjectHooksRuntimeStateSync(config, approvalsPath)).toBe(
        'suppressed',
      );
    },
  );

  it('keeps a pre-escape rejection but never upgrades a pre-escape approval', async () => {
    const root = await createTempDir();
    const file = await createTempApprovalsPath();
    const hooks = {
      PreToolUse: [
        { hooks: [{ args: [], command: '/opt/$$HOME/tool', type: 'command' }] },
      ],
    };
    const oldHash = createHash('sha256')
      .update(
        JSON.stringify({
          env: { files: {}, settings: null },
          execForm: true,
          hooks,
        }),
      )
      .digest('hex');
    const config = {
      getTargetDir: () => root,
      getProjectHooks: () => hooks,
      isTrustedFolder: () => true,
    } as unknown as Config;
    await persistHookApproval(root, 'rejected', oldHash, file);
    expect(evaluateProjectHooksRuntimeStateSync(config, file)).toBe(
      'suppressed',
    );
    await persistHookApproval(root, 'approved', oldHash, file);
    const untrusted = { ...config, isTrustedFolder: () => false } as Config;
    expect(evaluateProjectHooksRuntimeStateSync(untrusted, file)).toBe(
      'suppressed',
    );
  });

  it('matches canonical serve hash semantics for core events, enabled flags, exec-form args, and env', () => {
    // MessageDisplay is in the 23 canonical core events -> per-hook enabled is stripped.
    const msgEnabled = hashProjectHooksBlock(
      {
        MessageDisplay: [
          { hooks: [{ type: 'command', command: 'echo a', enabled: true }] },
        ],
      },
      { files: {}, settings: null },
    );
    const msgDisabled = hashProjectHooksBlock(
      {
        MessageDisplay: [
          { hooks: [{ type: 'command', command: 'echo a', enabled: false }] },
        ],
      },
      { files: {}, settings: null },
    );
    expect(msgEnabled).toBe(msgDisabled);

    // Setup is harness-only (not in the 23 canonical core events) -> execForm is NOT set.
    const setupExecHash = hashProjectHooksBlock(
      {
        Setup: [{ hooks: [{ type: 'command', command: 'node', args: ['a'] }] }],
      },
      { files: {}, settings: null },
    );
    const expectedWithoutExecForm = createHash('sha256')
      .update(
        JSON.stringify({
          env: { files: {}, settings: null },
          hooks: {
            Setup: [
              { hooks: [{ args: ['a'], command: 'node', type: 'command' }] },
            ],
          },
        }),
      )
      .digest('hex');
    expect(setupExecHash).toBe(expectedWithoutExecForm);

    // PreToolUse with exec-form args DOES set execForm: true, and env.settings affects the hash.
    const preExec = hashProjectHooksBlock(
      {
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'node', args: ['a'] }] },
        ],
      },
      { files: {}, settings: null },
    );
    const preExecWithEnv = hashProjectHooksBlock(
      {
        PreToolUse: [
          { hooks: [{ type: 'command', command: 'node', args: ['a'] }] },
        ],
      },
      { files: {}, settings: { FOO: '1' } },
    );
    expect(preExec).not.toBe(preExecWithEnv);
  });

  it('persists decision, enforces hash-bound approval/rejection, preserves placeholders/async/FileChanged, and respects folder trust co-equal authority', async () => {
    const approvalsPath = await createTempApprovalsPath();
    const repoRoot = await createTempDir('qwen-hooks-repo-');
    const prevSecret = process.env['VERIFY_PROBE_SECRET'];
    process.env['VERIFY_PROBE_SECRET'] = 'sk-probe-secret';
    try {
      const hooksV1 = {
        PreToolUse: [
          {
            async: true,
            hooks: [
              { type: 'command', command: 'echo v1' },
              {
                name: 'disabled-by-name',
                type: 'command',
                command: 'echo skip-me',
              },
              {
                type: 'http',
                url: 'https://example.invalid/hook',
                headers: { Authorization: 'Bearer ${VERIFY_PROBE_SECRET}' },
                allowedEnvVars: ['OTHER'],
              },
            ],
          },
          {
            hooks: [{ type: 'command', command: 'echo per-hook', async: true }],
          },
        ],
        FileChanged: [
          {
            matcher: '.envrc',
            hooks: [{ type: 'command', command: 'echo changed' }],
          },
        ],
        disabled: ['disabled-by-name'],
      };
      const hooksV2 = {
        PreToolUse: [{ hooks: [{ type: 'command', command: 'echo v2' }] }],
      };
      await mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
      // Prefix with UTF-8 BOM to verify BOM stripping parity.
      await writeFile(
        path.join(repoRoot, '.qwen', 'settings.json'),
        `\uFEFF${JSON.stringify({ hooks: hooksV1, env: { FOO: 'bar' } })}`,
      );
      const hashV1 = hashProjectHooksBlock(hooksV1, {
        files: {},
        settings: { FOO: 'bar' },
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
      expect(sameWorkspace.setAllHooksDisabled).toHaveBeenLastCalledWith(false);
      expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
        projectHooks: {},
      });
      expect(otherWorkspace.reloadHooks).not.toHaveBeenCalled();

      // Syncing disableAllHooks true, legacy hooksConfig.enabled: false, and false.
      sameWorkspace.setAllHooksDisabled.mockClear();
      (
        sameWorkspace.config as unknown as {
          getLoadedSettings: () => { merged: Record<string, unknown> };
        }
      ).getLoadedSettings = () => ({ merged: { disableAllHooks: true } });
      await expect(
        handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
      ).resolves.toEqual({ reloaded: true });
      expect(sameWorkspace.setAllHooksDisabled).toHaveBeenCalledWith(true);

      sameWorkspace.setAllHooksDisabled.mockClear();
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
      expect(sameWorkspace.setAllHooksDisabled).toHaveBeenCalledWith(true);

      sameWorkspace.setAllHooksDisabled.mockClear();
      (
        sameWorkspace.config as unknown as {
          getLoadedSettings: () => { merged: Record<string, unknown> };
        }
      ).getLoadedSettings = () => ({ merged: { disableAllHooks: false } });
      await expect(
        handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
      ).resolves.toEqual({ reloaded: true });
      expect(sameWorkspace.setAllHooksDisabled).toHaveBeenCalledWith(false);

      // Hash-bound approval registers hooks on an untrusted folder, keeps HTTP
      // ${VAR} placeholders literal, propagates async, skips hooks.disabled by
      // name, and refreshes the FileChanged watcher.
      sameWorkspace.updateHookDefinitions.mockClear();
      sameWorkspace.registerHook.mockClear();
      sameWorkspace.refreshFileWatcher.mockClear();
      await expect(
        handleProjectHooksApprove(
          { cwd: repoRoot, decision: 'approve', hash: hashV1 },
          host,
          decisionOverrides,
        ),
      ).resolves.toEqual({ decision: 'approve', reloaded: true });
      expect(sameWorkspace.updateHookDefinitions).not.toHaveBeenCalled();
      expect(getProjectHooksRuntimeState(sameWorkspace.config)).toBe(
        'approved',
      );
      expect(sameWorkspace.refreshFileWatcher).toHaveBeenCalledOnce();
      expect(
        sameWorkspace.registeredEntries.some(
          (e) =>
            (e.config as unknown as Record<string, unknown>)['name'] ===
            'disabled-by-name',
        ),
      ).toBe(false);
      const httpEntry = sameWorkspace.registeredEntries.find(
        (e) => e.config.type === 'http',
      );
      expect(
        (httpEntry?.config as { headers?: Record<string, string> })?.headers?.[
          'Authorization'
        ],
      ).toBe('Bearer ${VERIFY_PROBE_SECRET}');
      const asyncEntries = sameWorkspace.registeredEntries.filter(
        (e) =>
          e.eventName === 'PreToolUse' &&
          e.config.type === 'command' &&
          e.async === true,
      );
      expect(asyncEntries).toHaveLength(2);

      // External disk rejection overrides prior hash-bound approval on reload.
      await persistHookApproval(repoRoot, 'rejected', hashV1, approvalsPath);
      sameWorkspace.updateHookDefinitions.mockClear();
      sameWorkspace.hookInitialize.mockClear();
      await expect(
        handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
      ).resolves.toEqual({ reloaded: true });
      expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
        projectHooks: {},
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

      // Stale-hash approve race guard: hooksV2 written before stale hashV1 approve arrives.
      await writeFile(
        path.join(repoRoot, '.qwen', 'settings.json'),
        JSON.stringify({ hooks: hooksV2 }),
      );
      sameWorkspace.registerHook.mockClear();
      await expect(
        handleProjectHooksApprove(
          { cwd: repoRoot, decision: 'approve', hash: hashV1 },
          host,
          decisionOverrides,
        ),
      ).resolves.toEqual({ decision: 'approve', reloaded: true });
      expect(sameWorkspace.registerHook).not.toHaveBeenCalled();
      expect(getProjectHooksRuntimeState(sameWorkspace.config)).toBe(
        'suppressed',
      );

      // Mutating hooks invalidates prior approval on untrusted workspace.
      sameWorkspace.updateHookDefinitions.mockClear();
      await expect(
        handleWorkspaceHooksReload({ cwd: repoRoot }, host, decisionOverrides),
      ).resolves.toEqual({ reloaded: true });
      expect(sameWorkspace.updateHookDefinitions).toHaveBeenCalledWith({
        projectHooks: {},
      });

      // Explicit folder trust is co-equal authority: stale approval on trusted
      // folder yields 'default' (does not strip project hooks), while a
      // matching explicit rejection still suppresses.
      const trustedWithStale = makeMockConfig({
        projectRoot: repoRoot,
        trusted: true,
      });
      await syncSessionProjectHooks(trustedWithStale.config, { approvalsPath });
      expect(trustedWithStale.updateHookDefinitions).not.toHaveBeenCalled();
      expect(getProjectHooksRuntimeState(trustedWithStale.config)).toBe(
        'default',
      );

      const hashV2 = hashProjectHooksBlock(hooksV2, {
        files: {},
        settings: null,
      });
      await persistHookApproval(repoRoot, 'rejected', hashV2, approvalsPath);
      await syncSessionProjectHooks(trustedWithStale.config, { approvalsPath });
      expect(trustedWithStale.updateHookDefinitions).toHaveBeenCalledWith({
        projectHooks: {},
      });
      expect(getProjectHooksRuntimeState(trustedWithStale.config)).toBe(
        'suppressed',
      );
    } finally {
      if (prevSecret === undefined) {
        delete process.env['VERIFY_PROBE_SECRET'];
      } else {
        process.env['VERIFY_PROBE_SECRET'] = prevSecret;
      }
    }
  });

  it('invalidates hash-less approval override recorded before any hooks block existed', async () => {
    const approvalsPath = await createTempApprovalsPath();
    const repoRoot = await createTempDir('qwen-hooks-empty-');
    await mkdir(path.join(repoRoot, '.qwen'), { recursive: true });
    // Invalid stub with missing command does not create a gated subject.
    await writeFile(
      path.join(repoRoot, '.qwen', 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: [{ hooks: [{ type: 'command' }] }] },
      }),
    );
    const session = makeMockConfig({ projectRoot: repoRoot, trusted: false });
    const host = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: () => session.config,
      getApprovalsPath: () => approvalsPath,
    };
    const overrides = new Map<string, HookDecisionOverride>();

    await handleProjectHooksApprove(
      { cwd: repoRoot, decision: 'approve' },
      host,
      overrides,
    );

    // Later, a real runnable hook appears -> hash-less override must invalidate.
    await writeFile(
      path.join(repoRoot, '.qwen', 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ hooks: [{ type: 'command', command: 'echo added' }] }],
        },
      }),
    );
    session.updateHookDefinitions.mockClear();
    session.registerHook.mockClear();
    await expect(
      handleWorkspaceHooksReload({ cwd: repoRoot }, host, overrides),
    ).resolves.toEqual({ reloaded: true });
    expect(session.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });
    expect(session.registerHook).not.toHaveBeenCalled();
    expect(getProjectHooksRuntimeState(session.config)).toBe('suppressed');
  });

  it('fails closed on corrupt hookApprovals.json for untrusted folders, preserves trusted folders, and rejects approve on reload error', async () => {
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

    await writeFile(approvalsPath, '{invalid', 'utf8');
    const untrustedTarget = makeMockConfig({
      projectRoot: '/work/corrupt-untrusted',
      trusted: false,
    });
    await expect(
      handleWorkspaceHooksReload(
        { cwd: '/work/corrupt-untrusted' },
        {
          getActiveSessionIds: () => ['s1'],
          getSessionConfig: () => untrustedTarget.config,
          getApprovalsPath: () => approvalsPath,
        },
      ),
    ).resolves.toEqual({ reloaded: false });
    expect(untrustedTarget.updateHookDefinitions).toHaveBeenCalledWith({
      projectHooks: {},
    });

    const trustedTarget = makeMockConfig({
      projectRoot: '/work/corrupt-trusted',
      trusted: true,
    });
    await syncSessionProjectHooks(trustedTarget.config, { approvalsPath });
    expect(trustedTarget.updateHookDefinitions).not.toHaveBeenCalled();
    expect(getProjectHooksRuntimeState(trustedTarget.config)).toBe('default');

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
