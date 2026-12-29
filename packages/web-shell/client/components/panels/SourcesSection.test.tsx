// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions } from '../../daemon/session/types';
import type { SettingsScope } from '../../utils/navigationUrl';
import { I18nProvider } from '../../i18n';
import { SourcesSection, type SourcesState } from './SourcesSection';
import {
  SessionSourceNavigation,
  sessionSourceNavigation,
  useSessionSourceNavigation,
  type HostSessionSourceOpener,
} from '../sources/session-source-navigation';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  window.history.replaceState({}, '', '/');
});

function supportedState(): SourcesState {
  return {
    supported: true,
    sources: [],
    owner: { isCurrent: () => true },
    revision: 1,
    hydrated: true,
    loading: false,
    error: null,
    refresh: vi.fn(),
    upsert: vi.fn(),
    remove: vi.fn(),
  };
}

function mount(): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <SourcesSection state={supportedState()} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('SourcesSection add-source button', () => {
  it('is hidden by default', () => {
    const el = mount();
    expect(el.querySelector('button[aria-label="Add source"]')).toBeNull();
  });

  it('appears when the addSource URL parameter is set', () => {
    window.history.replaceState({}, '', '/?addSource=1');
    const el = mount();
    expect(el.querySelector('button[aria-label="Add source"]')).not.toBeNull();
  });
});

