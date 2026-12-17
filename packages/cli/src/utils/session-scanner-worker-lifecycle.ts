/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  acquireSessionScannerWorkerMode,
  isSessionScannerWorkerEnabled,
  shutdownSessionScannerWorkers,
} from '@qwen-code/qwen-code-core/services/session-scanner-worker.js';

/**
 * Acquires persistent `qwen-session-scan worker` mode for a long-lived host
 * and returns an idempotent async cleanup that releases this host's hold and
 * shuts down workers only when no other owner remains active.
 */
export function acquireSessionScannerWorkerLifecycle(): () => Promise<void> {
  const release = acquireSessionScannerWorkerMode();
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= (async () => {
      release();
      if (!isSessionScannerWorkerEnabled()) {
        await shutdownSessionScannerWorkers();
      }
    })();
    return closing;
  };
}
