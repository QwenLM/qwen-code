// @vitest-environment jsdom
import {
  mockConnection,
  mockWorkspace,
  testState,
  settingsUnsetValue,
  qualifiedUnsetWorkspaceSetting,
  renderApp,
  flush,
  clickSubmit,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

describe('App settings reset routing', () => {
  it('routes secondary workspace voiceModel and imageModel resets to the qualified workspace client and user resets to primary', async () => {
    mockConnection.workspaceCwd = '/work/secondary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: [
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
        'workspace_settings',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: '/work/primary',
          primary: true,
          trusted: true,
        },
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

    const unset = testState.latestSettingsState?.unsetValue;
    expect(unset).toBeTypeOf('function');

    await act(async () => {
      await unset!('workspace', 'voiceModel');
    });
    expect(qualifiedUnsetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'voiceModel',
    );
    expect(settingsUnsetValue).not.toHaveBeenCalled();

    qualifiedUnsetWorkspaceSetting.mockClear();
    await act(async () => {
      await unset!('workspace', 'imageModel');
    });
    expect(qualifiedUnsetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      'imageModel',
    );
    expect(settingsUnsetValue).not.toHaveBeenCalled();

    qualifiedUnsetWorkspaceSetting.mockClear();
    await act(async () => {
      await unset!('user', 'voiceModel');
      await unset!('user', 'imageModel');
    });
    expect(settingsUnsetValue).toHaveBeenCalledWith('user', 'voiceModel');
    expect(settingsUnsetValue).toHaveBeenCalledWith('user', 'imageModel');
    expect(qualifiedUnsetWorkspaceSetting).not.toHaveBeenCalled();
  });
});
