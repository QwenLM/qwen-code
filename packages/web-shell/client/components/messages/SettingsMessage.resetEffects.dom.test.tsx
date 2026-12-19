// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import type {
  DaemonSettingUpdateResult,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  cleanupMounted,
  clickUserTab,
  languageSetting,
  makeState,
  renderPanel,
  themeSetting,
} from '../../test/settingsMessageHarness';

afterEach(() => {
  cleanupMounted();
});

describe('SettingsMessage reset callbacks', () => {
  it('reports the refreshed user-scope language fallback and delegates live effects to the host', async () => {
    const unsetValue = vi.fn(async () => ({
      key: 'general.language',
      scope: 'user' as const,
      unset: true,
      requiresRestart: true,
    }));
    const refreshedLanguage = {
      ...languageSetting(),
      values: { effective: 'auto' },
    };
    const state = makeState(
      [
        {
          ...languageSetting(),
          values: { effective: 'zh', user: 'zh' },
        },
      ],
      vi.fn(),
      undefined,
      unsetValue,
    );
    state.reload = vi.fn(
      async (): Promise<DaemonWorkspaceSettingsStatus> => ({
        v: 1,
        settings: [refreshedLanguage],
      }),
    );
    const onSettingReset = vi.fn();
    const onThemeChange = vi.fn();
    const container = renderPanel(state, { onSettingReset, onThemeChange });

    clickUserTab(container);
    const resetBtn = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.language"]',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unsetValue).toHaveBeenCalledWith('user', 'general.language');
    expect(state.reload).toHaveBeenCalledOnce();
    expect(onSettingReset).toHaveBeenCalledWith(
      'general.language',
      'user',
      'auto',
      false,
      'auto',
      undefined,
    );
    expect(onThemeChange).not.toHaveBeenCalled();
  });

  it('forwards the System-scope operator effective as the host opinion on user reset', async () => {
    const unsetValue = vi.fn(async () => ({
      key: 'general.language',
      scope: 'user' as const,
      unset: true,
      requiresRestart: true,
    }));
    const state = makeState(
      [
        {
          ...languageSetting(),
          values: { effective: 'zh', user: 'zh' },
        },
      ],
      vi.fn(),
      undefined,
      unsetValue,
    );
    state.reload = vi.fn(
      async (): Promise<DaemonWorkspaceSettingsStatus> => ({
        v: 1,
        settings: [
          {
            ...languageSetting(),
            values: { effective: 'zh', userEffective: 'zh' },
          },
        ],
      }),
    );
    const onSettingReset = vi.fn();
    const container = renderPanel(state, { onSettingReset });

    clickUserTab(container);
    const resetBtn = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.language"]',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSettingReset).toHaveBeenCalledWith(
      'general.language',
      'user',
      'zh',
      false,
      'zh',
      undefined,
    );
  });

  it('reports the refreshed workspace-scope theme fallback with the secondary panel flag', async () => {
    const unsetValue = vi.fn(async () => ({
      key: 'ui.theme',
      scope: 'workspace' as const,
      unset: true,
      requiresRestart: false,
    }));
    const refreshedTheme = {
      ...themeSetting(),
      values: { effective: 'Qwen Dark' },
    };
    const state = makeState(
      [
        {
          ...themeSetting(),
          values: { effective: 'Light', workspace: 'Light' },
        },
      ],
      vi.fn(),
      undefined,
      unsetValue,
    );
    state.reload = vi.fn(
      async (): Promise<DaemonWorkspaceSettingsStatus> => ({
        v: 1,
        settings: [refreshedTheme],
      }),
    );
    const onSettingReset = vi.fn();
    const onThemeChange = vi.fn();
    const container = renderPanel(state, {
      onSettingReset,
      onThemeChange,
      isSecondaryWorkspace: true,
    });

    const resetBtn = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="ui.theme"]',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unsetValue).toHaveBeenCalledWith('workspace', 'ui.theme');
    expect(onSettingReset).toHaveBeenCalledWith(
      'ui.theme',
      'workspace',
      'Qwen Dark',
      true,
      'Qwen Dark',
      undefined,
    );
    expect(onThemeChange).not.toHaveBeenCalled();
  });

  it('captures the reset owner synchronously and forwards it with the refreshed user-level value', async () => {
    let resolveUnset!: (value: DaemonSettingUpdateResult) => void;
    const unsetValue = vi.fn(
      () =>
        new Promise<DaemonSettingUpdateResult>((resolve) => {
          resolveUnset = resolve;
        }),
    );
    const state = makeState(
      [
        {
          ...languageSetting(),
          values: { effective: 'zh', user: 'zh' },
        },
      ],
      vi.fn(),
      undefined,
      unsetValue,
    );
    state.reload = vi.fn(
      async (): Promise<DaemonWorkspaceSettingsStatus> => ({
        v: 1,
        settings: [
          {
            ...languageSetting(),
            default: 'en',
            values: { effective: 'zh', workspace: 'zh' },
          },
        ],
      }),
    );
    const snapshot = { isCurrent: () => false };
    const captureResetOwner = vi.fn(() => snapshot);
    const onSettingReset = vi.fn();
    const container = renderPanel(state, {
      onSettingReset,
      captureResetOwner,
    });

    clickUserTab(container);
    const resetBtn = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.language"]',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
    });

    expect(captureResetOwner).toHaveBeenCalledOnce();
    expect(onSettingReset).not.toHaveBeenCalled();

    await act(async () => {
      resolveUnset({
        key: 'general.language',
        scope: 'user',
        unset: true,
        requiresRestart: true,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(captureResetOwner).toHaveBeenCalledOnce();
    expect(onSettingReset).toHaveBeenCalledWith(
      'general.language',
      'user',
      'zh',
      false,
      'en',
      snapshot,
    );
  });
});
