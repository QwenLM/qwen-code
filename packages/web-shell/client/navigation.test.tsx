// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WebShellNavigationBoundary,
  useWebShellNavigation,
  type NavigationSessionProps,
} from './navigation';
import {
  continueGuardedNavigation,
  registerUnsavedNavigationGuard,
} from './unsaved-navigation-guard';
import { clearRemoteWorkspaceAddStep } from './config/remote-workspace-add';
import type { WebShellProps } from './App';
import {
  buildNavigationUrl,
  readNavigationUrl,
  WEB_SHELL_PAGES,
} from './utils/navigationUrl';

let controller: ReturnType<typeof useWebShellNavigation>;
let target: NavigationSessionProps;
let notify: NonNullable<WebShellProps['onSessionIdChange']>;
function Capture() {
  controller = useWebShellNavigation();
  return null;
}
let root: Root;
let container: HTMLDivElement;
function render(externalTarget: NavigationSessionProps = {}, enabled = true) {
  act(() =>
    root.render(
      <WebShellNavigationBoundary
        options={enabled ? { basePath: '/agentic-code' } : undefined}
        externalTarget={externalTarget}
      >
        {(nextTarget, onChange) => {
          target = nextTarget;
          notify = onChange;
          return <Capture />;
        }}
      </WebShellNavigationBoundary>,
    ),
  );
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  sessionStorage.clear();
  window.history.replaceState({ host: 'kept' }, '', '/agentic-code');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('navigation protocol', () => {
  it.each(WEB_SHELL_PAGES)(
    'round trips %s without session scope and preserves host query/hash',
    (page) => {
      const url = buildNavigationUrl(
        new URL(
          'https://host/agentic-code/session/a?workspace=w&context=live&instanceId=i&instanceType=dsw#host',
        ),
        { page },
        '/agentic-code/',
      );
      expect(url.pathname).toBe(`/agentic-code/${page}`);
      expect(url.search).toBe('?instanceId=i&instanceType=dsw');
      expect(url.hash).toBe('#host');
      expect(readNavigationUrl(url, '/agentic-code')).toEqual({ page });
    },
  );
  it('keeps inboxEvent only for event-inbox navigation', () => {
    const inbox = new URL(
      'https://host/agentic-code/event-inbox?inboxEvent=E123&instanceId=i#host',
    );
    const samePage = buildNavigationUrl(
      inbox,
      { page: 'event-inbox' },
      '/agentic-code',
    );
    expect(samePage.searchParams.get('inboxEvent')).toBe('E123');
    expect(samePage.searchParams.get('instanceId')).toBe('i');
    expect(samePage.hash).toBe('#host');
    expect(
      buildNavigationUrl(
        inbox,
        { page: 'event-inbox' },
        '/other',
      ).searchParams.has('inboxEvent'),
    ).toBe(false);
    expect(
      buildNavigationUrl(
        inbox,
        { page: 'chat', sessionId: 's1' },
        '/agentic-code',
      ).searchParams.has('inboxEvent'),
    ).toBe(false);
    expect(
      buildNavigationUrl(
        new URL('https://host/agentic-code/session/s1?inboxEvent=E123'),
        { page: 'event-inbox' },
        '/agentic-code',
      ).searchParams.has('inboxEvent'),
    ).toBe(false);
  });
  it('encodes session and workspace, prioritizes context and enforces the base boundary', () => {
    const route = {
      page: 'chat' as const,
      sessionId: 'a/b 中文',
      workspaceId: 'w & x',
    };
    const url = buildNavigationUrl(new URL('https://host/'), route);
    expect(readNavigationUrl(url)).toEqual(route);
    url.searchParams.set('context', 'standalone');
    expect(readNavigationUrl(url)).toEqual({
      page: 'chat',
      sessionId: route.sessionId,
      context: 'standalone',
    });
    expect(
      readNavigationUrl(
        new URL('https://host/agentic-code-other/plugins'),
        '/agentic-code',
      ),
    ).toBeUndefined();
    expect(
      readNavigationUrl(
        new URL('https://host/agentic-code/session/%E0'),
        '/agentic-code',
      ),
    ).toBeUndefined();
  });
});

describe('navigation ownership', () => {
  it('retains the background session, remembers return context, and avoids duplicate page history', () => {
    window.history.replaceState(
      { host: 'kept' },
      '',
      '/agentic-code/session/a?workspace=w&instanceId=i',
    );
    render();
    const push = vi.spyOn(window.history, 'pushState');
    act(() => controller!.openPage('plugins'));
    expect(target).toMatchObject({ sessionId: 'a', workspaceId: 'w' });
    expect(window.location.pathname).toBe('/agentic-code/plugins');
    expect(window.history.state.host).toBe('kept');
    act(() => controller!.openPage('plugins'));
    expect(push).toHaveBeenCalledTimes(1);
    act(() => controller!.openPage('settings'));
    act(() => controller!.returnToChat());
    expect(window.location.pathname).toBe('/agentic-code/session/a');
    expect(window.location.search).toBe('?instanceId=i&workspace=w');
  });
  it('returns to the source session after remote workspace flow cleanup', () => {
    window.history.replaceState(
      { host: 'kept' },
      '',
      '/agentic-code/session/a?workspace=w',
    );
    render();
    act(() => notify('a', 'w'));
    act(() => controller!.openPage('plugins'));
    const url = new URL(location.href);
    url.searchParams.set('addRemoteWorkspace', 'browse');
    history.replaceState(history.state, '', url);
    clearRemoteWorkspaceAddStep();
    act(() => controller!.returnToChat());
    expect(location.pathname).toBe('/agentic-code/session/a');
    expect(location.search).toBe('?workspace=w');
    expect(history.state.host).toBe('kept');
  });
  it.each(['standalone', 'live'] as const)(
    'keeps %s draft context out of the URL and retains the daemon',
    (kind) => {
      window.history.replaceState(
        null,
        '',
        '/agentic-code?daemon=https%3A%2F%2Fremote.example',
      );
      render();
      act(() => notify(undefined, undefined, undefined, { kind }));
      expect(location.pathname).toBe('/agentic-code');
      expect(new URL(location.href).searchParams.has('context')).toBe(false);
      act(() => controller!.openPage('settings'));
      act(() => controller!.returnToChat());
      expect(new URL(location.href).searchParams.get('daemon')).toBe(
        'https://remote.example',
      );
    },
  );
  it('restores a URL session when the host provides standalone context', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/from-url?context=standalone',
    );
    render({ sessionContext: { kind: 'standalone' } });
    expect(target).toEqual({
      sessionId: 'from-url',
      workspaceId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    expect(location.pathname).toBe('/agentic-code/session/from-url');
  });
  it('preserves standalone context for a URL draft', () => {
    window.history.replaceState(null, '', '/agentic-code/?context=standalone');
    render({ sessionContext: { kind: 'standalone' } });
    expect(target).toEqual({ sessionContext: { kind: 'standalone' } });
    render({ sessionContext: { kind: 'live' } });
    expect(target).toEqual({ sessionContext: { kind: 'live' } });
  });
  it('keeps the requested origin while session loading is pending', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render();
    act(() => notify('a'));
    act(() => controller!.beginSessionNavigation('missing', 'unavailable'));
    act(() => controller!.openPage('plugins'));
    act(() => controller!.openPage('settings'));
    act(() => controller!.returnToChat());
    expect(location.pathname).toBe('/agentic-code/session/missing');
    expect(location.search).toBe('?workspace=unavailable');
  });
  it('protects initial session loading from empty callbacks and replaces canonical metadata', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/a?workspace=w',
    );
    render();
    const push = vi.spyOn(window.history, 'pushState');
    act(() => notify(undefined));
    expect(window.location.pathname).toBe('/agentic-code/session/a');
    act(() => notify('a', 'w', '/work'));
    expect(push).not.toHaveBeenCalled();
    expect(target.sessionId).toBe('a');
  });
  async function traverse(action: () => void) {
    await act(async () => {
      const popped = new Promise<void>((resolve) =>
        window.addEventListener('popstate', () => resolve(), { once: true }),
      );
      action();
      await popped;
    });
  }
  it.each([-1, 2])(
    'preserves history on cancel and replays the requested jump of %i',
    async (jump) => {
      history.replaceState(
        { marker: 'session' },
        '',
        '/agentic-code/session/p',
      );
      const bubbled = vi.fn();
      window.addEventListener('popstate', bubbled);
      render();
      act(() => controller!.openPage('plugins'));
      act(() => controller!.openPage('settings'));
      act(() => controller!.openPage('goals'));
      const length = history.length;
      await traverse(() => history.go(-2));
      expect(controller!.route.page).toBe('plugins');
      history.replaceState(null, '', '/agentic-code/plugins?fanout=1');
      bubbled.mockClear();
      const guard = vi.fn<(proceed: () => void, cancel: () => void) => void>();
      const unregister = registerUnsavedNavigationGuard(guard);
      try {
        for (const delta of [jump < 0 ? 1 : -1, jump]) {
          guard.mockClear();
          history.go(delta);
          await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
          expect(location.pathname).toBe('/agentic-code/plugins');
          expect(location.search).toBe('?fanout=1');
          expect(controller!.route.page).toBe('plugins');
          expect(bubbled).not.toHaveBeenCalled();
          expect(history.length).toBe(length);
          const [proceed, cancel] = guard.mock.calls[0]!;
          if (delta === jump)
            await traverse(() => continueGuardedNavigation(proceed));
          else cancel();
        }
        expect(controller!.route.page).toBe(jump < 0 ? 'chat' : 'goals');
        expect(bubbled).toHaveBeenCalledOnce();
        expect(history.length).toBe(length);
      } finally {
        unregister();
        window.removeEventListener('popstate', bubbled);
      }
      await traverse(() => history.go(jump < 0 ? 2 : -1));
      expect(controller!.route.page).toBe('settings');
      await traverse(() => history.go(-2));
      expect(target.sessionId).toBe('p');
    },
  );
  it('preserves forward entries after accepting Back outside the shell', async () => {
    history.replaceState(null, '', '/host-page');
    history.pushState(
      { __qwenWebShellNavigation: { index: 1 } },
      '',
      '/agentic-code',
    );
    render();
    act(() => controller!.openPage('settings'));
    await traverse(() => history.back());
    const guard = vi.fn<(proceed: () => void, cancel: () => void) => void>();
    const unregister = registerUnsavedNavigationGuard(guard);
    try {
      history.back();
      await vi.waitFor(() => expect(guard).toHaveBeenCalledOnce());
      expect(location.pathname).toBe('/agentic-code');
      await traverse(guard.mock.calls[0]![0]);
      expect(location.pathname).toBe('/host-page');
      history.forward();
      await vi.waitFor(() => expect(guard).toHaveBeenCalledTimes(2));
      guard.mock.calls[1]![1]();
      expect(location.pathname).toBe('/host-page');
    } finally {
      unregister();
    }
    await traverse(() => history.go(2));
    expect(location.pathname).toBe('/agentic-code/settings');
  });
  it('direct page return is an empty target and popstate does not write history', () => {
    window.history.replaceState(null, '', '/agentic-code/goals');
    render();
    act(() => controller!.returnToChat());
    expect(target.sessionId).toBeUndefined();
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/b?context=live',
    );
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(target).toMatchObject({
      sessionId: 'b',
      sessionContext: { kind: 'live' },
    });
    act(() => notify(undefined));
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
  it.each(['standalone', 'live'] as const)(
    'retains %s context across a page and return',
    (kind) => {
      window.history.replaceState(
        null,
        '',
        `/agentic-code/session/a?context=${kind}&workspace=ignored`,
      );
      render();
      expect(target.sessionContext).toEqual({ kind });
      expect(target.workspaceId).toBeUndefined();
      act(() => notify('a', undefined, undefined, { kind }));
      act(() => controller!.openPage('settings'));
      act(() => controller!.returnToChat());
      expect(new URLSearchParams(location.search).get('context')).toBe(kind);
      expect(new URLSearchParams(location.search).has('workspace')).toBe(false);
    },
  );
  it('allows the first allocation after returning from a directly opened page', () => {
    window.history.replaceState(null, '', '/agentic-code/plugins');
    render();
    act(() => controller!.returnToChat());
    act(() => notify('new-session'));
    expect(location.pathname).toBe('/agentic-code/session/new-session');
  });

  it('rejects a stale session callback while replay clears the session', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render();
    act(() => notify('a'));
    window.history.replaceState(null, '', '/agentic-code');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    act(() => notify('a'));
    expect(location.pathname).toBe('/agentic-code');
    expect(target.sessionId).toBeUndefined();
  });
  it('pushes an explicit session selection once and ignores stale callbacks', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render();
    act(() => notify('a'));
    act(() => controller!.openPage('plugins'));
    const push = vi.spyOn(history, 'pushState');
    act(() => controller!.beginSessionNavigation('b'));
    act(() => controller!.reconcilePage(undefined));
    act(() => notify('a'));
    expect(location.pathname).toBe('/agentic-code/session/b');
    act(() => notify('b'));
    expect(location.pathname).toBe('/agentic-code/session/b');
    expect(push).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'replaces the source history entry when the current session moves (source closed=%s)',
    (sourceClosed) => {
      history.replaceState(
        null,
        '',
        '/agentic-code/session/a?workspace=source',
      );
      render();
      act(() => notify('a', 'source', '/source'));
      const push = vi.spyOn(history, 'pushState');
      const replace = vi.spyOn(history, 'replaceState');
      const releaseSource = controller!.holdSessionForMove('a')!;

      if (sourceClosed) {
        act(() => notify(undefined));
        expect(location.search).toBe('?workspace=source');
        expect(target.sessionId).toBe('a');
      }

      act(() => {
        expect(releaseSource(true)).toBe(true);
        controller!.beginSessionNavigation(
          'a',
          'destination',
          { kind: 'workspace', cwd: '/destination' },
          'replace',
        );
      });
      if (!sourceClosed) act(() => notify(undefined));
      act(() => notify('a', 'destination', '/destination'));

      expect(location.pathname).toBe('/agentic-code/session/a');
      expect(location.search).toBe('?workspace=destination');
      expect(target).toMatchObject({
        sessionId: 'a',
        workspaceId: 'destination',
      });
      expect(push).not.toHaveBeenCalled();
      expect(replace).toHaveBeenCalledOnce();
    },
  );

  it('reports a deferred close if the move finishes without following', () => {
    history.replaceState(null, '', '/agentic-code/session/a?workspace=source');
    render();
    act(() => notify('a', 'source'));
    const releaseSource = controller!.holdSessionForMove('a')!;
    act(() => notify(undefined));
    expect(target.sessionId).toBe('a');

    act(() => {
      releaseSource(false);
    });
    expect(location.pathname).toBe('/agentic-code');
    expect(target.sessionId).toBeUndefined();
  });

  it('discards a deferred close when Back supersedes the move', () => {
    history.replaceState(null, '', '/agentic-code/session/a?workspace=source');
    render();
    act(() => notify('a', 'source'));
    const releaseSource = controller!.holdSessionForMove('a')!;
    act(() => notify(undefined));
    history.replaceState(
      null,
      '',
      '/agentic-code/session/previous?workspace=source',
    );
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    act(() => notify('previous', 'source'));

    act(() => {
      expect(releaseSource(false)).toBe(false);
    });
    expect(location.pathname).toBe('/agentic-code/session/previous');
    expect(target.sessionId).toBe('previous');
  });

  it('updates the current panel return address after a confirmed move', () => {
    history.replaceState(
      { host: 'kept' },
      '',
      '/agentic-code/session/a?workspace=source&instanceId=i',
    );
    render();
    act(() => notify('a', 'source'));
    act(() => controller!.openPage('settings'));
    const confirmMove = controller!.trackSessionMove('a', 'source');
    expect(history.state.__qwenWebShellNavigation.source).toContain(
      'workspace=source',
    );

    act(() => notify(undefined));
    const length = history.length;
    act(() => confirmMove('destination'));

    expect(location.pathname).toBe('/agentic-code/settings');
    expect(history.length).toBe(length);
    expect(history.state.host).toBe('kept');
    expect(history.state.__qwenWebShellNavigation.source).toContain(
      '?instanceId=i&workspace=destination',
    );
    act(() => controller!.returnToChat());
    expect(target).toMatchObject({
      sessionId: 'a',
      workspaceId: 'destination',
    });
  });

  it('repairs a previously saved panel after the navigation boundary remounts', () => {
    const source = '/agentic-code/session/a?workspace=source';
    history.replaceState(null, '', source);
    render();
    act(() => notify('a', 'source'));
    act(() => controller!.openPage('settings'));
    const savedPanel = history.state;

    history.replaceState(null, '', source);
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    act(() => notify('a', 'source'));
    act(() => controller!.trackSessionMove('a', 'source')('destination'));

    act(() => root.unmount());
    root = createRoot(container);
    render();
    expect(location.search).toBe('?workspace=destination');

    history.replaceState(savedPanel, '', '/agentic-code/settings');
    const push = vi.spyOn(history, 'pushState');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(push).not.toHaveBeenCalled();
    expect(location.pathname).toBe('/agentic-code/settings');
    expect(target).toMatchObject({
      sessionId: 'a',
      workspaceId: 'destination',
    });
    expect(history.state.__qwenWebShellNavigation.source).toContain(
      'workspace=destination',
    );
    act(() => controller!.returnToChat());
    expect(location.pathname).toBe('/agentic-code/session/a');
    expect(location.search).toBe('?workspace=destination');
  });

  it('replays repeated moves including the primary workspace within the same daemon only', () => {
    const daemon = 'daemon=https%3A%2F%2Fone.example';
    const session = '/agentic-code/session/a';
    const source = `${session}?${daemon}&workspace=source`;
    history.replaceState(null, '', source);
    render();
    act(() => controller!.trackSessionMove('a', 'source')('destination'));
    act(() => controller!.trackSessionMove('a', 'destination')(undefined));
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(location.search).toBe(`?${daemon}`);
    expect(target.workspaceId).toBeUndefined();

    act(() => controller!.trackSessionMove('a', undefined)('source'));
    history.replaceState(
      null,
      '',
      `${session}?${daemon}&workspace=destination`,
    );
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(target.workspaceId).toBe('source');

    const otherDaemon = 'daemon=https%3A%2F%2Ftwo.example';
    history.replaceState(
      null,
      '',
      `${session}?${otherDaemon}&workspace=destination`,
    );
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(target.workspaceId).toBe('destination');
  });

  it('does not let a host echo of the reported session replace an open page', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/a?workspace=w',
    );
    render();
    act(() => notify('a', 'w', '/work'));
    act(() => controller!.openPage('settings'));
    render({ sessionId: 'a', workspaceId: 'w' });
    expect(location.pathname).toBe('/agentic-code/settings');
    expect(controller!.route.page).toBe('settings');
  });

  it('external target changes take precedence, while disabled mode leaves URLs alone', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render({ sessionId: 'external' });
    expect(target.sessionId).toBe('external');
    render({ sessionId: 'next', workspaceId: 'w' });
    expect(window.location.pathname).toBe('/agentic-code/session/next');
    render({ sessionId: 'host' }, false);
    act(() => notify('other'));
    expect(controller).toBeUndefined();
    expect(target.sessionId).toBe('host');
    expect(window.location.pathname).toBe('/agentic-code/session/next');
  });

  it('parses and builds optional category and scope query params on /settings', () => {
    expect(
      readNavigationUrl(
        new URL(
          'https://host.example/agentic-code/settings?category=Daemon&scope=user&instanceId=abc',
        ),
        '/agentic-code',
      ),
    ).toEqual({ page: 'settings', category: 'Daemon', scope: 'user' });

    expect(
      readNavigationUrl(
        new URL(
          'https://host.example/agentic-code/settings?category=%20%20&scope=bogus',
        ),
        '/agentic-code',
      ),
    ).toEqual({ page: 'settings' });

    expect(
      readNavigationUrl(
        new URL(
          'https://host.example/agentic-code/settings?category=Review&scope=invalid',
        ),
        '/agentic-code',
      ),
    ).toEqual({ page: 'settings', category: 'Review' });

    expect(
      buildNavigationUrl(
        new URL('https://host.example/agentic-code/?instanceId=abc'),
        { page: 'settings', category: 'Daemon', scope: 'user' },
        '/agentic-code',
      ).href,
    ).toBe(
      'https://host.example/agentic-code/settings?instanceId=abc&category=Daemon&scope=user',
    );

    expect(
      buildNavigationUrl(
        new URL(
          'https://host.example/agentic-code/settings?instanceId=abc&category=Daemon&scope=user',
        ),
        { page: 'plugins' },
        '/agentic-code',
      ).href,
    ).toBe('https://host.example/agentic-code/plugins?instanceId=abc');

    expect(
      buildNavigationUrl(
        new URL(
          'https://host.example/agentic-code/settings?instanceId=abc&category=Daemon&scope=user',
        ),
        { page: 'chat', sessionId: 's1' },
        '/agentic-code',
      ).href,
    ).toBe('https://host.example/agentic-code/session/s1?instanceId=abc');
  });

  it('syncs settings category and scope with replaceState without polluting history', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/s1?instanceId=host',
    );
    render();
    const beforeOpen = history.length;

    act(() => controller!.openPage('settings'));
    expect(location.pathname).toBe('/agentic-code/settings');
    expect(location.search).toBe('?instanceId=host');
    expect(history.length).toBe(beforeOpen + 1);
    const revAfterOpen = controller!.revision;

    act(() => controller!.replaceSettingsParams({ category: 'Daemon' }));
    expect(location.search).toBe('?instanceId=host&category=Daemon');
    expect(history.length).toBe(beforeOpen + 1);
    expect(controller!.revision).toBe(revAfterOpen);
    expect(controller!.route).toEqual({ page: 'settings', category: 'Daemon' });

    act(() => controller!.replaceSettingsParams({ scope: 'user' }));
    expect(location.search).toBe('?instanceId=host&category=Daemon&scope=user');
    expect(history.length).toBe(beforeOpen + 1);
    expect(controller!.route).toEqual({
      page: 'settings',
      category: 'Daemon',
      scope: 'user',
    });

    // Opening settings with explicit options while already on settings replaces
    // rather than pushing another history entry.
    act(() => controller!.openPage('settings', { category: 'Review' }));
    expect(location.search).toBe('?instanceId=host&category=Review');
    expect(history.length).toBe(beforeOpen + 1);

    // Calling openPage('settings') without options while already on settings
    // keeps the current category/scope untouched.
    act(() => controller!.openPage('settings'));
    expect(location.search).toBe('?instanceId=host&category=Review');

    act(() => controller!.returnToChat());
    expect(location.pathname).toBe('/agentic-code/session/s1');
    expect(location.search).toBe('?instanceId=host');

    // replaceSettingsParams is ignored outside the settings page.
    act(() => controller!.replaceSettingsParams({ category: 'Daemon' }));
    expect(location.pathname).toBe('/agentic-code/session/s1');
    expect(location.search).toBe('?instanceId=host');
  });

  it('hydrates settings category and scope on cold load and popstate', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/settings?category=Daemon&scope=user',
    );
    render();
    expect(controller!.route).toEqual({
      page: 'settings',
      category: 'Daemon',
      scope: 'user',
    });
    expect(location.search).toBe('?category=Daemon&scope=user');

    history.replaceState(
      history.state,
      '',
      '/agentic-code/settings?category=Review&scope=workspace',
    );
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(controller!.route).toEqual({
      page: 'settings',
      category: 'Review',
      scope: 'workspace',
    });
  });
});
