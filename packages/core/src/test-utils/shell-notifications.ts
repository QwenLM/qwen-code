/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, vi } from 'vitest';
import type { BackgroundShellRegistry } from '../services/backgroundShellRegistry.js';

/** Deliver a terminal event through the owner route captured by a registry spy. */
function deliverShellResult(shells: BackgroundShellRegistry) {
  const calls = vi.mocked(shells.setAgentNotificationCallback).mock.calls;
  const callback = calls.at(-1)?.[1];
  if (!callback) throw new Error('No active shell owner');
  return callback('display', 'late', {
    shellId: 'late',
    status: 'completed',
    exitCode: 0,
  });
}

export function createShellStopProbe(shells: BackgroundShellRegistry) {
  const accepted = vi.fn();
  const onStop = async () => {
    accepted(deliverShellResult(shells));
    return undefined;
  };
  return { accepted, onStop };
}

export function expectShellOwnerLifecycle(shells: BackgroundShellRegistry) {
  const calls = vi.mocked(shells.setAgentNotificationCallback).mock.calls;
  expect(calls).toEqual([
    [expect.any(String), expect.any(Function)],
    [calls[0]?.[0], undefined],
  ]);
}
