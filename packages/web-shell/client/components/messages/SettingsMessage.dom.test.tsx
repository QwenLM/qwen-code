// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSettingDescriptor,
  DaemonSettingUpdateResult,
  DaemonWorkspaceSettingsStatus,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WEB_SHELL_SETTING_ITEM_IDS,
  type WebShellSettingItemId,
  type WebShellSettingsOptions,
} from '../../settings';
import { I18nProvider } from '../../i18n';
import {
  SettingsMessage,
  type SettingsMessageSettingsState,
} from './SettingsMessage';
import type { ModelManagementProps } from './ModelManagementSection';
import type { UseLiveVoiceSetupResult } from '../../live/useLiveVoiceSetup';

// The Daemon category renders LocalControlSettingsCard, which reads the
// workspace connection from context; stub it so the category can be
// rendered without a DaemonWorkspaceProvider.
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/web-shell/daemon-react-sdk')
    >();
  return {
    ...actual,
    useWorkspace: () => ({
      baseUrl: 'http://127.0.0.1:8080/',
      token: 'test-token',
    }),
  };
});

// The browser-notifications row exists only when the hook returns a value;
// individual tests opt in by assigning the stub.
const browserNotificationsStub = vi.hoisted(() => ({
  current: undefined as
    | ReturnType<
        typeof import('../../browser-turn-notifications').useBrowserNotificationSettings
      >
    | undefined,
}));
vi.mock('../../browser-turn-notifications', () => ({
  useBrowserNotificationSettings: () => browserNotificationsStub.current,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  browserNotificationsStub.current = undefined;
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

function boolSetting(): DaemonSettingDescriptor {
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

function unsetBoolSetting(): DaemonSettingDescriptor {
  return {
    key: 'experimental.unifiedAgentLoop',
    type: 'boolean',
    label: 'Unified Agent Loop',
    category: 'Experimental',
    requiresRestart: true,
    default: undefined,
    unsetToggleValue: true,
    values: { effective: undefined },
  };
}

function integerSetting(): DaemonSettingDescriptor {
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

function themeSetting(): DaemonSettingDescriptor {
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

function languageSetting(): DaemonSettingDescriptor {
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

function subDialogSetting(): DaemonSettingDescriptor {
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

function outputLanguageSetting(effective: string): DaemonSettingDescriptor {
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

function liveEnabledSetting(): DaemonSettingDescriptor {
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

function liveSetup(keyConfigured: boolean): UseLiveVoiceSetupResult {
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

function makeState(
  settings: DaemonSettingDescriptor[],
  setValue: SettingsMessageSettingsState['setValue'],
  setup?: UseLiveVoiceSetupResult,
): SettingsMessageSettingsState {
  const status: DaemonWorkspaceSettingsStatus = { v: 1, settings };
  return {
    status,
    settings,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => status),
    setValue,
    ...(setup ? { liveSetup: setup } : {}),
  };
}

function makeModelManagement(): ModelManagementProps {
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

const noop = () => {};

function renderPanel(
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
  }> = {},
): HTMLElement {
  return render(
    <I18nProvider language="en">
      <SettingsMessage
        settingsState={state}
        embedded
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

/**
 * The second scope tab (radix TabsTrigger) is "User". Radix Tabs default to
 * automatic activation (on focus), so focus it then click to flip to user.
 */
function clickUserTab(container: HTMLElement): void {
  const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  const userTab = tabs[1];
  if (!userTab) throw new Error('User scope tab not found');
  act(() => {
    userTab.focus();
    userTab.click();
  });
  expect(userTab.getAttribute('aria-selected')).toBe('true');
}

/** The boolean control is a radix Switch (button[role="switch"]). */
function switchButton(container: HTMLElement): HTMLButtonElement {
  const el = container.querySelector<HTMLButtonElement>(
    'button[role="switch"]',
  );
  if (!el) throw new Error('boolean switch not found');
  return el;
}

async function chooseLightTheme(container: HTMLElement): Promise<void> {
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

describe('SettingsMessage initialCategory', () => {
  function daemonSetting(): DaemonSettingDescriptor {
    return {
      key: 'daemon.testFlag',
      type: 'boolean',
      label: 'Daemon Flag',
      category: 'Daemon',
      requiresRestart: false,
      default: false,
      values: { effective: false },
    };
  }

  function activeCategoryButton(container: HTMLElement): HTMLButtonElement {
    const el = container.querySelector<HTMLButtonElement>(
      'button[aria-current="page"]',
    );
    if (!el) throw new Error('active category button not found');
    return el;
  }

  it('selects the requested category on open', async () => {
    // The Daemon category's Local Control card fetches status on mount.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    const container = renderPanel(
      makeState([boolSetting(), daemonSetting()], vi.fn()),
      { initialCategory: 'Daemon' },
    );
    // Flush the card's status fetch under act so it doesn't warn.
    await act(async () => {
      await Promise.resolve();
    });

    expect(activeCategoryButton(container).textContent).toContain('Daemon');
    vi.unstubAllGlobals();
  });

  it('falls back to the first category without an initialCategory', () => {
    const container = renderPanel(
      makeState([boolSetting(), daemonSetting()], vi.fn()),
    );

    expect(activeCategoryButton(container).textContent).toContain('General');
  });

  it('falls back to the first category for an unknown initialCategory', () => {
    const container = renderPanel(
      makeState([boolSetting(), daemonSetting()], vi.fn()),
      { initialCategory: 'NoSuchCategory' },
    );

    expect(activeCategoryButton(container).textContent).toContain('General');
  });

  it('mounts archive management only in its category, without scope tabs or a settings count', () => {
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      archivedSessions: (
        <div data-testid="archive-management">Archive list</div>
      ),
    });
    expect(
      container.querySelector('[data-testid="archive-management"]'),
    ).toBeNull();
    const category = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent === 'Archived conversations')!;
    expect(category).toBeDefined();
    act(() => category.click());
    expect(
      container.querySelector('[data-testid="archive-management"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(container.querySelector('h2')?.textContent).toBe(
      'Archived conversations',
    );
    const general = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.startsWith('General'))!;
    act(() => general.click());
    expect(
      container.querySelector('[data-testid="archive-management"]'),
    ).toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(2);
  });

  it('keeps workspace directories and archives in separate categories across scopes', () => {
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      initialCategory: 'Workspace',
      archivedSessions: <div data-testid="archive-management" />,
      workspaceDirectoriesSection: <div data-testid="workspace-directories" />,
    });
    expect(
      container.querySelector('[data-testid="workspace-directories"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="archive-management"]'),
    ).toBeNull();
    const archiveCategory = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((button) => button.textContent === 'Archived conversations')!;
    act(() => archiveCategory().click());
    expect(
      container.querySelector('[data-testid="workspace-directories"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="archive-management"]'),
    ).not.toBeNull();
    const general = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.startsWith('General'))!;
    act(() => general.click());
    clickUserTab(container);
    act(() => archiveCategory().click());
    expect(
      container.querySelector('[data-testid="archive-management"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="workspace-directories"]'),
    ).toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
  });

  it('shows the desktop Conversations section in its own category under both scopes', () => {
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      desktopConversationsSection: <div data-testid="desktop-conversations" />,
    });
    const desktopCategory = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((button) => button.textContent?.startsWith('Desktop'))!;
    expect(desktopCategory()).toBeDefined();
    expect(
      container.querySelector('[data-testid="desktop-conversations"]'),
    ).toBeNull();
    act(() => desktopCategory().click());
    expect(
      container.querySelector('[data-testid="desktop-conversations"]'),
    ).not.toBeNull();
    clickUserTab(container);
    act(() => desktopCategory().click());
    expect(
      container.querySelector('[data-testid="desktop-conversations"]'),
    ).not.toBeNull();
  });

  it('honors the desktop-conversations presentation exclusion', () => {
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      desktopConversationsSection: <div data-testid="desktop-conversations" />,
      presentation: { excludeItems: ['builtin:desktop-conversations'] },
    });
    const desktopCategory = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.startsWith('Desktop'));
    expect(desktopCategory).toBeUndefined();
    expect(
      container.querySelector('[data-testid="desktop-conversations"]'),
    ).toBeNull();
  });

  it('keeps a pending restart visible when archive management hides the scope tabs', async () => {
    const setValue = vi.fn().mockResolvedValue({ requiresRestart: true });
    const container = renderPanel(
      makeState([{ ...boolSetting(), requiresRestart: true }], setValue),
      { archivedSessions: <div>Archive list</div> },
    );
    await act(async () => switchButton(container).click());
    expect(container.textContent).toContain(
      'This change requires a restart to take effect.',
    );
    const category = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent === 'Archived conversations')!;
    act(() => category.click());
    expect(container.textContent).toContain(
      'This change requires a restart to take effect.',
    );
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
  });

  it('honors archive host presentation and keeps an empty management slot available', () => {
    const archivedSessions = <div data-testid="archive-management" />;
    const excluded = renderPanel(makeState([], vi.fn()), {
      archivedSessions,
      initialCategory: 'Archived',
      presentation: { excludeItems: ['builtin:archived-sessions'] },
    });
    expect(excluded.textContent).not.toContain('Archived conversations');
    expect(
      excluded.querySelector('[data-testid="archive-management"]'),
    ).toBeNull();
    const included = renderPanel(makeState([], vi.fn()), {
      archivedSessions,
      initialCategory: 'Archived',
      presentation: { includeItems: ['builtin:archived-sessions'] },
    });
    expect(included.querySelector('nav')?.textContent).toBe(
      'Archived conversations',
    );
    expect(
      included.querySelector('[data-testid="archive-management"]'),
    ).not.toBeNull();
  });

  it('renders browser-local connections without workspace scope tabs', () => {
    const container = renderPanel(makeState([boolSetting()], vi.fn()), {
      initialCategory: 'Connections',
      connections: <div data-testid="connections-panel">connections</div>,
    });

    expect(activeCategoryButton(container).textContent).toContain(
      'Connections',
    );
    expect(
      container.querySelector('[data-testid="connections-panel"]'),
    ).not.toBeNull();
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(0);
  });

  it('does not force the deep-linked category again after a manual switch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve(JSON.stringify({ active: false })),
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const renderWith = (state: SettingsMessageSettingsState) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={state}
              embedded
              initialCategory="Daemon"
              onLanguageChange={noop}
              onThemeChange={noop}
              onSubDialog={noop}
              chatWidthMode="1000"
              onChatWidthModeChange={noop}
            />
          </I18nProvider>,
        );
      });

    renderWith(makeState([boolSetting(), daemonSetting()], vi.fn()));
    await act(async () => {
      await Promise.resolve();
    });
    expect(activeCategoryButton(container).textContent).toContain('Daemon');

    // The user manually switches to General.
    const generalButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((el) => el.textContent?.includes('General'));
    if (!generalButton) throw new Error('General category button not found');
    act(() => {
      generalButton.click();
    });
    expect(activeCategoryButton(container).textContent).toContain('General');

    // A re-render with a fresh settings identity (re-running the deep-link
    // effect) must not override the manual choice.
    renderWith(makeState([boolSetting(), daemonSetting()], vi.fn()));
    expect(activeCategoryButton(container).textContent).toContain('General');
    vi.unstubAllGlobals();
  });
});

