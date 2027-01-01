/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { loadSettings, loadSettingsWithService } from '../../../test-utils/resolveSettings.js';
import { createLoadedSettings } from '../../../config/settings.js';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  ResourceService,
  SettingsService,
  type SettingsSchemaDefaults,
} from '@qwen-code/resource';
import { initializeUserResources } from '../../../config/config.js';
import { createCliSettingsService } from '../../../config/createCliSettingsService.js';
import { SETTINGS_DEFAULTS } from '../../../config/settingsSchema.js';
import { getSettingsZodSchema } from '../../../config/settings-validation.js';
import {
  Config,
  PermissionModeUnavailableError,
  Storage,
  SystemPromptAssembler,
  createTurnPromptResolver,
  runLogger,
  type ModelConfig,
  type PermissionMode,
} from '@qwen-code/core';
import { createPermissionManager } from '../../../../../core/src/test-utils/config.js';
import { testListedModel } from '../../../../../core/src/test-utils/listed-model.js';
import type { LoadedSettings } from '../../../config/settings.js';
import {
  clearSettingsCache,
  getFlagSettingsInput,
  type Settings,
  type SettingsFile,
} from '../../../config/settings.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type { ThreadSessionInternals } from '../contract/handlerContract.js';
import {
  applyFlagSettings,
  getSettings,
  reloadSettingsFromDisk,
  reloadSkills,
} from './configurationHandlers.js';
const publicService = new SettingsService();
publicService.configureDefaults(
  { defaults: SETTINGS_DEFAULTS, createValidation: getSettingsZodSchema },
  {},
);
afterAll(() => publicService.dispose());

it.each([
  ['timeout', { code: 'SKILL_CATALOG_BUSY' }],
  ['cancel', { message: 'caller cancelled' }],
] as const)(
  'bounds a stalled reload catalog flush on %s',
  async (reason, expected) => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const flushCommandCatalog = vi.fn(() => new Promise<void>(() => {}));
      const session = {
        requireConfig: () => ({
          reloadSkills: async () => undefined,
          waitForSkillState: async () => undefined,
          getSkillStateRevision: () => 1,
        }),
        flushCommandCatalog,
      } as unknown as ThreadSessionInternals;
      const result = reloadSkills(session, {
        signal: controller.signal,
      } as ThreadCallContext).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(flushCommandCatalog).toHaveBeenCalledOnce();
      if (reason === 'cancel') controller.abort(new Error('caller cancelled'));
      else await vi.runOnlyPendingTimersAsync();
      expect(await result).toMatchObject(expected);
    } finally {
      vi.useRealTimers();
    }
  },
);

