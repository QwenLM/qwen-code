// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { act, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({
  workspace: [] as Array<Record<string, unknown>>,
  session: [] as Array<Record<string, unknown>>,
  pane: [] as Array<Record<string, unknown>>,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonWorkspaceProvider: ({
    children,
    ...props
  }: { children: ReactNode } & Record<string, unknown>) => {
    seen.workspace.push(props);
    return children;
  },
  DaemonSessionProvider: ({
    children,
    ...props
  }: { children: ReactNode } & Record<string, unknown>) => {
    seen.session.push(props);
    return children;
  },
}));
vi.mock('../ChatPane', () => ({
  ChatPane: (props: Record<string, unknown>) => {
    seen.pane.push({
      ...props,
      openLink: useContext(SessionLinkOpenerContext),
      notifications: useContext(TurnNotificationContext),
    });
    return null;
  },
}));
vi.mock('../../config/daemon', () => ({
  getDaemonToken: (origin?: string) => `token-for:${origin}`,
}));

import { SessionPanel, type RemoteSessionTarget } from './SessionPanel';
import {
  OPEN_REMOTE_SESSION_EVENT,
  openSessionHref,
  SessionLinkOpenerContext,
} from '../messages/session-link';
import {
  TurnNotificationContext,
  type TurnNotificationObserver,
} from '../../daemon/session/turn-notification-context';
import { sessionTabId } from '../../utils/composerTasks';

const pageNotifications: TurnNotificationObserver = {
  retain: vi.fn(() => () => {}),
  admit: vi.fn(),
  remove: vi.fn(),
  observe: vi.fn(),
};

function render(remote?: RemoteSessionTarget, workspaceCwd = '/srv/ws-b') {
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => {
    root.render(
      <TurnNotificationContext.Provider value={pageNotifications}>
        <SessionPanel
          tabId={sessionTabId({ sessionId: 'child', workspaceCwd, remote })}
          sessionId="child"
          workspaceCwd={workspaceCwd}
          title="child"
          remote={remote}
          onRightPanelOpen={() => {}}
          onArtifactsChange={() => {}}
        />
      </TurnNotificationContext.Provider>,
    );
  });
  act(() => root.unmount());
}

afterEach(() => {
  seen.workspace.length = 0;
  seen.session.length = 0;
  seen.pane.length = 0;
});

describe('SessionPanel', () => {
  it("opens a remote session over the browser's own connection to its daemon", () => {
    render({
      daemonLink: 'devbox',
      origin: 'https://devbox.example',
      workspaceGeneration: 'gen-b',
    });
    expect(seen.workspace.at(-1)).toMatchObject({
      baseUrl: 'https://devbox.example',
      token: 'token-for:https://devbox.example',
      workspaceCwd: '/srv/ws-b',
    });
    expect(seen.session.at(-1)).toMatchObject({
      sessionId: 'child',
      workspaceGeneration: 'gen-b',
    });
    // Previews would read the page's daemon, not this one.
    expect(seen.pane.at(-1)?.['onRightPanelOpen']).toBeUndefined();
    expect(seen.pane.at(-1)?.['onPaneArtifactsChange']).toBeUndefined();
  });

  it('uses a daemon-compatible client ID for each remote workspace generation', () => {
    const remote = {
      daemonLink: 'devbox',
      origin: 'https://devbox.example',
      workspaceGeneration: 'gen-b',
    };
    const workspaceCwd = '/srv/项目 files';
    render(remote, workspaceCwd);
    const clientId = seen.session.at(-1)?.['clientId'];
    expect(clientId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);

    render({ ...remote, workspaceGeneration: 'gen-c' }, workspaceCwd);
    const nextClientId = seen.session.at(-1)?.['clientId'];
    expect(nextClientId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(nextClientId).not.toBe(clientId);
  });

  it('keeps links in a remote panel on its daemon', () => {
    render({
      daemonLink: 'devbox',
      origin: 'https://devbox.example',
      workspaceGeneration: 'gen-b',
    });
    const requests: unknown[] = [];
    const handler = (event: Event) =>
      requests.push((event as CustomEvent<unknown>).detail);
    window.addEventListener(OPEN_REMOTE_SESSION_EVENT, handler);
    const openLink = seen.pane.at(-1)?.['openLink'] as (href: string) => void;
    openLink('qwen-session://grandchild');
    window.removeEventListener(OPEN_REMOTE_SESSION_EVENT, handler);
    expect(requests).toEqual([
      {
        daemonLink: 'devbox',
        sessionId: 'grandchild',
        origin: 'https://devbox.example',
        workspaceCwd: '/srv/ws-b',
        workspaceGeneration: 'gen-b',
      },
    ]);
  });

  it('lets a remote panel notify without sending the page to its session', () => {
    render({ daemonLink: 'devbox', origin: 'https://devbox.example' });
    const notifications = seen.pane.at(-1)?.[
      'notifications'
    ] as TurnNotificationObserver;
    expect(notifications).not.toBe(pageNotifications);
    const event = { type: 'turn_end' } as never;
    notifications.observe('scope', 'grandchild', event, false, () => ({
      target: { sessionId: 'grandchild' } as never,
    }));
    const content = vi.mocked(pageNotifications.observe).mock.calls.at(-1)![4];
    expect(typeof content === 'function' ? content() : content).toEqual({
      target: undefined,
    });
  });

  it("keeps a local session on the page's connection", () => {
    render();
    expect(seen.workspace).toEqual([]);
    expect(seen.session.at(-1)?.['workspaceGeneration']).toBeUndefined();
    expect(seen.pane.at(-1)?.['readOnly']).toBe(true);
    expect(seen.pane.at(-1)?.['onRightPanelOpen']).toBeTypeOf('function');
    expect(seen.pane.at(-1)?.['openLink']).toBe(openSessionHref);
    expect(seen.pane.at(-1)?.['notifications']).toBe(pageNotifications);
  });
});
