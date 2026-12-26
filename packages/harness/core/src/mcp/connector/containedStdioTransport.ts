/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { killProcessGroup } from '../../utils/process-utils.js';
import { runLogger } from '../../utils/runLogger.js';
import {
  guardStdioProcess,
  releaseStdioProcessGuard,
} from './stdioOrphanGuard.js';

/**
 * The SDK's stdio transport only signals its direct child. Wrappers such as
 * `npx` / `npm exec` spawn the real server as a grandchild, which survives the
 * close and is reparented to init, accumulating orphan processes. Contain the
 * whole tree we spawned: enumerate descendants while the leader is still alive
 * and signal them together with the leader, then let the SDK finish its close.
 */
export class ContainedStdioClientTransport extends StdioClientTransport {
  private closing?: Promise<void>;

  override async start(): Promise<void> {
    await super.start();
    const pid = this.pid;
    if (pid !== null) guardStdioProcess(pid);
  }

  override close(): Promise<void> {
    // A failed initialize closes the SDK client while the connector also awaits
    // transport cleanup. Both callers must wait for the same process tree.
    return (this.closing ??= this.closeProcessTree().finally(() => {
      this.closing = undefined;
    }));
  }

  private async closeProcessTree(): Promise<void> {
    const pid = this.pid;
    if (pid !== null) {
      releaseStdioProcessGuard(pid);
      await killProcessGroup({
        pid,
        escalate: true,
        isLeaderExited: () => this.pid === null,
      }).catch((error: unknown) => {
        runLogger.warn(
          `[mcp] stdio process-tree containment failed pid=${pid}: ${String(error)}`,
        );
      });
    }
    await super.close();
  }
}
