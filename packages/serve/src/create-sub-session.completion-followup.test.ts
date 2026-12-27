/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  chunk,
  type FakeEvent,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('sub-session completion outbox privacy and error title resolution', () => {
  const WS = '/tmp/ws';
  const WS_B = '/tmp/ws-b';
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempRoot(tag: string): string {
    const root = fs.mkdtempSync(path.join(tmpdir(), tag));
    tempDirs.push(root);
    return root;
  }

  async function listen(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    return `http://127.0.0.1:${address.port}`;
  }

  function loadFresh(runtimeBaseDir: string, parentId: string, cwd = WS) {
    return createFileSubSessionTaskRegistry({
      runtimeBaseDir,
      workspaceCwd: cwd,
    }).loadParent(parentId);
  }

  const bodyEvents =
    (text: string) =>
    (pid: string): FakeEvent[] => {
      const chunkEvent: FakeEvent & { promptId: string } = {
        v: 1,
        type: 'session_update',
        promptId: pid,
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { text },
          },
        },
      };
      return [chunkEvent, turnComplete(pid)];
    };

  function startGatedFake(opts?: {
    resumable?: string[];
    events?: (pid: string) => FakeEvent[];
  }) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      ...(opts?.resumable ? { resumable: opts.resumable } : {}),
      ...(opts?.resumable
        ? { restoredCallerParents: { [opts.resumable[0]!]: 'parent-1' } }
        : {}),
      events: opts?.events ?? bodyEvents('kept result body'),
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const origSubscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
    const gatedChildId: string | undefined = opts?.resumable?.[0];
    vi.spyOn(fake.bridge, 'subscribeEvents').mockImplementation(
      (id, o) =>
        (async function* () {
          if (gatedChildId === undefined || id === gatedChildId) await gate;
          yield* origSubscribe(id, o);
        })() as ReturnType<typeof origSubscribe>,
    );
    const enqueueSpy = vi.spyOn(fake.bridge, 'enqueueBackgroundNotification');
    return { fake, enqueueSpy, release };
  }

  function startLocal(runtimeBaseDir: string, fake = makeFakeBridge()) {
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
      runtimeBaseDir,
      notifySentCompletion: true,
    });
    return { fake, launcher };
  }

  async function startLinkedServer(opts: {
    remoteLabel?: string;
    taskId?: string;
    remoteModelText?: string;
  }) {
    const childId = '12345678-0000-1111-2222-333333333333';
    const binding = {
      workspaceId: 'ws-b',
      workspaceCwd: WS_B,
      workspaceGeneration: 'gen-1',
    };
    const taskId = opts.taskId ?? childId;
    const url = await listen((req, res) => {
      if (req.url?.endsWith('/resolve')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            protocolVersion: 1,
            supportsSessionFollowUp: true,
            ...binding,
          }),
        );
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(
        `event: accepted\ndata: ${JSON.stringify({
          sessionId: childId,
          ...binding,
          taskId,
        })}\n\n` +
          `event: completion\ndata: ${JSON.stringify({
            notification: {
              ...(opts.remoteLabel !== undefined
                ? { label: opts.remoteLabel }
                : {}),
              modelText:
                opts.remoteModelText ??
                '<task-notification><task-id>x</task-id><status>completed</status><summary>s</summary><result>remote result</result></task-notification>',
              status: 'completed',
            },
          })}\n\n` +
          `event: settled\ndata: ${JSON.stringify({ status: 'completed' })}\n\n`,
      );
    });
    return { url, childId, taskId };
  }

  it('redacts prompt-derived titles in unacknowledged local outbox envelopes only', async () => {
    const root = makeTempRoot('ss-outbox-privacy-');
    const childId = '12345678-0000-1111-2222-333333333333';
    const secretTitle =
      'SECRET_TOKEN_ABC123_confidential_prefix_for_prompt_derivation_tail_more';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: bodyEvents('kept result body'),
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    await fake.bridge.updateSessionMetadata(childId, {
      displayName: secretTitle,
      titleSource: 'auto',
    });
    const launcher = startLocal(root, fake).launcher;
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'follow up',
      completion: 'sent',
    });
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const snapshot = loadFresh(root, 'parent-1');
    expect(snapshot.tasks[0]?.label).toBe('12345678');
    const pending = snapshot.pendingNotifications[0]!.notification;
    expect(pending).toMatchObject({
      displayText: `Sub-session [12345678](qwen-session://${childId}) completed.`,
      label: '12345678',
    });
    expect(pending.modelText).toContain(
      '<summary>Sub-session "12345678" completed.</summary>',
    );
    expect(pending.modelText).toContain('kept result body');
    expect(JSON.stringify(pending)).not.toContain('SECRET');
    launcher.stop();

    const restarted = startLocal(root);
    await vi.waitFor(() =>
      expect(restarted.fake.notifications).toHaveLength(1),
    );
    expect(restarted.fake.notifications[0]!.notification.label).toBe(
      '12345678',
    );
    expect(restarted.fake.notifications[0]!.notification.modelText).toContain(
      '<result>kept result body</result>',
    );
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(0),
    );
    restarted.launcher.stop();
  });

  it('keeps manual titles in unacknowledged local outbox envelopes', async () => {
    const root = makeTempRoot('ss-outbox-manual-');
    const childId = '12345678-0000-1111-2222-333333333333';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: (pid) => [chunk('ok'), turnComplete(pid)],
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    await fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Manual Title Kept',
      titleSource: 'manual',
    });
    const launcher = startLocal(root, fake).launcher;
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'follow up',
      completion: 'sent',
    });
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const loaded = loadFresh(root, 'parent-1');
    const pending = loaded.pendingNotifications[0]!.notification;
    expect(pending.label).toBe('Manual Title Kept');
    expect(pending.displayText).toContain('[Manual Title Kept (12345678)]');
    expect(loaded.tasks[0]?.label).toBe('Manual Title Kept');
    launcher.stop();
  });

  it('masks an auto rename even when it normalizes to the previous manual title', async () => {
    const root = makeTempRoot('ss-outbox-normalized-');
    const childId = '12345678-0000-1111-2222-333333333333';
    const { fake, release, enqueueSpy } = startGatedFake({
      resumable: [childId],
    });
    fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Team Draft',
      titleSource: 'manual',
    });
    const launcher = startLocal(root, fake).launcher;
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'follow up',
      completion: 'sent',
    });
    fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Team   Draft',
      titleSource: 'auto',
    });
    release();
    await vi.waitFor(() => expect(enqueueSpy).toHaveBeenCalled());
    await launcher.stop();
    const snapshot = loadFresh(root, 'parent-1');
    expect(enqueueSpy.mock.calls[0]![1].label).toBe('Team Draft');
    expect(snapshot.tasks[0]?.label).toBe('Team Draft');
    expect(snapshot.pendingNotifications[0]?.notification.label).toBe(
      '12345678',
    );
    expect(JSON.stringify(snapshot.pendingNotifications)).not.toContain(
      'Team Draft',
    );
  });

  it('masks the selected existing title even if an internal caller supplies a name', async () => {
    const root = makeTempRoot('ss-outbox-existing-');
    const childId = '12345678-0000-1111-2222-333333333333';
    const { fake, release, enqueueSpy } = startGatedFake({
      resumable: [childId],
    });
    fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Existing auto title',
      titleSource: 'auto',
    });
    const launcher = startLocal(root, fake).launcher;
    release();
    // The tool and ACP reject this combination, but the launcher accepts it.
    for (const completion of ['first-turn', 'sent'] as const) {
      await launcher.launch({
        callerSessionId: 'parent-1',
        sessionId: childId,
        name: 'Unused name',
        prompt: 'follow up',
        completion,
      });
    }
    await vi.waitFor(() => expect(enqueueSpy).toHaveBeenCalled());
    await launcher.stop();
    expect(enqueueSpy.mock.calls[0]![1].label).toBe('Existing auto title');
    const snapshot = loadFresh(root, 'parent-1');
    expect(snapshot.tasks.map((task) => task.label)).toEqual([
      '12345678',
      '12345678',
    ]);
    expect(snapshot.pendingNotifications[0]?.notification.label).toBe(
      '12345678',
    );
    expect(JSON.stringify(snapshot)).not.toContain('Existing auto title');
  });

  it('masks the prompt fallback when a fresh child is gone at completion', async () => {
    const root = makeTempRoot('ss-outbox-fallback-');
    const { fake, release, enqueueSpy } = startGatedFake();
    const launcher = startLocal(root, fake).launcher;
    const { sessionId } = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'Private prompt',
      completion: 'sent',
    });
    await fake.bridge.closeSession(sessionId);
    release();
    await vi.waitFor(() => expect(enqueueSpy).toHaveBeenCalled());
    await launcher.stop();
    expect(enqueueSpy.mock.calls[0]![1].label).toBe('Private prompt');
    const snapshot = loadFresh(root, 'parent-1');
    expect(snapshot.pendingNotifications[0]?.notification.label).toBe(
      sessionId.slice(0, 8),
    );
    expect(JSON.stringify(snapshot)).not.toContain('Private prompt');
  });

  it('uses completion-time title provenance for outbox masking across mid-turn renames', async () => {
    // (a) manual at launch -> auto prompt-derived mid-turn: must mask.
    const rootA = makeTempRoot('ss-outbox-a2p-');
    const childA = '11111111-0000-1111-2222-333333333333';
    const gA = startGatedFake({ resumable: [childA] });
    await gA.fake.bridge.updateSessionMetadata(childA, {
      displayName: 'Initial Manual Title',
      titleSource: 'manual',
    });
    const launcherA = startLocal(rootA, gA.fake).launcher;
    await launcherA.launch({
      callerSessionId: 'parent-1',
      sessionId: childA,
      prompt: 'follow up a',
      completion: 'sent',
    });
    await gA.fake.bridge.updateSessionMetadata(childA, {
      displayName: 'SECRET_PROMPT_THREE_auto',
      titleSource: 'auto',
    });
    gA.release();
    await vi.waitFor(() =>
      expect(loadFresh(rootA, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const liveA = gA.enqueueSpy.mock.calls[0]![1];
    expect(liveA.label).toContain('SECRET_PROMPT_THREE');
    const pendingA = loadFresh(rootA, 'parent-1').pendingNotifications[0]!
      .notification;
    expect(pendingA.label).toBe('11111111');
    expect(JSON.stringify(pendingA)).not.toContain('SECRET');
    launcherA.stop();

    // (b) explicit name on fresh spawn -> child auto-titled mid-turn: must mask.
    const rootB = makeTempRoot('ss-outbox-name-auto-');
    const gB = startGatedFake();
    const launcherB = startLocal(rootB, gB.fake).launcher;
    const launchedB = await launcherB.launch({
      callerSessionId: 'parent-1',
      name: 'Explicit Agent Name',
      prompt: 'fresh agent b',
      completion: 'sent',
    });
    await gB.fake.bridge.updateSessionMetadata(launchedB.sessionId, {
      displayName: 'SECRET_CHILD_AUTOTITLE_xyz',
      titleSource: 'auto',
    });
    gB.release();
    await vi.waitFor(() =>
      expect(loadFresh(rootB, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const liveB = gB.enqueueSpy.mock.calls[0]![1];
    expect(liveB.label).toContain('SECRET_CHILD_AUTOTITLE');
    const pendingB = loadFresh(rootB, 'parent-1').pendingNotifications[0]!
      .notification;
    expect(pendingB.label).toBe(launchedB.sessionId.slice(0, 8));
    expect(JSON.stringify(pendingB)).not.toContain('SECRET');
    launcherB.stop();

    // (c) prompt-derived at launch -> manual mid-turn rename: keep manual title.
    const rootC = makeTempRoot('ss-outbox-p2m-');
    const childC = '33333333-0000-1111-2222-333333333333';
    const gC = startGatedFake({ resumable: [childC] });
    await gC.fake.bridge.updateSessionMetadata(childC, {
      displayName: 'Prompt Derived Title',
      titleSource: 'auto',
    });
    const launcherC = startLocal(rootC, gC.fake).launcher;
    await launcherC.launch({
      callerSessionId: 'parent-1',
      sessionId: childC,
      prompt: 'follow up c',
      completion: 'sent',
    });
    await gC.fake.bridge.updateSessionMetadata(childC, {
      displayName: 'User Manual Title Secret-Free',
      titleSource: 'manual',
    });
    gC.release();
    await vi.waitFor(() =>
      expect(loadFresh(rootC, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const pendingC = loadFresh(rootC, 'parent-1').pendingNotifications[0]!
      .notification;
    expect(pendingC.label).toBe('User Manual Title Secret-Free');
    expect(pendingC.displayText).toContain(
      '[User Manual Title Secret-Free (33333333)]',
    );
    launcherC.stop();

    const restartedC = startLocal(rootC);
    await vi.waitFor(() =>
      expect(restartedC.fake.notifications).toHaveLength(1),
    );
    expect(restartedC.fake.notifications[0]!.notification.label).toBe(
      'User Manual Title Secret-Free',
    );
    restartedC.launcher.stop();

    // (d) explicit name on fresh spawn kept as launcher writes it: keep name.
    const rootD = makeTempRoot('ss-outbox-explicit-name-');
    const gD = startGatedFake();
    const launcherD = startLocal(rootD, gD.fake).launcher;
    const launchedD = await launcherD.launch({
      callerSessionId: 'parent-1',
      name: 'Named Worker Kept',
      prompt: 'fresh agent d',
      completion: 'sent',
    });
    gD.release();
    await vi.waitFor(() =>
      expect(loadFresh(rootD, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    expect(
      loadFresh(rootD, 'parent-1').pendingNotifications[0]!.notification.label,
    ).toBe('Named Worker Kept');
    expect(
      loadFresh(rootD, 'parent-1').pendingNotifications[0]!.target.sessionId,
    ).toBe(launchedD.sessionId);
    launcherD.stop();
  });

  it('redacts prompt-derived outbox copies on /send replies and preserves message context', async () => {
    const root = makeTempRoot('ss-outbox-person-');
    const childId = '55555555-0000-1111-2222-333333333333';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: bodyEvents('person reply body'),
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    await fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Preexisting Auto Title',
      titleSource: 'auto',
    });
    const enqueueSpy = vi.spyOn(fake.bridge, 'enqueueBackgroundNotification');
    const launcher = startLocal(root, fake).launcher;
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'please inspect SECRET_USER_MESSAGE_42',
    });
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const live = enqueueSpy.mock.calls[0]![1];
    expect(live.label).toBe('ws · Preexisting Auto Title');
    expect(live.sentMessageContext).toBeTruthy();

    const pending = loadFresh(root, 'parent-1').pendingNotifications[0]!
      .notification;
    expect(pending.label).toBe('55555555');
    expect(pending.displayText).toBe(
      `Session [55555555](qwen-session://${childId}?workspace=%2Ftmp%2Fws) replied (completed).`,
    );
    expect(pending.modelText).toBe(live.modelText);
    expect(pending.modelText).toContain(
      '<message>please inspect SECRET_USER_MESSAGE_42</message>',
    );
    expect(pending.sentMessageContext).toBe(live.sentMessageContext);
    launcher.stop();
  });

  it('redacts linked outbox titles by remote label/fallback and preserves taskId and status', async () => {
    const root = makeTempRoot('ss-linked-outbox-');
    // Remote auto label with local explicit name: fail-closed redaction.
    const s1 = await startLinkedServer({
      remoteLabel: 'SECRET_REMOTE_PROMPT_TITLE',
    });
    const a1 = makeFakeBridge({
      defaultMode: 'yolo',
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const l1 = createSubSessionLauncher({
      getBridge: () => a1.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      isTrusted: () => true,
      readDaemonLinks: () => [
        { name: 'devbox', url: s1.url, secret: 'good-secret', createdAt: '' },
      ],
    });
    await l1.launch({
      name: 'Local Explicit Name',
      prompt: 'SECRET_LOCAL_PROMPT do not persist',
      completion: 'sent',
      daemon: 'devbox',
      workspace: WS_B,
      workspaceGeneration: 'gen-1',
      callerSessionId: 'caller',
    });
    // First stream completes with remote auto label + local name: must redact.
    await vi.waitFor(() =>
      expect(loadFresh(root, 'caller').pendingNotifications).toHaveLength(1),
    );
    const p1 = loadFresh(root, 'caller').pendingNotifications[0]!;
    expect(p1.notification.label).toBe('12345678');
    expect(JSON.stringify(p1.notification)).not.toContain('SECRET');
    expect(p1.notification.modelText).toContain(
      '<result>remote result</result>',
    );
    expect(p1.notification.status).toBe('completed');
    l1.stop();

    // Follow-up taskId distinct from sessionId with prompt-derived local label: redacted rebuild keeps taskId.
    const root2 = makeTempRoot('ss-linked-followup-task-');
    const followTaskId =
      '12345678-0000-1111-2222-333333333333:67190e06-3013-4684-9879-c206491656bd';
    const s2 = await startLinkedServer({
      remoteLabel: '   ',
      taskId: followTaskId,
    });
    const a2 = makeFakeBridge({
      defaultMode: 'yolo',
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const l2 = createSubSessionLauncher({
      getBridge: () => a2.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root2,
      isTrusted: () => true,
      readDaemonLinks: () => [
        { name: 'devbox', url: s2.url, secret: 'good-secret', createdAt: '' },
      ],
    });
    await l2.launch({
      sessionId: s2.childId,
      prompt: 'SECRET_LOCAL_FOLLOWUP_PROMPT',
      completion: 'sent',
      daemon: 'devbox',
      workspace: WS_B,
      workspaceGeneration: 'gen-1',
      callerSessionId: 'caller2',
    });
    await vi.waitFor(() =>
      expect(loadFresh(root2, 'caller2').pendingNotifications).toHaveLength(1),
    );
    const p2 = loadFresh(root2, 'caller2').pendingNotifications[0]!;
    expect(p2.taskId).toBe(followTaskId);
    expect(p2.notification.taskId).toBe(followTaskId);
    expect(p2.notification.label).toBe('12345678');
    expect(JSON.stringify(p2.notification)).not.toContain('SECRET');
    expect(p2.notification.status).toBe('completed');
    expect(p2.notification.modelText).toContain('<status>completed</status>');
    l2.stop();

    // Blank remote label with explicit local name: fallback keeps explicit name.
    const root3 = makeTempRoot('ss-linked-fallback-label-');
    const s3 = await startLinkedServer({ remoteLabel: ' \u202e ' });
    const a3 = makeFakeBridge({
      defaultMode: 'yolo',
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const l3 = createSubSessionLauncher({
      getBridge: () => a3.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root3,
      isTrusted: () => true,
      readDaemonLinks: () => [
        { name: 'devbox', url: s3.url, secret: 'good-secret', createdAt: '' },
      ],
    });
    await l3.launch({
      name: 'Local Explicit Name',
      prompt: 'non-prompt local label',
      completion: 'sent',
      daemon: 'devbox',
      workspace: WS_B,
      workspaceGeneration: 'gen-1',
      callerSessionId: 'caller3',
    });
    await vi.waitFor(() =>
      expect(loadFresh(root3, 'caller3').pendingNotifications).toHaveLength(1),
    );
    const p3 = loadFresh(root3, 'caller3').pendingNotifications[0]!
      .notification;
    expect(p3.label).toBe('Local Explicit Name');
    l3.stop();
  });

  it('keeps linked /send outbox message payload and short id titles', async () => {
    const root = makeTempRoot('ss-linked-person-');
    const s = await startLinkedServer({
      remoteLabel: 'ws-b · SECRET_REMOTE_AUTO',
    });
    const a = makeFakeBridge({
      defaultMode: 'yolo',
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    const enqueueSpy = vi.spyOn(a.bridge, 'enqueueBackgroundNotification');
    const launcher = createSubSessionLauncher({
      getBridge: () => a.bridge,
      boundWorkspace: WS,
      runtimeBaseDir: root,
      isTrusted: () => true,
      readDaemonLinks: () => [
        { name: 'devbox', url: s.url, secret: 'good-secret', createdAt: '' },
      ],
    });
    await launcher.launchForPerson({
      callerSessionId: 'caller-p',
      prompt: 'please check linked build',
      daemon: 'devbox',
      workspace: WS_B,
    });
    await vi.waitFor(() =>
      expect(loadFresh(root, 'caller-p').pendingNotifications).toHaveLength(1),
    );
    const pending = loadFresh(root, 'caller-p').pendingNotifications[0]!
      .notification;
    const live = enqueueSpy.mock.calls[0]![1];
    expect(pending.label).toBe(s.childId.slice(0, 8));
    expect(pending.displayText).toBe(
      `Sub-session [${s.childId.slice(0, 8)}](qwen-remote-session://devbox/${s.childId}?workspace=ws-b&generation=gen-1) on daemon "devbox": completed.`,
    );
    expect(pending.modelText).toBe(live.modelText);
    expect(pending.modelText).toContain(
      '<message>please check linked build</message>',
    );
    expect(pending.modelText).toContain('<result>remote result</result>');
    launcher.stop();
  });

  it('persists a redacted catch-branch envelope with the live-resolved title and error body', async () => {
    const root = makeTempRoot('ss-catch-outbox-');
    const childId = '48973a21-b574-4869-af3d-7e2ca6ab7e81';
    const g = startGatedFake({
      resumable: [childId],
      events: (pid) => [
        {
          v: 1,
          type: 'turn_complete',
          data: { sessionId: '', stopReason: 123, promptId: pid },
        },
      ],
    });
    await g.fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Launch Label',
      titleSource: 'manual',
    });
    const launcher = startLocal(root, g.fake).launcher;
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'follow up',
      completion: 'sent',
    });
    await g.fake.bridge.updateSessionMetadata(childId, {
      displayName: 'SECRET_AUTO_LIVE_CATCH',
      titleSource: 'auto',
    });
    g.release();

    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    expect(g.fake.notifications).toHaveLength(0);
    const live = g.enqueueSpy.mock.calls[0]![1];
    expect(live).toMatchObject({
      status: 'failed',
      label: 'SECRET_AUTO_LIVE_CATCH',
    });
    expect(live.modelText).toContain(
      'boundedStopReason.replace is not a function',
    );

    const pending = loadFresh(root, 'parent-1').pendingNotifications[0]!
      .notification;
    expect(pending.status).toBe('failed');
    expect(pending.label).toBe('48973a21');
    expect(pending.displayText).toBe(
      `Sub-session [48973a21](qwen-session://${childId}) failed (error).`,
    );
    expect(pending.modelText).toContain(
      '<result>boundedStopReason.replace is not a function</result>',
    );
    expect(JSON.stringify(pending)).not.toContain('SECRET');
    launcher.stop();

    const restarted = startLocal(root);
    await vi.waitFor(() =>
      expect(restarted.fake.notifications).toHaveLength(1),
    );
    expect(restarted.fake.notifications[0]!.notification).toMatchObject({
      status: 'failed',
      label: '48973a21',
    });
    expect(restarted.fake.notifications[0]!.notification.modelText).toContain(
      'boundedStopReason.replace is not a function',
    );
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(0),
    );
    restarted.launcher.stop();
  });

  it('keeps live, persisted, and redelivered <result> identical when masking lengthens a short auto title', async () => {
    const root = makeTempRoot('ss-outbox-short-title-');
    const childId = '12345678-0000-1111-2222-333333333333';
    const result = '&'.repeat(1000) + 'a'.repeat(27448) + ' THE END';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: bodyEvents(result),
      notificationAcks: Array.from({ length: 100 }, () => false),
    });
    await fake.bridge.updateSessionMetadata(childId, {
      displayName: 'X',
      titleSource: 'auto',
    });
    const enqueueSpy = vi.spyOn(fake.bridge, 'enqueueBackgroundNotification');
    const launcher = startLocal(root, fake).launcher;
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'follow up',
      completion: 'sent',
    });
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(1),
    );
    const live = enqueueSpy.mock.calls[0]![1];
    const persisted = loadFresh(root, 'parent-1').pendingNotifications[0]!
      .notification;
    expect(persisted.label).toBe('12345678');
    expect(live.label).toBe('X');
    expect(persisted.modelText).not.toBe(live.modelText);
    launcher.stop();

    const restarted = startLocal(root);
    await vi.waitFor(() =>
      expect(restarted.fake.notifications).toHaveLength(1),
    );
    const redelivered = restarted.fake.notifications[0]!.notification;
    const resultXml = (m: string) => m.slice(m.lastIndexOf('<result>'));
    for (const n of [live, persisted, redelivered]) {
      expect(n.modelText.length).toBeLessThanOrEqual(32_768);
      expect(resultXml(n.modelText)).toBe(resultXml(live.modelText));
      expect(
        n.modelText.endsWith(' THE END</result></task-notification>'),
      ).toBe(true);
    }
    expect(resultXml(live.modelText).length).toBeGreaterThan(30_000);
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(0),
    );
    restarted.launcher.stop();
  });

  it('keeps the first accepted delivery untruncated for a short auto title', async () => {
    const root = makeTempRoot('ss-outbox-first-ack-');
    const childId = '12345678-0000-1111-2222-333333333333';
    const result = '&'.repeat(1000) + 'a'.repeat(27448) + ' THE END';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: bodyEvents(result),
    });
    await fake.bridge.updateSessionMetadata(childId, {
      displayName: 'X',
      titleSource: 'auto',
    });
    const launcher = startLocal(root, fake).launcher;
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'follow up',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    const delivered = fake.notifications[0]!.notification;
    expect(delivered.label).toBe('X');
    expect(delivered.modelText.length).toBeLessThanOrEqual(32_768);
    expect(
      delivered.modelText.endsWith(' THE END</result></task-notification>'),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(loadFresh(root, 'parent-1').pendingNotifications).toHaveLength(0),
    );
    launcher.stop();
  });

  it('preserves the same <result> across live, outbox, and redelivery for compact linked v1 titles', async () => {
    const arms: Array<[string, boolean]> = [
      ['&amp;'.repeat(1000) + 'a'.repeat(27542) + ' THE END', true],
      ['&amp;'.repeat(1000) + 'a'.repeat(27600) + ' THE END', false],
    ];
    for (const [remoteResultXml, expectFullEnd] of arms) {
      const root = makeTempRoot('ss-linked-compact-v1-');
      const s = await startLinkedServer({
        remoteLabel: 'X',
        remoteModelText: `<task-notification><task-id>t</task-id><status>completed</status><summary>s</summary><result>${remoteResultXml}</result></task-notification>`,
      });
      const a = makeFakeBridge({
        defaultMode: 'yolo',
        notificationAcks: Array.from({ length: 100 }, () => false),
      });
      const enqueueSpy = vi.spyOn(a.bridge, 'enqueueBackgroundNotification');
      const launcher = createSubSessionLauncher({
        getBridge: () => a.bridge,
        boundWorkspace: WS,
        runtimeBaseDir: root,
        isTrusted: () => true,
        readDaemonLinks: () => [
          { name: 'devbox', url: s.url, secret: 'good-secret', createdAt: '' },
        ],
      });
      await launcher.launch({
        prompt: 'linked compact task',
        completion: 'sent',
        daemon: 'devbox',
        workspace: WS_B,
        workspaceGeneration: 'gen-1',
        callerSessionId: 'caller-c',
      });
      await vi.waitFor(() =>
        expect(loadFresh(root, 'caller-c').pendingNotifications).toHaveLength(
          1,
        ),
      );
      const live = enqueueSpy.mock.calls[0]![1];
      const persisted = loadFresh(root, 'caller-c').pendingNotifications[0]!
        .notification;
      expect(live.label).toBe('X');
      expect(persisted.label).toBe('12345678');
      launcher.stop();

      const restarted = startLocal(root);
      await vi.waitFor(() =>
        expect(restarted.fake.notifications).toHaveLength(1),
      );
      const redelivered = restarted.fake.notifications[0]!.notification;
      const resultXml = (m: string) => m.slice(m.lastIndexOf('<result>'));
      for (const n of [live, persisted, redelivered]) {
        expect(n.modelText.length).toBeLessThanOrEqual(32_768);
        expect(resultXml(n.modelText)).toBe(resultXml(live.modelText));
      }
      if (expectFullEnd) {
        expect(
          live.modelText.endsWith(' THE END</result></task-notification>'),
        ).toBe(true);
      } else {
        expect(resultXml(live.modelText)).toContain('[…result truncated]');
      }
      await vi.waitFor(() =>
        expect(loadFresh(root, 'caller-c').pendingNotifications).toHaveLength(
          0,
        ),
      );
      restarted.launcher.stop();
    }
  });
});
