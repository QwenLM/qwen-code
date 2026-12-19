/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPidfileProcessToken } from '@qwen-code/serve/support/commands/channel/pidfile.js';
import {
  buildPrWatchOwnerRecord,
  claimPrWatchOwnership,
  defaultPrWatchDir,
  deletePrWatchState,
  parsePrWatchAuditState,
  parsePrWatchState,
  PR_WATCH_AUDIT_MODEL_ID_MAX_LENGTH,
  PR_WATCH_AUDIT_SUMMARY_MAX_LENGTH,
  PR_WATCH_CI_FIRED_CAP,
  PR_WATCH_DELIVERED_CAP,
  PR_WATCH_PENDING_CAP,
  prWatchFileKey,
  updatePrWatchAuditState,
  prWatchFilePath,
  prWatchOwnerPath,
  readPrWatchState,
  releaseOwnedPrWatch,
  releasePrWatchOwnership,
  sweepPrWatchTempFiles,
  writePrWatchState,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};

function minimalState(overrides: Partial<PrWatchState> = {}): PrWatchState {
  return { pr: identity, ...overrides };
}

describe('pr-watch-store', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-store-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  it('derives a lowercased identity key and a 40-hex file name', () => {
    expect(
      prWatchFileKey({ host: 'GitHub.com', repo: 'Owner/Repo', number: 42 }),
    ).toBe('github.com/owner/repo#42');
    const filePath = prWatchFilePath(dir, identity);
    expect(path.basename(filePath)).toMatch(/^[0-9a-f]{40}\.json$/);
    expect(prWatchFilePath(dir, identity)).toBe(filePath);
    expect(defaultPrWatchDir()).toContain(path.join('serve', 'pr-watch'));
  });

  it('parses a minimal state and rejects identity mismatches', () => {
    expect(parsePrWatchState(minimalState(), identity)).toEqual(minimalState());
    expect(
      parsePrWatchState(minimalState(), { ...identity, number: 43 }),
    ).toBeNull();
    expect(parsePrWatchState({ pr: { ...identity, number: 0 } })).toBeNull();
  });

  it('round-trips the branch refs a stacked PR needs outside the listing window', () => {
    const rich = minimalState({
      state: 'open',
      headRefName: 'feat/down',
      baseRefName: 'feat/up',
    });

    expect(parsePrWatchState(rich, identity)).toEqual(rich);
  });

  it.each([
    ['an over-long head ref', { headRefName: 'x'.repeat(256) }],
    ['an over-long base ref', { baseRefName: 'x'.repeat(256) }],
    ['a control character in the head ref', { headRefName: 'feat/a\nb' }],
    ['a control character in the base ref', { baseRefName: 'feat/a\u0000b' }],
    ['a non-string head ref', { headRefName: 42 }],
    ['a non-string base ref', { baseRefName: false }],
    ['an empty head ref', { headRefName: '' }],
  ] as ReadonlyArray<readonly [string, Record<string, unknown>]>)(
    'refuses %s',
    (_label, patch) => {
      // Deliberately malformed: the validator reads untrusted JSON off disk.
      expect(
        parsePrWatchState(minimalState(patch as never), identity),
      ).toBeNull();
    },
  );

  it('round-trips the UI activity snapshot fields', () => {
    const rich = minimalState({
      observedAt: '2026-12-01T10:01:00Z',
      detailObservedAt: '2026-12-01T10:00:00Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'failing',
      failingChecks: ['CI / unit', 'CI / integration'],
      pendingChecks: ['CI / e2e'],
      pendingChecksTotal: 3,
      mergeable: 'conflicting',
      mergeableObserved: 'unknown',
      latestComment: {
        id: 'PRRC_abc',
        createdAt: '2026-12-01T09:59:00Z',
        author: 'octocat',
      },
    });
    expect(parsePrWatchState(rich, identity)).toEqual(rich);
    expect(
      parsePrWatchState(minimalState({ commentsChangedAt: 'invalid' })),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({ latestComment: { id: 'x', createdAt: 'invalid' } }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({ pendingChecks: ['a', 'b', 'c', 'd', 'e', 'f'] }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(minimalState({ pendingChecksTotal: 0 })),
    ).toBeNull();
  });

  it('enforces the durable caps and pending shape', () => {
    expect(
      parsePrWatchState(
        minimalState({
          ciFired: Array.from(
            { length: PR_WATCH_CI_FIRED_CAP + 1 },
            (_, i) => `h${i}`,
          ),
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          delivered: Array.from(
            { length: PR_WATCH_DELIVERED_CAP + 1 },
            (_, i) => `k${i}`,
          ),
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          pending: Array.from({ length: PR_WATCH_PENDING_CAP + 1 }, (_, i) => ({
            type: 'head_change' as const,
            key: `k${i}`,
            summary: 's',
            detectedAt: new Date().toISOString(),
          })),
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          pending: [
            {
              type: 'head_change',
              key: 'k',
              summary: 's',
              detectedAt: new Date().toISOString(),
              served: ['review', 'bogus' as never],
            },
          ],
        }),
      ),
    ).toBeNull();
  });

  it('reads absent, invalid, and valid files distinctly', async () => {
    expect(await readPrWatchState(dir, identity)).toEqual({ kind: 'absent' });
    const filePath = prWatchFilePath(dir, identity);
    writeFileSync(filePath, '{not json');
    expect(await readPrWatchState(dir, identity)).toEqual({
      kind: 'invalid',
      filePath,
    });
    writeFileSync(filePath, JSON.stringify(minimalState({ headSha: 'abc' })));
    const result = await readPrWatchState(dir, identity);
    expect(result.kind).toBe('state');
    if (result.kind === 'state') expect(result.state.headSha).toBe('abc');
  });

  it('fails closed when the watch path is not a regular file', async () => {
    const filePath = prWatchFilePath(dir, identity);
    mkdirSync(filePath);
    const result = await readPrWatchState(dir, identity);
    expect(result.kind).toBe('error');
    if (result.kind === 'error') {
      expect((result.error as NodeJS.ErrnoException).code).toBe('ENOTREG');
    }
  });

  it('accepts arrays at exactly the durable caps', () => {
    expect(
      parsePrWatchState(
        minimalState({
          ciFired: Array.from(
            { length: PR_WATCH_CI_FIRED_CAP },
            (_, i) => `h${i}`,
          ),
          delivered: Array.from(
            { length: PR_WATCH_DELIVERED_CAP },
            (_, i) => `k${i}`,
          ),
          pending: Array.from({ length: PR_WATCH_PENDING_CAP }, (_, i) => ({
            type: 'head_change' as const,
            key: `p${i}`,
            summary: 's',
            detectedAt: new Date().toISOString(),
          })),
        }),
      ),
    ).not.toBeNull();
  });

  it('round-trips a state and refuses invalid writes without touching the old file', async () => {
    const state = minimalState({
      observedAt: new Date().toISOString(),
      state: 'open',
      headSha: 'abc',
      checks: 'passing',
      pending: [
        {
          type: 'head_change',
          key: 'pr-state:github.com/owner/repo#42:head_change:abc',
          summary: 'head moved',
          detectedAt: new Date().toISOString(),
        },
      ],
    });
    await writePrWatchState(dir, identity, state);
    const result = await readPrWatchState(dir, identity);
    expect(result.kind).toBe('state');
    if (result.kind === 'state') expect(result.state).toEqual(state);
    await expect(
      writePrWatchState(dir, identity, {
        ...state,
        pr: { ...identity, number: 43 },
      }),
    ).rejects.toThrow(/invalid PR watch state/);
    const after = await readPrWatchState(dir, identity);
    expect(after.kind).toBe('state');
    if (after.kind === 'state') expect(after.state).toEqual(state);
  });

  it('flushes atomically via async FileHandle.sync() before renaming into place', async () => {
    const events: string[] = [];
    const realOpen = fsPromises.open;
    const openSpy = vi
      .spyOn(fsPromises, 'open')
      .mockImplementation(async (filePath, flags, mode) => {
        const handle = await realOpen(filePath, flags, mode);
        const realWrite = handle.write.bind(handle);
        vi.spyOn(handle, 'write').mockImplementation(((...args: unknown[]) => {
          events.push('write');
          return (realWrite as (...a: unknown[]) => unknown)(...args);
        }) as typeof handle.write);
        const realSync = handle.sync.bind(handle);
        vi.spyOn(handle, 'sync').mockImplementation(async () => {
          events.push('sync');
          return realSync();
        });
        return handle;
      });
    const realRename = fsPromises.rename;
    const renameSpy = vi
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath) => {
        events.push('rename');
        return realRename(oldPath, newPath);
      });
    try {
      await writePrWatchState(
        dir,
        identity,
        minimalState({ headSha: 'durable' }),
      );
      expect(events).toEqual(['write', 'sync', 'rename']);
      const stored = await readPrWatchState(dir, identity);
      expect(stored.kind).toBe('state');
      if (stored.kind === 'state') expect(stored.state.headSha).toBe('durable');
    } finally {
      openSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it('deletes only an existing regular watch file', async () => {
    expect(await deletePrWatchState(dir, identity)).toBe(false);
    await writePrWatchState(dir, identity, minimalState());
    expect(await deletePrWatchState(dir, identity)).toBe(true);
    expect(await readPrWatchState(dir, identity)).toEqual({ kind: 'absent' });
  });

  it('skips deletion when expectedDigest no longer matches a concurrently updated state', async () => {
    const t0 = '2026-12-01T10:00:00.000Z';
    await writePrWatchState(dir, identity, minimalState({ observedAt: t0 }));
    const first = await readPrWatchState(dir, identity);
    expect(first.kind).toBe('state');
    if (first.kind !== 'state') return;

    // Update lastBoundAt while keeping observedAt identical: digest still changes.
    await writePrWatchState(
      dir,
      identity,
      minimalState({ observedAt: t0, lastBoundAt: '2026-12-01T10:05:00.000Z' }),
    );
    expect(
      await deletePrWatchState(dir, identity, {
        expectedDigest: first.rawDigest,
      }),
    ).toBe(false);
    const preserved = await readPrWatchState(dir, identity);
    expect(preserved.kind).toBe('state');
    if (preserved.kind !== 'state') return;
    expect(preserved.state.lastBoundAt).toBe('2026-12-01T10:05:00.000Z');

    expect(
      await deletePrWatchState(dir, identity, {
        expectedDigest: preserved.rawDigest,
      }),
    ).toBe(true);
    expect(await readPrWatchState(dir, identity)).toEqual({ kind: 'absent' });
  });

  it('sweeps only stale crash temp files and preserves fresh in-flight temps', async () => {
    const filePath = prWatchFilePath(dir, identity);
    const staleTemp = path.join(
      dir,
      `.${path.basename(filePath)}.11111111-2222-3333-4444-555555555555.tmp`,
    );
    const freshTemp = path.join(
      dir,
      `.${path.basename(filePath)}.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp`,
    );
    writeFileSync(staleTemp, 'partial');
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(staleTemp, oldTime, oldTime);
    writeFileSync(freshTemp, 'in-flight');
    writeFileSync(path.join(dir, 'keep.json'), '{}');
    const shortDigest = path.join(
      dir,
      '.abc.json.11111111-2222-3333-4444-555555555555.tmp',
    );
    writeFileSync(shortDigest, 'not a crash temp');
    utimesSync(shortDigest, oldTime, oldTime);
    const nonHexUuid = path.join(dir, `.${path.basename(filePath)}.zzzz.tmp`);
    writeFileSync(nonHexUuid, 'not a crash temp');
    utimesSync(nonHexUuid, oldTime, oldTime);

    expect(await sweepPrWatchTempFiles(dir)).toBe(1);
    expect(existsSync(staleTemp)).toBe(false);
    expect(existsSync(freshTemp)).toBe(true);
    expect(existsSync(path.join(dir, 'keep.json'))).toBe(true);
    expect(existsSync(shortDigest)).toBe(true);
    expect(existsSync(nonHexUuid)).toBe(true);

    // Ownership claim's sweep must also preserve a fresh in-flight temp file.
    const claim = await claimPrWatchOwnership(dir);
    expect(claim.kind).toBe('claimed');
    expect(existsSync(freshTemp)).toBe(true);
  });

  it('ignores entries that vanish between readdir and lstat during directory ownership check', async () => {
    const realReaddir = fsPromises.readdir;
    const readdirSpy = vi
      .spyOn(fsPromises, 'readdir')
      .mockImplementationOnce((async () => [
        { name: 'vanished.tmp', isFile: () => true },
      ]) as unknown as typeof fsPromises.readdir)
      .mockImplementation(realReaddir);
    try {
      const log = vi.fn();
      const result = await claimPrWatchOwnership(dir, log);
      expect(result.kind).toBe('claimed');
      expect(log).not.toHaveBeenCalled();
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('claims, retains, releases, and reclaims ownership', async () => {
    const first = await claimPrWatchOwnership(dir);
    expect(first.kind).toBe('claimed');
    if (first.kind !== 'claimed') return;
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    const second = await claimPrWatchOwnership(dir);
    expect(second.kind).toBe('retained');
    expect(await releasePrWatchOwnership(dir, first.record)).toBe(true);
    expect(await releasePrWatchOwnership(dir, first.record)).toBe(false);
    const third = await claimPrWatchOwnership(dir);
    expect(third.kind).toBe('claimed');
  });

  it('rejects parseable timestamps longer than 64 characters and comment ids longer than 256 characters (R4-1)', () => {
    const overlongTs = `2026-12-01T10:00:00.${'0'.repeat(58)}Z`;
    expect(overlongTs.length).toBeGreaterThan(64);
    expect(Number.isFinite(Date.parse(overlongTs))).toBe(true);
    expect(
      parsePrWatchState(minimalState({ observedAt: overlongTs }), identity),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          observedAt: '2026-12-01T10:00:00Z',
          latestComment: {
            id: 'x'.repeat(257),
            createdAt: '2026-12-01T10:00:00Z',
          },
        }),
        identity,
      ),
    ).toBeNull();
  });

  it('releaseOwnedPrWatch refuses to remove a live foreign owner record and releases its own (P2)', async () => {
    expect(await releaseOwnedPrWatch(dir)).toBe('absent');

    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    try {
      const childPid = sleeper.pid!;
      const childToken = readPidfileProcessToken(childPid);
      const foreignRecord = {
        ...buildPrWatchOwnerRecord(),
        pid: childPid,
        procStart: childToken,
      };
      writeFileSync(prWatchOwnerPath(dir), JSON.stringify(foreignRecord));
      expect(await releaseOwnedPrWatch(dir)).toBe('foreign');
      expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
      expect(JSON.parse(readFileSync(prWatchOwnerPath(dir), 'utf8')).pid).toBe(
        childPid,
      );
    } finally {
      sleeper.kill('SIGTERM');
    }

    // Replace with this process's own record and verify releaseOwnedPrWatch removes it.
    writeFileSync(
      prWatchOwnerPath(dir),
      JSON.stringify(buildPrWatchOwnerRecord()),
    );
    expect(await releaseOwnedPrWatch(dir, () => false)).toBe('absent');
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
    // Flip predicate mid-release right before the in-lock re-check: must abort
    // cleanly as 'absent' and preserve the owner record.
    let checks = 0;
    expect(
      await releaseOwnedPrWatch(dir, () => {
        checks += 1;
        return checks <= 2;
      }),
    ).toBe('absent');
    expect(checks).toBeGreaterThanOrEqual(3);
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);

    // Flip predicate only AFTER the in-lock readOwnerFileGuarded observes
    // owner.pid (i.e. after lock-entry shouldRelease already returned true,
    // immediately before unlink): must abort without unlinking owner.pid.
    const ownerPath = prWatchOwnerPath(dir);
    const currentRecord = JSON.parse(
      readFileSync(ownerPath, 'utf8'),
    ) as ReturnType<typeof buildPrWatchOwnerRecord>;
    let allowRelease = true;
    const realLstat = fsPromises.lstat;
    const lstatSpy = vi
      .spyOn(fsPromises, 'lstat')
      .mockImplementation(async (target, opts) => {
        const stats = await realLstat(target, opts);
        if (String(target) === ownerPath) {
          allowRelease = false;
        }
        return stats;
      });
    try {
      expect(
        await releasePrWatchOwnership(dir, currentRecord, () => allowRelease),
      ).toBe(false);
      expect(allowRelease).toBe(false);
      expect(existsSync(ownerPath)).toBe(true);
    } finally {
      lstatSpy.mockRestore();
    }

    expect(await releaseOwnedPrWatch(dir)).toBe('released');
    expect(existsSync(prWatchOwnerPath(dir))).toBe(false);
  });

  it('keeps an unverifiable owner record and names it on every attempt', async () => {
    const ownerPath = prWatchOwnerPath(dir);
    const record = {
      pid: process.pid,
      procStart: 'foreign-boot:0',
      startedAt: new Date().toISOString(),
    };
    writeFileSync(ownerPath, JSON.stringify(record));
    const log = vi.fn();
    const first = await claimPrWatchOwnership(dir, log);
    expect(first.kind).toBe('blocked');
    expect(existsSync(ownerPath)).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(ownerPath));
    await claimPrWatchOwnership(dir, log);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('sweeps a provably dead local owner record', async () => {
    const token = readPidfileProcessToken(process.pid);
    if (!token) return; // No start token on this platform; covered by channel pidfile tests.
    const separator = token.indexOf(':');
    const stale = {
      pid: process.pid,
      procStart: `${token.slice(0, separator)}:0`,
      startedAt: new Date().toISOString(),
    };
    writeFileSync(prWatchOwnerPath(dir), JSON.stringify(stale));
    const result = await claimPrWatchOwnership(dir);
    expect(result.kind).toBe('claimed');
  });

  it('sweeps a corrupt local owner record before claiming', async () => {
    writeFileSync(prWatchOwnerPath(dir), '{corrupt');
    const result = await claimPrWatchOwnership(dir);
    expect(result.kind).toBe('claimed');
    if (result.kind === 'claimed') {
      expect(result.record.pid).toBe(process.pid);
    }
  });

  it('builds an owner record for the current process', () => {
    const record = buildPrWatchOwnerRecord();
    expect(record.pid).toBe(process.pid);
    expect(Number.isNaN(Date.parse(record.startedAt))).toBe(false);
  });

  const itPosix = process.platform === 'win32' ? it.skip : it;

  itPosix('refuses files and directories owned by another uid', async () => {
    await writePrWatchState(dir, identity, minimalState());
    const filePath = prWatchFilePath(dir, identity);
    const uid = lstatSync(filePath).uid;
    const processWithUid = process as unknown as { geteuid: () => number };
    const spy = vi.spyOn(processWithUid, 'geteuid').mockReturnValue(uid + 1);
    try {
      const result = await readPrWatchState(dir, identity);
      expect(result.kind).toBe('error');
      await expect(
        writePrWatchState(dir, identity, minimalState()),
      ).rejects.toThrow(/owned by uid/);
      await expect(deletePrWatchState(dir, identity)).rejects.toThrow(
        /owned by uid/,
      );
      const claim = await claimPrWatchOwnership(dir, vi.fn());
      expect(claim.kind).toBe('blocked');
    } finally {
      spy.mockRestore();
    }
  });

  itPosix('creates the watch directory with private permissions', async () => {
    const nested = path.join(dir, 'watch');
    const result = await claimPrWatchOwnership(nested);
    expect(result.kind).toBe('claimed');
    const mode = lstatSync(nested).mode & 0o777;
    expect(mode).toBe(0o700);
    const ownerMode = lstatSync(prWatchOwnerPath(nested)).mode & 0o777;
    expect(ownerMode).toBe(0o600);
  });

  itPosix(
    'heals an existing watch directory that is group/world accessible',
    async () => {
      const nested = path.join(dir, 'watch');
      mkdirSync(nested, { mode: 0o755 });
      chmodSync(nested, 0o755);
      const result = await claimPrWatchOwnership(nested);
      expect(result.kind).toBe('claimed');
      expect(lstatSync(nested).mode & 0o777).toBe(0o700);
    },
  );

  itPosix('blocks instead of hanging on a FIFO owner record', async () => {
    const ownerPath = prWatchOwnerPath(dir);
    execSync(`mkfifo ${JSON.stringify(ownerPath)}`);
    const result = await claimPrWatchOwnership(dir, vi.fn());
    expect(result.kind).toBe('blocked');
    expect(await releasePrWatchOwnership(dir, buildPrWatchOwnerRecord())).toBe(
      false,
    );
  });

  itPosix('blocks on a symlinked owner record', async () => {
    const target = path.join(dir, 'elsewhere.json');
    writeFileSync(target, JSON.stringify(buildPrWatchOwnerRecord()));
    symlinkSync(target, prWatchOwnerPath(dir));
    const result = await claimPrWatchOwnership(dir, vi.fn());
    expect(result.kind).toBe('blocked');
  });

  itPosix(
    'returns blocked when the watch directory cannot be listed',
    async () => {
      if (process.geteuid?.() === 0) return; // root bypasses mode bits
      chmodSync(dir, 0o000);
      try {
        const result = await claimPrWatchOwnership(dir, vi.fn());
        expect(result.kind).toBe('blocked');
      } finally {
        chmodSync(dir, 0o700);
      }
    },
  );

  itPosix(
    'blocks when a different live process holds the owner record',
    async () => {
      const child = spawn(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 10000)'],
        {
          stdio: 'ignore',
        },
      );
      try {
        const pid = child.pid;
        expect(pid).toBeTypeOf('number');
        let token: string | null = null;
        for (let i = 0; i < 50 && !token; i += 1) {
          try {
            token = readPidfileProcessToken(pid!);
          } catch {
            token = null;
          }
          if (!token) execSync('sleep 0.02');
        }
        if (!token) return;
        writeFileSync(
          prWatchOwnerPath(dir),
          JSON.stringify({
            pid,
            procStart: token,
            startedAt: new Date().toISOString(),
          }),
        );
        const log = vi.fn();
        const result = await claimPrWatchOwnership(dir, log);
        expect(result.kind).toBe('blocked');
        if (result.kind === 'blocked') {
          expect(result.reason).toContain(`live pid ${pid}`);
        }
        expect(log).toHaveBeenCalledWith(
          expect.stringContaining(`live pid ${pid}`),
        );
      } finally {
        child.kill('SIGKILL');
      }
    },
  );

  it('writes the normalized state, not caller-owned extra properties', async () => {
    const state = {
      ...minimalState({ headSha: 'abc' }),
      pr: { ...identity, injected: 'must not persist' },
      extra: 'must not persist',
    } as PrWatchState;
    await writePrWatchState(dir, identity, state);
    const result = await readPrWatchState(dir, identity);
    expect(result.kind).toBe('state');
    if (result.kind === 'state') {
      expect(result.state).toEqual(minimalState({ headSha: 'abc' }));
      expect(result.state).not.toHaveProperty('extra');
      expect(result.state.pr).toEqual(identity);
    }
  });

  it('rejects duplicate served role groups', () => {
    expect(
      parsePrWatchState(
        minimalState({
          pending: [
            {
              type: 'head_change',
              key: 'k',
              summary: 's',
              detectedAt: new Date().toISOString(),
              served: ['review', 'review'],
            },
          ],
        }),
      ),
    ).toBeNull();
  });

  it('release does not create a missing watch directory', async () => {
    const missing = path.join(dir, 'missing');
    expect(
      await releasePrWatchOwnership(missing, buildPrWatchOwnerRecord()),
    ).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  itPosix(
    'release racing a concurrent rmdir never leaves a world-listable directory',
    async () => {
      const watchDir = path.join(dir, 'watch');
      const worker = new Worker(
        `const { parentPort } = require('node:worker_threads');
         const fs = require('node:fs');
         const target = ${JSON.stringify(watchDir)};
         const timer = setInterval(() => {
           try { fs.rmSync(target, { recursive: true, force: true }); } catch {}
         }, 0);
         parentPort.on('message', (m) => {
           if (m === 'stop') { clearInterval(timer); parentPort.postMessage('stopped'); }
         });`,
        { eval: true },
      );
      const stopped = new Promise((resolve) => worker.once('message', resolve));
      const record = buildPrWatchOwnerRecord();
      let leaks = 0;
      try {
        for (let i = 0; i < 2000; i += 1) {
          try {
            mkdirSync(watchDir, { recursive: true, mode: 0o700 });
            writeFileSync(prWatchOwnerPath(watchDir), JSON.stringify(record));
          } catch {
            // The worker removed the directory mid-setup; skip this attempt.
            continue;
          }
          await releasePrWatchOwnership(watchDir, record);
          try {
            if ((lstatSync(watchDir).mode & 0o077) !== 0) leaks += 1;
          } catch {
            // Directory absent at observation time: nothing leaked.
          }
        }
      } finally {
        worker.postMessage('stop');
        await stopped;
        await worker.terminate();
      }
      expect(leaks).toBe(0);
    },
  );

  it('release refuses to delete a successor owner record', async () => {
    const claim = await claimPrWatchOwnership(dir);
    expect(claim.kind).toBe('claimed');
    if (claim.kind !== 'claimed') return;
    const successor = {
      ...claim.record,
      startedAt: new Date(Date.now() + 60_000).toISOString(),
    };
    writeFileSync(prWatchOwnerPath(dir), JSON.stringify(successor));
    expect(await releasePrWatchOwnership(dir, claim.record)).toBe(false);
    expect(existsSync(prWatchOwnerPath(dir))).toBe(true);
  });

  itPosix('write refuses a symlinked watch target', async () => {
    const target = path.join(dir, 'target.json');
    writeFileSync(target, JSON.stringify(minimalState()));
    symlinkSync(target, prWatchFilePath(dir, identity));
    await expect(
      writePrWatchState(dir, identity, minimalState({ headSha: 'new' })),
    ).rejects.toThrow(/not a regular file/);
    expect(readFileSync(target, 'utf-8')).toBe(JSON.stringify(minimalState()));
  });

  itPosix('write refuses a dangling symlink watch target', async () => {
    const missingTarget = path.join(dir, 'missing-target.json');
    symlinkSync(missingTarget, prWatchFilePath(dir, identity));
    await expect(
      writePrWatchState(dir, identity, minimalState({ headSha: 'new' })),
    ).rejects.toThrow(/not a regular file/);
    expect(existsSync(missingTarget)).toBe(false);
  });

  itPosix(
    'read fails closed without hanging on a FIFO or symlink watch file',
    async () => {
      const filePath = prWatchFilePath(dir, identity);
      execSync(`mkfifo ${JSON.stringify(filePath)}`);
      const fifoResult = await readPrWatchState(dir, identity);
      expect(fifoResult.kind).toBe('error');
      if (fifoResult.kind === 'error') {
        expect((fifoResult.error as NodeJS.ErrnoException).code).toBe(
          'ENOTREG',
        );
      }
      rmSync(filePath);

      const target = path.join(dir, 'real.json');
      writeFileSync(target, JSON.stringify(minimalState()));
      symlinkSync(target, filePath);
      const linkResult = await readPrWatchState(dir, identity);
      expect(linkResult.kind).toBe('error');
      if (linkResult.kind === 'error') {
        expect((linkResult.error as NodeJS.ErrnoException).code).toBe(
          'ENOTREG',
        );
      }
    },
  );

  it('validates and round-trips isDraft, mergeStateStatus, and unresolvedReviewThreads', () => {
    const valid = minimalState({
      isDraft: true,
      mergeStateStatus: 'blocked',
      unresolvedReviewThreads: 5,
      unresolvedReviewThreadsTruncated: true,
      recentCommentsTruncated: true,
    });
    expect(parsePrWatchState(valid)).toEqual(valid);
    const validUntruncated = minimalState({
      isDraft: false,
      mergeStateStatus: 'clean',
      unresolvedReviewThreads: 3,
    });
    expect(parsePrWatchState(validUntruncated)).toEqual(validUntruncated);

    expect(
      parsePrWatchState(minimalState({ isDraft: 'yes' as unknown as boolean })),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({ mergeStateStatus: 'ready' as unknown as 'clean' }),
      ),
    ).toBeNull();
    for (const badCount of [0, -1, 1.5, 10_001]) {
      expect(
        parsePrWatchState(minimalState({ unresolvedReviewThreads: badCount })),
      ).toBeNull();
    }
    expect(
      parsePrWatchState(
        minimalState({ unresolvedReviewThreadsTruncated: true }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadsTruncated: false as unknown as true,
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          recentCommentsTruncated: false as unknown as true,
        }),
      ),
    ).toBeNull();
  });

  it('validates and round-trips approvedBy and approvedByTotal', () => {
    const valid = minimalState({
      reviewDecision: 'approved',
      approvedBy: ['yiliang114', 'qwen-code-review-bot'],
      approvedByTotal: 6,
    });
    expect(parsePrWatchState(valid)).toEqual(valid);

    // `[]` is the persisted "nobody approved": it must survive the
    // round-trip as an empty list instead of being dropped.
    const observedEmpty = minimalState({ approvedBy: [] });
    expect(parsePrWatchState(observedEmpty)).toEqual(observedEmpty);

    expect(
      parsePrWatchState(
        minimalState({
          approvedBy: ['a', 'b', 'c', 'd', 'e', 'f'],
        }),
      ),
    ).toBeNull();
    for (const badLogin of ['', 'x'.repeat(101), 'bad\nuser']) {
      expect(
        parsePrWatchState(minimalState({ approvedBy: [badLogin] })),
      ).toBeNull();
    }
    for (const badTotal of [0, -1, 1.5, 10_001]) {
      expect(
        parsePrWatchState(minimalState({ approvedByTotal: badTotal })),
      ).toBeNull();
    }
  });

  it('validates, persists, preserves on omitted writes, and clears optional audit state', async () => {
    const validAudit = {
      phase: 'clean' as const,
      targetHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      auditedHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      openEndedCleanRounds: 2,
      totalRounds: 3,
      lastVerdict: 'clean' as const,
      lastModelServiceId: 'deepseek-v4.1-flash-1217(openai)',
      lastReasoningEffort: 'max',
      lastSummary: 'No defects found.',
      updatedAt: '2026-12-15T12:00:00.000Z',
    };
    const withAudit = minimalState({ audit: validAudit });
    expect(parsePrWatchState(withAudit)).toEqual(withAudit);

    // Rejects invalid phases, out-of-range rounds, control chars, and oversized strings.
    expect(
      parsePrWatchAuditState({
        phase: 'unknown',
        openEndedCleanRounds: 0,
        totalRounds: 0,
      }),
    ).toBeNull();
    expect(
      parsePrWatchAuditState({
        phase: 'open_ended',
        openEndedCleanRounds: -1,
        totalRounds: 0,
      }),
    ).toBeNull();
    expect(
      parsePrWatchAuditState({
        phase: 'open_ended',
        openEndedCleanRounds: 0,
        totalRounds: 1,
        lastSummary: 'x'.repeat(PR_WATCH_AUDIT_SUMMARY_MAX_LENGTH + 1),
      }),
    ).toBeNull();
    expect(
      parsePrWatchAuditState({
        phase: 'open_ended',
        openEndedCleanRounds: 0,
        totalRounds: 1,
        lastModelServiceId: 'm'.repeat(PR_WATCH_AUDIT_MODEL_ID_MAX_LENGTH + 1),
      }),
    ).toBeNull();
    expect(
      parsePrWatchAuditState({
        phase: 'open_ended',
        openEndedCleanRounds: 0,
        totalRounds: 1,
        lastSummary: 'line1\nline2',
      }),
    ).toBeNull();

    // Round-trip on disk and verify omitting `audit` preserves existing on-disk `audit`.
    await writePrWatchState(dir, identity, withAudit);
    await writePrWatchState(
      dir,
      identity,
      minimalState({ headSha: 'new-head' }),
    );
    const preserved = await readPrWatchState(dir, identity);
    expect(preserved.kind).toBe('state');
    if (preserved.kind === 'state') {
      expect(preserved.state.headSha).toBe('new-head');
      expect(preserved.state.audit).toEqual(validAudit);
    }

    // updatePrWatchAuditState updates or explicitly clears `audit`.
    const updated = await updatePrWatchAuditState(dir, identity, {
      phase: 'needs_human',
      targetHeadSha: 'new-head',
      openEndedCleanRounds: 0,
      totalRounds: 5,
      lastVerdict: 'findings',
      lastSummary: 'Escalated after cap.',
    });
    expect(updated).toBe(true);
    const afterUpdate = await readPrWatchState(dir, identity);
    expect(afterUpdate.kind).toBe('state');
    if (afterUpdate.kind === 'state') {
      expect(afterUpdate.state.audit?.phase).toBe('needs_human');
    }

    expect(await updatePrWatchAuditState(dir, identity, undefined)).toBe(true);
    const afterClear = await readPrWatchState(dir, identity);
    expect(afterClear.kind).toBe('state');
    if (afterClear.kind === 'state') {
      expect(afterClear.state.audit).toBeUndefined();
    }
  });
});
