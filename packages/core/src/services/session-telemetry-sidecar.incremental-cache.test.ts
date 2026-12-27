/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import {
  clearSessionTelemetrySidecarCacheForTest,
  getSessionTelemetrySidecarCacheStatsForTest,
  moveSessionTelemetrySidecar,
  readSessionTelemetrySidecarHookRecords,
  readSessionTelemetrySidecarRecords,
  removeSessionTelemetrySidecar,
  sessionTelemetrySidecarPath,
  statSessionTelemetrySidecar,
  writeSessionTelemetrySidecarRecords,
} from './session-telemetry-sidecar.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'telemetry-sidecar-cache-'),
  );
  tempDirs.push(dir);
  return dir;
}

function makeTelemetryRecord(
  uuid: string,
  parentUuid: string | null,
  uiEvent: Record<string, unknown>,
  sessionId = 's1',
): ChatRecord {
  return {
    uuid,
    parentUuid,
    sessionId,
    timestamp: '2026-12-18T00:00:00.000Z',
    type: 'system',
    subtype: 'ui_telemetry',
    cwd: '/project',
    version: '0.30.6',
    systemPayload: { uiEvent: uiEvent as never },
  };
}

function makeHookRecord(
  uuid: string,
  parentUuid: string,
  promptId: string,
  executionId: string,
  sessionId = 's1',
): ChatRecord {
  return makeTelemetryRecord(
    uuid,
    parentUuid,
    {
      'event.name': 'hook_lifecycle',
      v: 1,
      kind: 'hook',
      executionId,
      runtimeId: 'rt-1',
      sessionId,
      promptId,
      agentId: null,
      eventName: 'PreToolUse',
      hookType: 'command',
      source: 'project',
      name: 'check',
      startedAt: 100,
      phase: 'ended',
      endedAt: 110,
      durationMs: 10,
      outcome: 'success',
    },
    sessionId,
  );
}

// Holds the next fs.promises.open of targetPath so a test can interleave an
// unrelated write while a cached load is suspended mid-await. no-follow-open
// binds node:fs through the default import, so this spy intercepts it.
function gateNextOpenOf(targetPath: string): {
  opened: Promise<void>;
  release: () => void;
  restore: () => void;
} {
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let signalOpened!: () => void;
  const opened = new Promise<void>((resolve) => {
    signalOpened = resolve;
  });
  const realOpen = fs.promises.open;
  let armed = true;
  const spy = vi
    .spyOn(fs.promises, 'open')
    .mockImplementation(async (filePath, flags, mode) => {
      if (armed && filePath === targetPath) {
        armed = false;
        signalOpened();
        await gate;
      }
      return realOpen.call(fs.promises, filePath, flags, mode);
    });
  return { opened, release: releaseGate, restore: () => spy.mockRestore() };
}