describe('delegated sessions in Sources', () => {
  const local = {
    type: 'session',
    scope: 'local',
    sessionId: 'child',
    workspaceCwd: '/a & b',
  } as const;
  const localWorkspace = {
    id: 'local-workspace',
    cwd: local.workspaceCwd,
    primary: false,
    trusted: true,
  };
  const remote = {
    type: 'session',
    scope: 'remote',
    sessionId: 'other',
    daemonLink: 'build',
    workspaceId: 'ws',
    workspaceGeneration: 'gen',
  } as const;
  const external = {
    type: 'session',
    scope: 'external',
    sessionId: 'shared',
    targetKey: 'host-ref',
  } as const;

  function render(
    locked?: string,
    resolve?: HostSessionSourceOpener,
    workspaces = [localWorkspace],
  ) {
    const state = supportedState();
    state.sources = [local, remote, external].map((locator) => ({
      id: locator.sessionId,
      title: locator.scope,
      kind: 'session',
      locator,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:00:00Z',
    }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const onOpen = vi.fn();
    const openLocal = vi.fn();
    const openRemote = vi.fn();
    const workspaceCapabilitiesRef = { current: { workspaces } };
    act(() =>
      root!.render(
        <I18nProvider language="en">
          <SessionSourceNavigation.Provider
            value={sessionSourceNavigation(
              'parent',
              {
                owner: state.owner,
                connectionRef: { current: { workspaceCwd: '/parent' } },
                workspaceCapabilitiesRef,
              },
              openLocal,
              openRemote,
              locked,
              resolve,
            )}
          >
            <SourcesSection state={state} onOpen={onOpen} />
          </SessionSourceNavigation.Provider>
        </I18nProvider>,
      ),
    );
    return {
      button: (name: string) =>
        container!.querySelector<HTMLButtonElement>(
          `button[aria-label^="${name}"]`,
        ),
      onOpen,
      openLocal,
      openRemote,
      state,
      workspaceCapabilitiesRef,
    };
  }

  it('opens sources only in the originating shell and leaves external entries inactive', () => {
    const { button, onOpen, state, openLocal, openRemote } = render();
    const otherShell = vi.fn();
    window.addEventListener('qwen:open-session', otherShell);
    window.addEventListener('qwen:open-remote-session', otherShell);
    try {
      button('Open session local')!.click();
      button('Open session remote')!.click();
      expect(openLocal).toHaveBeenCalledExactlyOnceWith(
        'child',
        '/a & b',
        expect.any(Function),
      );
      expect(openRemote).toHaveBeenCalledExactlyOnceWith(
        {
          sessionId: 'other',
          daemonLink: 'build',
          workspaceId: 'ws',
          workspaceGeneration: 'gen',
        },
        false,
        { isCurrent: expect.any(Function) },
      );
      expect(otherShell).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('qwen:open-session', otherShell);
      window.removeEventListener('qwen:open-remote-session', otherShell);
    }
    expect(button('Open session external')).toBeNull();
    expect(container!.textContent).toContain('Display only');
    expect(container!.innerHTML).not.toContain('host-ref');
    button('Source details remote')!.click();
    expect(onOpen).toHaveBeenCalledWith(state.sources[1]);
  });

  it('leaves remote sessions inactive without a daemon target provider', () => {
    const resolve = sessionSourceNavigation(
      'parent',
      {
        owner: supportedState().owner,
        connectionRef: { current: { workspaceCwd: local.workspaceCwd } },
        workspaceCapabilitiesRef: { current: undefined },
      },
      vi.fn(),
      undefined,
    );
    expect(resolve(remote)).toBeUndefined();
    expect(resolve(local)).toBeTypeOf('function');
  });

  it('keeps a local source readable when its workspace is unavailable', () => {
    const { button, onOpen, state } = render(undefined, undefined, []);
    expect(button('Open session local')).toBeNull();
    const details = button('Source details local')!;
    expect(details.closest('li')?.textContent).toContain('Display only');
    details.click();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(state.sources[0]);
  });

  it('rechecks local workspace availability when clicking a rendered opener', () => {
    const { button, openLocal, workspaceCapabilitiesRef } = render();
    workspaceCapabilitiesRef.current = {
      workspaces: [{ ...localWorkspace, trusted: false }],
    };
    button('Open session local')!.click();
    expect(openLocal).not.toHaveBeenCalled();
  });

  type PreparedSourceLoad = Awaited<
    ReturnType<DaemonSessionActions['prepareSessionLoad']>
  >;

  function renderPreparedLocal(
    prepareSessionLoad: DaemonSessionActions['prepareSessionLoad'],
  ) {
    const openSession = vi.fn();
    const reportError = vi.fn();
    const sessionOpenInvocationRef = { current: 0 };
    function LocalSource({
      page,
      category,
      scope,
      workspace,
    }: {
      page: 'chat' | 'settings';
      category?: string;
      scope?: SettingsScope;
      workspace?: string;
    }) {
      const resolve = useSessionSourceNavigation({
        parentSessionId: 'parent',
        view: ['chat', page === 'settings' ? page : null, false, undefined],
        settingsView: [category, scope],
        settingsWorkspace: workspace,
        context: {
          owner: { isCurrent: () => true },
          connectionRef: { current: { workspaceCwd: '/parent' } },
          workspaceCapabilitiesRef: {
            current: { workspaces: [localWorkspace] },
          },
        },
        prepareSessionLoad,
        openSession,
        openRemote: undefined,
        lockedWorkspaceCwdRef: { current: undefined },
        sessionOpenInvocationRef,
        isKnownLiveWorkspaceCwd: () => false,
        reportError,
      });
      return (
        <button type="button" onClick={resolve(local)}>
          Open session
        </button>
      );
    }
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const renderView = (
      page: 'chat' | 'settings',
      category?: string,
      scope?: SettingsScope,
      workspace?: string,
    ) =>
      act(() =>
        root!.render(
          <LocalSource
            page={page}
            category={category}
            scope={scope}
            workspace={workspace}
          />,
        ),
      );
    renderView('chat');
    return {
      button: container.querySelector('button')!,
      openSession,
      reportError,
      sessionOpenInvocationRef,
      renderView,
    };
  }

  it('hands a successful load to navigation once, after the child is ready', async () => {
    const load =
      Promise.withResolvers<
        Awaited<ReturnType<DaemonSessionActions['prepareSessionLoad']>>
      >();
    const prepare = vi.fn(() => load.promise);
    const { button, openSession, renderView } = renderPreparedLocal(prepare);
    act(() => {
      button.click();
      button.click();
    });
    renderView('settings');
    renderView('chat');
    act(() => button.click());
    expect(prepare).toHaveBeenCalledExactlyOnceWith(local.sessionId, {
      kind: 'workspace',
      cwd: local.workspaceCwd,
    });
    expect(openSession).not.toHaveBeenCalled();

    const session = { sessionId: local.sessionId } as DaemonSessionClient;
    const discard = vi.fn(async () => {});
    await act(async () => load.resolve({ session, discard }));
    expect(openSession).toHaveBeenCalledExactlyOnceWith(
      local.sessionId,
      local.workspaceCwd,
      { kind: 'workspace', cwd: local.workspaceCwd },
      session,
    );
    expect(discard).not.toHaveBeenCalled();
  });

  it('reports a rejected child load in the parent without navigating', async () => {
    const error = new Error('Workspace is not trusted');
    const { button, openSession, reportError } = renderPreparedLocal(
      vi.fn().mockRejectedValue(error),
    );
    await act(async () => button.click());
    expect(reportError).toHaveBeenCalledExactlyOnceWith(
      error,
      'Failed to open session',
    );
    expect(openSession).not.toHaveBeenCalled();
  });

  it('discards the loaded child if another navigation has taken over', async () => {
    const load =
      Promise.withResolvers<
        Awaited<ReturnType<DaemonSessionActions['prepareSessionLoad']>>
      >();
    const { button, openSession, sessionOpenInvocationRef } =
      renderPreparedLocal(() => load.promise);
    act(() => button.click());
    sessionOpenInvocationRef.current++;

    const discard = vi.fn(async () => {});
    await act(async () =>
      load.resolve({
        session: { sessionId: local.sessionId } as DaemonSessionClient,
        discard,
      }),
    );
    expect(discard).toHaveBeenCalledOnce();
    expect(openSession).not.toHaveBeenCalled();
  });

  it('discards a load after leaving and returning to the original view', async () => {
    const load =
      Promise.withResolvers<
        Awaited<ReturnType<DaemonSessionActions['prepareSessionLoad']>>
      >();
    const { button, openSession, renderView } = renderPreparedLocal(
      () => load.promise,
    );
    act(() => button.click());
    renderView('settings');
    renderView('chat');

    const session = { sessionId: local.sessionId } as DaemonSessionClient;
    const discard = vi.fn(async () => {});
    await act(async () => load.resolve({ session, discard }));
    expect(discard).toHaveBeenCalledOnce();
    expect(openSession).not.toHaveBeenCalled();
  });

  it.each([
    ['Advanced', 'workspace', '/parent'],
    ['Model', 'user', '/parent'],
    ['Model', 'workspace', '/settings-secondary'],
  ] as const)(
    'discards a load after switching Settings to %s (%s, %s)',
    async (category, scope, workspace) => {
      const load = Promise.withResolvers<PreparedSourceLoad>();
      const { button, openSession, renderView } = renderPreparedLocal(
        () => load.promise,
      );
      renderView('settings', 'Model', 'workspace', '/parent');
      act(() => button.click());
      renderView('settings', category, scope, workspace);

      const session = { sessionId: local.sessionId } as DaemonSessionClient;
      const discard = vi.fn(async () => {});
      await act(async () => load.resolve({ session, discard }));
      expect(discard).toHaveBeenCalledOnce();
      expect(openSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    { nextView: 'chat', loads: 2, opens: 1 },
    { nextView: 'settings', loads: 1, opens: 0 },
  ] as const)(
    'handles a click during release when the next view is $nextView',
    async ({ nextView, loads, opens }) => {
      const load = Promise.withResolvers<PreparedSourceLoad>();
      const release = Promise.withResolvers<void>();
      const discard = vi.fn(() => release.promise);
      const session = { sessionId: local.sessionId } as DaemonSessionClient;
      const prepare = vi
        .fn<DaemonSessionActions['prepareSessionLoad']>()
        .mockReturnValueOnce(load.promise)
        .mockResolvedValueOnce({ session, discard });
      const { button, openSession, renderView } = renderPreparedLocal(prepare);
      act(() => button.click());
      renderView('settings');
      renderView('chat');
      await act(async () => load.resolve({ session, discard }));
      expect(discard).toHaveBeenCalledOnce();

      act(() => {
        button.click();
        button.click();
      });
      expect(prepare).toHaveBeenCalledOnce();
      expect(openSession).not.toHaveBeenCalled();
      renderView(nextView);
      await act(async () => release.resolve());
      expect(prepare).toHaveBeenCalledTimes(loads);
      expect(openSession).toHaveBeenCalledTimes(opens);
      expect(discard).toHaveBeenCalledOnce();
    },
  );

  it('honors workspace locks and delegates external access to the host while the parent is current', () => {
    const open = vi.fn();
    let allowed = true;
    const { button, state } = render(
      '/parent',
      ({ parentSessionId, locator }) =>
        allowed &&
        parentSessionId === 'parent' &&
        locator.scope === 'external' &&
        locator.targetKey === 'host-ref'
          ? open
          : undefined,
    );
    expect(button('Open session local')).toBeNull();
    expect(button('Open session remote')).toBeNull();
    button('Open session external')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    allowed = false;
    button('Open session external')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    allowed = true;
    state.owner.isCurrent = () => false;
    button('Open session external')!.click();
    expect(open).toHaveBeenCalledTimes(1);
  });

  const remoteA = {
    type: 'session',
    scope: 'remote',
    sessionId: 'remote-a',
    daemonLink: 'devbox-a',
    workspaceId: 'ws-a',
    workspaceGeneration: 'gen-a',
  } as const;
  const remoteB = {
    type: 'session',
    scope: 'remote',
    sessionId: 'remote-b',
    daemonLink: 'devbox-b',
    workspaceId: 'ws-b',
    workspaceGeneration: 'gen-b',
  } as const;

  function renderRemoteNavigation(options?: {
    prepareSessionLoad?: DaemonSessionActions['prepareSessionLoad'];
    getHostOpener?: HostSessionSourceOpener;
  }) {
    const openSession = vi.fn();
    const reportError = vi.fn();
    const sessionOpenInvocationRef = { current: 0 };
    const lockedWorkspaceCwdRef: { current: string | undefined } = {
      current: undefined,
    };
    const owner = { isCurrent: () => true };
    const remoteCalls: Array<{
      sessionId: string;
      daemonLink?: string;
      isCurrent: () => boolean;
    }> = [];
    const openRemote = vi.fn(
      (
        request: { sessionId: string; daemonLink?: string },
        _toggle?: boolean,
        callOptions?: { beforeOpen?: () => void; isCurrent?: () => boolean },
      ) => {
        remoteCalls.push({
          sessionId: request.sessionId,
          daemonLink: request.daemonLink,
          isCurrent: () => callOptions?.isCurrent?.() !== false,
        });
      },
    );

    function Harness({
      page,
      category,
      scope,
      workspace,
      lockedWorkspaceCwd,
    }: {
      page: 'chat' | 'settings';
      category?: string;
      scope?: SettingsScope;
      workspace?: string;
      lockedWorkspaceCwd?: string;
    }) {
      lockedWorkspaceCwdRef.current = lockedWorkspaceCwd;
      const resolve = useSessionSourceNavigation({
        parentSessionId: 'parent',
        view: ['chat', page === 'settings' ? page : null, false, undefined],
        settingsView: [category, scope],
        settingsWorkspace: workspace,
        context: {
          owner,
          connectionRef: { current: { workspaceCwd: '/parent' } },
          workspaceCapabilitiesRef: {
            current: { workspaces: [localWorkspace] },
          },
        },
        prepareSessionLoad:
          options?.prepareSessionLoad ??
          vi.fn(
            () =>
              new Promise<PreparedSourceLoad>(() => {
                // intentionally unsettled unless test overrides
              }),
          ),
        openSession,
        openRemote,
        lockedWorkspaceCwd,
        lockedWorkspaceCwdRef,
        getHostOpener: options?.getHostOpener,
        sessionOpenInvocationRef,
        isKnownLiveWorkspaceCwd: () => false,
        reportError,
      });
      return (
        <div>
          <button
            type="button"
            data-source="remote-a"
            onClick={resolve(remoteA)}
          >
            Open A
          </button>
          <button
            type="button"
            data-source="remote-b"
            onClick={resolve(remoteB)}
          >
            Open B
          </button>
          <button type="button" data-source="local" onClick={resolve(local)}>
            Open Local
          </button>
          <button
            type="button"
            data-source="external"
            onClick={resolve(external)}
          >
            Open External
          </button>
        </div>
      );
    }

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    const renderView = (
      page: 'chat' | 'settings',
      extra?: {
        category?: string;
        scope?: SettingsScope;
        workspace?: string;
        lockedWorkspaceCwd?: string;
      },
    ) =>
      act(() =>
        root!.render(
          <Harness
            page={page}
            category={extra?.category}
            scope={extra?.scope}
            workspace={extra?.workspace}
            lockedWorkspaceCwd={extra?.lockedWorkspaceCwd}
          />,
        ),
      );
    renderView('chat');
    return {
      click: (source: 'remote-a' | 'remote-b' | 'local' | 'external') =>
        act(() =>
          container!
            .querySelector<HTMLButtonElement>(
              `button[data-source="${source}"]`,
            )!
            .click(),
        ),
      openRemote,
      openSession,
      remoteCalls,
      sessionOpenInvocationRef,
      lockedWorkspaceCwdRef,
      renderView,
    };
  }

  it('invalidates an earlier remote lookup when a newer remote or local source is selected', () => {
    const { click, remoteCalls } = renderRemoteNavigation();
    click('remote-a');
    expect(remoteCalls[0]?.isCurrent()).toBe(true);

    click('remote-b');
    expect(remoteCalls[0]?.isCurrent()).toBe(false);
    expect(remoteCalls[1]?.isCurrent()).toBe(true);

    click('local');
    expect(remoteCalls[1]?.isCurrent()).toBe(false);
  });

  it('discards a pending local source load when a remote source is selected', async () => {
    const load = Promise.withResolvers<PreparedSourceLoad>();
    const { click, openSession, remoteCalls } = renderRemoteNavigation({
      prepareSessionLoad: vi.fn(() => load.promise),
    });
    click('local');
    click('remote-a');
    expect(remoteCalls[0]?.isCurrent()).toBe(true);

    const discard = vi.fn(async () => {});
    await act(async () =>
      load.resolve({
        session: { sessionId: local.sessionId } as DaemonSessionClient,
        discard,
      }),
    );
    expect(discard).toHaveBeenCalledOnce();
    expect(openSession).not.toHaveBeenCalled();
    expect(remoteCalls[0]?.isCurrent()).toBe(true);
  });

  it('invalidates pending remote lookups across Settings navigation and accepts a fresh click after return', () => {
    const { click, remoteCalls, renderView } = renderRemoteNavigation();
    click('remote-a');
    expect(remoteCalls[0]?.isCurrent()).toBe(true);

    renderView('settings', {
      category: 'Model',
      scope: 'workspace',
      workspace: '/parent',
    });
    expect(remoteCalls[0]?.isCurrent()).toBe(false);

    renderView('chat');
    expect(remoteCalls[0]?.isCurrent()).toBe(false);

    click('remote-a');
    expect(remoteCalls).toHaveLength(2);
    expect(remoteCalls[0]?.isCurrent()).toBe(false);
    expect(remoteCalls[1]?.isCurrent()).toBe(true);
  });

  it('invalidates pending remote lookups on workspace lock changes, session switches, and external opens', () => {
    const hostOpen = vi.fn();
    const {
      click,
      openRemote,
      remoteCalls,
      renderView,
      lockedWorkspaceCwdRef,
      sessionOpenInvocationRef,
    } = renderRemoteNavigation({
      getHostOpener: ({ locator }) =>
        locator.scope === 'external' ? hostOpen : undefined,
    });

    // Lock prop change invalidates pending lookup even if later unlocked.
    click('remote-a');
    expect(remoteCalls[0]?.isCurrent()).toBe(true);
    renderView('chat', { lockedWorkspaceCwd: '/parent' });
    expect(remoteCalls[0]?.isCurrent()).toBe(false);
    renderView('chat', { lockedWorkspaceCwd: undefined });
    expect(remoteCalls[0]?.isCurrent()).toBe(false);

    // Ref lock before resolution invalidates pending lookup, and before click blocks launch.
    click('remote-a');
    expect(remoteCalls[1]?.isCurrent()).toBe(true);
    lockedWorkspaceCwdRef.current = '/parent';
    expect(remoteCalls[1]?.isCurrent()).toBe(false);
    const countBeforeLockedClick = openRemote.mock.calls.length;
    click('remote-b');
    expect(openRemote.mock.calls.length).toBe(countBeforeLockedClick);
    lockedWorkspaceCwdRef.current = undefined;

    // Session open invocation bump invalidates pending lookup.
    click('remote-a');
    const afterUnlock = remoteCalls.at(-1)!;
    expect(afterUnlock.isCurrent()).toBe(true);
    sessionOpenInvocationRef.current += 1;
    expect(afterUnlock.isCurrent()).toBe(false);

    // External host opener invalidates pending lookup.
    click('remote-b');
    const beforeExternal = remoteCalls.at(-1)!;
    expect(beforeExternal.isCurrent()).toBe(true);
    click('external');
    expect(hostOpen).toHaveBeenCalledOnce();
    expect(beforeExternal.isCurrent()).toBe(false);
  });
});
