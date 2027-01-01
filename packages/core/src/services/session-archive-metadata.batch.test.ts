/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_METADATA_FILENAME,
  archiveMetadataPath,
  clearSessionArchived,
  clearSessionsArchived,
  createSessionArchiveMetaHelper,
  readArchiveMetadataMap,
  recordSessionArchived,
} from './session-archive-metadata.js';
import { SessionWriterLostError } from './session-writer-lease.js';

const appendCalls = vi.hoisted(() => ({
  count: 0,
  beforeAccess: undefined as (() => Promise<void>) | undefined,
  onAccess: undefined as (() => void) | undefined,
  afterReaddir: undefined as
    | ((dir: unknown) => Promise<void> | void)
    | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: async (...args: Parameters<typeof actual.access>) => {
      appendCalls.onAccess?.();
      await appendCalls.beforeAccess?.();
      return actual.access(...args);
    },
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const entries = await actual.readdir(...args);
      await appendCalls.afterReaddir?.(args[0]);
      return entries;
    }) as typeof actual.readdir,
    appendFile: async (...args: Parameters<typeof actual.appendFile>) => {
      appendCalls.count += 1;
      return actual.appendFile(...args);
    },
  };
});

const fs = fsSync.promises;

function makeUuid(suffix: string): string {
  return `550e8400-e29b-41d4-a716-${suffix.padStart(12, '0')}`;
}

