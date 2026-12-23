/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { vi } from 'vitest';
import yargs from 'yargs';
import type { ManagedLocalOpsStatusResponse } from '@qwen-code/sdk/daemon';
import { daemonCommand, processStartTime } from './daemon.js';
import type { DaemonDiscoveryRecord } from '@qwen-code/serve/daemon-discovery.js';

export const MYSQL_URL =
  'jdbc:mysql://127.0.0.1:3306/qwen_managed_agent?useSSL=false&allowPublicKeyRetrieval=true';
export const MYSQL_TARGET = 'mysql://127.0.0.1:3306/qwen_managed_agent';

export function makeManagedRecord(
  overrides: Partial<DaemonDiscoveryRecord> = {},
): DaemonDiscoveryRecord {
  const port = overrides.port ?? 4170;
  return {
    v: 1,
    pid: 2000 + port,
    port,
    hostname: '127.0.0.1',
    url: `http://127.0.0.1:${port}`,
    workspaces: [`/tmp/project-${port}`],
    startupWorkspaces: [`/tmp/project-${port}`],
    primaryWorkspace: `/tmp/project-${port}`,
    startedAt: new Date(
      processStartTime(process.pid) ?? Date.now(),
    ).toISOString(),
    auth: 'bearer',
    web: true,
    requireAuth: true,
    logPath: '/tmp/daemon.log',
    managedLocal: {
      enabled: true,
      dataDirectory: '/tmp/managed-local-mysql',
      approvalMode: 'default',
      databaseEngine: 'mysql',
      databaseTarget: MYSQL_TARGET,
    },
    ...overrides,
  };
}

export function makeFakeChild(pid: number): ChildProcess {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    unref: vi.fn(),
  }) as unknown as ChildProcess;
}

export async function runDaemonCli(args: string[]): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
}> {
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdoutSpy = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
  const stderrSpy = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
  try {
    await yargs([])
      .exitProcess(false)
      .fail(false)
      .command(daemonCommand)
      .parseAsync(['daemon', ...args]);
    const exitCode =
      typeof process.exitCode === 'number' ? process.exitCode : undefined;
    return { stdout: out.join(''), stderr: err.join(''), exitCode };
  } finally {
    process.exitCode = prevExitCode;
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  }
}

export function makeOpsPayload(
  overrides: Partial<ManagedLocalOpsStatusResponse> = {},
): ManagedLocalOpsStatusResponse {
  return {
    schemaVersion: 1,
    generatedAt: '2026-12-21T00:00:00.000Z',
    overallStatus: 'ok',
    dataDirectory: '/tmp/managed-local-mysql',
    java: {
      status: 'up',
      ready: true,
      httpStatus: 200,
      pid: 1001,
      pidAlive: true,
      actuatorStatus: 'UP',
      components: { readinessState: 'UP', db: 'UP' },
      checkedAt: '2026-12-21T00:00:00.000Z',
      latencyMs: 4,
    },
    harness: {
      status: 'ok',
      pid: 1002,
      pidAlive: true,
      instanceId: 'managed-local',
      state: 'ACCEPTING',
      pollStatus: 'ok',
      startedAt: '2026-12-21T00:00:00.000Z',
      lastPollAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
      stale: false,
    },
    storage: {
      status: 'ok',
      databaseEngine: 'mysql',
      databaseTarget: MYSQL_TARGET,
      dataDirectoryBytes: 4096,
      dataDirectoryBytesTruncated: false,
      databaseBytes: null,
      logsBytes: 1024,
      diskFreeBytes: 100_000,
      diskTotalBytes: 200_000,
      diskUsedPercent: 50,
    },
    workers: {
      status: 'ok',
      total: 1,
      alive: 1,
      ready: 1,
      retiring: 0,
      retired: 0,
      stale: 0,
      truncated: false,
      itemsTruncated: false,
      items: [],
    },
    takeover: {
      startedAt: '2026-12-21T00:00:00.000Z',
      uptimeMs: 70_000,
      writerLeaseDurationMs: 60_000,
      leaseTakeoverRemainingMs: 0,
      leaseTakeoverActive: false,
      phase: 'steady',
      adoptableWorkers: 0,
    },
    logs: { sources: [] },
    ...overrides,
  };
}
