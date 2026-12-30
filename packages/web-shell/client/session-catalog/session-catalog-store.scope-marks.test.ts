/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { SessionCatalogStore } from './session-catalog-store';

it('isolates standalone deletion marks from workspace session ids', () => {
  const store = new SessionCatalogStore({} as DaemonClient);
  store.markStandaloneSessionsDeleted(['same']);
  expect(store.isSessionDeleted('same')).toBe(true);
  expect(store.isSessionDeleted('same', '/ws-a')).toBe(false);
  store.markSessionsDeleted(['same'], '/ws-a');
  expect(store.isSessionDeleted('same', '/ws-a')).toBe(true);
  expect(store.isSessionDeleted('same', '/ws-b')).toBe(false);
});

it('scopes archived marks by workspace and standalone and clears them explicitly', () => {
  const store = new SessionCatalogStore({} as DaemonClient);
  store.markSessionsArchived(['chat'], '/ws-a');
  expect(store.isSessionArchived('chat', '/ws-a')).toBe(true);
  expect(store.isSessionArchived('chat', '/ws-b')).toBe(false);
  expect(store.isSessionArchived('chat')).toBe(false);
  store.markSessionsArchived(['standalone']);
  expect(store.isSessionArchived('standalone')).toBe(true);
  expect(store.isSessionArchived('standalone', '/ws-a')).toBe(false);
  store.unmarkSessionsArchived(['chat'], '/ws-a');
  store.unmarkSessionsArchived(['standalone']);
  expect(store.isSessionArchived('chat', '/ws-a')).toBe(false);
  expect(store.isSessionArchived('standalone')).toBe(false);
});
