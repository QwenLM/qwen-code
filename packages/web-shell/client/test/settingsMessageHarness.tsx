// Shared fixtures for the SettingsMessage DOM suites. Kept outside the test
// files so each topic suite stays small while reusing one set of descriptors.
import { expect, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSettingDescriptor,
  DaemonWorkspaceSettingsStatus,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellSettingsOptions } from '../settings';
import { I18nProvider } from '../i18n';
import {
  SettingsMessage,
  type SettingsMessageSettingsState,
} from '../components/messages/SettingsMessage';
import type { ModelManagementProps } from '../components/messages/ModelManagementSection';
import type { UseLiveVoiceSetupResult } from '../live/useLiveVoiceSetup';

export const mounted: Array<{ root: Root; container: HTMLElement }> = [];

export function cleanupMounted(): void {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
}

export function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

export function boolSetting(): DaemonSettingDescriptor {
  return {
    key: 'general.testFlag',
    type: 'boolean',
    label: 'Test Flag',
    category: 'General',
    requiresRestart: false,
    default: false,
    values: { effective: false },
  };
}

export function unsetBoolSetting(): DaemonSettingDescriptor {
  return {
    key: 'experimental.testUnsetFlag',
    type: 'boolean',
    label: 'Test Unset Flag',
    category: 'Experimental',
    requiresRestart: true,
    default: undefined,
    unsetToggleValue: true,
    values: { effective: undefined },
  };
}

export function integerSetting(): DaemonSettingDescriptor {
  return {
    key: 'tools.webSearch.maxPerSession',
    type: 'integer',
    label: 'Max Searches per Session',
    category: 'Tools',
    requiresRestart: true,
    default: undefined,
    values: { effective: 200 },
  };
}

export function themeSetting(): DaemonSettingDescriptor {
  return {
    key: 'ui.theme',
    type: 'string',
    label: 'Theme',
    category: 'UI',
    requiresRestart: false,
    default: 'Qwen Dark',
    values: { effective: 'Qwen Dark' },
  };
}

export function languageSetting(): DaemonSettingDescriptor {
  return {
    key: 'general.language',
    type: 'enum',
    label: 'Language: UI',
    category: 'General',
    requiresRestart: true,
    default: 'auto',
    values: { effective: 'en' },
  };
}

export function subDialogSetting(): DaemonSettingDescriptor {
  return {
    key: 'fastModel',
    type: 'string',
    label: 'Fast Model',
    category: 'Model',
    requiresRestart: false,
    default: '',
    values: { effective: '' },
  };
}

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

