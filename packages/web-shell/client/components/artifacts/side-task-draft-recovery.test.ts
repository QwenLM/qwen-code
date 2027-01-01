/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it, vi } from 'vitest';
import type { ArtifactPanelTab } from './ArtifactPanel';
import {
  getSideTaskCloseTabIds,
  parseSideTaskPersistedTab,
  serializeSideTaskTab,
} from './side-task-draft-recovery';

it('rejects malformed persisted side-task session ids', () => {
  expect(
    parseSideTaskPersistedTab(
      { parentSessionId: 'parent', sessionId: 42 },
      { id: 'tab', title: 'Side task' },
    ),
  ).toBeUndefined();
  expect(
    parseSideTaskPersistedTab(
      { parentSessionId: 'parent', sessionId: 'child' },
      { id: 'tab', title: 'Side task' },
    ),
  ).toEqual(expect.objectContaining({ sessionId: 'child' }));
});

it('round-trips persisted workspaceCwd and session binding', () => {
  const tab = {
    id: 'tab',
    kind: 'side_task',
    title: 'Side task',
    parentSessionId: 'parent',
    sessionId: 'child',
    workspaceCwd: '/tmp/other-workspace',
  } as Extract<ArtifactPanelTab, { kind: 'side_task' }>;
  const [persisted] = serializeSideTaskTab(tab);
  expect(persisted).toEqual(
    expect.objectContaining({
      sessionId: 'child',
      workspaceCwd: '/tmp/other-workspace',
    }),
  );
  expect(
    parseSideTaskPersistedTab(
      { ...persisted },
      { id: persisted.id, title: persisted.title },
    ),
  ).toEqual(
    expect.objectContaining({
      sessionId: 'child',
      workspaceCwd: '/tmp/other-workspace',
    }),
  );
});

it('skips abandoning a child already removed by panel archival', () => {
  const tab = {
    id: 'tab',
    kind: 'side_task',
    title: 'Side task',
    parentSessionId: 'parent',
    sessionId: 'child',
    draft: { childUnavailable: true },
  } as Extract<ArtifactPanelTab, { kind: 'side_task' }>;
  const abandon = vi.fn();
  const blocked = vi.fn();
  expect(
    getSideTaskCloseTabIds(
      [tab],
      new Set(['tab']),
      new Set(['child']),
      blocked,
      abandon,
    ).has('tab'),
  ).toBe(true);
  expect(abandon).not.toHaveBeenCalled();
  expect(blocked).not.toHaveBeenCalled();
  getSideTaskCloseTabIds([tab], new Set(['tab']), new Set(), blocked, abandon);
  expect(abandon).toHaveBeenCalledWith('child', undefined);
});
