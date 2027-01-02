/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import { expect, it, vi } from 'vitest';
import { fetchSessionTasksDeduped } from './in-flight-dedup';

it('shares identical task reads but isolates Managed opt-in from linked reads', async () => {
  const tasks = vi.fn().mockResolvedValue({});
  const session = { tasks } as unknown as DaemonSessionClient;
  const linked = { includeSubSessions: true, includeRemoteSubSessions: true };
  const mixed = { ...linked, includeManagedSubSessions: true };
  const first = fetchSessionTasksDeduped(session, mixed);
  expect(fetchSessionTasksDeduped(session, mixed)).toBe(first);
  await Promise.all([
    first,
    fetchSessionTasksDeduped(session, linked),
    fetchSessionTasksDeduped(session, { includeManagedSubSessions: true }),
  ]);
  expect(tasks.mock.calls).toEqual([[mixed], [linked], [{}]]);
});
