/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real index cap is 1 GiB; lowering it through the test seam keeps the
// heal-decision unit fixtures small while exercising the same predicate.
const TEST_INDEX_CAP = 64 * 1024;

const fsHooks = vi.hoisted(() => ({
  beforeCopyFile: undefined as (() => void | Promise<void>) | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      const hook = fsHooks.beforeCopyFile;
      if (hook) {
        fsHooks.beforeCopyFile = undefined;
        await hook();
      }
      return actual.copyFile(...args);
    },
  };
});

import {
  compactSessionTranscript,
  inspectSessionTranscriptCompaction,
  resetSessionTranscriptAutoCompactForTest,
  setSessionTranscriptMaxIndexBytesForTest,
  tryAutoCompactOversizedTranscript,
  withTranscriptAutoCompact,
} from './session-transcript-compactor.js';
import {
  copyForkAttributionSidecar,
  readSessionAttributionSidecarAsync,
} from './session-attribution-sidecar.js';
import { advanceSessionArchiveGeneration } from './session-archive-write-fence.js';
import { SessionTranscriptTooLargeError } from './session-transcript-reader.js';
import { SessionWriterLease } from './session-writer-lease.js';

const SESSION_ID = randomUUID();

interface Fixture {
  root: string;
  chatsDir: string;
  filePath: string;
  runtimeBaseDir: string;
}

let fixture: Fixture;

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'transcript-compact-'));
  const runtimeBaseDir = join(root, 'runtime');
  const chatsDir = join(runtimeBaseDir, 'projects', 'ws', 'chats');
  await import('node:fs/promises').then((fs) =>
    fs.mkdir(chatsDir, { recursive: true }),
  );
  fixture = {
    root,
    chatsDir,
    filePath: join(chatsDir, `${SESSION_ID}.jsonl`),
    runtimeBaseDir,
  };
  fsHooks.beforeCopyFile = undefined;
  resetSessionTranscriptAutoCompactForTest();
  setSessionTranscriptMaxIndexBytesForTest(TEST_INDEX_CAP);
});

afterEach(async () => {
  fsHooks.beforeCopyFile = undefined;
  resetSessionTranscriptAutoCompactForTest();
  await rm(fixture.root, { recursive: true, force: true });
});

function record(
  uuid: string,
  parentUuid: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: SESSION_ID,
    cwd: '/ws',
    timestamp: '2026-01-01T00:00:00.000Z',
    type: 'user',
    message: { role: 'user', content: `prompt ${uuid}` },
    ...extra,
  };
}

function systemRecord(
  uuid: string,
  parentUuid: string | null,
  subtype: string,
  systemPayload: unknown,
): Record<string, unknown> {
  return {
    ...record(uuid, parentUuid),
    type: 'system',
    subtype,
    systemPayload,
    message: undefined,
  };
}

function attribution(uuid: string, parentUuid: string | null, n: number) {
  return systemRecord(uuid, parentUuid, 'attribution_snapshot', {
    snapshot: {
      type: 'attribution-snapshot',
      version: 1,
      surface: 'cli',
      fileStates: {},
      promptCount: n,
      promptCountAtLastCommit: 0,
    },
  });
}

function lines(records: ReadonlyArray<Record<string, unknown>>): string {
  return `${records.map((r) => JSON.stringify(r)).join('\n')}\n`;
}

async function writeFixture(records: ReadonlyArray<Record<string, unknown>>) {
  await writeFile(fixture.filePath, lines(records));
}

/**
 * Grow the chain fixture past the index cap by less than its reclaimable
 * bytes, so the heal projection lands under the cap while the source is over.
 */
async function writeOversizedFixture(): Promise<void> {
  const { records } = chainFixture();
  await writeFixture(records);
  const inspection = await inspectSessionTranscriptCompaction(fixture.filePath);
  const reclaimable =
    inspection.attributionSnapshotBytes + inspection.redundantReanchorBytes;
  expect(reclaimable).toBeGreaterThan(0);
  const targetPadding =
    TEST_INDEX_CAP - inspection.fileBytes + Math.floor(reclaimable / 2);
  const overhead = Buffer.byteLength(
    JSON.stringify(
      record('u', null, { message: { role: 'user', content: '' } }),
    ),
  );
  const padding = record(randomUUID(), null, {
    message: { role: 'user', content: 'x'.repeat(targetPadding - overhead) },
  });
  await writeFixture([padding, ...records]);
  expect((await stat(fixture.filePath)).size).toBeGreaterThan(TEST_INDEX_CAP);
}

