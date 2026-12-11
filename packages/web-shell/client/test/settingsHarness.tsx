/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { expect, vi } from 'vitest';
import type {
  DaemonSettingDescriptor,
  DaemonWorkspaceSettingsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellSettingsOptions } from '../settings';
import { I18nProvider } from '../i18n';
import {
  SettingsMessage,
  type SettingsMessageSettingsState,
} from '../components/messages/SettingsMessage';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import type { UseLiveVoiceSetupResult } from '../live/useLiveVoiceSetup';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

/** Unmounts every panel a suite rendered; call from each suite's afterEach. */
export function cleanupSettingsPanels(): void {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
}

/** Registers a caller-owned root so afterEach unmounts it too. */
export function trackSettingsPanel(root: Root, container: HTMLElement): void {
  mounted.push({ root, container });
}

export function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

export const noop = () => {};

export function outputLanguageSetting(
  effective: string,
): DaemonSettingDescriptor {
  return {
    key: 'general.outputLanguage',
    type: 'string',
    label: 'Language: Model',
    category: 'General',
    requiresRestart: true,
    default: 'auto',
    options: [
      { value: 'English', label: 'English' },
      { value: 'Traditional Chinese', label: '繁體中文 (Traditional Chinese)' },
      { value: 'Chinese', label: '中文 (Chinese)' },
      { value: 'Japanese', label: '日本語 (Japanese)' },
    ],
    values: { effective },
  };
}

export function liveSetup(keyConfigured: boolean): UseLiveVoiceSetupResult {
  return {
    supported: true,
    status: {
      v: 1,
      enabled: false,
      keyConfigured,
      model: 'qwen3.5-omni-plus-realtime',
      shortcut: 'Command+E',
      install: { state: 'missing' },
      live: {
        v: 1,
        available: false,
        state: 'unavailable',
        shortcut: 'Command+E',
      },
    },
    loading: false,
    mutating: false,
    error: undefined,
    refresh: vi.fn(async () => {}),
    update: vi.fn(async () => {}),
    retryInstall: vi.fn(async () => {}),
    launchHost: vi.fn(async () => {}),
  };
}

export function makeState(
  settings: DaemonSettingDescriptor[],
  setValue: SettingsMessageSettingsState['setValue'],
  setup?: UseLiveVoiceSetupResult,
  unsetValue?: SettingsMessageSettingsState['unsetValue'],
): SettingsMessageSettingsState {
  const status: DaemonWorkspaceSettingsStatus = { v: 1, settings };
  return {
    status,
    settings,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => status),
    setValue,
    ...(unsetValue ? { unsetValue } : {}),
    ...(setup ? { liveSetup: setup } : {}),
  };
}

export function renderPanel(
  state: SettingsMessageSettingsState,
  overrides: Partial<{
    onSubDialog: (key: string, scope: 'workspace' | 'user') => void;
    onLanguageChange: (
      language: 'en' | 'zh-CN',
      scope: 'workspace' | 'user',
    ) => void;
    onThemeChange: (theme: 'dark' | 'light') => void;
    onOutputLanguageChange: (language: string) => void;
    modelManagementSectionProps: ModelManagementProps;
    initialCategory: string;
    presentation: WebShellSettingsOptions;
    connections: ReactNode;
    archivedSessions: ReactNode;
    workspaceDirectoriesSection: ReactNode;
    desktopConversationsSection: ReactNode;
    workspaceSettingsWritable: boolean;
    embedded: boolean;
  }> = {},
): HTMLElement {
  return render(
    <I18nProvider language="en">
      <SettingsMessage
        settingsState={state}
        embedded={overrides.embedded ?? true}
        initialCategory={overrides.initialCategory}
        presentation={overrides.presentation}
        onLanguageChange={overrides.onLanguageChange ?? noop}
        onOutputLanguageChange={overrides.onOutputLanguageChange ?? noop}
        onThemeChange={overrides.onThemeChange ?? noop}
        onSubDialog={overrides.onSubDialog ?? noop}
        chatWidthMode="1000"
        onChatWidthModeChange={noop}
        modelManagementSectionProps={overrides.modelManagementSectionProps}
        connections={overrides.connections}
        archivedSessions={overrides.archivedSessions}
        workspaceDirectoriesSection={overrides.workspaceDirectoriesSection}
        desktopConversationsSection={overrides.desktopConversationsSection}
        workspaceSettingsWritable={overrides.workspaceSettingsWritable}
      />
    </I18nProvider>,
  );
}

export function clickUserTab(container: HTMLElement): void {
  const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  const userTab = tabs[1];
  if (!userTab) throw new Error('User scope tab not found');
  act(() => {
    userTab.focus();
    userTab.click();
  });
  expect(userTab.getAttribute('aria-selected')).toBe('true');
}
