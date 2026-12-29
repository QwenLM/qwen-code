/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import fs, {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  appendPromptLedgerAutoContinueAttempt,
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  notifyRestartRecoveryLedgerChanged,
  RESTART_RECOVERY_COARSE_FS_CLOCK_TICK_MS,
  RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY,
  RestartRecoveryCache,
  type RestartRecoveryWatcher,
  type WatchRecoveryDirectory,
} from './restart-recovery-cache.js';
import { createPromptLedgerSink } from './prompt-terminal-ledger.js';

interface FakeWatcherHandle {
  dir: string;
  closed: boolean;
  emit: (filename: string | null) => void;
  emitError: () => void;
}

function createFakeWatcherRegistry(): {
  watchDirectory: WatchRecoveryDirectory;
  handles: FakeWatcherHandle[];
} {
  const handles: FakeWatcherHandle[] = [];
  const watchDirectory: WatchRecoveryDirectory = (dir, onEvent, onError) => {
    const handle: FakeWatcherHandle = {
      dir,
      closed: false,
      emit: (filename) => {
        if (!handle.closed) onEvent(filename);
      },
      emitError: () => {
        if (!handle.closed) onError();
      },
    };
    handles.push(handle);
    const watcher: RestartRecoveryWatcher = {
      close: () => {
        handle.closed = true;
      },
    };
    return watcher;
  };
  return { watchDirectory, handles };
}

/**
 * Force a distinct directory mtime. On this filesystem a create or rename
 * frequently leaves both mtime and ctime unchanged (measured 19/20), so a
 * fixture that needs the reconcile branch must advance the clock explicitly
 * instead of relying on the mutation to tick it.
 */
function bumpDirClock(dir: string): void {
  const current = fs.statSync(dir).mtimeMs;
  const next = new Date(current + 1);
  utimesSync(dir, next, next);
}

function inFlight(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, state: 'in_flight', at };
}

function completed(promptId: string, at: number): PromptLedgerRecord {
  return { v: 1, promptId, terminal: 'completed', at };
}

function settled(promptId: string, at: number): PromptLedgerRecord[] {
  return [inFlight(promptId, at - 1000), completed(promptId, at)];
}