export function liveEnabledSetting(): DaemonSettingDescriptor {
  return {
    key: 'experimental.liveVoice.enabled',
    type: 'boolean',
    label: 'Qwen Live',
    category: 'Experimental',
    requiresRestart: false,
    default: false,
    values: { effective: false },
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

export function makeModelManagement(): ModelManagementProps {
  const providers: DaemonWorkspaceProviderStatus[] = [
    {
      kind: 'model_provider',
      status: 'ok',
      authType: 'openai',
      current: true,
      models: [
        {
          modelId: 'gpt-4o(openai)',
          baseModelId: 'gpt-4o',
          name: 'GPT-4o',
          isCurrent: true,
          isRuntime: false,
        },
      ],
    },
  ];
  return {
    providers,
    currentModelId: 'gpt-4o(openai)',
    loading: false,
    error: undefined,
    busy: false,
    onSelectModel: vi.fn(),
    onDeleteModel: vi.fn(),
    onAddModel: vi.fn(),
  };
}

export const noop = () => {};

export function renderPanel(
  ...args: Parameters<typeof settingsPanel>
): HTMLElement {
  return render(settingsPanel(...args));
}

export function settingsPanel(
  state: SettingsMessageSettingsState,
  overrides: Partial<{
    onSubDialog: (key: string, scope: 'workspace' | 'user') => void;
    onLanguageChange: (
      language: 'en' | 'zh-CN',
      scope: 'workspace' | 'user',
    ) => void;
    onThemeChange: (theme: 'dark' | 'light') => void;
    onSettingReset: (
      key: string,
      scope: 'workspace' | 'user',
      effective: unknown,
      isSecondaryWorkspace: boolean,
      userEffective?: unknown,
      resetOwner?: { isCurrent: () => boolean },
    ) => void;
    captureResetOwner: () => { isCurrent: () => boolean };
    isSecondaryWorkspace: boolean;
    onOutputLanguageChange: (language: string) => void;
    managedProvider: import('../components/managed/managed-agent-provider').ManagedAgentProvider;
    modelManagementSectionProps: ModelManagementProps;
    initialCategory: string;
    initialScope: 'workspace' | 'user';
    onNavigationChange: (next: {
      category?: string;
      scope?: 'workspace' | 'user';
    }) => void;
    onOpenDaemonStatus: () => void;
    presentation: WebShellSettingsOptions;
    connections: ReactNode;
    archivedSessions: ReactNode;
    workspaceDirectoriesSection: ReactNode;
    desktopConversationsSection: ReactNode;
    codexDiagnostics: ReactNode;
    workspaceSettingsWritable: boolean;
    embedded: boolean;
  }> = {},
) {
  return (
    <I18nProvider language="en">
      <SettingsMessage
        settingsState={state}
        embedded={overrides.embedded ?? true}
        initialCategory={overrides.initialCategory}
        initialScope={overrides.initialScope}
        onNavigationChange={overrides.onNavigationChange}
        onOpenDaemonStatus={overrides.onOpenDaemonStatus}
        presentation={overrides.presentation}
        onLanguageChange={overrides.onLanguageChange ?? noop}
        onOutputLanguageChange={overrides.onOutputLanguageChange ?? noop}
        onThemeChange={overrides.onThemeChange ?? noop}
        onSettingReset={overrides.onSettingReset}
        captureResetOwner={overrides.captureResetOwner}
        isSecondaryWorkspace={overrides.isSecondaryWorkspace}
        onSubDialog={overrides.onSubDialog ?? noop}
        chatWidthMode="1000"
        onChatWidthModeChange={noop}
        managedProvider={overrides.managedProvider}
        modelManagementSectionProps={overrides.modelManagementSectionProps}
        connections={overrides.connections}
        archivedSessions={overrides.archivedSessions}
        workspaceDirectoriesSection={overrides.workspaceDirectoriesSection}
        desktopConversationsSection={overrides.desktopConversationsSection}
        codexDiagnostics={overrides.codexDiagnostics}
        workspaceSettingsWritable={overrides.workspaceSettingsWritable}
      />
    </I18nProvider>
  );
}

/**
 * The second scope tab (radix TabsTrigger) is "User". Radix Tabs default to
 * automatic activation (on focus), so focus it then click to flip to user.
 */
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

export function clickWorkspaceTab(container: HTMLElement): void {
  const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  const workspaceTab = tabs[0];
  if (!workspaceTab) throw new Error('Workspace scope tab not found');
  act(() => {
    workspaceTab.focus();
    workspaceTab.click();
  });
  expect(workspaceTab.getAttribute('aria-selected')).toBe('true');
}

/** The boolean control is a radix Switch (button[role="switch"]). */
export function switchButton(container: HTMLElement): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(
    'button[role="switch"]',
  );
  if (!el) throw new Error('boolean switch not found');
  return el;
}

export async function chooseLightTheme(container: HTMLElement): Promise<void> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Theme"]',
  );
  if (!trigger) throw new Error('Theme selector not found');
  await act(async () => trigger.click());
  const option = Array.from(
    document.querySelectorAll<HTMLElement>('[role="option"]'),
  ).find((item) => item.textContent?.trim() === 'Light');
  if (!option) throw new Error('Light theme option not found');
  await act(async () => option.click());
}
