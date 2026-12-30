/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonSessionClient,
  type DaemonSessionTaskRuntimeStatus,
} from '../../src/daemon/index.js';

describe('DaemonClient sessionTaskRuntime tailBytes and observability fields', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('omits ?tailBytes when options are not supplied and appends ?tailBytes when supplied', async () => {
    const payload: DaemonSessionTaskRuntimeStatus = {
      v: 1,
      sessionId: 'sess-1',
      taskId: 'bg_1f9bc0c4',
      runtime: {
        memoryBytes: 95 * 1024 * 1024,
        processState: 'R',
        cpuTimeMs: 14_250,
        childProcesses: [
          { pid: 4012, command: 'node gh-pr-watch.mjs 20309', state: 'R' },
        ],
        outputRedirectedTarget: '/tmp/s4-r13-ciwatch-20309.log',
        outputBytes: 0,
      },
    };
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );

    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const first = await client.sessionTaskRuntime(
      'sess-1',
      'bg_1f9bc0c4',
      'client-1',
    );
    expect(first).toEqual(payload);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:4170/session/sess-1/tasks/bg_1f9bc0c4/runtime',
      expect.objectContaining({ headers: expect.any(Object) }),
    );

    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'sess-1',
        workspaceCwd: '/tmp',
        attached: true,
        clientId: 'client-1',
      },
    });
    const second = await session.taskRuntime('bg_1f9bc0c4', {
      tailBytes: 65536,
    });
    expect(second).toEqual(payload);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:4170/session/sess-1/tasks/bg_1f9bc0c4/runtime?tailBytes=65536',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });

  it('forwards includeMonitorEvents on task snapshots only when requested', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ v: 1, sessionId: 'sess-1', now: 1, tasks: [] }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://127.0.0.1:4170',
      fetch: fetchMock as unknown as typeof fetch,
    });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'sess-1',
        workspaceCwd: '/tmp',
        attached: true,
        clientId: 'client-1',
      },
    });
    await session.tasks({ includeMonitorEvents: true });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4170/session/sess-1/tasks?includeMonitorEvents=true',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
    await session.tasks();
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:4170/session/sess-1/tasks',
      expect.objectContaining({ headers: expect.any(Object) }),
    );
  });
});