describe('session-archive-metadata batch clear and coalescing', () => {
  let tmpDir: string;
  let archiveDir: string;

  beforeEach(async () => {
    appendCalls.count = 0;
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-archive-meta-batch-'),
    );
    archiveDir = path.join(tmpDir, 'archive');
    await fs.mkdir(archiveDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns in O(1) with zero writes, zero locks, and zero readdirSync when no ledger exists', async () => {
    const readdirSyncSpy = vi.spyOn(fsSync, 'readdirSync');
    const mkdirSpy = vi.spyOn(fsSync, 'mkdir');

    await clearSessionsArchived(archiveDir, [makeUuid('1'), makeUuid('2')]);

    expect(appendCalls.count).toBe(0);
    expect(readdirSyncSpy).not.toHaveBeenCalled();
    expect(mkdirSpy).not.toHaveBeenCalled();
    expect(fsSync.existsSync(archiveMetadataPath(archiveDir))).toBe(false);
  });

  it('merges multiple clears into one appendFile write and preserves non-target sessions', async () => {
    const idA = makeUuid('10');
    const idB = makeUuid('11');
    const idC = makeUuid('12');
    const keepId = makeUuid('13');
    const absentId = makeUuid('14');

    for (const id of [idA, idB, idC, keepId]) {
      await recordSessionArchived(archiveDir, id, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
    }

    appendCalls.count = 0;
    await clearSessionsArchived(archiveDir, [
      idA,
      idB.toUpperCase(),
      idA,
      absentId,
      idC,
    ]);

    expect(appendCalls.count).toBe(1);
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(idA)).toBe(false);
    expect(map.has(idB)).toBe(false);
    expect(map.has(idC)).toBe(false);
    expect(map.get(keepId)).toBe('2026-11-25T10:00:00.000Z');
  });

  it('performs zero writes when none of the requested sessions exist in the ledger', async () => {
    const keepId = makeUuid('20');
    await recordSessionArchived(archiveDir, keepId, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    const before = await fs.readFile(archiveMetadataPath(archiveDir), 'utf8');
    appendCalls.count = 0;

    await clearSessionsArchived(archiveDir, [makeUuid('21'), makeUuid('22')]);

    expect(appendCalls.count).toBe(0);
    expect(await fs.readFile(archiveMetadataPath(archiveDir), 'utf8')).toBe(
      before,
    );
  });

  it('triggers compaction once when a batch clear crosses the ledger compaction threshold', async () => {
    const keepId = makeUuid('30');
    await fs.writeFile(path.join(archiveDir, `${keepId}.jsonl`), '{}\n');
    const clearIds: string[] = [];
    const lines: string[] = [
      JSON.stringify({
        v: 1,
        op: 'archive',
        sessionId: keepId,
        archivedAt: '2026-11-25T10:00:00.000Z',
      }),
    ];
    for (let i = 1; i <= 400; i++) {
      const id = makeUuid(String(1000 + i));
      clearIds.push(id);
      lines.push(
        JSON.stringify({
          v: 1,
          op: 'archive',
          sessionId: id,
          archivedAt: '2026-11-25T10:00:00.000Z',
        }),
      );
    }
    await fs.writeFile(
      archiveMetadataPath(archiveDir),
      `${lines.join('\n')}\n`,
      'utf8',
    );

    appendCalls.count = 0;
    await clearSessionsArchived(archiveDir, clearIds);

    expect(appendCalls.count).toBe(1);
    const files = (await fs.readdir(archiveDir)).filter((name) =>
      name.startsWith('archive-meta'),
    );
    expect(files).toEqual(['archive-meta.gen-0000000001.jsonl']);
    expect(files).not.toContain(ARCHIVE_METADATA_FILENAME);

    const map = await readArchiveMetadataMap(archiveDir);
    expect([...map.keys()]).toEqual([keepId]);
  });

  it('aborts clearSessionsArchived without mutating when assertCanCommit throws', async () => {
    const idA = makeUuid('40');
    const idB = makeUuid('41');
    await recordSessionArchived(archiveDir, idA, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    await recordSessionArchived(archiveDir, idB, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });

    appendCalls.count = 0;
    await expect(
      clearSessionsArchived(archiveDir, [idA, idB], {
        assertCanCommit: () => {
          throw new SessionWriterLostError();
        },
      }),
    ).rejects.toBeInstanceOf(SessionWriterLostError);

    expect(appendCalls.count).toBe(0);
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(idA)).toBe(true);
    expect(map.has(idB)).toBe(true);
  });

  it('coalesces concurrent clearSessionArchived calls while isolating per-caller assertCanCommit failures', async () => {
    const idA = makeUuid('50');
    const idB = makeUuid('51');
    const idC = makeUuid('52');
    for (const id of [idA, idB, idC]) {
      await recordSessionArchived(archiveDir, id, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
    }

    appendCalls.count = 0;
    let bCalls = 0;
    const results = await Promise.allSettled([
      clearSessionArchived(archiveDir, idA),
      clearSessionArchived(archiveDir, idB, {
        assertCanCommit: () => {
          bCalls += 1;
          if (bCalls >= 2) {
            throw new SessionWriterLostError();
          }
        },
      }),
      clearSessionArchived(archiveDir, idC),
    ]);

    expect(results[0]?.status).toBe('fulfilled');
    expect(results[1]?.status).toBe('rejected');
    expect(
      results[1]?.status === 'rejected' &&
        results[1].reason instanceof SessionWriterLostError,
    ).toBe(true);
    expect(results[2]?.status).toBe('fulfilled');
    expect(appendCalls.count).toBe(1);

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(idA)).toBe(false);
    expect(map.has(idB)).toBe(true);
    expect(map.has(idC)).toBe(false);
  });

  it('preserves FIFO order between clearSessionArchived and subsequent recordSessionArchived', async () => {
    const id = makeUuid('60');
    await recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T09:00:00.000Z',
    });

    const clearFirst = clearSessionArchived(archiveDir, id);
    const rearchiveSecond = recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T12:00:00.000Z',
    });
    await Promise.all([clearFirst, rearchiveSecond]);

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.get(id)).toBe('2026-11-25T12:00:00.000Z');
  });

  it('seals a pending clear batch on recordSessionArchived for same-tick clear → record → clear ordering', async () => {
    const id = makeUuid('61');
    await recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T09:00:00.000Z',
    });

    const clearFirst = clearSessionArchived(archiveDir, id);
    const rearchiveSecond = recordSessionArchived(archiveDir, id, {
      archivedAt: '2026-11-25T12:00:00.000Z',
    });
    const clearLast = clearSessionArchived(archiveDir, id);
    await Promise.all([clearFirst, rearchiveSecond, clearLast]);

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(id)).toBe(false);
  });

  it('coalesces a single clear that arrives while the first clear is awaiting ledger discovery', async () => {
    const idA = makeUuid('62');
    const idB = makeUuid('63');
    for (const id of [idA, idB]) {
      await recordSessionArchived(archiveDir, id, {
        archivedAt: '2026-11-25T10:00:00.000Z',
      });
    }
    appendCalls.count = 0;

    let releaseAccess!: () => void;
    const accessGate = new Promise<void>((resolve) => {
      releaseAccess = resolve;
    });
    let notifyAccess!: () => void;
    const accessEntered = new Promise<void>((resolve) => {
      notifyAccess = resolve;
    });
    appendCalls.beforeAccess = async () => {
      await accessGate;
    };
    appendCalls.onAccess = () => notifyAccess();
    try {
      const first = clearSessionArchived(archiveDir, idA);
      await accessEntered;
      const second = clearSessionArchived(archiveDir, idB);
      releaseAccess();
      await Promise.all([first, second]);
    } finally {
      appendCalls.beforeAccess = undefined;
      appendCalls.onAccess = undefined;
    }

    expect(appendCalls.count).toBe(1);
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(idA)).toBe(false);
    expect(map.has(idB)).toBe(false);
  });

  it('re-probes the ledger after a late clear joins a stale empty-directory probe', async () => {
    const idA = makeUuid('64');
    const idB = makeUuid('65');
    const ledgerPath = archiveMetadataPath(archiveDir);
    let releaseReaddir!: () => void;
    const readdirGate = new Promise<void>((resolve) => {
      releaseReaddir = resolve;
    });
    let notifyReaddirPaused!: () => void;
    const readdirPaused = new Promise<void>((resolve) => {
      notifyReaddirPaused = resolve;
    });
    let paused = false;
    appendCalls.afterReaddir = async (dir) => {
      if (paused || path.resolve(String(dir)) !== path.resolve(archiveDir)) {
        return;
      }
      paused = true;
      notifyReaddirPaused();
      await readdirGate;
    };
    try {
      const first = clearSessionArchived(archiveDir, idA);
      await readdirPaused;
      // Another process archives B while the first clear's empty-directory
      // listing is already captured but not yet returned.
      await fs.writeFile(
        ledgerPath,
        `${JSON.stringify({
          v: 1,
          op: 'archive',
          sessionId: idB,
          archivedAt: '2026-11-25T10:00:00.000Z',
        })}\n`,
        'utf8',
      );
      const second = clearSessionArchived(archiveDir, idB);
      releaseReaddir();
      await Promise.all([first, second]);
    } finally {
      appendCalls.afterReaddir = undefined;
    }

    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.has(idB)).toBe(false);
    const ops = (await fs.readFile(ledgerPath, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { op: string }).op);
    expect(ops).toEqual(['archive', 'clear']);
  });

  it('exposes delMany on createSessionArchiveMetaHelper with best-effort warnings and writer-error propagation', async () => {
    const idA = makeUuid('70');
    const idB = makeUuid('71');
    await recordSessionArchived(archiveDir, idA, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });
    await recordSessionArchived(archiveDir, idB, {
      archivedAt: '2026-11-25T10:00:00.000Z',
    });

    const warnings: string[] = [];
    const helper = createSessionArchiveMetaHelper(
      () => archiveDir,
      (msg) => warnings.push(msg),
    );

    await expect(
      helper.delMany([idA], () => {
        throw new SessionWriterLostError();
      }),
    ).rejects.toBeInstanceOf(SessionWriterLostError);
    expect(warnings).toEqual([]);

    await helper.delMany([idA, idB]);
    expect(warnings).toEqual([]);
    const map = await readArchiveMetadataMap(archiveDir);
    expect(map.size).toBe(0);
  });
});