describe('SettingsMessage UI language scope', () => {
  function languageTrigger(container: HTMLElement): HTMLButtonElement | null {
    return container.querySelector<HTMLButtonElement>(
      'button[aria-label="Language: UI"]',
    );
  }

  it('starts on the User tab and writes user scope when the session cannot write workspace settings', async () => {
    const onLanguageChange = vi.fn();
    const container = renderPanel(makeState([languageSetting()], vi.fn()), {
      onLanguageChange,
      workspaceSettingsWritable: false,
    });

    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('false');
    expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
    expect(languageTrigger(container)).not.toBeNull();

    await act(async () => languageTrigger(container)?.click());
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.includes('[zh-CN]'));
    if (!option) throw new Error('zh-CN language option not found');
    await act(async () => option.click());

    expect(onLanguageChange).toHaveBeenCalledWith('zh-CN', 'user');
  });

  it('hides the UI language row on the Workspace tab when the session cannot write workspace settings', () => {
    const container = renderPanel(makeState([languageSetting()], vi.fn()), {
      workspaceSettingsWritable: false,
    });

    const workspaceTab =
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0];
    if (!workspaceTab) throw new Error('Workspace scope tab not found');
    act(() => {
      workspaceTab.focus();
      workspaceTab.click();
    });

    expect(workspaceTab.getAttribute('aria-selected')).toBe('true');
    expect(languageTrigger(container)).toBeNull();
  });

  it('keeps the UI language row on the Workspace tab in a workspace session', () => {
    const container = renderPanel(makeState([languageSetting()], vi.fn()));

    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true');
    expect(languageTrigger(container)).not.toBeNull();
  });
});

describe('SettingsMessage Generated UI restart notice', () => {
  it.each([
    ['only Generated UI is pending', undefined],
    ['another setting is pending', 'another setting'],
    ['User scope still requires restart', 'user scope'],
    ['a sole Workspace overrides the pending User value', 'sole workspace'],
  ] as const)(
    'updates the notice after reverting workspace Generated UI when %s',
    async (_name, otherPending) => {
      const generatedUiKey = 'experimental.generatedUi';
      const restartNotice = 'This change requires a restart to take effect.';
      const save = vi.fn(
        (
          scope: 'workspace' | 'user',
          key: string,
          value: unknown,
        ): DaemonSettingUpdateResult => ({
          key,
          scope,
          value,
          requiresRestart: key !== generatedUiKey || value === true,
          ...(otherPending === 'sole workspace' &&
          scope === 'workspace' &&
          key === generatedUiKey &&
          value === false
            ? { restartCheckCoversAllWorkspaces: true }
            : {}),
        }),
      );
      function UpdatingPanel() {
        const [enabled, setEnabled] = useState<{
          workspace?: boolean;
          user: boolean;
        }>({
          ...(otherPending === 'sole workspace' ? {} : { workspace: false }),
          user: false,
        });
        const settings: DaemonSettingDescriptor[] = [
          {
            key: generatedUiKey,
            type: 'boolean',
            label: 'Generated UI',
            category: 'Experimental',
            requiresRestart: true,
            default: true,
            values: {
              effective: enabled.workspace ?? enabled.user,
              ...enabled,
            },
          },
          {
            ...unsetBoolSetting(),
            values: { effective: false, workspace: false },
          },
        ];
        return (
          <I18nProvider language="en">
            <SettingsMessage
              settingsState={makeState(settings, async (scope, key, value) => {
                const result = save(scope, key, value);
                if (key === generatedUiKey) {
                  setEnabled((current) => ({
                    ...current,
                    [scope]: value === true,
                  }));
                }
                return result;
              })}
              embedded
              onLanguageChange={noop}
              onOutputLanguageChange={noop}
              onThemeChange={noop}
              onSubDialog={noop}
              chatWidthMode="1000"
              onChatWidthModeChange={noop}
            />
          </I18nProvider>
        );
      }

      const container = render(<UpdatingPanel />);
      const getSwitch = (label: string) =>
        container.querySelector<HTMLButtonElement>(
          `button[role="switch"][aria-label="${label}"]`,
        )!;
      if (otherPending === 'user scope' || otherPending === 'sole workspace') {
        clickUserTab(container);
        await act(async () => getSwitch('Generated UI').click());
        expect(save).toHaveBeenLastCalledWith('user', generatedUiKey, true);
        const workspaceTab =
          container.querySelector<HTMLButtonElement>('[role="tab"]')!;
        act(() => {
          workspaceTab.focus();
          workspaceTab.click();
        });
        expect(workspaceTab.getAttribute('aria-selected')).toBe('true');
      }

      if (otherPending === 'sole workspace') {
        expect(getSwitch('Generated UI').getAttribute('aria-checked')).toBe(
          'true',
        );
      } else {
        await act(async () => getSwitch('Generated UI').click());
        expect(save).toHaveBeenLastCalledWith(
          'workspace',
          generatedUiKey,
          true,
        );
      }
      expect(container.textContent).toContain(restartNotice);

      await act(async () => {
        if (otherPending === 'another setting') {
          getSwitch('Unified Agent Loop').click();
        }
        getSwitch('Generated UI').click();
      });
      expect(save).toHaveBeenLastCalledWith('workspace', generatedUiKey, false);
      if (otherPending === 'another setting') {
        expect(save).toHaveBeenCalledWith(
          'workspace',
          'experimental.unifiedAgentLoop',
          true,
        );
      }
      expect(container.textContent?.includes(restartNotice)).toBe(
        otherPending === 'another setting' || otherPending === 'user scope',
      );
    },
  );
});

