/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLink } from './daemon-links.js';
import { registerDaemonLinkRoutes } from './routes/daemon-link.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('sub-session queryOutgoing across workspaces, follow-ups, and linked daemons', () => {
  const WS_A = '/tmp/ws-a';
  const WS_B = '/tmp/ws-b';
  const BINDING = {
    workspaceId: 'ws-b',
    workspaceCwd: WS_B,
    workspaceGeneration: 'generation-b',
  };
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

  function twoWorkspaces(opts?: { callerTrusted?: boolean }) {
    const archiveCoordinator = new SessionArchiveCoordinator();
    const a = makeFakeBridge({
      approvalModes: { caller: 'default' },
      events: (pid) => [chunk('from a'), turnComplete(pid)],
    });
    const b = makeFakeBridge({
      defaultMode: 'yolo',
      events: (pid) => [chunk('from b'), turnComplete(pid)],
    });
    const launcherB = createSubSessionLauncher({
      getBridge: () => b.bridge,
      getArchiveCoordinator: () => archiveCoordinator,
      isTrusted: () => true,
      boundWorkspace: WS_B,
    });
    const launcherA = createSubSessionLauncher({
      getBridge: () => a.bridge,
      getArchiveCoordinator: () => archiveCoordinator,
      boundWorkspace: WS_A,
      isTrusted: () => opts?.callerTrusted ?? true,
      resolveWorkspace: (selector) =>
        selector === WS_B
          ? {
              kind: 'found',
              launcher: launcherB,
              workspaceId: 'ws-b',
              workspaceCwd: WS_B,
              workspaceGeneration: 'generation-b',
              assertCurrent: () => {},
            }
          : {
              kind: 'refused',
              code: 'workspace_not_found',
              reason: 'not found',
            },
    });
    return { a, b, launcherA, launcherB };
  }

  function linkedCaller(url: string) {
    const a = makeFakeBridge({
      approvalModes: { caller: 'default' },
      titles: { caller: 'Fix CI' },
    });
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
    });
    return { a, launcherA };
  }

  async function linkedTarget(opts: Parameters<typeof makeFakeBridge>[0] = {}) {
    const b = makeFakeBridge({
      defaultMode: 'yolo',
      parentSessionPersisted: true,
      events: (pid) => [chunk('from b'), turnComplete(pid)],
      ...opts,
    });
    const launcherB = createSubSessionLauncher({
      getBridge: () => b.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      isTrusted: () => true,
      boundWorkspace: WS_B,
    });
    const app = express();
    const grant = {
      id: 'grant-1',
      label: 'laptop',
      secretHash: '0'.repeat(64),
      createdAt: '',
    };
    registerDaemonLinkRoutes(app, {
      authenticator: {
        authenticate: async (secret: string) =>
          secret === 'good-secret' ? grant : undefined,
        currentGrant: () => grant,
      },
      workspaces: {
        resolve: (selector) =>
          selector === WS_B || selector === 'ws-b'
            ? {
                kind: 'found',
                launcher: launcherB,
                ...BINDING,
                assertCurrent: () => {},
              }
            : {
                kind: 'refused',
                code: 'workspace_not_found',
                reason: 'not found',
              },
        listTargets: () => [{ workspaceId: 'ws-b', workspaceCwd: WS_B }],
      },
      workspaceRegistry: { getByWorkspaceId: () => undefined },
    });
    return { b, url: await listen(app) };
  }

  async function heldTarget() {
    const streams: http.ServerResponse[] = [];
    const url = await listen((req, res) => {
      if (req.url?.endsWith('/resolve')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ protocolVersion: 1, ...BINDING }));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(
        `event: accepted\ndata: ${JSON.stringify({ sessionId: `child-${streams.length + 1}`, ...BINDING })}\n\n`,
      );
      streams.push(res);
    });
    return { url, streams };
  }

  const launchInfo = (completion: 'sent' | 'first-turn') => ({
    prompt: 'read QWEN.md',
    completion,
    workspace: WS_B,
    workspaceGeneration: 'generation-b',
    daemon: 'devbox',
    callerSessionId: 'caller',
  });

  it('hides person-initiated cross-workspace launches from model queries', async () => {
    const { launcherA } = twoWorkspaces();
    await launcherA.launchForPerson({
      callerSessionId: 'caller',
      prompt: 'p',
      workspace: WS_B,
    });
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]!.status).toBe('completed'),
    );
    const signal = new AbortController().signal;
    await expect(
      launcherA.queryOutgoing({ callerSessionId: 'caller' }, signal),
    ).resolves.toEqual({ tasks: [], timedOut: false });
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['sub-1'] },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [{ taskId: 'sub-1', status: 'unavailable' }],
      timedOut: false,
    });
  });

  it('reads cross-workspace results and marks colliding local/remote IDs unavailable', async () => {
    const { launcherA } = twoWorkspaces();
    const binding = await launcherA.resolveDestination('caller', WS_B);
    await launcherA.launch({
      prompt: 'read QWEN.md',
      completion: 'first-turn',
      workspace: WS_B,
      workspaceGeneration: binding.workspaceGeneration,
      callerSessionId: 'caller',
    });
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
    );
    const signal = new AbortController().signal;
    const info = { callerSessionId: 'caller', taskIds: ['sub-1'] };
    await expect(launcherA.queryOutgoing(info, signal)).resolves.toMatchObject({
      tasks: [{ result: 'from b', workspaceCwd: WS_B }],
    });
    // The two independent bridge fixtures both allocate sub-1.
    const local = await launcherA.launch({
      callerSessionId: 'caller',
      prompt: 'local',
      completion: 'sent',
    });
    expect(local.sessionId).toBe('sub-1');
    await expect(launcherA.queryOutgoing(info, signal)).resolves.toEqual({
      tasks: [{ taskId: 'sub-1', status: 'unavailable' }],
      timedOut: false,
    });
  });

  it('queries a first-turn follow-up by its per-prompt taskId', async () => {
    const replies = new Map<string, string>();
    const fake = makeFakeBridge({
      approvalModes: { caller: 'default', 'sub-1': 'default' },
      resumable: ['sub-1'],
      events: (pid) => {
        const text =
          replies.get(pid) ??
          (replies.size === 0 ? 'initial answer' : 'follow-up answer');
        replies.set(pid, text);
        return [
          { ...chunk(text), promptId: pid } as ReturnType<typeof chunk>,
          turnComplete(pid),
        ];
      },
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS_A,
    });
    const first = await launcher.launch({
      prompt: 'start',
      completion: 'first-turn',
      callerSessionId: 'caller',
    });
    const res = await launcher.launch({
      prompt: 'and now?',
      sessionId: first.sessionId,
      completion: 'first-turn',
      callerSessionId: 'caller',
    });
    const taskId = `${first.sessionId}:${fake.prompts[1]!.promptId}`;
    expect(res).toMatchObject({ sessionId: first.sessionId, taskId });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [first.sessionId, taskId] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: first.sessionId,
          sessionId: first.sessionId,
          result: 'initial answer',
        },
        {
          taskId,
          sessionId: first.sessionId,
          result: 'follow-up answer',
        },
      ],
    });
    launcher.stop();
  });

  it('decodes linked sent-completion results and surfaces lost contact on query', async () => {
    const raw = `Comparison: a < b & c > d, "quoted" and 'literal &lt;'.`;
    const { url } = await linkedTarget({
      events: (pid) => [chunk(raw), turnComplete(pid)],
    });
    const { launcherA } = linkedCaller(url);
    await launcherA.launch(launchInfo('sent'));
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
    );
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['sub-1'] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ result: raw }],
    });

    const dropUrl = await listen((req, res) => {
      if (req.url?.endsWith('/resolve')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ protocolVersion: 1, ...BINDING }));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        `event: accepted\ndata: ${JSON.stringify({ sessionId: 'child', ...BINDING })}\n\n`,
      );
    });
    const { launcherA: dropLauncher } = linkedCaller(dropUrl);
    await dropLauncher.launch(launchInfo('sent'));
    await vi.waitFor(() =>
      expect(dropLauncher.listOutgoing('caller')[0]?.status).toBe('failed'),
    );
    await expect(
      dropLauncher.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['child'] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'failed', lostContact: true, resultUnavailable: true }],
    });
  });

  it('never presents a linked first-turn timeout fragment or duplicate first_turn as a final result', async () => {
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    const launch = launcherA.launch(launchInfo('first-turn'));
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    streams[0]!.end(
      'event: first_turn\ndata: {"result":"partial","stopReason":"timeout"}\n\n' +
        'event: first_turn\ndata: {"result":"spurious","stopReason":"end_turn"}\n\n' +
        'event: settled\ndata: {"status":"completed"}\n\n',
    );
    const { sessionId, result } = await launch;
    expect(result).toBe('partial');
    const snapshot = await launcherA.queryOutgoing(
      { callerSessionId: 'caller', taskIds: [sessionId] },
      new AbortController().signal,
    );
    expect(snapshot).toMatchObject({
      tasks: [{ status: 'completed', resultUnavailable: true }],
    });
    expect(snapshot).not.toHaveProperty('tasks.0.result');
  });

  it('wakes concurrent any/all waits on distinct changes after a timeout', async () => {
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    await launcherA.launch(launchInfo('sent'));
    await launcherA.launch(launchInfo('sent'));
    const info = { callerSessionId: 'caller', taskIds: ['child-2', 'child-1'] };
    const signal = new AbortController().signal;
    await expect(
      launcherA.queryOutgoing({ ...info, timeoutMs: 5 }, signal),
    ).resolves.toMatchObject({
      timedOut: true,
      tasks: [{ status: 'running' }, { status: 'running' }],
    });
    const any = launcherA.queryOutgoing({ ...info, mode: 'any' }, signal);
    const all = launcherA.queryOutgoing(info, signal);
    const finish = (index: number) => {
      const notification = {
        displayText: 'x',
        modelText: `<task-notification><result>done ${index}</result></task-notification>`,
        taskId: 't',
        status: 'completed',
        kind: 'agent',
      };
      streams[index]!.end(
        `event: completion\ndata: ${JSON.stringify({ notification })}\n\nevent: settled\ndata: {"status":"completed"}\n\n`,
      );
    };
    finish(0);
    await expect(any).resolves.toMatchObject({
      timedOut: false,
      tasks: [{ status: 'running' }, { status: 'completed', result: 'done 0' }],
    });
    finish(1);
    await expect(all).resolves.toMatchObject({
      timedOut: false,
      tasks: [
        { status: 'completed', result: 'done 1' },
        { status: 'completed', result: 'done 0' },
      ],
    });
  });
});
