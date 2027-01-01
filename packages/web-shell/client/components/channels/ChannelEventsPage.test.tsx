/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type TauriWindow = { __TAURI__?: { core?: { invoke?: unknown } } };

// jsdom lacks PointerEvent and pointer capture; radix Select needs both to
// open from a pointerdown (mirrors the sidebar and overview panel tests).
if (!globalThis.PointerEvent) {
  globalThis.PointerEvent = MouseEvent as typeof PointerEvent;
}
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
}

const {
  eventsState,
  eventsMock,
  useChannelsMock,
  channelsState,
  channelsErrorState,
  reloadChannelsMock,
  workspaceState,
} = vi.hoisted(() => ({
  eventsState: {
    current: {
      data: undefined as
        | {
            events: Array<Record<string, unknown>>;
            truncated: boolean;
            channelLinkMeta?: Record<
              string,
              { type?: string; baseUrl?: string }
            >;
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
      reload: vi.fn(),
    },
  },
  eventsMock: vi.fn(),
  useChannelsMock: vi.fn(),
  channelsState: {
    current: {} as Record<string, { config?: Record<string, unknown> }>,
  },
  channelsErrorState: { current: undefined as Error | undefined },
  reloadChannelsMock: vi.fn(),
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      capabilities: {
        features: ['channel_management'] as string[],
        workspaces: undefined as
          | Array<{
              id: string;
              cwd: string;
              primary: boolean;
              trusted: boolean;
            }>
          | undefined,
      },
    },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannelEvents: (options: unknown) => {
    eventsMock(options);
    return eventsState.current;
  },
  useChannels: (options: unknown) => {
    useChannelsMock(options);
    return {
      channels: channelsState.current,
      error: channelsErrorState.current,
      reload: reloadChannelsMock,
    };
  },
  useWorkspace: () => workspaceState.current,
}));

const { ChannelEventsPage, KNOWN_OUTCOMES } = await import(
  './ChannelEventsPage'
);
const { CHANNEL_EVENTS_MESSAGES_EN, CHANNEL_EVENTS_MESSAGES_ZH } = await import(
  './channel-events-messages'
);
const { I18nProvider } = await import('../../i18n');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  eventsState.current = {
    data: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(),
  };
  eventsMock.mockClear();
  useChannelsMock.mockClear();
  reloadChannelsMock.mockClear();
  channelsErrorState.current = undefined;
  channelsState.current = { bot: {}, 'ci-reporter': {} };
  workspaceState.current.capabilities.features = ['channel_management'];
  workspaceState.current.capabilities.workspaces = undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const { ChannelSessionNavigation } = await import('./ChannelSessionNavigation');
const openSession = vi.fn();

async function renderPage(
  language: 'en' | 'zh-CN' = 'en',
  props: Partial<ComponentProps<typeof ChannelEventsPage>> = {},
) {
  const workspaces = [
    ...new Set([
      ...(workspaceState.current.capabilities.workspaces ?? []).map(
        (entry) => entry.cwd,
      ),
      '/workspace/demo',
      '/work/other',
    ]),
  ];
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelSessionNavigation.Provider
          value={{ workspaces, open: openSession }}
        >
          <ChannelEventsPage onClose={vi.fn()} {...props} />
        </ChannelSessionNavigation.Provider>
      </I18nProvider>,
    );
  });
}

