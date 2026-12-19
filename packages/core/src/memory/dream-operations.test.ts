/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyDreamOperations,
  DREAM_OPERATIONS_FILENAME,
} from './dream-operations.js';

const pathAliases = vi.hoisted(() => new Map<string, string>());
const backupWriteFailures = vi.hoisted(() => new Set<string>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (filePath: Parameters<typeof actual.lstat>[0]) =>
      actual.lstat(pathAliases.get(String(filePath)) ?? filePath),
    realpath: (filePath: Parameters<typeof actual.realpath>[0]) =>
      actual.realpath(pathAliases.get(String(filePath)) ?? filePath),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (!backupWriteFailures.has(String(args[0]))) return handle;
      return {
        writeFile: async () => {
          throw Object.assign(
            new Error('ENOSPC: no space left on device, write'),
            { code: 'ENOSPC' },
          );
        },
        sync: () => handle.sync(),
        close: () => handle.close(),
      } as unknown as fs.FileHandle;
    },
  };
});

function memory(type: string, name: string): string {
  return `---\ntype: ${type}\nname: ${name}\ndescription: ${name}\ncategory: tool_experience\nkeywords:\n  - ${name}\n  - ${name} detail\nusage_scenarios:\n  - Applying ${name}\n---\n\n${name}\n`;
}

async function snapshotDeletes(
  memoryRoot: string,
  ...relativePaths: string[]
): Promise<Map<string, { content: string }>> {
  return new Map(
    await Promise.all(
      relativePaths.map(
        async (relativePath) =>
          [
            relativePath,
            {
              content: await fs.readFile(
                path.join(memoryRoot, relativePath),
                'utf-8',
              ),
            },
          ] as const,
      ),
    ),
  );
}

