/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createFileSubSessionTaskRegistry,
  MAX_PERSISTED_SUB_SESSION_NOTIFICATIONS,
  MAX_PERSISTED_SUB_SESSION_TASKS,
  type PersistedSubSessionNotification,
  type PersistedSubSessionTask,
} from './sub-session-task-registry.js';

const WS = '/tmp/registry-ws';

function makeTask(
  overrides: Partial<PersistedSubSessionTask> = {},
): PersistedSubSessionTask {
  return {
    id: 'sub-1',
    sessionId: 'sub-1',
    workspaceCwd: WS,
    label: 'research it',
    status: 'running',
    startTime: 1_000,
    byPerson: false,
    waitingForInput: false,
    recordId: 'record-1',
    ownerInstanceId: 'old-instance',
    ...overrides,
  };
}

function makePending(
  task: PersistedSubSessionTask,
  overrides: Partial<PersistedSubSessionNotification> = {},
): PersistedSubSessionNotification {
  return {
    recordId: task.recordId,
    taskId: task.id,
    target: {
      sessionId: task.sessionId,
      workspaceCwd: task.workspaceCwd,
      ...(task.daemonLink !== undefined ? { daemonLink: task.daemonLink } : {}),
      ...(task.workspaceId !== undefined
        ? { workspaceId: task.workspaceId }
        : {}),
      ...(task.workspaceGeneration !== undefined
        ? { workspaceGeneration: task.workspaceGeneration }
        : {}),
    },
    notification: {
      displayText: `Sub-session ${task.sessionId} completed.`,
      modelText:
        `<task-notification><task-id>${task.id}</task-id>` +
        '<status>completed</status><result>done</result></task-notification>',
      taskId: task.id,
      status: 'completed',
      kind: 'agent',
    },
    createdAt: 2_000,
    ...overrides,
  };
}

function parentFileName(parentSessionId: string): string {
  return `${createHash('sha256').update(parentSessionId).digest('hex')}.json`;
}