async function click(label: string) {
  const button = [...container.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === label,
  );
  if (!button) throw new Error(`No button labelled ${label}`);
  await act(async () => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// Radix Select opens on pointerdown and commits on click; a native click alone
// is not enough in jsdom (mirrors the overview panel's test helper).
function pointerClick(element: HTMLElement): void {
  element.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(
    new MouseEvent('mousedown', { bubbles: true, button: 0 }),
  );
  element.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
  element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

describe('ChannelEventsPage', () => {
  it('renders a row per event with its target and reason', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'reason_filter',
          repository: 'owner/repo',
          number: 42,
          actor: 'alice',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'ci-reporter',
          type: 'poll',
          outcome: 'ok',
          durationMs: 12,
          detail: { notifications: 3 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('ci-reporter');
    expect(rows[0]?.textContent).toContain('Poll');
    expect(rows[0]?.textContent).toContain('OK');
    expect(rows[0]?.textContent).toContain('3 notifications');
    expect(rows[0]?.textContent).toContain('12 ms');
    expect(rows[1]?.textContent).toContain('Skipped');
    expect(rows[1]?.textContent).toContain('owner/repo#42');
    expect(rows[1]?.textContent).toContain('@alice');
    expect(rows[1]?.textContent).toContain('reason_filter');
    // Absence coverage for the new counters. The catalogs format a missing
    // count as zero, so dropping a `typeof … === 'number'` guard would not
    // leave a blank — it would print a confident wrong number on every poll
    // row, including this healthy one.
    expect(rows[0]?.textContent).not.toContain('0 binding scans');
    expect(rows[0]?.textContent).not.toContain('binding scan');
    expect(rows[0]?.textContent).not.toContain('sessions listed');
    expect(rows[1]?.textContent).not.toContain('session ');
  });

  it('links GitHub PR and Issue targets to their web URL', async () => {
    channelsState.current = {
      'gh-bot': { config: { type: 'github' } },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'gh-bot',
          type: 'outbound',
          outcome: 'posted',
          repository: 'owner/repo',
          thread: 'issue:7',
          number: 7,
        },
      ],
    };

    await renderPage();

    // Rows render newest first.
    const links = container.querySelectorAll<HTMLAnchorElement>(
      'a[href^="https://github.com/"]',
    );
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/issues/7',
    );
    expect(links[1]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/42',
    );
    expect(links[1]?.textContent).toBe('owner/repo#42');
    expect(links[1]?.getAttribute('target')).toBe('_blank');
    expect(links[1]?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(links[1]?.getAttribute('aria-label')).toBe(
      'Open owner/repo#42 on GitHub',
    );
  });

  it('links GitHub Enterprise targets using the configured API root', async () => {
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'https://ghe.example.com/api/v3' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://ghe.example.com/owner/repo/pull/42',
    );
  });

  it('does not linkify a target whose configured base URL is not http(s)', async () => {
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'javascript:alert(1)' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li a')).toHaveLength(0);
    expect(container.textContent).toContain('owner/repo#42');
  });

  it('keeps targets of non-GitHub or unknown channels as plain text', async () => {
    channelsState.current = {
      'ding-bot': { config: { type: 'dingtalk' } },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'ding-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          number: 42,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'removed-channel',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          number: 43,
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li a')).toHaveLength(0);
    expect(container.textContent).toContain('owner/repo#42');
    expect(container.textContent).toContain('owner/repo#43');
  });

  it('links a user-scope channel missing from the listing via journal link metadata', async () => {
    // The documented GitHub setup: the channel lives in user settings, so
    // the scope-local management listing has no entry for it.
    channelsState.current = {};
    eventsState.current.data = {
      truncated: false,
      channelLinkMeta: {
        'my-github': {
          type: 'github',
          baseUrl: 'https://ghe.example.com/api/v3',
        },
      },
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'my-github',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://ghe.example.com/owner/repo/pull/42',
    );
    expect(link?.textContent).toBe('owner/repo#42');
  });

  it('prefers journal metadata over the listing when system settings override', async () => {
    // mergeSettings applies system settings last, so the effective baseUrl
    // can differ from the scope-local listing; the merged metadata wins.
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'https://workspace.example/api/v3' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      channelLinkMeta: {
        'gh-bot': { type: 'github', baseUrl: 'https://system.example/api/v3' },
      },
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://system.example/owner/repo/pull/42',
    );
  });

  it('falls back to the listing when the daemon sends no journal metadata', async () => {
    channelsState.current = {
      'gh-bot': {
        config: { type: 'github', baseUrl: 'https://ghe.local/api/v3' },
      },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage();

    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.getAttribute('href')).toBe(
      'https://ghe.local/owner/repo/pull/42',
    );
  });

  it('shows the thread-derived number on rows journaled without one', async () => {
    // ChannelBase.processPreflightedInbound writes thread but no number.
    channelsState.current = { 'gh-bot': { config: { type: 'github' } } };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          actor: 'alice',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:43',
          actor: 'bob',
        },
      ],
    };

    await renderPage();

    const links = container.querySelectorAll<HTMLAnchorElement>('li a');
    expect(links).toHaveLength(2);
    expect(links[0]?.textContent).toBe('owner/repo#43');
    expect(links[0]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/43',
    );
    expect(links[0]?.getAttribute('aria-label')).toBe(
      'Open owner/repo#43 on GitHub',
    );
    expect(links[1]?.textContent).toBe('owner/repo#42');
    expect(links[1]?.getAttribute('href')).toBe(
      'https://github.com/owner/repo/pull/42',
    );
  });

  it('does not linkify journal link metadata of a non-GitHub channel', async () => {
    channelsState.current = {};
    eventsState.current.data = {
      truncated: false,
      channelLinkMeta: { 'ding-bot': { type: 'dingtalk' } },
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'ding-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          number: 42,
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li a')).toHaveLength(0);
    expect(container.textContent).toContain('owner/repo#42');
  });

  it('opens the target through the desktop opener when clicked in the desktop shell', async () => {
    channelsState.current = { 'gh-bot': { config: { type: 'github' } } };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as TauriWindow).__TAURI__ = { core: { invoke } };
    try {
      await renderPage();
      const link = container.querySelector<HTMLAnchorElement>('li a');
      expect(link).toBeTruthy();
      let event: MouseEvent | undefined;
      await act(async () => {
        event = new MouseEvent('click', { bubbles: true, cancelable: true });
        link?.dispatchEvent(event);
      });
      expect(event?.defaultPrevented).toBe(true);
      expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
        url: 'https://github.com/owner/repo/pull/42',
      });
    } finally {
      delete (window as TauriWindow).__TAURI__;
    }
  });

  it('keeps the target a native link in plain browsers', async () => {
    channelsState.current = { 'gh-bot': { config: { type: 'github' } } };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };
    await renderPage();
    const link = container.querySelector<HTMLAnchorElement>('li a');
    expect(link?.href).toBe('https://github.com/owner/repo/pull/42');
    expect(link?.target).toBe('_blank');
    let event: MouseEvent | undefined;
    await act(async () => {
      event = new MouseEvent('click', { bubbles: true, cancelable: true });
      link?.dispatchEvent(event);
    });
    expect(event?.defaultPrevented).toBe(false);
  });

  it('opens the associated session in the workspace the event names', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'task',
          outcome: 'running',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
          sessionId: 'session-bound',
          sessionWorkspaceCwd: '/work/other',
        },
      ],
    };
    await renderPage();

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open session"]',
    );
    act(() => button!.click());
    expect(openSession).toHaveBeenCalledWith({
      channel: 'gh-bot',
      channelCwd: '/workspace/demo',
      sessionId: 'session-bound',
      owner: '/work/other',
    });
  });

  it.each(['/removed', '/untrusted'])(
    'blocks %s without showing cached journal controls',
    async (cwd) => {
      workspaceState.current.capabilities.workspaces = [
        { id: 'main', cwd: '/workspace/demo', primary: true, trusted: true },
        { id: 'other', cwd: '/untrusted', primary: false, trusted: false },
      ];
      eventsState.current.data = { events: [], truncated: true };
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ChannelEventsPage workspaceCwd={cwd} initialChannel="gh-bot" />
          </I18nProvider>,
        );
      });
      expect(eventsMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabled: false }),
      );
      expect(useChannelsMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabled: false, autoLoad: false }),
      );
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Workspace unavailable or untrusted',
      );
      expect(container.textContent).not.toContain('No events yet');
      expect(container.textContent).not.toContain(
        'Older events are not shown.',
      );
      expect(container.textContent).toContain('/workspace/demo');
    },
  );

  it('suppresses colliding sanitized labels but still links a unique exact channel', async () => {
    channelsState.current = { 'team\u200Bbot': {}, 'team bot': {} };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'team bot',
          type: 'task',
          outcome: 'delivered',
          sessionId: 'alias-session',
          sessionWorkspaceCwd: '/work/other',
        },
      ],
    };
    await renderPage();
    expect(container.textContent).toContain('team bot');
    expect(
      container.querySelector('button[aria-label="Open session"]'),
    ).toBeNull();

    channelsState.current = { 'team bot': {} };
    await renderPage();
    expect(
      container.querySelector('button[aria-label="Open session"]'),
    ).not.toBeNull();
  });

  it('does not revive an old seed when the parent retains initialChannel across a user workspace choice', async () => {
    workspaceState.current.capabilities.workspaces = undefined;
    eventsState.current.data = { truncated: false, events: [] };
    await renderPage('en', {
      workspaceCwd: '/workspace/a',
      initialChannel: 'secret',
    });
    const recovery = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === '/workspace/demo',
    );
    await act(async () => recovery!.click());
    await renderPage('en', {
      workspaceCwd: '/workspace/b',
      initialChannel: 'secret',
    });
    workspaceState.current.capabilities.workspaces = [
      { id: 'b', cwd: '/workspace/b', primary: false, trusted: true },
    ];
    eventsMock.mockClear();
    await renderPage('en', {
      workspaceCwd: '/workspace/b',
      initialChannel: 'secret',
    });
    const lastCall = eventsMock.mock.calls.at(-1)?.[0];
    expect(lastCall).toMatchObject({ workspaceCwd: '/workspace/b' });
    expect(lastCall?.channel).toBeUndefined();
  });

  it('keeps a return channel when the initial workspace resolves after first render', async () => {
    workspaceState.current.capabilities.workspaces = undefined;
    eventsState.current.data = { truncated: false, events: [] };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelEventsPage
            embedded
            workspaceCwd="/workspace/a"
            initialChannel="fresh-bot"
          />
        </I18nProvider>,
      );
    });
    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
    workspaceState.current.capabilities.workspaces = [
      { id: 'a', cwd: '/workspace/a', primary: false, trusted: true },
    ];
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelEventsPage
            embedded
            workspaceCwd="/workspace/a"
            initialChannel="fresh-bot"
          />
        </I18nProvider>,
      );
    });
    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace/a',
        channel: 'fresh-bot',
      }),
    );
  });

  it('clears a delayed seed when the user chooses another workspace first', async () => {
    workspaceState.current.capabilities.workspaces = undefined;
    const onWorkspaceCwdChange = vi.fn();
    eventsState.current.data = { truncated: false, events: [] };
    await renderPage('en', {
      workspaceCwd: '/workspace/a',
      initialChannel: 'secret',
      onWorkspaceCwdChange,
    });
    const recovery = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === '/workspace/demo',
    );
    expect(recovery).toBeDefined();
    await act(async () => recovery!.click());
    expect(onWorkspaceCwdChange).toHaveBeenCalledWith('/workspace/demo');
    workspaceState.current.capabilities.workspaces = [
      { id: 'demo', cwd: '/workspace/demo', primary: true, trusted: true },
    ];
    eventsMock.mockClear();
    await renderPage('en', {
      workspaceCwd: '/workspace/demo',
      onWorkspaceCwdChange,
    });
    const lastCall = eventsMock.mock.calls.at(-1)?.[0];
    expect(lastCall).toMatchObject({ workspaceCwd: '/workspace/demo' });
    expect(lastCall?.channel).toBeUndefined();
  });

  it('keeps events visible when only the channel list fails', async () => {
    channelsState.current = {};
    channelsErrorState.current = new Error('channel list offline');
    eventsState.current.data = { truncated: false, events: [] };
    await renderPage();
    expect(container.textContent).toContain('Could not load the Channel list');
    expect(container.textContent).toContain('channel list offline');
    expect(container.textContent).toContain('No events yet');
    expect(container.textContent).not.toContain(
      'Could not load Channel events',
    );
  });

  it('recovers from a blocked workspace and explains when none is trusted', async () => {
    workspaceState.current.capabilities.workspaces = [
      { id: 'main', cwd: '/workspace/demo', primary: true, trusted: true },
    ];
    const onWorkspaceCwdChange = vi.fn();
    await renderPage('en', {
      workspaceCwd: '/removed',
      onWorkspaceCwdChange,
    });
    await click('/workspace/demo');
    expect(onWorkspaceCwdChange).toHaveBeenCalledWith('/workspace/demo');

    workspaceState.current.capabilities.workspaces = [
      { id: 'other', cwd: '/untrusted', primary: true, trusted: false },
    ];
    await renderPage('en', { workspaceCwd: '/untrusted' });
    expect(container.textContent).toContain(
      'No trusted workspace is available.',
    );
  });

  it('retries the channel list together with the journal on refresh', async () => {
    await renderPage();
    await click('Refresh');
    expect(eventsState.current.reload).toHaveBeenCalledTimes(1);
    expect(reloadChannelsMock).toHaveBeenCalledTimes(1);
  });

  it('reports channel filter changes to the hub', async () => {
    const onChannelChange = vi.fn();
    await renderPage('en', { onChannelChange });
    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Channel"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      pointerClick(trigger!);
    });
    const option = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'ci-reporter');
    expect(option).toBeDefined();
    await act(async () => {
      pointerClick(option!);
    });
    expect(onChannelChange).toHaveBeenCalledWith('ci-reporter');
  });

  it('does not guess the owner for old records', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'outbound',
          outcome: 'posted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
          sessionId: 'session-reply',
        },
      ],
    };
    await renderPage();

    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Open session"]',
    );
    expect(button).toBeNull();
  });

  it('does not offer a session jump for events without a session', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };
    await renderPage();

    expect(
      container.querySelector('button[aria-label="Open session"]'),
    ).toBeNull();
  });

  it('shows how many further notifications a collapsed skip stands for', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'reason_filter',
          detail: { filtered: 280 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('reason_filter');
    expect(rows[0]?.textContent).toContain('280 more filtered this poll');
  });

  it('refetches with the selected event type', async () => {
    await renderPage();
    eventsMock.mockClear();

    await click('Outbound');

    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ types: ['outbound'] }),
    );
  });

  it('shows the empty state before any event exists', async () => {
    eventsState.current.data = { truncated: false, events: [] };
    await renderPage();
    expect(container.textContent).toContain('No events yet');
  });

  it('shows the error detail when the journal cannot be read', async () => {
    eventsState.current.error = new Error('journal unavailable');
    await renderPage();
    expect(container.textContent).toContain('Could not load Channel events');
    expect(container.textContent).toContain('journal unavailable');
  });

  it('explains that the workspace has no Channel management', async () => {
    workspaceState.current.capabilities.features = [];
    await renderPage();
    expect(container.textContent).toContain(
      'Channel events need Channel management in this workspace.',
    );
    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  it('reads the selected workspace, not only the primary one', async () => {
    workspaceState.current.capabilities.workspaces = [
      { id: 'primary', cwd: '/work/alpha', primary: true, trusted: true },
      { id: 'secondary', cwd: '/work/beta', primary: false, trusted: true },
    ];
    await renderPage();

    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/alpha' }),
    );

    const trigger = container.querySelector<HTMLElement>(
      'button[aria-label="Workspace"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      pointerClick(trigger!);
    });
    const option = Array.from(
      document.body.querySelectorAll<HTMLElement>('[role="option"]'),
    ).find((item) => item.textContent?.trim() === 'beta');
    expect(option).toBeDefined();
    await act(async () => {
      pointerClick(option!);
    });

    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/beta' }),
    );
    expect(useChannelsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceCwd: '/work/beta' }),
    );
  });

  it('labels an ambiguous publication failure instead of showing the token', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'outbound',
          outcome: 'failed_ambiguous',
          repository: 'owner/repo',
          number: 42,
          error: '502 Bad Gateway',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('Failed (may have posted)');
    expect(rows[0]?.textContent).not.toContain('failed_ambiguous');
    expect(rows[0]?.textContent).toContain('502 Bad Gateway');
  });

  it('labels the ambiguous failure in Chinese too', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'outbound',
          outcome: 'failed_ambiguous',
        },
      ],
    };

    await renderPage('zh-CN');

    expect(container.textContent).toContain('失败（可能已发表）');
    expect(container.textContent).not.toContain('failed_ambiguous');
  });

  it('labels the private delivery and degraded scan outcomes', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'delivered',
          repository: 'owner/repo',
          number: 42,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
        },
        {
          at: '2026-11-02T02:02:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_unreachable',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(3);
    // Newest first, like every other row on the page.
    expect(rows[0]?.textContent).toContain('Degraded');
    expect(rows[0]?.textContent).toContain('bindings_unreachable');
    expect(rows[1]?.textContent).toContain('Retired');
    expect(rows[1]?.textContent).toContain('dead_letter');
    expect(rows[2]?.textContent).toContain('Delivered');
  });

  it('labels the watch-guard recovery edge as recovered, not degraded', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_reconcile_recovered',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    // The wire outcome stays `degraded`; the recovery reason names the label,
    // so the row cannot read as an ongoing failure.
    expect(rows[0]?.textContent).toContain('Recovered');
    expect(rows[0]?.textContent).not.toContain('Degraded');
    expect(rows[0]?.textContent).toContain('watch_reconcile_recovered');
  });

  it('labels the watch-budget recovery edge as recovered, not degraded', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_budget_recovered',
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('Recovered');
    expect(rows[0]?.textContent).not.toContain('Degraded');
    expect(rows[0]?.textContent).toContain('watch_budget_recovered');
  });

  it('renders the low-budget numbers so a near-boundary trip is distinguishable', async () => {
    // 199/200 (another consumer on a shared token) and 12/200 (mentions about
    // to starve) must not look identical, and the reserve shown confirms what
    // is actually in force after an operator edits it.
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_budget_low',
          detail: { remaining: 12, reserve: 200 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('watch_budget_low');
    expect(rows[0]?.textContent).toContain('12');
    expect(rows[0]?.textContent).toContain('200');
  });

  it('shows which session a private delivery reached', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'delivered',
          repository: 'owner/repo',
          number: 42,
          sessionId: '3f2b8c1e-9d4a-4b7e-8c1f-2a5d9e0b7c31',
        },
      ],
    };

    await renderPage();

    const chip = container.querySelector('li code[title]');
    expect(chip).not.toBeNull();
    // Truncated for the row, full identity on hover: a UUID would otherwise
    // push the reason and the counters out of the column.
    expect(chip?.textContent).toBe('session 3f2b8c1e');
    expect(chip?.getAttribute('title')).toBe(
      '3f2b8c1e-9d4a-4b7e-8c1f-2a5d9e0b7c31',
    );
  });

  it('shows the degraded binding scan counters', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_partial',
          detail: { streak: 10, sessions: 1 },
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows[0]?.textContent).toContain('bindings_partial');
    expect(rows[0]?.textContent).toContain('10 consecutive binding scans');
    expect(rows[0]?.textContent).toContain('1 session listed');
  });

  it('has an English and a Chinese label for every known outcome', async () => {
    // The translator falls back to English and then to the key, so a missing
    // Chinese label renders English rather than failing loudly. Check the
    // catalogs directly.
    expect(KNOWN_OUTCOMES.size).toBeGreaterThan(0);
    const enKeys = Object.keys(CHANNEL_EVENTS_MESSAGES_EN);
    const zhKeys = Object.keys(CHANNEL_EVENTS_MESSAGES_ZH);
    for (const outcome of KNOWN_OUTCOMES) {
      const key = `channelEvents.outcome.${outcome}`;
      expect(enKeys).toContain(key);
      expect(zhKeys).toContain(key);
    }
    expect(enKeys.sort()).toEqual(zhKeys.sort());
  });

  it('keeps the interpolating labels as functions in both catalogs', async () => {
    // The translator ignores vars for a plain string, so turning one of these
    // into a string — or keeping the arrow but dropping the interpolation —
    // renders a bare "列出" / "连续 次绑定扫描" / "会话 " on every row. A key
    // comparison cannot see that; the shape can.
    const interpolating = [
      'channelEvents.window',
      'channelEvents.session',
      'channelEvents.streak',
      'channelEvents.sessions',
      'channelEvents.notifications',
      'channelEvents.moreFiltered',
      'channelEvents.duration',
      'channelEvents.openTarget',
    ];
    // Collected rather than asserted per key so the failure names the offenders.
    const notFunctions = interpolating.filter(
      (key) =>
        typeof CHANNEL_EVENTS_MESSAGES_EN[key] !== 'function' ||
        typeof CHANNEL_EVENTS_MESSAGES_ZH[key] !== 'function',
    );
    expect(notFunctions).toEqual([]);
  });

  it('renders the Chinese counters and session chip with their values', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'delivered',
          repository: 'owner/repo',
          number: 42,
          sessionId: '3f2b8c1e-9d4a-4b7e-8c1f-2a5d9e0b7c31',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_partial',
          detail: { streak: 10, sessions: 1 },
        },
      ],
    };

    await renderPage('zh-CN');

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    // Newest first: the degraded poll, then the delivery.
    expect(rows[0]?.textContent).toContain('连续 10 次绑定扫描');
    expect(rows[0]?.textContent).toContain('列出 1 个会话');
    expect(rows[1]?.textContent).toContain('已投递');
    expect(rows[1]?.textContent).toContain('会话 3f2b8c1e');
    // A dropped interpolation leaves the counter's frame with a hole in it.
    // The shape test alone would not catch that, and the render alone would
    // not catch a plain-string label until a row happens to carry the var.
    expect(rows[0]?.textContent).not.toContain('连续  次');
    expect(rows[0]?.textContent).not.toContain('列出  个');
  });

  it('renders the Chinese degraded, retired and recovered outcome labels', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'bindings_partial',
          detail: { streak: 10, sessions: 1 },
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'bot',
          type: 'task',
          outcome: 'retired',
          reason: 'dead_letter',
        },
        {
          at: '2026-11-02T02:02:00.000Z',
          channel: 'bot',
          type: 'poll',
          outcome: 'degraded',
          reason: 'watch_reconcile_recovered',
        },
      ],
    };

    await renderPage('zh-CN');

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(3);
    // Newest first: recovered, retired, degraded. A translator round that set
    // any of these back to the English word would otherwise ship green — the
    // parity test only checks key presence, not the rendered value.
    expect(rows[0]?.textContent).toContain('已恢复');
    expect(rows[0]?.textContent).not.toContain('Recovered');
    expect(rows[1]?.textContent).toContain('已终止');
    expect(rows[1]?.textContent).not.toContain('Retired');
    expect(rows[2]?.textContent).toContain('降级');
    expect(rows[2]?.textContent).not.toContain('Degraded');
  });

  it('renders the Chinese open-target label with its repository and number', async () => {
    channelsState.current = {
      'gh-bot': { config: { type: 'github' } },
    };
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'gh-bot',
          type: 'inbound',
          outcome: 'accepted',
          repository: 'owner/repo',
          thread: 'pr:42',
          number: 42,
        },
      ],
    };

    await renderPage('zh-CN');

    // The shape guard catches a plain-string openTarget, but only a render
    // assertion catches a function that dropped its interpolation: every ZH
    // row would otherwise read "在 GitHub 上打开" with no target.
    const link = container.querySelector('li a[target="_blank"]');
    expect(link?.getAttribute('aria-label')).toBe(
      '在 GitHub 上打开 owner/repo#42',
    );
  });

  it('omits the standalone header when embedded and clears the seeded channel filter on workspace switch', async () => {
    workspaceState.current.capabilities.workspaces = [
      { id: 'ws-a', cwd: '/workspace/a', primary: true, trusted: true },
      { id: 'ws-b', cwd: '/workspace/b', primary: false, trusted: true },
    ];
    eventsState.current.data = { truncated: false, events: [] };

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelEventsPage
            embedded
            workspaceCwd="/workspace/b"
            initialChannel="fresh-bot"
          />
        </I18nProvider>,
      );
    });

    expect(container.querySelector('h1')).toBeNull();
    expect(eventsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace/b',
        channel: 'fresh-bot',
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ChannelEventsPage embedded workspaceCwd="/workspace/a" />
        </I18nProvider>,
      );
    });

    const lastCall = eventsMock.mock.calls.at(-1)?.[0];
    expect(lastCall).toMatchObject({ workspaceCwd: '/workspace/a' });
    expect(lastCall?.channel).toBeUndefined();
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ChannelEventsPage embedded workspaceCwd="/workspace/b" />
        </I18nProvider>,
      ),
    );
    expect(eventsMock.mock.calls.at(-1)?.[0].channel).toBeUndefined();
    expect(eventsMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace/a',
        channel: 'fresh-bot',
      }),
    );
  });
});