function bulkTelemetryLines(targetBytes: number, tag: string): string[] {
  const lines: string[] = [];
  let bytes = 0;
  for (let i = 0; bytes < targetBytes; i += 1) {
    const line = `${JSON.stringify(
      makeTelemetryRecord(`${tag}-${i}`, 'a1', {
        'event.name': 'tool_call',
        note: 'x'.repeat(4000),
      }),
    )}\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line);
  }
  return lines;
}

function hookExecIds(records: ChatRecord[]): string[] {
  return records.map(
    (r) =>
      (r.systemPayload as unknown as { uiEvent: { executionId: string } })
        .uiEvent.executionId,
  );
}

beforeEach(() => {
  clearSessionTelemetrySidecarCacheForTest();
});

afterEach(() => {
  clearSessionTelemetrySidecarCacheForTest();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('session telemetry sidecar incremental LRU cache', () => {
  it('serves unchanged reads with zero I/O and incrementally reads only appended tail bytes', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');

    // Seed with ~20 KiB of records so incremental reads are unmistakably smaller than full reads.
    const seedRecords: ChatRecord[] = [];
    for (let i = 0; i < 40; i += 1) {
      seedRecords.push(
        makeTelemetryRecord(`t-${i}`, 'a1', {
          'event.name': 'qwen-code.api_response',
          execution_id: `exec-${i}`,
          note: 'x'.repeat(400),
        }),
      );
    }
    seedRecords.push(makeHookRecord('hk-1', 'a1', 'p1', 'hook-exec-1'));
    await fsp.writeFile(
      sidecarPath,
      `${seedRecords.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
    const initialSize = (await fsp.stat(sidecarPath)).size;
    expect(initialSize).toBeGreaterThan(16 * 1024);

    // 1. Cold read parses the full file once.
    const first = await readSessionTelemetrySidecarRecords(sidecarPath);
    expect(first).toHaveLength(seedRecords.length);
    const afterFull = getSessionTelemetrySidecarCacheStatsForTest();
    expect(afterFull.entries).toBe(1);
    expect(afterFull.fullReads).toBe(1);
    expect(afterFull.hits).toBe(0);
    expect(afterFull.incrementalReads).toBe(0);
    expect(afterFull.bytesReadTotal).toBe(initialSize);

    // 2. Second read with identical stat is a pure cache hit (0 bytes read).
    const second = await readSessionTelemetrySidecarHookRecords(
      sidecarPath,
      's1',
      'p1',
    );
    expect(second.map((r) => r.uuid)).toEqual(['hk-1']);
    const afterHit = getSessionTelemetrySidecarCacheStatsForTest();
    expect(afterHit.hits).toBe(1);
    expect(afterHit.fullReads).toBe(1);
    expect(afterHit.incrementalReads).toBe(0);
    expect(afterHit.bytesReadTotal).toBe(initialSize);

    // 3. Appending one new hook record reads only the new tail + fingerprint bytes.
    const appended = makeHookRecord('hk-2', 'a1', 'p1', 'hook-exec-2');
    const appendedLine = `${JSON.stringify(appended)}\n`;
    await fsp.appendFile(sidecarPath, appendedLine, 'utf8');

    const hooksAfterAppend = await readSessionTelemetrySidecarHookRecords(
      sidecarPath,
      's1',
      'p1',
    );
    expect(hooksAfterAppend.map((r) => r.uuid)).toEqual(['hk-1', 'hk-2']);
    const afterInc = getSessionTelemetrySidecarCacheStatsForTest();
    expect(afterInc.incrementalReads).toBe(1);
    expect(afterInc.fullReads).toBe(1);
    const bytesAdded = afterInc.bytesReadTotal - afterHit.bytesReadTotal;
    expect(bytesAdded).toBeLessThan(2048);
    expect(bytesAdded).toBeLessThan(initialSize / 8);
  });

  it('falls back to full re-read on truncation, inode replacement, mtime rollback, and in-place overwrite', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');

    const r1 = makeTelemetryRecord('t1', 'a1', {
      'event.name': 'tool_call',
      payload: 'a'.repeat(200),
    });
    const r2 = makeTelemetryRecord('t2', 'a1', {
      'event.name': 'tool_call',
      payload: 'b'.repeat(200),
    });
    await fsp.writeFile(
      sidecarPath,
      `${JSON.stringify(r1)}\n${JSON.stringify(r2)}\n`,
      'utf8',
    );
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t1', 't2']);
    expect(getSessionTelemetrySidecarCacheStatsForTest().fullReads).toBe(1);

    // Case A: Truncation to a shorter file triggers full re-read.
    await fsp.writeFile(sidecarPath, `${JSON.stringify(r1)}\n`, 'utf8');
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t1']);
    expect(getSessionTelemetrySidecarCacheStatsForTest().fullReads).toBe(2);

    // Case B: In-place overwrite (same inode, longer content, newer mtime)
    // detected via head/tail fingerprint mismatch.
    const replaced1 = makeTelemetryRecord('t-replaced-1', 'a1', {
      'event.name': 'tool_call',
      payload: 'z'.repeat(250),
    });
    const replaced2 = makeTelemetryRecord('t-replaced-2', 'a1', {
      'event.name': 'tool_call',
      payload: 'y'.repeat(250),
    });
    const fh = await fsp.open(sidecarPath, 'r+');
    try {
      const payload = `${JSON.stringify(replaced1)}\n${JSON.stringify(replaced2)}\n`;
      await fh.truncate(0);
      await fh.writeFile(payload, 'utf8');
    } finally {
      await fh.close();
    }
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t-replaced-1', 't-replaced-2']);
    expect(getSessionTelemetrySidecarCacheStatsForTest().fullReads).toBe(3);

    // Case C: mtime rollback triggers full re-read.
    const statNow = await fsp.stat(sidecarPath);
    const earlierSec = statNow.mtimeMs / 1000 - 10;
    await fsp.utimes(sidecarPath, earlierSec, earlierSec);
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t-replaced-1', 't-replaced-2']);
    expect(getSessionTelemetrySidecarCacheStatsForTest().fullReads).toBe(4);

    // Case D: Atomic replacement via writeSessionTelemetrySidecarRecords invalidates cache.
    const r3 = makeTelemetryRecord('t3', 'a1', { 'event.name': 'tool_call' });
    await writeSessionTelemetrySidecarRecords(sidecarPath, [r3]);
    expect(getSessionTelemetrySidecarCacheStatsForTest().entries).toBe(0);
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t3']);
    expect(getSessionTelemetrySidecarCacheStatsForTest().fullReads).toBe(5);
  });

  it('handles torn tail writes without duplicating or dropping records once the newline arrives', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');

    const r1 = makeTelemetryRecord('t1', 'a1', { 'event.name': 'tool_call' });
    const r2 = makeTelemetryRecord('t2', 'a1', { 'event.name': 'tool_call' });
    const r2Json = JSON.stringify(r2);
    const splitAt = Math.floor(r2Json.length / 2);

    // Write complete r1 + half of r2 (no newline).
    await fsp.writeFile(
      sidecarPath,
      `${JSON.stringify(r1)}\n${r2Json.slice(0, splitAt)}`,
      'utf8',
    );
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t1']);

    // Complete r2 + newline.
    await fsp.appendFile(sidecarPath, `${r2Json.slice(splitAt)}\n`, 'utf8');
    expect(
      (await readSessionTelemetrySidecarRecords(sidecarPath)).map(
        (r) => r.uuid,
      ),
    ).toEqual(['t1', 't2']);
    expect(getSessionTelemetrySidecarCacheStatsForTest().incrementalReads).toBe(
      1,
    );
  });

  it('evicts oldest entries beyond LRU capacity and clears cache on remove/move', async () => {
    const dir = await makeTempDir();
    for (let i = 0; i < 70; i += 1) {
      const p = sessionTelemetrySidecarPath(dir, `s-${i}`);
      await fsp.writeFile(
        p,
        `${JSON.stringify(makeTelemetryRecord(`t-${i}`, 'a1', { 'event.name': 'tool_call' }, `s-${i}`))}\n`,
        'utf8',
      );
      await readSessionTelemetrySidecarRecords(p);
    }
    expect(getSessionTelemetrySidecarCacheStatsForTest().entries).toBe(64);

    const movedFrom = sessionTelemetrySidecarPath(dir, 's-69');
    const movedTo = sessionTelemetrySidecarPath(dir, 's-moved');
    moveSessionTelemetrySidecar(movedFrom, movedTo);
    expect((await statSessionTelemetrySidecar(movedFrom)).exists).toBe(false);
    expect((await statSessionTelemetrySidecar(movedTo)).exists).toBe(true);
    expect(
      (await readSessionTelemetrySidecarRecords(movedTo)).map((r) => r.uuid),
    ).toEqual(['t-69']);

    removeSessionTelemetrySidecar(movedTo);
    expect(await readSessionTelemetrySidecarRecords(movedTo)).toEqual([]);
  });

  it('serializes concurrent incremental reads without duplicating newly appended records', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    const r1 = makeHookRecord('hk-1', 'a1', 'p1', 'exec-1');
    await fsp.writeFile(sidecarPath, `${JSON.stringify(r1)}\n`, 'utf8');
    expect(
      (
        await readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1')
      ).map((r) => r.uuid),
    ).toEqual(['hk-1']);

    const r2 = makeHookRecord('hk-2', 'a1', 'p1', 'exec-2');
    await fsp.appendFile(sidecarPath, `${JSON.stringify(r2)}\n`, 'utf8');

    const results = await Promise.all([
      readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
    ]);
    for (const batch of results) {
      expect(batch.map((r) => r.uuid)).toEqual(['hk-1', 'hk-2']);
    }
    const stats = getSessionTelemetrySidecarCacheStatsForTest();
    expect(stats.incrementalReads).toBe(1);
    expect(stats.hits).toBe(3);
  });

  it('skips async open and lstat for absent sidecars while failing closed on dangling symlinks', async () => {
    const dir = await makeTempDir();
    const missingPath = sessionTelemetrySidecarPath(dir, 'absent');
    const openSpy = vi.spyOn(fs.promises, 'open');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    try {
      expect(await readSessionTelemetrySidecarRecords(missingPath)).toEqual([]);
      expect(openSpy).not.toHaveBeenCalled();
      expect(lstatSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }

    if (process.platform !== 'win32') {
      const danglingLink = sessionTelemetrySidecarPath(dir, 'dangling');
      fs.symlinkSync(path.join(dir, 'does-not-exist.json'), danglingLink);
      await expect(
        readSessionTelemetrySidecarRecords(danglingLink, undefined, {
          throwOnReadError: true,
        }),
      ).rejects.toMatchObject({ code: 'ELOOP' });
      expect(await readSessionTelemetrySidecarRecords(danglingLink)).toEqual(
        [],
      );
    }
  });

  it('full-rereads a same-size middle in-place rewrite that leaves the head/tail fingerprints intact', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    const seed: ChatRecord[] = [];
    for (let i = 0; i < 40; i += 1) {
      seed.push(
        makeTelemetryRecord(`t-${i}`, 'a1', {
          'event.name': 'qwen-code.api_response',
          execution_id: `exec-${i}`,
          note: 'x'.repeat(400),
        }),
      );
    }
    seed.push(makeHookRecord('hk-1', 'a1', 'p1', 'exec-old'));
    const original = `${seed.map((r) => JSON.stringify(r)).join('\n')}\n`;
    await fsp.writeFile(sidecarPath, original, 'utf8');
    const execIds = (records: ChatRecord[]) =>
      records.map(
        (r) =>
          (r.systemPayload as unknown as { uiEvent: { executionId: string } })
            .uiEvent.executionId,
      );
    expect(
      execIds(
        await readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      ),
    ).toEqual(['exec-old']);
    const before = getSessionTelemetrySidecarCacheStatsForTest();

    // Equal-length middle rewrite, same inode, outside both fingerprints.
    const rewritten = original.replace('exec-old', 'exec-new');
    expect(rewritten.length).toBe(original.length);
    const fh = await fsp.open(sidecarPath, 'r+');
    try {
      await fh.writeFile(rewritten, 'utf8');
    } finally {
      await fh.close();
    }
    const st = await fsp.stat(sidecarPath);
    const future = new Date(st.mtimeMs + 10_000);
    await fsp.utimes(sidecarPath, future, future);

    expect(
      execIds(
        await readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      ),
    ).toEqual(['exec-new']);
    const after = getSessionTelemetrySidecarCacheStatsForTest();
    expect(after.fullReads).toBe(before.fullReads + 1);
    expect(after.incrementalReads).toBe(before.incrementalReads);
  });

  it('accounts grown entry bytes when an unrelated session bumps the invalidation generation mid-load', async () => {
    const dir = await makeTempDir();
    const pathA = sessionTelemetrySidecarPath(dir, 'sA');
    const pathB = sessionTelemetrySidecarPath(dir, 'sB');
    await fsp.writeFile(
      pathA,
      `${JSON.stringify(makeHookRecord('hk-a1', 'a1', 'p1', 'exec-a1', 'sA'))}\n`,
      'utf8',
    );
    expect(
      (await readSessionTelemetrySidecarRecords(pathA)).map((r) => r.uuid),
    ).toEqual(['hk-a1']);
    const before = getSessionTelemetrySidecarCacheStatsForTest();
    expect(before.entries).toBe(1);

    const appendedLine = `${JSON.stringify(makeHookRecord('hk-a2', 'a1', 'p1', 'exec-a2', 'sA'))}\n`;
    await fsp.appendFile(pathA, appendedLine, 'utf8');

    const gate = gateNextOpenOf(pathA);
    try {
      const load = readSessionTelemetrySidecarHookRecords(pathA, 'sA', 'p1');
      await gate.opened;
      // Unrelated session B invalidates while A's incremental load is mid-await.
      await writeSessionTelemetrySidecarRecords(pathB, [
        makeHookRecord('hk-b1', 'a1', 'p1', 'exec-b1', 'sB'),
      ]);
      gate.release();
      expect((await load).map((r) => r.uuid)).toEqual(['hk-a1', 'hk-a2']);
    } finally {
      gate.restore();
    }

    const after = getSessionTelemetrySidecarCacheStatsForTest();
    expect(after.incrementalReads).toBe(1);
    expect(after.entries).toBe(1);
    const appendedEstimate =
      Buffer.byteLength(appendedLine.trim(), 'utf8') * 3 + 128;
    expect(after.totalBytes).toBe(before.totalBytes + appendedEstimate);
  });

  it('still evicts a grown entry past the 16 MiB entry cap when an unrelated session invalidates mid-load', async () => {
    const dir = await makeTempDir();
    const pathA = sessionTelemetrySidecarPath(dir, 'sA');
    const pathB = sessionTelemetrySidecarPath(dir, 'sB');
    const estimateOfLine = (line: string): number =>
      Buffer.byteLength(line.trim(), 'utf8') * 3 + 128;
    const fillerLine = (i: number): string =>
      `${JSON.stringify(
        makeTelemetryRecord(
          `t-${i}`,
          'a1',
          { 'event.name': 'qwen-code.api_response', note: 'x'.repeat(400) },
          'sA',
        ),
      )}\n`;

    const seedLines = [
      `${JSON.stringify(makeHookRecord('hk-seed', 'a1', 'p1', 'exec-seed', 'sA'))}\n`,
    ];
    let seedEstimate = 256 + estimateOfLine(seedLines[0]!);
    for (let i = 0; seedEstimate < 15 * 1024 * 1024; i += 1) {
      const line = fillerLine(i);
      seedLines.push(line);
      seedEstimate += estimateOfLine(line);
    }
    await fsp.writeFile(pathA, seedLines.join(''), 'utf8');
    expect((await fsp.stat(pathA)).size).toBeLessThan(8 * 1024 * 1024);
    expect((await readSessionTelemetrySidecarRecords(pathA)).length).toBe(
      seedLines.length,
    );
    const before = getSessionTelemetrySidecarCacheStatsForTest();
    expect(before.entries).toBe(1);
    expect(before.totalBytes).toBe(seedEstimate);

    const appendLines = [
      `${JSON.stringify(makeHookRecord('hk-appended', 'a1', 'p1', 'exec-appended', 'sA'))}\n`,
    ];
    let grownEstimate = seedEstimate + estimateOfLine(appendLines[0]!);
    for (let i = 0; grownEstimate <= 16 * 1024 * 1024; i += 1) {
      const line = fillerLine(100_000 + i);
      appendLines.push(line);
      grownEstimate += estimateOfLine(line);
    }
    await fsp.appendFile(pathA, appendLines.join(''), 'utf8');
    expect((await fsp.stat(pathA)).size).toBeLessThan(8 * 1024 * 1024);

    const gate = gateNextOpenOf(pathA);
    try {
      const load = readSessionTelemetrySidecarHookRecords(pathA, 'sA', 'p1');
      await gate.opened;
      await writeSessionTelemetrySidecarRecords(pathB, [
        makeHookRecord('hk-b1', 'a1', 'p1', 'exec-b1', 'sB'),
      ]);
      gate.release();
      expect((await load).map((r) => r.uuid)).toEqual([
        'hk-seed',
        'hk-appended',
      ]);
    } finally {
      gate.restore();
    }

    const after = getSessionTelemetrySidecarCacheStatsForTest();
    expect(after.incrementalReads).toBe(1);
    expect(after.entries).toBe(0);
    expect(after.totalBytes).toBe(0);
  });

  it('full-rereads a warm entry replaced cross-process via temp+rename even when the tail looks append-only', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    const seed: ChatRecord[] = [
      makeTelemetryRecord('t-head', 'a1', {
        'event.name': 'tool_call',
        note: 'h'.repeat(400),
      }),
      makeHookRecord('hk-1', 'a1', 'p1', 'exec-old'),
    ];
    for (let i = 0; i < 40; i += 1) {
      seed.push(
        makeTelemetryRecord(`t-${i}`, 'a1', {
          'event.name': 'tool_call',
          note: 'x'.repeat(400),
        }),
      );
    }
    const original = `${seed.map((r) => JSON.stringify(r)).join('\n')}\n`;
    await fsp.writeFile(sidecarPath, original, 'utf8');
    expect(
      hookExecIds(
        await readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      ),
    ).toEqual(['exec-old']);
    const before = getSessionTelemetrySidecarCacheStatsForTest();
    expect(before.entries).toBe(1);

    // Cross-process-style atomic replacement: identical head/tail fingerprint
    // bytes, larger size, newer mtime — only dev/ino reveals the inode swap.
    const replaced =
      original.replace('exec-old', 'exec-new') +
      `${JSON.stringify(makeHookRecord('hk-2', 'a1', 'p1', 'exec-appended'))}\n`;
    const tempPath = path.join(dir, 'replacement.tmp');
    fs.writeFileSync(tempPath, replaced, 'utf8');
    const futureSec = (await fsp.stat(sidecarPath)).mtimeMs / 1000 + 10;
    fs.utimesSync(tempPath, futureSec, futureSec);
    fs.renameSync(tempPath, sidecarPath);

    expect(
      hookExecIds(
        await readSessionTelemetrySidecarHookRecords(sidecarPath, 's1', 'p1'),
      ),
    ).toEqual(['exec-new', 'exec-appended']);
    const after = getSessionTelemetrySidecarCacheStatsForTest();
    expect(after.fullReads).toBe(before.fullReads + 1);
    expect(after.incrementalReads).toBe(before.incrementalReads);
    expect(after.entries).toBe(1);
  });

  it('bypasses the cache and evicts the warm entry when an append grows the sidecar past 8 MiB', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    const seedLines = [
      `${JSON.stringify(makeHookRecord('hk-seed', 'a1', 'p1', 'exec-seed'))}\n`,
      ...bulkTelemetryLines(4.5 * 1024 * 1024, 'seed'),
    ];
    await fsp.writeFile(sidecarPath, seedLines.join(''), 'utf8');
    expect((await readSessionTelemetrySidecarRecords(sidecarPath)).length).toBe(
      seedLines.length,
    );
    const warm = getSessionTelemetrySidecarCacheStatsForTest();
    expect(warm.entries).toBe(1);
    expect(warm.fullReads).toBe(1);

    const appendLines = [
      `${JSON.stringify(makeHookRecord('hk-appended', 'a1', 'p1', 'exec-appended'))}\n`,
      ...bulkTelemetryLines(3.6 * 1024 * 1024, 'grow'),
    ];
    await fsp.appendFile(sidecarPath, appendLines.join(''), 'utf8');
    expect((await fsp.stat(sidecarPath)).size).toBeGreaterThan(8 * 1024 * 1024);

    // The fast-path bypass must stream without a cached-load open: exactly
    // one async open (the streaming reader's), not two.
    const openSpy = vi.spyOn(fs.promises, 'open');
    const hooks = await readSessionTelemetrySidecarHookRecords(
      sidecarPath,
      's1',
      'p1',
    );
    const openCalls = openSpy.mock.calls.length;
    openSpy.mockRestore();
    expect(hooks.map((r) => r.uuid)).toEqual(['hk-seed', 'hk-appended']);
    expect(openCalls).toBe(1);
    const after = getSessionTelemetrySidecarCacheStatsForTest();
    expect(after.entries).toBe(0);
    expect(after.totalBytes).toBe(0);
    expect(after.hits).toBe(warm.hits);
    expect(after.fullReads).toBe(warm.fullReads);
    expect(after.incrementalReads).toBe(warm.incrementalReads);
    expect(after.bytesReadTotal).toBe(warm.bytesReadTotal);
  });

  it('bypasses the cache when the sidecar grows past 8 MiB between the fast stat and the open', async () => {
    const dir = await makeTempDir();
    const sidecarPath = sessionTelemetrySidecarPath(dir, 's1');
    const seedLines = [
      `${JSON.stringify(makeHookRecord('hk-seed', 'a1', 'p1', 'exec-seed'))}\n`,
      ...bulkTelemetryLines(4.5 * 1024 * 1024, 'seed'),
    ];
    await fsp.writeFile(sidecarPath, seedLines.join(''), 'utf8');

    const gate = gateNextOpenOf(sidecarPath);
    try {
      const load = readSessionTelemetrySidecarHookRecords(
        sidecarPath,
        's1',
        'p1',
      );
      await gate.opened;
      await fsp.appendFile(
        sidecarPath,
        [
          `${JSON.stringify(makeHookRecord('hk-appended', 'a1', 'p1', 'exec-appended'))}\n`,
          ...bulkTelemetryLines(3.6 * 1024 * 1024, 'grow'),
        ].join(''),
        'utf8',
      );
      gate.release();
      expect((await load).map((r) => r.uuid)).toEqual([
        'hk-seed',
        'hk-appended',
      ]);
    } finally {
      gate.restore();
    }

    const after = getSessionTelemetrySidecarCacheStatsForTest();
    expect(after.entries).toBe(0);
    expect(after.hits).toBe(0);
    expect(after.fullReads).toBe(0);
    expect(after.incrementalReads).toBe(0);
    expect(after.bytesReadTotal).toBe(0);
  });
});
