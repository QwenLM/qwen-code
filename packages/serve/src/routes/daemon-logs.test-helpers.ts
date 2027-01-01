/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  DaemonLogHealth,
  DaemonLogMode,
  DaemonLogger,
} from '../daemon-logger.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerDaemonLogsRoutes } from './daemon-logs.js';

export function makeTestDaemonLogger(opts: {
  logPath: string;
  mode?: DaemonLogMode;
  health?: DaemonLogHealth;
}): DaemonLogger {
  const mode = opts.mode ?? 'stable';
  const health = opts.health ?? 'ok';
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    raw: () => {},
    setPort: () => {},
    getLogPath: () => opts.logPath,
    getDaemonId: () => 'daemon:1',
    getStatus: () => ({
      runId: 'run-test',
      mode,
      health,
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    flush: async () => {},
    close: async () => {},
  };
}

export function createDaemonLogsRouteHarness() {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  return {
    async cleanup(): Promise<void> {
      await Promise.all(
        servers.splice(0).map(
          (server) =>
            new Promise<void>((resolve) => {
              server.close(() => resolve());
            }),
        ),
      );
      await Promise.all(
        tempDirs
          .splice(0)
          .map((dir) => fs.rm(dir, { recursive: true, force: true })),
      );
    },

    async makeTempDir(): Promise<string> {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-logs-test-'));
      tempDirs.push(dir);
      return dir;
    },

    async startApp(opts: {
      daemonLog?: DaemonLogger;
      runtimeToken?: string;
      listenerKind?: 'primary' | 'local-control' | 'remote-access';
    }) {
      const app = express();
      registerDaemonLogsRoutes(app, {
        daemonLog: opts.daemonLog,
        runtimeToken: opts.runtimeToken,
      });
      const server = http.createServer(app);
      if (opts.listenerKind) {
        tagListener(server, { kind: opts.listenerKind });
      }
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      servers.push(server);
      const { port } = server.address() as AddressInfo;
      return { url: `http://127.0.0.1:${port}` };
    },
  };
}
