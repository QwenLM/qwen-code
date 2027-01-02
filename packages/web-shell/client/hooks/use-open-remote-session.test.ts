// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { act, createElement, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { persistDaemonToken } from '../config/daemon';
import { DaemonTargetProvider } from '../config/daemon-target';
import { rememberRemoteConnection } from '../config/remote-connections';
import { I18nProvider } from '../i18n';
import { cleanupReact, mountReact } from '../test/reactHarness';
import {
  sessionSourceNavigation,
  useSessionSourceNavigation,
} from '../components/sources/session-source-navigation';
import {
  TOAST_REQUEST_EVENT,
  type ToastRequestDetail,
} from '../components/ToastHost';
import {
  findRemoteSessionTarget,
  useOpenRemoteSession,
  useOpenSubSessionInPanel,
} from './use-open-remote-session';
import {
  openRemoteSession,
  remotePanelLinkOpener,
} from '../components/messages/session-link';

const workspacesByOrigin = vi.hoisted(
  () =>
    new Map<
      string,
      | Array<Record<string, unknown>>
      | Error
      | 'hang'
      | (() => Promise<Array<Record<string, unknown>> | undefined>)
    >(),
);
const tokensByOrigin = vi.hoisted(() => new Map<string, string>());

vi.mock('@qwen-code/sdk/daemon', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/sdk/daemon')>()),
  DaemonClient: class {
    private readonly baseUrl: string;
    private readonly token: string | undefined;
    constructor({ baseUrl, token }: { baseUrl: string; token?: string }) {
      this.baseUrl = baseUrl;
      this.token = token;
    }
    async capabilities() {
      const expectedToken = tokensByOrigin.get(this.baseUrl);
      if (expectedToken !== undefined && this.token !== expectedToken) {
        throw new Error('401 Unauthorized');
      }
      const workspaces = workspacesByOrigin.get(this.baseUrl);
      if (workspaces === 'hang') return new Promise(() => {});
      if (workspaces instanceof Error) throw workspaces;
      if (typeof workspaces === 'function') {
        return { workspaces: await workspaces() };
      }
      return { workspaces };
    }
    dispose() {}
  },
}));

const B = 'https://devbox.example';
const C = 'https://decoy.example';
const binding = { workspaceId: 'ws-b', workspaceGeneration: 'generation-b' };
const originalHref = window.location.href;

const closedPanel = {
  openRef: { current: false },
  activeTabIdRef: { current: null },
  close: () => {},
};

/** The notices the hook raises, as App's toast listener would see them. */
function listenForNotices() {
  const unavailable = vi.fn();
  const handler = (event: Event) =>
    unavailable((event as CustomEvent<ToastRequestDetail>).detail.message);
  window.addEventListener(TOAST_REQUEST_EVENT, handler);
  noticeCleanups.push(() =>
    window.removeEventListener(TOAST_REQUEST_EVENT, handler),
  );
  return unavailable;
}
const noticeCleanups: Array<() => void> = [];

afterEach(() => {
  noticeCleanups.splice(0).forEach((cleanup) => cleanup());
  cleanupReact();
  window.history.replaceState(null, '', originalHref);
  window.localStorage.clear();
  persistDaemonToken('', window.location.origin);
  persistDaemonToken('', B);
  tokensByOrigin.clear();
  workspacesByOrigin.clear();
});

