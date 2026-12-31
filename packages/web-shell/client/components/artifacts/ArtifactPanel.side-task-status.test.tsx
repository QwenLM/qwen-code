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
          child,
          { ...child, sessionId: 'other', title: 'Other' },
          {
            ...child,
            sessionId: 'foreign',
            workspaceCwd: '/other',
            title: 'Foreign',
          },
        ]}
        onCreateSideTask={vi.fn()}
        onArchiveSideTasks={archive ? vi.fn() : undefined}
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
  publish(live());
  expect(status()).toBe('unread');
  expect(root.querySelector('[role="tab"]')?.getAttribute('title')).toBe(
    'Build · Finished',
  );
  publish(live({ hasActivePrompt: true }));
  publish(live({ hasTurnError: true }));
  expect(status()).toBe('error');
  publish(live());
  expect(status()).toBeUndefined();
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  rerenderReact(root, panel(true, 'different'));
  expect(status()).toBeUndefined();
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
  publish(live({ hasRunningBackgroundTasks: true }));
  expect(status()).toBe('background');
  publish();
  expect(status()).toBeUndefined();
});
it('does not infer completion when hasTurnError is missing', () => {
  mountReact(panel());
  const active = live({ hasActivePrompt: true });
  delete active.hasTurnError;
  publish(active);
  expect(status()).toBe('running');
  const idle = live();
  delete idle.hasTurnError;
  publish(idle);
  expect(status()).toBeUndefined();
});
it('keeps a failed panel override when hasTurnError is missing', () => {
  mountReact(panel());
  act(() =>
    settle({ sessionId: 'child', promptId: 'failed', outcome: 'failed' }),
  );
  expect(status()).toBe('error');
  const idle = live();
  delete idle.hasTurnError;
  publish(idle);
  expect(status()).toBe('error');
});
it('keeps a snapshot background state over an active panel finish', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  const started = performance.now();
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'completed',
    }),
  );
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ hasRunningBackgroundTasks: true })],
      started,
    );
  });
  expect(status()).toBe('background');
});
it('does not let an older snapshot attention state override a finished panel', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  const started = performance.now();
  prompt = 'idle';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'completed',
    }),
  );
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ hasActivePrompt: true, isWaitingForPermission: true })],
      started,
    );
  });
  expect(status()).toBe('unread');
});
it('records cancellation immediately while reconnecting', () => {
  const root = mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  connection.status = 'connecting';
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'cancelled',
      replay: true,
    }),
  );
  expect(status()).toBeUndefined();
  rerenderReact(root, panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = Array.from(
    document.querySelectorAll('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Build'));
  expect(menuRow?.querySelector(icon)).toBeNull();
});
it('ignores queued prompt terminals while a turn is active', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  publish(live({ hasActivePrompt: true }));
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'queued',
      outcome: 'cancelled',
      queued: true,
    }),
  );
  rerenderReact(root, panel(false));
  publish(live());
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = Array.from(
    document.querySelectorAll('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Build'));
  expect(
    menuRow
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('unread');
});
it('records cancellation before an active prompt transitions to idle', () => {
  const root = mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  prompt = 'streaming';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'cancelled' }),
  );
  rerenderReact(root, panel(false));
  publish(live());
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = Array.from(
    document.querySelectorAll('[role="menuitem"]'),
  ).find((item) => item.textContent?.includes('Build'));
  expect(menuRow?.querySelector(icon)).toBeNull();
});
it('keeps a snapshot error while the open child reports no local status', () => {
  publish(live({ hasTurnError: true }));
  mountReact(panel());
  expect(status()).toBe('error');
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
it('applies a replay settlement buffered while reconnecting', () => {
  const root = mountReact(panel());
  connection.status = 'connecting';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'failed',
      replay: true,
    }),
  );
  expect(status()).toBeUndefined();
  connection.status = 'connected';
  rerenderReact(root, panel());
  expect(status()).toBe('error');
});
it('keeps cancelled children undecorated after their tab unmounts until new work', () => {
  const root = mountReact(panel());
  publish(live({ hasActivePrompt: true }));
  publish(live());
  expect(status()).toBe('unread');
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'cancelled' }),
  );
  expect(status()).toBeUndefined();
  rerenderReact(root, panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = () =>
    Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Build'),
    );
  expect(menuRow()?.querySelector(icon)).toBeNull();
  publish(live({ hasActivePrompt: true }));
  expect(
    menuRow()
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('running');
  publish(live());
  expect(
    menuRow()
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('unread');
});
it('does not let an older live observation clear cancellation', () => {
  const root = mountReact(panel());
  const startedBefore = performance.now();
  act(() =>
    settle({ sessionId: 'child', promptId: 'turn', outcome: 'cancelled' }),
  );
  expect(status()).toBeUndefined();
  act(() => {
    store.applyLiveState(
      '/w',
      [live({ hasActivePrompt: true })],
      startedBefore,
    );
  });
  expect(status()).toBeUndefined();
  act(() => {
    store.applyLiveState('/w', [live()], performance.now());
  });
  expect(status()).toBeUndefined();
  rerenderReact(root, panel(false));
  const trigger = Array.from(root.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Side task'),
  )!;
  act(() => {
    trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  });
  const menuRow = () =>
    Array.from(document.querySelectorAll('[role="menuitem"]')).find((item) =>
      item.textContent?.includes('Build'),
    );
  expect(menuRow()?.querySelector(icon)).toBeNull();
  publish(live({ hasActivePrompt: true }));
  expect(
    menuRow()
      ?.querySelector(icon)
      ?.getAttribute('data-web-shell-session-status-icon'),
  ).toBe('running');
});
it('does not infer completion from non-prompt activity', () => {
  mountReact(panel());
  publish(live({ hasRunningBackgroundTasks: true }));
  expect(status()).toBe('background');
  publish(live());
  expect(status()).toBeUndefined();
  publish(live({ activeWorkState: 'active' }));
  expect(status()).toBe('running');
  publish(live());
  expect(status()).toBeUndefined();
});
it('keeps local active and attention statuses across a stale idle snapshot', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  publish(live());
  expect(status()).toBe('running');
  blocks = [{ kind: 'permission', sessionId: 'child' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  publish(live());
  expect(status()).toBe('approval');
  blocks = [
    {
      kind: 'permission',
      sessionId: 'child',
      toolCall: { rawInput: { questions: [] } },
    },
  ];
  rerenderReact(root, panel());
  expect(status()).toBe('question');
  publish(live());
  expect(status()).toBe('question');
});
it('keeps a settlement observed while an active kind is still visible', () => {
  const root = mountReact(panel());
  prompt = 'streaming';
  rerenderReact(root, panel());
  act(() =>
    settle({
      sessionId: 'child',
      promptId: 'turn',
      outcome: 'completed',
    }),
  );
  expect(status()).toBe('running');
  prompt = 'idle';
  rerenderReact(root, panel());
  expect(status()).toBe('unread');
  prompt = 'waiting';
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  prompt = 'idle';
  rerenderReact(root, panel());
  expect(status()).toBeUndefined();
});
it('accepts locally bound replay settlements and filters foreign outcomes', () => {
  const root = mountReact(panel());
  const terminal = {
    sessionId: 'child',
    promptId: 'turn',
    outcome: 'completed' as const,
  };
  act(() => settle({ ...terminal, replay: true }));
  expect(status()).toBe('unread');
  act(() => settle({ ...terminal, sessionId: 'parent', outcome: 'failed' }));
  expect(status()).toBe('unread');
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
  blocks = [{ kind: 'permission', toolCall: { rawInput: { questions: [] } } }];
  rerenderReact(root, panel());
  expect(status()).toBe('question');
  blocks = [{ kind: 'permission' }];
  rerenderReact(root, panel());
  expect(status()).toBe('approval');
  blocks = [{ kind: 'permission', sessionId: 'another' }];
  rerenderReact(root, panel());
  expect(status()).toBe('running');
  blocks = [
    {
      kind: 'permission',
      sessionId: 'child',
      resolved: 'allow_once',
      toolCall: { rawInput: { questions: [] } },
    },
  ];
  rerenderReact(root, panel());
  expect(status()).toBe('running');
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
