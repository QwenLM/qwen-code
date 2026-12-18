// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  activeGoalSnapshot,
  clickSubmit,
  flush,
  mockConnection,
  mockSessionActions,
  mockStore,
  mockWorkspace,
  renderApp,
  secondarySettingsReload,
  settingsReload,
  settingsSetValue,
  settingsUnsetValue,
  testState,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';

function makeCompactionSetting(
  values: DaemonSettingDescriptor['values'],
): DaemonSettingDescriptor {
  return {
    key: 'compactionModel',
    type: 'string',
    label: 'Compaction Model',
    category: 'Model',
    requiresRestart: false,
    default: '',
    writableScopes: ['workspace', 'user'],
    values,
  };
}

describe('App compactionModel settings and /model --compaction', () => {
  it('opens the compaction model picker for /model --compaction without switching the main model', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockConnection.models = [
      { id: 'qwen-plus(openai)', baseModelId: 'qwen-plus', authType: 'openai' },
      {
        id: 'runtime-model(openai)',
        baseModelId: 'runtime-model',
        authType: 'openai',
        isRuntime: true,
      },
    ];
    testState.settings = [makeCompactionSetting({ effective: '' })];

    const { container } = renderApp();
    await flush();

    testState.prompt = '/model --compaction';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker?.getAttribute('data-mode')).toBe('compaction');
    expect(picker?.getAttribute('data-current-model-id')).toBe('');
    const offered = JSON.parse(picker?.getAttribute('data-models') ?? '[]') as {
      id: string;
    }[];
    expect(offered.map((m) => m.id)).toEqual(['', 'qwen-plus(openai)']);

    await act(async () => {
      picker?.click();
      await Promise.resolve();
    });
    await flush();

    expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
      '/model --compaction qwen-plus(openai) --project',
      expect.objectContaining({
        suppressInputHistory: true,
      }),
    );
    expect(settingsReload).toHaveBeenCalled();
  });

  it('forwards parameterized /model --compaction invocations to ACP instead of setModel', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };

    const { container } = renderApp();
    await flush();

    for (const command of [
      '/model --compaction openai:qwen-plus',
      '/model --compaction clear',
      '/model --global --compaction qwen-plus',
    ]) {
      mockSessionActions.sendPrompt.mockClear();
      mockSessionActions.setModel.mockClear();
      testState.prompt = command;
      await clickSubmit(container);
      await flush();

      expect(mockSessionActions.setModel).not.toHaveBeenCalled();
      expect(mockSessionActions.sendPrompt).toHaveBeenCalledWith(
        command,
        expect.objectContaining({
          submittedPrompt: command,
        }),
      );
    }
  });

  it('blocks /model --compaction with a notice when workspace context is unavailable', async () => {
    mockConnection.sessionContext = { kind: 'standalone' } as never;

    const { container } = renderApp();
    await flush();

    testState.prompt = '/model --compaction';
    await clickSubmit(container);
    await flush();

    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('clears compactionModel in-place via REST unset without closing Settings when Use main model is selected in user scope', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockConnection.models = [
      { id: 'qwen-plus(openai)', baseModelId: 'qwen-plus', authType: 'openai' },
    ];
    testState.settings = [
      makeCompactionSetting({
        effective: 'openai:qwen-plus',
        user: 'openai:qwen-plus',
      }),
    ];

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    // Workspace scope omits "Use main model" while user scope has a compactionModel.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-compactionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const wsOffered = JSON.parse(
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.getAttribute('data-models') ?? '[]',
    ) as { id: string }[];
    expect(wsOffered.map((m) => m.id)).toEqual(['qwen-plus(openai)']);

    // Reopen in user scope: "Use main model" is offered first and unsets via REST.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-compactionModel-user"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const userPicker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(userPicker?.getAttribute('data-current-model-id')).toBe(
      'qwen-plus(openai)',
    );
    const userOffered = JSON.parse(
      userPicker?.getAttribute('data-models') ?? '[]',
    ) as { id: string }[];
    expect(userOffered[0]?.id).toBe('');

    settingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select-force"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(settingsUnsetValue).toHaveBeenCalledWith('user', 'compactionModel');
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(settingsReload).toHaveBeenCalledOnce();
  });

  it('saves fastModel and compactionModel from Settings in-place even while streaming or when a Goal is active', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockConnection.models = [
      { id: 'qwen-plus(openai)', baseModelId: 'qwen-plus', authType: 'openai' },
    ];
    testState.streamingState = 'responding';
    mockConnection.goalState = activeGoalSnapshot('Keep running');
    settingsSetValue.mockResolvedValueOnce({
      key: 'fastModel',
      scope: 'workspace',
      value: 'fast-model-x',
      requiresRestart: true,
    });

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
    expect(mockStore.dispatch).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'status',
        }),
      ]),
    );

    settingsSetValue.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-compactionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'compactionModel',
      'qwen-plus(openai)',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="inline-panel"]'),
    ).not.toBeNull();
  });

  it('writes and unsets compactionModel on a selected secondary workspace without sending chat prompts', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_qualified_rest_core'],
      workspaces: [
        { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
        {
          id: 'secondary',
          cwd: '/work/secondary',
          primary: false,
          trusted: true,
        },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.settings = [makeCompactionSetting({ effective: '' })];
    testState.settingsByWorkspace['/work/secondary'] = [
      makeCompactionSetting({
        effective: 'secondary-only(openai)',
        workspace: 'secondary-only(openai)',
      }),
    ];
    testState.providersByWorkspace['/work/secondary'] = [
      {
        authType: 'openai',
        models: [{ modelId: 'secondary-only(openai)' }],
      } as unknown as (typeof testState.providers)[number],
    ];

    const secondarySet = vi.fn().mockResolvedValue({ requiresRestart: false });
    const secondaryUnset = vi
      .fn()
      .mockResolvedValue({ requiresRestart: false });
    const baseWorkspaceByCwd =
      mockWorkspace.client.workspaceByCwd.getMockImplementation();
    mockWorkspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
      ...(baseWorkspaceByCwd ? baseWorkspaceByCwd(cwd) : {}),
      setWorkspaceSetting:
        cwd === '/work/secondary'
          ? secondarySet
          : vi.fn().mockResolvedValue({ requiresRestart: false }),
      unsetWorkspaceSetting:
        cwd === '/work/secondary'
          ? secondaryUnset
          : vi.fn().mockResolvedValue({ requiresRestart: false }),
    }));

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    // 1) Selecting a model writes to the secondary workspace directly.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-compactionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker?.getAttribute('data-current-model-id')).toBe(
      'secondary-only(openai)',
    );
    await act(async () => {
      picker?.click();
      await Promise.resolve();
    });
    await flush();

    expect(secondarySet).toHaveBeenCalledWith(
      'workspace',
      'compactionModel',
      'secondary-only(openai)',
    );
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();

    // 2) Selecting "Use main model" unsets compactionModel on the secondary workspace.
    secondarySettingsReload.mockClear();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-compactionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="model-select-force"]')
        ?.click();
      await Promise.resolve();
    });
    await flush();

    expect(secondaryUnset).toHaveBeenCalledWith('workspace', 'compactionModel');
    expect(secondarySettingsReload).toHaveBeenCalledTimes(1);
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('closes a settings-launched compaction picker when setting:compaction-model is excluded', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    testState.settings = [makeCompactionSetting({ effective: '' })];

    const { container, rerender } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-compactionModel-workspace"]',
        )
        ?.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="model-select"]'),
    ).not.toBeNull();

    rerender({
      settings: { excludeItems: ['setting:compaction-model'] },
    });
    await flush();

    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('falls back to loaded providers when opening compaction picker from Settings with no active session models', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'standalone' } as never;
    mockConnection.models = [];
    testState.settings = [makeCompactionSetting({ effective: '' })];
    testState.providers = [
      {
        authType: 'openai',
        models: [{ modelId: 'provider-compact(openai)', name: 'Compact' }],
      } as unknown as (typeof testState.providers)[number],
    ];

    const { container } = renderApp({ sidebar: { enabled: true } });
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )
        ?.click();
      await Promise.resolve();
    });
    await flush();

    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="open-compactionModel-workspace"]',
    );
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn!.click();
      await Promise.resolve();
    });
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker).not.toBeNull();
    const offered = JSON.parse(picker!.getAttribute('data-models') ?? '[]') as {
      id: string;
    }[];
    expect(offered.map((m) => m.id)).toEqual(['', 'provider-compact(openai)']);

    await act(async () => {
      picker?.click();
      await Promise.resolve();
    });
    await flush();

    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'compactionModel',
      'provider-compact(openai)',
    );
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
});
