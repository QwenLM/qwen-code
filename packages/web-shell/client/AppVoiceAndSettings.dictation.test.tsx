// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { describe, it, expect } from 'vitest';
import {
  armVoiceWorkspacePicker,
  clickSubmit,
  flush,
  renderApp,
  testState,
  voiceSetting,
  mockWorkspace,
  settingsSetValue,
  qualifiedWorkspaceSettings,
  qualifiedSetWorkspaceSetting,
  qualifiedUnsetWorkspaceSetting,
} from './test/app-fixture';

const key = 'general.voice.enabled';
const settings = [
  voiceSetting('qwen3-asr-flash'),
  {
    ...voiceSetting(''),
    key,
    type: 'boolean' as const,
    writableScopes: ['workspace', 'user'] as const,
    values: { effective: false },
  },
];

async function openSettings() {
  const { container } = renderApp();
  await flush();
  testState.prompt = '/settings';
  await clickSubmit(container);
  await flush();
  return container;
}

describe('dictation settings and composer revisions without an event echo', () => {
  it('refreshes the active qualified composer after save and reset, but not on failure', async () => {
    armVoiceWorkspacePicker();
    qualifiedWorkspaceSettings.mockResolvedValue({
      v: 1,
      settings: [settings[0]],
      dictationSettings: [settings[1]],
    });
    await openSettings();
    const state = testState.latestSettingsState!;
    expect(state.settings).toContainEqual(expect.objectContaining({ key }));
    await expect(state.setValue('user', key, true)).rejects.toThrow();
    await expect(state.unsetValue!('user', key)).rejects.toThrow();
    await act(async () => {
      await state.setValue('workspace', key, true);
    });
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      key,
      true,
    );
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 0,
      workspace: 1,
    });
    qualifiedSetWorkspaceSetting.mockRejectedValueOnce(new Error('denied'));
    await act(async () => {
      await expect(state.setValue('workspace', key, false)).rejects.toThrow(
        'denied',
      );
    });
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 0,
      workspace: 1,
    });
    await act(async () => {
      await state.unsetValue!('workspace', key);
    });
    expect(qualifiedUnsetWorkspaceSetting).toHaveBeenCalledWith(
      'workspace',
      key,
    );
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 0,
      workspace: 2,
    });
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('does not offer or route primary dictation writes for an unsupported secondary', async () => {
    armVoiceWorkspacePicker();
    Object.assign(mockWorkspace.capabilities, {
      features: ['workspace_qualified_rest_core', 'workspace_settings'],
    });
    testState.settings = settings;
    qualifiedWorkspaceSettings.mockResolvedValue({ v: 1, settings });
    await openSettings();
    const state = testState.latestSettingsState!;
    expect(state.settings).not.toContainEqual(expect.objectContaining({ key }));
    await expect(state.setValue('workspace', key, true)).rejects.toThrow();
    expect(settingsSetValue).not.toHaveBeenCalled();
    expect(qualifiedSetWorkspaceSetting).not.toHaveBeenCalled();
  });

  it('keeps user-only controls when the primary workspace is home', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      features: ['voice_transcribe', 'workspace_settings'],
    } as typeof mockWorkspace.capabilities;
    testState.settings = [
      settings[0],
      { ...settings[1], writableScopes: ['user'] },
    ];
    await openSettings();
    const state = testState.latestSettingsState!;
    await expect(state.setValue('workspace', key, true)).rejects.toThrow();
    await expect(state.unsetValue!('workspace', key)).rejects.toThrow();
    await act(async () => {
      await state.setValue('user', key, true);
    });
    expect(settingsSetValue).toHaveBeenCalledExactlyOnceWith('user', key, true);
  });

  it('separates user and workspace revisions and leaves the primary alone when editing another workspace', async () => {
    mockWorkspace.capabilities = {
      workspaceCwd: '/tmp/project',
      features: [
        'voice_transcribe',
        'workspace_settings',
        'workspace_qualified_voice',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'other', cwd: '/other', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    testState.settings = settings;
    testState.settingsByWorkspace['/other'] = settings;
    await openSettings();
    await act(async () => {
      await testState.latestSettingsState!.setValue('user', key, true);
    });
    expect(settingsSetValue).toHaveBeenCalledWith('user', key, true);
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 1,
      workspace: 0,
    });
    await act(async () => {
      await testState.latestSettingsState!.setValue('workspace', key, false);
    });
    expect(settingsSetValue).toHaveBeenCalledWith('workspace', key, false);
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 1,
      workspace: 1,
    });
    const selector = testState.latestSettingsWorkspaceControl as ReactElement<{
      onValueChange: (cwd: string) => void;
    }>;
    act(() => selector.props.onValueChange('/other'));
    await flush();
    await act(async () => {
      await testState.latestSettingsState!.setValue('workspace', key, true);
    });
    expect(mockWorkspace.client.workspaceById).toHaveBeenCalledWith('other');
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledExactlyOnceWith(
      'workspace',
      key,
      true,
    );
    expect(settingsSetValue).toHaveBeenCalledTimes(2);
    expect(testState.latestChatEditorProps?.voiceStatusRevision).toEqual({
      user: 1,
      workspace: 1,
    });
  });

  it('preselects the inherited model and labels transports without enabling dictation on selection', async () => {
    const { voiceResult, voiceStatus } = armVoiceWorkspacePicker();
    voiceResult.resolve({
      ...voiceStatus,
      enabled: false,
      availableVoiceModels: [
        { id: 'stream', transport: 'qwen-asr-realtime' },
        { id: 'batch', transport: 'qwen-asr-chat' },
      ],
    });
    qualifiedWorkspaceSettings.mockResolvedValue({
      v: 1,
      settings: [
        {
          ...voiceSetting('batch'),
          values: { user: 'batch', effective: 'batch' },
        },
      ],
    });
    const container = await openSettings();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="open-voice-model"]')!
        .click();
    });
    await flush();
    const picker = container.querySelector<HTMLButtonElement>(
      '[data-testid="model-select"]',
    )!;
    expect(picker.dataset.currentModelId).toBe('batch');
    expect(picker.dataset.models).toContain('Real-time');
    expect(picker.dataset.models).toContain('After recording');
    await act(async () => {
      picker.click();
    });
    expect(qualifiedSetWorkspaceSetting).toHaveBeenCalledExactlyOnceWith(
      'workspace',
      'voiceModel',
      'stream',
    );
    expect(settingsSetValue).not.toHaveBeenCalled();
  });

  it('keeps user dictation controls when selecting the primary workspace from a secondary session', async () => {
    armVoiceWorkspacePicker();
    mockWorkspace.capabilities.features.push('voice_transcribe');
    testState.settingsByWorkspace['/work/primary'] = settings;
    await openSettings();
    const selector = testState.latestSettingsWorkspaceControl as ReactElement<{
      onValueChange: (cwd: string) => void;
    }>;
    act(() => selector.props.onValueChange('/work/primary'));
    await flush();
    const state = testState.latestSettingsState!;
    expect(state.settings).toContainEqual(
      expect.objectContaining({
        key,
        writableScopes: ['workspace', 'user'],
      }),
    );
    await act(async () => {
      await state.setValue('user', key, true);
    });
    expect(settingsSetValue).toHaveBeenCalledWith('user', key, true);
  });
});
