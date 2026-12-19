/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Application } from 'express';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { PrWatchDiagnosticsSnapshot } from '../server/pr-watch-store.js';
import { applyReadHeaders } from './workspace-file-read.js';

export interface PrWatchDiagnosticsRouteDeps {
  getSnapshot?: () =>
    | PrWatchDiagnosticsSnapshot
    | Promise<PrWatchDiagnosticsSnapshot | undefined>
    | undefined;
}

export function emptyPrWatchDiagnosticsSnapshot(
  unavailable = false,
): PrWatchDiagnosticsSnapshot {
  return {
    v: 1,
    now: new Date().toISOString(),
    watches: [],
    unreadableCount: 0,
    invalidCount: 0,
    truncated: false,
    ...(unavailable ? { unavailable: true as const } : {}),
  };
}

/**
 * Read-only, process-global diagnostics over the daemon's PR watch store.
 * The store belongs to the daemon rather than a single workspace runtime, so
 * this route never falls back to or selects a workspace.
 */
export function registerPrWatchDiagnosticsRoutes(
  app: Application,
  deps: PrWatchDiagnosticsRouteDeps,
): void {
  app.get('/autofix-pr/watch-diagnostics', async (_req, res) => {
    applyReadHeaders(res);
    try {
      const snapshot =
        (await deps.getSnapshot?.()) ?? emptyPrWatchDiagnosticsSnapshot();
      res.status(200).json(snapshot);
    } catch (error) {
      writeStderrLine(
        `autofix-pr watch diagnostics: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      res.status(200).json(emptyPrWatchDiagnosticsSnapshot(true));
    }
  });
}
