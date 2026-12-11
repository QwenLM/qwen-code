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

    // The fastModel sub-dialog Button is the control button inside the
    // settings content section.
    const section = container.querySelector('section');
    const modelButton = Array.from(
      section?.querySelectorAll<HTMLButtonElement>('button') ?? [],
    ).find((b) => !b.hasAttribute('data-reset-setting'));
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

describe('SettingsMessage search, modified filter, reset, scope clarity, and restart details', () => {
  function setSearchValue(container: HTMLElement, value: string) {
    const input = container.querySelector<HTMLInputElement>(
      'input[role="searchbox"]',
    );
    if (!input) throw new Error('searchbox not found');
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return input;
  }

  function multiCategorySettings(): DaemonSettingDescriptor[] {
    return [
      {
        key: 'general.cleanupPeriodDays',
        type: 'number',
        label: 'Session Cleanup Period',
        description: 'Days to retain old conversation logs.',
        category: 'General',
        requiresRestart: false,
        default: 30,
        values: { effective: 14, workspace: 14 },
      },
      {
        key: 'serve.maxSessions',
        type: 'number',
        label: 'Max Live Sessions',
        description: 'Maximum concurrent daemon sessions.',
        category: 'Daemon',
        requiresRestart: true,
        default: 8,
        values: { effective: 12, user: 12 },
      },
      {
        key: 'tools.modeChoice',
        type: 'enum',
        label: 'Execution Policy',
        description: 'Controls how tool runs behave.',
        category: 'Tools',
        requiresRestart: false,
        default: 'balanced',
        options: [
          { value: 'balanced', label: 'Balanced Mode' },
          { value: 'strict-audit', label: 'Strict Audit' },
        ],
        values: { effective: 'balanced' },
      },
      {
        key: 'fastModel',
        type: 'string',
        label: 'Fast Model',
        description: 'Quick model for suggestions.',
        category: 'Model',
        requiresRestart: false,
        default: '',
        values: { effective: 'qwen-flash', workspace: 'qwen-flash' },
      },
    ];
  }

  it('searches across categories by label, description, key, enum option, and browser-local setting, supports clear and Escape', () => {
    const container = renderPanel(makeState(multiCategorySettings(), vi.fn()));

    // Match by raw schema key across categories.
    setSearchValue(container, 'maxSessions');
    expect(container.textContent).toContain('1 matching setting');
    expect(container.textContent).toContain('Max Live Sessions');
    expect(container.textContent).toContain('Daemon');
    expect(container.textContent).not.toContain('Session Cleanup Period');

    // Match by description text.
    setSearchValue(container, 'conversation logs');
    expect(container.textContent).toContain('Session Cleanup Period');
    expect(container.textContent).not.toContain('Max Live Sessions');

    // Match by enum option label.
    setSearchValue(container, 'Strict Audit');
    expect(container.textContent).toContain('Execution Policy');
    expect(container.textContent).toContain('Tools');

    // Match by browser-local setting (Chat width).
    setSearchValue(container, 'chatWidth');
    expect(container.textContent).toContain('Chat width');
    expect(container.textContent).toContain('This browser');

    // Match by theme option label when ui.theme is present.
    const themeContainer = renderPanel(
      makeState(
        [
          ...multiCategorySettings(),
          {
            key: 'ui.theme',
            type: 'string',
            label: 'Theme',
            category: 'UI',
            requiresRestart: false,
            default: 'Qwen Dark',
            values: { effective: 'Qwen Dark' },
          },
        ],
        vi.fn(),
      ),
    );
    setSearchValue(themeContainer, 'light');
    expect(themeContainer.textContent).toContain('Theme');

    // Match empty result -> shows empty state and Clear filters button.
    const input = setSearchValue(container, 'no-such-setting-xyz');
    expect(container.textContent).toContain(
      'No settings match your current search or filter.',
    );
    const clearFiltersButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('Clear filters'));
    expect(clearFiltersButton).toBeTruthy();
    act(() => clearFiltersButton!.click());
    expect(input.value).toBe('');
    expect(container.textContent).toContain('Session Cleanup Period');

    // Pressing Escape inside search clears query without bubbling to window.
    const escapedBubbled = vi.fn();
    window.addEventListener('keydown', escapedBubbled);
    const activeInput = setSearchValue(container, 'maxSessions');
    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      activeInput.dispatchEvent(escapeEvent);
    });
    window.removeEventListener('keydown', escapedBubbled);
    expect(activeInput.value).toBe('');
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(escapedBubbled).not.toHaveBeenCalled();

    // Clear search button clears query.
    setSearchValue(container, 'maxSessions');
    const clearSearch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]',
    );
    expect(clearSearch).toBeTruthy();
    act(() => clearSearch!.click());
    expect(
      container.querySelector<HTMLInputElement>('input[role="searchbox"]')
        ?.value,
    ).toBe('');
  });

  it('never exposes presentation-excluded items through search or modified-only filter', () => {
    const container = renderPanel(makeState(multiCategorySettings(), vi.fn()), {
      presentation: { excludeItems: ['setting:fast-model'] },
    });

    // Only general.cleanupPeriodDays has a workspace override after fastModel is excluded.
    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.textContent).toContain('1');

    setSearchValue(container, 'fastModel');
    expect(container.textContent).toContain(
      'No settings match your current search or filter.',
    );
    expect(container.textContent).not.toContain('Fast Model');

    act(() => {
      setSearchValue(container, '');
      filterButton?.click();
    });
    expect(container.textContent).toContain('Session Cleanup Period');
    expect(container.textContent).not.toContain('Fast Model');
  });

  it('filters to modified-only settings per active scope and clears filters on nav click', () => {
    const container = renderPanel(makeState(multiCategorySettings(), vi.fn()));

    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.getAttribute('aria-pressed')).toBe('false');
    expect(filterButton?.textContent).toContain('2');

    act(() => filterButton?.click());
    expect(filterButton?.getAttribute('aria-pressed')).toBe('true');
    expect(container.textContent).toContain('2 matching settings');
    expect(container.textContent).toContain('Session Cleanup Period');
    expect(container.textContent).toContain('Fast Model');
    expect(container.textContent).not.toContain('Max Live Sessions');

    // Switching to User tab keeps modified-only active and switches to User overrides.
    clickUserTab(container);
    expect(filterButton?.textContent).toContain('1');
    expect(container.textContent).toContain('1 matching setting');
    expect(container.textContent).toContain('Max Live Sessions');
    expect(container.textContent).not.toContain('Session Cleanup Period');

    // Clicking a nav category clears the filter and opens that category.
    const toolsNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Tools'));
    act(() => toolsNav?.click());
    expect(filterButton?.getAttribute('aria-pressed')).toBe('false');
    expect(container.textContent).toContain('Execution Policy');
  });

  it('resets a single overridden setting, reloads, updates restart details, and hides reset on read-only or non-overridden rows', async () => {
    const unsetValue = vi.fn(async () => ({
      key: 'serve.maxSessions',
      scope: 'user' as const,
      unset: true,
      requiresRestart: true,
    }));
    const readOnlyOutputLang: DaemonSettingDescriptor = {
      ...outputLanguageSetting('English'),
      values: { effective: 'English', user: 'English' },
    };
    const state = makeState(
      [...multiCategorySettings(), readOnlyOutputLang],
      vi.fn(),
      undefined,
      unsetValue,
    );
    const container = renderPanel(state);

    // Row title lives in its own element so exact-text locators stay clean even
    // when badges render beside it.
    const cleanupTitle = Array.from(
      container.querySelectorAll<HTMLSpanElement>('section span'),
    ).find((span) => span.textContent === 'Session Cleanup Period');
    expect(cleanupTitle).not.toBeUndefined();

    // Workspace tab: cleanupPeriodDays is overridden -> shows Reset + Default hint;
    // tools.modeChoice uses default -> shows Default badge and NO Reset button.
    expect(
      container.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
    expect(container.textContent).toContain('Default: 30');

    const toolsNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Tools'));
    act(() => toolsNav?.click());
    expect(
      container.querySelector('[data-reset-setting="tools.modeChoice"]'),
    ).toBeNull();
    expect(container.textContent).toContain('Default');

    // Workspace tab: serve.maxSessions is overridden only in User -> shows Inherited from User.
    const daemonNavWs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Daemon'));
    act(() => daemonNavWs?.click());
    expect(container.textContent).toContain('Inherited from User');

    // Switch to User tab: outputLanguage is read-only -> never renders Reset.
    clickUserTab(container);
    const generalNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('General'));
    act(() => generalNav?.click());
    expect(
      container.querySelector('[data-reset-setting="general.outputLanguage"]'),
    ).toBeNull();
    // cleanupPeriodDays is overridden only in workspace -> User tab shows Overridden in Workspace.
    expect(container.textContent).toContain('Overridden in Workspace');

    // Switch to Daemon tab -> serve.maxSessions has a User override and requiresRestart.
    const daemonNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Daemon'));
    act(() => daemonNav?.click());
    expect(container.textContent).toContain('Restart required');
    expect(container.textContent).not.toContain(
      'This change requires a restart to take effect.',
    );

    const resetBtn = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="serve.maxSessions"]',
    );
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(unsetValue).toHaveBeenCalledWith('user', 'serve.maxSessions');
    expect(state.reload).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(
      'This change requires a restart to take effect.',
    );
    expect(container.textContent).toContain('Pending: Max Live Sessions');
  });

  it('degrades gracefully when an older daemon returns 404 or 405 on unset, and surfaces non-404 errors', async () => {
    for (const status of [404, 405]) {
      const unsupportedError = Object.assign(new Error(`HTTP ${status}`), {
        status,
      });
      const unsetUnsupported = vi.fn(async () => {
        throw unsupportedError;
      });
      const container = renderPanel(
        makeState(
          multiCategorySettings(),
          vi.fn(),
          undefined,
          unsetUnsupported,
        ),
      );

      const resetBtn = container.querySelector<HTMLButtonElement>(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      );
      await act(async () => {
        resetBtn!.click();
        await Promise.resolve();
      });

      expect(container.textContent).toContain(
        'Resetting overrides requires a newer daemon.',
      );
      expect(
        container.querySelector(
          '[data-reset-setting="general.cleanupPeriodDays"]',
        ),
      ).toBeNull();
    }

    // Ordinary failure displays error message and keeps reset available to retry.
    const unsetFailed = vi.fn(async () => {
      throw new Error('Workspace is not trusted.');
    });
    const failContainer = renderPanel(
      makeState(multiCategorySettings(), vi.fn(), undefined, unsetFailed),
    );
    const failResetBtn = failContainer.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.cleanupPeriodDays"]',
    );
    await act(async () => {
      failResetBtn!.click();
      await Promise.resolve();
    });
    expect(failContainer.textContent).toContain('Workspace is not trusted.');
    expect(
      failContainer.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('shows all scope distinctions, target file hints, and updates non-embedded subtitle dynamically', () => {
    const container = renderPanel(
      makeState(multiCategorySettings(), vi.fn(), liveSetup(true)),
      { embedded: false },
    );

    // Non-embedded header subtitle starts on Workspace and shows workspace target file hint.
    const subtitle = () =>
      container.querySelector('h2')?.nextElementSibling?.textContent;
    expect(subtitle()).toBe('Workspace');
    expect(container.textContent).toContain(
      'Saved to this workspace (.qwen/settings.json).',
    );

    // Switching to User tab updates non-embedded subtitle and target file hint.
    clickUserTab(container);
    expect(subtitle()).toBe('User');
    expect(container.textContent).toContain(
      'Saved globally for all workspaces (~/.qwen/settings.json).',
    );

    // UI category shows browser-local badge on Chat width inside the content pane.
    const uiNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('UI'));
    act(() => uiNav?.click());
    expect(container.querySelector('section')?.textContent).toContain(
      'This browser',
    );

    // Experimental category shows Daemon badge on Live Voice card inside the content pane
    // (scoped to <section> so the sidebar's Daemon category button cannot satisfy it).
    const expNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Experimental'));
    act(() => expNav?.click());
    expect(container.querySelector('section')?.textContent).toContain('Daemon');
  });

  it('lists every pending restart setting by name in the top banner and keeps it visible across categories', async () => {
    const setValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string, value: unknown) => ({
        key,
        scope,
        value,
        requiresRestart: true,
      }),
    );
    const settings: DaemonSettingDescriptor[] = [
      {
        key: 'general.alphaFlag',
        type: 'boolean',
        label: 'Alpha Restart Flag',
        category: 'General',
        requiresRestart: true,
        default: false,
        values: { effective: false },
      },
      {
        key: 'general.betaFlag',
        type: 'boolean',
        label: 'Beta Restart Flag',
        category: 'General',
        requiresRestart: true,
        default: false,
        values: { effective: false },
      },
    ];
    const container = renderPanel(makeState(settings, setValue), {
      archivedSessions: <div data-testid="archive-slot">archived</div>,
    });

    const switches = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button[role="switch"]'),
    );
    expect(switches).toHaveLength(2);

    await act(async () => {
      switches[0]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      switches[1]!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain(
      'Pending: Alpha Restart Flag, Beta Restart Flag',
    );

    // Switching to Archived keeps the detailed pending restart notice visible.
    const archivedNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('Archived'));
    act(() => archivedNav?.click());
    expect(container.textContent).toContain(
      'This change requires a restart to take effect.',
    );
    expect(container.textContent).toContain(
      'Pending: Alpha Restart Flag, Beta Restart Flag',
    );
  });

  it('counts, filters, and offers Reset for falsy (false and 0) scope overrides', () => {
    const unsetValue = vi.fn(async () => ({
      key: 'general.cleanupPeriodDays',
      scope: 'workspace' as const,
      unset: true,
      requiresRestart: false,
    }));
    const falsySettings: DaemonSettingDescriptor[] = [
      {
        key: 'general.showSessionRecap',
        type: 'boolean',
        label: 'Show Session Recap',
        category: 'General',
        requiresRestart: false,
        default: true,
        values: { effective: false, workspace: false },
      },
      {
        key: 'general.cleanupPeriodDays',
        type: 'number',
        label: 'Session Cleanup Period',
        category: 'General',
        requiresRestart: false,
        default: 30,
        values: { effective: 0, workspace: 0 },
      },
      {
        key: 'tools.modeChoice',
        type: 'enum',
        label: 'Execution Policy',
        category: 'Tools',
        requiresRestart: false,
        default: 'balanced',
        values: { effective: 'balanced' },
      },
    ];
    const container = renderPanel(
      makeState(falsySettings, vi.fn(), undefined, unsetValue),
    );

    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.textContent).toContain('2');

    act(() => filterButton?.click());
    const section = container.querySelector('section');
    expect(section?.textContent).toContain('Show Session Recap');
    expect(section?.textContent).toContain('Session Cleanup Period');
    expect(section?.textContent).not.toContain('Execution Policy');
    expect(
      section?.querySelector('[data-reset-setting="general.showSessionRecap"]'),
    ).not.toBeNull();
    expect(
      section?.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('gates Reset and Modified-only count by descriptor writableScopes', async () => {
    const unsetValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string) => ({
        key,
        scope,
        unset: true,
        requiresRestart: false,
      }),
    );
    const restricted: DaemonSettingDescriptor[] = [
      {
        key: 'serve.maxSessions',
        type: 'number',
        label: 'Max Live Sessions',
        category: 'Daemon',
        requiresRestart: false,
        default: 8,
        writableScopes: ['user'],
        values: { effective: 12, workspace: 6, user: 12 },
      },
    ];
    const container = renderPanel(
      makeState(restricted, vi.fn(), undefined, unsetValue),
    );

    // Workspace tab: serve.maxSessions is user-only, so a stale workspace entry
    // must not count in Modified-only, must not claim a Workspace override, and
    // must not expose a broken Reset button.
    const filterButton = container.querySelector<HTMLButtonElement>(
      '[data-filter-modified-only]',
    );
    expect(filterButton?.textContent).toContain('0');
    expect(
      container.querySelector('[data-reset-setting="serve.maxSessions"]'),
    ).toBeNull();
    expect(container.querySelector('section')?.textContent).toContain(
      'Inherited from User',
    );
    expect(container.querySelector('section')?.textContent).not.toContain(
      '(Also modified in User)',
    );

    // User tab: serve.maxSessions is writable at user scope -> counted and resettable,
    // and must not falsely report the stripped workspace entry as "(Also modified in Workspace)".
    clickUserTab(container);
    expect(filterButton?.textContent).toContain('1');
    expect(container.querySelector('section')?.textContent).not.toContain(
      '(Also modified in Workspace)',
    );
    const userReset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="serve.maxSessions"]',
    );
    expect(userReset).not.toBeNull();
    await act(async () => {
      userReset!.click();
      await Promise.resolve();
    });
    expect(unsetValue).toHaveBeenCalledWith('user', 'serve.maxSessions');
  });

  it('hides Reset at user scope for a descriptor that declares no writable scope', () => {
    const unsetValue = vi.fn(
      async (scope: 'workspace' | 'user', key: string) => ({
        key,
        scope,
        unset: true,
        requiresRestart: false,
      }),
    );
    // general.outputLanguage is the real writableScopes: [] shape. Its key is
    // also non-resettable by name, so only the descriptor field can pin the
    // writableScopes branch itself.
    const readOnly: DaemonSettingDescriptor = {
      ...outputLanguageSetting('English'),
      writableScopes: [],
      values: { effective: 'English', user: 'English' },
    };
    const writableSibling: DaemonSettingDescriptor = {
      key: 'general.cleanupPeriodDays',
      type: 'number',
      label: 'Session Cleanup Period',
      category: 'General',
      requiresRestart: false,
      default: 30,
      values: { effective: 14, user: 14 },
    };
    const container = renderPanel(
      makeState([readOnly, writableSibling], vi.fn(), undefined, unsetValue),
    );

    clickUserTab(container);
    const generalNav = Array.from(
      container.querySelectorAll<HTMLButtonElement>('nav button'),
    ).find((b) => b.textContent?.includes('General'));
    act(() => generalNav?.click());

    expect(
      container.querySelector('[data-reset-setting="general.outputLanguage"]'),
    ).toBeNull();
    // The sibling proves the row set rendered with Reset available, so the
    // absence above is the scope predicate rather than an empty panel.
    expect(
      container.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('matches Local Control and Live Voice cards in cross-category search and announces result counts in a live status region', () => {
    const container = renderPanel(
      makeState(multiCategorySettings(), vi.fn(), liveSetup(true)),
    );

    setSearchValue(container, 'local control');
    const section = container.querySelector('section');
    const statusRegion = section?.querySelector('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion?.textContent).toBe('1 matching setting');
    expect(section?.textContent).toContain('Local Control');
    expect(section?.textContent).not.toContain('No settings match');

    setSearchValue(container, 'Qwen Live');
    expect(section?.querySelector('[role="status"]')?.textContent).toBe(
      '1 matching setting',
    );
    expect(section?.textContent).toContain('Qwen Live');
  });

  it('tracks concurrent in-flight resets independently via per-key busyKeys', async () => {
    let resolveFirst!: (value: {
      key: string;
      scope: 'workspace';
      unset: boolean;
      requiresRestart: boolean;
    }) => void;
    let resolveSecond!: (value: {
      key: string;
      scope: 'workspace';
      unset: boolean;
      requiresRestart: boolean;
    }) => void;
    const unsetValue = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const twoOverridden: DaemonSettingDescriptor[] = [
      {
        key: 'general.alpha',
        type: 'number',
        label: 'Alpha Limit',
        category: 'General',
        requiresRestart: false,
        default: 10,
        values: { effective: 20, workspace: 20 },
      },
      {
        key: 'general.beta',
        type: 'number',
        label: 'Beta Limit',
        category: 'General',
        requiresRestart: false,
        default: 5,
        values: { effective: 15, workspace: 15 },
      },
    ];
    const container = renderPanel(
      makeState(twoOverridden, vi.fn(), undefined, unsetValue),
    );

    const alphaReset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.alpha"]',
    );
    const betaReset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.beta"]',
    );
    expect(alphaReset).not.toBeNull();
    expect(betaReset).not.toBeNull();

    // Start both resets concurrently: both rows must stay busy simultaneously.
    act(() => alphaReset!.click());
    expect(
      container.querySelector('[data-reset-setting="general.alpha"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-reset-setting="general.beta"]'),
    ).not.toBeNull();

    act(() => betaReset!.click());
    expect(
      container.querySelector('[data-reset-setting="general.alpha"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-reset-setting="general.beta"]'),
    ).toBeNull();
    expect(unsetValue).toHaveBeenCalledTimes(2);

    // Settling alpha must leave beta busy (not clear beta's spinner).
    await act(async () => {
      resolveFirst({
        key: 'general.alpha',
        scope: 'workspace',
        unset: true,
        requiresRestart: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-reset-setting="general.alpha"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-reset-setting="general.beta"]'),
    ).toBeNull();

    await act(async () => {
      resolveSecond({
        key: 'general.beta',
        scope: 'workspace',
        unset: true,
        requiresRestart: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-reset-setting="general.beta"]'),
    ).not.toBeNull();
  });

  it('suppresses a duplicate reset for the same key while its request is in flight', async () => {
    let resolveReset!: (value: {
      key: string;
      scope: 'workspace';
      unset: boolean;
      requiresRestart: boolean;
    }) => void;
    const unsetValue = vi.fn(
      () =>
        new Promise<{
          key: string;
          scope: 'workspace';
          unset: boolean;
          requiresRestart: boolean;
        }>((resolve) => {
          resolveReset = resolve;
        }),
    );
    const container = renderPanel(
      makeState(
        [
          {
            key: 'general.cleanupPeriodDays',
            type: 'number',
            label: 'Cleanup Period (days)',
            category: 'General',
            requiresRestart: false,
            default: 30,
            values: { effective: 7, workspace: 7 },
          },
        ],
        vi.fn(),
        undefined,
        unsetValue,
      ),
    );

    const reset = container.querySelector<HTMLButtonElement>(
      '[data-reset-setting="general.cleanupPeriodDays"]',
    );
    expect(reset).not.toBeNull();
    // Two activations in the same batch reach the handler before React swaps
    // the control for a spinner, so only the in-flight key guard can dedupe them.
    act(() => {
      reset!.click();
      reset!.click();
    });
    expect(unsetValue).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).toBeNull();

    await act(async () => {
      resolveReset({
        key: 'general.cleanupPeriodDays',
        scope: 'workspace',
        unset: true,
        requiresRestart: false,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(unsetValue).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector(
        '[data-reset-setting="general.cleanupPeriodDays"]',
      ),
    ).not.toBeNull();
  });

  it('counts only rows visible in the active scope in the category nav badge', () => {
    const generalRows: DaemonSettingDescriptor[] = [
      outputLanguageSetting('English'),
      {
        key: 'general.cleanupPeriodDays',
        type: 'number',
        label: 'Cleanup Period (days)',
        category: 'General',
        requiresRestart: false,
        default: 30,
        values: { effective: 30 },
      },
    ];
    const container = renderPanel(makeState(generalRows, vi.fn()));

    const generalNav = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('nav button'),
      ).find((button) => button.textContent?.includes('General'));
    const generalRowCount = () =>
      container.querySelectorAll('section [data-slot="field"]').length;

    // Workspace tab hides the user-only output language row, so the badge must
    // read 1 (matching the single rendered row), not the raw 2 items.
    expect(generalNav()?.textContent).toContain('1');
    expect(generalNav()?.textContent).not.toContain('2');
    expect(generalRowCount()).toBe(1);

    // User tab renders both rows, so the badge follows to 2.
    clickUserTab(container);
    expect(generalNav()?.textContent).toContain('2');
    expect(generalRowCount()).toBe(2);
  });
});