async function readRecords(): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(fixture.filePath, 'utf8');
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function compactOptions(extra: Record<string, unknown> = {}) {
  return {
    filePath: fixture.filePath,
    sessionId: SESSION_ID,
    runtimeBaseDir: fixture.runtimeBaseDir,
    ...extra,
  };
}

/**
 * u1 -> a1 -> u2 -> t1 -> a2 -> u3 -> t2 -> s1 -> s2 -> u4
 * a1/a2 are inline attribution snapshots; t1 and s1 are re-anchor duplicates
 * superseded by the same-value t2 / s2 near EOF.
 */
function chainFixture() {
  const u1 = randomUUID();
  const a1 = randomUUID();
  const u2 = randomUUID();
  const t1 = randomUUID();
  const a2 = randomUUID();
  const u3 = randomUUID();
  const t2 = randomUUID();
  const s1 = randomUUID();
  const s2 = randomUUID();
  const u4 = randomUUID();
  const title = { customTitle: 'My title', titleSource: 'manual' };
  const source = { sourceType: 'cli', sourceId: 'task-1' };
  return {
    ids: { u1, a1, u2, t1, a2, u3, t2, s1, s2, u4 },
    records: [
      record(u1, null),
      attribution(a1, u1, 1),
      record(u2, a1),
      systemRecord(t1, u2, 'custom_title', title),
      attribution(a2, t1, 2),
      record(u3, a2),
      systemRecord(t2, u3, 'custom_title', title),
      systemRecord(s1, t2, 'session_source', source),
      systemRecord(s2, s1, 'session_source', source),
      record(u4, s2),
    ],
  };
}

describe('inspectSessionTranscriptCompaction', () => {
  it('reports reclaimable bytes without touching the file', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await stat(fixture.filePath);
    const inspection = await inspectSessionTranscriptCompaction(
      fixture.filePath,
    );
    expect(inspection.fileBytes).toBe(before.size);
    expect(inspection.attributionSnapshotCount).toBe(2);
    expect(inspection.redundantReanchorCount).toBe(2);
    expect(inspection.canCompact).toBe(true);
    expect(inspection.estimatedAfterBytes).toBe(
      before.size -
        inspection.attributionSnapshotBytes -
        inspection.redundantReanchorBytes,
    );
    expect(inspection.overIndexCap).toBe(before.size > TEST_INDEX_CAP);
    expect((await stat(fixture.filePath)).mtimeMs).toBe(before.mtimeMs);
  });

  it('reports canCompact=false for a transcript without redundancy', async () => {
    await writeFixture([record(randomUUID(), null)]);
    const inspection = await inspectSessionTranscriptCompaction(
      fixture.filePath,
    );
    expect(inspection.canCompact).toBe(false);
    expect(inspection.attributionSnapshotCount).toBe(0);
    expect(inspection.redundantReanchorCount).toBe(0);
  });
});

