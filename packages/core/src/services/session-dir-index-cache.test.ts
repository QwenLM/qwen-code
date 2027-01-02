/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearChatsDirIndexCacheForTesting,
  lookupCachedSessionIdInChatsDirs,
  readChatsDirIndex,
} from './session-dir-index-cache.js';
import { SessionService } from './sessionService.js';
import { Storage } from '../config/storage.js';

const SESSION_A = '11111111-2222-4333-8444-555555555555';
const SESSION_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const SESSION_C = 'cccccccc-dddd-4eee-8fff-000000000001';
const SESSION_D = 'dddddddd-eeee-4fff-8aaa-000000000002';
const MISSING_ID = '99999999-9999-4999-8999-999999999999';

function makeValidRecord(sessionId: string, cwd: string): string {
  return (
    JSON.stringify({
      uuid: 'rec-1',
      parentUuid: null,
      sessionId,
      timestamp: '2026-12-19T00:00:00.000Z',
      type: 'user',
      cwd,
      version: '0.30.6',
      message: { role: 'user', parts: [{ text: 'hello' }] },
    }) + '\n'
  );
}

describe('session-dir-index-cache', () => {
  const tempDirs: string[] = [];
  const prevRuntimeBaseDir = Storage.getRuntimeBaseDir();

  beforeEach(() => {
    clearChatsDirIndexCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearChatsDirIndexCacheForTesting();
    Storage.setRuntimeBaseDir(prevRuntimeBaseDir);
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeSettledChatsLayout(): {
    root: string;
    activeDir: string;
    archivedDir: string;
  } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-dir-idx-'));
    tempDirs.push(root);
    const activeDir = path.join(root, 'chats');
    const archivedDir = path.join(activeDir, 'archive');
    fs.mkdirSync(archivedDir, { recursive: true });
    return { root, activeDir, archivedDir };
  }

  it('coalesces concurrent cold readdir calls on the same directory signature into a single scan', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const settledNow = () => Date.now() + 10_000;

    let releaseReaddir!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReaddir = resolve;
    });
    let signalFirstReadStart!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      signalFirstReadStart = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          signalFirstReadStart();
          await gate;
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    const calls = Array.from({ length: 8 }, () =>
      readChatsDirIndex(activeDir, settledNow),
    );
    await firstReadStarted;
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    releaseReaddir();
    const results = await Promise.all(calls);
    expect(readdirSpy).toHaveBeenCalledTimes(1);
    for (const res of results) {
      expect(res.kind).toBe('indexed');
      if (res.kind === 'indexed') {
        expect(res.filesByLower.get(`${SESSION_A}.jsonl`)).toEqual([SESSION_A]);
      }
    }
  });

  it('does not coalesce concurrent reads inside the 1s coarse-tick window', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const st = fs.statSync(activeDir);
    // 200ms past last change: past the 50ms racily-clean fence, still inside 1s coarse tick.
    const withinCoarseTickNow = () => Math.max(st.mtimeMs, st.ctimeMs) + 200;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalFirstReadStart!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      signalFirstReadStart = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let callCount = 0;
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          callCount += 1;
          if (callCount === 1) {
            signalFirstReadStart();
            await firstGate;
          }
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    const p1 = readChatsDirIndex(activeDir, withinCoarseTickNow);
    await firstReadStarted;
    const p2 = readChatsDirIndex(activeDir, withinCoarseTickNow);
    const r2 = await p2;
    expect(r2.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    releaseFirst();
    await p1;
  });

  it('short-circuits settled misses in lookupCachedSessionIdInChatsDirs without re-reading disk', async () => {
    const { activeDir, archivedDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const settledNow = () => Date.now() + 10_000;
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const getLocation = vi.fn(async () => 'active' as const);

    const first = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      MISSING_ID,
      getLocation,
      settledNow,
    );
    expect(first).toEqual({ kind: 'resolved', sessionId: undefined });
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    const second = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      MISSING_ID,
      getLocation,
      settledNow,
    );
    expect(second).toEqual({ kind: 'resolved', sessionId: undefined });
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    expect(getLocation).not.toHaveBeenCalled();
  });

  it('falls back when activeDir is missing so callers mocking readdir still run authoritative scan', async () => {
    const missingRoot = path.join(
      os.tmpdir(),
      `qwen-dir-idx-missing-${Date.now()}`,
    );
    const getLocation = vi.fn(async () => undefined);
    const result = await lookupCachedSessionIdInChatsDirs(
      path.join(missingRoot, 'chats'),
      path.join(missingRoot, 'chats', 'archive'),
      SESSION_A,
      getLocation,
    );
    expect(result).toEqual({ kind: 'fallback' });
  });

  it('accelerates SessionService.findSessionIdIgnoringCase across repeated hits and misses while preserving mtime invalidation and conflict checks', async () => {
    const workspaceRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-ws-'),
    );
    const runtimeRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-rt-'),
    );
    tempDirs.push(workspaceRoot, runtimeRoot);
    Storage.setRuntimeBaseDir(runtimeRoot);

    const service = new SessionService(workspaceRoot);
    const activeDir = service.getChatsDirForArchiveState('active');
    const archivedDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      path.join(activeDir, `${SESSION_C}.jsonl`),
      makeValidRecord(SESSION_C, workspaceRoot),
    );
    const settledClock = Date.now() + 10_000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(settledClock);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');

    // 1st lookup warms the shared cache (reads active chats, archived chats,
    // and harness project dir once) using a letters-containing UUID so
    // uppercase query genuinely differs from filename.
    await expect(
      service.findSessionIdIgnoringCase(SESSION_C.toUpperCase()),
    ).resolves.toBe(SESSION_C);
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    // 2nd hit and a miss both reuse the settled directory index (0 extra readdirs).
    await expect(service.findSessionIdIgnoringCase(SESSION_C)).resolves.toBe(
      SESSION_C,
    );
    await expect(
      service.findSessionIdIgnoringCase(MISSING_ID),
    ).resolves.toBeUndefined();
    expect(readdirSpy).toHaveBeenCalledTimes(3);

    // Adding a new file while the clock is settled past the new mtime/ctime
    // exercises post-settle signature invalidation (not the 50ms racily-clean
    // fallback): activeDir re-reads once, discovers SESSION_B, and caches the
    // new signature so the follow-up lookup needs zero extra readdirs.
    fs.writeFileSync(
      path.join(activeDir, `${SESSION_B}.jsonl`),
      makeValidRecord(SESSION_B, workspaceRoot),
    );
    const updatedActiveStat = fs.statSync(activeDir);
    const bumpedMtime = new Date(
      Math.max(updatedActiveStat.mtimeMs, updatedActiveStat.ctimeMs) + 2_000,
    );
    fs.utimesSync(activeDir, bumpedMtime, bumpedMtime);
    const postWriteStat = fs.statSync(activeDir);
    nowSpy.mockReturnValue(
      Math.max(postWriteStat.mtimeMs, postWriteStat.ctimeMs) + 10_000,
    );

    const callsBeforeSettledInvalidation = readdirSpy.mock.calls.length;
    await expect(service.findSessionIdIgnoringCase(SESSION_B)).resolves.toBe(
      SESSION_B,
    );
    // Only activeDir's signature changed; archivedDir remained warm.
    expect(readdirSpy).toHaveBeenCalledTimes(
      callsBeforeSettledInvalidation + 1,
    );
    await expect(
      service.findSessionIdIgnoringCase(SESSION_B.toUpperCase()),
    ).resolves.toBe(SESSION_B);
    expect(readdirSpy).toHaveBeenCalledTimes(
      callsBeforeSettledInvalidation + 1,
    );

    // Writing inside the live (<50ms) racily-clean window also discovers
    // conflicts immediately via fallback.
    nowSpy.mockRestore();
    fs.writeFileSync(
      path.join(archivedDir, `${SESSION_C}.jsonl`),
      makeValidRecord(SESSION_C, workspaceRoot),
    );
    await expect(
      service.findSessionIdIgnoringCase(SESSION_C),
    ).rejects.toMatchObject({
      name: 'SessionIdCaseConflictError',
      sessionId: SESSION_C,
    });
  });

  it('pins single-candidate readability/ownership checks and multi-match fallback on settled directories', async () => {
    const workspaceRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-guard-ws-'),
    );
    const otherWorkspaceRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-other-ws-'),
    );
    const runtimeRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-ss-cache-guard-rt-'),
    );
    tempDirs.push(workspaceRoot, otherWorkspaceRoot, runtimeRoot);
    Storage.setRuntimeBaseDir(runtimeRoot);

    const service = new SessionService(workspaceRoot);
    const activeDir = service.getChatsDirForArchiveState('active');
    const archivedDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedDir, { recursive: true });

    const unreadableLower = '1111aaaa-2222-4333-8444-555555555551';
    const unreadableUpper =
      '2222bbbb-3333-4444-8555-666666666662'.toUpperCase();
    const foreignOwn = '3333cccc-4444-4555-8666-777777777773';
    const foreignUpper = '4444dddd-5555-4666-8777-888888888884'.toUpperCase();
    const conflictCaseLower = '5555eeee-6666-4777-8888-999999999995';
    const conflictCaseUpper = conflictCaseLower.toUpperCase();

    fs.writeFileSync(path.join(activeDir, `${unreadableLower}.jsonl`), '');
    fs.writeFileSync(path.join(activeDir, `${unreadableUpper}.jsonl`), '');
    fs.writeFileSync(
      path.join(activeDir, `${foreignOwn}.jsonl`),
      makeValidRecord(foreignOwn, otherWorkspaceRoot),
    );
    fs.writeFileSync(
      path.join(activeDir, `${foreignUpper}.jsonl`),
      makeValidRecord(foreignUpper, otherWorkspaceRoot),
    );
    fs.writeFileSync(
      path.join(activeDir, `${conflictCaseLower}.jsonl`),
      makeValidRecord(conflictCaseLower, workspaceRoot),
    );
    fs.writeFileSync(
      path.join(archivedDir, `${conflictCaseUpper}.jsonl`),
      makeValidRecord(conflictCaseUpper, workspaceRoot),
    );

    const activeStat = fs.statSync(activeDir);
    const archivedStat = fs.statSync(archivedDir);
    vi.spyOn(Date, 'now').mockReturnValue(
      Math.max(
        activeStat.mtimeMs,
        activeStat.ctimeMs,
        archivedStat.mtimeMs,
        archivedStat.ctimeMs,
      ) + 10_000,
    );

    // F1: single-candidate location confirmation must not accept unreadable or foreign transcripts.
    await expect(
      service.findSessionIdIgnoringCase(unreadableLower),
    ).resolves.toBeUndefined();
    await expect(
      service.findSessionIdIgnoringCase(unreadableUpper.toLowerCase()),
    ).rejects.toMatchObject({
      name: 'SessionIdCaseConflictError',
      reason: 'unreadable_transcript',
      candidateSessionId: unreadableUpper,
    });
    await expect(
      service.findSessionIdIgnoringCase(foreignOwn),
    ).resolves.toBeUndefined();
    await expect(
      service.findSessionIdIgnoringCase(foreignUpper.toLowerCase()),
    ).rejects.toMatchObject({
      name: 'SessionIdCaseConflictError',
      reason: 'unreadable_transcript',
      candidateSessionId: foreignUpper,
    });

    // F2: active+archived case-variant multi-match must fall back and reject with case_conflict.
    await expect(
      service.findSessionIdIgnoringCase(conflictCaseLower),
    ).rejects.toMatchObject({
      name: 'SessionIdCaseConflictError',
      reason: 'case_conflict',
    });

    // Direct helper check for multi-match fallback (pins totalMatches !== 1
    // unconditionally on both case-sensitive and case-insensitive volumes).
    const getLocation = vi.fn(async () => 'active' as const);
    const multiMatchResult = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      conflictCaseLower,
      getLocation,
    );
    expect(multiMatchResult).toEqual({ kind: 'fallback' });
    expect(getLocation).not.toHaveBeenCalled();
  });

  it('returns uncacheable inside the 50ms racily-clean fence and distrusts fills inside the 1s coarse tick', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_D}.jsonl`), '{}\n');
    const st = fs.statSync(activeDir);
    const latestChangeMs = Math.max(st.mtimeMs, st.ctimeMs);
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');

    // F3a: inside 50ms racily-clean fence -> uncacheable with 0 readdir calls.
    const freshResult = await readChatsDirIndex(
      activeDir,
      () => latestChangeMs + 10,
    );
    expect(freshResult).toEqual({ kind: 'uncacheable' });
    expect(readdirSpy).toHaveBeenCalledTimes(0);

    // F3b: fill at latestChangeMs + 200ms (past 50ms fence, inside 1s coarse tick),
    // then query again at latestChangeMs + 300ms with unchanged sig -> must NOT
    // trust the cached entry (issues a 2nd readdir).
    const fill1 = await readChatsDirIndex(
      activeDir,
      () => latestChangeMs + 200,
    );
    expect(fill1.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    const fill2 = await readChatsDirIndex(
      activeDir,
      () => latestChangeMs + 300,
    );
    expect(fill2.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it('prevents an in-flight read started before clearChatsDirIndexCacheForTesting from repopulating the cache', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const settledNow = () => Date.now() + 10_000;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let signalFirstReadStart!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      signalFirstReadStart = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let calls = 0;
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          calls += 1;
          if (calls === 1) {
            signalFirstReadStart();
            await firstGate;
          }
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    const inFlight = readChatsDirIndex(activeDir, settledNow);
    await firstReadStarted;
    expect(readdirSpy).toHaveBeenCalledTimes(1);

    // Reset cache while the first readdir is still pending.
    clearChatsDirIndexCacheForTesting();
    releaseFirst();
    await inFlight;

    // F4: pre-reset flight must not have populated the cache, so the next read
    // performs a fresh readdir.
    const afterReset = await readChatsDirIndex(activeDir, settledNow);
    expect(afterReset.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it('short-circuits non-pattern session ids on a cold cache with zero stat or readdir calls', async () => {
    const { activeDir, archivedDir } = makeSettledChatsLayout();
    const statSpy = vi.spyOn(fs.promises, 'stat');
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const getLocation = vi.fn(async () => 'active' as const);

    // F5: cold cache + invalid/agent-suffixed ids must not touch filesystem.
    await expect(
      lookupCachedSessionIdInChatsDirs(
        activeDir,
        archivedDir,
        `${SESSION_B}-agent-1`,
        getLocation,
      ),
    ).resolves.toEqual({ kind: 'resolved', sessionId: undefined });
    await expect(
      lookupCachedSessionIdInChatsDirs(
        activeDir,
        archivedDir,
        'not-a-uuid',
        getLocation,
      ),
    ).resolves.toEqual({ kind: 'resolved', sessionId: undefined });
    expect(statSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(getLocation).not.toHaveBeenCalled();
  });

  it('prevents a slower earlier readdir from overwriting a newer cached directory signature', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const st1 = fs.statSync(activeDir);
    let fakeNow = Math.max(st1.mtimeMs, st1.ctimeMs) + 10_000;
    const nowMs = () => fakeNow;

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let signalFirstReadStart!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      signalFirstReadStart = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let readIndex = 0;
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          readIndex += 1;
          if (readIndex === 1) {
            signalFirstReadStart();
            await slowGate;
            return [`${SESSION_A}.jsonl`];
          }
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    // Start slow read against sig1 and wait until its readdir is in flight.
    const slowRead = readChatsDirIndex(activeDir, nowMs);
    await firstReadStarted;

    // Mutate directory to sig2 (strictly newer latestChangeMs) and run a fast settled read.
    fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');
    const st2Raw = fs.statSync(activeDir);
    const bumped = new Date(Math.max(st2Raw.mtimeMs, st2Raw.ctimeMs) + 2_000);
    fs.utimesSync(activeDir, bumped, bumped);
    const st2 = fs.statSync(activeDir);
    fakeNow = Math.max(st2.mtimeMs, st2.ctimeMs) + 10_000;

    const fastResult = await readChatsDirIndex(activeDir, nowMs);
    expect(fastResult.kind).toBe('indexed');
    if (fastResult.kind === 'indexed') {
      expect(fastResult.filesByLower.get(`${SESSION_B}.jsonl`)).toEqual([
        SESSION_B,
      ]);
    }
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // Now let the slow sig1 read finish — it must not clobber the cached sig2 entry.
    releaseSlow();
    await slowRead;

    // Subsequent lookup at sig2 must remain a cache hit (0 extra readdirs) and see SESSION_B.
    const afterSlow = await readChatsDirIndex(activeDir, nowMs);
    expect(readdirSpy).toHaveBeenCalledTimes(2);
    expect(afterSlow.kind).toBe('indexed');
    if (afterSlow.kind === 'indexed') {
      expect(afterSlow.filesByLower.get(`${SESSION_B}.jsonl`)).toEqual([
        SESSION_B,
      ]);
    }
  });

  it('caches a strictly newer directory state even when the wall clock stepped backward since an older fill', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const st0 = fs.statSync(activeDir);
    const latest0 = Math.max(st0.mtimeMs, st0.ctimeMs);

    // Older fill observed a higher wall clock (e.g., before an NTP backward step).
    const first = await readChatsDirIndex(activeDir, () => latest0 + 50_000);
    expect(first.kind).toBe('indexed');

    // Mutate directory to a strictly newer latestChangeMs.
    fs.writeFileSync(path.join(activeDir, `${SESSION_B}.jsonl`), '{}\n');
    const bumped = new Date(latest0 + 2_000);
    fs.utimesSync(activeDir, bumped, bumped);
    const st1 = fs.statSync(activeDir);
    const latest1 = Math.max(st1.mtimeMs, st1.ctimeMs);
    expect(latest1).toBeGreaterThan(latest0);

    // Fill the newer directory state under a stepped-back clock that is still
    // settled past latest1 (>1s) yet strictly lower than the prior fill's clock.
    const steppedClock = latest1 + 10_000;
    expect(steppedClock).toBeLessThan(latest0 + 50_000);
    const second = await readChatsDirIndex(activeDir, () => steppedClock);
    expect(second.kind).toBe('indexed');

    // F6: The newer directory state must now be cached (0 extra readdirs).
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const probe = await readChatsDirIndex(
      activeDir,
      () => steppedClock + 1_000,
    );
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(probe.kind).toBe('indexed');
    if (probe.kind === 'indexed') {
      expect(probe.filesByLower.get(`${SESSION_B}.jsonl`)).toEqual([SESSION_B]);
    }
  });

  it('prevents an earlier same-timestamp fill from downgrading a newer trusted fill', async () => {
    const { activeDir } = makeSettledChatsLayout();
    fs.writeFileSync(path.join(activeDir, `${SESSION_A}.jsonl`), '{}\n');
    const st = fs.statSync(activeDir);
    const latestChangeMs = Math.max(st.mtimeMs, st.ctimeMs);

    let releaseEarly!: () => void;
    const earlyGate = new Promise<void>((resolve) => {
      releaseEarly = resolve;
    });
    let signalFirstReadStart!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      signalFirstReadStart = resolve;
    });
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let calls = 0;
    const readdirSpy = vi
      .spyOn(fs.promises, 'readdir')
      .mockImplementation((async (target: fs.PathLike, options?: unknown) => {
        if (String(target) === activeDir) {
          calls += 1;
          if (calls === 1) {
            signalFirstReadStart();
            await earlyGate;
          }
        }
        return realReaddir(target, options as never);
      }) as typeof fs.promises.readdir);

    // Start an earlier read inside the 1s coarse tick (uncoalesced, untrusted filledAtMs).
    const earlyRead = readChatsDirIndex(activeDir, () => latestChangeMs + 200);
    await firstReadStarted;

    // Complete a later settled read on the exact same directory timestamp (trusted filledAtMs).
    const settledRead = await readChatsDirIndex(
      activeDir,
      () => latestChangeMs + 5_000,
    );
    expect(settledRead.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(2);

    // Release the slower earlier read — it must not overwrite the newer filledAtMs.
    releaseEarly();
    await earlyRead;

    // Next lookup must still trust the settled fill (0 extra readdirs).
    const afterEarly = await readChatsDirIndex(
      activeDir,
      () => latestChangeMs + 6_000,
    );
    expect(afterEarly.kind).toBe('indexed');
    expect(readdirSpy).toHaveBeenCalledTimes(2);
  });

  it('resolves case-variant archived sessions from extraArchivedDir on settled clocks', async () => {
    const { root, activeDir, archivedDir } = makeSettledChatsLayout();
    const extraArchivedDir = path.join(root, 'harness', 'archive');
    fs.mkdirSync(extraArchivedDir, { recursive: true });
    const archivedUpper = SESSION_D.toUpperCase();
    fs.writeFileSync(
      path.join(extraArchivedDir, `${archivedUpper}.jsonl`),
      '{}\n',
    );
    const settledNow = () => Date.now() + 10_000;
    const getLocation = vi.fn(async (id: string) =>
      id === archivedUpper ? ('archived' as const) : undefined,
    );

    const withoutExtra = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      SESSION_D,
      getLocation,
      settledNow,
    );
    expect(withoutExtra).toEqual({ kind: 'resolved', sessionId: undefined });

    const withExtra = await lookupCachedSessionIdInChatsDirs(
      activeDir,
      archivedDir,
      SESSION_D,
      getLocation,
      settledNow,
      undefined,
      extraArchivedDir,
    );
    expect(withExtra).toEqual({ kind: 'resolved', sessionId: archivedUpper });
  });
});
