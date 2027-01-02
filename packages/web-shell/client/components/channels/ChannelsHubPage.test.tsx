// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTranslator, I18nProvider, WEB_SHELL_LANGUAGES } from '../../i18n';
import * as hubMessages from './channels-hub-messages';
import * as hubMessagesStub from './channels-hub-messages.transcript-stub';
import type { ChannelsHubTab } from './ChannelsHubPage';
import { ChannelSessionNavigation } from './ChannelSessionNavigation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const managerPropsHistory: Array<Record<string, unknown>> = [];
const eventsPropsHistory: Array<Record<string, unknown>> = [];

vi.mock('./ChannelsManagerPage', () => ({
  ChannelsManagerPage: (props: Record<string, unknown>) => {
    managerPropsHistory.push(props);
    const onInspectLogs = props['onInspectLogs'] as
      | ((channelName: string, workspaceCwd?: string) => void)
      | undefined;
    const onWorkspaceCwdChange = props['onWorkspaceCwdChange'] as
      | ((cwd: string) => void)
      | undefined;
    return (
      <div
        data-testid="mock-channels-manager"
        data-embedded={String(props['embedded'])}
        data-workspace={String(props['workspaceCwd'] ?? '')}
      >
        <button
          type="button"
          data-testid="switch-workspace-b"
          onClick={() => onWorkspaceCwdChange?.('/repo-b')}
        >
          Switch to B
        </button>
        <button
          type="button"
          data-testid="inspect-bot-logs"
          onClick={() => onInspectLogs?.('github-bot', '/repo-b')}
        >
          Inspect logs
        </button>
      </div>
    );
  },
}));

vi.mock('./ChannelEventsPage', () => ({
  ChannelEventsPage: (props: Record<string, unknown>) => {
    eventsPropsHistory.push(props);
    return (
      <div
        data-testid="mock-channel-events"
        data-embedded={String(props['embedded'])}
        data-workspace={String(props['workspaceCwd'] ?? '')}
        data-channel={String(props['initialChannel'] ?? '')}
      >
        <button data-testid="events-focus">Focus</button>
      </div>
    );
  },
}));

const { ChannelsHubPage } = await import('./ChannelsHubPage');

function StatefulHub(
  props: Omit<
    ComponentProps<typeof ChannelsHubPage>,
    'activeTab' | 'onTabChange'
  > & {
    initialTab?: ChannelsHubTab;
    onTabChangeSpy?: (tab: ChannelsHubTab) => void;
  },
) {
  const { initialTab = 'settings', onTabChangeSpy, ...rest } = props;
  const [tab, setTab] = useState<ChannelsHubTab>(initialTab);
  return (
    <ChannelsHubPage
      {...rest}
      activeTab={tab}
      onTabChange={(next) => {
        onTabChangeSpy?.(next);
        setTab(next);
      }}
    />
  );
}

