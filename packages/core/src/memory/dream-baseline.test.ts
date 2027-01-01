/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { Config } from '../config/config.js';
import { MemoryManager } from './manager.js';
import * as planner from './dreamAgentPlanner.js';
import { getAutoMemoryRoot } from './paths.js';
import { prepareDreamBaseline } from './dream-baseline.js';
import { updateProjectMemoryMetadata } from './project-commit.js';
import {
  getTranscriptDir,
  buildConsolidationTaskPrompt,
} from './dreamAgentPlanner.js';

let project: string;
beforeEach(async () => {
  project = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-delta-'));
  Storage.setRuntimeBaseDir(project);
  vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
  await fs.mkdir(getAutoMemoryRoot(project), { recursive: true });
});
afterEach(async () => {
  Storage.setRuntimeBaseDir(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(project, { recursive: true, force: true });
});
function dreamConfig(sessionId: string) {
  return {
    getSessionId: () => sessionId,
    getManagedAutoDreamEnabled: () => true,
    getStructuredMemoryRecallEnabled: () => false,
    getMemoryRecallMode: () => 'legacy',
    getModel: () => 'test',
  } as unknown as Config;
}

function schedule(
  sessionId: string,
  hours: number,
  minSessionsBetweenDreams?: number,
) {
  return new MemoryManager().scheduleDream({
    projectRoot: project,
    sessionId,
    config: dreamConfig(sessionId),
    now: new Date(Date.UTC(2026, 0, 1, hours)),
    minSessionsBetweenDreams,
  });
}

const largeTopic = [
  '---',
  'type: project',
  'name: Build',
  'description: Build notes',
  '---',
  '',
  'x'.repeat(3000),
].join('\n');

function mockPlanner() {
  return vi
    .spyOn(planner, 'planManagedAutoMemoryDreamByAgent')
    .mockResolvedValue({ status: 'completed', filesTouched: [] });
}

it('runs a bounded capacity pass even with an empty delta and keeps pending transcripts for regular Dream', async () => {
  const file = 'large.md';
  await fs.writeFile(path.join(getAutoMemoryRoot(project), file), largeTopic);
  const snapshot = new Map([[file, { content: largeTopic }]]);
  const initial = await prepareDreamBaseline(project, undefined, snapshot, []);
  await initial!.commit(snapshot, new Set());
  const plan = mockPlanner();
  const early = await schedule('first', 0);
  expect(early.status).toBe('scheduled');
  expect((await early.promise)?.status).toBe('completed');
  expect(plan.mock.calls[0]?.[3]?.delta).toEqual({
    changed: [file],
    removed: [],
    transcripts: [],
  });
  expect((await schedule('first', 25)).skippedReason).toBe('same_session');
  expect((await schedule('next', 1)).skippedReason).toBe('min_hours');
  expect((await schedule('next', 25)).skippedReason).toBe('min_sessions');

  const dir = getTranscriptDir(project);
  await fs.mkdir(dir, { recursive: true });
  const pending = 'a'.repeat(32) + '.jsonl';
  await fs.writeFile(path.join(dir, pending), '{}');
  await fs.utimes(path.join(dir, pending), 1, 1);
  const regular = await schedule('next', 25, 1);
  expect((await regular.promise)?.status).toBe('completed');
  expect(plan.mock.calls[1]?.[3]?.delta?.transcripts).toEqual([pending]);
  expect(plan).toHaveBeenCalledTimes(2);
});

it('keeps an unchanged batch eligible when headless writes were denied', async () => {
  await fs.writeFile(
    path.join(getAutoMemoryRoot(project), 'large.md'),
    largeTopic,
  );
  const plan = mockPlanner();
  const config = Object.assign(dreamConfig('read-only'), {
    getPermissionManager: () => ({
      evaluate: async ({ toolName }: { toolName: string }) =>
        ['edit', 'write_file'].includes(toolName) ? 'deny' : 'default',
    }),
  });
  const blocked = await new MemoryManager().scheduleDream({
    projectRoot: project,
    sessionId: 'read-only',
    config,
    now: new Date(Date.UTC(2026, 0, 1)),
  });
  await blocked.promise;
  expect(blocked.status).toBe('skipped');
  expect(plan).not.toHaveBeenCalled();
  const writable = await schedule('writable', 1);
  expect((await writable.promise)?.status).toBe('completed');
});

it('defers overlapping inputs after a partial write without consuming the next batch', async () => {
  const root = getAutoMemoryRoot(project);
  const files = Array.from({ length: 13 }, (_, i) => 'topic-' + i + '.md');
  await Promise.all(
    files.map((file) => fs.writeFile(path.join(root, file), largeTopic)),
  );
  const plan = mockPlanner().mockImplementationOnce(async () => {
    await fs.writeFile(
      path.join(root, files[0]),
      largeTopic.replace('x'.repeat(3000), 'Short.'),
    );
    throw new Error('turn limit');
  });
  const first = await schedule('first', 0);
  expect((await first.promise)?.status).toBe('failed');
  expect((await schedule('restart', 2)).skippedReason).toBe('min_hours');
  const next = await schedule('later', 24);
  expect((await next.promise)?.status).toBe('completed');
  expect(plan.mock.calls[1]?.[3]?.delta?.changed.sort()).toEqual(
    files.slice(1).sort(),
  );
});

it('does not retry a failed capacity batch across restarts until its content changes', async () => {
  const file = path.join(getAutoMemoryRoot(project), 'large.md');
  await fs.writeFile(file, largeTopic);
  const plan = mockPlanner().mockRejectedValueOnce(
    new Error('provider unavailable'),
  );
  const failed = await schedule('first', 0);
  expect((await failed.promise)?.status).toBe('failed');
  expect((await schedule('next', 25)).skippedReason).toBe('min_sessions');
  await fs.writeFile(file, largeTopic.replace('xxx', 'yyy'));
  const changed = await schedule('next', 25);
  expect((await changed.promise)?.status).toBe('completed');
  expect(plan).toHaveBeenCalledTimes(2);
});

it('drops a stale capacity scan if another Dream finished before lock acquisition', async () => {
  await fs.writeFile(
    path.join(getAutoMemoryRoot(project), 'large.md'),
    largeTopic,
  );
  const now = new Date();
  const manager = new MemoryManager(async () => {
    await updateProjectMemoryMetadata(project, now, (meta) => {
      meta.lastDreamAt = now.toISOString();
    });
    return [];
  });
  const task = await manager.scheduleDream({
    projectRoot: project,
    sessionId: 'first',
    config: dreamConfig('first'),
    now,
  });
  expect((await task.promise)?.status).toBe('skipped');
});

it('rechecks the capacity cooldown after an ordinary Dream scans sessions', async () => {
  const now = new Date();
  const plan = mockPlanner();
  const manager = new MemoryManager(async () => {
    await updateProjectMemoryMetadata(project, now, (meta) => {
      meta.lastCapacityDream = {
        fingerprint: 'other-batch',
        sessionId: 'other',
        completedAt: now.toISOString(),
      };
    });
    return ['a'.repeat(32) + '.jsonl'];
  });
  const task = await manager.scheduleDream({
    projectRoot: project,
    sessionId: 'regular',
    config: dreamConfig('regular'),
    minSessionsBetweenDreams: 1,
    now,
  });
  expect(await task.promise).toMatchObject({
    status: 'skipped',
    metadata: { skippedReason: 'min_hours' },
  });
  expect(plan).not.toHaveBeenCalled();
});

it('releases the capacity batch on cancellation', async () => {
  await fs.writeFile(
    path.join(getAutoMemoryRoot(project), 'large.md'),
    largeTopic,
  );
  const manager = new MemoryManager();
  mockPlanner().mockImplementationOnce(async () => {
    manager.cancelTask(task.taskId!);
    throw new Error('cancelled');
  });
  const task = await manager.scheduleDream({
    projectRoot: project,
    sessionId: 'first',
    config: dreamConfig('first'),
  });
  expect((await task.promise)?.status).toBe('cancelled');
  const retry = await schedule('next', 25);
  expect((await retry.promise)?.status).toBe('completed');
});

it('keeps a growth-only batch pending when an ordinary delta covered just one topic', async () => {
  const root = getAutoMemoryRoot(project);
  await fs.mkdir(path.join(root, 'pinned'), { recursive: true });
  await fs.writeFile(path.join(root, 'pinned', 'fixed.md'), largeTopic);
  const short = largeTopic.replace('x'.repeat(3000), 'Short.');
  const snapshot = new Map(
    Array.from(
      { length: 119 },
      (_, i) => [i + '.md', { content: short }] as const,
    ),
  );
  await Promise.all(
    [...snapshot.keys()].map((key) =>
      fs.writeFile(path.join(root, key), short),
    ),
  );
  expect((await schedule('small', 0)).skippedReason).toBe('min_sessions');
  const initial = await prepareDreamBaseline(project, undefined, snapshot, []);
  await initial!.commit(snapshot, new Set());
  const latest = path.join(root, 'latest.md');
  await fs.writeFile(latest, short);
  const next = new Date(Date.now() + 10000);
  await fs.utimes(latest, next, next);
  const plan = mockPlanner();
  const regular = await schedule('regular', 0, 0);
  expect((await regular.promise)?.status).toBe('completed');
  expect(plan.mock.calls[0]?.[3]?.delta?.changed).toEqual(['latest.md']);
  const early = await schedule('next', 25);
  expect((await early.promise)?.status).toBe('completed');
  const paths = plan.mock.calls[1]?.[3]?.delta?.changed;
  expect(paths).toHaveLength(12);
  expect(paths?.[0]).toBe('latest.md');
  expect(paths).not.toContain('pinned/fixed.md');
});

it('recovers the last excluded session across managers despite an old mtime', async () => {
  const dir = getTranscriptDir(project);
  await fs.mkdir(dir, { recursive: true });
  const a = 'a'.repeat(32);
  const b = 'b'.repeat(32);
  for (const id of [a, b]) {
    const file = path.join(dir, id + '.jsonl');
    await fs.writeFile(file, '{}');
    await fs.utimes(file, 1, 1);
  }
  const plan = vi
    .spyOn(planner, 'planManagedAutoMemoryDreamByAgent')
    .mockResolvedValue({ status: 'completed', filesTouched: [] });
  try {
    for (const sessionId of [a, b]) {
      const task = await new MemoryManager().scheduleDream({
        projectRoot: project,
        config: dreamConfig(sessionId),
        sessionId,
        minHoursBetweenDreams: 0,
        minSessionsBetweenDreams: 1,
      });
      expect(task.status).toBe('scheduled');
      expect((await task.promise)?.status).toBe('completed');
    }
    expect(plan.mock.calls[1]?.[3]?.delta?.transcripts).toEqual([a + '.jsonl']);
  } finally {
    plan.mockRestore();
  }
});
it('detects appended sessions, removals and concurrent writes while excluding protected files', async () => {
  const id = 'a'.repeat(32);
  const dir = getTranscriptDir(project);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, id + '.jsonl'), '{}');
  const initial = new Map([
    ['project/a.md', { content: 'a' }],
    ['b.md', { content: 'b' }],
    ['c.md', { content: 'c' }],
  ]);
  const prepare = () => prepareDreamBaseline(project, undefined, initial, [id]);
  const first = await prepare();
  expect(first?.delta).toBeUndefined();
  const after = new Map(initial);
  after.set('b.md', { content: 'ours' });
  after.set('c.md', { content: 'concurrent' });
  await first!.commit(after, new Set(['b.md']));
  initial.clear();
  for (const [key, value] of after) initial.set(key, value);
  initial.delete('project/a.md');
  initial.set('pinned/p.md', { content: 'p' });
  initial.set('archive/a.md', { content: 'old' });
  initial.set('MEMORY.md', { content: 'index' });
  await fs.appendFile(path.join(dir, id + '.jsonl'), '\n{}');
  const next = await prepare();
  expect(next?.delta).toEqual({
    changed: ['c.md'],
    removed: ['project/a.md'],
    transcripts: [id + '.jsonl'],
  });
  const prompt = buildConsolidationTaskPrompt(getAutoMemoryRoot(project), dir, {
    delta: next!.delta,
  });
  expect(prompt).toContain(id + '.jsonl');
  expect(prompt).not.toContain('grep -rn');
  expect(prompt).not.toContain('List the memory directory');
  expect((await prepare())?.delta).toEqual(next?.delta);
  await next!.commit(initial, new Set());
  expect((await prepare())?.delta).toEqual({
    changed: [],
    removed: [],
    transcripts: [],
  });
  await fs.writeFile(
    path.join(path.dirname(getAutoMemoryRoot(project)), 'dream-baseline.json'),
    '{',
  );
  expect((await prepare())?.delta).toBeUndefined();
});
it('preserves prior session fingerprints across rounds and ignores vanished transcripts', async () => {
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const vanished = 'c'.repeat(32);
  const dir = getTranscriptDir(project);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${idA}.jsonl`), '{}');
  await fs.writeFile(path.join(dir, `${idB}.jsonl`), '{}');
  const snapshot = new Map([['project/a.md', { content: 'a' }]]);
  const first = await prepareDreamBaseline(project, undefined, snapshot, [idA]);
  await first!.commit(snapshot, new Set());
  const second = await prepareDreamBaseline(project, undefined, snapshot, [
    idB,
    vanished,
  ]);
  expect(second?.delta).toEqual({
    changed: [],
    removed: [],
    transcripts: [`${idB}.jsonl`],
  });
  await second!.commit(snapshot, new Set());
  const third = await prepareDreamBaseline(project, undefined, snapshot, [
    idA,
    idB,
  ]);
  expect(third?.delta).toEqual({
    changed: [],
    removed: [],
    transcripts: [],
  });
});
