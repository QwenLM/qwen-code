/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { AvailableModel } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { modelCommand } from './modelCommand.js';
import { createMockCommandContext } from '../../test-utils/mockCommandContext.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { buildAcpModelOptions } from '../../utils/acpModelUtils.js';

function createScopedSettings(initial: {
  user?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
  isTrusted?: boolean;
}) {
  const user = { settings: { ...(initial.user ?? {}) }, originalSettings: {} };
  const workspace = {
    settings: { ...(initial.workspace ?? {}) },
    originalSettings: {},
  };
  const recompute = () => ({
    ...user.settings,
    ...(initial.isTrusted === false ? {} : workspace.settings),
  });
  const merged: Record<string, unknown> = recompute();
  const settings = {
    merged,
    user,
    workspace,
    system: { settings: {}, originalSettings: {} },
    systemDefaults: { settings: {}, originalSettings: {} },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.Workspace ? workspace : user,
    recomputeMerged: vi.fn(),
    isTrusted: initial.isTrusted ?? true,
    setValue: vi.fn((scope: SettingScope, key: string, value: unknown) => {
      const target =
        scope === SettingScope.Workspace ? workspace.settings : user.settings;
      if (value === undefined) {
        delete target[key];
      } else {
        target[key] = value;
      }
      for (const k of Object.keys(merged)) delete merged[k];
      Object.assign(merged, recompute());
    }),
  };
  return settings as unknown as Partial<LoadedSettings> & {
    setValue: ReturnType<typeof vi.fn>;
    merged: Record<string, unknown>;
  };
}

describe('modelCommand --compaction ACP support', () => {
  const models: AvailableModel[] = [
    {
      id: 'shared',
      label: 'First',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://first.example/v1',
      registryBaseUrl: 'https://first.example/v1',
    },
    {
      id: 'shared',
      label: 'Second',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://second.example/v1',
      registryBaseUrl: 'https://second.example/v1',
    },
    {
      id: 'solo-compact',
      label: 'Solo Compact',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://solo.example/v1',
      registryBaseUrl: 'https://solo.example/v1',
    },
    {
      id: 'vision-only-model',
      label: 'Vision Only',
      authType: AuthType.USE_OPENAI,
      visionOnly: true,
    },
  ];
  const acpOptions = buildAcpModelOptions(models);
  const secondRouteId = acpOptions.find(
    (option) => option.model.registryBaseUrl === 'https://second.example/v1',
  )!.modelId;
  const soloOptionId = acpOptions.find(
    (option) => option.model.id === 'solo-compact',
  )!.modelId;

  function makeContext(
    args: string,
    settings: Partial<LoadedSettings>,
    setCompactionModel = vi.fn(),
  ) {
    const context = createMockCommandContext({
      executionMode: 'acp',
      invocation: { raw: `/model ${args}`, name: 'model', args },
      services: {
        config: {
          getContentGeneratorConfig: vi.fn().mockReturnValue({
            model: 'gpt-4',
            authType: AuthType.USE_OPENAI,
          }),
          getAllConfiguredModels: vi.fn().mockReturnValue(models),
          getAvailableModelsForAuthType: vi.fn().mockReturnValue(models),
          setCompactionModel,
        },
      },
    });
    // Preserve the live settings object rather than letting
    // createMockCommandContext deep-clone its `merged` snapshot.
    context.services.settings = settings as LoadedSettings;
    return context;
  }

  it('resolves an opaque ACP route ID for --compaction and preserves its endpoint pin', async () => {
    const settings = createScopedSettings({});
    const setCompactionModel = vi.fn();
    const result = await modelCommand.action!(
      makeContext(
        `--compaction ${secondRouteId} --project`,
        settings,
        setCompactionModel,
      ),
      `--compaction ${secondRouteId} --project`,
    );

    const expectedPin = 'openai:shared\0https://second.example/v1';
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'compactionModel',
      expectedPin,
    );
    expect(setCompactionModel).toHaveBeenCalledWith(expectedPin);
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
  });

  it('resolves a legacy ACP modelId(authType) option for --compaction', async () => {
    expect(soloOptionId).toBe('solo-compact(openai)');
    const settings = createScopedSettings({});
    const setCompactionModel = vi.fn();
    const result = await modelCommand.action!(
      makeContext(
        `--compaction ${soloOptionId} --global`,
        settings,
        setCompactionModel,
      ),
      `--compaction ${soloOptionId} --global`,
    );

    const expectedPin = 'openai:solo-compact\0https://solo.example/v1';
    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.User,
      'compactionModel',
      expectedPin,
    );
    expect(setCompactionModel).toHaveBeenCalledWith(expectedPin);
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
  });

  it.each(['qwen-route:v1:missing', 'vision-only-model(openai)'])(
    'rejects unavailable ACP compaction option %s without mutating config or settings',
    async (badOption) => {
      const settings = createScopedSettings({});
      const setCompactionModel = vi.fn();
      const result = await modelCommand.action!(
        makeContext(`--compaction ${badOption}`, settings, setCompactionModel),
        `--compaction ${badOption}`,
      );

      expect(result).toMatchObject({
        type: 'message',
        messageType: 'error',
      });
      expect(settings.setValue).not.toHaveBeenCalled();
      expect(setCompactionModel).not.toHaveBeenCalled();
    },
  );

  it('syncs runtime compactionModel to the remaining user-scope value when clearing a workspace override', async () => {
    const settings = createScopedSettings({
      user: { compactionModel: 'openai:user-compact' },
      workspace: { compactionModel: 'openai:workspace-compact' },
    });
    const setCompactionModel = vi.fn();
    const result = await modelCommand.action!(
      makeContext('--compaction clear --project', settings, setCompactionModel),
      '--compaction clear --project',
    );

    expect(settings.setValue).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'compactionModel',
      undefined,
    );
    expect(setCompactionModel).toHaveBeenCalledWith('openai:user-compact');
    expect(result).toMatchObject({
      type: 'message',
      messageType: 'info',
    });
  });

  it('syncs runtime compactionModel to undefined when clearing leaves no effective override', async () => {
    const settings = createScopedSettings({
      workspace: { compactionModel: 'openai:workspace-compact' },
    });
    const setCompactionModel = vi.fn();
    await modelCommand.action!(
      makeContext('--compaction clear --project', settings, setCompactionModel),
      '--compaction clear --project',
    );

    expect(setCompactionModel).toHaveBeenCalledWith(undefined);
  });
});
