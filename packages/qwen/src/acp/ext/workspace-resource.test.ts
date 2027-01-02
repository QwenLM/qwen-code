/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { BashUnifiedTask, UnifiedTask } from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from '../qwen-acp-server.test-helpers.js';
import {
  collectSessionTasksForResource,
  createWorkspaceResourceHandler,
} from './workspace-resource.js';

function makeBashTask(
  overrides: Partial<BashUnifiedTask> & { osPid?: number } = {},
): BashUnifiedTask & { osPid?: number } {
  return {
    id: 'b-101',
    type: 'local_bash',
    status: 'running',
    description: 'sleep 30',
    startTime: 1000,
    notified: false,
    executionId: 101,
    completionBehavior: 'notify',
    command: 'sleep 30',
    isBackgrounded: true,
    output: '',
    ...overrides,
  };
}

function procStatus(options: {
  ppid: number;
  state?: string;
  vmRssKb?: number;
}): string {
  const lines = [
    `State:\t${options.state ?? 'S (sleeping)'}`,
    `PPid:\t${options.ppid}`,
  ];
  if (options.vmRssKb !== undefined) {
    lines.push(`VmRSS:\t${options.vmRssKb} kB`);
  }
  return lines.join('\n');
}

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
  vi.restoreAllMocks();
});