describe('RestartRecoveryCache', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  function makeWorkspace(name = 'workspace') {
    const root = mkdtempSync(path.join(tmpdir(), 'qwen-recovery-cache-'));
    const workspaceCwd = path.join(root, name);
    const runtimeBaseDir = path.join(root, 'runtime');
    mkdirSync(workspaceCwd, { recursive: true });
    const sessionService = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = sessionService.getChatsDirForArchiveState('active');
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    return {
      root,
      workspaceCwd,
      runtimeBaseDir,
      sessionService,
      chatsDir,
      seedLedger(
        sessionId: string,
        records: readonly PromptLedgerRecord[],
        mtimeMs?: number,
      ): string {
        mkdirSync(chatsDir, { recursive: true });
        const ledgerPath = sessionService.getPromptLedgerPath(sessionId);
        for (const record of records) {
          appendPromptLedgerRecord(ledgerPath, record);
        }
        if (mtimeMs !== undefined) {
          const d = new Date(mtimeMs);
          utimesSync(ledgerPath, d, d);
        }
        return ledgerPath;
      },
    };
  }

  function makeCache(
    options: ConstructorParameters<typeof RestartRecoveryCache>[0] = {},
  ): RestartRecoveryCache {
    const cache = new RestartRecoveryCache(options);
    cleanups.push(() => cache.close());
    return cache;
  }

  it('serves warm settled and narrower-window scans with 1 stat and zero readdir/lstat/open', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    // Advance the injected clock past any real filesystem ctime/mtime so the
    // first scan immediately settles its coarse-clock guard.
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    for (let i = 0; i < 8; i += 1) {
      ws.seedLedger(
        randomUUID(),
        settled('p1', realNow - 10 * day),
        realNow - 10 * day,
      );
    }
    const recentSettled = randomUUID();
    ws.seedLedger(
      recentSettled,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({
      watchDirectory,
      now: () => virtualNow,
    });

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const statSpy = vi.spyOn(fs.promises, 'stat');
    const openSpy = vi.spyOn(fs.promises, 'open');

    const first = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(first).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(lstatSpy).toHaveBeenCalledTimes(9);
    expect(openSpy).toHaveBeenCalledTimes(1);

    listSpy.mockClear();
    readdirSpy.mockClear();
    lstatSpy.mockClear();
    statSpy.mockClear();
    openSpy.mockClear();

    // Advance wall clock by 5 seconds (sliding 24h window narrows monotonically).
    virtualNow += 5_000;
    const second = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(second).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(lstatSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
    expect(statSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces both mtimeMs and newestAt cutoffs plus lexicographical tie-breaking on warm hits', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;

    const idLow = '00000000-0000-4000-8000-000000000001';
    const idHigh = '00000000-0000-4000-8000-000000000002';
    const idStaleMtime = '00000000-0000-4000-8000-000000000003';
    const idOldRecord = '00000000-0000-4000-8000-000000000004';

    const sharedTs = realNow - hour;
    ws.seedLedger(idHigh, [inFlight('p1', sharedTs)], sharedTs);
    ws.seedLedger(idLow, [inFlight('p1', sharedTs)], sharedTs);
    // Record timestamp is recent, but file mtime is 5h ago.
    ws.seedLedger(
      idStaleMtime,
      [inFlight('p1', realNow - 10 * 60_000)],
      realNow - 5 * hour,
    );
    // File mtime is recent, but newest record timestamp is 4h ago.
    ws.seedLedger(
      idOldRecord,
      [inFlight('p1', realNow - 4 * hour)],
      realNow - 30 * 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    const wide = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(wide.map((item) => item.sessionId)).toEqual([
      idStaleMtime,
      idLow,
      idHigh,
      idOldRecord,
    ]);

    const openSpy = vi.spyOn(fs.promises, 'open');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');

    // Narrow to 2 hours: excludes both idStaleMtime (mtime 5h ago) and
    // idOldRecord (newestAt 4h ago), while preserving idLow before idHigh.
    const narrow = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - 2 * hour,
    });
    expect(narrow.map((item) => item.sessionId)).toEqual([idLow, idHigh]);
    expect(openSpy).not.toHaveBeenCalled();
    expect(lstatSpy).not.toHaveBeenCalled();
  });

  it('widens the window via the mtime-ordered index without re-stating or opening out-of-window ledgers', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const veryOldIds = Array.from({ length: 6 }, () => randomUUID());
    for (const id of veryOldIds) {
      ws.seedLedger(
        id,
        [inFlight('p1', realNow - 20 * day)],
        realNow - 20 * day,
      );
    }
    const midInterrupted = randomUUID();
    const midSettled = randomUUID();
    ws.seedLedger(
      midInterrupted,
      [inFlight('p1', realNow - 3 * day)],
      realNow - 3 * day,
    );
    ws.seedLedger(
      midSettled,
      settled('p1', realNow - 4 * day),
      realNow - 4 * day,
    );
    const recentSettled = randomUUID();
    ws.seedLedger(
      recentSettled,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    // Initial 1-day scan opens only recentSettled.
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const openSpy = vi.spyOn(fs.promises, 'open');

    // Widen to 7 days: should walk mtime-ordered index, open ONLY midInterrupted
    // and midSettled, and stop before the 6 twenty-day-old ledgers.
    const widened = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - 7 * day,
    });
    expect(widened.map((item) => item.sessionId)).toEqual([midInterrupted]);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(lstatSpy).not.toHaveBeenCalled();
    expect(
      openSpy.mock.calls.map(([p]) => path.basename(String(p))).sort(),
    ).toEqual(
      [`${midInterrupted}.ledger.jsonl`, `${midSettled}.ledger.jsonl`].sort(),
    );

    // Repeating 7 days is now a zero-open hit.
    openSpy.mockClear();
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - 7 * day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([midInterrupted]);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('refreshes only the notified session on in-process ledger writes (even in unwatched mode)', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const targetId = randomUUID();
    const targetPath = ws.seedLedger(
      targetId,
      settled('p1', realNow - 5 * day),
      realNow - 5 * day,
    );
    for (let i = 0; i < 6; i += 1) {
      ws.seedLedger(
        randomUUID(),
        settled('p1', realNow - 5 * day),
        realNow - 5 * day,
      );
    }

    // Use unwatched mode (darwin equivalent) to prove synchronous in-process
    // notifications catch in-place appends without a directory watcher.
    const cache = makeCache({
      watchDirectory: null,
      now: () => virtualNow,
    });

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    // In-place append to existing ledger does not alter chatsDir mtime.
    appendPromptLedgerRecord(targetPath, inFlight('p2', realNow));
    notifyRestartRecoveryLedgerChanged(targetPath);

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const openSpy = vi.spyOn(fs.promises, 'open');

    const afterWrite = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(afterWrite.map((item) => item.sessionId)).toEqual([targetId]);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(lstatSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('ignores non-ledger watcher noise and escalates on directory-level events or dirty overflow', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );
    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(handles).toHaveLength(1);

    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');

    // Non-ledger sidecars and transcripts must not invalidate the ledger cache.
    handles[0]!.emit(`${id}.jsonl`);
    handles[0]!.emit(`${id}.pr.json`);
    handles[0]!.emit(`${id}.artifacts.json`);
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(lstatSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();

    // Ledger-specific watcher event refreshes only that ledger.
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', realNow));
    handles[0]!.emit(`${id}.ledger.jsonl`);
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
    expect(lstatSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();

    // Null filename (overflow / directory event) forces full rescan.
    handles[0]!.emit(null);
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Overflowing MAX_INCREMENTAL_DIRTY also escalates to a full rescan.
    listSpy.mockClear();
    const activeHandle = handles[handles.length - 1]!;
    for (let i = 0; i <= RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY; i += 1) {
      activeHandle.emit(`${randomUUID()}.ledger.jsonl`);
    }
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed within the coarse filesystem clock tick for both directory mutations and hot/future ledger mtimes', async () => {
    const ws = makeWorkspace();
    const day = 24 * 60 * 60 * 1000;

    // Seed with real current mtime and keep virtualNow right at realNow so both
    // chatsDir and the ledger fall inside RESTART_RECOVERY_COARSE_FS_CLOCK_TICK_MS.
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(id, settled('p1', Date.now()));
    const dirStatBefore = fs.statSync(ws.chatsDir);
    let virtualNow = Math.max(dirStatBefore.mtimeMs, dirStatBefore.ctimeMs) + 5;

    // Silent fake watcher simulates delayed or missing watch delivery.
    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({
      watchDirectory,
      now: () => virtualNow,
    });

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    // In-place append within the coarse clock tick (no watcher event, no dir mtime change).
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', Date.now()));
    // Also create a second ledger and clamp chatsDir mtime back to simulate a
    // coarse FS tick that hides the directory mtime bump.
    const secondId = randomUUID();
    ws.seedLedger(secondId, [inFlight('p1', Date.now())]);
    utimesSync(ws.chatsDir, dirStatBefore.atime, dirStatBefore.mtime);

    const detected = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(detected.map((item) => item.sessionId).sort()).toEqual(
      [id, secondId].sort(),
    );

    // Advance well past the coarse clock tick: one settling refresh clears hot
    // state, after which subsequent scans hit the zero-lstat fast path.
    virtualNow += RESTART_RECOVERY_COARSE_FS_CLOCK_TICK_MS + 10_000;
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });

    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(lstatSpy).not.toHaveBeenCalled();
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  it('downgrades to unwatched TTL on watcher error and reuses settled inode/size/mtime/ctime state across TTL refresh', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const id = randomUUID();
    ws.seedLedger(id, [inFlight('p1', realNow - 60_000)], realNow - 60_000);

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({
      watchDirectory,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });

    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
    expect(handles[0]!.closed).toBe(false);

    // Emit watcher error -> closes watcher and shrinks TTL to 2s.
    handles[0]!.emitError();
    expect(handles[0]!.closed).toBe(true);

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const openSpy = vi.spyOn(fs.promises, 'open');

    // Still within unwatchedTtlMs (1s < 2s): cache hit.
    virtualNow += 1_000;
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    // Past unwatchedTtlMs (2.5s >= 2s): full re-stat runs, but because the
    // ledger's (ino, size, mtimeMs, ctimeMs) are unchanged and settled past the
    // coarse tick, its cached state is reused without opening the file again.
    virtualNow += 1_500;
    const refreshed = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(refreshed.map((item) => item.sessionId)).toEqual([id]);
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('caches missing chatsDir until created, detects directory inode replacement, and reconciles a ledger moved out', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');

    // Directory does not exist yet -> cached as missing.
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(1);

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Create chatsDir with an interrupted ledger -> missing slot evicted.
    const id1 = randomUUID();
    ws.seedLedger(id1, [inFlight('p1', realNow - 60_000)], realNow - 60_000);
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id1]);
    expect(handles).toHaveLength(1);
    const firstWatcher = handles[0]!;

    // Replace chatsDir with a genuinely distinct inode (keep the old directory
    // allocated via rename so the OS cannot immediately recycle its inode).
    const oldIno = fs.statSync(ws.chatsDir).ino;
    renameSync(ws.chatsDir, `${ws.chatsDir}.replaced`);
    const id2 = randomUUID();
    ws.seedLedger(id2, [inFlight('p1', realNow - 30_000)], realNow - 30_000);
    expect(fs.statSync(ws.chatsDir).ino).not.toBe(oldIno);
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id2]);
    expect(firstWatcher.closed).toBe(true);

    // Moving a ledger out of the active chats dir (archive/delete/move) changes
    // the directory's own timestamps, so the next scan reconciles without any
    // explicit invalidation hook.
    listSpy.mockClear();
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    renameSync(
      ws.sessionService.getPromptLedgerPath(id2),
      path.join(ws.root, 'archived.ledger.jsonl'),
    );
    bumpDirClock(ws.chatsDir);
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    // Reconciliation lists the directory itself rather than re-enumerating
    // through the service.
    expect(readdirSpy).toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('never opens non-regular ledger entries (symlinks/directories) and propagates scan errors uncached', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    mkdirSync(ws.chatsDir, { recursive: true });
    const targetFile = path.join(ws.root, 'outside.ledger.jsonl');
    appendPromptLedgerRecord(targetFile, inFlight('p1', realNow - 60_000));
    const linkId = randomUUID();
    symlinkSync(targetFile, ws.sessionService.getPromptLedgerPath(linkId));
    const dirId = randomUUID();
    mkdirSync(ws.sessionService.getPromptLedgerPath(dirId));

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const openSpy = vi.spyOn(fs.promises, 'open');

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(openSpy).not.toHaveBeenCalled();

    // Error propagation must not poison the cache.
    const wsErr = makeWorkspace('err-ws');
    const errSpy = vi
      .spyOn(wsErr.sessionService, 'listPromptLedgerSessionIds')
      .mockRejectedValueOnce(new Error('disk offline'));
    await expect(
      cache.scan({
        sessionService: wsErr.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).rejects.toThrow('disk offline');
    errSpy.mockRestore();
    expect(
      await cache.scan({
        sessionService: wsErr.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
  });

  it('coalesces concurrent cold scans and isolates per-waiter AbortSignals', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const id = randomUUID();
    ws.seedLedger(id, [inFlight('p1', realNow - 60_000)], realNow - 60_000);

    let releaseList!: () => void;
    const listGate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const origList = ws.sessionService.listPromptLedgerSessionIds.bind(
      ws.sessionService,
    );
    const listSpy = vi
      .spyOn(ws.sessionService, 'listPromptLedgerSessionIds')
      .mockImplementation(async (state, signal) => {
        await listGate;
        return origList(state, signal);
      });

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
      signal: c1.signal,
    });
    const p2 = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
      signal: c2.signal,
    });

    // Abort waiter 1 while scan is still blocked; waiter 2 must still finish.
    c1.abort();
    await expect(p1).rejects.toThrow();

    releaseList();
    expect((await p2).map((item) => item.sessionId)).toEqual([id]);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('fails closed to a full rescan if an incremental refresh aborts after draining dirty ids', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const id1 = randomUUID();
    const id2 = randomUUID();
    const path1 = ws.seedLedger(
      id1,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );
    const path2 = ws.seedLedger(
      id2,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    // Dirty both ledgers, then abort the incremental refresh as soon as lstat runs.
    appendPromptLedgerRecord(path1, inFlight('p2', realNow));
    appendPromptLedgerRecord(path2, inFlight('p2', realNow));
    notifyRestartRecoveryLedgerChanged(path1);
    notifyRestartRecoveryLedgerChanged(path2);

    const abortController = new AbortController();
    const origLstat = fs.promises.lstat.bind(fs.promises);
    const lstatSpy = vi
      .spyOn(fs.promises, 'lstat')
      .mockImplementationOnce(async (...args) => {
        abortController.abort();
        return origLstat(...args);
      });

    await expect(
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
        signal: abortController.signal,
      }),
    ).rejects.toThrow();
    lstatSpy.mockRestore();

    // The next scan must fail closed and recover BOTH interrupted ledgers.
    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const recovered = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(recovered.map((item) => item.sessionId).sort()).toEqual(
      [id1, id2].sort(),
    );
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces LRU maxCachedDirs, maxTotalLedgers, and closes watchers on eviction and close()', async () => {
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;

    const ws1 = makeWorkspace('ws1');
    const ws2 = makeWorkspace('ws2');
    const ws3 = makeWorkspace('ws3');
    ws1.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );
    ws2.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );
    ws3.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({
      watchDirectory,
      maxCachedDirs: 2,
      now: () => virtualNow,
    });

    await cache.scan({
      sessionService: ws1.sessionService,
      sinceMs: virtualNow - day,
    });
    await cache.scan({
      sessionService: ws2.sessionService,
      sinceMs: virtualNow - day,
    });
    // Touch ws1 so ws2 becomes least recently used.
    await cache.scan({
      sessionService: ws1.sessionService,
      sinceMs: virtualNow - day,
    });
    await cache.scan({
      sessionService: ws3.sessionService,
      sinceMs: virtualNow - day,
    });

    expect(handles).toHaveLength(3);
    expect(handles[0]!.closed).toBe(false); // ws1 kept
    expect(handles[1]!.closed).toBe(true); // ws2 evicted
    expect(handles[2]!.closed).toBe(false); // ws3 kept

    cache.close();
    expect(handles[0]!.closed).toBe(true);
    expect(handles[2]!.closed).toBe(true);

    // Post-close scans still work uncached without installing watchers.
    const beforeHandles = handles.length;
    expect(
      await cache.scan({
        sessionService: ws1.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(handles).toHaveLength(beforeHandles);

    // maxTotalLedgers evicts older slots and declines to cache oversized dirs
    // without leaking a watcher.
    const bounded = createFakeWatcherRegistry();
    const boundedCache = makeCache({
      watchDirectory: bounded.watchDirectory,
      maxTotalLedgers: 3,
      now: () => virtualNow,
    });
    const smallA = makeWorkspace('small-a');
    const smallB = makeWorkspace('small-b');
    const oversized = makeWorkspace('oversized');
    for (let i = 0; i < 2; i += 1) {
      smallA.seedLedger(
        randomUUID(),
        settled('p1', realNow - 60_000),
        realNow - 60_000,
      );
      smallB.seedLedger(
        randomUUID(),
        settled('p1', realNow - 60_000),
        realNow - 60_000,
      );
    }
    const oversizedInterrupted = randomUUID();
    oversized.seedLedger(
      oversizedInterrupted,
      [inFlight('p1', realNow - 60_000)],
      realNow - 60_000,
    );
    for (let i = 0; i < 3; i += 1) {
      oversized.seedLedger(
        randomUUID(),
        settled('p1', realNow - 60_000),
        realNow - 60_000,
      );
    }

    await boundedCache.scan({
      sessionService: smallA.sessionService,
      sinceMs: virtualNow - day,
    });
    await boundedCache.scan({
      sessionService: smallB.sessionService,
      sinceMs: virtualNow - day,
    });
    // 2 + 2 > 3, so smallA was evicted to make room for smallB.
    expect(bounded.handles[0]!.closed).toBe(true);
    expect(bounded.handles[1]!.closed).toBe(false);

    // Oversized directory (4 > 3) returns exact results without caching or leaking its watcher.
    expect(
      (
        await boundedCache.scan({
          sessionService: oversized.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([oversizedInterrupted]);
    expect(bounded.handles[2]!.closed).toBe(true);
    expect(bounded.handles[1]!.closed).toBe(false);
  });

  it('retries a non-empty ledger whose tail read failed instead of caching it as unreadable', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      [inFlight('p1', realNow - 60_000)],
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    // One transient EMFILE on the tail read: the reader collapses it into the
    // same 'missing' verdict as unreadable content.
    const origOpen = fs.promises.open.bind(fs.promises);
    const emfile = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });
    vi.spyOn(fs.promises, 'open')
      .mockImplementationOnce(async () => {
        throw emfile;
      })
      .mockImplementation((target, flags, mode) =>
        origOpen(target, flags, mode),
      );

    // This request omits the session (protocol: unreadable sessions omitted)...
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(String(ledgerPath)).toContain(id);

    // ...but the verdict must not be durable: the next request recovers it.
    const recovered = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(recovered.map((item) => item.sessionId)).toEqual([id]);
  });

  it('does not join an in-flight load whose last waiter already aborted', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    ws.seedLedger(id, [inFlight('p1', realNow - 60_000)], realNow - 60_000);

    let releaseList!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const origList = ws.sessionService.listPromptLedgerSessionIds.bind(
      ws.sessionService,
    );
    let signalEnteredList!: () => void;
    const enteredList = new Promise<void>((resolve) => {
      signalEnteredList = resolve;
    });
    const listSpy = vi
      .spyOn(ws.sessionService, 'listPromptLedgerSessionIds')
      .mockImplementation(async (state, signal) => {
        signalEnteredList();
        await gate;
        return origList(state, signal);
      });

    const cache = makeCache({
      watchDirectory: null,
      now: () => virtualNow,
    });

    const abandoned = new AbortController();
    const abandonedScan = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
      signal: abandoned.signal,
    });
    // Wait until the abandoned load is parked inside the gated enumeration, so
    // it is genuinely in flight (and still registered) when its waiter leaves.
    await enteredList;
    abandoned.abort();
    await expect(abandonedScan).rejects.toThrow();

    // A still-connected caller arriving before the doomed load observes its
    // abort must start a fresh scan, not inherit the teardown AbortError.
    const live = new AbortController();
    const liveScan = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
      signal: live.signal,
    });
    releaseList();
    expect((await liveScan).map((item) => item.sessionId)).toEqual([id]);
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it('keeps entries past TTL expiry so an unchanged ledger is not re-read after an idle gap', async () => {
    const ws = makeWorkspace();
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const mtime = Date.now() - 60_000;
    ws.seedLedger(id, [inFlight('p1', mtime)], mtime);

    // Real timers: the expiry callback must retain the verdicts.
    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 5,
      unwatchedTtlMs: 5,
    });
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: Date.now() - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);

    // Past both the TTL and the coarse clock window for the ledger's ctime.
    await new Promise((resolve) => setTimeout(resolve, 90));

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const openSpy = vi.spyOn(fs.promises, 'open');
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: Date.now() - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
    // Expiry re-enumerates and re-stats, but reuses the unchanged verdict.
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('does not let a joiner reuse a refresh snapshot that re-dirtied a session mid-batch', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const first = randomUUID();
    const second = randomUUID();
    const firstPath = ws.seedLedger(
      first,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );
    const secondPath = ws.seedLedger(
      second,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    // External append to the second ledger: no directory timestamp change.
    appendPromptLedgerRecord(secondPath, inFlight('p2', realNow));

    let releaseLstat!: () => void;
    let signalEnteredLstat!: () => void;
    const lstatGate = new Promise<void>((resolve) => {
      releaseLstat = resolve;
    });
    const enteredLstat = new Promise<void>((resolve) => {
      signalEnteredLstat = resolve;
    });
    const origLstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target) => {
      if (String(target) === firstPath) {
        // Inside the batch: the refresh has already drained its dirty set and
        // registered itself, so this event lands on the installed slot only.
        handles[0]!.emit(path.basename(secondPath));
        signalEnteredLstat();
        await lstatGate;
      }
      return origLstat(target);
    });

    // Dirty the first ledger so the next scan runs an incremental refresh.
    handles[0]!.emit(path.basename(firstPath));
    const leader = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    // Join only once the refresh is genuinely in flight and parked.
    await enteredLstat;
    const joiner = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    releaseLstat();
    expect((await leader).map((item) => item.sessionId)).toEqual([]);
    expect((await joiner).map((item) => item.sessionId)).toEqual([second]);
  });

  it('reconciles a ledger created inside the coarse clock tick even when the directory stat looks unchanged', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    // Stay inside the coarse filesystem clock window relative to the real
    // directory timestamps.
    const virtualNow = realNow + 5;
    const day = 24 * 60 * 60 * 1000;
    ws.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    const preMutationDirStat = fs.statSync(ws.chatsDir);
    const created = randomUUID();
    ws.seedLedger(created, [inFlight('p1', realNow)], realNow);

    // A coarse-clock filesystem can report the pre-mutation directory
    // timestamps, so only the coarse-window guard forces the reconcile.
    const origStat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target) =>
      String(target) === ws.chatsDir ? preMutationDirStat : origStat(target),
    );

    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([created]);
  });

  it('survives a watch factory that throws synchronously', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    ws.seedLedger(id, [inFlight('p1', realNow - 60_000)], realNow - 60_000);

    const cache = makeCache({
      watchDirectory: () => {
        throw Object.assign(new Error('watcher unavailable'), {
          code: 'EMFILE',
        });
      },
      now: () => virtualNow,
    });
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
  });

  it('keeps other sessions visible and retries the failed one when a single lstat fails transiently', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const healthy = randomUUID();
    const failing = randomUUID();
    ws.seedLedger(
      healthy,
      [inFlight('p1', realNow - 60_000)],
      realNow - 60_000,
    );
    const failingPath = ws.seedLedger(
      failing,
      [inFlight('p1', realNow - 60_000)],
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    const origLstat = fs.promises.lstat.bind(fs.promises);
    let injected = false;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target) => {
      if (!injected && String(target) === failingPath) {
        injected = true;
        throw Object.assign(new Error('io error'), { code: 'EIO' });
      }
      return origLstat(target);
    });

    const degraded = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(degraded.map((item) => item.sessionId)).toEqual([healthy]);
    expect(String(failingPath)).toContain(failing);

    const recovered = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(recovered.map((item) => item.sessionId).sort()).toEqual(
      [healthy, failing].sort(),
    );
  });

  it('does not let a wider-window joiner reuse a narrower in-flight snapshot', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const old = randomUUID();
    ws.seedLedger(old, [inFlight('p1', realNow - 3 * day)], realNow - 3 * day);
    ws.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    let releaseList!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    const origList = ws.sessionService.listPromptLedgerSessionIds.bind(
      ws.sessionService,
    );
    vi.spyOn(
      ws.sessionService,
      'listPromptLedgerSessionIds',
    ).mockImplementation(async (state, signal) => {
      await gate;
      return origList(state, signal);
    });

    const cache = makeCache({ watchDirectory: null, now: () => virtualNow });
    const narrow = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - 60 * 60 * 1000,
    });
    const wide = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - 7 * day,
    });
    releaseList();
    expect(await narrow).toEqual([]);
    expect((await wide).map((item) => item.sessionId)).toEqual([old]);
  });

  it('decrements the ledger budget on eviction so a retained directory stays warm', async () => {
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const seed = (name: string, count: number) => {
      const workspace = makeWorkspace(name);
      for (let i = 0; i < count; i += 1) {
        workspace.seedLedger(
          randomUUID(),
          settled('p1', realNow - 60_000),
          realNow - 60_000,
        );
      }
      return workspace;
    };
    const a = seed('budget-a', 2);
    const b = seed('budget-b', 1);
    const c = seed('budget-c', 1);

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({
      watchDirectory,
      maxTotalLedgers: 3,
      now: () => virtualNow,
    });
    const scan = (workspace: ReturnType<typeof makeWorkspace>) =>
      cache.scan({
        sessionService: workspace.sessionService,
        sinceMs: virtualNow - day,
      });

    await scan(a);
    await scan(b);
    // Installing c evicts a (2 entries), leaving b and c within the budget.
    await scan(c);

    const bListSpy = vi.spyOn(b.sessionService, 'listPromptLedgerSessionIds');
    await scan(b);
    expect(bListSpy).not.toHaveBeenCalled();
  });

  it('attaches the directory watcher before enumerating ledgers', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    ws.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const origList = ws.sessionService.listPromptLedgerSessionIds.bind(
      ws.sessionService,
    );
    let watchersAtEnumeration = -1;
    vi.spyOn(
      ws.sessionService,
      'listPromptLedgerSessionIds',
    ).mockImplementation(async (state, signal) => {
      watchersAtEnumeration = handles.length;
      return origList(state, signal);
    });

    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(watchersAtEnumeration).toBe(1);
  });

  it('refreshes only the appended session when the daemon ledger sink writes in unwatched mode', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    ws.seedLedger(id, [inFlight('p1', realNow - 60_000)], realNow - 60_000);
    for (let i = 0; i < 4; i += 1) {
      ws.seedLedger(
        randomUUID(),
        settled('p1', realNow - 60_000),
        realNow - 60_000,
      );
    }

    // No watcher at all: only the production sink's synchronous notify can
    // catch this in-place append before the TTL.
    const cache = makeCache({ watchDirectory: null, now: () => virtualNow });
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const lstatSpy = vi.spyOn(fs.promises, 'lstat');
    createPromptLedgerSink(ws.workspaceCwd, ws.runtimeBaseDir).appendSync(
      id,
      completed('p1', realNow),
    );

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    expect(listSpy).not.toHaveBeenCalled();
    expect(lstatSpy).toHaveBeenCalledTimes(1);
  });

  it('performs zero main-thread sync filesystem calls and yields to the event loop while scanning', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    for (let i = 0; i < 64; i += 1) {
      ws.seedLedger(
        randomUUID(),
        [inFlight('p1', realNow - 60_000 - i * 10)],
        realNow - 60_000 - i * 10,
      );
    }

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');

    let immediateFiredBeforeResolve = false;
    let resolved = false;
    const scanPromise = cache
      .scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      })
      .then((items) => {
        resolved = true;
        return items;
      });
    setImmediate(() => {
      if (!resolved) immediateFiredBeforeResolve = true;
    });
    const items = await scanPromise;
    expect(items).toHaveLength(64);
    expect(immediateFiredBeforeResolve).toBe(true);
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(lstatSyncSpy).not.toHaveBeenCalled();
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(readFileSyncSpy).not.toHaveBeenCalled();
  });

  it('skips a FIFO ledger path without blocking', async () => {
    if (process.platform === 'win32') return;
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const real = randomUUID();
    ws.seedLedger(real, [inFlight('p1', realNow - 60_000)], realNow - 60_000);
    const fifoId = randomUUID();
    execFileSync('mkfifo', [ws.sessionService.getPromptLedgerPath(fifoId)]);

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const openSpy = vi.spyOn(fs.promises, 'open');
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([real]);
    expect(
      openSpy.mock.calls.some(([target]) => String(target).includes(fifoId)),
    ).toBe(false);
  });

  it('covers a notification that arrived before the drain without re-dirtying the session', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    // A non-ledger file changes the directory timestamps, so the next scan
    // reconciles by listing it.
    fs.writeFileSync(path.join(ws.chatsDir, 'noise.txt'), 'noise');
    bumpDirClock(ws.chatsDir);

    let releaseReaddir!: () => void;
    let signalEnteredReaddir!: () => void;
    const readdirGate = new Promise<void>((resolve) => {
      releaseReaddir = resolve;
    });
    const enteredReaddir = new Promise<void>((resolve) => {
      signalEnteredReaddir = resolve;
    });
    const origReaddir = fs.promises.readdir.bind(fs.promises);
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
      target: fs.PathLike,
    ) => {
      if (String(target) === ws.chatsDir) {
        // Pre-drain notification: this batch is about to cover the session.
        appendPromptLedgerRecord(ledgerPath, inFlight('p2', realNow));
        notifyRestartRecoveryLedgerChanged(ledgerPath);
        signalEnteredReaddir();
        await readdirGate;
      }
      return origReaddir(target);
    }) as unknown as typeof fs.promises.readdir);

    const openSpy = vi.spyOn(fs.promises, 'open');
    const leader = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    await enteredReaddir;
    const joiner = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    releaseReaddir();

    expect((await leader).map((item) => item.sessionId)).toEqual([id]);
    // The joiner reuses the covered load: no second tail read.
    expect((await joiner).map((item) => item.sessionId)).toEqual([id]);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('does not serve a half-refreshed snapshot after the refreshing caller was abandoned', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      [inFlight('p1', realNow - 60_000)],
      realNow - 60_000,
    );

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);

    // Settle the ledger and notify, so the next scan starts a refresh for it.
    appendPromptLedgerRecord(ledgerPath, completed('p1', realNow));
    handles[0]!.emit(path.basename(ledgerPath));

    let releaseLstat!: () => void;
    let enteredLstat!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLstat = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enteredLstat = resolve;
    });
    const origLstat = fs.promises.lstat.bind(fs.promises);
    let gated = false;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target) => {
      if (!gated && String(target) === ledgerPath) {
        gated = true;
        enteredLstat();
        await gate;
      }
      return origLstat(target);
    });

    const abandoned = new AbortController();
    const leader = cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
      signal: abandoned.signal,
    });
    await entered;
    // The refresh has drained the dirty set and is parked mid-batch.
    abandoned.abort();
    await expect(leader).rejects.toThrow();

    const replacement = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    releaseLstat();
    // The settled session must not be served from the orphan's stale slot.
    expect(replacement).toEqual([]);
  });

  it('escalates to a full scan when the reconcile readdir fails', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    ws.seedLedger(id, [inFlight('p1', realNow - 60_000)], realNow - 60_000);

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);

    // Force a reconcile, then fail it once.
    fs.writeFileSync(path.join(ws.chatsDir, 'noise.txt'), 'noise');
    bumpDirClock(ws.chatsDir);
    const origReaddir = fs.promises.readdir.bind(fs.promises);
    let failed = false;
    vi.spyOn(fs.promises, 'readdir').mockImplementation((async (
      target: fs.PathLike,
    ) => {
      if (!failed && String(target) === ws.chatsDir) {
        failed = true;
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return origReaddir(target);
    }) as unknown as typeof fs.promises.readdir);

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps permanently unreadable ledgers off the dirty budget and retries them on a backoff', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const torn = RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY + 1;
    for (let i = 0; i < torn; i += 1) {
      const ledgerPath = ws.sessionService.getPromptLedgerPath(randomUUID());
      mkdirSync(ws.chatsDir, { recursive: true });
      // Non-empty but unparseable: the reader yields no evidence every time.
      fs.writeFileSync(ledgerPath, '{"v":1,"promptId":"p1"\n');
      const d = new Date(mtime);
      utimesSync(ledgerPath, d, d);
    }
    const settledDir = new Date(mtime);
    utimesSync(ws.chatsDir, settledDir, settledDir);

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const openSpy = vi.spyOn(fs.promises, 'open');
    // First retry is immediate and incremental: no re-enumeration.
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledTimes(torn);

    // Still failing: the next request inside the backoff is a warm hit.
    openSpy.mockClear();
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('downgrades to the unwatched TTL when the watch factory throws', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const cache = makeCache({
      watchDirectory: () => {
        throw new Error('watcher unavailable');
      },
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    // Past the unwatched TTL but well short of the watched one.
    virtualNow += 3_000;
    appendPromptLedgerRecord(ledgerPath, inFlight('p2', realNow));
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
  });

  it('retries a widen read that failed instead of caching it as unreadable', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      [inFlight('p1', realNow - 3 * day)],
      realNow - 3 * day,
    );

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    const origOpen = fs.promises.open.bind(fs.promises);
    let failed = false;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      target: fs.PathLike,
      flags: string | number | undefined,
      mode: fs.Mode | undefined,
    ) => {
      if (!failed && String(target) === ledgerPath) {
        failed = true;
        throw Object.assign(new Error('too many open files'), {
          code: 'EMFILE',
        });
      }
      return origOpen(target, flags, mode);
    }) as unknown as typeof fs.promises.open);

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - 7 * day,
      }),
    ).toEqual([]);
    // Same window, clock not advanced: the retry must still surface it.
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - 7 * day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
  });

  it('accumulates watcher events that arrive during the first enumeration', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(
      id,
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });

    // Append after every ledger has been read, while the scan is still in
    // flight (the post-enumeration directory stat), so only the in-flight
    // accumulation can carry the change into the installed slot.
    const origStat = fs.promises.stat.bind(fs.promises);
    let dirStats = 0;
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target) => {
      if (String(target) === ws.chatsDir) {
        dirStats += 1;
        if (dirStats === 2) {
          appendPromptLedgerRecord(ledgerPath, inFlight('p2', realNow));
          handles[0]!.emit(path.basename(ledgerPath));
        }
      }
      return origStat(target);
    });

    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);
    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    expect(
      (
        await cache.scan({
          sessionService: ws.sessionService,
          sinceMs: virtualNow - day,
        })
      ).map((item) => item.sessionId),
    ).toEqual([id]);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('forces a re-enumeration when a directory-level event arrives during the first enumeration', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    ws.seedLedger(
      randomUUID(),
      settled('p1', realNow - 60_000),
      realNow - 60_000,
    );

    const { watchDirectory, handles } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const origStat = fs.promises.stat.bind(fs.promises);
    let dirStats = 0;
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target) => {
      if (String(target) === ws.chatsDir) {
        dirStats += 1;
        if (dirStats === 2) handles[0]!.emit(null);
      }
      return origStat(target);
    });

    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('does not reopen a backed-off unreadable ledger when an unrelated write dirties the slot', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    const virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const tornId = randomUUID();
    const tornPath = ws.sessionService.getPromptLedgerPath(tornId);
    mkdirSync(ws.chatsDir, { recursive: true });
    fs.writeFileSync(tornPath, '{"v":1,"promptId":"p1"\n');
    utimesSync(tornPath, new Date(mtime), new Date(mtime));
    const healthyId = randomUUID();
    const healthyPath = ws.seedLedger(healthyId, settled('p1', mtime), mtime);
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const scan = () =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });
    await scan(); // cold: arms an immediate retry
    await scan(); // due retry fails again: arms the backoff

    // An unrelated in-process write dirties the slot inside the backoff.
    appendPromptLedgerRecord(healthyPath, inFlight('p2', realNow));
    notifyRestartRecoveryLedgerChanged(healthyPath);
    const openSpy = vi.spyOn(fs.promises, 'open');
    await scan();
    const opened = openSpy.mock.calls.map(([target]) => String(target));
    expect(opened.some((target) => target.includes(tornId))).toBe(false);
    expect(opened.some((target) => target.includes(healthyId))).toBe(true);
  });

  it('re-reads a backed-off ledger once the backoff expires and clears it after a successful read', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const id = randomUUID();
    const ledgerPath = ws.sessionService.getPromptLedgerPath(id);
    mkdirSync(ws.chatsDir, { recursive: true });
    fs.writeFileSync(ledgerPath, '{"v":1,"promptId":"p1"\n');
    utimesSync(ledgerPath, new Date(mtime), new Date(mtime));
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const scan = () =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });
    await scan();
    await scan(); // backoff armed

    virtualNow += 6_000; // past RETRY_BACKOFF_MS
    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const openSpy = vi.spyOn(fs.promises, 'open');
    await scan();
    expect(listSpy).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Repair the ledger: the next due retry reads it and lists the session.
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: mtime }) +
        '\n',
    );
    virtualNow += 6_000;
    expect((await scan()).map((item) => item.sessionId)).toEqual([id]);
  });

  it('escalates an over-budget reconcile to a full scan that returns every new session', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    ws.seedLedger(randomUUID(), settled('p1', mtime), mtime);
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    expect(
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      }),
    ).toEqual([]);

    const created: string[] = [];
    for (let i = 0; i < RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY + 1; i += 1) {
      const id = randomUUID();
      created.push(id);
      ws.seedLedger(id, [inFlight('p1', mtime)], mtime);
    }
    bumpDirClock(ws.chatsDir);
    virtualNow += 1_000; // clear the coarse window

    const listSpy = vi.spyOn(ws.sessionService, 'listPromptLedgerSessionIds');
    const items = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(items.map((item) => item.sessionId).sort()).toEqual(
      [...created].sort(),
    );
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('bounds unreadable-ledger reads across unwatched TTL cycles', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const id = randomUUID();
    const ledgerPath = ws.sessionService.getPromptLedgerPath(id);
    mkdirSync(ws.chatsDir, { recursive: true });
    fs.writeFileSync(ledgerPath, '{"v":1,"promptId":"p1"\n');
    utimesSync(ledgerPath, new Date(mtime), new Date(mtime));
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    // No watcher: the 2 s unwatched TTL expires several times inside one backoff.
    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    const openSpy = vi.spyOn(fs.promises, 'open');
    for (let i = 0; i < 12; i += 1) {
      await cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });
      virtualNow += 500;
    }
    // 6 s of requests: the cold read plus at most one retry per 5 s backoff.
    expect(openSpy.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('serves every new session after an over-budget escalation once the coarse tick settles', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    ws.seedLedger(randomUUID(), settled('p1', mtime), mtime);
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const { watchDirectory } = createFakeWatcherRegistry();
    const cache = makeCache({ watchDirectory, now: () => virtualNow });
    const scan = () =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });
    expect(await scan()).toEqual([]);

    const created: string[] = [];
    for (let i = 0; i < RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY + 1; i += 1) {
      const id = randomUUID();
      created.push(id);
      ws.seedLedger(id, [inFlight('p1', mtime)], mtime);
    }
    bumpDirClock(ws.chatsDir);
    virtualNow += 1_000;
    expect((await scan()).map((item) => item.sessionId).sort()).toEqual(
      [...created].sort(),
    );

    // Let real time settle the coarse window: a retained stale slot would now
    // warm-hit and hide every new session, so the escalation must have dropped
    // it and reinstalled a complete one.
    virtualNow += 1_000;
    expect((await scan()).map((item) => item.sessionId).sort()).toEqual(
      [...created].sort(),
    );
  });

  it('does not reopen a backed-off ledger through a widen pass after an expiry reinstall', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 3 * day;
    const id = randomUUID();
    const ledgerPath = ws.sessionService.getPromptLedgerPath(id);
    mkdirSync(ws.chatsDir, { recursive: true });
    fs.writeFileSync(ledgerPath, '{"v":1,"promptId":"p1"\n');
    utimesSync(ledgerPath, new Date(mtime), new Date(mtime));
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    const scan = (windowMs: number) =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - windowMs,
      });

    await scan(day); // torn ledger is outside this window: not read
    await scan(7 * day); // widen reads it, fails, arms an immediate retry
    await scan(7 * day); // due retry fails again: arms the backoff

    // Cross the unwatched TTL with the narrower window: the reinstall rebuilds
    // cachedSinceMs without reading the out-of-window ledger.
    virtualNow += 2_500;
    await scan(day);

    const openSpy = vi.spyOn(fs.promises, 'open');
    await scan(7 * day); // widen again, still inside the backoff
    expect(
      openSpy.mock.calls.some(([target]) => String(target) === ledgerPath),
    ).toBe(false);
  });

  it('re-reads a ledger that changed even while its retry backoff is still armed', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const id = randomUUID();
    const ledgerPath = ws.sessionService.getPromptLedgerPath(id);
    mkdirSync(ws.chatsDir, { recursive: true });
    fs.writeFileSync(ledgerPath, '{"v":1,"promptId":"p1"\n');
    utimesSync(ledgerPath, new Date(mtime), new Date(mtime));
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    const scan = () =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });
    await scan();
    await scan(); // backoff armed for the unreadable ledger

    // The file becomes readable: its identity changed, so the backoff must not
    // suppress the read on the next expiry-driven full scan.
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: mtime }) +
        '\n',
    );
    virtualNow += 2_500; // past the unwatched TTL, inside the 5 s backoff
    expect((await scan()).map((item) => item.sessionId)).toEqual([id]);
  });

  it('lists a backed-off ledger repaired out-of-window with its mtime preserved', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 3 * day;
    const id = randomUUID();
    const ledgerPath = ws.sessionService.getPromptLedgerPath(id);
    mkdirSync(ws.chatsDir, { recursive: true });
    fs.writeFileSync(ledgerPath, '{"v":1,"promptId":"p1"\n');
    utimesSync(ledgerPath, new Date(mtime), new Date(mtime));
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    const scan = (windowMs: number) =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - windowMs,
      });
    await scan(day);
    await scan(7 * day);
    await scan(7 * day); // backoff armed
    // Pin both the torn fixture and the armed backoff: a readable fixture would
    // be listed here, and a disarmed backoff would re-open the ledger.
    const openSpy = vi.spyOn(fs.promises, 'open');
    expect(await scan(7 * day)).toEqual([]);
    expect(
      openSpy.mock.calls.some(([target]) => String(target) === ledgerPath),
    ).toBe(false);
    openSpy.mockRestore();

    // Repair the file but restore its mtime, so only size/ctime differ. The
    // reinstall below does not read it (out of window), so the carry loop's
    // identity check is the only thing that can drop the stale deadline.
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: mtime }) +
        '\n',
    );
    utimesSync(ledgerPath, new Date(mtime), new Date(mtime));

    virtualNow += 2_500; // cross the unwatched TTL, still inside the backoff
    await scan(day);
    expect((await scan(7 * day)).map((item) => item.sessionId)).toEqual([id]);
  });

  it('drops the deadline for a ledger that healed during the reinstall', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(id, [inFlight('p1', mtime)], mtime);
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    const scan = () =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });

    // Two transient read failures arm the backoff without touching the file.
    const origOpen = fs.promises.open.bind(fs.promises);
    let failures = 0;
    let realReads = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      target: fs.PathLike,
      flags: string | number | undefined,
      mode: fs.Mode | undefined,
    ) => {
      if (String(target) === ledgerPath) {
        if (failures < 2) {
          failures += 1;
          throw Object.assign(new Error('busy'), { code: 'EMFILE' });
        }
        realReads += 1;
      }
      return origOpen(target, flags, mode);
    }) as unknown as typeof fs.promises.open);

    await scan();
    await scan(); // backoff armed, file untouched
    // Both arming reads must have gone through the mocked open and thrown, and
    // an immediate in-backoff scan must not reopen the ledger.
    expect(failures).toBe(2);
    expect(realReads).toBe(0);
    expect(await scan()).toEqual([]);
    expect(realReads).toBe(0);

    // Past both the TTL and the backoff: the reinstall reads it successfully.
    virtualNow += 6_000;
    expect((await scan()).map((item) => item.sessionId)).toEqual([id]);
    expect(realReads).toBe(1);

    // The healed ledger needs no further retry, so the next request is a warm
    // hit that still lists it and opens nothing.
    const healed = await scan();
    expect(healed.map((item) => item.sessionId)).toEqual([id]);
    expect(realReads).toBe(1);
  });

  it('drops the deadline for a ledger that healed into a settled verdict', async () => {
    const ws = makeWorkspace();
    const realNow = Date.now();
    let virtualNow = realNow + 10_000;
    const day = 24 * 60 * 60 * 1000;
    const mtime = realNow - 60_000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(id, settled('p1', mtime), mtime);
    utimesSync(ws.chatsDir, new Date(mtime), new Date(mtime));

    const cache = makeCache({
      watchDirectory: null,
      watchedTtlMs: 30_000,
      unwatchedTtlMs: 2_000,
      now: () => virtualNow,
    });
    const scan = () =>
      cache.scan({
        sessionService: ws.sessionService,
        sinceMs: virtualNow - day,
      });

    const origOpen = fs.promises.open.bind(fs.promises);
    let failures = 0;
    let realReads = 0;
    vi.spyOn(fs.promises, 'open').mockImplementation((async (
      target: fs.PathLike,
      flags: string | number | undefined,
      mode: fs.Mode | undefined,
    ) => {
      if (String(target) === ledgerPath) {
        if (failures < 2) {
          failures += 1;
          throw Object.assign(new Error('busy'), { code: 'EMFILE' });
        }
        realReads += 1;
      }
      return origOpen(target, flags, mode);
    }) as unknown as typeof fs.promises.open);

    await scan();
    await scan();
    // Both arming reads must have gone through the mocked open and thrown, and
    // an immediate in-backoff scan must not reopen the settled ledger either.
    expect(failures).toBe(2);
    expect(realReads).toBe(0);
    expect(await scan()).toEqual([]);
    expect(realReads).toBe(0);

    // The reinstall heals the ledger into a settled verdict, which is still
    // not a recoverable interruption but owes no retry either.
    virtualNow += 6_000;
    expect(await scan()).toEqual([]);
    expect(realReads).toBe(1);

    // A kind-narrowed guard would carry the stale deadline here and re-open
    // this unchanged, already-read settled ledger on the next request.
    expect(await scan()).toEqual([]);
    expect(realReads).toBe(1);
  });

  it('preserves circuit-breaker metadata on closed-cache uncached scans', async () => {
    const ws = makeWorkspace();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const id = randomUUID();
    const ledgerPath = ws.seedLedger(id, [inFlight('p1', now - 4_000)]);
    for (let i = 1; i <= 3; i += 1) {
      appendPromptLedgerAutoContinueAttempt(ledgerPath, {
        promptId: `p${i}`,
        cause: 'in_flight',
        attempt: i,
        at: now - 3_500 + i * 500,
      });
      appendPromptLedgerRecord(
        ledgerPath,
        inFlight(`p${i + 1}`, now - 3_000 + i * 500),
      );
    }

    const cache = makeCache({ watchDirectory: null });
    cache.close();
    const items = await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: now - day,
    });
    expect(items).toEqual([
      expect.objectContaining({
        sessionId: id,
        interruption: 'in_flight',
        autoContinueCircuitBroken: true,
        unplannedRecoveryCount: 3,
      }),
    ]);
  });
});
