// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Completion markers must survive a filtered-out snapshot.
 *
 * Switching the sidebar between Archived and Active empties the list without
 * changing provider scope, so "absent from this snapshot" cannot mean "read".
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { useManagedCompletedUnread } from './use-managed-completed-unread';

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;
let unread: ReadonlySet<string> = new Set();

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  unread = new Set();
});

function session(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's-bg',
    title: 'Task',
    phase: 'agent_running',
    lifecycleStatus: 'active',
    createdAt: 1,
    updatedAt: 2,
    runtimeReady: true,
    workspace: { workspaceId: 'ws', cwdRelative: '.' },
    ...overrides,
  } as ManagedAgentSessionSummary;
}

let current: {
  sessions: ManagedAgentSessionSummary[];
  activeId: string | undefined;
  scopeKey: string;
} = { sessions: [], activeId: undefined, scopeKey: 'java:c1' };

// One stable component type: a fresh type per render would remount the hook
// and discard the phase baseline this test exists to check.
function Harness() {
  unread = useManagedCompletedUnread(
    current.sessions,
    current.activeId,
    current.scopeKey,
  );
  return null;
}

function renderUnread(
  sessions: ManagedAgentSessionSummary[],
  activeId: string | undefined,
  scopeKey = 'java:c1',
): void {
  current = { sessions, activeId, scopeKey };
  if (!container) {
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
  }
  root?.render(<Harness />);
}

it('keeps the running baseline across an emptied snapshot so a later completion still marks unread', async () => {
  await act(async () => renderUnread([session()], 's-other'));
  expect(unread.has('s-bg')).toBe(false);

  // The Archived/Active filter clears the list without a scope change.
  await act(async () => renderUnread([], 's-other'));
  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-other'),
  );
  expect(unread.has('s-bg')).toBe(true);
});

it('does not clear an existing marker when the snapshot omits the session', async () => {
  await act(async () => renderUnread([session()], 's-other'));
  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-other'),
  );
  expect(unread.has('s-bg')).toBe(true);

  await act(async () => renderUnread([], 's-other'));
  expect(unread.has('s-bg')).toBe(true);

  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-other'),
  );
  expect(unread.has('s-bg')).toBe(true);
});

it('clears the marker for the session the user is reading', async () => {
  await act(async () => renderUnread([session()], 's-bg'));
  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-bg'),
  );
  expect(unread.has('s-bg')).toBe(false);
});

it('clears the marker once the session fails', async () => {
  await act(async () => renderUnread([session()], 's-other'));
  await act(async () =>
    renderUnread([session({ phase: 'failed' })], 's-other'),
  );
  expect(unread.has('s-bg')).toBe(false);
});

it('clears every marker when the provider scope changes', async () => {
  await act(async () => renderUnread([session()], 's-other'));
  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-other'),
  );
  expect(unread.has('s-bg')).toBe(true);

  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-other', 'java:c2'),
  );
  expect(unread.size).toBe(0);
});

it('clears the marker for the session being read even when a filter hides it', async () => {
  await act(async () => renderUnread([session()], 's-other'));
  await act(async () =>
    renderUnread([session({ phase: 'completed' })], 's-other'),
  );
  expect(unread.has('s-bg')).toBe(true);

  // The filter empties the list; the user is now reading s-bg.
  await act(async () => renderUnread([], 's-bg'));
  expect(unread.has('s-bg')).toBe(false);
});
