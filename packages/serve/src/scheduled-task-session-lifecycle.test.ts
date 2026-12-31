/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DurableCronTask } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getCronFilePath,
  readCronTasks,
  updateCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  disableTasksForSessions,
  enableTasksForSessions,
  removeTasksForSessions,
} from './scheduled-task-session-lifecycle.js';
import {
  appendScheduledTaskWebhookDelivery,
  createWebhookDeliveryRecord,
  getScheduledTaskWebhookRecord,
  listScheduledTaskWebhookDeliveryRecords,
  upsertScheduledTaskWebhookRecord,
} from './scheduled-task-webhooks.js';
function task(over: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 't',
    cron: '0 9 * * *',
    prompt: 'p',
    recurring: true,
    createdAt: 1_700_000_000_000,
    lastFiredAt: null,
    ...over,
  };
}
describe('scheduled-task session lifecycle', () => {
  let scratch: string;
  let workspace: string;
  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-lifecycle-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    Storage.setRuntimeBaseDir(scratch);
  });
  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fsp.rm(scratch, { recursive: true, force: true });
  });
  const seed = (tasks: DurableCronTask[]) =>
    updateCronTasks(workspace, () => tasks);
  const byId = async () =>
    Object.fromEntries((await readCronTasks(workspace)).map((t) => [t.id, t]));
  it('disables only tasks bound to the given sessions', async () => {
    await seed([
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c' }), // unbound
    ]);
    await disableTasksForSessions(workspace, ['sess-1']);
    const tasks = await byId();
    expect(tasks['a']!.enabled).toBe(false);
    expect(tasks['a']!.disabledByArchive).toBe(true); // marked for unarchive
    expect(tasks['b']!.enabled).toBeUndefined(); // other session — untouched
    expect(tasks['c']!.enabled).toBeUndefined(); // unbound — untouched
  });
  it('re-enables archive-disabled tasks (clears flag, resets recurring anchor)', async () => {
    await seed([
      task({
        id: 'a',
        sessionId: 'sess-1',
        enabled: false,
        disabledByArchive: true,
        recurring: true,
        lastFiredAt: 1000,
      }),
      task({
        id: 'b',
        sessionId: 'sess-1',
        enabled: false,
        disabledByArchive: true,
        recurring: false,
        lastFiredAt: 1000,
      }),
    ]);
    const now = 1_700_000_123_456;
    await enableTasksForSessions(workspace, ['sess-1'], now);
    const tasks = await byId();
    expect(tasks['a']!.enabled).toBe(true);
    expect(tasks['a']!.disabledByArchive).toBeUndefined(); // flag cleared
    expect(tasks['a']!.lastFiredAt).toBe(now - (now % 60_000)); // resumed from now
    expect(tasks['b']!.enabled).toBe(true);
    // A one-shot's anchor is createdAt — re-seat it too, or unarchive fires it as
    // a missed slot and deletes it.
    expect(tasks['b']!.createdAt).toBe(now);
    expect(tasks['b']!.lastFiredAt).toBe(now - (now % 60_000));
  });
  it('leaves a user-disabled task disabled across an unarchive (no flag)', async () => {
    // Task the user disabled themselves — enabled:false but NOT disabledByArchive.
    await seed([
      task({ id: 'a', sessionId: 'sess-1', enabled: false, recurring: true }),
    ]);
    await enableTasksForSessions(workspace, ['sess-1'], 1_700_000_123_456);
    expect((await byId())['a']!.enabled).toBe(false); // stays disabled
  });
  it('removes only tasks bound to the given sessions', async () => {
    await seed([
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-2' }),
      task({ id: 'c' }), // unbound
    ]);
    await removeTasksForSessions(workspace, ['sess-1']);
    expect(Object.keys(await byId()).sort()).toEqual(['b', 'c']);
  });
  it('removes a bound task when session deletion is the first access after upgrade', async () => {
    const dir = new Storage(workspace).getProjectTempDir();
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'scheduled_tasks.json'),
      JSON.stringify([task({ sessionId: 'sess-1' }), task({ id: 'keep' })]),
    );
    await removeTasksForSessions(workspace, ['sess-1']);
    expect(Object.keys(await byId())).toEqual(['keep']);
  });

  it('cleans webhook config and deliveries for removed session tasks without touching another session', async () => {
    await seed([
      task({ id: 'shared', sessionId: 'sess-1' }),
      task({ id: 'shared', sessionId: 'sess-2' }),
    ]);
    await upsertScheduledTaskWebhookRecord(workspace, {
      taskId: 'shared',
      sessionId: 'sess-1',
      enabled: true,
      authMode: 'bearer',
    });
    await upsertScheduledTaskWebhookRecord(workspace, {
      taskId: 'shared',
      sessionId: 'sess-2',
      enabled: true,
      authMode: 'bearer',
    });
    await appendScheduledTaskWebhookDelivery(
      workspace,
      'shared',
      'sess-1',
      createWebhookDeliveryRecord({
        eventType: 'release',
        matched: true,
        status: 'triggered',
        payloadPreview: '{}',
      }),
    );
    await appendScheduledTaskWebhookDelivery(
      workspace,
      'shared',
      'sess-2',
      createWebhookDeliveryRecord({
        eventType: 'release',
        matched: true,
        status: 'triggered',
        payloadPreview: '{}',
      }),
    );
    await removeTasksForSessions(workspace, ['sess-1']);
    expect(
      await getScheduledTaskWebhookRecord(workspace, 'shared', 'sess-1'),
    ).toBeUndefined();
    expect(
      await listScheduledTaskWebhookDeliveryRecords(
        workspace,
        'shared',
        'sess-1',
      ),
    ).toEqual({ deliveries: [], total: 0 });
    expect(
      await getScheduledTaskWebhookRecord(workspace, 'shared', 'sess-2'),
    ).toBeDefined();
    expect(
      (
        await listScheduledTaskWebhookDeliveryRecords(
          workspace,
          'shared',
          'sess-2',
        )
      ).total,
    ).toBe(1);
  });
  it('advances owner deletion generations only for removed tasks', async () => {
    await seed([
      task({ id: 'a', sessionId: 'sess-1' }),
      task({ id: 'b', sessionId: 'sess-1', recurring: false }),
      task({ id: 'c', sessionId: 'sess-2' }),
    ]);
    await removeTasksForSessions(workspace, ['sess-1']);
    let generations = new Map<string, number>();
    const ownerKey = (id: string) => JSON.stringify(['sess-1', id]);
    await updateCronTasks(workspace, (tasks) => tasks, {
      observeDeletionIds: [ownerKey('a'), ownerKey('b'), ownerKey('c')],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations).toEqual(
      new Map([
        [ownerKey('a'), 1],
        [ownerKey('b'), 2],
        [ownerKey('c'), 0],
      ]),
    );
    expect(Object.keys(await byId())).toEqual(['c']);
  });
  it('does not expose a same-id sibling to a bare deletion tombstone', async () => {
    await seed([
      task({ id: 'shared', sessionId: 'sess-1' }),
      task({ id: 'shared', sessionId: 'sess-2' }),
    ]);
    await removeTasksForSessions(workspace, ['sess-1']);
    let generations = new Map<string, number>();
    const ownerKey = JSON.stringify(['sess-1', 'shared']);
    await updateCronTasks(workspace, (tasks) => tasks, {
      observeDeletionIds: [
        'shared',
        ownerKey,
        'session:sess-1',
        'session:sess-2',
      ],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations).toEqual(
      new Map([
        ['shared', 0],
        [ownerKey, 1],
        ['session:sess-1', 2],
        ['session:sess-2', 0],
      ]),
    );
  });
  it('is a no-op when nothing matches (no write, ordinary sessions untouched)', async () => {
    await seed([task({ id: 'a', sessionId: 'sess-1' })]);
    await disableTasksForSessions(workspace, ['unrelated']);
    await removeTasksForSessions(workspace, ['unrelated']);
    await enableTasksForSessions(workspace, ['unrelated']);
    const tasks = await byId();
    expect(Object.keys(tasks)).toEqual(['a']);
    expect(tasks['a']!.enabled).toBeUndefined();
  });
  it('records session deletion even while its one-shot task is consumed', async () => {
    await seed([]);
    await removeTasksForSessions(workspace, ['sess-1']);
    let generations = new Map<string, number>();
    await updateCronTasks(workspace, (tasks) => tasks, {
      observeDeletionIds: ['session:sess-1', 'session:sess-2'],
      onDeletionGenerations: (observed) => {
        generations = new Map(observed);
      },
    });
    expect(generations).toEqual(
      new Map([
        ['session:sess-1', 1],
        ['session:sess-2', 0],
      ]),
    );
    expect(await readCronTasks(workspace)).toEqual([]);
  });
  it('does not create task storage when deleting an unrelated session', async () => {
    const directory = path.dirname(getCronFilePath(workspace));
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await removeTasksForSessions(workspace, ['unrelated']);
    await expect(fsp.access(directory)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
  it('empty session id list is a no-op', async () => {
    await seed([task({ id: 'a', sessionId: 'sess-1' })]);
    await disableTasksForSessions(workspace, []);
    await removeTasksForSessions(workspace, []);
    await enableTasksForSessions(workspace, []);
    expect(Object.keys(await byId())).toEqual(['a']);
  });
  it('checks the runtime generation at the task-store commit point', async () => {
    await seed([task({ id: 'a', sessionId: 'sess-1' })]);
    const generationClosed = new Error('generation closed');
    await expect(
      disableTasksForSessions(workspace, ['sess-1'], {
        assertCanCommit: () => {
          throw generationClosed;
        },
      }),
    ).rejects.toBe(generationClosed);
    expect((await byId())['a']!.enabled).toBeUndefined();
  });
});
