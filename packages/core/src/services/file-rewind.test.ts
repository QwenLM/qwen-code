/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import * as atomic from '../utils/atomicFileWrite.js';
import * as rewind from './file-rewind.js';
import {
  FileHistoryService,
  serializeSnapshot,
  deserializeSnapshots,
} from './fileHistoryService.js';

describe('local file rewind', () => {
  let dir: string;
  let file: string;
  let service: FileHistoryService;
  const original = [
    'light',
    ...Array.from({ length: 12 }, (_, i) => 'line ' + i),
    'Home',
    '',
  ].join('\n');
  const after = original.replace('light', 'dark');
  const other = after.replace('Home', 'Dashboard');
  const create = () =>
    new FileHistoryService('test', true, dir, undefined, undefined, 'edits');
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'local-rewind-'));
    file = join(dir, 'file.txt');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(dir);
    service = create();
    await service.makeSnapshot('first');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function edit(before: string | null, after: string, path = file) {
    if (before !== null) await writeFile(path, before);
    const record = await service.trackEdit(path);
    expect(record).toBeTypeOf('function');
    await writeFile(path, after);
    await record?.(before, after, undefined);
  }

  it('keeps the winning edit rewindable without saving a stale output', async () => {
    await writeFile(file, original);
    const first = await service.trackEdit(file);
    const second = await service.trackEdit(file);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const describeEdit = rewind.describeEdit;
    vi.spyOn(rewind, 'describeEdit').mockImplementationOnce(async (...args) => {
      await gate;
      return describeEdit(...args);
    });
    await writeFile(file, after);
    const pending = first!(original, after, undefined);
    await writeFile(file, other);
    await second!(original, other, undefined);
    const history = join(dir, 'file-history', 'test');
    const files = await readdir(history);
    expect(files).toHaveLength(2);
    resume();
    await pending;
    expect(await readdir(history)).toEqual(files);
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('keeps the first recorded edit when the newer callback finishes last', async () => {
    await writeFile(file, original);
    const first = await service.trackEdit(file);
    const second = await service.trackEdit(file);
    await writeFile(file, after);
    const pending = first!(original, after, undefined);
    const describeEdit = rewind.describeEdit;
    vi.spyOn(rewind, 'describeEdit').mockImplementationOnce(async (...args) => {
      await pending;
      return describeEdit(...args);
    });
    await second!(original, other, undefined);

    expect((await service.getDiffStats('first'))?.filesChanged).toEqual([file]);
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('keeps an in-flight edit rewindable when an older output save fails', async () => {
    await writeFile(file, original);
    const first = await service.trackEdit(file);
    const second = await service.trackEdit(file);
    await writeFile(file, after);
    let pending!: Promise<void>;
    vi.spyOn(atomic, 'atomicWriteFile').mockImplementationOnce(async () => {
      await writeFile(file, other);
      pending = second!(original, other, undefined);
      throw new Error('Failed to save older output');
    });
    await first!(original, after, undefined);
    await expect(pending).resolves.toBeUndefined();

    expect((await service.getDiffStats('first'))?.filesChanged).toEqual([file]);
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('previews and restores only the recorded edit, including after resume', async () => {
    await edit(original, after);
    await writeFile(file, other);
    const serialized = JSON.stringify(
      service.getSnapshots().map(serializeSnapshot),
    );
    expect(serialized).not.toContain('light');
    service = create();
    service.restoreFromSnapshots(deserializeSnapshots(JSON.parse(serialized)));
    expect(await service.getDiffStats('first')).toEqual({
      filesChanged: [file],
      insertions: 1,
      deletions: 1,
    });
    expect(await service.rewind('first', false)).toEqual({
      filesChanged: [file],
      filesFailed: [],
    });
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('Home', 'Dashboard'),
    );
    expect(await service.rewind('first', false)).toEqual({
      filesChanged: [],
      filesFailed: [],
    });
  });

  it('keeps a change between two turns even if the latest writer is this session', async () => {
    await edit(original, after);
    await writeFile(file, other);
    await service.makeSnapshot('second');
    await edit(other, other.replace('line 5', 'second edit'));
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('Home', 'Dashboard'),
    );
  });

  it('ignores a net-zero turn without blocking an earlier edit', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    await edit(after, after);
    await writeFile(file, other);
    expect((await service.getDiffStats('second'))?.filesChanged).toEqual([]);
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('Home', 'Dashboard'),
    );
  });

  it('keeps files restorable if preview line counting times out', async () => {
    await edit(original, after);
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    expect(await service.getDiffStats('first')).toMatchObject({
      filesChanged: [file],
      lineCountsUnavailable: true,
    });
    expect((await service.rewind('first')).filesChanged).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('combines consecutive tool writes within one turn', async () => {
    await edit(original, after);
    await edit(after, after.replace('line 5', 'again'));
    await writeFile(file, other.replace('line 5', 'again'));
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('Home', 'Dashboard'),
    );
  });

  it('refuses a discontinuity within a single checkpoint', async () => {
    await edit(original, after);
    await edit(other, other + 'one more line');
    expect((await service.rewind('first')).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(other + 'one more line');
  });

  it('does not restore inherited backups or rejected writes', async () => {
    await edit(original, after);
    await service.makeSnapshot('no-write');
    await service.trackEdit(file);
    await writeFile(file, other);
    expect((await service.getDiffStats('no-write'))?.filesChanged).toEqual([]);
    expect(await service.rewind('no-write')).toEqual({
      filesChanged: [],
      filesFailed: [],
    });
    expect(await readFile(file, 'utf8')).toBe(other);
  });

  it('preflights all files and refuses an external edit after preview without truncating history', async () => {
    await edit(original, after);
    const second = join(dir, 'second');
    await edit(null, 'created', second);
    await service.makeSnapshot('later');
    expect((await service.getDiffStats('first'))?.filesChanged).toHaveLength(2);
    await writeFile(second, 'created + user content');
    expect((await service.getDiffStats('first'))?.conflicts).toEqual([
      'second',
    ]);
    expect(await service.rewind('first')).toEqual({
      filesChanged: [],
      filesFailed: [second],
    });
    expect(await readFile(file, 'utf8')).toBe(after);
    expect(await readFile(second, 'utf8')).toBe('created + user content');
    expect(service.getSnapshots()).toHaveLength(2);
  });

  it('distinguishes a creation from an existing empty file', async () => {
    await edit(null, 'created');
    const empty = join(dir, 'empty');
    await edit('', 'written', empty);
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(empty, 'utf8')).toBe('');
  });

  it('does not relocate a conflicting edit onto a different matching block', async () => {
    await edit(original + after, after + after);
    const current = after.replace('dark', 'blue') + after;
    await writeFile(file, current);
    expect((await service.rewind('first')).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(current);
  });

  it('does not undo the other copy when a duplicate slides into the same position', async () => {
    await edit(original + after, after + after);
    await writeFile(file, after);
    expect((await service.rewind('first')).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(after);
  });

  it('restores multiple hunks with different line counts around an unrelated change', async () => {
    const written = after.replace('dark', 'dark\nadded').replace('Home\n', '');
    await edit(original, written);
    await writeFile(file, written.replace('line 5', 'unrelated'));
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('line 5', 'unrelated'),
    );
  });

  it('blocks adjacent changes and refuses to silently recreate removed files', async () => {
    await edit(original, after);
    await writeFile(file, after.replace('line 0', 'changed'));
    expect((await service.rewind('first')).filesFailed).toEqual([file]);
    await rm(file);
    expect((await service.rewind('first')).filesFailed).toEqual([file]);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('protects legacy snapshots with no edit evidence', async () => {
    await edit(original, after);
    const snapshot = serializeSnapshot(service.getSnapshots()[0]);
    delete snapshot.edits;
    service.restoreFromSnapshots(deserializeSnapshots([snapshot]));
    expect((await service.rewind('first')).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(after);
  });

  it('preserves BOM, CRLF, whitespace and an unterminated last line', async () => {
    const encode = (s: string) =>
      '\uFEFF' + s.trimEnd().replaceAll('\n', '\r\n');
    await writeFile(file, encode(original));
    const record = await service.trackEdit(file);
    await writeFile(file, encode(after));
    await record?.(original.trimEnd(), after.trimEnd(), {
      bom: true,
      lineEnding: 'crlf',
    });
    await writeFile(file, encode(other.replace('Dashboard', '  Dashboard')));
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(
      encode(original.replace('Home', '  Dashboard')),
    );
  });

  it('moves between retained turns after code-only rewind, even after resume', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    await edit(after, other);
    await service.rewind('first', false);
    expect(await readFile(file, 'utf8')).toBe(original);

    const saved = JSON.stringify(service.getSnapshots().map(serializeSnapshot));
    service = create();
    service.restoreFromSnapshots(deserializeSnapshots(JSON.parse(saved)));
    expect((await service.getDiffStats('second'))?.filesChanged).toEqual([
      file,
    ]);
    expect((await service.rewind('second', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(after);
    await service.rewind('first', false);
    expect(await readFile(file, 'utf8')).toBe(original);

    await service.makeSnapshot('new');
    await edit(original, 'new');
    await service.rewind('second', false);
    expect(await readFile(file, 'utf8')).toBe(after);
    await service.rewind('new', false);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('preserves independent edits when moving forward and blocks overlapping changes', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    await service.rewind('first', false);
    await writeFile(file, 'external');
    expect((await service.rewind('second', false)).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe('external');
    await writeFile(file, original.replace('Home', 'Dashboard'));
    expect((await service.rewind('second', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(other);
  });

  it('keeps outside changes from before and after the latest checkpoint', async () => {
    await edit(original, after);
    await writeFile(file, other);
    await service.makeSnapshot('second');
    const outside = other.replace('line 5', 'outside');
    await writeFile(file, outside);
    await service.rewind('first', false);
    expect(await readFile(file, 'utf8')).toBe(outside.replace('dark', 'light'));
    await service.rewind('second', false);
    expect(await readFile(file, 'utf8')).toBe(outside);
  });

  it('restores an undone creation only if the path is still free', async () => {
    await edit(null, after);
    await service.makeSnapshot('second');
    await service.rewind('first', false);
    await writeFile(file, 'outside');
    expect((await service.rewind('second', false)).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe('outside');
    await rm(file);
    await service.rewind('second', false);
    expect(await readFile(file, 'utf8')).toBe(after);
  });

  it('starts a fresh write history for the tool replayed by restore', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    await edit(other, other.replace('line 5', 'second edit'));
    await service.rewind('first', true);
    const input = original.replace('Home', 'Dashboard');
    expect(await readFile(file, 'utf8')).toBe(input);
    await edit(input, other);
    expect((await service.getTurnDiff('first'))?.stats).toMatchObject({
      linesAdded: 1,
      linesRemoved: 1,
    });
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(input);
  });

  it('refreshes the pre-write bytes without changing the previous turn diff', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    const input = after.replaceAll('\n', '\r\n');
    await writeFile(file, input);
    const record = await service.trackEdit(file);
    await writeFile(file, other.replaceAll('\n', '\r\n'));
    await record?.(after, other, { lineEnding: 'crlf' });

    const saved = service.getSnapshots().map(serializeSnapshot);
    service = create();
    service.restoreFromSnapshots(deserializeSnapshots(saved));
    expect((await service.getTurnDiff('first'))?.stats).toMatchObject({
      linesAdded: 1,
      linesRemoved: 1,
    });
    expect(await service.getDiffStats('second')).toMatchObject({
      insertions: 1,
      deletions: 1,
    });
    await service.rewind('second', false);
    expect(await readFile(file, 'utf8')).toBe(input);
  });

  it('uses the exact backup bytes for normalized mixed line endings', async () => {
    const mixed = original.replace('\n', '\r\n');
    await writeFile(file, mixed);
    const record = await service.trackEdit(file);
    await writeFile(file, after.replaceAll('\n', '\r\n'));
    await record?.(original, after, { lineEnding: 'crlf' });
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(mixed);
  });

  it('only stores output references for successful writes in this turn', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    await edit(null, 'created', join(dir, 'created'));
    await service.trackEdit(join(dir, 'rejected'));
    expect(
      Object.keys(service.getSnapshots()[1].diffAfterBackups ?? {}),
    ).toEqual(['created']);
  });

  it('reuses the verified output as the next checkpoint', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    const [a, b] = service.getSnapshots();
    expect(b.trackedFileBackups['file.txt']).toEqual(
      a.diffAfterBackups?.['file.txt'],
    );
    await writeFile(file, other);
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(
      original.replace('Home', 'Dashboard'),
    );
  });

  it('recognizes a retained intermediate state after code and conversation were rewound separately', async () => {
    const initial = original.replace('line 5', 'initial');
    await edit(initial, original);
    await service.makeSnapshot('B');
    await edit(original, after);
    await service.makeSnapshot('C');
    await edit(after, other);
    await service.makeSnapshot('D');
    await edit(other, other.replace('line 6', 'fourth'));
    await service.rewind('B', false);
    expect(await readFile(file, 'utf8')).toBe(original);
    service.retainSnapshots(service.getSnapshots().slice(0, 3));
    const saved = service.getSnapshots().map(serializeSnapshot);
    service = create();
    service.restoreFromSnapshots(deserializeSnapshots(saved));
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(initial);
  });

  it.each([2, 3])(
    'preserves a manual save matching an intermediate state after %i writes cancel',
    async (count) => {
      await edit(original, after);
      if (count === 3) {
        await service.makeSnapshot('middle');
        await edit(after, after.replace('dark', 'blue'));
      }
      await service.makeSnapshot('last');
      await edit(await readFile(file, 'utf8'), original);
      await writeFile(file, after);
      expect((await service.getDiffStats('first'))?.filesChanged).toEqual([]);
      expect(await service.rewind('first', false)).toEqual({
        filesChanged: [],
        filesFailed: [],
      });
      expect(await readFile(file, 'utf8')).toBe(after);
    },
  );

  it('refuses a manual save matching an older output when the net edit overlaps it', async () => {
    await edit(original, after);
    await service.makeSnapshot('second');
    await edit(after, after.replace('dark', 'blue'));
    await writeFile(file, after);
    expect((await service.rewind('first', false)).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(after);
  });

  it.each(['plain', 'outside save', 'undo E'])(
    'retains the code-only target across a conversation cut and resume (%s)',
    async (scenario) => {
      const outside = scenario === 'outside save';
      const first = original.replace('line 4', 'A');
      const second = first.replace('light', 'dark');
      const third = second.replace('line 8', 'C');
      const withTitle = (value: string) => value.replace('Home', 'Dashboard');
      await edit(original, first);
      await service.makeSnapshot('B');
      await edit(first, second);
      await service.makeSnapshot('C');
      await edit(second, third);
      if (outside) await writeFile(file, withTitle(third));
      await service.makeSnapshot('D');
      const input = await readFile(file, 'utf8');
      await edit(input, input.replace('line 6', 'D'));
      expect((await service.rewind('first', false)).filesFailed).toEqual([]);
      const result = outside ? withTitle(original) : original;
      expect(await readFile(file, 'utf8')).toBe(result);
      if (scenario === 'undo E') {
        await service.makeSnapshot('E');
        await edit(result, result.replace('line 5', 'E'));
        expect((await service.rewind('E', false)).filesFailed).toEqual([]);
      }
      service.retainSnapshots(service.getSnapshots().slice(0, 3));
      expect(await readFile(file, 'utf8')).toBe(result);
      expect((await service.getDiffStats('B'))?.filesChanged).toEqual([file]);
      const saved = service.getSnapshots().map(serializeSnapshot);
      expect(saved.at(-1)?.rewinds?.['file.txt']).toEqual({
        targetPromptId: 'first',
        resultHash: createHash('sha256').update(result).digest('hex'),
      });
      service = create();
      service.restoreFromSnapshots(
        deserializeSnapshots(JSON.parse(JSON.stringify(saved))),
      );
      await service.validateRestoredSnapshots();
      if (!outside) await writeFile(file, withTitle(original));
      for (const [turn, expected] of [
        ['B', first],
        ['first', original],
        ['C', second],
      ]) {
        expect((await service.rewind(turn, false)).filesFailed).toEqual([]);
        expect(await readFile(file, 'utf8')).toBe(withTitle(expected));
      }
    },
  );

  it('keeps tool diffs and read-only turns intact after a code-only restore', async () => {
    await edit(original, after);
    await service.makeSnapshot('read');
    const before = await service.getTurnDiff('first');
    await service.rewind('first', false);
    expect(await readFile(file, 'utf8')).toBe(original);
    expect((await service.getTurnDiff('read'))?.files).toEqual([]);
    expect(await service.getTurnDiff('first')).toEqual(before);
  });

  it('restores only the net edit and still protects the title when moving forward', async () => {
    const title = original.replace('Home', 'Dashboard');
    await edit(original, title);
    await service.makeSnapshot('B');
    await edit(title, after);
    await writeFile(file, after.replace('Home', 'External'));
    expect((await service.rewind('first', false)).filesFailed).toEqual([]);
    const expected = original.replace('Home', 'External');
    expect(await readFile(file, 'utf8')).toBe(expected);
    expect((await service.rewind('B', false)).filesFailed).toEqual([file]);
    expect(await readFile(file, 'utf8')).toBe(expected);
  });

  it('does not attribute a save during C to read-only B', async () => {
    await edit(original, after);
    await service.makeSnapshot('B');
    await service.makeSnapshot('C');
    await edit(other, other.replace('line 5', 'C'));
    expect((await service.getTurnDiff('B'))?.files).toEqual([]);
    expect((await service.getTurnDiff('C'))?.stats).toMatchObject({
      linesAdded: 1,
      linesRemoved: 1,
    });
  });

  it('preserves original LF bytes when Windows normalizes batch output to CRLF', async () => {
    const path = join(dir, 'run.bat');
    await writeFile(path, original);
    const record = await service.trackEdit(path);
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    await writeFile(path, after.replaceAll('\n', '\r\n'));
    await record?.(original, after, { lineEnding: 'lf' });
    expect((await service.rewind('first')).filesFailed).toEqual([]);
    expect(await readFile(path, 'utf8')).toBe(original);
  });

  it('skips an already restored file without blocking other files', async () => {
    const second = join(dir, 'second');
    await edit(original, after);
    await edit(original, after, second);
    await service.makeSnapshot('second');
    await edit(after, other);
    await writeFile(file, original);
    expect((await service.getDiffStats('first'))?.filesChanged).toEqual([
      second,
    ]);
    expect(await service.rewind('first')).toEqual({
      filesChanged: [second],
      filesFailed: [],
    });
    expect(await readFile(file, 'utf8')).toBe(original);
    expect(await readFile(second, 'utf8')).toBe(original);
  });
});
