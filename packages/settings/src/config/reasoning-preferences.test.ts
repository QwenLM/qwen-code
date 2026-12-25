/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyScopedWritesWithRollback,
  persistLegacyGlobalReasoningSelection,
  planModelReasoningPreferenceWrites,
} from './reasoning-preferences.js';
import {
  LoadedSettings,
  SettingScope,
  type Settings,
  type SettingsFile,
} from './settings.js';

const MODEL_KEY = 'openai/model-a#route-a';
const reasoningPath = ['model', 'preferences', MODEL_KEY, 'reasoning'] as const;
const effortPath = [...reasoningPath, 'effort'] as const;
const enabledPath = [...reasoningPath, 'enabled'] as const;

type ModelSettings = {
  model?: {
    reasoningEffort?: string;
    preferences?: Record<
      string,
      {
        reasoning?: { enabled?: boolean; effort?: string };
        contextWindow?: number;
      }
    >;
    generationConfig?: Record<string, unknown>;
  };
  [key: string]: unknown;
};

function makeLoaded({
  isTrusted = true,
  system = {},
  systemDefaults = {},
  user = {},
  workspace = {},
}: {
  isTrusted?: boolean;
  system?: ModelSettings;
  systemDefaults?: ModelSettings;
  user?: ModelSettings;
  workspace?: ModelSettings;
}): LoadedSettings {
  const file = (settings: ModelSettings): SettingsFile => ({
    path: '',
    settings: settings as unknown as Settings,
    originalSettings: settings as unknown as Settings,
  });
  const scopes = {
    [SettingScope.System]: system,
    [SettingScope.SystemDefaults]: systemDefaults,
    [SettingScope.User]: user,
    [SettingScope.Workspace]: workspace,
  };
  const merged = {
    model: {
      ...user.model,
      ...workspace.model,
      preferences: {
        ...user.model?.preferences,
        ...workspace.model?.preferences,
      },
    },
  };
  return {
    isTrusted,
    system: file(system),
    systemDefaults: file(systemDefaults),
    user: file(user),
    workspace: file(workspace),
    merged,
    forScope: (scope: SettingScope) => file(scopes[scope]),
  } as unknown as LoadedSettings;
}

const tempDirs: string[] = [];

function makeFile(
  filePath: string,
  settings: Record<string, unknown>,
  originalSettings: Record<string, unknown> = settings,
): SettingsFile {
  return {
    path: filePath,
    settings: settings as Settings,
    originalSettings: originalSettings as Settings,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('reasoning preference planning', () => {
  it('plans enabled:true for a tier selection when system defaults disable thinking', () => {
    const settings = makeLoaded({
      systemDefaults: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'high',
      undefined,
      false,
    );

    expect(plan.scope).toBe('user');
    expect(plan.writes).toContainEqual({
      scope: SettingScope.User,
      key: effortPath,
      value: 'high',
      previous: undefined,
    });
    expect(plan.writes).toContainEqual({
      scope: SettingScope.User,
      key: enabledPath,
      value: true,
      previous: undefined,
    });
  });

  it('keeps toggle-only default enabling thinking when system defaults disable it', () => {
    const settings = makeLoaded({
      systemDefaults: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'default',
      undefined,
      true,
    );

    expect(plan).toEqual({
      scope: 'user',
      writes: [
        {
          scope: SettingScope.User,
          key: enabledPath,
          value: true,
          previous: undefined,
        },
      ],
    });
  });

  it('clears enabled flags across writable scopes for a toggle-only default', () => {
    const settings = makeLoaded({
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false } },
          },
        },
      },
      workspace: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'default',
      undefined,
      true,
    );

    expect(plan.scope).toBe('workspace');
    expect(plan.writes).toEqual([
      {
        scope: SettingScope.Workspace,
        key: enabledPath,
        value: undefined,
        previous: false,
      },
      {
        scope: SettingScope.User,
        key: enabledPath,
        value: undefined,
        previous: false,
      },
    ]);
  });

  it('clears tiered reasoning only from writable scopes on default', () => {
    const settings = makeLoaded({
      systemDefaults: {
        model: {
          preferences: {
            [MODEL_KEY]: {
              reasoning: { enabled: false, effort: 'low' },
            },
          },
        },
      },
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: {
              reasoning: { effort: 'high' },
              contextWindow: 1000,
            },
          },
        },
      },
      workspace: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'low' } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'default',
      undefined,
      false,
    );

    expect(plan.scope).toBe('workspace');
    expect(plan.writes).toEqual([
      {
        scope: SettingScope.Workspace,
        key: reasoningPath,
        value: undefined,
        previous: { effort: 'low' },
      },
      {
        scope: SettingScope.User,
        key: reasoningPath,
        value: undefined,
        previous: { effort: 'high' },
      },
    ]);
  });

  it('reports the written user scope for a toggle-only default even when modelProviders lives in workspace', () => {
    const settings = makeLoaded({
      workspace: { modelProviders: {} },
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'default',
      undefined,
      true,
    );

    expect(plan.scope).toBe('user');
    expect(plan.writes).toEqual([
      {
        scope: SettingScope.User,
        key: enabledPath,
        value: undefined,
        previous: false,
      },
    ]);
  });

  it('reports the written user scope for a tiered default even when modelProviders lives in workspace', () => {
    const settings = makeLoaded({
      workspace: { modelProviders: {} },
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'high' } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'default',
      undefined,
      false,
    );

    expect(plan.scope).toBe('user');
    expect(plan.writes).toEqual([
      {
        scope: SettingScope.User,
        key: reasoningPath,
        value: undefined,
        previous: { effort: 'high' },
      },
    ]);
  });

  it('writes none to the scope that owns reasoning.enabled', () => {
    const settings = makeLoaded({
      workspace: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: true, effort: 'high' } },
          },
        },
      },
    });

    const plan = planModelReasoningPreferenceWrites(
      settings,
      MODEL_KEY,
      'none',
      undefined,
      false,
    );

    expect(plan).toEqual({
      scope: 'workspace',
      writes: [
        {
          scope: SettingScope.Workspace,
          key: enabledPath,
          value: false,
          previous: true,
        },
      ],
    });
  });
});

