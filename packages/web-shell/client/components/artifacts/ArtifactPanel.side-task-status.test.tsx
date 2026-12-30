/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionLiveState,
} from '@qwen-code/sdk/daemon';
import type { DaemonPromptSettledListener } from '../../daemon/session/types';
import { I18nProvider } from '../../i18n';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store';
import {
  cleanupReact,
  mountReact,
  rerenderReact,
} from '../../test/reactHarness';
import { ArtifactPanel } from './ArtifactPanel';

const client = {} as DaemonClient;
const store = getSessionCatalogStore(client);
const child = { sessionId: 'child', title: 'Build', workspaceCwd: '/w' };
const tab = {
  ...child,
  kind: 'side_task' as const,
  id: 'tab',
  parentSessionId: 'parent',
};
const connection = { ...child, status: 'connected', catchingUp: false };
let prompt = 'idle';
let blocks: unknown[] = [];
let settle: DaemonPromptSettledListener;
vi.mock('../../daemon/session/DaemonSessionProvider', async (original) => ({
  ...(await original<
    typeof import('../../daemon/session/DaemonSessionProvider')
  >()),
  useDaemonPromptSettled: (listener: DaemonPromptSettledListener) => {
    settle = listener;
  },
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useWorkspace: () => ({ client }),
  useWorkspaceActions: () => ({}),
  useConnection: () => connection,
  useActions: () => ({}),
  usePromptStatus: () => prompt,
  useTranscriptBlocks: () => blocks,
  useTranscriptHistory: () => ({}),
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../ChatPane', () => ({ ChatPane: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  Object.assign(connection, child, { status: 'connected', catchingUp: false });
  blocks = [];
  prompt = 'idle';
});
afterEach(() => {
  cleanupReact();
  store.markWorkspaceLiveStateUnavailable('/w');
});
function live(
  patch: Partial<DaemonSessionLiveState> = {},
): DaemonSessionLiveState {
  return {
    sessionId: 'child',
    clientCount: 1,
    hasActivePrompt: false,
    activeWorkState: 'idle',
    hasTurnError: false,
    isWaitingForPermission: false,
    isWaitingForUserQuestion: false,
    ...patch,
  };
}
function publish(...rows: DaemonSessionLiveState[]) {
  act(() => {
    store.applyLiveState('/w', rows, performance.now());
  });
}
const archiveTasks = vi.fn();
function panel(open = true, parent = 'parent', archive = false) {
  return (
    <I18nProvider language="en">
      <ArtifactPanel
        artifacts={[]}
        tabs={open ? [tab] : []}
        activeTabId={open ? 'tab' : null}
        reviewChanges={[]}
        selectedReviewPath={null}
        currentSessionId={parent}
        workspaceCwd="/w"
        sideTaskAvailable
        sideTaskLiveStateEnabled
        sideTasks={[
          { ...child, archivable: true },
          { ...child, sessionId: 'other', title: 'Other', archivable: true },
          {
            ...child,
            sessionId: 'foreign',
            workspaceCwd: '/other',
            title: 'Foreign',
          },
        ]}
        onCreateSideTask={vi.fn()}
        onArchiveSideTasks={archive ? archiveTasks : undefined}
        onSelectTab={vi.fn()}
        onCloseTab={vi.fn()}
        onOpenFilePreview={vi.fn()}
        onClose={vi.fn()}
      />
    </I18nProvider>
  );
}
const icon = '[data-web-shell-session-status-icon]';
function status() {
  return document
    .querySelector(`[role="tab"] ${icon}`)
    ?.getAttribute('data-web-shell-session-status-icon');
}
it('combines title and live status without archiving hidden rows', () => {
  publish(
    live({ hasTurnError: true }),
    live({ sessionId: 'other', hasTurnError: true }),
  );
  const root = mountReact(panel(false, 'parent', true));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const input = document.querySelector<HTMLInputElement>(
    'input[type="search"]',
  )!;
  const select = document.querySelector<HTMLSelectElement>(
    'select[aria-label="Status"]',
  )!;
  act(() => {
    select.value = 'error';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '  BuIL ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const menu = () => document.querySelector('[role="menu"]')!.textContent;
  expect(menu()).toContain('Build');
  expect(menu()).not.toContain('Other');
  publish(live({ hasActivePrompt: true }));
  expect(menu()).toContain('No results');
  expect(menu()).not.toContain('Archive completed');
  publish(live({ hasTurnError: true }));
  const bulk = Array.from(
    document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((row) => row.textContent?.includes('Archive completed'))!;
  act(() => bulk.click());
  expect(archiveTasks).toHaveBeenCalledExactlyOnceWith([
    { ...child, archivable: true },
  ]);
});

it.each([true, false])(
  'shows only scoped live rows, without reordering (archive %s)',
  (archive) => {
    publish(
      live({ hasActivePrompt: true }),
      live({ sessionId: 'foreign', hasTurnError: true }),
    );
    const root = mountReact(panel(false, 'parent', archive));
    const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Side task'),
    )!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const rows = Array.from(
      document.querySelectorAll('[role="menuitem"]'),
    ).slice(0, 3);
    expect(rows.map((row) => row.textContent)).toEqual([
      'Build',
      'Other',
      'Foreign',
    ]);
    expect(rows[0]?.querySelector(icon)?.getAttribute('aria-label')).toBe(
      'Running',
    );
    expect(document.querySelectorAll(icon)).toHaveLength(1);
    publish(
      live({ isWaitingForPermission: true, hasActivePrompt: true }),
      live({ sessionId: 'other', isWaitingForUserQuestion: true }),
    );
    expect(rows[0]?.querySelector(icon)?.getAttribute('title')).toBe(
      'Waiting for approval',
    );
    expect(rows[1]?.querySelector(icon)?.getAttribute('aria-label')).toBe(
      'User input needed',
    );
    publish(live({ hasTurnError: true }));
    expect(rows[0]?.querySelector(icon)?.getAttribute('aria-label')).toBe(
      'Error',
    );
    expect(rows[1]?.querySelector(icon)).toBeNull();
    act(() => store.markWorkspaceLiveStateUnavailable('/w'));
    expect(document.querySelector(icon)).toBeNull();
  },
);
it('requires an observed terminal transition, never initial idle, missing or unknown', () => {
  publish(live());
  const root = mountReact(panel());
  expect(status()).toBeUndefined();
  publish(live({ hasActivePrompt: true }));
  expect(status()).toBe('running');
  publish(live({ activeWorkState: 'unknown' }));
  expect(status()).toBeUndefined();
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  expect(root.querySelector('[role="tab"]')?.getAttribute('title')).toBe(
    'Build · Finished',
  );
  publish(live({ hasRunningBackgroundTasks: true }));
  expect(status()).toBe('background');
  rerenderReact(root, panel(true, 'different'));
  expect(status()).toBeUndefined();
  publish();
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
});
it('ignores an in-flight response but accepts the next identical observation', () => {
  mountReact(panel());
  const running = live({ hasActivePrompt: true });
  const started = performance.now();
  act(() => settle({ sessionId: 'child', promptId: 'one', outcome: 'failed' }));
  act(() => {
    store.applyLiveState('/w', [running], started);
  });
  expect(status()).toBe('error');
  publish(running);
  expect(status()).toBe('running');
  publish(live());
  expect(status()).toBe('unread');
  act(() =>
    settle({ sessionId: 'child', promptId: 'two', outcome: 'cancelled' }),
  );
  expect(status()).toBeUndefined();
  publish(live({ hasTurnError: true }));
  expect(status()).toBe('error');
});
it('uses only the mounted child and discards stale or replayed outcomes', () => {
  const root = mountReact(panel());
  const terminal = {
    sessionId: 'child',
    promptId: 'turn',
    outcome: 'completed' as const,
  };
  act(() => settle({ ...terminal, replay: true }));
  act(() => settle({ ...terminal, sessionId: 'parent' }));
  expect(status()).toBeUndefined();
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  blocks = [
    {
      kind: 'permission',
      sessionId: 'child',
      toolCall: { rawInput: { questions: [] } },
    },
  ];
  rerenderReact(root, panel());
  expect(status()).toBe('question');
  blocks = [{ kind: 'permission', sessionId: 'child' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  blocks = [];
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() => settle(terminal));
  expect(status()).toBe('unread');
  prompt = 'waiting';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() => settle({ ...terminal, outcome: 'failed' }));
  expect(status()).toBe('error');
  connection.status = 'disconnected';
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
  connection.status = 'connected';
  connection.sessionId = 'another';
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
});
