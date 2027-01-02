// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A background page is a patch: it refreshes the counters it carries and
 * clears the ones it no longer reports, because the server suppresses a
 * counter at zero rather than sending a zero. PR links are not counters: a
 * bind never moves `updatedAt`, so a page read before it cannot report the
 * absence of a link and must not clear one.
 */

import { expect, it } from 'vitest';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { mergeManagedBackgroundSession } from './managed-sidebar-bridge';

function row(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 's1',
    title: 'Task',
    phase: 'agent_running',
    lifecycleStatus: 'active',
    createdAt: 1,
    updatedAt: 10,
    runtimeReady: true,
    workspace: { workspaceId: 'ws', cwdRelative: '.' },
    ...overrides,
  } as ManagedAgentSessionSummary;
}

const pr = {
  number: 42,
  url: 'https://github.com/o/r/pull/42',
  state: 'open' as const,
};

it('adopts the counters and PR state a background page carries', () => {
  const merged = mergeManagedBackgroundSession(
    row(),
    undefined,
    row({
      updatedAt: 20,
      queuedMessageCount: 2,
      hasRunningBackgroundTasks: true,
      childSessionCount: 1,
      prs: [pr],
    }),
  );
  expect(merged.queuedMessageCount).toBe(2);
  expect(merged.hasRunningBackgroundTasks).toBe(true);
  expect(merged.childSessionCount).toBe(1);
  expect(merged.prs).toEqual([pr]);
});

it('clears a counter when the page stops reporting it, keeping the PR list', () => {
  const merged = mergeManagedBackgroundSession(
    row({
      queuedMessageCount: 2,
      childSessionCount: 1,
      hasRunningBackgroundTasks: true,
      prs: [pr],
    }),
    undefined,
    row({ updatedAt: 20 }),
  );
  expect(merged.queuedMessageCount).toBeUndefined();
  expect(merged.childSessionCount).toBeUndefined();
  expect(merged.hasRunningBackgroundTasks).toBeUndefined();
  // A binding written after this page was read is not retracted by it.
  expect(merged.prs).toEqual([pr]);
});

it('keeps the PR list when a same-timestamp page omits it', () => {
  const merged = mergeManagedBackgroundSession(
    row({ queuedMessageCount: 2, prs: [pr] }),
    undefined,
    row({ updatedAt: 10, queuedMessageCount: 3 }),
  );
  expect(merged.queuedMessageCount).toBe(3);
  expect(merged.prs).toEqual([pr]);
});

it('ignores a page older than the row it would patch', () => {
  const merged = mergeManagedBackgroundSession(
    row({ updatedAt: 30, queuedMessageCount: 2 }),
    undefined,
    row({ updatedAt: 20, queuedMessageCount: 9 }),
  );
  expect(merged.queuedMessageCount).toBe(2);
});
