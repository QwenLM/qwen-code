/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AcpSessionBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { DaemonLogger } from './daemon-logger.js';

export async function holdCliHistoryOwner(root: string, cwd: string) {
  const { holdHistoryOwner } = await import(
    '@qwen-code/qwen-code-core/services/history-ownership.js'
  );
  return holdHistoryOwner(root, cwd);
}

export function createRuntimeHistoryOwners(options: {
  injectedBridge: AcpSessionBridge | undefined;
  shutdownBridges: WeakSet<AcpSessionBridge>;
  canRelease: () => boolean;
  getRuntimeBridgesForCleanup: () => AcpSessionBridge[];
  clearBridgeRef: (bridge: AcpSessionBridge) => void;
  daemonLog: Pick<DaemonLogger, 'error'>;
}) {
  const owners = new Map<string, { count: number; release: () => void }>();
  let pendingBridgeShutdowns = 0;
  let bridgeShutdownFailed = false;

  function canRelease() {
    return (
      !bridgeShutdownFailed && !pendingBridgeShutdowns && options.canRelease()
    );
  }

  async function loadRetainHistory() {
    const { holdHistoryOwner } = await import(
      '@qwen-code/qwen-code-core/services/history-ownership.js'
    );
    return (root: string, cwd: string): (() => void) => {
      // During trust reconfiguration the new generation can precede old teardown.
      const key = JSON.stringify([root, cwd]);
      let entry = owners.get(key);
      if (!entry) {
        const release = holdHistoryOwner(root, cwd, 'runtime');
        if (!release) return () => {};
        entry = { count: 0, release };
        owners.set(key, entry);
      }
      entry.count += 1;
      let released = false;
      return () => {
        if (released || owners.get(key) !== entry) return;
        released = true;
        entry.count -= 1;
        if (entry.count === 0 && canRelease()) {
          owners.delete(key);
          entry.release();
        }
      };
    };
  }

  function releaseAll() {
    if (!canRelease()) return;
    for (const entry of owners.values()) entry.release();
    owners.clear();
  }

  async function cleanupStartup(
    phase: 'pre-listen' | 'failed-startup',
    extraBridge?: AcpSessionBridge,
  ) {
    const bridges = options.getRuntimeBridgesForCleanup();
    if (extraBridge) bridges.unshift(extraBridge);
    for (const bridge of new Set(bridges)) {
      if (
        bridge === options.injectedBridge ||
        (phase === 'failed-startup' && options.injectedBridge) ||
        options.shutdownBridges.has(bridge)
      ) {
        continue;
      }
      // A second cleanup sees the bridge in the set before shutdown settles.
      options.shutdownBridges.add(bridge);
      pendingBridgeShutdowns++;
      try {
        await bridge.shutdown();
      } catch (error) {
        bridgeShutdownFailed = true;
        if (phase === 'failed-startup') {
          options.daemonLog.error(
            'bridge shutdown after runtime startup error failed',
            error instanceof Error ? error : null,
          );
        }
      } finally {
        pendingBridgeShutdowns--;
        if (phase === 'failed-startup') options.clearBridgeRef(bridge);
      }
    }
    releaseAll();
  }

  return {
    loadRetainHistory,
    releaseAll,
    beforeListen: () => cleanupStartup('pre-listen'),
    afterFailedStartup: (bridge?: AcpSessionBridge) =>
      cleanupStartup('failed-startup', bridge),
  };
}

export async function stopUnpublishedBridge(
  bridge: AcpSessionBridge,
  reason?: 'trust_reconfigured' | 'workspace_removed',
): Promise<boolean> {
  try {
    if (reason) await bridge.shutdown({ reason });
    else await bridge.shutdown();
  } catch {
    try {
      bridge.killAllSync();
    } catch {
      // Preserve the original build error and keep the history claim.
      return false;
    }
  }
  return true;
}