describe('FileSubSessionTaskRegistry', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'ss-task-registry-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function registry(
    overrides: Partial<
      Parameters<typeof createFileSubSessionTaskRegistry>[0]
    > = {},
  ) {
    const warnings: string[] = [];
    const instance = createFileSubSessionTaskRegistry({
      runtimeBaseDir: root,
      workspaceCwd: WS,
      onWarning: (message) => warnings.push(message),
      ...overrides,
    });
    return { registry: instance, warnings };
  }

  function fileFor(
    instance: ReturnType<typeof createFileSubSessionTaskRegistry>,
    parentSessionId: string,
  ): string {
    return path.join(
      root,
      'serve',
      'sub-session-tasks',
      instance.workspaceId,
      parentFileName(parentSessionId),
    );
  }

  it('preserves the Managed target on the task and the pending notification after restart', () => {
    const managed = {
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha',
      managedTurnId: 'mt_1',
    };
    const task = makeTask({
      ...managed,
      id: 'ms_1:mt_1',
      sessionId: 'ms_1',
      workspaceCwd: 'managed:ws_alpha',
      workspaceId: 'ws_alpha',
      status: 'completed',
      endTime: 2000,
    });
    const pending = makePending(task);
    Object.assign(pending.target, managed);
    registry().registry.recordSettled('parent-1', [task], pending);
    const loaded = registry().registry.loadParent('parent-1');
    expect(loaded.tasks).toEqual([task]);
    expect(loaded.pendingNotifications).toEqual([pending]);
  });

  it('round-trips tasks and pending notifications in a private, workspace-scoped file', () => {
    const first = registry({ instanceId: 'instance-1' });
    const running = makeTask({ id: 'sub-1', recordId: 'record-1' });
    first.registry.saveTasks('parent-1', [running]);
    const completed = makeTask({
      id: 'sub-1',
      recordId: 'record-1',
      status: 'completed',
      endTime: 2_000,
      ownerInstanceId: 'instance-1',
    });
    const pending = makePending(completed, { createdAt: 2_000 });
    first.registry.recordSettled('parent-1', [completed], pending);

    const file = fileFor(first.registry, 'parent-1');
    const stat = fs.statSync(file);
    expect(stat.mode & 0o777).toBe(0o600);
    const workspaceDirStat = fs.statSync(path.dirname(file));
    expect(workspaceDirStat.mode & 0o777).toBe(0o700);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(onDisk).toMatchObject({
      version: 1,
      workspaceId: first.registry.workspaceId,
      workspaceCwd: WS,
      parentSessionId: 'parent-1',
    });

    const second = registry({ instanceId: 'instance-2' });
    const loaded = second.registry.loadParent('parent-1');
    expect(loaded.tasks).toEqual([completed]);
    expect(loaded.pendingNotifications).toEqual([pending]);
    expect(second.registry.loadParent('parent-2')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });

    const otherWorkspace = registry({
      instanceId: 'instance-3',
      workspaceCwd: '/tmp/other-ws',
    });
    expect(otherWorkspace.registry.loadParent('parent-1')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });
  });

  it('marks old running rows interrupted, preserves known outcomes, and isolates generations', () => {
    const old = registry({ instanceId: 'generation-1' });
    old.registry.recordSettled('parent-1', [
      makeTask({
        id: 'running',
        sessionId: 'running',
        recordId: 'r-running',
        waitingForInput: true,
      }),
      makeTask({
        id: 'failed',
        sessionId: 'failed',
        recordId: 'r-failed',
        status: 'failed',
        endTime: 1_500,
        lostContact: true,
      }),
      makeTask({
        id: 'done',
        sessionId: 'done',
        recordId: 'r-done',
        status: 'completed',
        endTime: 1_400,
      }),
      makeTask({
        id: 'stopped',
        sessionId: 'stopped',
        recordId: 'r-stopped',
        status: 'cancelled',
        endTime: 1_600,
      }),
    ]);

    const current = registry({ instanceId: 'generation-2' });
    const live = makeTask({
      id: 'live',
      sessionId: 'live',
      recordId: 'r-live',
      ownerInstanceId: 'generation-2',
      status: 'running',
    });
    current.registry.saveTasks('parent-1', [
      ...current.registry.loadParent('parent-1').tasks,
      live,
    ]);
    const currentLoaded = current.registry.loadParent('parent-1');
    expect(currentLoaded.tasks.find((task) => task.id === 'live')?.status).toBe(
      'running',
    );
    expect(
      currentLoaded.tasks.find((task) => task.id === 'running'),
    ).toMatchObject({
      status: 'interrupted',
      waitingForInput: false,
      endTime: expect.any(Number),
    });

    const restarted = registry({ instanceId: 'generation-3' });
    const loaded = restarted.registry.loadParent('parent-1');
    expect(loaded.tasks.map((task) => [task.id, task.status])).toEqual([
      ['running', 'interrupted'],
      ['failed', 'failed'],
      ['done', 'completed'],
      ['stopped', 'cancelled'],
      ['live', 'interrupted'],
    ]);
    expect(loaded.tasks.find((task) => task.id === 'failed')?.lostContact).toBe(
      true,
    );
    expect(loaded.tasks.find((task) => task.id === 'running')?.endTime).toEqual(
      expect.any(Number),
    );
  });

  it('derives a completed status when a pending notification outlived its running row', () => {
    const old = registry({ instanceId: 'generation-1' });
    const task = makeTask({
      id: 'sub-1',
      recordId: 'record-1',
      status: 'running',
    });
    const pending = makePending(
      makeTask({
        id: 'sub-1',
        recordId: 'record-1',
        status: 'completed',
      }),
      { createdAt: 9_999 },
    );
    old.registry.saveTasks('parent-1', [task]);
    // Simulate the crash window: pending notification persisted while the row
    // still says running.
    const file = fileFor(old.registry, 'parent-1');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    raw['pendingNotifications'] = [pending];
    fs.writeFileSync(file, JSON.stringify(raw));

    const restarted = registry({ instanceId: 'generation-2' });
    const loaded = restarted.registry.loadParent('parent-1');
    expect(loaded.tasks[0]).toMatchObject({
      status: 'completed',
      endTime: 9_999,
      waitingForInput: false,
    });
    expect(loaded.pendingNotifications).toEqual([pending]);
  });

  it('keeps duplicate task ids for different targets isolated and acknowledges one outbox entry', () => {
    const first = registry({ instanceId: 'instance-1' });
    const taskA = makeTask({
      id: 'same-id',
      sessionId: 'session-a',
      workspaceCwd: '/tmp/a',
      recordId: 'record-a',
      status: 'completed',
      endTime: 2_000,
    });
    const taskB = makeTask({
      id: 'same-id',
      sessionId: 'session-b',
      workspaceCwd: '/tmp/b',
      daemonLink: 'remote',
      workspaceId: 'ws-b',
      workspaceGeneration: 'gen-b',
      recordId: 'record-b',
      status: 'completed',
      endTime: 2_100,
    });
    const pendingA = makePending(taskA);
    const pendingB = makePending(taskB);
    first.registry.recordSettled('parent-1', [taskA, taskB], pendingA);
    first.registry.recordPendingNotification('parent-1', pendingB);

    expect(
      first.registry.acknowledgePendingNotification(
        'parent-1',
        'record-a',
        'wrong-id',
      ),
    ).toBe(false);
    expect(
      first.registry.acknowledgePendingNotification(
        'parent-1',
        'record-a',
        'same-id',
      ),
    ).toBe(true);
    expect(
      first.registry.hasPendingNotification('parent-1', 'record-a', 'same-id'),
    ).toBe(false);
    expect(
      first.registry.hasPendingNotification('parent-1', 'record-b', 'same-id'),
    ).toBe(true);

    const loaded = registry({ instanceId: 'instance-2' }).registry.loadParent(
      'parent-1',
    );
    expect(loaded.tasks.map((task) => [task.recordId, task.sessionId])).toEqual(
      [
        ['record-a', 'session-a'],
        ['record-b', 'session-b'],
      ],
    );
    expect(loaded.pendingNotifications).toEqual([pendingB]);
  });

  it('ignores corrupt, oversized, symlinked and identity-mismatched files without throwing', () => {
    const writer = registry({ instanceId: 'instance-1' });
    const file = fileFor(writer.registry, 'parent-1');
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    fs.writeFileSync(file, '{not json');
    const corrupt = registry({ instanceId: 'instance-2' });
    expect(corrupt.registry.loadParent('parent-1')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });
    expect(corrupt.warnings.some((line) => line.includes('corrupt'))).toBe(
      true,
    );

    const valid = makeTask({
      recordId: 'record-1',
      status: 'completed',
      endTime: 2_000,
    });
    corrupt.registry.saveTasks('parent-1', [valid]);
    expect(
      registry({ instanceId: 'instance-3' }).registry.loadParent('parent-1')
        .tasks,
    ).toEqual([valid]);

    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    const wrongWorkspace = registry({
      instanceId: 'instance-4',
      workspaceCwd: '/tmp/other-ws',
    });
    // Even if a file is copied into another workspace's path, its stored
    // workspace identity rejects it.
    const foreignDir = path.join(
      root,
      'serve',
      'sub-session-tasks',
      wrongWorkspace.registry.workspaceId,
    );
    fs.mkdirSync(foreignDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(foreignDir, parentFileName('parent-1')),
      JSON.stringify(raw),
    );
    expect(wrongWorkspace.registry.loadParent('parent-1')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });

    fs.rmSync(file);
    const target = path.join(dir, 'target.json');
    fs.writeFileSync(target, JSON.stringify(raw));
    fs.symlinkSync(target, file);
    const linked = registry({ instanceId: 'instance-5' });
    expect(linked.registry.loadParent('parent-1')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);

    fs.rmSync(file);
    fs.writeFileSync(file, 'x'.repeat(2_000));
    const oversized = registry({
      instanceId: 'instance-6',
      maxFileBytes: 1_000,
    });
    expect(oversized.registry.loadParent('parent-1')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });
    expect(oversized.warnings.some((line) => line.includes('oversized'))).toBe(
      true,
    );
  });

  it('rejects a valid-shaped parent file whose stored parent id differs from its filename', () => {
    const writer = registry({ instanceId: 'instance-1' });
    writer.registry.saveTasks('parent-1', [
      makeTask({ recordId: 'record-1', status: 'completed', endTime: 2_000 }),
    ]);
    const file = fileFor(writer.registry, 'parent-1');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    raw['parentSessionId'] = 'parent-2';
    fs.writeFileSync(file, JSON.stringify(raw));

    const restarted = registry({ instanceId: 'instance-2' });
    expect(restarted.registry.loadParent('parent-1')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });
    expect(restarted.registry.loadParent('parent-2')).toEqual({
      tasks: [],
      pendingNotifications: [],
    });
    expect(
      restarted.warnings.some((line) => line.includes('invalid sub-session')),
    ).toBe(true);
  });

  it('drops a pending notification whose target does not match its task and marks the row interrupted', () => {
    const writer = registry({ instanceId: 'instance-1' });
    const task = makeTask({
      id: 'sub-1',
      recordId: 'record-1',
      status: 'running',
      sessionId: 'session-a',
      workspaceCwd: '/tmp/a',
    });
    const pending = makePending(task, {
      target: { sessionId: 'session-b', workspaceCwd: '/tmp/b' },
    });
    writer.registry.saveTasks('parent-1', [task]);
    const file = fileFor(writer.registry, 'parent-1');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    raw['pendingNotifications'] = [pending];
    fs.writeFileSync(file, JSON.stringify(raw));

    const restarted = registry({ instanceId: 'instance-2' });
    const loaded = restarted.registry.loadParent('parent-1');
    expect(loaded.tasks[0]?.status).toBe('interrupted');
    expect(loaded.pendingNotifications).toEqual([]);
  });

  it('bounds tasks, pending notifications, and serialized file size', () => {
    const bounded = registry({
      instanceId: 'instance-1',
      maxTasks: 3,
      maxPendingNotifications: 2,
      maxFileBytes: 4_096,
    });
    const tasks = Array.from({ length: 6 }, (_, index) =>
      makeTask({
        id: `sub-${index}`,
        sessionId: `sub-${index}`,
        recordId: `record-${index}`,
        status: index === 5 ? 'running' : 'completed',
        startTime: 1_000 + index,
        ...(index === 5 ? {} : { endTime: 1_100 + index }),
      }),
    );
    bounded.registry.saveTasks('parent-1', tasks);
    const kept = bounded.registry.loadParent('parent-1').tasks;
    expect(kept).toHaveLength(3);
    expect(kept.map((task) => task.id)).toEqual(['sub-3', 'sub-4', 'sub-5']);
    expect(kept.find((task) => task.id === 'sub-5')?.status).toBe('running');

    for (
      let index = 0;
      index < MAX_PERSISTED_SUB_SESSION_NOTIFICATIONS + 1;
      index++
    ) {
      const task = makeTask({
        id: `notify-${index}`,
        sessionId: `notify-${index}`,
        recordId: `notify-${index}`,
        status: 'completed',
        endTime: 3_000 + index,
      });
      bounded.registry.recordPendingNotification(
        'parent-2',
        makePending(task, { createdAt: 3_000 + index }),
      );
    }
    const pending =
      bounded.registry.loadParent('parent-2').pendingNotifications;
    expect(pending).toHaveLength(2);
    expect(pending.map((entry) => entry.taskId)).toEqual([
      `notify-${MAX_PERSISTED_SUB_SESSION_NOTIFICATIONS - 1}`,
      `notify-${MAX_PERSISTED_SUB_SESSION_NOTIFICATIONS}`,
    ]);

    const defaultBounded = registry({ instanceId: 'instance-2' });
    const manyTasks = Array.from(
      { length: MAX_PERSISTED_SUB_SESSION_TASKS + 5 },
      (_, index) =>
        makeTask({
          id: `mass-${index}`,
          sessionId: `mass-${index}`,
          recordId: `mass-${index}`,
          status: 'completed',
          startTime: 1_000 + index,
          endTime: 2_000 + index,
        }),
    );
    defaultBounded.registry.saveTasks('parent-3', manyTasks);
    expect(defaultBounded.registry.loadParent('parent-3').tasks).toHaveLength(
      MAX_PERSISTED_SUB_SESSION_TASKS,
    );

    const largePending = makePending(
      makeTask({
        id: 'huge',
        sessionId: 'huge',
        recordId: 'huge',
        status: 'completed',
        endTime: 4_000,
      }),
      {
        notification: {
          displayText: 'done',
          modelText: 'x'.repeat(3_000),
          taskId: 'huge',
          status: 'completed',
          kind: 'agent',
        },
        createdAt: 4_000,
      },
    );
    bounded.registry.recordPendingNotification('parent-4', largePending);
    const bigFile = fileFor(bounded.registry, 'parent-4');
    const size = fs.statSync(bigFile).size;
    expect(size).toBeLessThanOrEqual(4_096);
    expect(() => JSON.parse(fs.readFileSync(bigFile, 'utf8'))).not.toThrow();
    expect(
      bounded.registry.loadParent('parent-4').pendingNotifications.length,
    ).toBeLessThanOrEqual(2);
  });

  it('recovers only validated parent files and ignores temp or mismatched filenames', () => {
    const writer = registry({ instanceId: 'instance-1' });
    const task = makeTask({
      id: 'sub-1',
      recordId: 'record-1',
      status: 'running',
      ownerInstanceId: 'instance-1',
    });
    writer.registry.saveTasks('parent-1', [task]);
    const pending = makePending(
      makeTask({
        id: 'sub-1',
        recordId: 'record-1',
        status: 'completed',
        endTime: 5_000,
        ownerInstanceId: 'instance-1',
      }),
      { createdAt: 5_000 },
    );
    writer.registry.recordPendingNotification('parent-1', pending);
    const validFile = fileFor(writer.registry, 'parent-1');
    const raw = fs.readFileSync(validFile, 'utf8');
    const dir = path.dirname(validFile);
    fs.writeFileSync(path.join(dir, `${'a'.repeat(64)}.json`), raw);
    fs.writeFileSync(path.join(dir, `${'b'.repeat(64)}.json`), '{broken');
    fs.writeFileSync(
      path.join(dir, `${parentFileName('parent-1')}.123.tmp`),
      raw,
    );

    const restarted = registry({ instanceId: 'instance-2' });
    const recovered = restarted.registry.recoverWorkspace();
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.parentSessionId).toBe('parent-1');
    expect(recovered[0]?.pending).toEqual(pending);
    expect(restarted.registry.loadParent('parent-1').tasks[0]?.status).toBe(
      'completed',
    );
    expect(
      restarted.warnings.some((line) =>
        line.includes('mismatched parent identity'),
      ),
    ).toBe(true);
    expect(restarted.warnings.some((line) => line.includes('corrupt'))).toBe(
      true,
    );
  });

  it('strips unknown fields so raw prompts or extra payloads never reach disk', () => {
    const writer = registry({ instanceId: 'instance-1' });
    const taskWithExtra = {
      ...makeTask({
        id: 'sub-1',
        recordId: 'record-1',
        status: 'completed',
        endTime: 2_000,
      }),
      prompt: 'RAW-PROMPT-MUST-NOT-PERSIST',
      result: 'RAW-RESULT-MUST-NOT-PERSIST',
    } as PersistedSubSessionTask;
    const pendingWithExtra = makePending(taskWithExtra);
    (pendingWithExtra.notification as unknown as Record<string, unknown>)[
      'prompt'
    ] = 'RAW-NOTIFICATION-PROMPT';
    writer.registry.recordSettled(
      'parent-1',
      [taskWithExtra],
      pendingWithExtra,
    );
    const text = fs.readFileSync(fileFor(writer.registry, 'parent-1'), 'utf8');
    expect(text).not.toContain('RAW-PROMPT-MUST-NOT-PERSIST');
    expect(text).not.toContain('RAW-RESULT-MUST-NOT-PERSIST');
    expect(text).not.toContain('RAW-NOTIFICATION-PROMPT');
    expect(text).not.toContain('"prompt"');
    expect(text).not.toContain('"result"');
  });
});
