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
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  turnError,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('sub-session completion notification titles', () => {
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

  it('includes the sub-session title alongside the short id in the completion link', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'implement backup cli',
      name: 'PR 4 · 目录备份 CLI、密钥与会话',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      displayText: `Sub-session [PR 4 · 目录备份 CLI、密钥与会话 (${launched.sessionId.slice(0, 8)})](qwen-session://${launched.sessionId}) completed.`,
      label: 'PR 4 · 目录备份 CLI、密钥与会话',
    });
    launcher.stop();
  });

  it('uses the latest title when a sub-session is auto-titled or renamed before completion', async () => {
    const titles: Record<string, string> = {};
    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = makeFakeBridge({
      titles,
      events: (pid) => [chunk('done'), turnComplete(pid)],
      beforeQueuedDispatch: () => waitTurn,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'long initial prompt that gets replaced by auto title later',
      completion: 'sent',
    });
    fake.bridge.updateSessionMetadata(launched.sessionId, {
      displayName: 'PR 5 · Managed H2 停机快照后端',
      titleSource: 'auto',
    });
    releaseTurn();
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      displayText: `Sub-session [PR 5 · Managed H2 停机快照后端 (${launched.sessionId.slice(0, 8)})](qwen-session://${launched.sessionId}) completed.`,
      label: 'PR 5 · Managed H2 停机快照后端',
    });
    launcher.stop();
  });

  it('uses the existing child title for agent follow-up notifications and outgoing task labels', async () => {
    const childId = '03a290c7-95ac-47de-a19d-c3b6d89cb2d9';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      titles: { [childId]: 'PR 4 · 目录备份 CLI、密钥与会话' },
      events: (pid) => [chunk('published'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: '用户已明确授权正式发布 PR 4，请直接推送并回报结果。',
      completion: 'sent',
    });
    expect(launcher.listOutgoing('parent-1')[0]?.label).toBe(
      'PR 4 · 目录备份 CLI、密钥与会话',
    );
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      displayText: `Sub-session [PR 4 · 目录备份 CLI、密钥与会话 (03a290c7)](qwen-session://${childId}) completed.`,
      label: 'PR 4 · 目录备份 CLI、密钥与会话',
    });
    expect(fake.notifications[0]!.notification.modelText).toContain(
      '<summary>Sub-session &quot;PR 4 · 目录备份 CLI、密钥与会话&quot; completed.</summary>',
    );

    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: '检查一下 CI 状态',
      completion: 'first-turn',
    });
    expect(launcher.listOutgoing('parent-1')[1]?.label).toBe(
      'PR 4 · 目录备份 CLI、密钥与会话',
    );
    launcher.stop();
  });

  it('includes the latest title on failed and normal shutdown completion notifications', async () => {
    const childId = '48973a21-b574-4869-af3d-7e2ca6ab7e81';
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      titles: { [childId]: 'PR 3 · 阿里云 OSS 备份存储' },
      events: (pid) => [turnError(pid, 'boom')],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launch({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'retry conflict fix',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      status: 'failed',
      displayText: `Sub-session [PR 3 · 阿里云 OSS 备份存储 (48973a21)](qwen-session://${childId}) failed (error).`,
      label: 'PR 3 · 阿里云 OSS 备份存储',
    });
    launcher.stop();

    const titlesB: Record<string, string> = {};
    const a = makeFakeBridge({ defaultMode: 'yolo' });
    const b = makeFakeBridge({
      defaultMode: 'yolo',
      titles: titlesB,
      events: () => [],
      blockAfterEvents: true,
    });
    const launcherB = createSubSessionLauncher({
      getBridge: () => b.bridge,
      boundWorkspace: WS_B,
      isTrusted: () => true,
    });
    const launcherA = createSubSessionLauncher({
      getBridge: () => a.bridge,
      boundWorkspace: WS,
      isTrusted: () => true,
      resolveWorkspace: () => ({
        kind: 'found',
        launcher: launcherB,
        workspaceId: 'ws-b',
        workspaceCwd: WS_B,
        workspaceGeneration: 'generation-b',
        assertCurrent: () => {},
      }),
    });
    const launched = await launcherA.launch({
      prompt: 'long job',
      completion: 'sent',
      workspace: WS_B,
      workspaceGeneration: 'generation-b',
      callerSessionId: 'caller',
    });
    await vi.waitFor(() => expect(b.subscriptions).toHaveLength(1));
    b.bridge.updateSessionMetadata(launched.sessionId, {
      displayName: 'Cross-WS Worker',
      titleSource: 'manual',
    });
    launcherB.stop('workspace_stopped');
    await vi.waitFor(() => expect(a.notifications).toHaveLength(1));
    expect(a.notifications[0]!.notification).toMatchObject({
      status: 'cancelled',
      label: 'Cross-WS Worker',
      displayText: `Sub-session [Cross-WS Worker (${launched.sessionId.slice(0, 8)})](qwen-session://${launched.sessionId}?workspace=%2Ftmp%2Fws-b) was cancelled.`,
    });
    launcherA.stop();
  });

  it('falls back to the launch label when the child session is no longer live at completion', async () => {
    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
      beforeQueuedDispatch: () => waitTurn,
    });
    const originalSummary = fake.bridge.getSessionSummary;
    let reaped = false;
    vi.spyOn(fake.bridge, 'getSessionSummary').mockImplementation((id) => {
      if (reaped && id === 'sub-1') {
        throw new SessionNotFoundError(id);
      }
      return originalSummary(id);
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'check logs',
      name: 'Log Audit',
      completion: 'sent',
    });
    reaped = true;
    releaseTurn();
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification.displayText).toBe(
      `Sub-session [Log Audit (${launched.sessionId.slice(0, 8)})](qwen-session://${launched.sessionId}) completed.`,
    );
    launcher.stop();
  });

  it('escapes Markdown link syntax, HTML/autolink, math delimiters, and strips control marks in titles', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'audit',
      name: '\x1b[31m\u202eFix [bug] <https://evil.com> `x` $y$ *a* ~b~ \\z\nnext',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification.displayText).toBe(
      `Sub-session [Fix \\[bug\\] \\<https://evil.com\\> \\\`x\\\` \\$y\\$ \\*a\\* \\~b\\~ \\\\z next (${launched.sessionId.slice(0, 8)})](qwen-session://${launched.sessionId}) completed.`,
    );
    expect(fake.notifications[0]!.notification.label).toBe(
      'Fix [bug] <https://evil.com> `x` $y$ *a* ~b~ \\z next',
    );

    const longTitle = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'audit',
      name: 'a'.repeat(80),
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(2));
    expect(fake.notifications[1]!.notification.displayText).toBe(
      `Sub-session [${'a'.repeat(59)}… (${longTitle.sessionId.slice(0, 8)})](qwen-session://${longTitle.sessionId}) completed.`,
    );
    launcher.stop();
  });

  it('falls back to the short id when the title is blank or duplicates the short id', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    const blankName = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'do work',
      name: '   \u202e   ',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification.displayText).toBe(
      `Sub-session [${blankName.sessionId.slice(0, 8)}](qwen-session://${blankName.sessionId}) completed.`,
    );
    expect('label' in fake.notifications[0]!.notification).toBe(false);

    const sameAsId = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'do work',
      name: 'sub-2',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(2));
    expect(sameAsId.sessionId).toBe('sub-2');
    expect(fake.notifications[1]!.notification.displayText).toBe(
      'Sub-session [sub-2](qwen-session://sub-2) completed.',
    );
    launcher.stop();
  });

  it('updates person /send reply displayText and label when the target session is renamed before reply', async () => {
    const titles: Record<string, string> = {
      'parent-1': 'Caller',
      kid: 'Original title',
    };
    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = makeFakeBridge({
      resumable: ['kid'],
      restoredCallerParents: { kid: 'parent-1' },
      titles,
      events: (pid) => [chunk('reply'), turnComplete(pid)],
      beforeQueuedDispatch: () => waitTurn,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      sessionId: 'kid',
      prompt: 'please check',
    });
    fake.bridge.updateSessionMetadata('kid', {
      displayName: 'Renamed worker',
      titleSource: 'manual',
    });
    releaseTurn();
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      label: 'ws · Renamed worker',
      displayText:
        'Session [Renamed worker (kid)](qwen-session://kid?workspace=%2Ftmp%2Fws) replied (completed).',
    });
    launcher.stop();
  });

  it('shows the existing auto title for person /send to an already titled session', async () => {
    const fake = makeFakeBridge({
      resumable: ['kid'],
      restoredCallerParents: { kid: 'parent-1' },
      events: (pid) => [chunk('reply'), turnComplete(pid)],
    });
    await fake.bridge.updateSessionMetadata('kid', {
      displayName: 'Refactor parser',
      titleSource: 'auto',
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      sessionId: 'kid',
      prompt: 'please also handle edge cases',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      label: 'ws · Refactor parser',
      displayText:
        'Session [Refactor parser (kid)](qwen-session://kid?workspace=%2Ftmp%2Fws) replied (completed).',
    });
    launcher.stop();
  });

  it('does not echo a mid-turn prompt-derived auto title minted on an untitled reused target', async () => {
    const childId = 'kid-0000-1111';
    const promptText = 'SECRET_UNTITLED_REUSE_PROMPT_ABC123 echoed as title';
    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = makeFakeBridge({
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: (pid) => [chunk('reply'), turnComplete(pid)],
      beforeQueuedDispatch: () => waitTurn,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: promptText,
    });
    // Auto title derived from this turn's /send prompt lands before completion.
    fake.bridge.updateSessionMetadata(childId, {
      displayName: promptText.slice(0, 59),
      titleSource: 'auto',
    });
    releaseTurn();
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      label: `ws · ${childId.slice(0, 8)}`,
      displayText: `Session [${childId.slice(0, 8)}](qwen-session://${childId}?workspace=%2Ftmp%2Fws) replied (completed).`,
    });
    expect(fake.notifications[0]!.notification.label).not.toContain('SECRET_');
    launcher.stop();
  });

  it('includes escaped titles on linked-daemon completions and falls back when the title is blank', async () => {
    const binding = {
      workspaceId: 'ws-b',
      workspaceCwd: WS_B,
      workspaceGeneration: 'gen-1',
    };

    const runLinkedCase = async (name: string) => {
      const url = await listen((req, res) => {
        if (req.url?.endsWith('/resolve')) {
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              protocolVersion: 1,
              ...binding,
            }),
          );
          return;
        }
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(
          `event: accepted\ndata: ${JSON.stringify({
            sessionId: '12345678-aaaa-bbbb-cccc-1234567890ab',
            ...binding,
          })}\n\n` +
            `event: completion\ndata: ${JSON.stringify({
              notification: {
                displayText: 'ignored',
                modelText:
                  '<task-notification><task-id>x</task-id><status>completed</status><summary>x</summary><result>ok</result></task-notification>',
                taskId: 'x',
                status: 'completed',
                kind: 'agent',
              },
            })}\n\n`,
        );
      });

      const a = makeFakeBridge({ defaultMode: 'yolo' });
      const launcherA = createSubSessionLauncher({
        getBridge: () => a.bridge,
        boundWorkspace: WS,
        isTrusted: () => true,
        readDaemonLinks: () => [
          {
            name: 'devbox',
            url,
            secret: 'good-secret',
            createdAt: '',
          },
        ],
      });
      await launcherA.launch({
        prompt: '   ',
        name,
        completion: 'sent',
        daemon: 'devbox',
        workspace: WS_B,
        workspaceGeneration: binding.workspaceGeneration,
        callerSessionId: 'caller',
      });
      await vi.waitFor(() => expect(a.notifications).toHaveLength(1));
      launcherA.stop();
      return a.notifications[0]!.notification;
    };

    expect(await runLinkedCase('Remote [CI] Check')).toEqual(
      expect.objectContaining({
        label: 'Remote [CI] Check',
        displayText:
          'Sub-session [Remote \\[CI\\] Check (12345678)](qwen-remote-session://devbox/12345678-aaaa-bbbb-cccc-1234567890ab?workspace=ws-b&generation=gen-1) on daemon "devbox": completed.',
      }),
    );
    const blank = await runLinkedCase('   ');
    expect(blank).not.toHaveProperty('label');
    expect(blank.displayText).toBe(
      'Sub-session [12345678](qwen-remote-session://devbox/12345678-aaaa-bbbb-cccc-1234567890ab?workspace=ws-b&generation=gen-1) on daemon "devbox": completed.',
    );
  });

  it('prefers the linked daemon remote notification label over the follow-up prompt on linked follow-ups', async () => {
    const childId = '12345678-aaaa-bbbb-cccc-1234567890ab';
    const binding = {
      workspaceId: 'ws-b',
      workspaceCwd: WS_B,
      workspaceGeneration: 'gen-1',
    };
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
          taskId: `${childId}:67190e06-3013-4684-9879-c206491656bd`,
        })}\n\n` +
          `event: completion\ndata: ${JSON.stringify({
            notification: {
              label: 'PR 4 · 远端子会话标题',
              modelText:
                '<task-notification><task-id>x</task-id><status>completed</status><summary>s</summary><result>ok</result></task-notification>',
              status: 'completed',
            },
          })}\n\n` +
          `event: settled\ndata: ${JSON.stringify({ status: 'completed' })}\n\n`,
      );
    });

    const a = makeFakeBridge({ defaultMode: 'yolo' });
    const launcherA = createSubSessionLauncher({
      getBridge: () => a.bridge,
      boundWorkspace: WS,
      isTrusted: () => true,
      readDaemonLinks: () => [
        {
          name: 'devbox',
          url,
          secret: 'good-secret',
          createdAt: '',
        },
      ],
    });
    await launcherA.launch({
      sessionId: childId,
      prompt: '请直接推送分支并汇报结果，不要把这段跟进提示当作标题',
      completion: 'sent',
      daemon: 'devbox',
      workspace: WS_B,
      workspaceGeneration: binding.workspaceGeneration,
      callerSessionId: 'caller',
    });
    await vi.waitFor(() => expect(a.notifications).toHaveLength(1));
    expect(a.notifications[0]!.notification).toMatchObject({
      displayText: `Sub-session [PR 4 · 远端子会话标题 (12345678)](qwen-remote-session://devbox/${childId}?workspace=ws-b&generation=gen-1) on daemon "devbox": completed.`,
      label: 'PR 4 · 远端子会话标题',
    });
    launcherA.stop();
  });

  it('keeps prompt-derived child titles out of persisted task registry files on follow-ups', async () => {
    const root = fs.mkdtempSync(path.join(tmpdir(), 'ss-title-privacy-'));
    tempDirs.push(root);
    const childId = '03a290c7-95ac-47de-a19d-c3b6d89cb2d9';
    const promptDerivedTitle =
      'SECRET_TOKEN_ABC123_confidential_prefix_for_prompt_derivation_tail_more';
    const expectedTitle = `${promptDerivedTitle.slice(0, 59)}…`;
    const fake = makeFakeBridge({
      defaultMode: 'yolo',
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const workspaceId = createFileSubSessionTaskRegistry({
      runtimeBaseDir: root,
      workspaceCwd: WS,
    }).workspaceId;
    const registryDirPath = path.join(
      root,
      'serve',
      'sub-session-tasks',
      workspaceId,
    );
    // Stamp 'auto' source via updateSessionMetadata like the real launcher does.
    await fake.bridge.updateSessionMetadata(childId, {
      displayName: promptDerivedTitle,
      titleSource: 'auto',
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
      runtimeBaseDir: root,
    });
    try {
      await launcher.launch({
        callerSessionId: 'parent-1',
        sessionId: childId,
        prompt: 'follow-up with prompt-derived title',
        completion: 'sent',
      });
      expect(launcher.listOutgoing('parent-1')[0]?.label).toBe(expectedTitle);
      await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
      expect(fake.notifications[0]!.notification.displayText).toContain(
        expectedTitle.replace(/_/g, '\\_'),
      );

      await launcher.launch({
        callerSessionId: 'parent-1',
        sessionId: childId,
        prompt: 'first-turn follow-up',
        completion: 'first-turn',
      });

      const files = fs.readdirSync(registryDirPath);
      expect(files.length).toBeGreaterThan(0);
      const diskText = files
        .map((file) =>
          fs.readFileSync(path.join(registryDirPath, file), 'utf8'),
        )
        .join('\n');
      expect(diskText).not.toContain('SECRET_TOKEN_ABC123');
      const parsed = JSON.parse(
        fs.readFileSync(path.join(registryDirPath, files[0]!), 'utf8'),
      ) as { tasks?: Array<{ label: string }> };
      expect(parsed.tasks).toHaveLength(2);
      for (const task of parsed.tasks!) {
        expect(task.label).toBe('03a290c7');
      }

      // A manual title is not prompt text: it is safe and useful to persist as label.
      fake.bridge.updateSessionMetadata(childId, {
        displayName: 'Manual Title Persisted',
        titleSource: 'manual',
      });
      await launcher.launch({
        callerSessionId: 'parent-1',
        sessionId: childId,
        prompt: 'another follow-up',
        completion: 'sent',
      });
      await launcher.launch({
        callerSessionId: 'parent-1',
        sessionId: childId,
        prompt: 'manual title first-turn follow-up',
        completion: 'first-turn',
      });
      await vi.waitFor(() => expect(fake.notifications).toHaveLength(2));
      const afterManual = fs
        .readdirSync(registryDirPath)
        .map((f) =>
          JSON.parse(fs.readFileSync(path.join(registryDirPath, f), 'utf8')),
        )
        .find((r) => (r.tasks ?? []).length === 4) as
        | { tasks: Array<{ label: string }> }
        | undefined;
      expect(afterManual?.tasks.map((t) => t.label).sort()).toEqual(
        [
          '03a290c7',
          '03a290c7',
          'Manual Title Persisted',
          'Manual Title Persisted',
        ].sort(),
      );
    } finally {
      launcher.stop();
    }
  });

  it('falls back to the short id for person /send replies to an untitled target', async () => {
    const fake = makeFakeBridge({
      resumable: ['kid'],
      restoredCallerParents: { kid: 'parent-1' },
      titles: {},
      events: (pid) => [chunk('reply'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      sessionId: 'kid',
      prompt: 'please check the CI status',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      displayText:
        'Session [kid](qwen-session://kid?workspace=%2Ftmp%2Fws) replied (completed).',
      label: 'ws · kid',
    });
    expect(fake.notifications[0]!.notification.displayText).not.toContain(
      'please check',
    );
    launcher.stop();
  });

  it('escapes underscores and ampersands so Web Shell renders literal titles', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      notifySentCompletion: true,
    });
    const launched = await launcher.launch({
      callerSessionId: 'parent-1',
      prompt: 'audit',
      name: 'PR _urgent_ &amp; <fix>',
      completion: 'sent',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification.displayText).toBe(
      `Sub-session [PR \\_urgent\\_ \\&amp; \\<fix\\> (${launched.sessionId.slice(0, 8)})](qwen-session://${launched.sessionId}) completed.`,
    );
    expect(fake.notifications[0]!.notification.label).toBe(
      'PR _urgent_ &amp; <fix>',
    );
    launcher.stop();
  });

  it('does not show prompt-derived auto titles from fresh /send spawns in the reply link', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('reply'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const promptText = 'SECRET_TOKEN_9f8e7d6c_do_not_echo_as_target_title';
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      prompt: promptText,
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification).toMatchObject({
      displayText:
        'Session [sub-1](qwen-session://sub-1?workspace=%2Ftmp%2Fws) replied (completed).',
      label: 'ws · sub-1',
    });
    expect(fake.notifications[0]!.notification.displayText).not.toContain(
      'SECRET_TOKEN',
    );
    launcher.stop();
  });

  it('keeps a known manual title when /send target becomes unreadable before completion', async () => {
    const childId = '12345678-0000-1111-2222-333333333333';
    const titles: Record<string, string> = { [childId]: 'Audit reports' };
    let releaseTurn!: () => void;
    const waitTurn = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const fake = makeFakeBridge({
      titles,
      resumable: [childId],
      restoredCallerParents: { [childId]: 'parent-1' },
      events: (pid) => [chunk('reply'), turnComplete(pid)],
      beforeQueuedDispatch: () => waitTurn,
    });
    fake.bridge.updateSessionMetadata(childId, {
      displayName: 'Audit reports',
      titleSource: 'manual',
    });
    const origSummary = fake.bridge.getSessionSummary.bind(fake.bridge);
    let unreadable = false;
    vi.spyOn(fake.bridge, 'getSessionSummary').mockImplementation(
      (id: string) => {
        if (id === childId && unreadable) {
          throw new SessionNotFoundError(id);
        }
        return origSummary(id);
      },
    );
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      sessionId: childId,
      prompt: 'check reports',
    });
    unreadable = true;
    releaseTurn();
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    expect(fake.notifications[0]!.notification.label).toBe(
      'ws · Audit reports',
    );
    expect(fake.notifications[0]!.notification.displayText).toContain(
      '[Audit reports (12345678)]',
    );
    launcher.stop();
  });
});
