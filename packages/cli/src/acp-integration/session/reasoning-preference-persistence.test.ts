/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  LoadedSettings,
  SettingScope,
  type SettingsFile,
} from '../../config/settings.js';
import {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  PERSIST_REASONING_SELECTION_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
  SEED_REASONING_DEFAULT_META_KEY,
} from '../model-configuration.js';
import {
  commitSessionReasoningPersistence,
  persistModelReasoningPreference,
  seedLegacyReasoningDefault,
} from './reasoning-preference-persistence.js';

const mockDebugLogger = vi.hoisted(() => ({
  isEnabled: () => false,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  warnWithDelivery: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

const tempDirs: string[] = [];

function createTempSettings(options?: {
  user?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
  system?: Record<string, unknown>;
  systemDefaults?: Record<string, unknown>;
  trusted?: boolean;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-reasoning-pref-'));
  tempDirs.push(dir);
  const userPath = path.join(dir, 'user-settings.json');
  const workspacePath = path.join(dir, 'workspace-settings.json');
  const userData = options?.user ?? {};
  const workspaceData = options?.workspace ?? {};
  writeFileSync(userPath, JSON.stringify(userData, null, 2));
  writeFileSync(workspacePath, JSON.stringify(workspaceData, null, 2));
  const makeFile = (
    filePath: string,
    data: Record<string, unknown>,
  ): SettingsFile => ({
    path: filePath,
    settings: structuredClone(data),
    originalSettings: structuredClone(data),
  });
  const settings = new LoadedSettings(
    makeFile(path.join(dir, 'system.json'), options?.system ?? {}),
    makeFile(
      path.join(dir, 'system-defaults.json'),
      options?.systemDefaults ?? {},
    ),
    makeFile(userPath, userData),
    makeFile(workspacePath, workspaceData),
    options?.trusted ?? true,
    new Set(),
  );
  return {
    settings,
    readUser: () => JSON.parse(readFileSync(userPath, 'utf8')),
    readWorkspace: () => JSON.parse(readFileSync(workspacePath, 'utf8')),
  };
}

function createMockConfig(modelKey?: string, workspaceMode = true) {
  const setWorkspaceModelPreferences = vi.fn();
  const setModelPreferences = vi.fn();
  const config = {
    getModelPreferenceKey: vi.fn(() => modelKey),
    usesWorkspaceModelPreferences: vi.fn(() => workspaceMode),
    setWorkspaceModelPreferences,
    setModelPreferences,
  } as unknown as Config;
  return { config, setWorkspaceModelPreferences, setModelPreferences };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('persistModelReasoningPreference', () => {
  const MODEL_A = 'openai/qwen3.8-max#route-a';
  const MODEL_B = 'openai/gpt-5.4#route-b';

  it('falls back to legacy model.reasoningEffort when the config has no model-preferences store', () => {
    const { settings, readUser } = createTempSettings();
    const { config, setModelPreferences } = createMockConfig(MODEL_A);
    Object.assign(config, { hasModelPreferencesStore: () => false });

    const result = persistModelReasoningPreference({
      config,
      settings,
      selection: 'high',
      bestEffort: true,
    });

    expect(result).toEqual({
      persisted: true,
      scope: 'user',
      settingsKey: 'model.reasoningEffort',
    });
    expect(readUser()).toEqual({ model: { reasoningEffort: 'high' } });
    expect(setModelPreferences).not.toHaveBeenCalled();
  });

  it('remembers each model effort independently without touching other models or legacy global effort', () => {
    const { settings, readUser } = createTempSettings({
      user: {
        model: {
          reasoningEffort: 'low',
          preferences: {
            [MODEL_B]: { reasoning: { effort: 'xhigh' } },
          },
        },
      },
    });
    const { config, setWorkspaceModelPreferences } = createMockConfig(MODEL_A);

    const result = persistModelReasoningPreference({
      config,
      settings,
      selection: 'high',
      bestEffort: true,
    });

    expect(result).toEqual({ persisted: true, scope: 'user' });
    expect(readUser()).toEqual({
      model: {
        reasoningEffort: 'low',
        preferences: {
          [MODEL_A]: { reasoning: { effort: 'high' } },
          [MODEL_B]: { reasoning: { effort: 'xhigh' } },
        },
      },
    });
    expect(setWorkspaceModelPreferences).toHaveBeenCalledWith(
      {
        [MODEL_A]: { reasoning: { effort: 'high' } },
        [MODEL_B]: { reasoning: { effort: 'xhigh' } },
      },
      'low',
      true,
    );
  });

  it('syncs non-workspace sessions through setModelPreferences with a reasoning reset', () => {
    const { settings } = createTempSettings();
    const { config, setWorkspaceModelPreferences, setModelPreferences } =
      createMockConfig(MODEL_A, false);

    const result = persistModelReasoningPreference({
      config,
      settings,
      selection: 'high',
      bestEffort: true,
    });

    expect(result).toEqual({ persisted: true, scope: 'user' });
    expect(setWorkspaceModelPreferences).not.toHaveBeenCalled();
    expect(setModelPreferences).toHaveBeenCalledWith(
      { [MODEL_A]: { reasoning: { effort: 'high' } } },
      'reasoning',
    );
  });

  it('persists disabled state (none) while preserving the model effort for later re-enable', () => {
    const { settings, readUser } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_A]: { reasoning: { effort: 'high' } },
          },
        },
      },
    });
    const { config } = createMockConfig(MODEL_A);

    const disabled = persistModelReasoningPreference({
      config,
      settings,
      selection: 'none',
      bestEffort: true,
    });
    expect(disabled).toEqual({ persisted: true, scope: 'user' });
    expect(readUser()).toEqual({
      model: {
        preferences: {
          [MODEL_A]: { reasoning: { enabled: false, effort: 'high' } },
        },
      },
    });

    const reEnabled = persistModelReasoningPreference({
      config,
      settings,
      selection: 'medium',
      bestEffort: true,
    });
    expect(reEnabled).toEqual({ persisted: true, scope: 'user' });
    expect(readUser()).toEqual({
      model: {
        preferences: {
          [MODEL_A]: { reasoning: { effort: 'medium' } },
        },
      },
    });
  });

  it('sets enabled: true when selecting a tier on a default-disabled model', () => {
    const { settings, readUser } = createTempSettings();
    const { config } = createMockConfig(MODEL_A);

    const result = persistModelReasoningPreference({
      config,
      settings,
      selection: 'high',
      bestEffort: true,
      defaultReasoning: false,
    });

    expect(result).toEqual({ persisted: true, scope: 'user' });
    expect(readUser()).toEqual({
      model: {
        preferences: {
          [MODEL_A]: { reasoning: { enabled: true, effort: 'high' } },
        },
      },
    });
  });

  it('re-enables toggle-only models on default by clearing enabled: false or writing enabled: true when fallback disables thinking', () => {
    const toggleModel = 'openai/qwen3.7-plus';
    const first = createTempSettings({
      user: {
        model: {
          preferences: { [toggleModel]: { reasoning: { enabled: false } } },
        },
      },
    });
    const { config } = createMockConfig(toggleModel);

    expect(
      persistModelReasoningPreference({
        config,
        settings: first.settings,
        selection: 'default',
        bestEffort: true,
        toggleOnly: true,
      }),
    ).toEqual({ persisted: true, scope: 'user' });
    expect(first.readUser()).toEqual({});

    const second = createTempSettings({
      user: {
        model: {
          reasoningEffort: 'none',
          preferences: { [toggleModel]: { reasoning: { enabled: false } } },
        },
      },
    });
    expect(
      persistModelReasoningPreference({
        config,
        settings: second.settings,
        selection: 'default',
        bestEffort: true,
        toggleOnly: true,
      }),
    ).toEqual({ persisted: true, scope: 'user' });
    expect(second.readUser()).toEqual({
      model: {
        reasoningEffort: 'none',
        preferences: { [toggleModel]: { reasoning: { enabled: true } } },
      },
    });
  });

  it('clears reasoning preference on default for tiered models while preserving contextWindow', () => {
    const { settings, readUser } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_A]: {
              contextWindow: 128000,
              reasoning: { enabled: false, effort: 'high' },
            },
          },
        },
      },
    });
    const { config } = createMockConfig(MODEL_A);

    expect(
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'default',
        bestEffort: true,
      }),
    ).toEqual({ persisted: true, scope: 'user' });
    expect(readUser()).toEqual({
      model: {
        preferences: {
          [MODEL_A]: { contextWindow: 128000 },
        },
      },
    });
  });

  it('updates workspace scope when workspace already defines effort for the model', () => {
    const { settings, readUser, readWorkspace } = createTempSettings({
      user: {
        model: { preferences: { [MODEL_A]: { reasoning: { effort: 'low' } } } },
      },
      workspace: {
        model: {
          preferences: { [MODEL_A]: { reasoning: { effort: 'medium' } } },
        },
      },
      trusted: true,
    });
    const { config } = createMockConfig(MODEL_A);

    const result = persistModelReasoningPreference({
      config,
      settings,
      selection: 'xhigh',
      bestEffort: true,
    });

    expect(result).toEqual({ persisted: true, scope: 'workspace' });
    expect(readWorkspace().model.preferences[MODEL_A].reasoning.effort).toBe(
      'xhigh',
    );
    expect(readUser().model.preferences[MODEL_A].reasoning.effort).toBe('low');
  });

  it.each<{
    name: string;
    system: Record<string, unknown>;
    selection: 'low' | 'none' | 'default';
    toggleOnly: boolean;
    locked: boolean;
    user?: Record<string, unknown>;
    expectedUser?: Record<string, unknown>;
  }>([
    {
      name: 'system-pinned effort blocks a tier selection',
      system: { effort: 'high' },
      selection: 'low',
      toggleOnly: false,
      locked: true,
    },
    {
      name: 'system-disabled reasoning blocks a tier selection',
      system: { enabled: false },
      selection: 'low',
      toggleOnly: false,
      locked: true,
    },
    {
      name: 'system-enabled reasoning blocks disabling',
      system: { enabled: true },
      selection: 'none',
      toggleOnly: false,
      locked: true,
    },
    {
      name: 'system-disabled reasoning blocks disabling',
      system: { enabled: false },
      selection: 'none',
      toggleOnly: false,
      locked: true,
    },
    {
      name: 'system-disabled toggle-only model blocks default-on',
      system: { enabled: false },
      selection: 'default',
      toggleOnly: true,
      locked: true,
    },
    {
      name: 'system-disabled tiered model allows clearing the preference',
      system: { enabled: false },
      selection: 'default',
      toggleOnly: false,
      locked: false,
      user: {
        model: {
          preferences: {
            [MODEL_A]: {
              reasoning: { enabled: false, effort: 'high' },
            },
          },
        },
      },
      expectedUser: {},
    },
    {
      name: 'system-enabled toggle-only model allows default-on',
      system: { enabled: true },
      selection: 'default',
      toggleOnly: true,
      locked: false,
      user: {
        model: {
          preferences: {
            [MODEL_A]: { reasoning: { enabled: false } },
          },
        },
      },
      expectedUser: {},
    },
  ])(
    'system policy lock: $name',
    ({ system, selection, toggleOnly, locked, user, expectedUser }) => {
      const { settings, readUser } = createTempSettings({
        user,
        system: {
          model: {
            preferences: { [MODEL_A]: { reasoning: system } },
          },
        },
      });
      const { config } = createMockConfig(MODEL_A);

      const bestEffort = persistModelReasoningPreference({
        config,
        settings,
        selection,
        bestEffort: true,
        toggleOnly,
      });
      if (locked) {
        expect(bestEffort).toEqual({ persisted: false });
        expect(readUser()).toEqual({});
        expect(() =>
          persistModelReasoningPreference({
            config,
            settings,
            selection,
            bestEffort: false,
            toggleOnly,
          }),
        ).toThrow(/managed by policy/i);
      } else {
        expect(bestEffort).toEqual({ persisted: true, scope: 'user' });
        expect(readUser()).toEqual(expectedUser);
      }
    },
  );

  it('rolls back earlier scope writes if a later scope write fails', () => {
    const { settings, readUser, readWorkspace } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_A]: { reasoning: { enabled: false, effort: 'low' } },
          },
        },
      },
      workspace: {
        model: {
          preferences: { [MODEL_A]: { reasoning: { effort: 'medium' } } },
        },
      },
      trusted: true,
    });
    const { config } = createMockConfig(MODEL_A);
    const originalSetValue = settings.setValue.bind(settings);
    const spy = vi
      .spyOn(settings, 'setValue')
      .mockImplementation((scope, key, value, assertCanCommit, opts) => {
        if (scope === SettingScope.User) {
          throw new Error('user settings read-only');
        }
        return originalSetValue(scope, key, value, assertCanCommit, opts);
      });

    expect(() =>
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'high',
        bestEffort: false,
      }),
    ).toThrow('user settings read-only');
    spy.mockRestore();

    expect(readWorkspace().model.preferences[MODEL_A].reasoning).toEqual({
      effort: 'medium',
    });
    expect(readUser().model.preferences[MODEL_A].reasoning).toEqual({
      enabled: false,
      effort: 'low',
    });
  });

  it('returns persisted:false and logs at warn level when best-effort persistence fails', () => {
    const { settings } = createTempSettings();
    const notADirectory = path.join(
      path.dirname(settings.forScope(SettingScope.User).path),
      'not-a-directory',
    );
    writeFileSync(notADirectory, 'plain file');
    settings.forScope(SettingScope.User).path = path.join(
      notADirectory,
      'user-settings.json',
    );
    const { config } = createMockConfig(MODEL_A);
    mockDebugLogger.warn.mockClear();

    expect(
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'high',
        bestEffort: true,
      }),
    ).toEqual({ persisted: false });
    expect(mockDebugLogger.warn).toHaveBeenCalledWith(
      'Could not persist model reasoning preference:',
      expect.anything(),
    );
  });

  it('propagates strict lock/reload failures instead of swallowing them', () => {
    const { settings, readUser } = createTempSettings();
    vi.spyOn(settings, 'reloadScopesFromDiskAtomically').mockReturnValue(false);
    const { config } = createMockConfig(MODEL_A);

    expect(() =>
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'high',
        bestEffort: false,
      }),
    ).toThrow('Could not reload settings from disk for reasoning preference');
    expect(readUser()).toEqual({});
    expect(
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'high',
        bestEffort: true,
      }),
    ).toEqual({ persisted: false });
  });

  it('writes the legacy global key when the model has no preference route key', () => {
    const { settings, readUser } = createTempSettings({
      user: { model: { reasoningEffort: 'low' } },
    });
    const { config } = createMockConfig(undefined);

    const high = persistModelReasoningPreference({
      config,
      settings,
      selection: 'high',
      bestEffort: true,
    });
    expect(high).toEqual({
      persisted: true,
      scope: 'user',
      settingsKey: 'model.reasoningEffort',
    });
    expect(readUser()).toEqual({ model: { reasoningEffort: 'high' } });

    const cleared = persistModelReasoningPreference({
      config,
      settings,
      selection: 'default',
      bestEffort: true,
    });
    expect(cleared).toEqual({
      persisted: true,
      scope: 'user',
      settingsKey: 'model.reasoningEffort',
    });
    expect(readUser().model?.reasoningEffort).toBeUndefined();
    expect(readUser().model?.preferences).toBeUndefined();
  });

  it('writes none to the workspace scope when workspace defines reasoning.enabled', () => {
    const { settings, readUser, readWorkspace } = createTempSettings({
      user: {},
      workspace: {
        model: {
          preferences: {
            [MODEL_A]: { reasoning: { enabled: true, effort: 'high' } },
          },
        },
      },
    });
    const { config } = createMockConfig(MODEL_A);

    expect(
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'none',
        bestEffort: false,
      }),
    ).toEqual({ persisted: true, scope: 'workspace' });
    expect(readWorkspace().model.preferences[MODEL_A].reasoning).toEqual({
      enabled: false,
      effort: 'high',
    });
    expect(readUser()).toEqual({});
  });

  it('reports the workspace scope cleared by a legacy reset', () => {
    const { settings, readUser, readWorkspace } = createTempSettings({
      user: { modelProviders: { p: { models: [] } } },
      workspace: { model: { reasoningEffort: 'high' } },
      trusted: true,
    });
    const { config } = createMockConfig(undefined);

    expect(
      persistModelReasoningPreference({
        config,
        settings,
        selection: 'default',
        bestEffort: false,
      }),
    ).toEqual({
      persisted: true,
      scope: 'workspace',
      settingsKey: 'model.reasoningEffort',
    });
    expect(readWorkspace().model?.reasoningEffort).toBeUndefined();
    expect(readUser()).toEqual({
      modelProviders: { p: { models: [] } },
    });
  });

  it('seeds the legacy default once and reports the written scope', () => {
    const first = createTempSettings();
    const { config } = createMockConfig(MODEL_A);
    expect(seedLegacyReasoningDefault(config, first.settings, 'medium')).toBe(
      'user',
    );
    expect(first.readUser()).toEqual({ model: { reasoningEffort: 'medium' } });
    expect(seedLegacyReasoningDefault(config, first.settings, 'high')).toBe(
      undefined,
    );
    expect(first.readUser()).toEqual({ model: { reasoningEffort: 'medium' } });

    const existingDefault = createTempSettings({
      user: { model: { generationConfig: { reasoning: false } } },
    });
    expect(
      seedLegacyReasoningDefault(config, existingDefault.settings, 'high'),
    ).toBeUndefined();
    expect(existingDefault.readUser()).toEqual({
      model: { generationConfig: { reasoning: false } },
    });

    const existingModelPreference = createTempSettings({
      user: {
        model: { preferences: { [MODEL_A]: { reasoning: { effort: 'low' } } } },
      },
    });
    expect(
      seedLegacyReasoningDefault(
        config,
        existingModelPreference.settings,
        'high',
      ),
    ).toBeUndefined();
    expect(existingModelPreference.readUser()).toEqual({
      model: { preferences: { [MODEL_A]: { reasoning: { effort: 'low' } } } },
    });

    const failedReload = createTempSettings();
    vi.spyOn(
      failedReload.settings,
      'reloadScopesFromDiskAtomically',
    ).mockReturnValue(false);
    expect(
      seedLegacyReasoningDefault(config, failedReload.settings, 'high'),
    ).toBeUndefined();
  });

  it('commitSessionReasoningPersistence persists per-model preference and reports scope metadata', async () => {
    const session = {
      persistReasoningSelection: vi.fn(),
      persistModelReasoningPreference: vi.fn(() => ({
        persisted: true,
        scope: 'workspace' as const,
      })),
      seedReasoningDefault: vi.fn(() => undefined),
      setSessionReasoningSelection: vi.fn(),
    };

    const result = await commitSessionReasoningPersistence({
      session,
      selected: 'none',
      meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true },
      tierSelected: false,
    });

    expect(session.setSessionReasoningSelection).toHaveBeenCalledWith('none');
    expect(session.persistModelReasoningPreference).toHaveBeenCalledWith(
      'none',
    );
    expect(result).toEqual({
      persisted: true,
      _meta: {
        [REASONING_SELECTION_PERSISTED_META_KEY]: true,
        [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'workspace',
      },
    });
  });

  it('commitSessionReasoningPersistence gates seeding on tierSelected and reports legacy key', async () => {
    const session = {
      persistReasoningSelection: vi.fn(),
      persistModelReasoningPreference: vi.fn(() => ({
        persisted: false as const,
      })),
      seedReasoningDefault: vi.fn(() => 'user' as const),
      setSessionReasoningSelection: vi.fn(),
    };
    const meta = { [SEED_REASONING_DEFAULT_META_KEY]: true };

    expect(
      await commitSessionReasoningPersistence({
        session,
        selected: 'none',
        meta,
        tierSelected: false,
      }),
    ).toEqual({ persisted: false });
    expect(
      await commitSessionReasoningPersistence({
        session,
        selected: 'default',
        meta,
        tierSelected: false,
      }),
    ).toEqual({ persisted: false });
    expect(session.seedReasoningDefault).not.toHaveBeenCalled();

    expect(
      await commitSessionReasoningPersistence({
        session,
        selected: 'medium',
        meta,
        tierSelected: true,
      }),
    ).toEqual({
      persisted: true,
      _meta: {
        [REASONING_SELECTION_PERSISTED_META_KEY]: true,
        [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'user',
        [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.reasoningEffort',
      },
    });
    expect(session.seedReasoningDefault).toHaveBeenCalledWith('medium');
  });

  it('commitSessionReasoningPersistence reports the legacy key for strict persist', async () => {
    const session = {
      persistReasoningSelection: vi.fn(() => ({
        persisted: true as const,
        scope: 'user' as const,
        settingsKey: 'model.reasoningEffort' as const,
      })),
      persistModelReasoningPreference: vi.fn(),
      seedReasoningDefault: vi.fn(),
      setSessionReasoningSelection: vi.fn(),
    };

    expect(
      await commitSessionReasoningPersistence({
        session,
        selected: 'high',
        meta: { [PERSIST_REASONING_SELECTION_META_KEY]: true },
        tierSelected: true,
      }),
    ).toEqual({
      persisted: true,
      _meta: {
        [REASONING_SELECTION_PERSISTED_META_KEY]: true,
        [REASONING_SELECTION_PERSISTED_SCOPE_META_KEY]: 'user',
        [REASONING_SELECTION_PERSISTED_KEY_META_KEY]: 'model.reasoningEffort',
      },
    });
    expect(session.setSessionReasoningSelection).toHaveBeenCalledWith('high');
  });
});