it('uses the current session product schema for dynamic flag updates', async () => {
  class ProductService extends SettingsService {
    override getSchema(defaults: SettingsSchemaDefaults) {
      return {
        ...super.getSchema(defaults),
        video: {
          type: 'object' as const,
          label: 'Video',
          category: 'Advanced',
          requiresRestart: false,
          default: {},
          showInDialog: false,
          properties: {
            delivery: {
              type: 'enum' as const,
              label: 'Delivery',
              category: 'Advanced',
              requiresRestart: false,
              default: undefined,
              showInDialog: false,
              options: [
                { label: 'URL', value: 'url' },
                { label: 'Download', value: 'download' },
              ],
            },
          },
        },
      };
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'session-product-rules-'));
  const storage = vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(root);
  const service = createCliSettingsService({
    service: new ProductService(),
    environmentPolicy: 'session',
  });
  const loaded = service.resolve({ projectPath: root, sources: [] });
  const config = {
    getModel: () => 'model',
    getModelRequestIdentity: () => 'account',
    getWorkingDir: () => root,
    getSettingsService: () => publicService,
    getModelProviderManager: () => ({
      getModel: async () => undefined,
      getModelConfig: () => undefined,
    }),
    reloadHooks: async () => undefined,
    reloadSkills: async () => undefined,
    isUltracodeActive: () => false,
  };
  const session = {
    signal: new AbortController().signal,
    isTerminated: () => false,
    requireConfig: () => config,
    getCurrentSettings: () => loaded,
  } as unknown as ThreadSessionInternals;
  try {
    await applyFlagSettings(session, {} as ThreadCallContext, {
      video: { delivery: 'invalid' },
    });
    expect(Reflect.get(loaded.merged, 'video')).toEqual({});
    expect(
      loaded.errors.some((error) => error.message.includes('video.delivery')),
    ).toBe(true);
    await applyFlagSettings(session, {} as ThreadCallContext, {
      video: { delivery: 'url' },
    });
    expect(Reflect.get(loaded.merged, 'video')).toEqual({ delivery: 'url' });
  } finally {
    await service.dispose();
    storage.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['model', 'account', 'terminated', 'aborted', 'config'])(
  '设置查询丢弃 %s 变化后的迟到结果',
  async (change) => {
    let finish!: (value: undefined) => void;
    let model = 'model';
    let identity = 'account';
    let terminated = false;
    const controller = new AbortController();
    const config = {
      getModel: () => model,
      getModelRequestIdentity: () => identity,
      getModelProviderManager: () => ({
        getModel: () =>
          new Promise<undefined>((resolve) => {
            finish = resolve;
          }),
      }),
    };
    let currentConfig = config;
    const getCurrentSettings = vi.fn();
    const session = {
      signal: controller.signal,
      isTerminated: () => terminated,
      requireConfig: () => currentConfig,
      getCurrentSettings,
    } as unknown as ThreadSessionInternals;
    const pending = getSettings(session, {} as ThreadCallContext);
    const rejected = (async () => {
      await expect(pending).rejects.toThrow('会话目标已变化');
    })();
    if (change === 'model') model = 'next';
    if (change === 'account') identity = 'next';
    if (change === 'terminated') terminated = true;
    if (change === 'aborted') controller.abort();
    if (change === 'config') currentConfig = { ...config };
    finish(undefined);
    await rejected;
    expect(getCurrentSettings).not.toHaveBeenCalled();
  },
);

it('设置更新不让较早的模型查询覆盖较新 UltraCode 请求', async () => {
  let finish!: (value: undefined) => void;
  const getModel = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  const setUltracode = vi.fn();
  const setModelConfig = vi.fn(() => true);
  const config = {
    getModel: () => 'model',
    getModelRequestIdentity: () => 'account',
    getModelProviderManager: () => ({
      getModel,
      getModelConfig: () => undefined,
      setModelConfig,
    }),
    isUltracodeActive: () => false,
    setUltracode,
  };
  const session = {
    signal: new AbortController().signal,
    isTerminated: () => false,
    requireConfig: () => config,
    peekQueryRunner: () => undefined,
  } as unknown as ThreadSessionInternals;
  const older = applyFlagSettings(session, {} as ThreadCallContext, {
    ultracode: true,
  });
  const rejected = (async () => {
    await expect(older).rejects.toThrow('会话目标已变化');
  })();
  await applyFlagSettings(session, {} as ThreadCallContext, {
    ultracode: false,
  });
  finish(undefined);
  await rejected;
  expect(setUltracode).toHaveBeenCalledExactlyOnceWith(false);
  expect(setModelConfig).not.toHaveBeenCalled();
});

it('preserves the settings response keys while reading the internal project snapshot', async () => {
  const file = (settings: Settings): SettingsFile => ({
    path: '',
    settings,
    originalSettings: settings,
  });
  const settings = createLoadedSettings(
    file({ ui: { theme: 'dark' } }),
    file({ ui: { language: 'en' } }),
    file({}),
    true,
  );
  const config = {
    getModel: () => 'model',
    getModelRequestIdentity: () => 'account',
    getModelProviderManager: () => ({
          getModel: async () => undefined,
          getModelConfig: () => undefined,
        }),
    getUltracode: () => false,
    isUltracodeActive: () => false,
  };
  const session = {
    signal: new AbortController().signal,
    isTerminated: () => false,
    requireConfig: () => config,
    getCurrentSettings: () => settings,
  } as unknown as ThreadSessionInternals;

  const result = await getSettings(session, {} as ThreadCallContext);
  expect(result['sources']).toEqual({
    user: { ui: { theme: 'dark' } },
    workspace: { ui: { language: 'en' } },
    local: {},
    flag: {},
  });
  expect(result['sources']).not.toHaveProperty('project');
  expect(result['effective']).toMatchObject({
    ui: { theme: 'dark', language: 'en' },
  });
});

it('updates flag settings on the existing manager and reloads dependent resources', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'session-flag-settings-'));
  const file = (settings: Settings): SettingsFile => ({
    path: '',
    settings,
    originalSettings: settings,
  });
  const currentSettings = createLoadedSettings(
    file({}),
    file({}),
    file({}),
    true,
    [
      {
        path: join(workspace, 'user-settings.json'),
        message: 'existing user warning',
        severity: 'warning',
      },
    ],
  );
  const setCurrentSettings = vi.fn();
  const reloadHooks = vi.fn(async () => undefined);
  const reloadSkills = vi.fn(async () => undefined);
  const config = {
    getModel: () => 'model',
    getModelRequestIdentity: () => 'account',
    getModelProviderManager: () => ({
      getModel: async () => undefined,
      getModelConfig: () => undefined,
    }),
    getWorkingDir: () => workspace,
    getSettingsService: () => publicService,
    reloadHooks,
    reloadSkills,
    isUltracodeActive: () => false,
  };
  const session = {
    signal: new AbortController().signal,
    isTerminated: () => false,
    requireConfig: () => config,
    getCurrentSettings: () => currentSettings,
    setCurrentSettings,
  } as unknown as ThreadSessionInternals;

  vi.stubEnv('TMPDIR', workspace);
  vi.stubEnv('TEMP', workspace);
  vi.stubEnv('TMP', workspace);
  try {
    await applyFlagSettings(session, {} as ThreadCallContext, {
      context: { fileName: 'flag.md' },
      mcpServers: {
        invalid: { args: 123, type: 'stdio', command: 'foo' },
      },
    });

    expect(session.getCurrentSettings()).toBe(currentSettings);
    expect(setCurrentSettings).not.toHaveBeenCalled();
    // The flag layer lives on this session's manager; the process-level slot is untouched.
    expect(getFlagSettingsInput()).toBeUndefined();
    expect(currentSettings.flag.path).toBe('<flag>');
    expect(currentSettings.merged.context.fileName).toBe('flag.md');
    expect(currentSettings.merged.mcpServers).toEqual({});
    expect(currentSettings.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: 'existing user warning' }),
        expect.objectContaining({
          message: expect.stringContaining(
            'Skipped invalid MCP server "invalid"',
          ),
        }),
      ]),
    );

    await applyFlagSettings(session, {} as ThreadCallContext, {
      context: { fileName: 'next-flag.md' },
    });

    expect(currentSettings.flag.path).toBe('<flag>');
    expect(currentSettings.merged.context.fileName).toBe('next-flag.md');
    expect(currentSettings.errors).toEqual([
      expect.objectContaining({ message: 'existing user warning' }),
    ]);
    expect(reloadHooks).toHaveBeenCalledTimes(2);
    expect(reloadHooks).toHaveBeenCalledWith('settings-event');
    expect(reloadSkills).toHaveBeenCalledTimes(2);
    expect(readdirSync(workspace)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('keeps flag settings and reply language isolated between sessions in one process', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'session-flag-settings-'));
  const file = (settings: Settings): SettingsFile => ({
    path: '',
    settings,
    originalSettings: settings,
  });
  const makeSession = (settings: LoadedSettings) => {
    const config = {
      getModel: () => 'model',
      getModelRequestIdentity: () => 'account',
      getModelProviderManager: () => ({
        getModel: async () => undefined,
        getModelConfig: () => undefined,
      }),
      getWorkingDir: () => workspace,
      getSettingsService: () => publicService,
      reloadHooks: async () => undefined,
      reloadSkills: async () => undefined,
      isUltracodeActive: () => false,
    };
    return {
      signal: new AbortController().signal,
      isTerminated: () => false,
      requireConfig: () => config,
      getCurrentSettings: () => settings,
    } as unknown as ThreadSessionInternals;
  };
  const settingsA = createLoadedSettings(file({ language: 'Chinese' }), file({}), file({}), true);
  const settingsB = createLoadedSettings(file({ language: 'Japanese' }), file({}), file({}), true);
  const sessionA = makeSession(settingsA);

  try {
    await applyFlagSettings(sessionA, {} as ThreadCallContext, {
      context: { fileName: 'only-a.md' },
      language: 'French',
    });

    expect(settingsA.merged.context.fileName).toBe('only-a.md');
    expect(settingsB.merged.context.fileName).not.toBe('only-a.md');
    expect(settingsB.flag.path).toBe('');
    expect(settingsA.merged.language).toBe('French');
    expect(settingsB.merged.language).toBe('Japanese');
    await applyFlagSettings(sessionA, {} as ThreadCallContext, {
      context: { fileName: 'next.md' },
    });
    expect(settingsA.merged.language).toBe('Chinese');
    // A fresh process-wide load must not inherit A's flag layer either.
    expect(getFlagSettingsInput()).toBeUndefined();
    expect(loadSettings(workspace).flag.settings).toEqual({});
  } finally {
    clearSettingsCache();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it('keeps the flag layer but fails the request when skill reload fails', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'session-flag-settings-'));
  const file = (settings: Settings): SettingsFile => ({
    path: '',
    settings,
    originalSettings: settings,
  });
  const currentSettings = createLoadedSettings(
    file({}),
    file({}),
    file({}),
    true,
  );
  let ultracodeActive = false;
  let preference: ModelConfig | undefined;
  const listed = testListedModel('model', {
    is_reasoning: true,
    efforts: ['xhigh'],
  });
  const setUltracode = vi.fn((active: boolean) => {
    ultracodeActive = active;
  });
  const setModelConfig = vi.fn((_model: unknown, patch: ModelConfig) => {
    preference = patch;
    return true;
  });
  const reloadHooks = vi.fn(async () => {
    throw new Error('hook reload failed');
  });
  const reloadSkills = vi.fn(async () => {
    throw new Error('skill reload failed');
  });
  const logError = vi.spyOn(runLogger, 'error').mockImplementation(() => {});
  const config = {
    getModel: () => 'model',
    getModelRequestIdentity: () => 'account',
    getWorkingDir: () => workspace,
    getSettingsService: () => publicService,
    reloadHooks,
    reloadSkills,
    getModelProviderManager: () => ({
      getModel: async () => listed,
      getModelConfig: () => preference,
      setModelConfig,
    }),
    setUltracode,
    clearUltracodeOverride: vi.fn(),
    getUltracode: () => false,
    isUltracodeActive: () => ultracodeActive,
  };
  const refreshRuntimeContext = vi.fn();
  const session = {
    signal: new AbortController().signal,
    isTerminated: () => false,
    requireConfig: () => config,
    getCurrentSettings: () => currentSettings,
    peekQueryRunner: () => ({ refreshRuntimeContext }),
  } as unknown as ThreadSessionInternals;

  try {
    await expect(
      applyFlagSettings(session, {} as ThreadCallContext, {
        context: { fileName: 'flag.md' },
        ultracode: true,
      }),
    ).rejects.toThrow('skill reload failed');

    expect(currentSettings.merged.context.fileName).toBe('flag.md');
    expect(reloadHooks).toHaveBeenCalledWith('settings-event');
    expect(reloadSkills).toHaveBeenCalledOnce();
    expect(logError).toHaveBeenCalledTimes(2);
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('hook reload failed'),
    );
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('skill reload failed'),
    );
    expect(setModelConfig).not.toHaveBeenCalled();
    expect(setUltracode).not.toHaveBeenCalled();
    expect(refreshRuntimeContext).not.toHaveBeenCalled();
  } finally {
    logError.mockRestore();
    rmSync(workspace, { recursive: true, force: true });
  }
});