describe('SettingsMessage user-scope editing', () => {
  it('offers display translation only on the User tab', () => {
    const displayLanguage: DaemonSettingDescriptor = {
      key: 'general.displayLanguage',
      type: 'enum',
      label: 'Language: Display Translation',
      category: 'General',
      requiresRestart: true,
      default: 'off',
      options: [
        { value: 'off', label: 'Off' },
        { value: 'zh-CN', label: 'Simplified Chinese' },
      ],
      values: { effective: 'off', user: 'off', workspace: 'zh-CN' },
    };
    const container = renderPanel(
      makeState([boolSetting(), displayLanguage], vi.fn()),
    );
    const trigger = () =>
      container.querySelector(
        'button[aria-label="Language: Display Translation"]',
      );
    expect(trigger()).toBeNull();

    const userTab =
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1];
    act(() => {
      userTab?.focus();
      userTab?.click();
    });

    expect(trigger()?.textContent).toContain('Off');
    expect(container.textContent).not.toContain('Also modified in Workspace');
  });

  it('shows the timeout only on the User tab for a standalone session', () => {
    const container = renderPanel(
      makeState(
        [
          {
            key: 'visionBridgeTimeoutMs',
            type: 'integer',
            label: 'Vision Bridge Timeout (ms)',
            category: 'Model',
            requiresRestart: true,
            default: undefined,
            values: { user: 45_000, effective: 45_000 },
          },
        ],
        vi.fn(),
      ),
      { initialCategory: 'Model', workspaceSettingsWritable: false },
    );
    const setting = () =>
      container.querySelector('input[name="visionBridgeTimeoutMs"]');
    expect(setting()).not.toBeNull();

    const workspaceTab =
      container.querySelector<HTMLButtonElement>('[role="tab"]');
    act(() => {
      workspaceTab?.focus();
      workspaceTab?.click();
    });
    expect(setting()).toBeNull();
  });

  it('keeps a workspace theme change settings-owned', async () => {
    const setValue = vi.fn(() =>
      Promise.resolve({ requiresRestart: false } as DaemonSettingUpdateResult),
    );
    const onThemeChange = vi.fn();
    const container = renderPanel(makeState([themeSetting()], setValue), {
      onThemeChange,
    });

    await chooseLightTheme(container);
    await act(async () => Promise.resolve());

    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'ui.theme',
      'Qwen Light',
    );
    expect(onThemeChange).not.toHaveBeenCalled();
  });

  it('commits a user theme only after the daemon accepts it', async () => {
    let resolveSave!: (result: DaemonSettingUpdateResult) => void;
    const setValue = vi.fn(
      () =>
        new Promise<DaemonSettingUpdateResult>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const onThemeChange = vi.fn();
    const container = renderPanel(makeState([themeSetting()], setValue), {
      onThemeChange,
    });
    clickUserTab(container);

    await chooseLightTheme(container);
    expect(onThemeChange).not.toHaveBeenCalled();

    await act(async () => {
      resolveSave({ requiresRestart: false } as DaemonSettingUpdateResult);
      await Promise.resolve();
    });

    expect(setValue).toHaveBeenCalledWith('user', 'ui.theme', 'Qwen Light');
    expect(onThemeChange).toHaveBeenCalledWith('light');
  });

  it('persists a boolean toggle to the user scope from the User tab', async () => {
    const setValue = vi.fn(
      (scope: 'workspace' | 'user', key: string, value: unknown) =>
        Promise.resolve({
          key,
          scope,
          value,
          requiresRestart: false,
        } as DaemonSettingUpdateResult),
    );
    const container = renderPanel(makeState([boolSetting()], setValue));

    clickUserTab(container);
    await act(async () => {
      switchButton(container).click();
    });

    expect(setValue).toHaveBeenCalledWith('user', 'general.testFlag', true);
  });

  it('describes an unset boolean switch with its visible badge', () => {
    const container = renderPanel(makeState([unsetBoolSetting()], vi.fn()));
    const control = switchButton(container);
    const badge = container.querySelector('[data-slot="badge"]');

    expect(badge?.textContent).toBe('Not set');
    expect(badge?.id).toBeTruthy();
    expect(control.getAttribute('aria-describedby')).toBe(badge?.id);
    expect(control.getAttribute('data-state')).toBe('unchecked');
  });

  it('omits the unset description for an explicitly disabled boolean', () => {
    const container = renderPanel(
      makeState(
        [
          {
            ...unsetBoolSetting(),
            values: { effective: false, workspace: false },
          },
        ],
        vi.fn(),
      ),
    );

    expect(switchButton(container).hasAttribute('aria-describedby')).toBe(
      false,
    );
  });

  it.each([
    ['experimental.unifiedAgentLoop', true, true],
    ['experimental.unifiedAgentLoop', false, false],
    ['tools.webSearch.enabled', undefined, true],
    ['tools.shell.enableInteractiveShell', undefined, true],
  ] as const)(
    'toggles unset %s with schema value %s to %s',
    async (key, unsetToggleValue, expected) => {
      const setValue = vi.fn(
        (scope: 'workspace' | 'user', key: string, value: unknown) =>
          Promise.resolve({
            key,
            scope,
            value,
            requiresRestart: true,
          } as DaemonSettingUpdateResult),
      );
      const container = renderPanel(
        makeState([{ ...unsetBoolSetting(), key, unsetToggleValue }], setValue),
      );

      await act(async () => {
        switchButton(container).click();
      });

      expect(setValue).toHaveBeenCalledWith('workspace', key, expected);
    },
  );

  it('edits an integer setting in a number input and commits a number', async () => {
    // A text input would commit the string "5", which the daemon's integer
    // validation rejects.
    const setValue = vi.fn(
      (scope: 'workspace' | 'user', key: string, value: unknown) =>
        Promise.resolve({
          key,
          scope,
          value,
          requiresRestart: true,
        } as DaemonSettingUpdateResult),
    );
    const container = renderPanel(makeState([integerSetting()], setValue));
    const input = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    );
    expect(input?.type).toBe('number');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '5');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });

    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'tools.webSearch.maxPerSession',
      5,
    );
  });

  it('edits the model output language through the language callback, user scope only', async () => {
    const onOutputLanguageChange = vi.fn();
    const setValue = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('auto')], setValue),
      { onOutputLanguageChange },
    );

    // The language command cannot target workspace scope, so the row stays
    // out of the Workspace tab instead of implying a write it cannot honor.
    expect(
      container.querySelector('input[name="general.outputLanguage"]'),
    ).toBeNull();

    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );
    // 'auto' is the empty input, with the placeholder spelling it out.
    expect(input?.value).toBe('');
    expect(input?.placeholder).toBe('auto (follow input)');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'English');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('English');
    expect(setValue).not.toHaveBeenCalled();
  });

  it('shows a fixed model output language and commits an empty value as auto', async () => {
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('中文')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );
    expect(input?.value).toBe('中文');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('');
  });

  it('restores the saved output language when the commit is rejected', async () => {
    // A busy session or a failed command does not change the saved value, so
    // the row must not keep showing an unsaved draft.
    const onOutputLanguageChange = vi.fn(async () => false);
    const container = renderPanel(
      makeState([outputLanguageSetting('English')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );
    expect(input?.value).toBe('English');

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'French');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('French');
    expect(input?.value).toBe('English');
  });

  it('offers output language suggestions and commits a picked one', async () => {
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('auto')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );
    await act(async () => {
      input!.focus();
      await Promise.resolve();
    });

    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((node) => node.textContent === '中文 (Chinese)');
    expect(option).toBeTruthy();
    await act(async () => {
      option!.click();
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('Chinese');
  });

  it('keeps free-form output languages that have no suggestion', async () => {
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('auto')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Klingon');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const custom = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((node) => node.textContent === 'Use "Klingon"');
    expect(custom).toBeTruthy();
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('Klingon');
  });

  it('ignores a second commit while a save is in flight', async () => {
    let resolveSave: ((applied: boolean) => void) | undefined;
    const onOutputLanguageChange = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const container = renderPanel(
      makeState([outputLanguageSetting('English')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );
    const typeAndEnter = async (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, value);
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        input!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
        );
        await Promise.resolve();
      });
    };

    await typeAndEnter('German');
    expect(onOutputLanguageChange).toHaveBeenCalledTimes(1);

    await typeAndEnter('Russian');
    expect(onOutputLanguageChange).toHaveBeenCalledTimes(1);
    expect(onOutputLanguageChange).toHaveBeenCalledWith('German');

    await act(async () => {
      resolveSave?.(true);
      await Promise.resolve();
    });
  });

  it('keeps focus in the input when a suggestion is pressed', async () => {
    const container = renderPanel(
      makeState([outputLanguageSetting('auto')], vi.fn()),
      { onOutputLanguageChange: vi.fn() },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );
    await act(async () => {
      input!.focus();
      await Promise.resolve();
    });

    const list = document.querySelector('[role="listbox"]');
    expect(list).toBeTruthy();
    const event = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      list!.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
  });

  it('resets navigation after the saved value updates and the field is refocused', async () => {
    const calls: string[] = [];
    function UpdatingPanel() {
      const [effective, setEffective] = useState('French');
      return (
        <I18nProvider language="en">
          <SettingsMessage
            settingsState={makeState(
              [outputLanguageSetting(effective)],
              vi.fn(),
            )}
            embedded
            onLanguageChange={noop}
            onOutputLanguageChange={(next) => {
              calls.push(next);
              setEffective(next);
              return true;
            }}
            onThemeChange={noop}
            onSubDialog={noop}
            chatWidthMode="1000"
            onChatWidthModeChange={noop}
          />
        </I18nProvider>
      );
    }

    const container = render(<UpdatingPanel />);
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Eng');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(calls).toEqual(['English']);

    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      input!.focus();
      await Promise.resolve();
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });
    // The second Enter is unedited and un-navigated: it must not submit auto
    // from the previous round's highlight.
    expect(calls).toEqual(['English']);
  });

  it('keeps the exact typed language when Enter does not follow navigation', async () => {
    // 'Chinese' is also a substring of the earlier 'Traditional Chinese'
    // suggestion; Enter must not silently switch to that language.
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('French')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Chinese');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('Chinese');
  });

  it('does not submit an unedited output language on Enter', async () => {
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('English')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );

    await act(async () => {
      input!.focus();
      await Promise.resolve();
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).not.toHaveBeenCalled();
  });

  it('commits the highlighted suggestion after explicit keyboard navigation', async () => {
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('auto')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );

    await act(async () => {
      input!.focus();
      await Promise.resolve();
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      input!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).toHaveBeenCalledWith('English');
  });

  it('syncs the picked language and does not resubmit the query on blur', async () => {
    const onOutputLanguageChange = vi.fn();
    const container = renderPanel(
      makeState([outputLanguageSetting('French')], vi.fn()),
      { onOutputLanguageChange },
    );
    clickUserTab(container);
    const input = container.querySelector<HTMLInputElement>(
      'input[name="general.outputLanguage"]',
    );

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'Eng');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const option = Array.from(
      document.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((node) => node.textContent === 'English');
    expect(option).toBeTruthy();
    await act(async () => {
      option!.click();
      await Promise.resolve();
    });

    expect(onOutputLanguageChange).toHaveBeenCalledTimes(1);
    expect(onOutputLanguageChange).toHaveBeenCalledWith('English');
    expect(input?.value).toBe('English');

    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await Promise.resolve();
    });
    expect(onOutputLanguageChange).toHaveBeenCalledTimes(1);
  });

  it('still persists to workspace scope on the default (Workspace) tab', async () => {
    const setValue = vi.fn(
      (scope: 'workspace' | 'user', key: string, value: unknown) =>
        Promise.resolve({
          key,
          scope,
          value,
          requiresRestart: false,
        } as DaemonSettingUpdateResult),
    );
    const container = renderPanel(makeState([boolSetting()], setValue));

    await act(async () => {
      switchButton(container).click();
    });

    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'general.testFlag',
      true,
    );
  });

  it('keeps the dedicated key secret out of the response and saves replacements', async () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const setup = liveSetup(false);
    const container = renderPanel(
      makeState([liveEnabledSetting()], setValue, setup),
    );

    const experimental = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('Experimental'));
    act(() => experimental?.click());
    const keyInput =
      container.querySelector<HTMLInputElement>('#live-realtime-key');
    if (!keyInput) throw new Error('Live Realtime key input not found');
    expect(keyInput.type).toBe('password');
    expect(container.textContent).not.toContain('test-dashscope-key');

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(keyInput, 'test-dashscope-key');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
      keyInput.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }),
      );
      await Promise.resolve();
    });

    expect(setup.update).toHaveBeenCalledWith({
      apiKey: { operation: 'replace', value: 'test-dashscope-key' },
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('clears the dedicated key only through an explicit setup mutation', async () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const setup = liveSetup(true);
    const container = renderPanel(
      makeState([liveEnabledSetting()], setValue, setup),
    );
    const experimental = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('Experimental'));
    act(() => experimental?.click());
    const removeKey = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Remove key');

    await act(async () => {
      removeKey?.click();
      await Promise.resolve();
    });

    expect(setup.update).not.toHaveBeenCalled();
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(setup.update).toHaveBeenCalledWith({
      apiKey: { operation: 'clear' },
    });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('requires confirmation before enabling and describes the native install', async () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const setup = liveSetup(true);
    const container = renderPanel(
      makeState([liveEnabledSetting()], setValue, setup),
    );
    const experimental = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('Experimental'));
    act(() => experimental?.click());

    act(() => switchButton(container).click());
    expect(setup.update).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-live-settings-save]')!
        .click(),
    );
    expect(document.body.textContent).toContain(
      'download, verify, install, and open',
    );
    const confirm = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === 'Enable and install');
    await act(async () => {
      confirm?.click();
      await Promise.resolve();
    });

    expect(setup.update).toHaveBeenCalledWith({ enabled: true });
    expect(setValue).not.toHaveBeenCalled();
  });

  it('does not show a stale Host error before Live is enabled', () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const setup = liveSetup(true);
    setup.status = {
      ...setup.status!,
      install: { state: 'error', message: 'Gatekeeper rejected old Host' },
    };
    const container = renderPanel(
      makeState([liveEnabledSetting()], setValue, setup),
    );
    const experimental = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('Experimental'));
    act(() => experimental?.click());

    expect(container.textContent).not.toContain('Gatekeeper rejected old Host');
  });

  it('forwards the active scope to onSubDialog for model sub-dialog keys', () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const onSubDialog = vi.fn();
    const container = renderPanel(makeState([subDialogSetting()], setValue), {
      onSubDialog,
    });

    clickUserTab(container);

    // The fastModel sub-dialog Button is the only control button outside the
    // scope tabs and the category nav.
    const nav = container.querySelector('nav');
    const modelButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.getAttribute('role') !== 'tab' && !nav?.contains(b));
    if (!modelButton) throw new Error('sub-dialog button not found');
    act(() => modelButton.click());

    expect(onSubDialog).toHaveBeenCalledWith('fastModel', 'user');
  });

  it('shows a fallback UI category with a readable label when no theme setting exists', () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    // boolSetting has key 'general.testFlag' — no 'ui.theme', so the
    // fallback UI category branch is exercised.
    const container = renderPanel(makeState([boolSetting()], setValue));

    const nav = container.querySelector('nav');
    const labels = Array.from(nav?.querySelectorAll('span') ?? []).map(
      (s) => s.textContent,
    );
    expect(labels).toContain('UI');
    expect(labels).not.toContain('settings.category.UI');
  });

  it('keeps retired daemon keys like ui.compactMode out of the panel', () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const retiredCompactMode: DaemonSettingDescriptor = {
      key: 'ui.compactMode',
      type: 'boolean',
      label: 'Compact Mode',
      category: 'General',
      requiresRestart: false,
      default: false,
      values: { effective: false },
    };
    const container = renderPanel(
      makeState([boolSetting(), retiredCompactMode], setValue),
    );

    // The visible control proves the panel rendered settings rows; the
    // retired key must stay hidden even though the daemon still lists it.
    expect(container.textContent).toContain('Test Flag');
    expect(switchButton(container)).toBeTruthy();
    expect(container.textContent).not.toContain('Compact Mode');
  });

  it('keeps model.reasoningEffort out of the generic settings panel', () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const reasoningEffort: DaemonSettingDescriptor = {
      key: 'model.reasoningEffort',
      type: 'enum',
      label: 'Reasoning Effort',
      category: 'Model',
      requiresRestart: false,
      default: undefined,
      options: [{ value: 'none', label: 'None' }],
      values: { effective: undefined },
    };
    const container = renderPanel(
      makeState([boolSetting(), reasoningEffort], setValue),
    );

    expect(container.textContent).toContain('Test Flag');
    expect(container.textContent).not.toContain('Reasoning Effort');
  });

  it('renders the model-management block inside the Model category', () => {
    const setValue = vi.fn(() =>
      Promise.resolve({} as DaemonSettingUpdateResult),
    );
    const container = renderPanel(makeState([subDialogSetting()], setValue), {
      modelManagementSectionProps: makeModelManagement(),
    });

    // Model is the only category, so it's active — the management block shows.
    const block = container.querySelector('[data-testid="model-management"]');
    expect(block).toBeTruthy();
    expect(block?.textContent).toContain('GPT-4o');
    // Ordinary rows exist, so the category card renders above the block with
    // the paired mt-4 spacing.
    expect(container.querySelector('[data-slot="card"]')).toBeTruthy();
    expect(block?.parentElement?.className).toContain('mt-4');
  });
  it('keeps the model list and selection when ordinary Model fields are excluded', () => {
    const modelManagementSectionProps = makeModelManagement();
    modelManagementSectionProps.currentModelId = 'other';
    modelManagementSectionProps.providers[0]!.models[0]!.isCurrent = false;
    const container = renderPanel(makeState([subDialogSetting()], vi.fn()), {
      modelManagementSectionProps,
      presentation: { excludeItems: ['setting:fast-model'] },
    });
    expect(container.textContent).not.toContain('Fast Model');
    const block = container.querySelector('[data-testid="model-management"]');
    expect(block?.textContent).toContain('GPT-4o');
    const modelButton = Array.from(block!.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label')?.includes('Set current'),
    );
    expect(modelButton).toBeTruthy();
    act(() => modelButton!.click());
    expect(modelManagementSectionProps.onSelectModel).toHaveBeenCalledWith(
      'gpt-4o(openai)',
    );
  });

  it('excludes the model block without hiding ordinary Model settings', () => {
    const container = renderPanel(makeState([subDialogSetting()], vi.fn()), {
      modelManagementSectionProps: makeModelManagement(),
      presentation: { excludeItems: ['builtin:model-management'] },
    });
    expect(container.textContent).toContain('Fast Model');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();
  });

  it('falls back from an excluded category and keeps exclusions in user scope', () => {
    const container = renderPanel(makeState([subDialogSetting()], vi.fn()), {
      initialCategory: 'Model',
      presentation: { excludeItems: ['setting:fast-model'] },
    });
    expect(container.querySelector('nav')?.textContent).not.toContain('Model');
    expect(
      container.querySelector('[aria-current="page"]')?.textContent,
    ).toContain('UI');
    clickUserTab(container);
    // The nav must stay filtered on the User tab too: an exclusion dropped
    // from the user-scope path would return the Model category there.
    expect(container.querySelector('nav')?.textContent).not.toContain('Model');
  });

  it('hides Omni media delivery when all published settings items are excluded', () => {
    const state = makeState(
      [
        {
          ...boolSetting(),
          key: 'omni.enabled',
          label: 'Enable Omni Media Delivery',
          category: 'Experimental',
        },
      ],
      vi.fn(),
    );
    const baseline = renderPanel(state);
    expect(baseline.textContent).toContain('Enable Omni Media Delivery');
    const excluded = renderPanel(state, {
      presentation: { excludeItems: WEB_SHELL_SETTING_ITEM_IDS },
    });
    expect(excluded.querySelectorAll('nav button')).toHaveLength(0);
    expect(excluded.querySelector('[data-slot="empty"]')).toBeTruthy();
    clickUserTab(excluded);
    expect(excluded.querySelectorAll('nav button')).toHaveLength(0);
    expect(excluded.querySelector('[data-slot="empty"]')).toBeTruthy();
  });

  it('shows an empty state when every available item is excluded', () => {
    const container = renderPanel(makeState([subDialogSetting()], vi.fn()), {
      modelManagementSectionProps: makeModelManagement(),
      presentation: { excludeItems: WEB_SHELL_SETTING_ITEM_IDS },
    });
    expect(container.querySelectorAll('nav button')).toHaveLength(0);
    expect(container.querySelector('[data-slot="empty"]')).toBeTruthy();
    const emptyTitle = container.querySelector('[data-slot="empty-title"]');
    const emptyDescription = container.querySelector(
      '[data-slot="empty-description"]',
    );
    expect(emptyTitle?.textContent).toBeTruthy();
    expect(emptyDescription?.textContent ?? null).not.toBe(
      emptyTitle?.textContent,
    );
  });

  it('allows only selected rows in both scopes and falls back from a hidden category', () => {
    const state = makeState(
      [boolSetting(), subDialogSetting(), themeSetting()],
      vi.fn(),
    );
    const baseline = renderPanel(state, { initialCategory: 'General' });
    expect(baseline.textContent).toContain('Test Flag');
    const container = renderPanel(state, {
      initialCategory: 'General',
      modelManagementSectionProps: makeModelManagement(),
      presentation: { includeItems: ['setting:fast-model'] },
    });
    const check = () => {
      expect(container.querySelectorAll('nav button')).toHaveLength(1);
      expect(
        container.querySelector('[aria-current="page"]')?.textContent,
      ).toContain('Model');
      expect(container.textContent).toContain('Fast Model');
      expect(container.textContent).not.toContain('Test Flag');
      expect(container.textContent).not.toContain('Theme');
      expect(
        container.querySelector('[data-testid="model-management"]'),
      ).toBeNull();
    };
    check();
    clickUserTab(container);
    check();
  });

  it.each([
    { includeItems: [] },
    {
      includeItems: ['setting:fast-model'],
      excludeItems: ['setting:fast-model'],
    },
  ] satisfies WebShellSettingsOptions[])(
    'shows the existing empty state in both scopes for %j',
    (presentation) => {
      const container = renderPanel(
        makeState([boolSetting(), subDialogSetting()], vi.fn()),
        {
          modelManagementSectionProps: makeModelManagement(),
          presentation,
        },
      );
      for (const userScope of [false, true]) {
        if (userScope) clickUserTab(container);
        expect(container.querySelectorAll('nav button')).toHaveLength(0);
        expect(container.querySelector('[data-slot="empty"]')).toBeTruthy();
        expect(container.textContent).not.toContain('Test Flag');
        expect(container.textContent).not.toContain('Fast Model');
      }
    },
  );

  it('allows a builtin without showing its sibling or ordinary settings', () => {
    browserNotificationsStub.current = {
      enabled: true,
      permission: 'granted',
      pending: false,
      persistent: true,
      error: false,
      setEnabled: vi.fn(async () => {}),
      refreshPermission: vi.fn(),
      syncLanguage: vi.fn(),
      requestPermissionOnce: vi.fn(),
    };
    const state = makeState([themeSetting()], vi.fn());
    const baseline = renderPanel(state);
    expect(baseline.textContent).toContain('Task notifications');
    const container = renderPanel(state, {
      presentation: { includeItems: ['builtin:chat-width'] },
    });
    for (const userScope of [false, true]) {
      if (userScope) clickUserTab(container);
      expect(container.querySelectorAll('nav button')).toHaveLength(1);
      expect(container.textContent).toContain('Chat width');
      expect(container.textContent).not.toContain('Theme');
      expect(container.textContent).not.toContain('Task notifications');
    }
  });

  it('does not enable unsupported Live setup when allowlisted', () => {
    const setup = { ...liveSetup(false), supported: false };
    const container = renderPanel(makeState([], vi.fn(), setup), {
      presentation: { includeItems: ['builtin:live-setup'] },
    });
    expect(container.querySelectorAll('nav button')).toHaveLength(0);
    expect(container.querySelector('[data-slot="empty"]')).toBeTruthy();
    expect(setup.update).not.toHaveBeenCalled();
  });

  it('preserves default content and counts for an empty exclusion list', () => {
    const state = makeState([subDialogSetting()], vi.fn());
    const options = { modelManagementSectionProps: makeModelManagement() };
    const baseline = renderPanel(state, options);
    const empty = renderPanel(state, {
      ...options,
      presentation: { excludeItems: [] },
    });
    expect(empty.textContent).toBe(baseline.textContent);
    expect(empty.querySelector('nav')?.textContent).toBe(
      baseline.querySelector('nav')?.textContent,
    );
  });

  it('keeps a model-only category when descriptors are absent', () => {
    const container = renderPanel(makeState([], vi.fn()), {
      initialCategory: 'Model',
      modelManagementSectionProps: makeModelManagement(),
    });
    const block = container.querySelector('[data-testid="model-management"]');
    expect(block).toBeTruthy();
    expect(
      container.querySelector('[aria-current="page"]')?.textContent,
    ).toContain('1');
    // With zero ordinary rows the category card is skipped entirely, and the
    // block loses the mt-4 offset that separates it from the card.
    expect(container.querySelector('[data-slot="card"]')).toBeNull();
    expect(block?.parentElement?.className ?? '').not.toContain('mt-4');
  });

  it('does not invent a Model category during the initial settings load', () => {
    const state: SettingsMessageSettingsState = {
      status: undefined,
      settings: [],
      loading: true,
      error: undefined,
      reload: vi.fn(async () => undefined),
      setValue: vi.fn(),
    };
    const container = renderPanel(state, {
      modelManagementSectionProps: makeModelManagement(),
    });
    const navLabels = Array.from(container.querySelectorAll('nav button')).map(
      (button) => button.textContent,
    );
    expect(navLabels.some((text) => text?.includes('Model'))).toBe(false);
  });

  it('counts only ordinary rows in the Model nav badge', () => {
    const modelFallbacksSetting: DaemonSettingDescriptor = {
      key: 'modelFallbacks',
      type: 'string',
      label: 'Model Fallbacks',
      category: 'Model',
      requiresRestart: false,
      default: '',
      values: { effective: '' },
    };
    const container = renderPanel(
      makeState([subDialogSetting(), modelFallbacksSetting], vi.fn()),
      { modelManagementSectionProps: makeModelManagement() },
    );
    const modelNav = Array.from(container.querySelectorAll('nav button')).find(
      (button) => button.textContent?.includes('Model'),
    );
    // Two ordinary Model rows plus the management card: the badge reads 2.
    expect(modelNav?.textContent).toContain('2');
  });

  it('confines the model-management block to the Model category', () => {
    const container = renderPanel(
      makeState([boolSetting(), subDialogSetting()], vi.fn()),
      {
        modelManagementSectionProps: makeModelManagement(),
        initialCategory: 'Model',
      },
    );
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeTruthy();

    const clickCategory = (label: string) => {
      const button = Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((b) => b.textContent?.includes(label));
      if (!button) throw new Error(`category ${label} not found`);
      act(() => {
        button.click();
      });
    };
    clickCategory('General');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeNull();
    clickCategory('Model');
    expect(
      container.querySelector('[data-testid="model-management"]'),
    ).toBeTruthy();
  });

  it.each([
    ['builtin:chat-width', 'UI', 'Chat width', 'Task notifications'],
    ['builtin:browser-notifications', 'UI', 'Task notifications', 'Chat width'],
    ['builtin:live-setup', 'Experimental', 'Qwen Live', undefined],
    ['builtin:local-control', 'Daemon', 'Local Control', undefined],
    ['builtin:model-management', 'Model', 'model-management', undefined],
  ] as const)(
    'excludes only %s while the sibling builtins remain',
    (id, category, label, uiSibling) => {
      browserNotificationsStub.current = {
        enabled: true,
        permission: 'granted',
        pending: false,
        persistent: true,
        error: false,
        setEnabled: vi.fn(async () => {}),
        refreshPermission: vi.fn(),
        syncLanguage: vi.fn(),
        requestPermissionOnce: vi.fn(),
      };
      const container = renderPanel(makeState([], vi.fn(), liveSetup(false)), {
        modelManagementSectionProps: makeModelManagement(),
        presentation: { excludeItems: [id as WebShellSettingItemId] },
      });
      const navText = container.querySelector('nav')?.textContent ?? '';
      if (category === 'UI') {
        // UI stays active by default; the excluded row is gone and the
        // sibling row in the same category remains.
        expect(container.textContent).not.toContain(label);
        expect(container.textContent).toContain(uiSibling ?? '');
        expect(navText).toContain('UI');
      } else {
        // The excluded item was the category's only row, so the category
        // itself leaves the nav.
        expect(navText).not.toContain(category);
      }
      for (const other of ['UI', 'Experimental', 'Daemon', 'Model']) {
        if (other !== category) expect(navText).toContain(other);
      }
    },
  );

  it('filters the connections block by builtin:connections alone', () => {
    const connections = <div data-testid="connections-panel">connections</div>;
    const state = () => makeState([boolSetting()], vi.fn());

    const excluded = renderPanel(state(), {
      initialCategory: 'Connections',
      connections,
      presentation: { excludeItems: ['builtin:connections'] },
    });
    expect(
      excluded.querySelector('[data-testid="connections-panel"]'),
    ).toBeNull();
    expect(excluded.querySelector('nav')?.textContent ?? '').not.toContain(
      'Connections',
    );

    const included = renderPanel(state(), {
      initialCategory: 'Connections',
      connections,
      presentation: { includeItems: ['builtin:connections'] },
    });
    expect(
      included.querySelector('[data-testid="connections-panel"]'),
    ).not.toBeNull();

    const siblingExcluded = renderPanel(state(), {
      initialCategory: 'Connections',
      connections,
      presentation: { excludeItems: ['builtin:model-management'] },
    });
    expect(
      siblingExcluded.querySelector('[data-testid="connections-panel"]'),
    ).not.toBeNull();
  });
});

