/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Config } from '../config/config.js';
import {
  settleOrphanedShellStatusFiles,
  watchOrphanedShellStatusFiles,
} from './backgroundShellRegistry.js';

/** Watches orphaned sidecars only while the local Config holds the session. */
export class OrphanedShellRecovery {
  private stopWatch?: () => void;

  start(
    config: Pick<
      Config,
      'storage' | 'getSessionId' | 'getExecutionEnvironment' | 'getDebugLogger'
    >,
  ): void {
    this.stop();
    // An execution environment's shells may live outside this PID namespace.
    if (config.getExecutionEnvironment()) return;

    const dir = path.join(
      config.storage.getProjectTempDir(),
      'background-shells',
      config.getSessionId(),
    );
    const logger = config.getDebugLogger();
    try {
      const { settled, unsettled } = settleOrphanedShellStatusFiles(dir);
      if (settled > 0) {
        logger.debug(
          `Settled ${settled} orphaned background shell status file(s) in ${dir}`,
        );
      }
      if (unsettled.length > 0) {
        this.stopWatch = watchOrphanedShellStatusFiles(unsettled);
      }
    } catch (error) {
      logger.warn(
        `Could not settle orphaned background shell status files in ${dir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  stop(): void {
    this.stopWatch?.();
    this.stopWatch = undefined;
  }
}
