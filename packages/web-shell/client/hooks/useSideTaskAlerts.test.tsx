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
function Harness({
  parent,
  focused,
  items = tasks,
}: {
  parent?: string;
  focused?: string;
  items?: typeof tasks;
}) {
  const [toasts, setToasts] = useState<WebShellToast[]>([]);
  const t = useTranslator('en');
  useSideTaskAlerts({
    t,
    client,
    cwd: '/w',
    parent,
    tasks: items,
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
function view(parent?: string, focused?: string, items?: typeof tasks) {
  return (
    <I18nProvider language="en">
      <Harness parent={parent} focused={focused} items={items} />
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
  publish({
    backgroundTurn: { kind: 'agent', taskId: 't', turnId: 'r', startedAt: 1 },
  });
  expect(alerts()).toHaveLength(0);
  publish(running);
  publish({ activeWorkState: 'unknown' });
  expect(alerts()).toHaveLength(0);
  publish(running);
  publish({ hasRunningBackgroundTasks: true });
  publish({});
  expect(alerts()).toHaveLength(0);
});
it('drops an observation started before the current subscription baseline', () => {
  const now = vi.spyOn(performance, 'now');
  try {
    now.mockReturnValue(100);
    const root = mountReact(view('a'));
    now.mockReturnValue(200);
    rerenderReact(root, view('a', undefined, [...tasks]));
    publish(running, 150);
    publish(approval, 250);
    expect(alerts()).toHaveLength(0);
  } finally {
    now.mockRestore();
  }
});
it('truncates titles without splitting a surrogate pair', () => {
  const title = task.title;
  task.title = `${'a'.repeat(79)}🚀tail`;
  try {
    mountReact(view('a'));
    publish(running);
    publish(error);
    const text = alerts()[0]?.textContent ?? '';
    expect(text).toContain(`${'a'.repeat(79)}🚀...`);
    expect(text).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  } finally {
    task.title = title;
  }
});
it('updates task metadata after a catalog refresh', () => {
  const root = mountReact(view('a'));
  publish(running);
  publish(approval);
  const updated = [{ ...task, title: 'Renamed' }, tasks[1]];
  rerenderReact(root, view('a', undefined, updated));
  expect(alerts()[0]?.textContent).toContain('Renamed');
  expect(alerts()[0]?.textContent).not.toContain('Build');
  act(() => alerts()[0]!.querySelector('button')!.click());
  expect(open).toHaveBeenCalledExactlyOnceWith(updated[0]);
});
