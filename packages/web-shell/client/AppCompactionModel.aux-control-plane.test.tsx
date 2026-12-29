// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  clickSubmit,
  deferred,
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  qualifiedSetWorkspaceSetting,
  qualifiedWorkspaceSettings,
  renderApp,
  settingsSetValue,
  settingsUnsetValue,
  testState,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import { getTranslator } from './i18n';

const t = getTranslator('en');

function makeFastSetting(
  values: DaemonSettingDescriptor['values'],
): DaemonSettingDescriptor {
  return {
    key: 'fastModel',
    type: 'string',
    label: 'Fast Model',
    category: 'Model',
    requiresRestart: false,
    default: '',
    writableScopes: ['workspace', 'user'],
    values,
  };
}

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

describe('App aux model slash command control plane', () => {
  const setupPrimaryWorkspace = () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_qualified_rest_core'],
      workspaces: [
        { id: 'primary', cwd: '/work/primary', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
  };

  it('routes the bare /model --fast picker selection to the active secondary workspace runtime', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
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
    mockConnection.models = [
      { id: 'qwen-plus(openai)', baseModelId: 'qwen-plus', authType: 'openai' },
    ];

    const { container } = renderApp();
    await flush();
    testState.prompt = '/model --fast';
    await clickSubmit(container);
    await flush();
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker?.getAttribute('data-mode')).toBe('fast');
    qualifiedWorkspaceSettings.mockClear();
    await act(async () => {
      picker?.click();
      await Promise.resolve();
    });
    await flush();

    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(qualifiedWorkspaceSettings).toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('shows secondary fast and compaction values and hides primary entries while qualified settings are unresolved', async () => {
    mockWorkspace.workspaceCwd = '/work/primary';
    mockConnection.workspaceCwd = '/work/secondary';
    mockConnection.sessionContext = {
      kind: 'workspace',
      cwd: '/work/secondary',
    };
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
    mockConnection.models = [
      {
        id: 'secondary-fast(openai)',
        baseModelId: 'secondary-fast',
        authType: 'openai',
      },
      {
        id: 'secondary-compact(openai)',
        baseModelId: 'secondary-compact',
        authType: 'openai',
      },
    ];
    testState.settings = [
      makeFastSetting({
        effective: 'openai:primary-fast',
        workspace: 'openai:primary-fast',
      }),
      makeCompactionSetting({
        effective: 'openai:primary-compact',
        workspace: 'openai:primary-compact',
      }),
    ];
    const qualified = deferred<{
      v: 1;
      settings: DaemonSettingDescriptor[];
    }>();
    qualifiedWorkspaceSettings.mockReturnValue(qualified.promise);

    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    expect(
      testState.latestSettingsState?.settings.some(
        (setting) => setting.key === 'fastModel',
      ),
    ).toBe(false);
    expect(
      testState.latestSettingsState?.settings.some(
        (setting) => setting.key === 'compactionModel',
      ),
    ).toBe(false);

    await act(async () => {
      qualified.resolve({
        v: 1,
        settings: [
          makeFastSetting({
            effective: 'openai:secondary-fast',
            workspace: 'openai:secondary-fast',
          }),
          makeCompactionSetting({
            effective: 'openai:secondary-compact',
            workspace: 'openai:secondary-compact',
          }),
        ],
      });
      await Promise.resolve();
    });
    await flush();

    expect(
      testState.latestSettingsState?.settings.find(
        (setting) => setting.key === 'fastModel',
      )?.values.workspace,
    ).toBe('openai:secondary-fast');
    expect(
      testState.latestSettingsState?.settings.find(
        (setting) => setting.key === 'compactionModel',
      )?.values.workspace,
    ).toBe('openai:secondary-compact');
  });

  it('rejects unknown aux model options with model.invalidOption and no writes', async () => {
    setupPrimaryWorkspace();
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    testState.prompt = '/model --fast --bogus';
    await clickSubmit(container);
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'error',
      t('model.invalidOption', { option: '--bogus' }),
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(settingsUnsetValue).not.toHaveBeenCalled();
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="model-select"]')).toBeNull();
  });

  it('writes standalone /model --global --fast to user scope instead of showing workspace unavailable', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockWorkspace.capabilities = {
      features: [],
    } as typeof mockWorkspace.capabilities;
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    testState.prompt = '/model --global --fast qwen-turbo';
    await clickSubmit(container);
    await flush();

    expect(settingsSetValue).toHaveBeenCalledWith(
      'user',
      'fastModel',
      'qwen-turbo',
    );
    expect(onToast).not.toHaveBeenCalledWith(
      'info',
      t('session.workspaceActionUnavailable'),
    );
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });

  it('clears a stale Settings workspace target and scope when a /model aux picker opens', async () => {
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
    const { container } = renderApp();
    await flush();
    testState.prompt = '/settings';
    await clickSubmit(container);
    await flush();

    const openSettingsSecondaryFastPicker = async () => {
      const workspaceSelect =
        testState.latestSettingsWorkspaceControl as ReactElement<{
          onValueChange: (cwd: string) => void;
        }>;
      act(() => workspaceSelect.props.onValueChange('/work/secondary'));
      await flush();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-testid="open-fast-model"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();
    };

    await openSettingsSecondaryFastPicker();
    testState.prompt = '/model --fast';
    await clickSubmit(container);
    await flush();
    let picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker?.getAttribute('data-mode')).toBe('fast');
    await act(async () => {
      picker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(settingsSetValue).toHaveBeenCalledWith(
      'workspace',
      'fastModel',
      'fast-model-x',
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();

    settingsSetValue.mockClear();
    await openSettingsSecondaryFastPicker();
    testState.prompt = '/model --global --fast';
    await clickSubmit(container);
    await flush();
    picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    );
    expect(picker?.getAttribute('data-mode')).toBe('fast');
    await act(async () => {
      picker?.click();
      await Promise.resolve();
    });
    await flush();
    expect(settingsSetValue).toHaveBeenCalledWith(
      'user',
      'fastModel',
      'fast-model-x',
    );
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('shows the workspace-unavailable notice without writing when /model aux commands lack project features', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/space' };
    mockConnection.workspaceCwd = '/work/space';
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    const onToast = vi.fn();
    const { container } = renderApp({ onToast });
    await flush();

    testState.prompt = '/model --fast qwen-turbo';
    await clickSubmit(container);
    await flush();

    expect(onToast).toHaveBeenCalledWith(
      'info',
      t('session.workspaceActionUnavailable'),
    );
    expect(onToast).not.toHaveBeenCalledWith(
      'error',
      t('session.workspaceActionUnavailable'),
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(settingsUnsetValue).not.toHaveBeenCalled();
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
    expect(mockSessionActions.setModel).not.toHaveBeenCalled();
    expect(mockSessionActions.sendPrompt).not.toHaveBeenCalled();
  });
});