describe('Dream operations', () => {
  let tempDir: string;
  let memoryRoot: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dream-operations-'));
    memoryRoot = path.join(tempDir, 'memory');
    await fs.mkdir(path.join(memoryRoot, 'feedback'), { recursive: true });
  });

  afterEach(async () => {
    pathAliases.clear();
    backupWriteFailures.clear();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('deletes a split source only after every target is valid', async () => {
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'long.md'),
      memory('feedback', 'Long'),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'rule-a.md'),
      memory('feedback', 'Rule A'),
    );
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'rule-b.md'),
      memory('feedback', 'Rule B'),
    );
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/long.md'],
        operations: [
          {
            type: 'split',
            source: 'feedback/long.md',
            targets: ['feedback/rule-a.md', 'feedback/rule-b.md'],
          },
        ],
      }),
    );

    const result = await applyDreamOperations(
      memoryRoot,
      await snapshotDeletes(memoryRoot, 'feedback/long.md'),
    );

    expect(result).toEqual({
      deletedPaths: ['feedback/long.md'],
      archivedPaths: [],
      dedupedEntries: 0,
      splitEntries: 1,
      archivedEntries: 0,
    });
    await expect(
      fs.stat(path.join(memoryRoot, 'feedback', 'long.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a dedupe source when its target is not structured', async () => {
    const source = path.join(memoryRoot, 'feedback', 'source.md');
    const target = path.join(memoryRoot, 'feedback', 'target.md');
    await fs.writeFile(source, memory('feedback', 'Source'));
    await fs.writeFile(
      target,
      '---\ntype: feedback\nname: Target\ndescription: Legacy\n---\nBody',
    );
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/source.md'],
        operations: [
          {
            type: 'dedupe',
            sources: ['feedback/source.md'],
            target: 'feedback/target.md',
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/source.md'),
      ),
    ).rejects.toThrow('target is not a valid memory');
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Source');
  });

  it('rejects traversal before deleting any source and removes the manifest', async () => {
    const source = path.join(memoryRoot, 'feedback', 'source.md');
    const outside = path.join(tempDir, 'outside.md');
    await fs.writeFile(source, memory('feedback', 'Source'));
    await fs.writeFile(outside, 'outside');
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/source.md', '../outside.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/source.md'),
      ),
    ).rejects.toThrow('unsafe path');
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Source');
    await expect(fs.readFile(outside, 'utf-8')).resolves.toBe('outside');
    await expect(
      fs.stat(path.join(memoryRoot, DREAM_OPERATIONS_FILENAME)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps all sources when one replacement target is invalid', async () => {
    const source = path.join(memoryRoot, 'feedback', 'source.md');
    await fs.writeFile(source, memory('feedback', 'Source'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/source.md'],
        operations: [
          {
            type: 'split',
            source: 'feedback/source.md',
            targets: ['feedback/missing.md', 'feedback/also-missing.md'],
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/source.md'),
      ),
    ).rejects.toThrow();
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Source');
  });

  it('rejects a symlink alias instead of deleting its target', async () => {
    const target = path.join(memoryRoot, 'feedback', 'target.md');
    const alias = path.join(memoryRoot, 'feedback', 'alias.md');
    await fs.writeFile(target, memory('feedback', 'Target'));
    await fs.symlink(target, alias);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/alias.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'feedback/alias.md'),
      ),
    ).rejects.toThrow('symlink');
    await expect(fs.readFile(target, 'utf-8')).resolves.toContain('Target');
    await expect(fs.lstat(alias)).resolves.toBeDefined();
  });

  it('rejects operations that delete pinned memory', async () => {
    const pinnedDir = path.join(memoryRoot, 'pinned');
    const pinnedFile = path.join(pinnedDir, 'important.md');
    await fs.mkdir(pinnedDir, { recursive: true });
    await fs.writeFile(pinnedFile, memory('project', 'Important'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['pinned/important.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(memoryRoot, 'pinned/important.md'),
      ),
    ).rejects.toThrow('unsafe path');
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toContain(
      'Important',
    );
  });

  it.each([
    'Pinned/important.md',
    'archive/retired.md',
    'Archive/retired.md',
    'memory.md',
  ])('rejects case variants of protected path %s', async (protectedPath) => {
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [protectedPath],
        operations: [],
      }),
    );

    await expect(applyDreamOperations(memoryRoot, new Map())).rejects.toThrow(
      'unsafe path',
    );
  });

  it('compares delete and target identities after filesystem resolution', async () => {
    const target = path.join(memoryRoot, 'feedback', 'prefs.md');
    const source = path.join(memoryRoot, 'feedback', 'other.md');
    const targetAlias = path.join(memoryRoot, 'feedback', 'PREFS.md');
    await fs.writeFile(target, memory('feedback', 'Preferences'));
    await fs.writeFile(source, memory('feedback', 'Other'));
    pathAliases.set(targetAlias, target);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/prefs.md', 'feedback/other.md'],
        operations: [
          {
            type: 'dedupe',
            sources: ['feedback/other.md'],
            target: 'feedback/PREFS.md',
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(
        memoryRoot,
        await snapshotDeletes(
          memoryRoot,
          'feedback/prefs.md',
          'feedback/other.md',
        ),
      ),
    ).rejects.toThrow('target cannot also be deleted');
    await expect(fs.readFile(target, 'utf-8')).resolves.toContain(
      'Preferences',
    );
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Other');
  });

  it('rejects deletion of a file absent from the pre-dream snapshot', async () => {
    const unrelated = path.join(memoryRoot, 'feedback', 'unrelated.md');
    await fs.writeFile(unrelated, memory('feedback', 'Unrelated'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: ['feedback/unrelated.md'],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(memoryRoot, await snapshotDeletes(memoryRoot)),
    ).rejects.toThrow('pre-dream snapshot');
    await expect(fs.readFile(unrelated, 'utf-8')).resolves.toContain(
      'Unrelated',
    );
  });

  it('rejects deletion when the source changed after the snapshot', async () => {
    const relativePath = 'feedback/source.md';
    const source = path.join(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Original'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Concurrent update'));
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({ version: 1, delete: [relativePath], operations: [] }),
    );

    await expect(applyDreamOperations(memoryRoot, before)).rejects.toThrow(
      'source changed during the run',
    );
    await expect(fs.readFile(source, 'utf-8')).resolves.toContain(
      'Concurrent update',
    );
  });

  it('archives superseded files into archive/ before removing active copies', async () => {
    const relativePath = 'feedback/superseded.md';
    const source = path.join(memoryRoot, relativePath);
    const target = path.join(memoryRoot, 'feedback', 'canonical.md');
    await fs.writeFile(source, memory('feedback', 'Superseded'));
    await fs.writeFile(target, memory('feedback', 'Canonical'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: [relativePath],
        operations: [
          {
            type: 'dedupe',
            sources: [relativePath],
            target: 'feedback/canonical.md',
          },
        ],
      }),
    );

    const result = await applyDreamOperations(memoryRoot, before);

    expect(result).toEqual({
      deletedPaths: [relativePath],
      archivedPaths: [relativePath],
      dedupedEntries: 1,
      splitEntries: 0,
      archivedEntries: 1,
    });
    await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.readFile(path.join(memoryRoot, 'archive', relativePath), 'utf-8'),
    ).resolves.toContain('Superseded');
  });

  it('does not overwrite an existing archive file on name collision', async () => {
    const relativePath = 'feedback/old.md';
    const source = path.join(memoryRoot, relativePath);
    const existingArchive = path.join(memoryRoot, 'archive', relativePath);
    await fs.writeFile(source, memory('feedback', 'Newer retired'));
    await fs.mkdir(path.dirname(existingArchive), { recursive: true });
    await fs.writeFile(existingArchive, 'Previously archived content');
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [relativePath],
        archive: [relativePath],
        operations: [],
      }),
    );

    const result = await applyDreamOperations(memoryRoot, before);

    expect(result.archivedEntries).toBe(1);
    expect(result.deletedPaths).toEqual([relativePath]);
    await expect(fs.readFile(existingArchive, 'utf-8')).resolves.toBe(
      'Previously archived content',
    );
    const archivedFiles = await fs.readdir(path.dirname(existingArchive));
    expect(archivedFiles).toHaveLength(2);
    const suffixed = archivedFiles.find((name) => name !== 'old.md');
    expect(suffixed).toMatch(/^old-\d+-[0-9a-f]{8}\.md$/);
    await expect(
      fs.readFile(path.join(path.dirname(existingArchive), suffixed!), 'utf-8'),
    ).resolves.toContain('Newer retired');
  });

  it('rejects archiving pinned or archive paths and symlinked archive dirs', async () => {
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: ['pinned/rule.md'],
        operations: [],
      }),
    );
    await expect(applyDreamOperations(memoryRoot, new Map())).rejects.toThrow(
      'unsafe path',
    );

    const outsideDir = path.join(tempDir, 'outside-archive');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.symlink(outsideDir, path.join(memoryRoot, 'archive'));
    const sourcePath = 'feedback/retire.md';
    await fs.writeFile(
      path.join(memoryRoot, sourcePath),
      memory('feedback', 'Retire'),
    );
    const before = await snapshotDeletes(memoryRoot, sourcePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: [sourcePath],
        operations: [],
      }),
    );

    await expect(applyDreamOperations(memoryRoot, before)).rejects.toThrow(
      'symlink',
    );
    await expect(
      fs.readFile(path.join(memoryRoot, sourcePath), 'utf-8'),
    ).resolves.toContain('Retire');
  });

  it('cleans up created archive backups and keeps originals if pre-unlink fails', async () => {
    const relativePath = 'feedback/race.md';
    const source = path.join(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Initial'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: [relativePath],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(memoryRoot, before, undefined, async () => {
        throw new Error('simulated pre-delete commit failure');
      }),
    ).rejects.toThrow('simulated pre-delete commit failure');

    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Initial');
    const archiveFeedbackDir = path.join(memoryRoot, 'archive', 'feedback');
    const entries = await fs.readdir(archiveFeedbackDir).catch(() => []);
    expect(entries).toEqual([]);
  });

  it('rolls back created archive backups when cancelled before the first unlink', async () => {
    const relativePath = 'feedback/cancelled.md';
    const source = path.join(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Cancelled'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: [relativePath],
        operations: [],
      }),
    );
    const controller = new AbortController();

    await expect(
      applyDreamOperations(memoryRoot, before, controller.signal, async () => {
        // The user stops the dream while the pre-delete commit is in flight,
        // before any source has been unlinked.
        controller.abort();
      }),
    ).rejects.toThrow(/aborted/i);

    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Cancelled');
    const entries = await fs
      .readdir(path.join(memoryRoot, 'archive', 'feedback'))
      .catch(() => [] as string[]);
    expect(entries).toEqual([]);
  });

  it('rejects a source edited during the pre-delete callback and keeps the newer bytes', async () => {
    const relativePath = 'feedback/late-edit.md';
    const source = path.join(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Original'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [relativePath],
        archive: [relativePath],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(memoryRoot, before, undefined, async () => {
        await fs.writeFile(source, memory('feedback', 'Edited while waiting'));
      }),
    ).rejects.toThrow('source changed during the run');

    await expect(fs.readFile(source, 'utf-8')).resolves.toContain(
      'Edited while waiting',
    );
    const entries = await fs
      .readdir(path.join(memoryRoot, 'archive', 'feedback'))
      .catch(() => [] as string[]);
    expect(entries).toEqual([]);
  });

  it.each(['removed', 'rewritten'])(
    'keeps a dedupe source when its target is %s during the pre-delete callback',
    async (change) => {
      const relativePath = 'feedback/dupe.md';
      const source = path.join(memoryRoot, relativePath);
      const target = path.join(memoryRoot, 'feedback', 'canonical.md');
      await fs.writeFile(source, memory('feedback', 'Dupe'));
      await fs.writeFile(target, memory('feedback', 'Canonical'));
      const before = await snapshotDeletes(memoryRoot, relativePath);
      await fs.writeFile(
        path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
        JSON.stringify({
          version: 1,
          delete: [relativePath],
          operations: [
            {
              type: 'dedupe',
              sources: [relativePath],
              target: 'feedback/canonical.md',
            },
          ],
        }),
      );

      await expect(
        applyDreamOperations(memoryRoot, before, undefined, async () => {
          if (change === 'removed') await fs.unlink(target);
          else await fs.writeFile(target, memory('feedback', 'Unrelated'));
        }),
      ).rejects.toThrow(
        change === 'removed' ? 'ENOENT' : 'replacement target changed',
      );

      await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Dupe');
    },
  );

  it('keeps a split source when its target is invalidated during the pre-delete callback', async () => {
    const relativePath = 'feedback/big.md';
    const source = path.join(memoryRoot, relativePath);
    const target = path.join(memoryRoot, 'feedback', 'part-a.md');
    await fs.writeFile(source, memory('feedback', 'Big'));
    await fs.writeFile(target, memory('feedback', 'Part A'));
    await fs.writeFile(
      path.join(memoryRoot, 'feedback', 'part-b.md'),
      memory('feedback', 'Part B'),
    );
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [relativePath],
        operations: [
          {
            type: 'split',
            source: relativePath,
            targets: ['feedback/part-a.md', 'feedback/part-b.md'],
          },
        ],
      }),
    );

    await expect(
      applyDreamOperations(memoryRoot, before, undefined, async () => {
        await fs.writeFile(target, 'no frontmatter left\n');
      }),
    ).rejects.toThrow('not a valid memory');

    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Big');
  });

  it.skipIf(process.platform === 'win32')(
    'does not follow a redirected archive directory during cleanup',
    async () => {
      const relativePath = 'feedback/source.md';
      const source = path.join(memoryRoot, relativePath);
      await fs.writeFile(source, memory('feedback', 'Original'));
      const before = await snapshotDeletes(memoryRoot, relativePath);
      await fs.writeFile(
        path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
        JSON.stringify({
          version: 1,
          delete: [],
          archive: [relativePath],
          operations: [],
        }),
      );
      const archiveDir = path.join(memoryRoot, 'archive', 'feedback');
      await expect(
        applyDreamOperations(memoryRoot, before, undefined, async () => {
          await fs.rename(archiveDir, archiveDir + '-saved');
          await fs.symlink(path.dirname(source), archiveDir, 'dir');
        }),
      ).rejects.toThrow('root check');
      await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Original');
    },
  );

  it('removes the partial archive file when the backup write fails', async () => {
    const relativePath = 'feedback/partial.md';
    const source = path.join(memoryRoot, relativePath);
    const archiveDir = path.join(memoryRoot, 'archive', 'feedback');
    await fs.writeFile(source, memory('feedback', 'Partial'));
    await fs.mkdir(archiveDir, { recursive: true });
    backupWriteFailures.add(
      path.join(await fs.realpath(archiveDir), 'partial.md'),
    );
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: [relativePath],
        operations: [],
      }),
    );

    await expect(applyDreamOperations(memoryRoot, before)).rejects.toThrow(
      'ENOSPC',
    );

    await expect(fs.readFile(source, 'utf-8')).resolves.toContain('Partial');
    await expect(fs.readdir(archiveDir)).resolves.toEqual([]);
  });

  it('keeps the archive backup when its source vanishes before cleanup', async () => {
    const relativePath = 'feedback/vanished.md';
    const source = path.join(memoryRoot, relativePath);
    await fs.writeFile(source, memory('feedback', 'Vanishing'));
    const before = await snapshotDeletes(memoryRoot, relativePath);
    await fs.writeFile(
      path.join(memoryRoot, DREAM_OPERATIONS_FILENAME),
      JSON.stringify({
        version: 1,
        delete: [],
        archive: [relativePath],
        operations: [],
      }),
    );

    await expect(
      applyDreamOperations(memoryRoot, before, undefined, async () => {
        // A concurrent run removes the source while this attempt waits on its
        // pre-delete callback; the backup is then the only remaining copy.
        await fs.unlink(source);
      }),
    ).rejects.toThrow('ENOENT');

    await expect(
      fs.readFile(path.join(memoryRoot, 'archive', relativePath), 'utf-8'),
    ).resolves.toContain('Vanishing');
  });
});
