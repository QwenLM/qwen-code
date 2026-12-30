/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionLiveState,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, useTranslator } from '../i18n';
import { ToastHost, type WebShellToast } from '../components/ToastHost';
import { getSessionCatalogStore } from '../session-catalog/session-catalog-store';
import { cleanupReact, mountReact, rerenderReact } from '../test/reactHarness';
import { useSideTaskAlerts } from './useSideTaskAlerts';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const client = {} as DaemonClient;
const store = getSessionCatalogStore(client);
const task = { sessionId: 'child', title: 'Build', workspaceCwd: '/w' };
const tasks = [task, { ...task, sessionId: 'foreign', workspaceCwd: '/x' }];
const open = vi.fn();
const running = { hasActivePrompt: true };
const approval = { ...running, isWaitingForPermission: true };
const question = { ...running, isWaitingForUserQuestion: true };
const error = { hasTurnError: true };
let clock = 0;
afterEach(() => {
  cleanupReact();
  store.markWorkspaceLiveStateUnavailable('/w');
  open.mockClear();
});
function Harness({ parent, focused }: { parent?: string; focused?: string }) {
  const [toasts, setToasts] = useState<WebShellToast[]>([]);
  const t = useTranslator('en');
  useSideTaskAlerts({
    t,
    client,
    cwd: '/w',
    parent,
    tasks,
    tabs:
      focused && parent
        ? [
            {
              ...task,
              kind: 'side_task',
              id: 'tab',
              sessionId: focused,
              parentSessionId: parent,
            },
          ]
        : [],
    activeTabId: null,
    open,
    setToasts,
  });
  return (
    <ToastHost
      toasts={toasts}
      onDismiss={(id) =>
        setToasts((items) => items.filter((item) => item.id !== id))
      }
    />
  );
}
function view(parent?: string, focused?: string) {
  return (
    <I18nProvider language="en">
      <Harness parent={parent} focused={focused} />
    </I18nProvider>
  );
}
function publish(
  patch?: Partial<DaemonSessionLiveState>,
  at = performance.now() + ++clock,
) {
  const rows = patch
    ? [
        {
          sessionId: 'child',
          clientCount: 1,
          hasActivePrompt: false,
          activeWorkState: 'idle' as const,
          hasTurnError: false,
          isWaitingForPermission: false,
          isWaitingForUserQuestion: false,
          ...patch,
        },
      ]
    : [];
  act(() => {
    store.applyLiveState('/w', rows, at);
  });
}
const alerts = () => document.querySelectorAll('[data-web-shell-toast]');
it('announces each edge once and opens only on explicit activation', () => {
  mountReact(view('a'));
  publish(approval);
  expect(alerts()).toHaveLength(0);
  publish(question);
  expect(alerts()[0]?.textContent).toContain('User input needed');
  publish(approval);
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]?.textContent).toMatch(/approval/i);
  act(() => alerts()[0]!.querySelectorAll('button')[1]!.click());
  publish(approval);
  expect(alerts()).toHaveLength(0);
  publish(running);
  publish(error);
  expect(alerts()[0]?.getAttribute('data-tone')).toBe('error');
  publish(running);
  expect(alerts()).toHaveLength(0);
  publish({});
  publish({});
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]?.textContent).toContain('Finished');
  expect(open).not.toHaveBeenCalled();
  act(() => alerts()[0]!.querySelector('button')!.click());
  expect(open).toHaveBeenCalledExactlyOnceWith(task);
  expect(alerts()).toHaveLength(0);
});
it('resets on focus, parent change, disconnect and lost coverage', () => {
  const root = mountReact(view('a'));
  publish(running);
  publish(question);
  expect(alerts()).toHaveLength(1);
  rerenderReact(root, view('a', 'child'));
  publish(approval);
  expect(alerts()).toHaveLength(0);
  rerenderReact(root, view('a'));
  publish(error);
  expect(alerts()).toHaveLength(0);
  for (const parent of ['b', undefined, 'a']) {
    publish(running);
    rerenderReact(root, view(parent));
    publish(approval);
    expect(alerts()).toHaveLength(0);
  }
  publish(running);
  act(() => store.markWorkspaceLiveStateUnavailable('/w'));
  publish(error);
  publish(running);
  publish();
  publish({});
  expect(alerts()).toHaveLength(0);
});
it('ignores stale requests, foreign rows, background work and ambiguous stops', () => {
  mountReact(view('a'));
  for (const sessionId of ['foreign', 'unknown']) {
    publish({ sessionId, ...running });
    publish({ sessionId, ...approval });
    expect(alerts()).toHaveLength(0);
  }
  publish(running, 0);
  publish(error);
  publish(running);
  publish(approval, 0);
  expect(alerts()).toHaveLength(0);
  publish({ hasTurnError: undefined });
  expect(alerts()).toHaveLength(0);
  publish({ activeWorkState: 'active' });
  publish({});
  expect(alerts()).toHaveLength(0);
  publish({
    ...running,
    backgroundTurn: { kind: 'agent', taskId: 't', turnId: 'r', startedAt: 1 },
  });
  publish({});
  expect(alerts()).toHaveLength(0);
  publish(running);
  publish({ hasRunningBackgroundTasks: true });
  publish({});
  expect(alerts()).toHaveLength(0);
});
