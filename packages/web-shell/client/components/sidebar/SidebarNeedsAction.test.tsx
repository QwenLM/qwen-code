// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  installSidebarDomShims,
  makeSidebarSession,
} from '../../test/sidebarHarness';
import { SidebarNeedsAction } from './SidebarNeedsAction';

installSidebarDomShims();
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
afterEach(() => act(() => root.unmount()));

function mount(
  sessions: DaemonSessionSummary[],
  cached: DaemonSessionSummary[] = [],
  liveStateCwds?: string[],
) {
  const store = new SessionCatalogStore({} as DaemonClient);
  vi.spyOn(store, 'peekWorkspaceSessions').mockImplementation((cwd) =>
    cached.filter((s) => s.workspaceCwd === cwd),
  );
  const refresh = vi.spyOn(store, 'requestWorkspaceLiveStateRefresh');
  const onOpen = vi.fn();
  root = createRoot(host);
  const rerender = (nextSessions: DaemonSessionSummary[]) => {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SidebarNeedsAction
            store={store}
            cwds={['/tmp/project', '/b']}
            liveStateCwds={liveStateCwds}
            sessions={nextSessions}
            canOpen={(s) => s.sessionId !== 'denied'}
            onOpen={onOpen}
          />
        </I18nProvider>,
      ),
    );
  };
  rerender(sessions);
  return { store, onOpen, rerender, refresh };
}

it('keeps equal ids in different workspaces and navigates only to the chosen session', () => {
  const a = makeSidebarSession('same', {
    isWaitingForUserQuestion: true,
    hasActivePrompt: true,
  });
  const b = makeSidebarSession('same', {
    workspaceCwd: '/b',
    isWaitingForPermission: true,
  });
  const { onOpen } = mount(
    [a],
    [makeSidebarSession('resume', { needsContinuation: true }), a, b],
  );
  const [toggle, first, second, last] = host.querySelectorAll('button');
  expect(toggle.textContent).toContain('Needs your attention3');
  expect(first.textContent).toContain('Input');
  expect(second.textContent).toContain('Approval');
  expect(last.textContent).toContain('Continue');
  act(() => toggle.click());
  expect(host.querySelectorAll('button')).toHaveLength(1);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  act(() => toggle.click());
  act(() => host.querySelectorAll('button')[2].click());
  expect(onOpen.mock.calls).toEqual([[b]]);
});

it('hides inactive, retrying and inaccessible rows', () => {
  const wait = { isWaitingForPermission: true };
  mount([
    makeSidebarSession('ordinary'),
    makeSidebarSession('busy', {
      needsContinuation: true,
      hasActivePrompt: true,
    }),
    makeSidebarSession('retry', {
      needsContinuation: true,
      retryStatus: { attempt: 1, maxRetries: 3, delayMs: 100, retryAt: 123 },
    }),
    makeSidebarSession('unknown', { ...wait, workspaceCwd: '/untrusted' }),
    makeSidebarSession('archived', { ...wait, isArchived: true }),
    makeSidebarSession('denied', wait),
  ]);
  expect(host.childElementCount).toBe(0);
});

it('keeps persisted continuation rows while live-state errors clear only volatile waits', () => {
  const cwd = '/tmp/project';
  const { store } = mount([
    makeSidebarSession('cont', { needsContinuation: true }),
  ]);
  expect(host.textContent).toContain('Continue');
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
    store.applyLiveState(cwd, []);
  });
  act(() => store.recordLiveStateError(cwd, new Error('offline')));
  expect(host.textContent).toContain('Continue');
  act(() => store.clearLiveStateError(cwd));
  expect(host.textContent).toContain('Continue');
  act(() => release());
});

it('uses live updatedAt to decide whether a healthy snapshot supersedes continuation', () => {
  const cwd = '/tmp/project';
  const { store } = mount([
    makeSidebarSession('cont', { needsContinuation: true }),
  ]);
  expect(host.textContent).toContain('Continue');
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
  });
  act(() =>
    store.applyLiveState(cwd, [
      {
        sessionId: 'cont',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]),
  );
  expect(host.childElementCount).toBe(0);
  act(() =>
    store.applyLiveState(cwd, [
      {
        sessionId: 'cont',
        clientCount: 1,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2025-12-31T00:00:00.000Z',
      },
    ]),
  );
  expect(host.textContent).toContain('Continue');
  act(() => release());
});

it('drops non-web-shell sources and store-archived cached rows', () => {
  const cached = makeSidebarSession('cached-archived', {
    needsContinuation: true,
  });
  const { store } = mount(
    [
      makeSidebarSession('channel', {
        sourceType: 'channel',
        isWaitingForPermission: true,
      }),
    ],
    [cached],
  );
  expect(host.textContent).toContain('Continue');
  expect(host.textContent).not.toContain('Approval');
  act(() => store.markSessionsArchived(['cached-archived'], '/tmp/project'));
  expect(host.childElementCount).toBe(0);
});

it('prefers fresh session props over stale cached waits', () => {
  const cached = makeSidebarSession('same', {
    isWaitingForPermission: true,
    hasActivePrompt: true,
  });
  const fresh = makeSidebarSession('same', { needsContinuation: true });
  mount([fresh], [cached]);
  expect(host.textContent).toContain('Continue');
  expect(host.textContent).not.toContain('Approval');
});

