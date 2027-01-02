// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { managedSessionListsComplete } from './managed-session-lists-complete';

const loaded = {
  listLoaded: true,
  listLoading: false,
  listError: undefined,
  nextCursor: undefined,
  unfilteredTruncated: false,
};

it('accepts a loaded, error-free, fully-paged list', () => {
  expect(managedSessionListsComplete(loaded)).toBe(true);
});

it('refuses to treat a partially loaded list as complete', () => {
  expect(managedSessionListsComplete({ ...loaded, listLoaded: false })).toBe(
    false,
  );
  expect(managedSessionListsComplete({ ...loaded, listLoading: true })).toBe(
    false,
  );
  expect(managedSessionListsComplete({ ...loaded, listError: {} })).toBe(false);
  expect(managedSessionListsComplete({ ...loaded, nextCursor: 'c2' })).toBe(
    false,
  );
  expect(
    managedSessionListsComplete({ ...loaded, unfilteredTruncated: true }),
  ).toBe(false);
});
