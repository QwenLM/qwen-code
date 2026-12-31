/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PrWatchEvalState } from './pr-watch-evaluator.js';
import {
  listPrWatchDiagnostics,
  prWatchFilePath,
  readPrWatchFile,
  writePrWatchState,
  type PrWatchIdentity,
} from './pr-watch-store.js';

const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};

function evalState(over: Partial<PrWatchEvalState> = {}): PrWatchEvalState {
  return {
    startedAt: '2026-12-18T00:00:00.000Z',
    failedChecks: [],
    passed: false,
    passedChecks: [],
    checksPending: true,
    checksAwaitedSince: '2026-12-18T00:00:00.000Z',
    conflicting: false,
    ...over,
  };
}

describe('listPrWatchDiagnostics', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-diagnostics-'));
  });

  afterEach(() => {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  it('returns an empty snapshot without creating a missing watch directory', async () => {
    const missing = path.join(dir, 'missing-store');
    const snapshot = await listPrWatchDiagnostics(missing, {
      now: Date.parse('2026-12-18T01:00:00.000Z'),
    });
    expect(existsSync(missing)).toBe(false);
    expect(snapshot).toEqual({
      v: 1,
      now: '2026-12-18T01:00:00.000Z',
      watches: [],
      unreadableCount: 0,
      invalidCount: 0,
      truncated: false,
    });
  });

  it('projects only read-only diagnostic fields from valid state files', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: '2026-12-18T00:05:00.000Z',
      detailObservedAt: '2026-12-18T00:04:00.000Z',
      state: 'open',
      checks: 'pending',
      evalState: evalState({ awaitingBaseline: 'checks' }),
      pending: [
        {
          type: 'checks_passed',
          key: 'k1',
          summary: 'checks passed',
          detectedAt: '2026-12-18T00:01:00.000Z',
        },
        {
          type: 'checks_passed',
          key: 'k2',
          summary: 'checks passed again',
          detectedAt: '2026-12-18T00:02:00.000Z',
        },
        {
          type: 'no_checks',
          key: 'k3',
          summary: 'no checks',
          detectedAt: '2026-12-18T00:03:00.000Z',
        },
      ],
      endedWatch: evalState(),
    });

    const snapshot = await listPrWatchDiagnostics(dir);
    expect(snapshot.unreadableCount).toBe(0);
    expect(snapshot.invalidCount).toBe(0);
    expect(snapshot.watches).toEqual([
      {
        key: 'github.com/owner/repo#42',
        observedAt: '2026-12-18T00:05:00.000Z',
        detailObservedAt: '2026-12-18T00:04:00.000Z',
        eval: {
          awaitingBaseline: 'checks',
          checksPending: true,
          checksAwaitedSince: '2026-12-18T00:00:00.000Z',
        },
        ended: true,
        pendingCount: 3,
        pendingKinds: ['checks_passed', 'no_checks'],
      },
    ]);
  });

  it('omits the initial all-baseline wait flag that the surface does not consume', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: '2026-12-18T00:05:00.000Z',
      evalState: evalState({ awaitingBaseline: 'all' }),
    });
    const snapshot = await listPrWatchDiagnostics(dir);
    expect(snapshot.watches).toEqual([
      {
        key: 'github.com/owner/repo#42',
        observedAt: '2026-12-18T00:05:00.000Z',
        eval: {
          checksPending: true,
          checksAwaitedSince: '2026-12-18T00:00:00.000Z',
        },
        ended: false,
        pendingCount: 0,
        pendingKinds: [],
      },
    ]);
  });

  it('counts corrupt, misplaced, and unreadable files without leaking paths', async () => {
    const misplaced: PrWatchIdentity = {
      host: 'github.com',
      repo: 'owner/other',
      number: 7,
    };
    writeFileSync(
      prWatchFilePath(dir, identity),
      JSON.stringify({
        pr: misplaced,
        observedAt: '2026-12-18T00:00:00.000Z',
      }),
    );
    writeFileSync(path.join(dir, `${'b'.repeat(40)}.json`), '{not json');
    const target = path.join(dir, 'target.json');
    writeFileSync(target, '{}');
    symlinkSync(target, path.join(dir, `${'c'.repeat(40)}.json`));
    writeFileSync(path.join(dir, 'owner.pid'), '{"pid":1}');
    writeFileSync(path.join(dir, 'README'), 'ignored');

    const snapshot = await listPrWatchDiagnostics(dir);
    expect(snapshot.watches).toEqual([]);
    expect(snapshot.invalidCount).toBe(2);
    expect(snapshot.unreadableCount).toBe(1);
    expect(JSON.stringify(snapshot)).not.toContain(dir);
  });

  it('caps the number of returned watches and marks truncation', async () => {
    for (let number = 1; number <= 3; number += 1) {
      const id = { ...identity, number };
      await writePrWatchState(dir, id, {
        pr: id,
        observedAt: '2026-12-18T00:00:00.000Z',
      });
    }
    const snapshot = await listPrWatchDiagnostics(dir, { maxWatches: 2 });
    expect(snapshot.watches).toHaveLength(2);
    expect(snapshot.truncated).toBe(true);
  });

  it('marks an unreadable store directory unavailable rather than throwing', async () => {
    const fileAsDir = path.join(dir, 'not-a-directory');
    writeFileSync(fileAsDir, 'x');
    const snapshot = await listPrWatchDiagnostics(fileAsDir);
    expect(snapshot).toMatchObject({
      v: 1,
      watches: [],
      unreadableCount: 0,
      invalidCount: 0,
      truncated: false,
      unavailable: true,
    });
  });

  it('projects every state file across multiple bounded read batches', async () => {
    for (let number = 1; number <= 18; number += 1) {
      const id = { ...identity, number };
      await writePrWatchState(dir, id, {
        pr: id,
        observedAt: '2026-12-18T00:00:00.000Z',
      });
    }
    const snapshot = await listPrWatchDiagnostics(dir);
    expect(snapshot.watches).toHaveLength(18);
    expect(snapshot.watches.map((entry) => entry.key)).toEqual(
      Array.from(
        { length: 18 },
        (_, index) => `github.com/owner/repo#${index + 1}`,
      ).sort(),
    );
  });

  it('skips the raw digest only when diagnostics request it', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: '2026-12-18T00:00:00.000Z',
    });
    const filePath = prWatchFilePath(dir, identity);
    const withDigest = await readPrWatchFile(filePath);
    expect(withDigest.kind).toBe('state');
    if (withDigest.kind !== 'state') throw new Error('unreachable');
    expect(withDigest.rawDigest).toMatch(/^[0-9a-f]{64}$/);
    const withoutDigest = await readPrWatchFile(filePath, undefined, {
      digest: false,
    });
    expect(withoutDigest.kind).toBe('state');
    if (withoutDigest.kind !== 'state') throw new Error('unreachable');
    expect(withoutDigest.rawDigest).toBe('');
  });
});
