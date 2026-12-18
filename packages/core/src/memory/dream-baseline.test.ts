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
  await fs.rm(project, { recursive: true, force: true });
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
      const config = {
        getSessionId: () => sessionId,
        getManagedAutoDreamEnabled: () => true,
        getStructuredMemoryRecallEnabled: () => false,
        getMemoryRecallMode: () => 'legacy',
        getModel: () => 'test',
      } as unknown as Config;
      const task = await new MemoryManager().scheduleDream({
        projectRoot: project,
        config,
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