describe('findRemoteSessionTarget', () => {
  it('opens on the connection that lists the workspace with its generation', async () => {
    workspacesByOrigin.set(C, [
      { id: 'ws-b', cwd: '/srv/c', workspaceGeneration: 'other' },
    ]);
    workspacesByOrigin.set(B, [
      { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
    ]);
    await expect(findRemoteSessionTarget(binding, [C, B])).resolves.toEqual({
      origin: B,
      workspaceCwd: '/srv/b',
    });
  });

  it('answers on the first match without waiting for a slow connection', async () => {
    workspacesByOrigin.set(C, 'hang');
    workspacesByOrigin.set(B, [
      { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
    ]);
    await expect(findRemoteSessionTarget(binding, [C, B])).resolves.toEqual({
      origin: B,
      workspaceCwd: '/srv/b',
    });
  });

  it('opens nothing when the workspace was registered again', async () => {
    workspacesByOrigin.set(B, [{ id: 'ws-b', workspaceGeneration: 'newer' }]);
    await expect(
      findRemoteSessionTarget(binding, [B]),
    ).resolves.toBeUndefined();
  });

  it('opens nothing on a daemon that lists no generation', async () => {
    workspacesByOrigin.set(B, [{ id: 'ws-b' }]);
    await expect(
      findRemoteSessionTarget(binding, [B]),
    ).resolves.toBeUndefined();
  });

  it('skips a connection that cannot be reached', async () => {
    workspacesByOrigin.set(C, new Error('offline'));
    workspacesByOrigin.set(B, [
      { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
    ]);
    await expect(findRemoteSessionTarget(binding, [C, B])).resolves.toEqual({
      origin: B,
      workspaceCwd: '/srv/b',
    });
    await expect(
      findRemoteSessionTarget(binding, [C]),
    ).resolves.toBeUndefined();
  });
});

describe('useOpenRemoteSession', () => {
  const pageBinding = {
    id: 'ws-page',
    cwd: '/page-workspace',
    workspaceGeneration: 'generation-page',
  };
  const task: DaemonSessionSubSessionTaskStatus = {
    kind: 'session',
    id: 'task-1',
    sessionId: 'child-1',
    workspaceCwd: '/page-workspace',
    label: 'Page daemon child',
    status: 'running',
    startTime: 0,
    runtimeMs: 0,
    byPerson: false,
    daemonLink: 'page-daemon',
    workspaceId: pageBinding.id,
    workspaceGeneration: pageBinding.workspaceGeneration,
  };

  it.each(['page-token', undefined])(
    'opens a child on the page daemon only with its own token (%s)',
    async (pageToken) => {
      const pageOrigin = window.location.origin;
      window.history.replaceState(
        null,
        '',
        `/?daemon=${encodeURIComponent(B)}`,
      );
      rememberRemoteConnection(B);
      persistDaemonToken('focused-token', B);
      if (pageToken) persistDaemonToken(pageToken, pageOrigin);
      tokensByOrigin.set(pageOrigin, 'page-token');
      workspacesByOrigin.set(pageOrigin, [pageBinding]);

      const open = vi.fn();
      const unavailable = listenForNotices();
      function Chip() {
        const openRemoteSession = useOpenRemoteSession(open, closedPanel);
        return createElement('button', {
          onClick: () => openRemoteSession(task),
        });
      }
      const container = mountReact(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(DaemonTargetProvider, null, createElement(Chip)),
        ),
      );
      await act(async () => container.querySelector('button')!.click());

      if (pageToken) {
        expect(open).toHaveBeenCalledWith({
          sessionId: task.sessionId,
          workspaceCwd: pageBinding.cwd,
          label: task.label,
          daemonLink: task.daemonLink,
          remote: {
            daemonLink: task.daemonLink,
            origin: pageOrigin,
            workspaceGeneration: pageBinding.workspaceGeneration,
          },
        });
        expect(unavailable).not.toHaveBeenCalled();
      } else {
        expect(open).not.toHaveBeenCalled();
        expect(unavailable).toHaveBeenCalledWith(
          expect.stringContaining(`"${task.daemonLink}"`),
        );
      }
    },
  );
});

describe('session links to a linked daemon', () => {
  function mountListener() {
    const open = vi.fn();
    const unavailable = listenForNotices();
    function Listener() {
      useOpenRemoteSession(open, closedPanel);
      return null;
    }
    mountReact(
      createElement(
        I18nProvider,
        { language: 'en' },
        createElement(DaemonTargetProvider, null, createElement(Listener)),
      ),
    );
    return { open, unavailable };
  }

  it.each([true, false])(
    'opens a source only in its originating shell while the parent is current (%s)',
    async (stillCurrent) => {
      workspacesByOrigin.set(window.location.origin, [
        { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
      ]);
      const sibling = mountListener();
      const open = vi.fn();
      let current = true;
      function Source() {
        const navigate = sessionSourceNavigation(
          'parent',
          {
            owner: { isCurrent: () => current },
            connectionRef: { current: {} },
            workspaceCapabilitiesRef: { current: undefined },
          },
          vi.fn(),
          useOpenRemoteSession(open, closedPanel),
        );
        return createElement('button', {
          onClick: navigate({
            type: 'session',
            scope: 'remote',
            daemonLink: 'devbox',
            sessionId: 'child',
            ...binding,
          }),
        });
      }
      const container = mountReact(
        createElement(DaemonTargetProvider, null, createElement(Source)),
      );
      await act(async () => {
        container.querySelector('button')!.click();
        current = stillCurrent;
      });
      expect(open).toHaveBeenCalledTimes(stillCurrent ? 1 : 0);
      expect(sibling.open).not.toHaveBeenCalled();
    },
  );

  it('looks up the daemon of a link and opens the session there', async () => {
    window.history.replaceState(null, '', `/?fanout=${encodeURIComponent(B)}`);
    rememberRemoteConnection(B);
    workspacesByOrigin.set(B, [
      { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
    ]);
    const { open } = mountListener();
    await act(async () =>
      openRemoteSession({
        daemonLink: 'devbox',
        sessionId: 'child-1',
        workspaceId: 'ws-b',
        workspaceGeneration: 'generation-b',
      }),
    );
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith({
        sessionId: 'child-1',
        workspaceCwd: '/srv/b',
        label: '',
        daemonLink: 'devbox',
        remote: {
          daemonLink: 'devbox',
          origin: B,
          workspaceGeneration: 'generation-b',
        },
      }),
    );
  });

  it('opens a link from a remote panel back to the focused page daemon', async () => {
    const pageOrigin = window.location.origin;
    window.history.replaceState(null, '', `/?fanout=${encodeURIComponent(B)}`);
    rememberRemoteConnection(B);
    persistDaemonToken('devbox-token', B);
    persistDaemonToken('page-token', pageOrigin);
    tokensByOrigin.set(B, 'devbox-token');
    tokensByOrigin.set(pageOrigin, 'page-token');
    workspacesByOrigin.set(B, [
      { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
    ]);
    workspacesByOrigin.set(pageOrigin, [
      { id: 'ws-a', cwd: '/srv/a', workspaceGeneration: 'generation-a' },
    ]);
    const { open, unavailable } = mountListener();
    const openFromPanel = remotePanelLinkOpener({
      daemonLink: 'devbox',
      origin: B,
      workspaceCwd: '/srv/b',
      workspaceGeneration: 'generation-b',
    });

    await act(async () => {
      openFromPanel(
        'qwen-remote-session://page-daemon/child-a?workspace=ws-a&generation=generation-a',
      );
    });

    expect(open).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'child-a',
      workspaceCwd: '/srv/a',
      label: '',
      daemonLink: 'page-daemon',
      remote: {
        daemonLink: 'page-daemon',
        origin: pageOrigin,
        workspaceGeneration: 'generation-a',
      },
    });
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('opens a link from a panel on its daemon without a lookup', async () => {
    const { open } = mountListener();
    await act(async () =>
      openRemoteSession({
        daemonLink: 'devbox',
        sessionId: 'grandchild',
        origin: B,
        workspaceCwd: '/srv/other',
      }),
    );
    expect(open).toHaveBeenCalledWith({
      sessionId: 'grandchild',
      workspaceCwd: '/srv/other',
      label: '',
      daemonLink: 'devbox',
      remote: {
        daemonLink: 'devbox',
        origin: B,
        workspaceGeneration: undefined,
      },
    });
  });

  it('names the link when no connection serves it', async () => {
    const { open, unavailable } = mountListener();
    await act(async () =>
      openRemoteSession({ daemonLink: 'devbox', sessionId: 'child-1' }),
    );
    await vi.waitFor(() =>
      expect(unavailable).toHaveBeenCalledWith(
        expect.stringContaining('"devbox"'),
      ),
    );
    expect(open).not.toHaveBeenCalled();
  });

  it('invokes beforeOpen only when a link resolves', async () => {
    window.history.replaceState(null, '', `/?fanout=${encodeURIComponent(B)}`);
    rememberRemoteConnection(B);
    workspacesByOrigin.set(B, [
      { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
    ]);
    const unavailable = listenForNotices();
    const events: string[] = [];
    const open = vi.fn(() => {
      events.push('open');
    });
    let openRemote!: ReturnType<typeof useOpenRemoteSession>;
    function Capture() {
      openRemote = useOpenRemoteSession(open, closedPanel);
      return null;
    }
    mountReact(
      createElement(
        I18nProvider,
        { language: 'en' },
        createElement(DaemonTargetProvider, null, createElement(Capture)),
      ),
    );
    await act(async () =>
      openRemote({ daemonLink: 'devbox', sessionId: 'child-1' }, false, {
        beforeOpen: () => {
          events.push('beforeOpen');
        },
      }),
    );
    await vi.waitFor(() =>
      expect(unavailable).toHaveBeenCalledWith(
        expect.stringContaining('"devbox"'),
      ),
    );
    expect(events).toEqual([]);

    await act(async () =>
      openRemote(
        {
          daemonLink: 'devbox',
          sessionId: 'child-1',
          workspaceId: 'ws-b',
          workspaceGeneration: 'generation-b',
        },
        false,
        {
          beforeOpen: () => {
            events.push('beforeOpen');
          },
        },
      ),
    );
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(events).toEqual(['beforeOpen', 'open']);
  });

  it.each([
    {
      name: 'late match',
      result: [{ id: 'ws-a', cwd: '/srv/a', workspaceGeneration: 'gen-a' }],
    },
    { name: 'late miss', result: [] },
  ])(
    'ignores a stale remote lookup ($name) after a newer selection resolves',
    async ({ result }) => {
      window.history.replaceState(
        null,
        '',
        `/?fanout=${encodeURIComponent(B)}&fanout=${encodeURIComponent(C)}`,
      );
      rememberRemoteConnection(B);
      rememberRemoteConnection(C);
      const delayedA = Promise.withResolvers<
        Array<Record<string, unknown>> | undefined
      >();
      workspacesByOrigin.set(B, () => delayedA.promise);
      workspacesByOrigin.set(C, [
        { id: 'ws-c', cwd: '/srv/c', workspaceGeneration: 'gen-c' },
      ]);
      const open = vi.fn();
      const unavailable = listenForNotices();
      let openRemote!: ReturnType<typeof useOpenRemoteSession>;
      function Capture() {
        openRemote = useOpenRemoteSession(open, closedPanel);
        return null;
      }
      mountReact(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(DaemonTargetProvider, null, createElement(Capture)),
        ),
      );

      act(() => {
        openRemote({
          daemonLink: 'devbox-a',
          sessionId: 'child-a',
          workspaceId: 'ws-a',
          workspaceGeneration: 'gen-a',
        });
        openRemote({
          daemonLink: 'devbox-c',
          sessionId: 'child-c',
          workspaceId: 'ws-c',
          workspaceGeneration: 'gen-c',
        });
      });

      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
      expect(open).toHaveBeenCalledWith({
        sessionId: 'child-c',
        workspaceCwd: '/srv/c',
        label: '',
        daemonLink: 'devbox-c',
        remote: {
          daemonLink: 'devbox-c',
          origin: C,
          workspaceGeneration: 'gen-c',
        },
      });

      await act(async () => {
        delayedA.resolve(result);
        await Promise.resolve();
      });
      expect(open).toHaveBeenCalledTimes(1);
      expect(unavailable).not.toHaveBeenCalled();
    },
  );

  it('invalidates a pending async lookup on synchronous origin open and unmount', async () => {
    window.history.replaceState(null, '', `/?fanout=${encodeURIComponent(B)}`);
    rememberRemoteConnection(B);
    const firstLookup = Promise.withResolvers<
      Array<Record<string, unknown>> | undefined
    >();
    workspacesByOrigin.set(B, () => firstLookup.promise);
    const open = vi.fn();
    const unavailable = listenForNotices();
    let openRemote!: ReturnType<typeof useOpenRemoteSession>;
    function Capture() {
      openRemote = useOpenRemoteSession(open, closedPanel);
      return null;
    }
    mountReact(
      createElement(
        I18nProvider,
        { language: 'en' },
        createElement(DaemonTargetProvider, null, createElement(Capture)),
      ),
    );

    act(() => {
      openRemote({
        daemonLink: 'devbox-a',
        sessionId: 'child-a',
        workspaceId: 'ws-a',
        workspaceGeneration: 'gen-a',
      });
      openRemote({
        daemonLink: 'devbox-sync',
        sessionId: 'child-sync',
        origin: C,
        workspaceCwd: '/srv/sync',
      });
    });
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => {
      firstLookup.resolve([
        { id: 'ws-a', cwd: '/srv/a', workspaceGeneration: 'gen-a' },
      ]);
      await Promise.resolve();
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();

    const unmountLookup = Promise.withResolvers<
      Array<Record<string, unknown>> | undefined
    >();
    workspacesByOrigin.set(B, () => unmountLookup.promise);
    act(() => {
      openRemote({
        daemonLink: 'devbox-a',
        sessionId: 'child-a',
        workspaceId: 'ws-a',
        workspaceGeneration: 'gen-a',
      });
    });
    cleanupReact();
    await act(async () => {
      unmountLookup.resolve([]);
      await Promise.resolve();
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'delayed match',
      result: [
        { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
      ],
    },
    { name: 'delayed miss', result: [] },
  ])(
    'suppresses a pending remote source $name when workspace lock changes mid-lookup',
    async ({ result }) => {
      window.history.replaceState(
        null,
        '',
        `/?fanout=${encodeURIComponent(B)}`,
      );
      rememberRemoteConnection(B);
      let nextLookup = Promise.withResolvers<
        Array<Record<string, unknown>> | undefined
      >();
      workspacesByOrigin.set(B, () => nextLookup.promise);

      const open = vi.fn();
      const unavailable = listenForNotices();
      const lockedWorkspaceCwdRef: { current: string | undefined } = {
        current: undefined,
      };
      const sessionOpenInvocationRef = { current: 0 };
      const owner = { isCurrent: () => true };

      function SourcesHost({
        lockedWorkspaceCwd,
      }: {
        lockedWorkspaceCwd?: string;
      }) {
        lockedWorkspaceCwdRef.current = lockedWorkspaceCwd;
        const openRemote = useOpenRemoteSession(open, closedPanel);
        const navigate = useSessionSourceNavigation({
          parentSessionId: 'parent',
          view: ['chat', null, false, undefined],
          settingsView: [undefined, undefined],
          settingsWorkspace: undefined,
          context: {
            owner,
            connectionRef: { current: { workspaceCwd: '/parent' } },
            workspaceCapabilitiesRef: { current: undefined },
          },
          prepareSessionLoad: vi.fn(),
          openSession: vi.fn(),
          openRemote,
          lockedWorkspaceCwd,
          lockedWorkspaceCwdRef,
          sessionOpenInvocationRef,
          isKnownLiveWorkspaceCwd: () => false,
          reportError: vi.fn(),
        });
        return createElement('button', {
          onClick: navigate({
            type: 'session',
            scope: 'remote',
            daemonLink: 'devbox',
            sessionId: 'child',
            ...binding,
          }),
        });
      }

      let setLock!: (next: string | undefined) => void;
      function Wrapper() {
        const [lock, setLockState] = useState<string | undefined>(undefined);
        setLock = setLockState;
        return createElement(SourcesHost, { lockedWorkspaceCwd: lock });
      }

      const container = mountReact(
        createElement(
          I18nProvider,
          { language: 'en' },
          createElement(DaemonTargetProvider, null, createElement(Wrapper)),
        ),
      );

      act(() => container.querySelector('button')!.click());
      act(() => setLock('/locked'));
      await act(async () => {
        nextLookup.resolve(result);
        await Promise.resolve();
      });
      expect(open).not.toHaveBeenCalled();
      expect(unavailable).not.toHaveBeenCalled();

      // Fresh click after unlocking works again.
      nextLookup = Promise.withResolvers<
        Array<Record<string, unknown>> | undefined
      >();
      act(() => setLock(undefined));
      act(() => container.querySelector('button')!.click());
      await act(async () => {
        nextLookup.resolve([
          { id: 'ws-b', cwd: '/srv/b', workspaceGeneration: 'generation-b' },
        ]);
        await Promise.resolve();
      });
      expect(open).toHaveBeenCalledTimes(1);
    },
  );
});

describe('useOpenSubSessionInPanel', () => {
  afterEach(() => {
    cleanupReact();
  });

  it('routes local targets to openLocal and linked targets to openRemote', () => {
    const openRemote = vi.fn();
    const openLocal = vi.fn();
    let openSubSession!: ReturnType<typeof useOpenSubSessionInPanel>;
    function Capture() {
      openSubSession = useOpenSubSessionInPanel(openRemote, openLocal);
      return null;
    }
    mountReact(createElement(Capture));

    openSubSession({
      sessionId: 'local-1',
      workspaceCwd: '/ws/a',
      label: 'Local child',
    });
    expect(openLocal).toHaveBeenCalledWith({
      sessionId: 'local-1',
      workspaceCwd: '/ws/a',
      label: 'Local child',
    });
    expect(openRemote).not.toHaveBeenCalled();

    openSubSession({
      sessionId: 'remote-1',
      workspaceCwd: '/srv/b',
      label: 'Remote child',
      daemonLink: 'devbox',
      workspaceId: 'ws-b',
      workspaceGeneration: 'gen-b',
    });
    expect(openRemote).toHaveBeenCalledWith({
      daemonLink: 'devbox',
      sessionId: 'remote-1',
      workspaceCwd: '/srv/b',
      workspaceId: 'ws-b',
      workspaceGeneration: 'gen-b',
      label: 'Remote child',
    });

    openSubSession({
      sessionId: 'remote-2',
      workspaceCwd: '/srv/c',
      label: 'Remote minimal',
      daemonLink: 'devbox',
    });
    expect(openRemote).toHaveBeenLastCalledWith({
      daemonLink: 'devbox',
      sessionId: 'remote-2',
      workspaceCwd: '/srv/c',
      label: 'Remote minimal',
    });
  });

  it('reports local success and forwards remote open options', () => {
    const openRemote = vi.fn();
    const openLocal = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    let openSubSession!: ReturnType<typeof useOpenSubSessionInPanel>;
    function Capture() {
      openSubSession = useOpenSubSessionInPanel(openRemote, openLocal);
      return null;
    }
    mountReact(createElement(Capture));
    const onOpened = vi.fn();
    const isCurrent = vi.fn(() => true);
    const local = {
      sessionId: 'local-1',
      workspaceCwd: '/ws/a',
      label: 'Local child',
    };
    openSubSession(local, { onOpened, isCurrent });
    expect(onOpened).toHaveBeenCalledTimes(1);
    openSubSession(local, { onOpened, isCurrent });
    expect(onOpened).toHaveBeenCalledTimes(1);

    const remote = {
      daemonLink: 'devbox',
      sessionId: 'remote-1',
      workspaceCwd: '/srv/b',
      workspaceId: 'ws-b',
      workspaceGeneration: 'gen-b',
      label: 'Remote child',
    };
    openSubSession(remote, { onOpened, isCurrent });
    expect(openRemote).toHaveBeenLastCalledWith(
      {
        daemonLink: 'devbox',
        sessionId: 'remote-1',
        workspaceCwd: '/srv/b',
        workspaceId: 'ws-b',
        workspaceGeneration: 'gen-b',
        label: 'Remote child',
      },
      false,
      { beforeOpen: onOpened, isCurrent },
    );
  });
});
