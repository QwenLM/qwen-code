/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { SWARM_COORDINATOR_NAME, type SwarmIdentity } from './types.js';

export const swarmIdentityStore = new AsyncLocalStorage<SwarmIdentity>();

export function getSwarmContext(): SwarmIdentity | undefined {
  return swarmIdentityStore.getStore();
}

export function isSwarmWorker(): boolean {
  const ctx = swarmIdentityStore.getStore();
  return ctx !== undefined && ctx.memberName !== SWARM_COORDINATOR_NAME;
}

export function getSwarmMemberName(): string | undefined {
  return swarmIdentityStore.getStore()?.memberName;
}

export function runWithSwarmIdentity<T>(
  identity: SwarmIdentity,
  fn: () => T,
): T {
  return swarmIdentityStore.run(identity, fn);
}

export function runOutsideSwarmIdentity<T>(fn: () => T): T {
  return swarmIdentityStore.exit(fn);
}