describe('createWorkspaceResourceHandler', () => {
  it('omits shellRoots on non-Linux platforms or without a session-task source', () => {
    const noSource = createWorkspaceResourceHandler({ platform: 'linux' })();
    expect(noSource.shellRoots).toBeUndefined();

    const mac = createWorkspaceResourceHandler({
      platform: 'darwin',
      selfPid: 500,
      listSessionTasks: () => [
        { sessionId: 'session-a', tasks: [makeBashTask({ executionId: 777 })] },
      ],
      readProcStatus: () => procStatus({ ppid: 500, vmRssKb: 1024 }),
    })();
    expect(mac.shellRoots).toBeUndefined();
  });

  it('samples active bash shell roots on Linux, preferring osPid over executionId and enforcing procfs guards', () => {
    const statusByPid = new Map<number, string>([
      [101, procStatus({ ppid: 500, vmRssKb: 2048 })],
      [202, procStatus({ ppid: 500 })],
      [303, procStatus({ ppid: 999, vmRssKb: 100 })],
      [404, procStatus({ ppid: 500, state: 'Z (zombie)', vmRssKb: 100 })],
      [505, procStatus({ ppid: 500, state: 'X (dead)', vmRssKb: 100 })],
      [606, procStatus({ ppid: 500, vmRssKb: 512 })],
      [707, procStatus({ ppid: 500, vmRssKb: 0 })],
      [909, procStatus({ ppid: 500, vmRssKb: 256 })],
      [2_000_000_099, procStatus({ ppid: 500, vmRssKb: 64 })],
    ]);
    const readProcStatus = vi.fn((pid: number) => statusByPid.get(pid));

    const handler = createWorkspaceResourceHandler({
      platform: 'linux',
      selfPid: 500,
      readProcStatus,
      listSessionTasks: () => [
        {
          sessionId: 'session-1',
          tasks: [
            makeBashTask({
              id: 'b-101',
              executionId: 101,
              ownerAgentId: 'agent-alpha',
              toolUseId: 'call-1',
            }),
            // Upstream U5 osPid takes precedence even when executionId collided.
            makeBashTask({
              id: 'b-202',
              executionId: 2_000_000_042,
              osPid: 202,
              ownerAgentId: '   ',
              toolUseId: ' call-2 ',
            }),
            // Synthetic executionId without osPid is safely omitted.
            makeBashTask({
              id: 'b-synthetic',
              executionId: 2_000_000_099,
            }),
            // Non-child PPid, zombie, dead, missing /proc status, and terminal tasks are omitted.
            makeBashTask({ id: 'b-303', executionId: 303 }),
            makeBashTask({ id: 'b-404', executionId: 404 }),
            makeBashTask({ id: 'b-505', executionId: 505 }),
            makeBashTask({ id: 'b-missing', executionId: 808 }),
            makeBashTask({
              id: 'b-done',
              executionId: 606,
              status: 'completed',
            }),
            // Monitor tasks share type='local_bash' but must not be reported as shell roots.
            makeBashTask({
              id: 'b-monitor',
              kind: 'monitor',
              executionId: 909,
              ownerAgentId: 'agent-alpha',
              toolUseId: 'call-monitor',
            }),
            // Non-bash tasks are ignored.
            {
              id: 'ws-1',
              type: 'monitor_ws',
              status: 'running',
              description: 'ws',
              startTime: 1000,
              notified: false,
              executionId: 707,
              completionBehavior: 'notify',
              isBackgrounded: true,
            } as UnifiedTask,
          ],
        },
        {
          sessionId: 'session-2',
          tasks: [
            // Duplicate PID is deduplicated.
            makeBashTask({ id: 'b-dup', executionId: 101 }),
            // Active foreground bash task is included.
            makeBashTask({
              id: 'b-fg',
              executionId: 707,
              isBackgrounded: false,
            }),
          ],
        },
      ],
    });

    const result = handler();
    expect(result.shellRoots).toEqual([
      {
        pid: 101,
        sessionId: 'session-1',
        agentId: 'agent-alpha',
        callId: 'call-1',
        rssBytes: 2048 * 1024,
      },
      {
        pid: 202,
        sessionId: 'session-1',
        agentId: null,
        callId: 'call-2',
      },
      {
        pid: 707,
        sessionId: 'session-2',
        agentId: null,
        rssBytes: 0,
      },
    ]);
    expect(readProcStatus).not.toHaveBeenCalledWith(2_000_000_099);
  });

  it('caps shellRoots at 32 entries on Linux and returns empty array when none are active', () => {
    const empty = createWorkspaceResourceHandler({
      platform: 'linux',
      selfPid: 500,
      readProcStatus: () => procStatus({ ppid: 500, vmRssKb: 64 }),
      listSessionTasks: () => [{ sessionId: 'session-empty', tasks: [] }],
    })();
    expect(empty.shellRoots).toEqual([]);

    const manyTasks = Array.from({ length: 40 }, (_, i) =>
      makeBashTask({ id: `b-${i + 1}`, executionId: i + 1000 }),
    );
    const capped = createWorkspaceResourceHandler({
      platform: 'linux',
      selfPid: 500,
      readProcStatus: () => procStatus({ ppid: 500, vmRssKb: 64 }),
      listSessionTasks: () => [{ sessionId: 'session-many', tasks: manyTasks }],
    })();
    expect(capped.shellRoots).toHaveLength(32);
    expect(capped.shellRoots![0]?.pid).toBe(1000);
    expect(capped.shellRoots![31]?.pid).toBe(1031);
  });

  it('filters foreign session tasks and isolates throwing sessions in collectSessionTasksForResource', () => {
    const sessionA = '11111111-1111-4111-8111-11111111111a';
    const sessionB = '22222222-2222-4222-8222-22222222222b';
    const ownTask = makeBashTask({
      id: 'b-own',
      sessionId: sessionA.toUpperCase(),
      executionId: 101,
    });
    const defaultTask = makeBashTask({
      id: 'b-default',
      sessionId: 'default',
      executionId: 102,
    });
    const unassignedTask = makeBashTask({
      id: 'b-unassigned',
      sessionId: undefined,
      executionId: 103,
    });
    const foreignTask = makeBashTask({
      id: 'b-foreign',
      sessionId: sessionB,
      executionId: 104,
    });

    const entries = collectSessionTasksForResource({
      getActiveSessionIds: () => [sessionA, 'broken-session'],
      getCanonicalSessionId: (id) => id.toLowerCase(),
      getSessionTasks: (id) => {
        if (id === 'broken-session') {
          throw new Error('registry tearing down');
        }
        return [ownTask, defaultTask, unassignedTask, foreignTask];
      },
    });

    expect(entries).toEqual([
      {
        sessionId: sessionA,
        tasks: [ownTask, defaultTask, unassignedTask],
      },
    ]);
  });

  it('wires workspaceResource on QwenAcpServer, filters foreign sessions, and ignores tearing-down registries', async () => {
    const { server, manager } = setupQwenAcpServer();
    const sessionId = '11111111-1111-4111-8111-11111111111a';
    const foreignSessionId = '22222222-2222-4222-8222-22222222222b';
    const ownChild =
      process.platform === 'linux'
        ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
            stdio: 'ignore',
          })
        : undefined;
    const foreignChild =
      process.platform === 'linux'
        ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
            stdio: 'ignore',
          })
        : undefined;

    try {
      const ownPid = ownChild?.pid ?? 12345;
      const foreignPid = foreignChild?.pid ?? 12346;
      Object.assign(manager, {
        getActiveSessionIds: () => [sessionId, 'broken-session'],
        get: (id: string) =>
          id === sessionId
            ? {
                requireConfig: () => ({ getSessionId: () => sessionId }),
                taskRegistry: {
                  all: () => [
                    makeBashTask({
                      id: 'b-own',
                      sessionId,
                      executionId: ownPid,
                      toolUseId: 'call-own',
                    }),
                    makeBashTask({
                      id: 'b-foreign',
                      sessionId: foreignSessionId,
                      executionId: foreignPid,
                      toolUseId: 'call-foreign',
                    }),
                  ],
                },
              }
            : {
                requireConfig: () => ({ getSessionId: () => id }),
                taskRegistry: {
                  all: () => {
                    throw new Error('registry tearing down');
                  },
                },
              },
      });

      const result = await server.extMethod(
        SERVE_STATUS_EXT_METHODS.workspaceResource,
        { cwd: process.cwd() },
      );
      expect(typeof result['rssBytes']).toBe('number');
      expect(typeof result['cpuPercent']).toBe('number');
      if (process.platform === 'linux') {
        expect(result['shellRoots']).toEqual([
          expect.objectContaining({
            pid: ownPid,
            sessionId,
            agentId: null,
            callId: 'call-own',
          }),
        ]);
      } else {
        expect(result['shellRoots']).toBeUndefined();
      }
    } finally {
      ownChild?.kill('SIGKILL');
      foreignChild?.kill('SIGKILL');
    }
  });
});
