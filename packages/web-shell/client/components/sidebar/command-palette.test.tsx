/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/web-shell/daemon-react-sdk';
import type { CommandInfo } from '../../adapters/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { SettingsMessage } from '../messages/SettingsMessage';
import {
  clearPaletteStore,
  recordPaletteUsage,
  togglePalettePin,
} from './command-palette-frecency';
import { createPaletteTranslator } from './command-palette-i18n';
import type { CommandPaletteContextProps } from './command-palette-items';
import { CommandPaletteRow } from './CommandPaletteParts';
import { SessionSearchDialog } from './SessionSearchDialog';
import { useCommandPaletteShortcut } from './use-command-palette-shortcut';
import { useSessionSearch } from './use-session-search';

vi.mock('./use-session-search', () => ({ useSessionSearch: vi.fn() }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type DialogProps = ComponentProps<typeof SessionSearchDialog>;

function makeSetting(
  overrides: Partial<DaemonSettingDescriptor> & {
    key: string;
    category: string;
  },
): DaemonSettingDescriptor {
  return {
    type: 'boolean',
    label: overrides.key,
    description: '',
    default: false,
    values: { effective: false },
    requiresRestart: false,
    ...overrides,
  } as DaemonSettingDescriptor;
}

const SAMPLE_SETTINGS: DaemonSettingDescriptor[] = [
  makeSetting({
    key: 'ui.theme',
    category: 'UI',
    type: 'enum',
    label: 'Theme',
    description: 'Color theme for the interface',
    options: [
      { value: 'light', label: 'Light' },
      { value: 'dark', label: 'Dark' },
    ],
  }),
  makeSetting({
    key: 'serve.maxSessions',
    category: 'Daemon',
    type: 'number',
    label: 'Max sessions',
    description: 'Maximum concurrent sessions',
    scopePolicy: 'user-only',
  }),
  makeSetting({
    key: 'model.reasoningEffort',
    category: 'Model',
    type: 'enum',
    label: 'Reasoning effort',
    description: 'Controls thinking budget',
    options: [
      { value: 'low', label: 'Low' },
      { value: 'high', label: 'High' },
    ],
  }),
];

const SAMPLE_COMMANDS: CommandInfo[] = [
  {
    name: 'review',
    description: 'Run code review on current changes',
    source: 'custom-command',
    displayCategory: 'custom',
    argumentHint: '<pr-number>',
  },
  {
    name: 'compress',
    description: 'Compress conversation context',
    source: 'builtin-command',
    displayCategory: 'system',
    autoSubmit: true,
  },
  {
    name: 'triage',
    description: 'Triage GitHub issues and PRs',
    source: 'skill',
    displayCategory: 'skill',
  },
];

let root: Root;
let container: HTMLDivElement;
let portal: HTMLDivElement;
let trigger: HTMLButtonElement;
let search: ReturnType<typeof useSessionSearch>;
let palette: CommandPaletteContextProps;
let dialogProps: DialogProps;

function Host({
  options,
  language = 'en',
}: {
  options: DialogProps;
  language?: WebShellLanguage;
}) {
  const [open, setOpen] = useState(true);
  return (
    <I18nProvider language={language}>
      <WebShellPortalRootContext.Provider value={portal}>
        {open && (
          <SessionSearchDialog
            {...options}
            onClose={() => {
              options.onClose();
              setOpen(false);
            }}
          />
        )}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

let renderNonce = 0;

async function renderDialog(
  overrides: Partial<DialogProps> = {},
  language: WebShellLanguage = 'en',
) {
  renderNonce += 1;
  await act(async () =>
    root.render(
      <Host
        key={renderNonce}
        options={{ ...dialogProps, ...overrides }}
        language={language}
      />,
    ),
  );
}

function getInput() {
  return portal.querySelector<HTMLInputElement>('input')!;
}

async function typeQuery(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(getInput(), value);
    getInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function pressKey(key: string, init: KeyboardEventInit = {}) {
  let event!: KeyboardEvent;
  await act(async () => {
    event = new KeyboardEvent('keydown', {
      key,
      bubbles: true,
      cancelable: true,
      ...init,
    });
    getInput().dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  clearPaletteStore();
  container = document.createElement('div');
  portal = document.createElement('div');
  trigger = document.createElement('button');
  trigger.textContent = 'Trigger';
  document.body.append(container, portal, trigger);
  trigger.focus();
  root = createRoot(container);

  search = {
    entries: [
      {
        session: { sessionId: 'sess-1', displayName: 'Refactor auth flow' },
        workspaceCwd: '/repo-a',
      },
      {
        session: { sessionId: 'sess-2', displayName: 'Fix CSS alignment' },
        workspaceCwd: '/repo-b',
      },
    ],
    loading: false,
    failed: false,
    retry: vi.fn(),
    progress: undefined,
    stopped: false,
    stop: vi.fn(),
  };
  vi.mocked(useSessionSearch).mockImplementation(() => search);

  palette = {
    workspaceSettings: SAMPLE_SETTINGS,
    settingsAvailable: true,
    workspaceSettingsWritable: true,
    hasLiveSetup: false,
    hasModelManagement: true,
    commands: SAMPLE_COMMANDS,
    onOpenSettingTarget: vi.fn(),
    onRunCommand: vi.fn(),
    onNewSession: vi.fn(() => true),
    onSelectWorkspace: vi.fn(),
    selectedWorkspaceCwd: '/repo-a',
    onOpenSettings: vi.fn(),
    onOpenSkills: vi.fn(),
    onOpenScheduledTasks: vi.fn(),
    onOpenEventInbox: vi.fn(),
    onOpenTokenUsage: vi.fn(),
  };

  dialogProps = {
    client: {} as NonNullable<DialogProps['client']>,
    initialSessions: [],
    workspaces: [
      { cwd: '/repo-a', displayName: 'Repo A' },
      { cwd: '/repo-b', displayName: 'Repo B' },
    ],
    includeStandalone: false,
    organizationEnabled: true,
    qualified: true,
    catalogKey: '',
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onQueryChange: vi.fn(),
    restoreFocus: trigger,
    commandPalette: palette,
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  portal.remove();
  trigger.remove();
  clearPaletteStore();
  vi.clearAllMocks();
});

describe('unified Cmd+K command palette', () => {
  it('shows pinned items, frecency items, quick actions, and recent sessions on empty query and supports one-step keyboard execution', async () => {
    const now = Date.now();
    togglePalettePin('action:open-event-inbox');
    recordPaletteUsage('command:review', now);
    recordPaletteUsage('command:review', now);
    recordPaletteUsage('action:open-skills', now - 10_000);

    await renderDialog();

    const sections = Array.from(
      portal.querySelectorAll<HTMLElement>('[data-palette-section]'),
    ).map((el) => el.dataset['paletteSection']);
    expect(sections).toEqual(['pinned', 'frequent', 'quick-actions']);

    const options = Array.from(
      portal.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    expect(options[0]!.dataset['paletteItemId']).toBe(
      'action:open-event-inbox',
    );
    expect(options[1]!.dataset['paletteItemId']).toBe('command:review');
    expect(options[2]!.dataset['paletteItemId']).toBe('action:open-skills');
    // Recent sessions stay reachable below local groups.
    expect(portal.textContent).toContain('Refactor auth flow');

    // Navigate down to Frequent (/review) and press Enter -> inserts command and closes dialog.
    await pressKey('ArrowDown');
    await pressKey('Enter');
    expect(palette.onRunCommand).toHaveBeenCalledExactlyOnceWith(
      SAMPLE_COMMANDS[0],
      'insert',
    );
    expect(dialogProps.onClose).toHaveBeenCalledOnce();
  });

  it('matches settings via settings-search.ts, opens target setting with user scope when user-only, and keeps streaming sessions below', async () => {
    await renderDialog();
    await typeQuery('maxSessions');

    const settingOption = portal.querySelector<HTMLElement>(
      '[data-palette-item-id="setting:serve.maxSessions"]',
    );
    expect(settingOption).not.toBeNull();
    // Streaming session results remain rendered in the same listbox.
    expect(portal.textContent).toContain('Refactor auth flow');

    await act(async () => {
      settingOption!.click();
    });

    expect(palette.onOpenSettingTarget).toHaveBeenCalledExactlyOnceWith({
      category: 'Daemon',
      targetId: 'setting:serve.maxSessions',
      scope: 'user',
    });
    expect(dialogProps.onClose).toHaveBeenCalledOnce();
  });

  it('matches local browser settings in Chinese (e.g. 关怀模式 / 语速) through settings-search.ts', async () => {
    await renderDialog({}, 'zh-CN');
    await typeQuery('关怀模式');

    const careModeOption = portal.querySelector<HTMLElement>(
      '[data-palette-item-id="setting:local:careMode"]',
    );
    expect(careModeOption).not.toBeNull();

    await act(async () => {
      careModeOption!.click();
    });
    expect(palette.onOpenSettingTarget).toHaveBeenCalledExactlyOnceWith({
      category: 'UI',
      targetId: 'local:careMode',
    });
  });

  it('matches slash commands with or without leading slash, auto-executes autoSubmit commands, and supports Cmd/Ctrl+Enter force execute', async () => {
    await renderDialog();
    await typeQuery('/compress');

    const compressRow = portal.querySelector<HTMLElement>(
      '[data-palette-item-id="command:compress"]',
    );
    expect(compressRow).not.toBeNull();
    await act(async () => {
      compressRow!.click();
    });
    expect(palette.onRunCommand).toHaveBeenCalledExactlyOnceWith(
      SAMPLE_COMMANDS[1],
      'execute',
    );

    vi.mocked(palette.onRunCommand!).mockClear();
    vi.mocked(dialogProps.onClose).mockClear();

    await renderDialog();
    await typeQuery('review');
    expect(
      portal
        .querySelector('[role="option"][aria-selected="true"]')
        ?.getAttribute('data-palette-item-id'),
    ).toBe('command:review');

    await pressKey('Enter', { metaKey: true });
    expect(palette.onRunCommand).toHaveBeenCalledExactlyOnceWith(
      SAMPLE_COMMANDS[0],
      'execute',
    );
  });

  it('switches filter tabs (all / sessions / settings / commands), updates counts, and hides session chrome on non-session tabs', async () => {
    search = {
      ...search,
      loading: true,
      progress: {
        stage: 'content',
        completedWorkspaces: 1,
        totalWorkspaces: 2,
        timedOutWorkspaces: [],
        truncatedWorkspaces: [],
      },
    };
    vi.mocked(useSessionSearch).mockImplementation(() => search);
    await renderDialog();
    await typeQuery('theme');

    const tablist = portal.querySelector('[role="tablist"]')!;
    expect(tablist).not.toBeNull();
    const countBadge = (filter: string) => {
      const tab = portal.querySelector(`[data-palette-filter="${filter}"]`);
      const badges = tab
        ? Array.from(tab.querySelectorAll('span')).slice(1)
        : [];
      return badges[0]?.textContent ?? null;
    };
    expect(countBadge('all')).toBe('3');
    expect(countBadge('sessions')).toBe('2');
    expect(countBadge('settings')).toBe('1');
    expect(countBadge('commands')).toBeNull();
    expect(
      portal.querySelector(
        '[role="region"][aria-label="Searching conversations"]',
      ),
    ).not.toBeNull();

    const settingsTab = portal.querySelector<HTMLButtonElement>(
      '[data-palette-filter="settings"]',
    )!;
    await act(async () => settingsTab.click());
    expect(settingsTab.getAttribute('aria-selected')).toBe('true');
    // Session progress bar & workspace scope switcher are hidden in settings tab.
    expect(
      portal.querySelector(
        '[role="region"][aria-label="Searching conversations"]',
      ),
    ).toBeNull();
    expect(portal.querySelector('[role="group"]')).toBeNull();
    expect(
      portal.querySelector('[data-palette-item-id="setting:ui.theme"]'),
    ).not.toBeNull();
    expect(portal.textContent).not.toContain('Refactor auth flow');

    const sessionsTab = portal.querySelector<HTMLButtonElement>(
      '[data-palette-filter="sessions"]',
    )!;
    await act(async () => sessionsTab.click());
    expect(sessionsTab.getAttribute('aria-selected')).toBe('true');
    expect(portal.textContent).toContain('Refactor auth flow');
    expect(portal.textContent).toContain('Fix CSS alignment');
    expect(
      portal.querySelector('[data-palette-item-id="setting:ui.theme"]'),
    ).toBeNull();

    const commandsTab = portal.querySelector<HTMLButtonElement>(
      '[data-palette-filter="commands"]',
    )!;
    await act(async () => commandsTab.click());
    await typeQuery('Repo B');
    const switchWs = portal.querySelector<HTMLElement>(
      '[data-palette-item-id="action:switch-workspace:/repo-b"]',
    );
    expect(switchWs).not.toBeNull();
    await act(async () => switchWs!.click());
    expect(palette.onSelectWorkspace).toHaveBeenCalledExactlyOnceWith(
      '/repo-b',
    );
  });

  it('toggles pin without closing or activating the row and moves the item into Pinned', async () => {
    await renderDialog();
    await typeQuery('theme');

    const pinButton = portal.querySelector<HTMLButtonElement>(
      '[data-palette-pin="setting:ui.theme"]',
    )!;
    expect(pinButton.getAttribute('aria-pressed')).toBe('false');

    await act(async () => pinButton.click());
    expect(palette.onOpenSettingTarget).not.toHaveBeenCalled();
    expect(dialogProps.onClose).not.toHaveBeenCalled();
    expect(
      portal
        .querySelector('[data-palette-pin="setting:ui.theme"]')
        ?.getAttribute('aria-pressed'),
    ).toBe('true');

    // Clear query -> setting:ui.theme appears first inside the Pinned section.
    await typeQuery('');
    const pinnedSection = portal.querySelector(
      '[data-palette-section="pinned"]',
    )!;
    expect(
      pinnedSection.querySelector('[data-palette-item-id="setting:ui.theme"]'),
    ).not.toBeNull();

    // Unpin removes it from Pinned.
    const unpinButton = pinnedSection.querySelector<HTMLButtonElement>(
      '[data-palette-pin="setting:ui.theme"]',
    )!;
    await act(async () => unpinButton.click());
    expect(portal.querySelector('[data-palette-section="pinned"]')).toBeNull();
  });

  it('forwards refs on CommandPaletteRow and preserves mobile touch target classes and drawer markers', async () => {
    const rowRef = createRef<HTMLDivElement>();
    const pt = createPaletteTranslator('en');
    await act(async () =>
      root.render(
        <CommandPaletteRow
          ref={rowRef}
          id="row-0"
          item={{
            kind: 'action',
            id: 'action:new-session',
            title: 'New session',
            description: 'Start a fresh conversation',
            keywords: ['new'],
            defaultPriority: 100,
            pinnable: true,
            icon: 'new-session',
            run: vi.fn(),
          }}
          query=""
          active
          keyboardNavigating={false}
          pinned={false}
          onActivate={vi.fn()}
          onHover={vi.fn()}
          onTogglePin={vi.fn()}
          pt={pt}
        />,
      ),
    );
    expect(rowRef.current).toBeInstanceOf(HTMLDivElement);
    expect(rowRef.current?.className).toContain('max-md:min-h-12');
    expect(
      rowRef.current?.querySelector('[data-palette-pin]')?.className,
    ).toContain('max-md:size-9');

    await renderDialog();
    const dialog = portal.querySelector('[role="dialog"]')!;
    expect(dialog.hasAttribute('data-web-shell-dialog')).toBe(true);
    expect(dialog.hasAttribute('data-keyboard-scope')).toBe(true);
  });

  it('binds Cmd/Ctrl+K globally to toggle the palette while respecting editable, terminal, and modal guards', async () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();

    function ShortcutHarness({
      open,
      disabled = false,
    }: {
      open: boolean;
      disabled?: boolean;
    }) {
      useCommandPaletteShortcut({
        enabled: true,
        open,
        disabled,
        onOpen,
        onClose,
      });
      return (
        <div>
          <input data-testid="plain-input" />
          <div data-web-shell-composer-editor>
            <textarea data-testid="composer-input" />
          </div>
          <div data-web-terminal>
            <div data-testid="terminal-inner" tabIndex={0} />
          </div>
        </div>
      );
    }

    await act(async () =>
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <ShortcutHarness open={false} />
        </WebShellPortalRootContext.Provider>,
      ),
    );

    // 1. Plain input does not hijack Cmd+K.
    const plainInput = container.querySelector<HTMLInputElement>(
      '[data-testid="plain-input"]',
    )!;
    plainInput.focus();
    await act(async () => {
      plainInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          code: 'KeyK',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onOpen).not.toHaveBeenCalled();

    // 2. Web terminal does not hijack Ctrl+K.
    const terminalInner = container.querySelector<HTMLElement>(
      '[data-testid="terminal-inner"]',
    )!;
    terminalInner.focus();
    await act(async () => {
      terminalInner.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          code: 'KeyK',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onOpen).not.toHaveBeenCalled();

    // 3. Composer editor allows Cmd+K and records trigger element.
    const composerInput = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-input"]',
    )!;
    composerInput.focus();
    await act(async () => {
      composerInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          code: 'KeyK',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(composerInput);

    // 4. When open, Cmd+K toggles closed.
    await act(async () =>
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <ShortcutHarness open />
        </WebShellPortalRootContext.Provider>,
      ),
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          code: 'KeyK',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledOnce();

    // 5. An open modal surface inside the portal root blocks the shortcut even
    // from the composer exemption.
    onOpen.mockClear();
    onClose.mockClear();
    const modal = document.createElement('div');
    modal.setAttribute('data-slot', 'dialog-content');
    modal.setAttribute('data-state', 'open');
    portal.appendChild(modal);
    await act(async () =>
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <ShortcutHarness open={false} />
        </WebShellPortalRootContext.Provider>,
      ),
    );
    const composerWithModal = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-input"]',
    )!;
    composerWithModal.focus();
    await act(async () => {
      composerWithModal.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          code: 'KeyK',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onOpen).not.toHaveBeenCalled();
    modal.remove();

    // 6. The disabled option suppresses opening from the composer as well.
    await act(async () =>
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <ShortcutHarness open={false} disabled />
        </WebShellPortalRootContext.Provider>,
      ),
    );
    const composerDisabled = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="composer-input"]',
    )!;
    composerDisabled.focus();
    await act(async () => {
      composerDisabled.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'k',
          code: 'KeyK',
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('focuses and highlights the targeted setting row in SettingsMessage when focusRequest arrives', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    try {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <SettingsMessage
                embedded
                initialCategory="Model"
                focusRequest={{
                  targetId: 'setting:model.reasoningEffort',
                  nonce: 1,
                }}
                settingsState={{
                  status: {
                    settings: SAMPLE_SETTINGS,
                    warnings: [],
                  } as never,
                  settings: SAMPLE_SETTINGS,
                  loading: false,
                  error: undefined,
                  reload: vi.fn(async () => undefined),
                  setValue: vi.fn(async () => ({
                    key: 'model.reasoningEffort',
                    scope: 'workspace' as const,
                    effective: 'high',
                    requiresRestart: false,
                  })),
                }}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );

      const targetRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:model.reasoningEffort"]',
      );
      expect(targetRow).not.toBeNull();
      expect(scrollIntoView).toHaveBeenCalled();
      expect(targetRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(targetRow?.contains(document.activeElement)).toBe(true);
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('caps All-tab local sections at 6 items with a View all button that switches to the category tab', async () => {
    const manyCommands: CommandInfo[] = Array.from({ length: 8 }, (_, idx) => ({
      name: `deploy-${idx + 1}`,
      description: `Deploy service ${idx + 1}`,
      source: 'custom-command',
      displayCategory: 'custom',
    }));
    await renderDialog({
      commandPalette: { ...palette, commands: manyCommands },
    });
    await typeQuery('deploy');

    const commandSection = portal.querySelector(
      '[data-palette-section="commands"]',
    )!;
    expect(commandSection.querySelectorAll('[role="option"]')).toHaveLength(6);

    const viewAll = Array.from(commandSection.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('View all 8'),
    )!;
    expect(viewAll).toBeDefined();

    await act(async () => viewAll.click());
    expect(
      portal
        .querySelector('[data-palette-filter="commands"]')
        ?.getAttribute('aria-selected'),
    ).toBe('true');
    expect(
      portal.querySelectorAll('[data-palette-item-kind="command"]'),
    ).toHaveLength(8);
  });

  it('renders complete localized Chinese labels for filter tabs and sections and shows Cmd+Enter run hint for insert commands', async () => {
    await renderDialog({}, 'zh-CN');
    const tabs = Array.from(
      portal.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ).map((tab) => tab.textContent);
    expect(tabs).toEqual(['全部', '会话', '设置', '命令']);
    expect(getInput().placeholder).toBe('搜索会话、设置或命令…');

    await typeQuery('review');
    expect(
      portal.querySelector('[data-palette-run-hint]')?.textContent,
    ).toContain('执行');
  });

  it('shows a platform-appropriate force-run shortcut hint', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(
      window.navigator,
      'platform',
    );
    try {
      Object.defineProperty(window.navigator, 'platform', {
        configurable: true,
        get: () => 'MacIntel',
      });
      await renderDialog({}, 'en');
      await typeQuery('review');
      expect(
        portal.querySelector('[data-palette-run-hint]')?.textContent,
      ).toContain('⌘↵');

      Object.defineProperty(window.navigator, 'platform', {
        configurable: true,
        get: () => 'Win32',
      });
      await renderDialog({}, 'en');
      await typeQuery('review');
      expect(
        portal.querySelector('[data-palette-run-hint]')?.textContent,
      ).toContain('Ctrl↵');
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(window.navigator, 'platform', platformDescriptor);
      } else {
        delete (window.navigator as unknown as Record<string, unknown>)[
          'platform'
        ];
      }
    }
  });

  it('switches scope from Workspace to User when focusRequest targets a user-only setting and initialScope changes', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    const userOnlyUiSetting = makeSetting({
      key: 'ui.customUserOnlyFlag',
      category: 'UI',
      type: 'boolean',
      label: 'Custom user-only UI flag',
      scopePolicy: 'user-only',
    });
    const allSettings = [...SAMPLE_SETTINGS, userOnlyUiSetting];

    const renderSettings = async (
      initialScope: 'workspace' | 'user' | undefined,
      focusRequest?: { targetId: string; nonce: number },
    ) => {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <SettingsMessage
                embedded
                initialCategory="UI"
                initialScope={initialScope}
                focusRequest={focusRequest}
                settingsState={{
                  status: { settings: allSettings, warnings: [] } as never,
                  settings: allSettings,
                  loading: false,
                  error: undefined,
                  reload: vi.fn(async () => undefined),
                  setValue: vi.fn(async () => ({
                    key: 'ui.customUserOnlyFlag',
                    scope: 'user' as const,
                    effective: true,
                    requiresRestart: false,
                  })),
                }}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );
    };

    try {
      // Initially open on Workspace tab where user-only setting is hidden.
      await renderSettings('workspace');
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:ui.customUserOnlyFlag"]',
        ),
      ).toBeNull();

      // Now receive a Cmd+K focusRequest targeting the user-only setting.
      await renderSettings('user', {
        targetId: 'setting:ui.customUserOnlyFlag',
        nonce: 1,
      });

      const targetRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:ui.customUserOnlyFlag"]',
      );
      expect(targetRow).not.toBeNull();
      expect(targetRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('returns to Model and focuses a freshly requested target even after the user switched categories while initialCategory stayed unchanged', async () => {
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        cb(0);
        return 1;
      });
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;

    const renderSettings = async (focusRequest?: {
      targetId: string;
      nonce: number;
    }) => {
      await act(async () =>
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={portal}>
              <SettingsMessage
                embedded
                initialCategory="Model"
                focusRequest={focusRequest}
                settingsState={{
                  status: {
                    settings: SAMPLE_SETTINGS,
                    warnings: [],
                  } as never,
                  settings: SAMPLE_SETTINGS,
                  loading: false,
                  error: undefined,
                  reload: vi.fn(async () => undefined),
                  setValue: vi.fn(async () => ({
                    key: 'model.reasoningEffort',
                    scope: 'workspace' as const,
                    effective: 'high',
                    requiresRestart: false,
                  })),
                }}
                chatWidthMode="1000"
                onChatWidthModeChange={vi.fn()}
              />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        ),
      );
    };

    try {
      await renderSettings();
      const categoryButton = (label: string) =>
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('nav button'),
        ).find((button) => button.textContent?.startsWith(label));
      const modelButton = categoryButton('Model');
      expect(modelButton?.getAttribute('aria-current')).toBe('page');

      const uiButton = categoryButton('UI');
      expect(uiButton).not.toBeUndefined();
      await act(async () => uiButton!.click());
      expect(uiButton?.getAttribute('aria-current')).toBe('page');
      expect(
        container.querySelector(
          '[data-settings-focus-id="setting:model.reasoningEffort"]',
        ),
      ).toBeNull();

      // initialCategory deliberately stays "Model": the focus effect must
      // pull the active category back to the requested target's category.
      await renderSettings({
        targetId: 'setting:model.reasoningEffort',
        nonce: 1,
      });

      const modelRow = container.querySelector<HTMLElement>(
        '[data-settings-focus-id="setting:model.reasoningEffort"]',
      );
      expect(modelRow).not.toBeNull();
      expect(modelRow?.getAttribute('data-settings-focused')).toBe('true');
      expect(modelRow?.contains(document.activeElement)).toBe(true);
      expect(scrollIntoView).toHaveBeenCalled();
    } finally {
      rafSpy.mockRestore();
      Element.prototype.scrollIntoView = originalScrollIntoView;
    }
  });
});