describe('compactSessionTranscript', () => {
  it('strips snapshots and redundant re-anchors, folding parentUuid chains', async () => {
    const { ids, records } = chainFixture();
    await writeFixture(records);
    const original = await readFile(fixture.filePath, 'utf8');
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('compacted');
    expect(result.removedRecords).toEqual({
      attributionSnapshots: 2,
      redundantReanchors: 2,
    });
    expect(result.rewiredParentUuids).toBe(3);
    expect(result.migratedAttributionSidecar).toBe(true);
    expect(result.afterBytes).toBeLessThan(result.beforeBytes);
    expect(result.savedBytes).toBe(result.beforeBytes - result.afterBytes);

    const after = await readRecords();
    expect(after.map((r) => r['uuid'])).toEqual([
      ids.u1,
      ids.u2,
      ids.u3,
      ids.t2,
      ids.s2,
      ids.u4,
    ]);
    const byUuid = new Map(after.map((r) => [r['uuid'] as string, r]));
    expect(byUuid.get(ids.u2)!['parentUuid']).toBe(ids.u1);
    // a2 -> t1 -> u2: two removed hops fold to the nearest retained ancestor.
    expect(byUuid.get(ids.u3)!['parentUuid']).toBe(ids.u2);
    expect(byUuid.get(ids.s2)!['parentUuid']).toBe(ids.t2);

    // Untouched retained lines stay byte-identical.
    const originalLines = original.split('\n');
    const afterLines = (await readFile(fixture.filePath, 'utf8')).split('\n');
    for (const uuid of [ids.u1, ids.t2, ids.u4]) {
      const sourceLine = originalLines.find((line) =>
        line.includes(`"uuid":"${uuid}"`),
      );
      expect(afterLines).toContain(sourceLine);
    }
    expect(afterLines.at(-1)).toBe('');
  });

  it('migrates the LAST legal snapshot into a 0600 sidecar', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    await compactSessionTranscript(compactOptions());
    const sidecar = await readSessionAttributionSidecarAsync(
      join(fixture.chatsDir, `${SESSION_ID}.attribution.json`),
    );
    expect(sidecar?.snapshot.promptCount).toBe(2);
    if (process.platform !== 'win32') {
      const mode = (
        await stat(join(fixture.chatsDir, `${SESSION_ID}.attribution.json`))
      ).mode;
      expect(mode & 0o777).toBe(0o600);
    }
  });

  it('keeps an existing sidecar untouched', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const sidecarPath = join(
      fixture.chatsDir,
      `${SESSION_ID}.attribution.json`,
    );
    await writeFile(sidecarPath, '{"keep":true}\n');
    const result = await compactSessionTranscript(compactOptions());
    expect(result.migratedAttributionSidecar).toBe(false);
    expect(await readFile(sidecarPath, 'utf8')).toBe('{"keep":true}\n');
  });

  it('preserves the transcript file mode', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const { chmod } = await import('node:fs/promises');
    await chmod(fixture.filePath, 0o640);
    await compactSessionTranscript(compactOptions());
    if (process.platform !== 'win32') {
      expect((await stat(fixture.filePath)).mode & 0o777).toBe(0o640);
    }
  });

  it('returns already_compact and leaves the bytes alone', async () => {
    await writeFixture([record(randomUUID(), null)]);
    const before = await readFile(fixture.filePath, 'utf8');
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('already_compact');
    expect(result.savedBytes).toBe(0);
    expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
  });

  it('returns not_found for a missing transcript', async () => {
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('not_found');
  });

  it('refuses a session whose writer lease is held', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await readFile(fixture.filePath, 'utf8');
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: SESSION_ID,
      transcriptPath: fixture.filePath,
      processKind: 'acp',
      reclaimPolicy: 'local',
      takeoverPolicy: 'never',
    });
    try {
      const result = await compactSessionTranscript(compactOptions());
      expect(result.status).toBe('busy');
      expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
    } finally {
      await lease.release();
    }
    // Once the writer is gone the same transcript compacts.
    expect((await compactSessionTranscript(compactOptions())).status).toBe(
      'compacted',
    );
  });

  it('fails closed when a removed node is referenced outside parentUuid', async () => {
    const { ids, records } = chainFixture();
    const foreign = record(randomUUID(), ids.u4, {
      toolCallsMetadata: [{ recordId: ids.a1 }],
    });
    await writeFixture([...records, foreign]);
    const before = await readFile(fixture.filePath, 'utf8');
    const warnings: string[] = [];
    const result = await compactSessionTranscript(
      compactOptions({ onWarning: (m: string) => warnings.push(m) }),
    );
    expect(result.status).toBe('unsafe');
    expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
    expect(warnings.join('\n')).toContain('outside parentUuid');
    // No temp file is left behind for the directory scanner to pick up.
    const { readdir } = await import('node:fs/promises');
    expect(await readdir(fixture.chatsDir)).toEqual([`${SESSION_ID}.jsonl`]);
  });

  it('keeps re-anchors whose newest anchor would leave the 64 KiB tail window', async () => {
    const u1 = randomUUID();
    const t1 = randomUUID();
    const t2 = randomUUID();
    const padding = randomUUID();
    const title = { customTitle: 'T', titleSource: 'manual' };
    await writeFixture([
      record(u1, null),
      systemRecord(t1, u1, 'custom_title', title),
      systemRecord(t2, t1, 'custom_title', title),
      record(padding, t2, {
        message: { role: 'user', content: 'x'.repeat(70 * 1024) },
      }),
    ]);
    const inspection = await inspectSessionTranscriptCompaction(
      fixture.filePath,
    );
    expect(inspection.redundantReanchorCount).toBe(0);
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('already_compact');
    const after = await readRecords();
    expect(after.map((r) => r['uuid'])).toEqual([u1, t1, t2, padding]);
  });

  it('keeps an earlier anchor whose value differs from the newest one', async () => {
    const u1 = randomUUID();
    const t1 = randomUUID();
    const t2 = randomUUID();
    await writeFixture([
      record(u1, null),
      systemRecord(t1, u1, 'custom_title', { customTitle: 'Old' }),
      systemRecord(t2, t1, 'custom_title', { customTitle: 'New' }),
    ]);
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('already_compact');
    expect((await readRecords()).map((r) => r['uuid'])).toEqual([u1, t1, t2]);
  });

  it('dry-run reports the projection without mutating the transcript', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await stat(fixture.filePath);
    const result = await compactSessionTranscript(
      compactOptions({ dryRun: true }),
    );
    expect(result.status).toBe('dry_run');
    expect(result.removedRecords.attributionSnapshots).toBe(2);
    expect(result.afterBytes).toBeLessThan(result.beforeBytes);
    const after = await stat(fixture.filePath);
    expect(after.size).toBe(before.size);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
  });

  it('writes a full backup before the atomic replace', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await readFile(fixture.filePath, 'utf8');
    const backupDir = join(fixture.root, 'backups');
    const result = await compactSessionTranscript(
      compactOptions({ backupDir }),
    );
    expect(result.status).toBe('compacted');
    const { readdir } = await import('node:fs/promises');
    const entries = await readdir(backupDir);
    expect(entries).toHaveLength(1);
    expect(await readFile(join(backupDir, entries[0]!), 'utf8')).toBe(before);
  });

  it('refuses a torn tail: the writer lease requires a newline-terminated log', async () => {
    const { records } = chainFixture();
    const torn = records.map((r) => JSON.stringify(r)).join('\n');
    await writeFile(fixture.filePath, torn);
    // The probe still censuses the unterminated last record.
    const inspection = await inspectSessionTranscriptCompaction(
      fixture.filePath,
    );
    expect(inspection.attributionSnapshotCount).toBe(2);
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('busy');
    expect(await readFile(fixture.filePath, 'utf8')).toBe(torn);
  });

  it('tolerates a pre-existing dangling pointer but refuses to add one', async () => {
    const { ids, records } = chainFixture();
    const orphan = record(randomUUID(), 'ffffffff-ffff-4fff-8fff-ffffffffffff');
    await writeFixture([...records, orphan]);
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('compacted');
    const after = await readRecords();
    expect(after.at(-1)!['parentUuid']).toBe(
      'ffffffff-ffff-4fff-8fff-ffffffffffff',
    );
    expect(after.map((r) => r['uuid'])).not.toContain(ids.a1);
  });

  it('folds a removed parentUuid cycle to null instead of looping', async () => {
    const a = randomUUID();
    const b = randomUUID();
    const child = randomUUID();
    await writeFixture([
      systemRecord(a, b, 'attribution_snapshot', {
        snapshot: {
          type: 'attribution-snapshot',
          surface: 'cli',
          fileStates: {},
          promptCount: 1,
          promptCountAtLastCommit: 0,
        },
      }),
      systemRecord(b, a, 'attribution_snapshot', {
        snapshot: {
          type: 'attribution-snapshot',
          surface: 'cli',
          fileStates: {},
          promptCount: 2,
          promptCountAtLastCommit: 0,
        },
      }),
      record(child, a),
    ]);
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('compacted');
    const after = await readRecords();
    expect(after).toHaveLength(1);
    expect(after[0]!['parentUuid']).toBeNull();
  });

  it('counts a stripped first line terminator-inclusive and predicts the exact after size', async () => {
    const snapUuid = randomUUID();
    const snap = attribution(snapUuid, null, 1);
    const snapLine = JSON.stringify(snap);
    await writeFixture([
      snap,
      record(randomUUID(), null),
      record(randomUUID(), null),
    ]);
    const inspection = await inspectSessionTranscriptCompaction(
      fixture.filePath,
    );
    expect(inspection.attributionSnapshotBytes).toBe(
      Buffer.byteLength(snapLine) + 1,
    );
    expect(inspection.estimatedAfterBytes).toBe(
      inspection.fileBytes - inspection.attributionSnapshotBytes,
    );
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('compacted');
    expect(result.rewiredParentUuids).toBe(0);
    expect(result.afterBytes).toBe(inspection.estimatedAfterBytes);
    expect((await stat(fixture.filePath)).size).toBe(
      inspection.estimatedAfterBytes,
    );
  });

  it('refuses when the newest snapshot exceeds the sidecar cap and cannot be migrated', async () => {
    const { records } = chainFixture();
    const tail = record(randomUUID(), null);
    const bigSnapshot = systemRecord(
      randomUUID(),
      tail['uuid'] as string,
      'attribution_snapshot',
      {
        snapshot: {
          type: 'attribution-snapshot',
          version: 1,
          surface: 'cli',
          fileStates: {},
          promptCount: 3,
          promptCountAtLastCommit: 0,
          padding: 'x'.repeat(16 * 1024 * 1024),
        },
      },
    );
    await writeFixture([...records, tail, bigSnapshot]);
    const before = await readFile(fixture.filePath, 'utf8');
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('unsafe');
    expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
    const { access, readdir } = await import('node:fs/promises');
    await expect(
      access(join(fixture.chatsDir, `${SESSION_ID}.attribution.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      (await readdir(fixture.chatsDir)).filter((name) =>
        name.startsWith('.compact-'),
      ),
    ).toEqual([]);
  });

  it('aborts when the archive generation advances after planning', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await readFile(fixture.filePath, 'utf8');
    const backupDir = join(fixture.root, 'backups');
    fsHooks.beforeCopyFile = () => {
      advanceSessionArchiveGeneration(fixture.filePath);
    };
    const result = await compactSessionTranscript(
      compactOptions({ backupDir }),
    );
    expect(result.status).toBe('busy');
    expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
    const { access, readdir } = await import('node:fs/promises');
    await expect(
      access(join(fixture.chatsDir, `${SESSION_ID}.attribution.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      (await readdir(fixture.chatsDir)).filter((name) =>
        name.startsWith('.compact-'),
      ),
    ).toEqual([]);
  });

  it('removes the migrated sidecar when a post-migration failure prevents the rename', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await readFile(fixture.filePath);
    const blocker = join(fixture.root, 'backup-path-is-a-file');
    await writeFile(blocker, 'x');
    const result = await compactSessionTranscript(
      compactOptions({ backupDir: blocker }),
    );
    expect(result.status).toBe('unsafe');
    expect(await readFile(fixture.filePath)).toEqual(before);
    const { access, readdir } = await import('node:fs/promises');
    await expect(
      access(join(fixture.chatsDir, `${SESSION_ID}.attribution.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      (await readdir(fixture.chatsDir)).filter((name) =>
        name.startsWith('.compact-'),
      ),
    ).toEqual([]);
  });

  it('emits retained lines byte-for-byte and rewires only the parentUuid bytes', async () => {
    const u1 = randomUUID();
    const a1 = randomUUID();
    const u2 = randomUUID();
    const a2 = randomUUID();
    const plain = Buffer.from(JSON.stringify(record(u1, null)), 'utf8');
    const firstSnapshot = Buffer.from(
      JSON.stringify(attribution(a1, u1, 1)),
      'utf8',
    );
    const secondSnapshot = Buffer.from(
      JSON.stringify(attribution(a2, a1, 2)),
      'utf8',
    );
    const u2Raw = Buffer.from(
      JSON.stringify(
        record(u2, a1, { message: { role: 'user', content: 'prompt PAD' } }),
      ),
      'utf8',
    );
    const padAt = u2Raw.indexOf(Buffer.from('PAD'));
    expect(padAt).toBeGreaterThan(0);
    const u2Line = Buffer.concat([
      u2Raw.subarray(0, padAt),
      Buffer.from([0xff, 0xfe]),
      u2Raw.subarray(padAt + 3),
    ]);
    const parentKey = Buffer.from(`"parentUuid":"${a1}"`, 'utf8');
    const parentAt = u2Line.indexOf(parentKey);
    expect(parentAt).toBeGreaterThan(0);
    const expectedU2 = Buffer.concat([
      u2Line.subarray(0, parentAt),
      Buffer.from(`"parentUuid":"${u1}"`, 'utf8'),
      u2Line.subarray(parentAt + parentKey.length),
    ]);
    const validJsonWithInvalidUtf8 = Buffer.concat([
      Buffer.from('{"note":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}'),
    ]);
    const malformedLine = Buffer.concat([
      Buffer.from('{not-json '),
      Buffer.from([0xff, 0xfe]),
    ]);
    await writeFile(
      fixture.filePath,
      Buffer.concat([
        plain,
        Buffer.from('\n'),
        firstSnapshot,
        Buffer.from('\n'),
        u2Line,
        Buffer.from('\n'),
        secondSnapshot,
        Buffer.from('\n'),
        validJsonWithInvalidUtf8,
        Buffer.from('\n'),
        malformedLine,
        Buffer.from('\n'),
      ]),
    );

    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('compacted');
    expect(result.rewiredParentUuids).toBe(1);
    expect(await readFile(fixture.filePath)).toEqual(
      Buffer.concat([
        plain,
        Buffer.from('\n'),
        expectedU2,
        Buffer.from('\n'),
        validJsonWithInvalidUtf8,
        Buffer.from('\n'),
        malformedLine,
        Buffer.from('\n'),
      ]),
    );
  });

  it('reaps stale compaction temp files on start while keeping fresh ones', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const staleName = `.compact-${randomUUID()}.tmp`;
    const freshName = `.compact-${randomUUID()}.tmp`;
    const stale = join(fixture.chatsDir, staleName);
    const fresh = join(fixture.chatsDir, freshName);
    await writeFile(stale, 'stale');
    await writeFile(fresh, 'fresh');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(stale, old, old);
    const result = await compactSessionTranscript(compactOptions());
    expect(result.status).toBe('compacted');
    const { readdir } = await import('node:fs/promises');
    const remaining = await readdir(fixture.chatsDir);
    expect(remaining).not.toContain(staleName);
    expect(remaining).toContain(freshName);
  });

  it('documents the checkpoint-fork contract: compaction keeps only the HEAD sidecar', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    await compactSessionTranscript(compactOptions());
    const headForkId = randomUUID();
    const checkpointForkId = randomUUID();
    const warnings: string[] = [];
    const compactedMessages =
      (await readRecords()) as unknown as ReadonlyArray<{
        subtype?: string;
        systemPayload?: unknown;
      }>;
    await copyForkAttributionSidecar({
      chatsDir: fixture.chatsDir,
      sourceSessionId: SESSION_ID,
      newSessionId: headForkId,
      activeMessages: [],
      warn: (message) => warnings.push(message),
    });
    await copyForkAttributionSidecar({
      chatsDir: fixture.chatsDir,
      sourceSessionId: SESSION_ID,
      newSessionId: checkpointForkId,
      activeMessages: compactedMessages,
      atRecordId: 'checkpoint-2',
      warn: (message) => warnings.push(message),
    });
    const headSidecar = await readSessionAttributionSidecarAsync(
      join(fixture.chatsDir, `${headForkId}.attribution.json`),
    );
    expect(headSidecar?.snapshot.promptCount).toBe(2);
    expect(
      await readSessionAttributionSidecarAsync(
        join(fixture.chatsDir, `${checkpointForkId}.attribution.json`),
      ),
    ).toBeUndefined();
    expect(warnings).toEqual([]);
  });
});

describe('tryAutoCompactOversizedTranscript', () => {
  it('returns false fast for a transcript under the index cap', async () => {
    const { records } = chainFixture();
    await writeFixture(records);
    const before = await readFile(fixture.filePath, 'utf8');
    expect(
      await tryAutoCompactOversizedTranscript({
        filePath: fixture.filePath,
        sessionId: SESSION_ID,
        runtimeBaseDir: fixture.runtimeBaseDir,
      }),
    ).toBe(false);
    expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
  });

  it('heals an oversized transcript whose projection fits under the cap', async () => {
    await writeOversizedFixture();
    expect(
      await tryAutoCompactOversizedTranscript({
        filePath: fixture.filePath,
        sessionId: SESSION_ID,
        runtimeBaseDir: fixture.runtimeBaseDir,
      }),
    ).toBe(true);
    expect((await stat(fixture.filePath)).size).toBeLessThan(TEST_INDEX_CAP);
  });

  it('returns false when the reclaimable bytes cannot bring it under the cap', async () => {
    const { records } = chainFixture();
    const padding = record(randomUUID(), null, {
      message: { role: 'user', content: 'x'.repeat(TEST_INDEX_CAP * 3) },
    });
    await writeFixture([padding, ...records]);
    const before = await readFile(fixture.filePath, 'utf8');
    expect(
      await tryAutoCompactOversizedTranscript({
        filePath: fixture.filePath,
        sessionId: SESSION_ID,
        runtimeBaseDir: fixture.runtimeBaseDir,
      }),
    ).toBe(false);
    expect(await readFile(fixture.filePath, 'utf8')).toBe(before);
  });

  it('returns false for a busy oversized transcript', async () => {
    await writeOversizedFixture();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: fixture.runtimeBaseDir,
      sessionId: SESSION_ID,
      transcriptPath: fixture.filePath,
      processKind: 'acp',
      reclaimPolicy: 'local',
      takeoverPolicy: 'never',
    });
    try {
      expect(
        await tryAutoCompactOversizedTranscript({
          filePath: fixture.filePath,
          sessionId: SESSION_ID,
          runtimeBaseDir: fixture.runtimeBaseDir,
        }),
      ).toBe(false);
    } finally {
      await lease.release();
    }
  });

  it('single-flights concurrent callers on the canonical path', async () => {
    await writeOversizedFixture();
    const options = {
      filePath: fixture.filePath,
      sessionId: SESSION_ID,
      runtimeBaseDir: fixture.runtimeBaseDir,
    };
    const results = await Promise.all([
      tryAutoCompactOversizedTranscript(options),
      tryAutoCompactOversizedTranscript({
        ...options,
        filePath: join(fixture.chatsDir, '.', `${SESSION_ID}.jsonl`),
      }),
    ]);
    expect(results).toEqual([true, true]);
    expect((await stat(fixture.filePath)).size).toBeLessThan(TEST_INDEX_CAP);
  });
});

describe('withTranscriptAutoCompact', () => {
  const params = () => ({
    filePath: fixture.filePath,
    fileIdentity: { dev: 0, ino: 0 },
    snapshotSize: TEST_INDEX_CAP + 1,
    lastUpdated: '2026-01-01T00:00:00.000Z',
    runtimeBaseDir: fixture.runtimeBaseDir,
  });

  it('retries once with the replaced file identity after a heal', async () => {
    await writeOversizedFixture();
    const seen: number[] = [];
    const result = await withTranscriptAutoCompact(params(), async (p) => {
      seen.push(p.snapshotSize);
      if (seen.length === 1) {
        throw new SessionTranscriptTooLargeError(
          SESSION_ID,
          p.snapshotSize,
          TEST_INDEX_CAP,
        );
      }
      return p;
    });
    expect(seen).toHaveLength(2);
    expect(result.snapshotSize).toBe((await stat(fixture.filePath)).size);
    expect(result.snapshotSize).toBeLessThan(TEST_INDEX_CAP);
    const identity = await stat(fixture.filePath);
    expect(result.fileIdentity).toEqual({
      dev: identity.dev,
      ino: identity.ino,
    });
  });

  it('rethrows the original 413 when nothing is reclaimable', async () => {
    await writeFixture([
      record(randomUUID(), null, {
        message: { role: 'user', content: 'x'.repeat(TEST_INDEX_CAP * 2) },
      }),
    ]);
    const error = new SessionTranscriptTooLargeError(
      SESSION_ID,
      TEST_INDEX_CAP + 1,
      TEST_INDEX_CAP,
    );
    let calls = 0;
    await expect(
      withTranscriptAutoCompact(params(), async () => {
        calls += 1;
        throw error;
      }),
    ).rejects.toBe(error);
    expect(calls).toBe(1);
  });

  it('does not heal a non-snapshot dimension', async () => {
    await writeOversizedFixture();
    const error = new SessionTranscriptTooLargeError(
      SESSION_ID,
      TEST_INDEX_CAP + 1,
      TEST_INDEX_CAP,
      { dimension: 'index', measuredBytes: 1, retryable: true },
    );
    let calls = 0;
    await expect(
      withTranscriptAutoCompact(params(), async () => {
        calls += 1;
        throw error;
      }),
    ).rejects.toBe(error);
    expect(calls).toBe(1);
  });

  it('rethrows unchanged errors', async () => {
    await writeFixture([record(randomUUID(), null)]);
    const error = new Error('boom');
    await expect(
      withTranscriptAutoCompact(params(), async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});
