/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createInboxCaseStore } from './case-store.js';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'case-store-list-'));
  file = join(dir, 'cases.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('applies workspaceId, correlationKey and visibility before recent ordering and pagination', () => {
  const hiddenSet = new Set<string>();
  const store = createInboxCaseStore({
    file,
    visible: (ws) => !hiddenSet.has(ws),
    settingsRevision: () => 1,
    canRedirect: () => true,
  });
  let now = 1000;
  const add = (workspaceId: string, pr: number) =>
    store.ingest(
      {
        workspaceId,
        source: { repository: 'github.com/o/r', pr },
        event: { id: `ev-${workspaceId}-${pr}`, version: `${++now}` },
        title: `PR ${pr}`,
        summary: `PR ${pr}`,
      },
      false,
    ).case;

  const a1 = add('ws-a', 7);
  const a2 = add('ws-a', 9);
  const b1 = add('ws-b', 7);
  const hidden = add('hidden-ws', 11);
  hiddenSet.add('hidden-ws');

  const narrowed = store.list({
    workspaceId: 'ws-a',
    correlationKey: a1.correlationKey,
    order: 'recent',
    limit: 1,
  });
  expect(narrowed.items.map((c) => c.id)).toEqual([a1.id]);
  expect(narrowed.nextCursor).toBeUndefined();

  const first = store.list({ workspaceId: 'ws-a', order: 'recent', limit: 1 });
  expect(first.items.map((c) => c.id)).toHaveLength(1);
  expect(first.nextCursor).toBeDefined();
  const second = store.list({
    workspaceId: 'ws-a',
    order: 'recent',
    limit: 1,
    cursor: first.nextCursor,
  });
  expect(second.items.map((c) => c.id)).toHaveLength(1);
  expect(second.nextCursor).toBeUndefined();
  const pagedIds = new Set([...first.items, ...second.items].map((c) => c.id));
  expect(pagedIds).toEqual(new Set([a1.id, a2.id]));
  for (const id of [b1.id, hidden.id]) {
    expect(pagedIds.has(id)).toBe(false);
  }
});
