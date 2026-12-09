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
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  appendPromptLedgerRecord,
  type PromptLedgerRecord,
} from '@qwen-code/acp-bridge/promptLedger';
import {
  notifyRestartRecoveryChatsDirChanged,
  notifyRestartRecoveryLedgerChanged,
  RESTART_RECOVERY_COARSE_FS_CLOCK_TICK_MS,
  RESTART_RECOVERY_MAX_INCREMENTAL_DIRTY,
  RestartRecoveryCache,
  type RestartRecoveryWatcher,
  type WatchRecoveryDirectory,
} from './restart-recovery-cache.js';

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

  it('caches missing chatsDir until created, detects directory inode replacement, and invalidates on notifyChatsDirChanged', async () => {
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

    // Explicit directory invalidation (e.g. archive/delete/move) forces rescan
    // without reusing pre-invalidation state.
    listSpy.mockClear();
    notifyRestartRecoveryChatsDirChanged(ws.chatsDir);
    await cache.scan({
      sessionService: ws.sessionService,
      sinceMs: virtualNow - day,
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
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
});
