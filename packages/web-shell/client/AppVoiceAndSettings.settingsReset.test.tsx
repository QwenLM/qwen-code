// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  settingsReload,
  settingsUnsetValue,
  qualifiedUnsetWorkspaceSetting,
  renderApp,
  flush,
  clickSubmit,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';

async function openSettings(container: HTMLElement): Promise<void> {
  testState.prompt = '/settings';
  await clickSubmit(container);
  await flush();
}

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

  it('applies an auto user-scope language reset to the interface, host opinion, and slash commands', async () => {
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const languageSpy = vi
      .spyOn(window.navigator, 'language', 'get')
      .mockReturnValue('zh-CN');
    const { container } = renderApp({ onLanguageChange, onLanguageResolved });
    await flush();
    await openSettings(container);
    mockSessionActions.refreshCommands.mockClear();

    const reset = testState.latestSettingsOnSettingReset;
    expect(reset).toBeTypeOf('function');
    await act(async () => {
      reset!('general.language', 'user', 'auto');
      await Promise.resolve();
    });
    await flush();

    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');
    expect(onLanguageChange).toHaveBeenCalledWith('zh-CN');
    expect(mockSessionActions.refreshCommands).toHaveBeenCalled();
    languageSpy.mockRestore();
  });

  it('updates host language opinion on a user reset even when the host owns the language prop', async () => {
    const onLanguageChange = vi.fn();
    const { container } = renderApp({
      language: 'en',
      onLanguageChange,
    });
    await flush();
    await openSettings(container);

    const reset = testState.latestSettingsOnSettingReset;
    await act(async () => {
      reset!('general.language', 'user', 'zh');
      await Promise.resolve();
    });
    await flush();

    expect(onLanguageChange).toHaveBeenCalledWith('zh-CN');
  });

  it('keeps an active workspace language reset settings-owned and refreshes commands', async () => {
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const { container } = renderApp({ onLanguageChange, onLanguageResolved });
    await flush();
    await openSettings(container);
    mockSessionActions.refreshCommands.mockClear();

    const reset = testState.latestSettingsOnSettingReset;
    await act(async () => {
      reset!('general.language', 'workspace', 'zh');
      await Promise.resolve();
    });
    await flush();

    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');
    expect(onLanguageChange).not.toHaveBeenCalled();
    expect(mockSessionActions.refreshCommands).toHaveBeenCalled();
  });

  it('applies theme resets with the right owner: user updates host opinion while an active workspace reset stays settings-owned', async () => {
    const onThemeChange = vi.fn();
    const onThemeResolved = vi.fn();
    const { container } = renderApp({ onThemeChange, onThemeResolved });
    await flush();
    await openSettings(container);

    const reset = testState.latestSettingsOnSettingReset;
    await act(async () => {
      reset!('ui.theme', 'user', 'Qwen Light');
      await Promise.resolve();
    });
    expect(onThemeChange).toHaveBeenCalledWith('light');

    onThemeChange.mockClear();
    onThemeResolved.mockClear();
    await act(async () => {
      reset!('ui.theme', 'workspace', 'Qwen Light');
      await Promise.resolve();
    });
    expect(onThemeResolved).toHaveBeenCalledWith('light');
    expect(onThemeChange).not.toHaveBeenCalled();
  });

  it('does not disturb the active interface for a secondary workspace workspace-scope reset, but applies user resets after refreshing active settings', async () => {
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockWorkspace.workspaceCwd = '/work/primary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_qualified_rest_core'],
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
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const onThemeChange = vi.fn();
    const onThemeResolved = vi.fn();
    const { container } = renderApp({
      onLanguageChange,
      onLanguageResolved,
      onThemeChange,
      onThemeResolved,
    });
    await flush();
    await openSettings(container);

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    const reset = testState.latestSettingsOnSettingReset;
    mockSessionActions.refreshCommands.mockClear();
    await act(async () => {
      reset!('general.language', 'workspace', 'zh');
      reset!('ui.theme', 'workspace', 'Qwen Light');
      await Promise.resolve();
    });
    await flush();
    expect(onLanguageResolved).not.toHaveBeenCalled();
    expect(onLanguageChange).not.toHaveBeenCalled();
    expect(onThemeChange).not.toHaveBeenCalled();
    expect(onThemeResolved).not.toHaveBeenCalled();
    expect(mockSessionActions.refreshCommands).not.toHaveBeenCalled();

    settingsReload.mockClear();
    settingsReload.mockResolvedValue({
      v: 1,
      settings: [{ key: 'ui.theme', values: { effective: 'Qwen Light' } }],
    });
    await act(async () => {
      reset!('ui.theme', 'user', 'Qwen Dark');
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(settingsReload).toHaveBeenCalled();
    expect(onThemeChange).toHaveBeenCalledWith('light');
    expect(onThemeChange).not.toHaveBeenCalledWith('dark');

    settingsReload.mockClear();
    settingsReload.mockResolvedValue({
      v: 1,
      settings: [{ key: 'general.language', values: { effective: 'zh' } }],
    });
    onLanguageResolved.mockClear();
    onLanguageChange.mockClear();
    mockSessionActions.refreshCommands.mockClear();
    await act(async () => {
      reset!('general.language', 'user', 'en');
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(settingsReload).toHaveBeenCalled();
    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');
    expect(onLanguageChange).toHaveBeenCalledWith('zh-CN');
    expect(onLanguageChange).not.toHaveBeenCalledWith('en');
    expect(mockSessionActions.refreshCommands).toHaveBeenCalled();

    settingsReload.mockRejectedValueOnce(new Error('reload failed'));
    onThemeChange.mockClear();
    await act(async () => {
      reset!('ui.theme', 'user', 'Qwen Light');
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(onThemeChange).not.toHaveBeenCalled();
  });

  it('derives the host opinion from the user-level default on secondary user resets', async () => {
    mockConnection.workspaceCwd = '/work/primary';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/work/primary' };
    mockWorkspace.workspaceCwd = '/work/primary';
    mockWorkspace.capabilities = {
      workspaceCwd: '/work/primary',
      features: ['workspace_settings', 'workspace_qualified_rest_core'],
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
    const languageSpy = vi
      .spyOn(window.navigator, 'language', 'get')
      .mockReturnValue('en-US');
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const onThemeChange = vi.fn();
    const onThemeResolved = vi.fn();
    const { container } = renderApp({
      onLanguageChange,
      onLanguageResolved,
      onThemeChange,
      onThemeResolved,
    });
    await flush();
    await openSettings(container);

    const workspaceSelect =
      testState.latestSettingsWorkspaceControl as ReactElement<{
        value: string;
        onValueChange: (cwd: string) => void;
      }>;
    act(() => workspaceSelect.props.onValueChange('/work/secondary'));
    await flush();

    const reset = testState.latestSettingsOnSettingReset;
    settingsReload.mockClear();
    settingsReload.mockResolvedValue({
      v: 1,
      settings: [
        {
          key: 'general.language',
          type: 'enum',
          label: 'Language: UI',
          category: 'General',
          requiresRestart: true,
          default: 'auto',
          values: { effective: 'zh', workspace: 'zh' },
        },
      ],
    });
    await act(async () => {
      reset!('general.language', 'user', 'zh');
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(onLanguageChange).toHaveBeenCalledWith('en');
    expect(onLanguageChange).not.toHaveBeenCalledWith('zh-CN');
    expect(onLanguageResolved).toHaveBeenCalledWith('zh-CN');

    settingsReload.mockClear();
    settingsReload.mockResolvedValue({
      v: 1,
      settings: [
        {
          key: 'ui.theme',
          type: 'string',
          label: 'Theme',
          category: 'UI',
          requiresRestart: false,
          default: 'Qwen Dark',
          values: { effective: 'Qwen Light', workspace: 'Qwen Light' },
        },
      ],
    });
    await act(async () => {
      reset!('ui.theme', 'user', 'Qwen Light');
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(onThemeChange).toHaveBeenCalledWith('dark');
    expect(onThemeResolved).toHaveBeenCalledWith('light');
    languageSpy.mockRestore();
  });

  it('suppresses reset effects when the captured owner snapshot is stale', async () => {
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const { container } = renderApp({ onLanguageChange, onLanguageResolved });
    await flush();
    await openSettings(container);
    mockSessionActions.refreshCommands.mockClear();

    const reset = testState.latestSettingsOnSettingReset;
    await act(async () => {
      reset!('general.language', 'user', 'zh', undefined, {
        isCurrent: () => false,
      });
      await Promise.resolve();
    });
    await flush();

    expect(onLanguageChange).not.toHaveBeenCalled();
    expect(onLanguageResolved).not.toHaveBeenCalled();
    expect(mockSessionActions.refreshCommands).not.toHaveBeenCalled();
  });

  it('leaves host-owned appearance untouched by workspace-scope resets', async () => {
    const onLanguageChange = vi.fn();
    const onLanguageResolved = vi.fn();
    const onThemeChange = vi.fn();
    const onThemeResolved = vi.fn();
    const { container } = renderApp({
      language: 'en',
      theme: 'dark',
      onLanguageChange,
      onLanguageResolved,
      onThemeChange,
      onThemeResolved,
    });
    await flush();
    await openSettings(container);
    onLanguageChange.mockClear();
    onLanguageResolved.mockClear();
    onThemeChange.mockClear();
    onThemeResolved.mockClear();

    const reset = testState.latestSettingsOnSettingReset;
    await act(async () => {
      reset!('general.language', 'workspace', 'zh');
      reset!('ui.theme', 'workspace', 'Qwen Light');
      await Promise.resolve();
    });
    await flush();

    expect(onLanguageChange).not.toHaveBeenCalled();
    expect(onLanguageResolved).not.toHaveBeenCalled();
    expect(onThemeChange).not.toHaveBeenCalled();
    expect(onThemeResolved).not.toHaveBeenCalled();
  });
});
