/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import { LoadedSettings, SettingScope, type SettingsFile } from './settings.js';
import { saveModelPreference } from './model-preferences.js';

const MODEL_KEY = 'openai/qwen3.8-max#route-a';
const tempDirs: string[] = [];

function createTempSettings(options?: {
  user?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
  system?: Record<string, unknown>;
  trusted?: boolean;
}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-model-pref-'));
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
    makeFile(path.join(dir, 'system-defaults.json'), {}),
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

function createMockConfig(options?: {
  resolvedReasoning?: ContentGeneratorConfig['reasoning'];
  thinkingDisabled?: boolean;
}) {
  const setModelPreferences = vi.fn();
  const generation: {
    reasoning?: false | { effort?: string };
  } = {
    reasoning: options?.thinkingDisabled ? false : undefined,
  };
  const sources: Record<string, unknown> = {};
  const setReasoningEffort = vi.fn((effort: string | undefined) => {
    if (generation.reasoning === false) return;
    generation.reasoning = effort ? { effort } : undefined;
  });
  const getReasoningEffort = vi.fn(() =>
    generation.reasoning ? generation.reasoning.effort : undefined,
  );
  const config = {
    getModelPreferenceKey: vi.fn(() => MODEL_KEY),
    getAuthType: vi.fn(() => 'openai'),
    getModel: vi.fn(() => 'qwen3.8-max'),
    getActiveRuntimeModelSnapshot: vi.fn(() => undefined),
    getResolvedModelConfig: vi.fn(() =>
      options?.resolvedReasoning === undefined
        ? undefined
        : { generationConfig: { reasoning: options.resolvedReasoning } },
    ),
    getCurrentModelRegistryBaseUrl: vi.fn(() => undefined),
    getContentGeneratorConfig: vi.fn(() => generation),
    getContentGeneratorConfigSources: vi.fn(() => sources),
    getModelsConfig: vi.fn(() => ({
      getGenerationConfig: vi.fn(() => generation),
      getGenerationConfigSources: vi.fn(() => sources),
    })),
    setModelPreferences,
    setReasoningEffort,
    getReasoningEffort,
  } as unknown as Config;
  return { config, setModelPreferences, setReasoningEffort, generation };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('saveModelPreference', () => {
  it('skips every write when system policy pins reasoning.enabled=false', () => {
    const { settings, readUser } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false, effort: 'low' } },
          },
        },
      },
      system: {
        model: {
          preferences: { [MODEL_KEY]: { reasoning: { enabled: false } } },
        },
      },
    });
    const { config, setModelPreferences, setReasoningEffort } =
      createMockConfig({ thinkingDisabled: true });
    const setValueSpy = vi.spyOn(settings, 'setValue');

    expect(
      saveModelPreference(config, settings, MODEL_KEY, { effort: 'high' }),
    ).toEqual({
      policyLocked: true,
      applied: false,
    });

    expect(setReasoningEffort).toHaveBeenCalledWith('high');
    expect(setValueSpy).not.toHaveBeenCalled();
    expect(readUser().model.preferences[MODEL_KEY].reasoning).toEqual({
      enabled: false,
      effort: 'low',
    });
    expect(setModelPreferences).not.toHaveBeenCalled();
  });

  it('skips every write when system policy pins reasoning.effort', () => {
    const { settings, readUser } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'low' } },
          },
        },
      },
      system: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'high' } },
          },
        },
      },
    });
    const { config, setModelPreferences } = createMockConfig();
    const setValueSpy = vi.spyOn(settings, 'setValue');

    expect(
      saveModelPreference(config, settings, MODEL_KEY, { effort: 'medium' }),
    ).toEqual({ policyLocked: true, applied: true });

    expect(config.getReasoningEffort()).toBe('medium');
    expect(setValueSpy).not.toHaveBeenCalled();
    expect(readUser().model.preferences[MODEL_KEY].reasoning).toEqual({
      effort: 'low',
    });
    expect(setModelPreferences).not.toHaveBeenCalled();
  });

  it('applies a policy-locked effort live when the user had saved thinking off', () => {
    const { settings } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false, effort: 'low' } },
          },
        },
      },
      system: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'high' } },
          },
        },
      },
    });
    const { config, setModelPreferences } = createMockConfig({
      thinkingDisabled: true,
    });

    expect(
      saveModelPreference(config, settings, MODEL_KEY, { effort: 'high' }),
    ).toEqual({ policyLocked: true, applied: true });

    expect(config.getReasoningEffort()).toBe('high');
    expect(setModelPreferences).not.toHaveBeenCalled();
  });

  it('rolls back earlier scope writes when a later scope write fails', () => {
    const { settings, readUser, readWorkspace } = createTempSettings({
      user: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { enabled: false, effort: 'low' } },
          },
        },
      },
      workspace: {
        model: {
          preferences: {
            [MODEL_KEY]: { reasoning: { effort: 'medium' } },
          },
        },
      },
    });
    const { config, setModelPreferences } = createMockConfig();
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
      saveModelPreference(config, settings, MODEL_KEY, { effort: 'high' }),
    ).toThrow('user settings read-only');
    spy.mockRestore();

    expect(readWorkspace().model.preferences[MODEL_KEY].reasoning).toEqual({
      effort: 'medium',
    });
    expect(readUser().model.preferences[MODEL_KEY].reasoning).toEqual({
      enabled: false,
      effort: 'low',
    });
    expect(setModelPreferences).not.toHaveBeenCalled();
  });

  it('writes explicit enable in the same plan when the model default is disabled', () => {
    const { settings, readUser } = createTempSettings();
    const { config, setModelPreferences } = createMockConfig({
      resolvedReasoning: false,
    });
    const setValueSpy = vi.spyOn(settings, 'setValue');

    saveModelPreference(config, settings, MODEL_KEY, { effort: 'high' });

    expect(setValueSpy).toHaveBeenCalledTimes(2);
    expect(readUser()).toEqual({
      model: {
        preferences: {
          [MODEL_KEY]: { reasoning: { enabled: true, effort: 'high' } },
        },
      },
    });
    expect(setModelPreferences).toHaveBeenCalledTimes(1);
  });
});