describe('reasoning preference rollback', () => {
  it('rolls back env placeholders from raw original settings instead of resolved values', () => {
    const previousEffort = process.env['MY_EFFORT'];
    process.env['MY_EFFORT'] = 'low';
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-reasoning-pref-'));
      tempDirs.push(dir);
      const userPath = path.join(dir, 'user-settings.json');
      const workspacePath = path.join(dir, 'workspace-settings.json');
      const rawUser = {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: '${MY_EFFORT}' } },
          },
        },
      };
      const resolvedUser = {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'low' } },
          },
        },
      };
      const workspaceSettings = {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false } },
          },
        },
      };
      writeFileSync(userPath, JSON.stringify(rawUser, null, 2));
      writeFileSync(workspacePath, JSON.stringify(workspaceSettings, null, 2));
      const settings = new LoadedSettings(
        makeFile(path.join(dir, 'system.json'), {}, {}),
        makeFile(path.join(dir, 'system-defaults.json'), {}, {}),
        makeFile(userPath, resolvedUser, rawUser),
        makeFile(workspacePath, workspaceSettings, workspaceSettings),
        true,
        new Set(),
      );
      const originalSetValue = settings.setValue.bind(settings);
      vi.spyOn(settings, 'setValue').mockImplementation(
        (scope, key, value, assertCanCommit, opts) => {
          if (scope === SettingScope.Workspace) {
            throw new Error('workspace write failed');
          }
          originalSetValue(scope, key, value, assertCanCommit, opts);
        },
      );

      const plan = planModelReasoningPreferenceWrites(
        settings,
        MODEL_KEY,
        'high',
        undefined,
        false,
      );

      expect(() =>
        applyScopedWritesWithRollback(settings, plan.writes),
      ).toThrow('workspace write failed');
      expect(readFileSync(userPath, 'utf8')).toContain('${MY_EFFORT}');
      expect(
        settings.merged.model?.preferences?.[MODEL_KEY]?.reasoning?.effort,
      ).toBe('low');
    } finally {
      if (previousEffort === undefined) {
        delete process.env['MY_EFFORT'];
      } else {
        process.env['MY_EFFORT'] = previousEffort;
      }
    }
  });

  it('rolls back the legacy global key from raw original settings', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-reasoning-pref-'));
    tempDirs.push(dir);
    const userPath = path.join(dir, 'user-settings.json');
    const workspacePath = path.join(dir, 'workspace-settings.json');
    const rawUser = {
      modelProviders: { p: { models: [] } },
      model: { reasoningEffort: '${MY_EFFORT}' },
    };
    const resolvedUser = {
      modelProviders: { p: { models: [] } },
      model: { reasoningEffort: 'low' },
    };
    const workspaceSettings = {
      model: { reasoningEffort: 'high' },
    };
    writeFileSync(userPath, JSON.stringify(rawUser, null, 2));
    writeFileSync(workspacePath, JSON.stringify(workspaceSettings, null, 2));
    const settings = new LoadedSettings(
      makeFile(path.join(dir, 'system.json'), {}, {}),
      makeFile(path.join(dir, 'system-defaults.json'), {}, {}),
      makeFile(userPath, resolvedUser, rawUser),
      makeFile(workspacePath, workspaceSettings, workspaceSettings),
      true,
      new Set(),
    );
    const originalSetValue = settings.setValue.bind(settings);
    vi.spyOn(settings, 'setValue').mockImplementation(
      (scope, key, value, assertCanCommit, opts) => {
        if (scope === SettingScope.Workspace) {
          throw new Error('workspace write failed');
        }
        originalSetValue(scope, key, value, assertCanCommit, opts);
      },
    );

    expect(() =>
      persistLegacyGlobalReasoningSelection(settings, 'medium'),
    ).toThrow('workspace write failed');
    expect(readFileSync(userPath, 'utf8')).toContain('${MY_EFFORT}');
  });
});
