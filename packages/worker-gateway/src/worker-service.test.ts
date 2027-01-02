/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it } from 'vitest';
import type { RelayCoordinator } from './relay-coordinator.js';
import { SqliteGatewayStore } from './store.js';
import { WorkerService } from './worker-service.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
});

it('requires a fresh heartbeat for online presence even with an active stream', () => {
  let now = 1_800_000_000_000;
  const store = new SqliteGatewayStore(':memory:');
  cleanups.push(() => store.close());
  const service = new WorkerService({
    store,
    relay: {} as RelayCoordinator,
    offlineGraceMs: 100,
    now: () => now,
  });
  const token = service.createEnrollmentToken('tenant', 'owner');
  const { nodeId, deviceToken } = service.enrollWithToken({
    enrollmentToken: token.enrollmentToken,
    platform: 'linux',
  });
  const node = () => store.findNodeById('tenant', nodeId)!;

  expect(service.isNodeOnline(node(), true)).toBe(false);

  service.recordHeartbeat(service.authenticateBearerToken(deviceToken)!, {
    connectionId: 'conn-1',
    platform: 'linux',
  });
  expect(service.isNodeOnline(node(), true)).toBe(true);
  expect(service.isNodeOnline(node(), false)).toBe(true);

  now += 100;
  expect(service.isNodeOnline(node(), true)).toBe(true);

  now += 1;
  expect(service.isNodeOnline(node(), true)).toBe(false);
});
