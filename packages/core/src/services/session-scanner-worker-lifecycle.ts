/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  acquireSessionScannerWorkerMode,
  hasActiveSessionScannerWorkerOwners,
  shutdownSessionScannerWorkers,
  type SessionScannerWorkerConfig,
} from './session-scanner-worker.js';

/**
 * Acquires persistent `qwen-session-scan worker` mode for a long-lived host
 * and returns an idempotent async cleanup that releases this host's hold and
 * shuts down workers once no active owner remains (even when
 * `QWEN_SESSION_SCAN_WORKER=1` forces worker mode).
 */
export function acquireSessionScannerWorkerLifecycle(
  config?: SessionScannerWorkerConfig,
): () => Promise<void> {
  const release = acquireSessionScannerWorkerMode(config);
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= (async () => {
      release();
      if (!hasActiveSessionScannerWorkerOwners()) {
        await shutdownSessionScannerWorkers();
      }
    })();
    return closing;
  };
}