describe('SettingsMessage P0 scope policy, bounds, rollback, concurrency, and errors', () => {
  function deferredPromise<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function setInputValueAndBlur(input: HTMLInputElement, value: string): void {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
  }

  it.each([
    ['with daemon scopePolicy metadata', true],
    ['without scopePolicy metadata (legacy daemon fallback)', false],
  ] as const)(
    'hides all 6 workspace-restricted settings on Workspace tab and shows them on User tab (%s)',
    (_label, withMetadata) => {
      const restricted: DaemonSettingDescriptor[] = [
        {
          key: 'advisorModel',
          type: 'string',
          label: 'Advisor Model',
          category: 'Model',
          requiresRestart: false,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: '',
          values: { effective: '', user: '', workspace: 'stale-ws' },
        },
        {
          key: 'advisorMaxUses',
          type: 'integer',
          label: 'Advisor Session Call Limit',
          category: 'Model',
          requiresRestart: false,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          minimum: 0,
          default: 3,
          values: { effective: 3, user: 3, workspace: 9 },
        },
        {
          key: 'tools.workflowsEnabled',
          type: 'boolean',
          label: 'Dynamic Workflows',
          category: 'Tools',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: false,
          values: { effective: false, user: false, workspace: true },
        },
        {
          key: 'tools.lspEnabled',
          type: 'boolean',
          label: 'LSP Code Intelligence',
          category: 'Tools',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: false,
          values: { effective: false, user: false, workspace: true },
        },
        {
          key: 'goals.modelProposed',
          type: 'enum',
          label: 'Model-Proposed Goals',
          category: 'Tools',
          requiresRestart: false,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          default: 'alwaysAsk',
          options: [
            { value: 'alwaysAsk', label: 'Always ask' },
            { value: 'disabled', label: 'Disabled' },
          ],
          values: {
            effective: 'alwaysAsk',
            user: 'alwaysAsk',
            workspace: 'disabled',
          },
        },
        {
          key: 'serve.maxSessions',
          type: 'integer',
          label: 'Max Concurrent Sessions',
          category: 'Daemon',
          requiresRestart: true,
          ...(withMetadata ? { scopePolicy: 'user-only' as const } : {}),
          minimum: 0,
          default: 0,
          values: { effective: 0, user: 0, workspace: 10 },
        },
      ];
      const container = renderPanel(
        makeState([boolSetting(), ...restricted], vi.fn()),
      );

      const clickCategory = (label: string) => {
        const btn = Array.from(
          container.querySelectorAll<HTMLButtonElement>('nav button'),
        ).find((b) => b.textContent?.includes(label));
        if (!btn) throw new Error(`category ${label} not found`);
        act(() => btn.click());
      };

      // Model and Tools only contain restricted rows, so both disappear on
      // the Workspace tab instead of showing editable rows that 400.
      const navText = () => container.querySelector('nav')?.textContent ?? '';
      expect(navText()).not.toContain('Model');
      expect(navText()).not.toContain('Tools');
      // Daemon keeps its built-in local-control row, so the restricted numeric
      // row must not add to its badge — and must not render when selected.
      expect(navText()).toContain('Daemon1');
      clickCategory('Daemon');
      expect(
        container.querySelector('input[name="serve.maxSessions"]'),
      ).toBeNull();

      clickUserTab(container);
      expect(navText()).toContain('Model');
      expect(navText()).toContain('Tools');
      expect(navText()).toContain('Daemon2');

      clickCategory('Model');
      expect(
        container.querySelector('input[name="advisorMaxUses"]'),
      ).not.toBeNull();
      expect(container.textContent).toContain('Advisor Model');
      expect(container.textContent).not.toContain('Also modified in Workspace');

      clickCategory('Tools');
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="Dynamic Workflows"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="LSP Code Intelligence"]',
        ),
      ).not.toBeNull();
      expect(
        container.querySelector('button[aria-label="Model-Proposed Goals"]'),
      ).not.toBeNull();
      expect(container.textContent).not.toContain('Also modified in Workspace');

      clickCategory('Daemon');
      expect(
        container.querySelector('input[name="serve.maxSessions"]'),
      ).not.toBeNull();
    },
  );

  it('hides any daemon-declared user-only key on Workspace tab even if not in the legacy fallback list', () => {
    const customUserOnly: DaemonSettingDescriptor = {
      key: 'experimental.futureUserOnlyKey',
      type: 'boolean',
      label: 'Future User Only',
      category: 'General',
      requiresRestart: false,
      scopePolicy: 'user-only',
      default: false,
      values: { effective: false },
    };
    const container = renderPanel(
      makeState([boolSetting(), customUserOnly], vi.fn()),
    );
    expect(
      container.querySelector(
        'button[role="switch"][aria-label="Future User Only"]',
      ),
    ).toBeNull();

    clickUserTab(container);
    expect(
      container.querySelector(
        'button[role="switch"][aria-label="Future User Only"]',
      ),
    ).not.toBeNull();
  });

  it('shows a tighten-only hint on Workspace tab for tighten-only settings and hides it on User tab', () => {
    const tightenOnly: DaemonSettingDescriptor = {
      key: 'tools.workflowNameOnly',
      type: 'boolean',
      label: 'Named Workflows Only',
      category: 'Tools',
      description: 'Allow only named workflows.',
      requiresRestart: false,
      scopePolicy: 'tighten-only',
      default: false,
      values: { effective: false },
    };
    const container = renderPanel(makeState([tightenOnly], vi.fn()), {
      initialCategory: 'Tools',
    });
    expect(container.textContent).toContain(
      'Workspace can only tighten the user setting, not loosen it.',
    );

    clickUserTab(container);
    expect(container.textContent).not.toContain(
      'Workspace can only tighten the user setting, not loosen it.',
    );
  });

  it.each([
    ['tools.workflowNameOnly', 'Named Workflows Only', 'Tools'],
    ['agents.crossSessionMessaging', 'Cross-Session Messaging', 'Agents'],
    ['agents.crossSessionInbound', 'Cross-Session Inbound', 'Agents'],
  ])(
    'shows the tighten-only hint for %s from the legacy fallback when the daemon omits scopePolicy',
    (key, label, category) => {
      const legacyTightenOnly: DaemonSettingDescriptor = {
        key,
        type: 'boolean',
        label,
        category,
        requiresRestart: false,
        default: false,
        values: { effective: false },
      };
      const container = renderPanel(makeState([legacyTightenOnly], vi.fn()), {
        initialCategory: category,
      });
      expect(container.textContent).toContain(
        'Workspace can only tighten the user setting, not loosen it.',
      );

      clickUserTab(container);
      expect(container.textContent).not.toContain(
        'Workspace can only tighten the user setting, not loosen it.',
      );
    },
  );

  it('drops the draft and the inline error on Escape without committing', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) =>
        ({
          key,
          scope,
          value,
          requiresRestart: false,
        }) as DaemonSettingUpdateResult,
    );
    const bounded: DaemonSettingDescriptor = {
      ...integerSetting(),
      minimum: 1,
      maximum: 100,
      values: { effective: 10, workspace: 10 },
    };
    const container = renderPanel(makeState([bounded], setValue), {
      initialCategory: 'Tools',
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    const field = input.closest('[data-slot="field"]')!;

    // Produce a real inline range error first.
    setInputValueAndBlur(input, '500');
    expect(setValue).not.toHaveBeenCalled();
    expect(field.querySelector('[role="alert"]')?.textContent).toBe(
      'Value must be between 1 and 100.',
    );

    // Type a new draft, then Escape: draft resets, error clears, no write.
    // The input must really hold focus, or `.blur()` emits no focusout and the
    // skip-blur guard would never be exercised.
    act(() => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '55');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(input.value).toBe('55');
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(input.value).toBe('10');
    expect(field.querySelector('[role="alert"]')).toBeNull();
    expect(setValue).not.toHaveBeenCalled();
  });

  it('enforces numeric min/max and integer validation locally without calling setValue', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) =>
        ({
          key,
          scope,
          value,
          requiresRestart: false,
        }) as DaemonSettingUpdateResult,
    );
    const boundedInt: DaemonSettingDescriptor = {
      ...integerSetting(),
      minimum: 1,
      maximum: 100,
      values: { effective: 10, workspace: 10 },
    };
    const zeroMinInt: DaemonSettingDescriptor = {
      key: 'worktree.maxRetained',
      type: 'integer',
      label: 'Retained Worktrees',
      category: 'Tools',
      requiresRestart: false,
      minimum: 0,
      default: 15,
      values: { effective: 15, workspace: 15 },
    };
    const container = renderPanel(
      makeState([boundedInt, zeroMinInt], setValue),
      { initialCategory: 'Tools' },
    );

    const boundedInput = container.querySelector<HTMLInputElement>(
      'input[name="tools.webSearch.maxPerSession"]',
    )!;
    const zeroMinInput = container.querySelector<HTMLInputElement>(
      'input[name="worktree.maxRetained"]',
    )!;
    expect(boundedInput.min).toBe('1');
    expect(boundedInput.max).toBe('100');
    expect(boundedInput.step).toBe('1');
    expect(zeroMinInput.min).toBe('0');

    // Out-of-range value rolls back draft and surfaces inline range error.
    setInputValueAndBlur(boundedInput, '500');
    expect(setValue).not.toHaveBeenCalled();
    expect(boundedInput.value).toBe('10');
    expect(boundedInput.getAttribute('aria-invalid')).toBe('true');
    const boundedField = boundedInput.closest('[data-slot="field"]')!;
    expect(boundedField.querySelector('[role="alert"]')?.textContent).toBe(
      'Value must be between 1 and 100.',
    );

    // Editing clears the inline error, and fractional integer is rejected.
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(boundedInput, '2.5');
      boundedInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(boundedField.querySelector('[role="alert"]')).toBeNull();
    act(() => {
      boundedInput.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect(setValue).not.toHaveBeenCalled();
    expect(boundedInput.value).toBe('10');
    expect(boundedField.querySelector('[role="alert"]')?.textContent).toBe(
      'Value must be a whole number.',
    );

    // Lower-bound-only error (minimum: 0) rejects -1 and accepts 0.
    setInputValueAndBlur(zeroMinInput, '-1');
    expect(setValue).not.toHaveBeenCalled();
    expect(zeroMinInput.value).toBe('15');
    expect(
      zeroMinInput
        .closest('[data-slot="field"]')
        ?.querySelector('[role="alert"]')?.textContent,
    ).toBe('Value must be at least 0.');

    await act(async () => {
      setInputValueAndBlur(zeroMinInput, '0');
      await Promise.resolve();
    });
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'worktree.maxRetained',
      0,
    );
  });

  it('rolls back SettingInput draft and shows an inline error when daemon save rejects', async () => {
    const pending = deferredPromise<DaemonSettingUpdateResult>();
    const setValue = vi.fn(() => pending.promise);
    const textSetting: DaemonSettingDescriptor = {
      key: 'worktree.root',
      type: 'string',
      label: 'Worktree Root',
      category: 'Tools',
      requiresRestart: false,
      default: '.qwen/worktrees',
      values: { effective: '.qwen/worktrees', workspace: '.qwen/worktrees' },
    };
    const container = renderPanel(makeState([textSetting], setValue), {
      initialCategory: 'Tools',
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[name="worktree.root"]',
    )!;
    setInputValueAndBlur(input, '../escape');
    expect(setValue).toHaveBeenCalledWith(
      'workspace',
      'worktree.root',
      '../escape',
    );
    // Input stays mounted and disabled with its pending draft while saving.
    expect(input.disabled).toBe(true);
    expect(input.value).toBe('../escape');

    await act(async () => {
      pending.reject(new Error('Path must stay inside repository'));
      await Promise.resolve();
    });

    expect(input.disabled).toBe(false);
    expect(input.value).toBe('.qwen/worktrees');
    const field = input.closest('[data-slot="field"]')!;
    expect(field.querySelector('[role="alert"]')?.textContent).toBe(
      'Path must stay inside repository',
    );
    // Field errors render inline rather than taking over the top banner.
    expect(container.querySelector('[data-slot="alert"]')).toBeNull();
  });

  it('tracks busyKeys independently across concurrent boolean toggles', async () => {
    const first = deferredPromise<DaemonSettingUpdateResult>();
    const second = deferredPromise<DaemonSettingUpdateResult>();
    const setValue = vi.fn((_scope: 'workspace' | 'user', key: string) =>
      key === 'general.flagA' ? first.promise : second.promise,
    );
    const flagA: DaemonSettingDescriptor = {
      ...boolSetting(),
      key: 'general.flagA',
      label: 'Flag A',
    };
    const flagB: DaemonSettingDescriptor = {
      ...boolSetting(),
      key: 'general.flagB',
      label: 'Flag B',
    };
    const container = renderPanel(makeState([flagA, flagB], setValue));

    const switchA = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag A"]',
    )!;
    const switchB = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag B"]',
    )!;

    act(() => switchA.click());
    act(() => switchB.click());

    expect(switchA.disabled).toBe(true);
    expect(switchB.disabled).toBe(true);

    // Resolving A must not clear B's busy state.
    await act(async () => {
      first.resolve({
        key: 'general.flagA',
        scope: 'workspace',
        value: true,
        requiresRestart: false,
      });
      await Promise.resolve();
    });

    expect(switchA.disabled).toBe(false);
    expect(switchB.disabled).toBe(true);

    await act(async () => {
      second.resolve({
        key: 'general.flagB',
        scope: 'workspace',
        value: true,
        requiresRestart: false,
      });
      await Promise.resolve();
    });

    expect(switchB.disabled).toBe(false);
  });

  it('filters scope-hidden rows before computing nav badge counts and leading separators', () => {
    // general.outputLanguage is first in General and hidden on Workspace tab;
    // boolSetting() is second and must become index 0 with no leading separator.
    const container = renderPanel(
      makeState([outputLanguageSetting('auto'), boolSetting()], vi.fn()),
    );

    const generalNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('General'));
    expect(generalNav?.textContent).toBe('General1');

    const card = container.querySelector('[data-slot="card"]')!;
    expect(card.querySelectorAll('[data-slot="separator"]')).toHaveLength(0);

    // Switching to User tab reveals outputLanguage: count becomes 2 with 1 separator.
    clickUserTab(container);
    const generalNavUser = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((button) => button.textContent?.includes('General'));
    expect(generalNavUser?.textContent).toBe('General2');
    const cardUser = container.querySelector('[data-slot="card"]')!;
    expect(cardUser.querySelectorAll('[data-slot="separator"]')).toHaveLength(
      1,
    );
  });

  it('renders a dismissible destructive top alert for load errors and clears inline errors even while restart is pending', async () => {
    const loadErrorState: SettingsMessageSettingsState = {
      status: undefined,
      settings: [],
      loading: false,
      error: new Error('Daemon unreachable'),
      reload: vi.fn(async () => undefined),
      setValue: vi.fn(),
    };
    const errorContainer = renderPanel(loadErrorState);
    const alert = errorContainer.querySelector<HTMLElement>(
      '[data-slot="alert"]',
    );
    expect(alert).not.toBeNull();
    expect(alert?.className).toContain('text-destructive');
    expect(alert?.textContent).toContain('Daemon unreachable');

    const closeBtn = alert!.querySelector<HTMLButtonElement>(
      'button[aria-label="close"]',
    );
    expect(closeBtn).not.toBeNull();
    act(() => closeBtn!.click());
    expect(errorContainer.querySelector('[data-slot="alert"]')).toBeNull();

    // Restart-pending badge must not prevent clearing an inline save error on retry.
    let failNext = true;
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) => {
        if (key === 'general.flagB' && failNext) {
          failNext = false;
          throw new Error('Temporary failure');
        }
        return {
          key,
          scope,
          value,
          requiresRestart: key === 'general.flagA',
        } as DaemonSettingUpdateResult;
      },
    );
    const restartContainer = renderPanel(
      makeState(
        [
          {
            ...boolSetting(),
            key: 'general.flagA',
            label: 'Flag A',
            requiresRestart: true,
          },
          {
            ...boolSetting(),
            key: 'general.flagB',
            label: 'Flag B',
            requiresRestart: false,
          },
        ],
        setValue,
      ),
    );
    const switchA = restartContainer.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag A"]',
    )!;
    const switchB = restartContainer.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Flag B"]',
    )!;

    await act(async () => switchA.click());
    expect(restartContainer.textContent).toContain(
      'This change requires a restart to take effect.',
    );

    await act(async () => switchB.click());
    const fieldB = switchB.closest('[data-slot="field"]')!;
    expect(fieldB.querySelector('[role="alert"]')?.textContent).toBe(
      'Temporary failure',
    );

    await act(async () => switchB.click());
    expect(fieldB.querySelector('[role="alert"]')).toBeNull();
    expect(restartContainer.textContent).toContain(
      'This change requires a restart to take effect.',
    );
  });
});
