/**
 * @license
 * Copyright 2026 Qwen Team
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

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher, MAX_OUTGOING_PER_CALLER } = await import(
  './create-sub-session.js'
);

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
    // Trust can be revoked after a launch: the record outlives the approval.
    let trusted = opts?.callerTrusted ?? true;
    const setTrusted = (value: boolean) => {
      trusted = value;
    };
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
      isTrusted: () => trusted,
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
    return { a, b, launcherA, launcherB, setTrusted };
  }

  function linkedCaller(
    url: string,
    opts?: {
      callerTrusted?: boolean;
      maxConcurrentPerCaller?: number;
      maxConcurrentTotal?: number;
      held?: boolean;
    },
  ) {
    let trusted = opts?.callerTrusted ?? true;
    const setTrusted = (value: boolean) => {
      trusted = value;
    };
    const a = makeFakeBridge({
      approvalModes: { caller: 'default' },
      titles: { caller: 'Fix CI' },
      ...(opts?.held
        ? {
            blockAfterEvents: true,
            events: () => [] as Array<ReturnType<typeof chunk>>,
          }
        : {}),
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
      isTrusted: () => trusted,
      readDaemonLinks: () => [link],
      ...(opts?.maxConcurrentPerCaller !== undefined
        ? { maxConcurrentPerCaller: opts.maxConcurrentPerCaller }
        : {}),
      ...(opts?.maxConcurrentTotal !== undefined
        ? { maxConcurrentTotal: opts.maxConcurrentTotal }
        : {}),
    });
    return { a, launcherA, setTrusted };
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

  async function heldTarget(binding = BINDING) {
    const streams: http.ServerResponse[] = [];
    const url = await listen((req, res) => {
      if (req.url?.endsWith('/resolve')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ protocolVersion: 1, ...binding }));
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(
        `event: accepted\ndata: ${JSON.stringify({ sessionId: `child-${streams.length + 1}`, ...binding })}\n\n`,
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

  /** A held stream's completion, followed by the settled event that ends it. */
  const completionTail = (result: string) =>
    `event: completion\ndata: ${JSON.stringify({
      notification: {
        displayText: 'x',
        modelText: `<task-notification><task-id>t</task-id><status>completed</status><summary>s</summary><result>${result}</result></task-notification>`,
        taskId: 't',
        status: 'completed',
        kind: 'agent',
      },
    })}\n\nevent: settled\ndata: {"status":"completed"}\n\n`;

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
      tasks: [
        {
          taskId: 'sub-1',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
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
      tasks: [
        {
          taskId: 'sub-1',
          status: 'unavailable',
          unavailableReason: 'ambiguous',
        },
      ],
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

  it('does not cache an incomplete linked reply when only the background observer sees completion', async () => {
    let subscriptions = 0;
    const { url } = await linkedTarget({
      events: (pid) =>
        ++subscriptions === 1
          ? [chunk('partial')]
          : [chunk('partial answer'), turnComplete(pid)],
    });
    const { launcherA } = linkedCaller(url);
    const launch = await launcherA.launch(launchInfo('first-turn'));
    expect(launch).toMatchObject({
      result: 'partial',
      stopReason: 'incomplete',
    });
    const snapshot = await launcherA.queryOutgoing(
      { callerSessionId: 'caller', taskIds: [launch.sessionId] },
      new AbortController().signal,
    );
    expect(snapshot.tasks[0]).toMatchObject({
      status: 'completed',
      resultUnavailable: true,
      unavailableReason: 'not_recorded',
    });
    expect(snapshot.tasks[0]).not.toHaveProperty('result');
  });

  it.each([
    {
      stopReason: 'end_turn',
      result: 'done',
      status: 'completed',
      lostContact: false,
    },
    {
      stopReason: 'error',
      result: '[turn error] boom',
      status: 'failed',
      lostContact: false,
    },
    {
      stopReason: 'shutdown',
      result: 'partial',
      status: 'cancelled',
      lostContact: false,
    },
    {
      stopReason: 'cancelled',
      result: 'partial',
      status: 'cancelled',
      lostContact: false,
    },
    {
      stopReason: 'blocked',
      result: 'partial',
      status: 'failed',
      lostContact: false,
    },
    {
      stopReason: 'unknown',
      result: 'partial',
      status: 'failed',
      lostContact: false,
    },
    {
      stopReason: 'timeout',
      result: 'partial',
      status: 'failed',
      lostContact: true,
    },
    {
      stopReason: 'incomplete',
      result: 'partial',
      status: 'failed',
      lostContact: true,
    },
  ] as const)(
    'keeps a confirmed linked first-turn $stopReason outcome when the stream ends before settled',
    async ({ stopReason, result, status, lostContact }) => {
      const { url, streams } = await heldTarget();
      const { launcherA } = linkedCaller(url);
      const launch = launcherA.launch(launchInfo('first-turn'));
      await vi.waitFor(() => expect(streams).toHaveLength(1));
      streams[0]!.write(
        `event: first_turn\ndata: ${JSON.stringify({ result, stopReason })}\n\n`,
      );
      const launched = await launch;
      expect(launched).toMatchObject({ result, stopReason });
      streams[0]!.end();
      await vi.waitFor(() =>
        expect(launcherA.listOutgoing('caller')[0]).toMatchObject({ status }),
      );
      if (lostContact) {
        expect(launcherA.listOutgoing('caller')[0]).toMatchObject({
          lostContact: true,
        });
      } else {
        expect(launcherA.listOutgoing('caller')[0]).not.toHaveProperty(
          'lostContact',
        );
      }
      if (status === 'completed') {
        await expect(
          launcherA.queryOutgoing(
            { callerSessionId: 'caller', taskIds: [launched.sessionId] },
            new AbortController().signal,
          ),
        ).resolves.toMatchObject({
          tasks: [{ status: 'completed', result }],
        });
      }
    },
  );

  it('lets a later failed settled event override a confirmed linked first-turn completion', async () => {
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    const launch = launcherA.launch(launchInfo('first-turn'));
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    streams[0]!.write(
      'event: first_turn\ndata: {"result":"done","stopReason":"end_turn"}\n\n',
    );
    const launched = await launch;
    expect(launched).toMatchObject({ result: 'done', stopReason: 'end_turn' });
    streams[0]!.end(
      'event: settled\ndata: {"status":"failed","lostContact":true}\n\n',
    );
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]).toMatchObject({
        status: 'failed',
        lostContact: true,
      }),
    );
    const snapshot = await launcherA.queryOutgoing(
      { callerSessionId: 'caller', taskIds: [launched.sessionId] },
      new AbortController().signal,
    );
    expect(snapshot.tasks[0]).toMatchObject({
      status: 'failed',
      lostContact: true,
      resultUnavailable: true,
      unavailableReason: 'lost_contact',
    });
  });

  it.each(['error', 'blocked', 'cancelled', 'shutdown', 'unknown'])(
    'does not cache a linked %s first-turn reply when settled reports completed',
    async (stopReason) => {
      const { url, streams } = await heldTarget();
      const { launcherA } = linkedCaller(url);
      const launch = launcherA.launch(launchInfo('first-turn'));
      await vi.waitFor(() => expect(streams).toHaveLength(1));
      streams[0]!.write(
        `event: first_turn\ndata: ${JSON.stringify({ result: 'partial', stopReason })}\n\n`,
      );
      const launched = await launch;
      expect(launched).toMatchObject({ result: 'partial', stopReason });
      streams[0]!.end('event: settled\ndata: {"status":"completed"}\n\n');
      await vi.waitFor(() =>
        expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
      );
      const snapshot = await launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [launched.sessionId] },
        new AbortController().signal,
      );
      expect(snapshot.tasks[0]).toMatchObject({
        status: 'completed',
        resultUnavailable: true,
        unavailableReason: 'not_recorded',
      });
      expect(snapshot.tasks[0]).not.toHaveProperty('result');
    },
  );

  it('marks a linked first-turn observation timeout as lost contact', async () => {
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    const launch = launcherA.launch(launchInfo('first-turn'));
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    streams[0]!.write(
      'event: first_turn\ndata: {"result":"partial","stopReason":"timeout"}\n\n',
    );
    await expect(launch).resolves.toMatchObject({
      result: 'partial',
      stopReason: 'timeout',
    });
    streams[0]!.end(
      'event: settled\ndata: {"status":"failed","lostContact":true}\n\n',
    );
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]).toMatchObject({
        status: 'failed',
        lostContact: true,
      }),
    );
  });

  it('does not mark a linked settlement without lostContact', async () => {
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    const launch = launcherA.launch(launchInfo('first-turn'));
    await vi.waitFor(() => expect(streams).toHaveLength(1));
    streams[0]!.write(
      'event: first_turn\ndata: {"result":"done","stopReason":"end_turn"}\n\n',
    );
    const { sessionId, result } = await launch;
    expect(result).toBe('done');
    streams[0]!.end('event: settled\ndata: {"status":"completed"}\n\n');
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
    );
    expect(launcherA.listOutgoing('caller')[0]).not.toHaveProperty(
      'lostContact',
    );
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [sessionId] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'done' }],
    });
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

  it('delivers a linked completion once even when the stream ends right after it', async () => {
    const { url, streams } = await heldTarget();
    const { a, launcherA } = linkedCaller(url);
    await launcherA.launch(launchInfo('sent'));
    streams[0]!.end(completionTail('done'));
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
    );
    // Let the ended stream's own delivery attempt run before counting.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(a.notifications).toHaveLength(1);
    expect(a.notifications[0]!.notification).toMatchObject({
      taskId: 'child-1',
      status: 'completed',
    });
    expect(a.notifications[0]!.notification.modelText).toContain(
      '<result>done</result>',
    );
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['child-1'] },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: 'child-1', status: 'completed', result: 'done' }],
    });
    launcherA.stop();
  });

  it('keeps an any wait parked until a settleable task settles', async () => {
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    await launcherA.launch(launchInfo('sent'));
    await launcherA.launch(launchInfo('sent'));
    const signal = new AbortController().signal;
    const allRunning = {
      callerSessionId: 'caller',
      taskIds: ['child-1', 'child-2'],
      mode: 'any' as const,
    };
    await expect(
      launcherA.queryOutgoing({ ...allRunning, timeoutMs: 20 }, signal),
    ).resolves.toMatchObject({
      timedOut: true,
      tasks: [{ status: 'running' }, { status: 'running' }],
    });
    // An unavailable id is terminal, but it never settles the wait.
    const mixed = {
      callerSessionId: 'caller',
      taskIds: ['child-1', 'ghost'],
      mode: 'any' as const,
    };
    await expect(
      launcherA.queryOutgoing({ ...mixed, timeoutMs: 20 }, signal),
    ).resolves.toMatchObject({
      timedOut: true,
      tasks: [
        { status: 'running' },
        {
          taskId: 'ghost',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
    });
    const any = launcherA.queryOutgoing(mixed, signal);
    streams[0]!.end(completionTail('done 0'));
    await expect(any).resolves.toMatchObject({
      timedOut: false,
      tasks: [
        { status: 'completed', result: 'done 0' },
        {
          taskId: 'ghost',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
    });
    launcherA.stop();
  });

  it('returns an any snapshot at once when no named task can settle', async () => {
    const { launcherA, launcherB } = twoWorkspaces();
    const query = launcherA.queryOutgoing(
      {
        callerSessionId: 'caller',
        taskIds: ['ghost-1', 'ghost-2'],
        mode: 'any',
        timeoutMs: 60_000,
      },
      new AbortController().signal,
    );
    void query.catch(() => {});
    const snapshot = await Promise.race([
      query,
      new Promise((resolve) => setTimeout(() => resolve('parked'), 100)),
    ]);
    expect(snapshot).toEqual({
      tasks: [
        {
          taskId: 'ghost-1',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
        {
          taskId: 'ghost-2',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    launcherA.stop();
    launcherB.stop();
  });

  it('returns a filterless list at once while a task is still running', async () => {
    const { url } = await heldTarget();
    const { launcherA } = linkedCaller(url);
    await launcherA.launch(launchInfo('sent'));
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('running'),
    );
    const query = launcherA.queryOutgoing(
      { callerSessionId: 'caller', timeoutMs: 60_000 },
      new AbortController().signal,
    );
    void query.catch(() => {});
    const snapshot = await Promise.race([
      query,
      new Promise((resolve) => setTimeout(() => resolve('parked'), 100)),
    ]);
    expect(snapshot).toMatchObject({
      timedOut: false,
      tasks: [{ taskId: 'child-1', status: 'running' }],
    });
    launcherA.stop();
  });

  it.each([true, false])(
    'gates a cross-workspace record on caller trust (trusted=%s)',
    async (trusted) => {
      const { launcherA, launcherB, setTrusted } = twoWorkspaces();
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
      setTrusted(trusted);
      const signal = new AbortController().signal;
      const list = await launcherA.queryOutgoing(
        { callerSessionId: 'caller' },
        signal,
      );
      const wait = await launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['sub-1'], timeoutMs: 0 },
        signal,
      );
      if (trusted) {
        expect(list).toMatchObject({
          timedOut: false,
          tasks: [{ taskId: 'sub-1', workspaceCwd: WS_B }],
        });
        expect(wait).toMatchObject({
          tasks: [{ taskId: 'sub-1', status: 'completed', result: 'from b' }],
        });
      } else {
        expect(list).toEqual({ tasks: [], timedOut: false });
        expect(wait).toEqual({
          tasks: [
            {
              taskId: 'sub-1',
              status: 'unavailable',
              unavailableReason: 'unknown',
            },
          ],
          timedOut: false,
        });
      }
      launcherA.stop();
      launcherB.stop();
    },
  );

  it('hides an untrusted linked record even inside the bound workspace', async () => {
    // Same workspace as the caller, so only the `!task.daemonLink` conjunct
    // can hide it — the workspace comparison alone would keep it visible.
    const { url } = await heldTarget({
      workspaceId: 'ws-a',
      workspaceCwd: WS_A,
      workspaceGeneration: 'generation-a',
    });
    const { launcherA, setTrusted } = linkedCaller(url);
    await launcherA.launch({
      ...launchInfo('sent'),
      workspace: WS_A,
      workspaceGeneration: 'generation-a',
    });
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')).toHaveLength(1),
    );
    expect(launcherA.listOutgoing('caller')[0]).toMatchObject({
      daemonLink: 'devbox',
      workspaceCwd: WS_A,
    });
    const signal = new AbortController().signal;
    setTrusted(false);
    await expect(
      launcherA.queryOutgoing({ callerSessionId: 'caller' }, signal),
    ).resolves.toEqual({ tasks: [], timedOut: false });
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['child-1'], timeoutMs: 0 },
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

  it('pins a linked row a parked wait still needs for a trusted caller', async () => {
    // Only the `trusted` arm of the visibility rule can pin a linked row:
    // `!task.daemonLink` is false for it, so without that arm the trim below
    // evicts a task that completed mid-wait.
    const { url, streams } = await heldTarget();
    const { launcherA } = linkedCaller(url, {
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 4,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 4,
    });
    // 18 held linked rows + a completed A + a running B fill the list. A held
    // linked launch keeps its outgoing slot until its stream settles, so the
    // slot cap allows one launch past the full list; B's own settlement is
    // what trims after the wait releases its pin.
    for (let i = 0; i < MAX_OUTGOING_PER_CALLER - 2; i++) {
      await launcherA.launch(launchInfo('sent'));
    }
    const a = await launcherA.launch(launchInfo('sent'));
    streams[MAX_OUTGOING_PER_CALLER - 2]!.end(completionTail('answer-A'));
    const signal = new AbortController().signal;
    await vi.waitFor(async () =>
      expect(
        await launcherA.queryOutgoing(
          { callerSessionId: 'caller', taskIds: [a.sessionId], timeoutMs: 0 },
          signal,
        ),
      ).toMatchObject({ tasks: [{ status: 'completed', result: 'answer-A' }] }),
    );
    const b = await launcherA.launch(launchInfo('sent'));
    const waiting = launcherA.queryOutgoing(
      {
        callerSessionId: 'caller',
        taskIds: [a.sessionId, b.sessionId],
        timeoutMs: 30000,
      },
      signal,
    );
    await launcherA.launch(launchInfo('sent'));
    expect(launcherA.listOutgoing('caller').length).toBeGreaterThan(
      MAX_OUTGOING_PER_CALLER,
    );
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [a.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: a.sessionId, status: 'completed', result: 'answer-A' }],
    });
    // B settles while the list is over the cap, so the wait ends on a change
    // rather than an abort. Its reply must still carry A's result: changed()
    // snapshots before it cleans up, and the release trim then evicts A.
    streams[MAX_OUTGOING_PER_CALLER - 1]!.end(completionTail('answer-B'));
    const ended = await waiting;
    expect(ended['timedOut']).toBe(false);
    expect(ended['tasks']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          taskId: a.sessionId,
          status: 'completed',
          result: 'answer-A',
        }),
        expect.objectContaining({
          taskId: b.sessionId,
          status: 'completed',
          result: 'answer-B',
        }),
      ]),
    );
    expect(launcherA.listOutgoing('caller')).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    await vi.waitFor(async () =>
      expect(
        await launcherA.queryOutgoing(
          { callerSessionId: 'caller', taskIds: [a.sessionId], timeoutMs: 0 },
          signal,
        ),
      ).toEqual({
        tasks: [
          {
            taskId: a.sessionId,
            status: 'unavailable',
            unavailableReason: 'unknown',
          },
        ],
        timedOut: false,
      }),
    );
    launcherA.stop();
  });

  it('does not let an untrusted parked wait pin rows it cannot read', async () => {
    // The visibility conjunct in the pin filter is what keeps an untrusted
    // bridge from pinning linked rows its snapshot must not show.
    const { url, streams } = await heldTarget();
    const { launcherA, setTrusted } = linkedCaller(url, {
      held: true,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 4,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 4,
    });
    for (let i = 0; i < MAX_OUTGOING_PER_CALLER - 2; i++) {
      await launcherA.launchForPerson({
        prompt: `person ${i}`,
        callerSessionId: 'caller',
      });
    }
    // A visible own-workspace row that stays running, so the wait parks.
    const local = await launcherA.launch({
      prompt: 'local',
      completion: 'sent',
      callerSessionId: 'caller',
    });
    // A linked row that settles: invisible here, and the only trimmable row.
    const linked = await launcherA.launch(launchInfo('sent'));
    streams[0]!.end(completionTail('answer-linked'));
    await vi.waitFor(() =>
      expect(
        launcherA
          .listOutgoing('caller')
          .some((r) => r.id === linked.sessionId && r.status === 'completed'),
      ).toBe(true),
    );
    // Trust is revoked after the launch: the record outlives the approval, and
    // an untrusted caller cannot launch across workspaces in the first place.
    setTrusted(false);
    const parked = new AbortController();
    const waiting = launcherA.queryOutgoing(
      {
        callerSessionId: 'caller',
        taskIds: [local.sessionId, linked.sessionId],
        timeoutMs: 30000,
      },
      parked.signal,
    );
    await launcherA.launchForPerson({
      prompt: 'one more',
      callerSessionId: 'caller',
    });
    const rows = launcherA.listOutgoing('caller');
    expect(rows.some((r) => r.id === linked.sessionId)).toBe(false);
    expect(rows.some((r) => r.id === local.sessionId)).toBe(true);
    expect(rows).toHaveLength(MAX_OUTGOING_PER_CALLER);
    parked.abort();
    await expect(waiting).rejects.toBeDefined();
    launcherA.stop();
  });

  it.each([true, false])(
    'gates a linked record on caller trust (trusted=%s)',
    async (trusted) => {
      const { url } = await heldTarget();
      const { launcherA, setTrusted } = linkedCaller(url);
      await launcherA.launch(launchInfo('sent'));
      await vi.waitFor(() =>
        expect(launcherA.listOutgoing('caller')).toHaveLength(1),
      );
      setTrusted(trusted);
      const signal = new AbortController().signal;
      const list = await launcherA.queryOutgoing(
        { callerSessionId: 'caller' },
        signal,
      );
      const wait = await launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['child-1'], timeoutMs: 0 },
        signal,
      );
      if (trusted) {
        expect(list).toMatchObject({
          timedOut: false,
          tasks: [
            { taskId: 'child-1', daemonLink: 'devbox', status: 'running' },
          ],
        });
        expect(wait).toMatchObject({
          timedOut: true,
          tasks: [{ taskId: 'child-1', status: 'running' }],
        });
      } else {
        expect(list).toEqual({ tasks: [], timedOut: false });
        expect(wait).toEqual({
          tasks: [
            {
              taskId: 'child-1',
              status: 'unavailable',
              unavailableReason: 'unknown',
            },
          ],
          timedOut: false,
        });
      }
      launcherA.stop();
    },
  );

  it('keeps its own workspace record visible to an untrusted caller', async () => {
    const { launcherA, launcherB } = twoWorkspaces({ callerTrusted: false });
    await launcherA.launch({
      callerSessionId: 'caller',
      prompt: 'local',
      completion: 'sent',
    });
    await vi.waitFor(() =>
      expect(launcherA.listOutgoing('caller')[0]?.status).toBe('completed'),
    );
    const signal = new AbortController().signal;
    await expect(
      launcherA.queryOutgoing({ callerSessionId: 'caller' }, signal),
    ).resolves.toMatchObject({
      timedOut: false,
      tasks: [{ taskId: 'sub-1', workspaceCwd: WS_A }],
    });
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'caller', taskIds: ['sub-1'], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ taskId: 'sub-1', status: 'completed', result: 'from a' }],
    });
    launcherA.stop();
    launcherB.stop();
  });
});