it('does not infer freshness from the first render of a delayed snapshot', () => {
  const delayed = makeSidebarSession('in-flight', { needsContinuation: true });
  const { store, rerender } = mount([]);
  act(() => store.markSessionsArchived(['in-flight'], '/tmp/project'));
  rerender([delayed]);
  expect(host.childElementCount).toBe(0);
  act(() => store.unmarkSessionsArchived(['in-flight'], '/tmp/project'));
  expect(host.textContent).toContain('Continue');
});

it('hides a session archived after its session snapshot was captured', () => {
  const { store } = mount([
    makeSidebarSession('stale-archived', { needsContinuation: true }),
  ]);
  act(() => store.markSessionsArchived(['stale-archived'], '/tmp/project'));
  expect(host.childElementCount).toBe(0);
});

it('does not treat a returning pre-mark session object as fresh', () => {
  const session = makeSidebarSession('returning-stale', {
    needsContinuation: true,
  });
  const { store, rerender } = mount([session]);
  act(() => store.markSessionsArchived(['returning-stale'], '/tmp/project'));
  expect(host.childElementCount).toBe(0);
  rerender([]);
  rerender([session]);
  expect(host.childElementCount).toBe(0);
});

it('prioritizes user input over approval when both flags are present', () => {
  mount([
    makeSidebarSession('both', {
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
      hasActivePrompt: true,
    }),
  ]);
  expect(host.textContent).toContain('Input');
  expect(host.textContent).not.toContain('Approval');
});

it('keeps persisted continuation when the live snapshot is missing or stale after an error', () => {
  const cwd = '/tmp/project';
  const { store } = mount([
    makeSidebarSession('cont', {
      needsContinuation: true,
      isWaitingForPermission: true,
    }),
  ]);
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
  });
  expect(host.textContent).toContain('Continue');
  expect(host.textContent).not.toContain('Approval');
  act(() => {
    store.applyLiveState(cwd, [
      {
        sessionId: 'cont',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
        retryStatus: {
          attempt: 1,
          maxRetries: 3,
          delayMs: 100,
          retryAt: 123,
        },
        updatedAt: '2099-01-01T00:00:00.000Z',
      },
    ]);
  });
  expect(host.childElementCount).toBe(0);
  act(() => store.recordLiveStateError(cwd, new Error('offline')));
  expect(host.textContent).toContain('Continue');
  expect(host.textContent).not.toContain('Approval');
  act(() => store.clearLiveStateError(cwd));
  act(() => release());
});

it('keeps persisted continuation when live errors leave live-derived fields on the cached session', () => {
  const cwd = '/tmp/project';
  const { store } = mount([
    makeSidebarSession('busy', {
      needsContinuation: true,
      hasActivePrompt: true,
      retryStatus: {
        attempt: 1,
        maxRetries: 3,
        delayMs: 100,
        retryAt: 123,
      },
      isWaitingForPermission: true,
    }),
  ]);
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
  });
  act(() => store.recordLiveStateError(cwd, new Error('offline')));
  expect(host.textContent).toContain('Continue');
  expect(host.textContent).not.toContain('Approval');
  act(() => release());
});

it('does not surface stale cached approval for a filtered workspace without live state', () => {
  const cached = makeSidebarSession('cached', {
    isWaitingForPermission: true,
    hasActivePrompt: true,
  });
  const { store } = mount([], [cached], ['/b']);
  expect(store.isWorkspaceLiveStateEnabled('/tmp/project')).toBe(false);
  expect(host.childElementCount).toBe(0);
});

it('keeps a fresh session-prop wait visible when its workspace is filtered', () => {
  const fresh = makeSidebarSession('fresh', {
    isWaitingForPermission: true,
    hasActivePrompt: true,
  });
  mount([fresh], [], ['/b']);
  expect(host.textContent).toContain('Approval');
});

it('uses coarse-pointer target sizes and focus rings on attention controls', () => {
  mount([makeSidebarSession('wait', { isWaitingForPermission: true })]);
  const buttons = [...host.querySelectorAll('button')];
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    expect(button.className).toContain('pointer-coarse:min-h-11');
    expect(button.className).toContain('focus-visible:ring-2');
  }
});

it('removes resolved, unavailable and deleted waits without refetching', () => {
  const cwd = '/tmp/project';
  const { store, refresh } = mount([
    makeSidebarSession('a', { isWaitingForPermission: true }),
  ]);
  expect(host.textContent).toContain('Approval');
  let release: () => void;
  act(() => {
    release = store.retainWorkspaceLiveState(cwd);
  });
  act(() => {
    store.applyLiveState(cwd, [
      {
        sessionId: 'a',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        isWaitingForUserQuestion: false,
      },
    ]);
  });
  expect(host.textContent).toContain('Approval');
  act(() => {
    store.applyLiveState(cwd, []);
  });
  expect(host.childElementCount).toBe(0);
  act(() => store.markWorkspaceLiveStateUnavailable(cwd));
  expect(host.childElementCount).toBe(0);
  act(() => {
    store.applyLiveState(cwd, [
      {
        sessionId: 'a',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: true,
      },
    ]);
  });
  expect(host.textContent).toContain('Input');
  act(() => store.recordLiveStateError(cwd, new Error('offline')));
  expect(host.childElementCount).toBe(0);
  act(() => store.clearLiveStateError(cwd));
  expect(host.textContent).toContain('Input');
  act(() => store.markSessionsDeleted(['a'], cwd));
  expect(host.childElementCount).toBe(0);
  expect(refresh).not.toHaveBeenCalled();
  act(() => release());
});
