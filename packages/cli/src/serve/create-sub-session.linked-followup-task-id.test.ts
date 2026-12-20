/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLink } from './daemon-links.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import { makeFakeBridge } from './__tests__/create-sub-session-fakes.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('linked follow-up task ids', () => {
  const WS_A = '/tmp/ws-a';
  const WS_B = '/tmp/ws-b';
  const BINDING = {
    workspaceId: 'ws-b',
    workspaceCwd: WS_B,
    workspaceGeneration: 'generation-b',
  };
  // A follow-up receipt is only accepted with a UUID prompt suffix.
  const TASK_ID = 'child-1:11111111-2222-4333-8444-555555555555';
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise((resolve) => {
            server.closeAllConnections();
            server.close(resolve);
          }),
      ),
    );
  });

  async function listen(app: http.RequestListener): Promise<string> {
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** A target that accepts a follow-up under its per-prompt task id and holds
   * the stream open, so the test writes the turn's outcome itself. */
  async function followUpTarget() {
    const streams: http.ServerResponse[] = [];
    const url = await listen((req, res) => {
      if (req.url?.endsWith('/resolve')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            protocolVersion: 1,
            supportsSessionFollowUp: true,
            ...BINDING,
          }),
        );
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(
        `event: accepted\ndata: ${JSON.stringify({ sessionId: 'child-1', taskId: TASK_ID, ...BINDING })}\n\n`,
      );
      streams.push(res);
    });
    return { url, streams };
  }

  function caller(url: string, firstTurnTimeoutMs?: number) {
    const a = makeFakeBridge({ approvalModes: { caller: 'default' } });
    const link: DaemonLink = {
      name: 'devbox',
      url,
      secret: 'good-secret',
      createdAt: '',
    };
    const launcherA = createSubSessionLauncher({
      getBridge: () => a.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS_A,
      isTrusted: () => true,
      readDaemonLinks: () => [link],
      ...(firstTurnTimeoutMs !== undefined ? { firstTurnTimeoutMs } : {}),
    });
    return { a, launcherA };
  }

  const followUp = {
    prompt: 'and now?',
    completion: 'first-turn' as const,
    workspace: WS_B,
    workspaceGeneration: 'generation-b',
    daemon: 'devbox',
    callerSessionId: 'caller',
    sessionId: 'child-1',
  };

  const firstTurn = (result: string) =>
    `event: first_turn\ndata: ${JSON.stringify({ result, stopReason: 'end_turn' })}\n\n` +
    'event: settled\ndata: {"status":"completed"}\n\n';

  it('returns the per-prompt task id of a linked first-turn follow-up', async () => {
    const { url, streams } = await followUpTarget();
    const { launcherA } = caller(url);
    const launch = launcherA.launch(followUp);
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    streams[0]!.end(firstTurn('follow-up answer'));
    await expect(launch).resolves.toMatchObject({
      sessionId: 'child-1',
      taskId: TASK_ID,
      result: 'follow-up answer',
      stopReason: 'end_turn',
    });
    const signal = new AbortController().signal;
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [TASK_ID] },
        signal,
      ),
    ).resolves.toMatchObject({
      timedOut: false,
      tasks: [
        {
          taskId: TASK_ID,
          sessionId: 'child-1',
          status: 'completed',
          result: 'follow-up answer',
        },
      ],
    });
    // The bare session id is not this turn's task id, so it reads nothing.
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['child-1'] },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: 'child-1',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    launcherA.stop();
  });

  it('returns the per-prompt task id when the caller caps a linked first turn', async () => {
    const { url, streams } = await followUpTarget();
    const { launcherA } = caller(url, 20);
    const launch = launcherA.launch(followUp);
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    await expect(launch).resolves.toEqual({
      sessionId: 'child-1',
      workspaceCwd: WS_B,
      taskId: TASK_ID,
      result: '',
      stopReason: 'timeout',
    });
    // The row keeps following the turn, so the id it returned still reads it.
    streams[0]!.end(firstTurn('late answer'));
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
    );
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [TASK_ID] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      timedOut: false,
      tasks: [{ taskId: TASK_ID, status: 'completed', result: 'late answer' }],
    });
    launcherA.stop();
  }, 15_000);
});
