/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

const activeLease = new AsyncLocalStorage<object>();
export function runWithTurnExtensionLease<T>(owner: object, task: () => T): T {
  return activeLease.run(owner, task);
}

// Nonblocking hooks can outlive the prompt. Keep the extension lease until they settle.
const backgroundWork = new WeakMap<object, number>();

export function holdTurnResourcesFor<T>(task: Promise<T>): Promise<T> {
  const owner = activeLease.getStore();
  if (!owner) return task;
  backgroundWork.set(owner, (backgroundWork.get(owner) ?? 0) + 1);
  return task.finally(() => {
    const remaining = (backgroundWork.get(owner) ?? 1) - 1;
    if (remaining) backgroundWork.set(owner, remaining);
    else backgroundWork.delete(owner);
  });
}

export function hasTurnResourceWork(owner: object): boolean {
  return backgroundWork.has(owner);
}