describe('ChannelsHubPage', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    managerPropsHistory.length = 0;
    eventsPropsHistory.length = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it.each(['settings', 'logs'] as const)(
    'blocks a removed explicit workspace on %s even outside session returns',
    (tab) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ChannelSessionNavigation.Provider
              value={{ workspaces: ['/primary'], open: vi.fn() }}
            >
              <StatefulHub initialTab={tab} initialWorkspaceCwd="/removed" />
            </ChannelSessionNavigation.Provider>
          </I18nProvider>,
        );
      });
      expect(container.textContent).toContain(
        'Workspace unavailable or untrusted',
      );
      expect(eventsPropsHistory).toHaveLength(0);
      expect(managerPropsHistory).toHaveLength(0);
      const choose = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === '/primary',
      );
      act(() => choose!.click());
      const history = tab === 'logs' ? eventsPropsHistory : managerPropsHistory;
      expect(history.at(-1)?.['workspaceCwd']).toBe('/primary');
      expect(history.at(-1)?.['initialChannel']).toBeUndefined();
    },
  );

  it('opens a session return directly in the specified journal and channel', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <StatefulHub
            initialTab="logs"
            initialWorkspaceCwd="/repo-b"
            initialChannel="bot"
          />
        </I18nProvider>,
      );
    });
    expect(eventsPropsHistory[0]).toMatchObject({
      workspaceCwd: '/repo-b',
      initialChannel: 'bot',
    });
    expect(managerPropsHistory).toHaveLength(0);
  });

  it('keeps a switched journal scoped when registration disappears and returns', () => {
    function render(workspaces: string[]) {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ChannelSessionNavigation.Provider
              value={{ workspaces, open: vi.fn() }}
            >
              <StatefulHub
                initialTab="logs"
                initialWorkspaceCwd="/a"
                initialChannel="bot"
              />
            </ChannelSessionNavigation.Provider>
          </I18nProvider>,
        );
      });
    }
    render(['/a', '/b']);
    const changeChannel = eventsPropsHistory[0]['onChannelChange'] as (
      channel: string | undefined,
    ) => void;
    for (const channel of ['other', undefined]) {
      act(() => changeChannel(channel));
      render(['/b']);
      render(['/a', '/b']);
      expect(eventsPropsHistory.at(-1)).toMatchObject({
        workspaceCwd: '/a',
        initialChannel: channel,
      });
    }
    act(() => changeChannel('bot'));
    const select = eventsPropsHistory[0]['onWorkspaceCwdChange'] as (
      cwd: string,
    ) => void;
    act(() => select('/b'));
    render(['/a']);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    render(['/a', '/b']);
    expect(eventsPropsHistory.at(-1)).toMatchObject({
      workspaceCwd: '/b',
      initialChannel: undefined,
    });
  });

  it('renders Configuration by default without mounting Activity logs', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <StatefulHub />
        </I18nProvider>,
      );
    });

    expect(
      container.querySelector('[data-testid="mock-channels-manager"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="mock-channel-events"]'),
    ).toBeNull();
    expect(eventsPropsHistory).toHaveLength(0);
    expect(
      container
        .querySelector('[data-testid="mock-channels-manager"]')
        ?.getAttribute('data-embedded'),
    ).toBe('true');
  });

  it('switches to Activity logs with channel and workspace pre-selected when inspecting a channel card', () => {
    const onTabChangeSpy = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <StatefulHub onTabChangeSpy={onTabChangeSpy} />
        </I18nProvider>,
      );
    });

    const inspectButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="inspect-bot-logs"]',
    );
    expect(inspectButton).not.toBeNull();

    act(() => {
      inspectButton!.click();
    });

    expect(onTabChangeSpy).toHaveBeenCalledWith('logs');
    const eventsNode = container.querySelector(
      '[data-testid="mock-channel-events"]',
    );
    expect(eventsNode).not.toBeNull();
    expect(eventsNode?.getAttribute('data-embedded')).toBe('true');
    expect(eventsNode?.getAttribute('data-workspace')).toBe('/repo-b');
    expect(eventsNode?.getAttribute('data-channel')).toBe('github-bot');
  });

  it('preserves selected workspace across tabs and clears single-channel filter on manual logs tab click', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <StatefulHub />
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="switch-workspace-b"]')
        ?.click();
    });

    const tabs = container.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    expect(tabs).toHaveLength(2);

    // Click Activity logs tab directly (Radix Tabs activates on mouseDown/click).
    act(() => {
      tabs[1]!.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      tabs[1]!.click();
    });

    const eventsNode = container.querySelector(
      '[data-testid="mock-channel-events"]',
    );
    expect(eventsNode?.getAttribute('data-workspace')).toBe('/repo-b');
    expect(eventsNode?.getAttribute('data-channel')).toBe('');
  });

  it('renders the back button only when onClose is provided', () => {
    const onClose = vi.fn();
    act(() => {
      root.render(
        <I18nProvider language="en">
          <StatefulHub onClose={onClose} />
        </I18nProvider>,
      );
    });

    const backButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Back"]',
    );
    expect(backButton).not.toBeNull();
    act(() => {
      backButton!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <StatefulHub />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('button[aria-label="Back"]')).toBeNull();
  });

  it('moves focus to the selected tab when the workspace becomes blocked', () => {
    const render = (workspaces: string[]) =>
      act(() => {
        root.render(
          <I18nProvider language="en">
            <ChannelSessionNavigation.Provider
              value={{ workspaces, open: vi.fn() }}
            >
              <StatefulHub initialTab="logs" initialWorkspaceCwd="/a" />
            </ChannelSessionNavigation.Provider>
          </I18nProvider>,
        );
      });
    render(['/a']);
    const focusButton = container.querySelector<HTMLButtonElement>(
      '[data-testid="events-focus"]',
    );
    expect(focusButton).not.toBeNull();
    focusButton!.focus();
    expect(document.activeElement).toBe(focusButton);
    render([]);
    expect(document.activeElement).toBe(
      container.querySelector('[role="tab"][aria-selected="true"]'),
    );
  });

  it('provides localized labels for all ChannelsHub keys across every supported language', () => {
    const staticKeys = [
      'channels.tabs.sections',
      'channels.tabs.settings',
      'channels.tabs.logs',
      'channels.action.viewLogs',
      'channels.session.recent',
      'channels.session.logs',
      'channels.workspace.noneAvailable',
    ] as const;

    for (const lang of WEB_SHELL_LANGUAGES) {
      const translate = getTranslator(lang);
      for (const key of staticKeys) {
        const value = translate(key);
        expect(value, `${lang}:${key}`).not.toBe(key);
        expect(value.trim().length, `${lang}:${key}`).toBeGreaterThan(0);
      }
      const named = translate('channels.action.viewLogsNamed', {
        name: 'my-bot',
      });
      expect(named, `${lang}:viewLogsNamed`).toContain('my-bot');
      expect(named, `${lang}:viewLogsNamed`).not.toBe(
        'channels.action.viewLogsNamed',
      );
    }

    const enKeys = Object.keys(hubMessages.CHANNELS_HUB_MESSAGES_EN).sort();
    expect(Object.keys(hubMessages.CHANNELS_HUB_MESSAGES_ZH).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(hubMessages.CHANNELS_HUB_MESSAGES_ZH_TW).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(hubMessages.CHANNELS_HUB_MESSAGES_RU).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(hubMessages.CHANNELS_HUB_MESSAGES_AR).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(hubMessages.CHANNELS_HUB_MESSAGES_JA).sort()).toEqual(
      enKeys,
    );
    expect(hubMessagesStub.CHANNELS_HUB_MESSAGES_EN).toEqual({});
    expect(hubMessagesStub.CHANNELS_HUB_MESSAGES_ZH).toEqual({});
    expect(hubMessagesStub.CHANNELS_HUB_MESSAGES_ZH_TW).toEqual({});
    expect(hubMessagesStub.CHANNELS_HUB_MESSAGES_RU).toEqual({});
    expect(hubMessagesStub.CHANNELS_HUB_MESSAGES_AR).toEqual({});
    expect(hubMessagesStub.CHANNELS_HUB_MESSAGES_JA).toEqual({});

    const viteLibConfig = readFileSync(
      resolve(import.meta.dirname, '../../../vite.lib.config.ts'),
      'utf8',
    );
    expect(viteLibConfig).toContain(
      "'./client/components/channels/channels-hub-messages.transcript-stub.ts'",
    );
  });
});
