/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { groupInboxCases } from './inbox-case-groups';

function task(
  id: string,
  correlationKey: string,
  workspaceId = 'workspace',
): DaemonInboxCase {
  return {
    id,
    workspaceId,
    correlationKey,
    state: 'awaiting_user',
    title: 'Review PR #123',
    summary: '',
    eventRefs: [{ id, version: '1' }],
    policyIds: [],
    revision: 1,
    attempts: 0,
    createdAt: 1,
    updatedAt: 1,
    decision: {
      id: `decision-${id}`,
      caseRevision: 1,
      settingsRevision: 1,
      action: 'dismiss_event',
      reason: 'Duplicate',
      expectedOutcome: 'Dismissed',
    },
  };
}

describe('groupInboxCases', () => {
  it('returns no groups for an empty tab', () => {
    expect(groupInboxCases([])).toEqual([]);
  });

  it('deduplicates across pages before grouping, retaining first identity order', () => {
    const old = task('a', 'old');
    const latest = { ...task('a', 'new'), revision: 3, decision: undefined };
    const b = task('b', 'other');
    const c = task('c', 'new');
    const first = [old, b, c];
    const next = [latest, { ...old, revision: 2, updatedAt: 100 }, { ...b }];
    const groups = groupInboxCases(Object.freeze([...first, ...next]));
    expect(groups.map((group) => group.items)).toEqual([[latest, c], [b]]);
    expect(groups[0].items[0]).toBe(latest);
    expect(groups[0].items[1]).toBe(c);
    expect(groups[1].items[0]).toBe(b);
    expect(groups[0].key).toBe(groupInboxCases([c])[0].key);
  });

  it('keeps separate proposals and requires exact keys regardless of title', () => {
    const a = task('a', 'PR');
    const b = { ...task('b', 'PR'), title: 'Different title' };
    const c = task('c', 'pr');
    const d = { ...task('d', ' PR '), title: 'Review PR #123!' };
    const groups = groupInboxCases([a, c, d, b]);
    expect(groups.map((group) => group.items)).toEqual([[a, b], [c], [d]]);
  });

  it('isolates missing and blank keys from each other and matching IDs', () => {
    const missing = task('a', 'unused');
    Reflect.deleteProperty(missing, 'correlationKey');
    const items = [
      missing,
      task('b', ''),
      task('c', ''),
      task('d', ' '),
      task('e', ' '),
      task('f', 'a'),
      task('a', '', 'other'),
    ];
    const groups = groupInboxCases(items);
    expect(groups.map((group) => group.items)).toEqual(items.map((i) => [i]));
    expect(new Set(groups.map((group) => group.key)).size).toBe(items.length);
  });

  it('scopes both identities and correlations without delimiter collisions', () => {
    const items = [
      task('c', 'c', 'a:b'),
      task('b:c', 'b:c', 'a'),
      task('c', 'c', 'a'),
    ];
    const groups = groupInboxCases(items);
    expect(groups.map((group) => group.items)).toEqual(items.map((i) => [i]));
    expect(new Set(groups.map((group) => group.key)).size).toBe(items.length);
  });

  it.each([500, 1000, 5000])(
    'groups %i rows without losing members',
    (size) => {
      const items = Array.from({ length: size }, (_, i) =>
        task(String(i), `pr-${i % 100}`),
      );
      const groups = groupInboxCases(items);
      expect(groups).toHaveLength(100);
      expect(groups.map(({ items }) => items.map(({ id }) => id))).toEqual(
        Array.from({ length: 100 }, (_, i) =>
          Array.from({ length: size / 100 }, (_, j) => String(i + j * 100)),
        ),
      );
    },
  );
});