describe('reloadSettingsFromDisk', () => {
  function setupDiskSettings(initial: Record<string, unknown>) {
    const workspace = mkdtempSync(join(tmpdir(), 'reload-settings-handler-'));
    const projectSettingsPath = new Storage(workspace).getWorkspaceSettingsPath();
    mkdirSync(dirname(projectSettingsPath), { recursive: true });
    writeFileSync(projectSettingsPath, JSON.stringify(initial, null, 2));
    const service = createCliSettingsService({ environmentPolicy: 'session' });
    const loadedSettings = loadSettingsWithService(workspace, service, [
      'project',
    ]);
    loadedSettings.setTrusted(true);
    return {
      workspace,
      projectSettingsPath,
      service,
      loadedSettings,
      writeProjectSettings(next: unknown) {
        writeFileSync(
          projectSettingsPath,
          typeof next === 'string' ? next : JSON.stringify(next, null, 2),
        );
      },
      async cleanup() {
        await service.dispose();
        rmSync(workspace, { recursive: true, force: true });
      },
    };
  }

  it('reloads all scopes from disk and invokes dedicated setters only when values change', async () => {
    const env = setupDiskSettings({
      permissions: { allow: ['Read'] },
      general: { defaultPermissionMode: 'default' },
      tools: { exclude: ['Glob'] },
      providers: { customA: { baseUrl: 'https://a.example.com' } },
    });
    try {
      const startupSnapshot = structuredClone(env.loadedSettings.merged);
      const permission = createPermissionManager({
        cwd: env.workspace,
        permissionMode: 'default',
        checkerDeps: {
          skill: {
            isAllowedForMainSession: () => true,
            isDisabled: () => false,
            hasOnlySafeProperties: () => true,
          },
          mcpCall: { isKnownTool: () => false, parseQualifiedName: () => ({}) },
        },
        rules: {
          allow: { projectSettings: ['Read'], session: ['Edit'] },
          deny: { cliArg: ['Bash(sudo:*)'] },
          ask: {},
        },
      });
      let currentMode: PermissionMode = 'default';
      let excludeTools: string[] | undefined = ['Glob'];
      let providerSettings: Record<string, unknown> | undefined = {
        customA: { baseUrl: 'https://a.example.com' },
      };
      const setPermissionMode = vi.fn((mode: PermissionMode) => {
        currentMode = mode;
      });
      const setExcludeTools = vi.fn((next: readonly string[] | undefined) => {
        excludeTools = next ? [...next] : undefined;
      });
      const replaceCustomProviderSettings = vi.fn(async (next: unknown) => {
        providerSettings = next as Record<string, unknown> | undefined;
        return { status: 'active' };
      });
      const reloadHooks = vi.fn(async () => undefined);
      const reloadSkillsFn = vi.fn(async () => undefined);
      const refreshRuntimeContext = vi.fn();

      const config = {
        permission,
        getSettings: () => startupSnapshot,
        getSetting: (key: string) =>
          (startupSnapshot as unknown as Record<string, unknown>)[key],
        getPermissionMode: () => currentMode,
        setPermissionMode,
        getPermissionModeRestriction: () => undefined,
        isTrustedFolder: () => true,
        getConfiguredExcludeTools: () => excludeTools,
        setExcludeTools,
        getExcludeTools: () => {
          const set = new Set(excludeTools ?? []);
          for (const rules of Object.values(permission.getRules().deny)) {
            for (const rule of rules ?? []) {
              if (!rule.includes('(')) set.add(rule);
            }
          }
          return set;
        },
        getCustomProviderSettings: () => providerSettings,
        getCustomProvidersState: () => ({
          status: providerSettings ? 'active' : 'not_configured',
        }),
        getCustomProviderAccessMode: () => 'local',
        canUseCustomProviders: () => true,
        ensureCustomProvidersAccess: vi.fn(async () => true),
        replaceCustomProviderSettings,
        reloadHooks,
        reloadSkills: reloadSkillsFn,
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => ({ refreshRuntimeContext }),
      } as unknown as ThreadSessionInternals;

      // No-op reload: setters and runtime refresh must not be called.
      const noop = await reloadSettingsFromDisk(session, undefined, [
        'permissions',
        'approvalMode',
        'tools',
        'providers',
        'hooks',
        'skills',
      ]);
      expect(noop).toEqual({
        ok: true,
        applied: [
          'permissions',
          'approvalMode',
          'tools',
          'providers',
          'hooks',
          'skills',
        ],
        skipped: [],
      });
      expect(setPermissionMode).not.toHaveBeenCalled();
      expect(setExcludeTools).not.toHaveBeenCalled();
      expect(replaceCustomProviderSettings).not.toHaveBeenCalled();
      expect(refreshRuntimeContext).not.toHaveBeenCalled();
      expect(reloadHooks).toHaveBeenCalledWith('settings-event');
      expect(reloadSkillsFn).toHaveBeenCalledWith('settings-event');

      // Mutate all disk-backed domains and reload again.
      env.writeProjectSettings({
        permissions: { allow: ['Write'], deny: ['WebFetch'] },
        general: { defaultPermissionMode: 'accept_edits' },
        tools: { exclude: ['Glob', 'Grep'] },
        providers: { customB: { baseUrl: 'https://b.example.com' } },
      });

      const updated = await reloadSettingsFromDisk(session, undefined, [
        'permissions',
        'approvalMode',
        'tools',
        'providers',
        'hooks',
        'skills',
      ]);
      expect(updated).toEqual({
        ok: true,
        applied: [
          'permissions',
          'approvalMode',
          'tools',
          'providers',
          'hooks',
          'skills',
        ],
        skipped: [],
      });
      expect(permission.getRules().allow.projectSettings).toEqual(['Write']);
      expect(permission.getRules().deny.projectSettings).toEqual(['WebFetch']);
      // Non-disk buckets must stay intact.
      expect(permission.getRules().allow.session).toEqual(['Edit']);
      expect(permission.getRules().deny.cliArg).toEqual(['Bash(sudo:*)']);

      expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('acceptEdits', {
        trigger: 'config',
      });
      expect(setExcludeTools).toHaveBeenCalledExactlyOnceWith(['Glob', 'Grep']);
      expect(replaceCustomProviderSettings).toHaveBeenCalledExactlyOnceWith({
        customB: { baseUrl: 'https://b.example.com' },
      });
      expect(refreshRuntimeContext).toHaveBeenCalledWith({
        resetModelRouting: true,
      });
    } finally {
      await env.cleanup();
    }
  });

  it('handles busy sessions according to onBusy skip vs interrupt', async () => {
    const env = setupDiskSettings({
      general: { defaultPermissionMode: 'default' },
      tools: { exclude: [] },
      providers: {},
    });
    try {
      const startupSnapshot = structuredClone(env.loadedSettings.merged);
      let currentMode: PermissionMode = 'default';
      let excludeTools: string[] | undefined;
      let providerSettings: Record<string, unknown> | undefined;
      const setPermissionMode = vi.fn((mode: PermissionMode) => {
        currentMode = mode;
      });
      const setExcludeTools = vi.fn((next: readonly string[] | undefined) => {
        excludeTools = next ? [...next] : undefined;
      });
      const replaceCustomProviderSettings = vi.fn(async (next: unknown) => {
        providerSettings = next as Record<string, unknown> | undefined;
        return { status: 'active' };
      });
      const reloadHooks = vi.fn(async () => undefined);
      const reloadSkillsFn = vi.fn(async () => undefined);
      const interruptTurn = vi.fn();
      const refreshRuntimeContext = vi.fn();

      const config = {
        getSettings: () => startupSnapshot,
        getPermissionMode: () => currentMode,
        setPermissionMode,
        getPermissionModeRestriction: () => undefined,
        isTrustedFolder: () => true,
        getConfiguredExcludeTools: () => excludeTools,
        setExcludeTools,
        getExcludeTools: () => new Set(excludeTools ?? []),
        getCustomProviderSettings: () => providerSettings,
        getCustomProvidersState: () => ({
          status: providerSettings ? 'active' : 'not_configured',
        }),
        getCustomProviderAccessMode: () => 'local',
        canUseCustomProviders: () => true,
        ensureCustomProvidersAccess: vi.fn(async () => true),
        replaceCustomProviderSettings,
        reloadHooks,
        reloadSkills: reloadSkillsFn,
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>, interrupt: boolean) => {
          if (!interrupt) return undefined;
          interruptTurn();
          return run();
        },
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => ({ refreshRuntimeContext }),
      } as unknown as ThreadSessionInternals;

      env.writeProjectSettings({
        general: { defaultPermissionMode: 'accept_edits' },
        tools: { exclude: ['Write'] },
        providers: { customA: { baseUrl: 'https://a.example.com' } },
      });

      // Default onBusy = 'skip': only turn-safe scopes run; approvalMode & providers are skipped.
      const skippedRes = await reloadSettingsFromDisk(session, undefined, [
        'permissions',
        'approvalMode',
        'tools',
        'providers',
        'hooks',
        'skills',
      ]);
      expect(skippedRes).toEqual({
        ok: true,
        applied: ['permissions', 'tools', 'hooks', 'skills'],
        skipped: ['approvalMode', 'providers'],
      });
      expect(interruptTurn).not.toHaveBeenCalled();
      expect(setExcludeTools).toHaveBeenCalledWith(['Write']);
      expect(setPermissionMode).not.toHaveBeenCalled();
      expect(replaceCustomProviderSettings).not.toHaveBeenCalled();

      // onBusy = 'interrupt': interrupts first, then runs all requested scopes.
      const interruptedRes = await reloadSettingsFromDisk(
        session,
        undefined,
        ['approvalMode', 'providers'],
        'interrupt',
      );
      expect(interruptedRes).toEqual({
        ok: true,
        applied: ['approvalMode', 'providers'],
        skipped: [],
      });
      expect(interruptTurn).toHaveBeenCalledOnce();
      expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('acceptEdits', {
        trigger: 'config',
      });
      expect(replaceCustomProviderSettings).toHaveBeenCalledExactlyOnceWith({
        customA: { baseUrl: 'https://a.example.com' },
      });
    } finally {
      await env.cleanup();
    }
  });

  it('distinguishes plan from default and respects a manual change on no-op', async () => {
    const env = setupDiskSettings({
      general: { defaultPermissionMode: 'default' },
    });
    try {
      const startup = structuredClone(env.loadedSettings.merged);
      let active = false;
      const config = {
        getSettings: () => startup,
        getPermissionMode: () => 'default',
        isPlanMode: () => active,
        isPlanEnabled: () => true,
        shouldHideInteractiveTools: () => false,
        getSessionId: () => 'plan-test',
        storage: { getPlansDir: () => env.workspace },
        planStateManager: {
          beginNewPlanIteration: vi.fn(),
          enter: () => {
            active = true;
          },
          exit: () => {
            active = false;
          },
        },
        notifyPlanStateChanged: vi.fn(),
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
      } as unknown as ThreadSessionInternals;
      for (const mode of ['plan', 'default']) {
        env.writeProjectSettings({ general: { defaultPermissionMode: mode } });
        const result = await reloadSettingsFromDisk(session, undefined, [
          'approvalMode',
        ]);
        expect(result.ok).toBe(true);
        expect(active).toBe(mode === 'plan');
      }
      active = true;
      await reloadSettingsFromDisk(session, undefined, ['approvalMode']);
      expect(active).toBe(true);
      expect(config.notifyPlanStateChanged).toHaveBeenCalledTimes(2);
    } finally {
      await env.cleanup();
    }
  });

  it('rejects plan in plain headless sessions before changing permissions', async () => {
    const env = setupDiskSettings({});
    try {
      const config = {
        getSettings: () => ({}),
        getPermissionMode: () => 'acceptEdits',
        setPermissionMode: vi.fn(),
        isPlanEnabled: () => true,
        shouldHideInteractiveTools: () => true,
        isPlanMode: () => false,
        getSessionId: () => 'headless',
        storage: { getPlansDir: () => env.workspace },
        planStateManager: { beginNewPlanIteration: vi.fn(), enter: vi.fn() },
        notifyPlanStateChanged: vi.fn(),
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
      } as unknown as ThreadSessionInternals;
      env.writeProjectSettings({ general: { defaultPermissionMode: 'plan' } });
      const result = await reloadSettingsFromDisk(session, undefined, [
        'approvalMode',
      ]);
      expect(result).toMatchObject({
        ok: false,
        failedScopes: ['approvalMode'],
      });
      expect(config.setPermissionMode).not.toHaveBeenCalled();
      expect(config.planStateManager.enter).not.toHaveBeenCalled();
    } finally {
      await env.cleanup();
    }
  });

  it('clears the last provider and resets routing only once', async () => {
    const providers = { customA: { baseUrl: 'https://a.example.com' } };
    const env = setupDiskSettings({ providers });
    try {
      let settings: typeof providers | undefined = providers;
      const refreshRuntimeContext = vi.fn();
      const config = {
        getCustomProviderSettings: () => settings,
        getCustomProvidersState: () => ({
          status: settings ? 'active' : 'not_configured',
        }),
        replaceCustomProviderSettings: vi.fn(
          async (next: typeof providers | undefined) => {
            settings = next;
            return { status: 'not_configured' };
          },
        ),
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => ({ refreshRuntimeContext }),
      } as unknown as ThreadSessionInternals;
      env.writeProjectSettings({});
      const reload = () =>
        reloadSettingsFromDisk(session, undefined, ['providers']);
      expect((await reload()).ok).toBe(true);
      expect((await reload()).ok).toBe(true);
      expect(
        config.replaceCustomProviderSettings,
      ).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(refreshRuntimeContext).toHaveBeenCalledExactlyOnceWith({
        resetModelRouting: true,
      });
    } finally {
      await env.cleanup();
    }
  });

  it('reports failed activation and retries identical provider settings', async () => {
    const env = setupDiskSettings({});
    try {
      let settings: unknown;
      let status = 'not_configured';
      const replace = vi.fn(async (next: unknown) => {
        settings = next;
        status =
          status === 'not_configured' ? 'invalid_configuration' : 'active';
        return { status };
      });
      const config = {
        getCustomProviderSettings: () => settings,
        getCustomProvidersState: () => ({ status }),
        canUseCustomProviders: () => true,
        replaceCustomProviderSettings: replace,
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => null,
      } as unknown as ThreadSessionInternals;
      env.writeProjectSettings({
        providers: { customA: { baseUrl: 'https://a.example.com' } },
      });
      const reload = () =>
        reloadSettingsFromDisk(session, undefined, ['providers']);
      expect(await reload()).toMatchObject({
        ok: false,
        failedScopes: ['providers'],
      });
      expect((await reload()).ok).toBe(true);
      expect((await reload()).ok).toBe(true);
      expect(replace).toHaveBeenCalledTimes(2);

      // A thrown replacement can leave the preceding provider marked active.
      env.writeProjectSettings({
        providers: { customB: { baseUrl: 'https://b.example.com' } },
      });
      replace.mockImplementationOnce(async (next) => {
        settings = next;
        throw new Error('provider unavailable');
      });
      expect((await reload()).ok).toBe(false);
      expect((await reload()).ok).toBe(true);
      expect(replace).toHaveBeenCalledTimes(4);
    } finally {
      await env.cleanup();
    }
  });

  it('converges approvalMode without clobbering manual per-session switches and skips restricted sessions', async () => {
    const env = setupDiskSettings({
      general: { defaultPermissionMode: 'default' },
    });
    try {
      const startupSnapshot = structuredClone(env.loadedSettings.merged);
      let currentMode: PermissionMode = 'default';
      let trusted = true;
      let restrictedModes = new Set<PermissionMode>();
      const setPermissionMode = vi.fn((mode: PermissionMode) => {
        currentMode = mode;
      });
      const config = {
        getSettings: () => startupSnapshot,
        getPermissionMode: () => currentMode,
        setPermissionMode,
        getPermissionModeRestriction: (mode: PermissionMode) =>
          restrictedModes.has(mode) ? 'restricted by policy' : undefined,
        isTrustedFolder: () => trusted,
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => null,
      } as unknown as ThreadSessionInternals;

      // User manually switches to acceptEdits while disk still says default.
      currentMode = 'acceptEdits';
      await reloadSettingsFromDisk(session, undefined, ['approvalMode']);
      expect(setPermissionMode).not.toHaveBeenCalled();
      expect(currentMode).toBe('acceptEdits');

      // Disk changes to dontAsk -> converges to dontAsk.
      env.writeProjectSettings({
        general: { defaultPermissionMode: 'dont_ask' },
      });
      await reloadSettingsFromDisk(session, undefined, ['approvalMode']);
      expect(setPermissionMode).toHaveBeenCalledExactlyOnceWith('dontAsk', {
        trigger: 'config',
      });
      expect(currentMode).toBe('dontAsk');

      // User manually switches back to default; disk is still dontAsk -> must not clobber.
      currentMode = 'default';
      setPermissionMode.mockClear();
      await reloadSettingsFromDisk(session, undefined, ['approvalMode']);
      expect(setPermissionMode).not.toHaveBeenCalled();
      expect(currentMode).toBe('default');

      // Disk asks for yolo on a restricted/untrusted session -> skipped without failing.
      trusted = false;
      restrictedModes = new Set<PermissionMode>(['yolo']);
      env.writeProjectSettings({
        general: { defaultPermissionMode: 'bypass_permissions' },
      });
      const restrictedRes = await reloadSettingsFromDisk(session, undefined, [
        'approvalMode',
      ]);
      expect(restrictedRes).toEqual({
        ok: true,
        applied: ['approvalMode'],
        skipped: [],
      });
      expect(setPermissionMode).not.toHaveBeenCalled();
      expect(currentMode).toBe('default');
    } finally {
      await env.cleanup();
    }
  });

  it('rejects invalid JSON, isolates scope failures, and serializes concurrent reloads', async () => {
    const env = setupDiskSettings({});
    try {
      const events: string[] = [];
      let releaseFirstHook!: () => void;
      let callIndex = 0;
      const reloadHooks = vi.fn(async () => {
        const current = ++callIndex;
        events.push(`hooks-start-${current}`);
        if (current === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstHook = resolve;
          });
        }
        events.push(`hooks-end-${current}`);
        if (current === 2) {
          throw new Error('hook syntax error');
        }
      });
      const reloadSkillsFn = vi.fn(async () => {
        events.push(`skills-${callIndex}`);
      });
      const config = {
        reloadHooks,
        reloadSkills: reloadSkillsFn,
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => null,
      } as unknown as ThreadSessionInternals;

      // Launch two concurrent reloads on the same session; second must wait for first.
      const first = reloadSettingsFromDisk(session, undefined, [
        'hooks',
        'skills',
      ]);
      const second = reloadSettingsFromDisk(session, undefined, [
        'hooks',
        'skills',
      ]);
      await vi.waitFor(() => expect(events).toEqual(['hooks-start-1']));
      releaseFirstHook();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(events).toEqual([
        'hooks-start-1',
        'hooks-end-1',
        'skills-1',
        'hooks-start-2',
        'hooks-end-2',
        'skills-2',
      ]);
      expect(firstResult).toEqual({
        ok: true,
        applied: ['hooks', 'skills'],
        skipped: [],
      });
      // Hook failure in second call must not abort skills.
      expect(secondResult).toEqual({
        ok: false,
        error: 'hooks: hook syntax error',
        failedScopes: ['hooks'],
      });

      // Invalid JSON on disk fails reload({ rejectInvalid: true }) cleanly.
      env.writeProjectSettings('{ invalid json');
      const invalidRes = await reloadSettingsFromDisk(session, undefined, [
        'permissions',
        'tools',
      ]);
      expect(invalidRes.ok).toBe(false);
      if (!invalidRes.ok) {
        expect(invalidRes.failedScopes).toEqual(['permissions', 'tools']);
      }
    } finally {
      await env.cleanup();
    }
  });

  it('preserves byte-identical tool declarations and system prompt on no-op reload and keeps requiresRestart keys at startup snapshot', async () => {
    const env = setupDiskSettings({
      tools: { exclude: ['Glob'] },
      codeMode: { enabled: false },
    });
    try {
      const startupSnapshot = structuredClone(env.loadedSettings.merged);
      const resourceService = new ResourceService();
      await initializeUserResources(resourceService, env.loadedSettings);
      const config = new Config({
        sessionId: 'test-prompt-cache',
        targetDir: env.workspace,
        cwd: env.workspace,
        debugMode: false,
        model: 'test-model',
        resourceService,
        loadedSettings: env.loadedSettings,
        excludeTools: env.loadedSettings.merged.tools?.exclude,
        getSetting: (section: string) =>
          (startupSnapshot as unknown as Record<string, unknown>)[section],
        getSettings: () => startupSnapshot,
      });
      await config.initialize();

      const assembler = new SystemPromptAssembler({
        sessionId: 'test-prompt-cache',
      });
      const resolvePrompt = async () => {
        const resolver = await createTurnPromptResolver({
          agentLoopContext: config,
          sessionId: 'test-prompt-cache',
          cwd: env.workspace,
          promptSurface: 'sdk',
          assembler,
          sdkMemoryState: { owner: 'none' },
        });
        return resolver('test-model');
      };

      const beforeTools = JSON.stringify(
        config.getToolRegistry().getModelFunctionDeclarations('test-model'),
      );
      const beforePrompt = JSON.stringify((await resolvePrompt()).blocks);

      const refreshRuntimeContext = vi.fn();
      const setExcludeSpy = vi.spyOn(config, 'setExcludeTools');
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => ({ refreshRuntimeContext }),
      } as unknown as ThreadSessionInternals;

      // Change only a requiresRestart key (codeMode) on disk; keep tools.exclude identical.
      env.writeProjectSettings({
        tools: { exclude: ['Glob'] },
        codeMode: { enabled: true },
      });

      const noopResult = await reloadSettingsFromDisk(session, undefined, [
        'permissions',
        'approvalMode',
        'tools',
      ]);
      expect(noopResult).toEqual({
        ok: true,
        applied: ['permissions', 'approvalMode', 'tools'],
        skipped: [],
      });
      expect(setExcludeSpy).not.toHaveBeenCalled();
      expect(refreshRuntimeContext).not.toHaveBeenCalled();

      // Tool list and system prompt remain byte-identical after no-op reload.
      const afterTools = JSON.stringify(
        config.getToolRegistry().getModelFunctionDeclarations('test-model'),
      );
      const afterPrompt = JSON.stringify((await resolvePrompt()).blocks);
      expect(afterTools).toBe(beforeTools);
      expect(afterPrompt).toBe(beforePrompt);

      // requiresRestart key codeMode stays pinned to the startup snapshot.
      expect(env.loadedSettings.merged.codeMode).toMatchObject({
        enabled: true,
      });
      expect(config.getSetting('codeMode')).toMatchObject({ enabled: false });

      // Real tools.exclude change takes effect immediately on tool declarations.
      env.writeProjectSettings({
        tools: { exclude: ['Glob', 'Grep'] },
        codeMode: { enabled: true },
      });
      await reloadSettingsFromDisk(session, undefined, ['tools']);
      expect(setExcludeSpy).toHaveBeenCalledExactlyOnceWith(['Glob', 'Grep']);
      const updatedToolNames = config
        .getToolRegistry()
        .getModelFunctionDeclarations('test-model')
        .map((t) => t.name);
      expect(updatedToolNames).not.toContain('Glob');
      expect(updatedToolNames).not.toContain('Grep');

      await config.dispose();
      await resourceService.dispose();
    } finally {
      await env.cleanup();
    }
  });

  it('updates tool exclusions independently of a restricted permission mode', async () => {
    const env = setupDiskSettings({
      general: { defaultPermissionMode: 'default' },
      tools: { exclude: ['Glob'] },
    });
    try {
      const startupSnapshot = structuredClone(env.loadedSettings.merged);
      let excludeTools: string[] | undefined = ['Glob'];
      let currentMode: PermissionMode = 'default';
      const setExcludeTools = vi.fn((next: readonly string[] | undefined) => {
        excludeTools = next ? [...next] : undefined;
      });
      const setPermissionMode = vi.fn((mode: PermissionMode) => {
        if (mode === 'auto') {
          throw new PermissionModeUnavailableError('auto unavailable');
        }
        currentMode = mode;
      });
      const config = {
        getSettings: () => startupSnapshot,
        getPermissionMode: () => currentMode,
        setPermissionMode,
        getPermissionModeRestriction: () => undefined,
        isTrustedFolder: () => true,
        getConfiguredExcludeTools: () => excludeTools,
        setExcludeTools,
        getExcludeTools: () => new Set(excludeTools ?? []),
      };
      const session = {
        signal: new AbortController().signal,
        isTerminated: () => false,
        runSettingsWhenIdle: (run: () => Promise<unknown>) => run(),
        requireConfig: () => config,
        getCurrentSettings: () => env.loadedSettings,
        peekQueryRunner: () => null,
      } as unknown as ThreadSessionInternals;

      await reloadSettingsFromDisk(session, undefined, ['tools']);
      expect(setExcludeTools).not.toHaveBeenCalled();
      expect(excludeTools).toEqual(['Glob']);

      env.writeProjectSettings({
        general: { defaultPermissionMode: 'auto' },
        tools: { exclude: ['Glob', 'Grep'] },
      });
      const res = await reloadSettingsFromDisk(session, undefined, [
        'approvalMode',
        'tools',
      ]);
      expect(res).toEqual({
        ok: true,
        applied: ['approvalMode', 'tools'],
        skipped: [],
      });
      expect(setExcludeTools).toHaveBeenCalledExactlyOnceWith([
        'Glob',
        'Grep',
      ]);
      expect(currentMode).toBe('default');
    } finally {
      await env.cleanup();
    }
  });
});
