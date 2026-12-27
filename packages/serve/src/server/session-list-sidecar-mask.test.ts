/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeSessionArtifactSummarySidecar } from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { writeSessionGoalSidecar } from '@qwen-code/qwen-code-core/services/session-goal-sidecar.js';
import { writeSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  PersistedSessionListCache,
  type PersistedSessionListSnapshot,
} from './persisted-session-list-cache.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
  reconcileWorkspaceSessionListCache,
} from './session-list.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;
const isNonDarwin = process.platform !== 'darwin';

interface MockWatcherControl {
  emit: (filename: string | null) => void;
  fail: () => void;
}

function createFakeBridge(): AcpSessionBridge {
  return {
    listWorkspaceSessions: () => [],
    getSessionSummary: (sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    },
  } as unknown as AcpSessionBridge;
}

function installMockWatcher(): MockWatcherControl {
  let listener: ((eventType: string, filename: string | null) => void) | null =
    null;
  let errorHandler: (() => void) | null = null;
  vi.spyOn(fsSync, 'watch').mockImplementation(((
    _dir: fsSync.PathLike,
    _opts: unknown,
    cb?: (eventType: string, filename: string | null) => void,
  ) => {
    listener = cb ?? null;
    return {
      on: (event: string, handler: () => void) => {
        if (event === 'error') errorHandler = handler;
      },
      close: vi.fn(),
    } as unknown as fsSync.FSWatcher;
  }) as unknown as typeof fsSync.watch);
  return {
    emit: (filename) => listener?.('change', filename),
    fail: () => errorHandler?.(),
  };
}

function writeTranscript(
  chatsDir: string,
  workspaceCwd: string,
  sessionId: string,
): void {
  const line = JSON.stringify({
    type: 'user',
    cwd: workspaceCwd,
    sessionId,
    timestamp: '2026-12-12T00:00:00.000Z',
    message: { role: 'user', parts: [{ text: `prompt-${sessionId}` }] },
  });
  fsSync.writeFileSync(path.join(chatsDir, `${sessionId}.jsonl`), `${line}\n`);
}

function spySidecarProbes(): {
  probedPaths: string[];
  clear: () => void;
} {
  const probedPaths: string[] = [];
  const methods = [
    'getPrSessionPathForArchiveState',
    'getWorktreeSessionPathForArchiveState',
    'getArtifactSummaryPathForArchiveState',
    'getGoalSessionPathForArchiveState',
    'getPromptLedgerPath',
  ] as const;
  for (const method of methods) {
    const original = SessionService.prototype[method] as (
      ...args: unknown[]
    ) => string;
    vi.spyOn(SessionService.prototype, method).mockImplementation(function (
      this: SessionService,
      ...args: unknown[]
    ): string {
      const resolved = original.apply(this, args);
      probedPaths.push(path.basename(resolved));
      return resolved;
    } as never);
  }
  return {
    probedPaths,
    clear: () => {
      probedPaths.length = 0;
    },
  };
}

describe('session-list sidecarMask optimization & consistency invariants', () => {
  let rootDir: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;

  beforeEach(() => {
    clearPersistedSessionListCacheForTest();
    resetSessionScannerCacheForTesting();
    rootDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'qwen-sidecar-mask-'));
    workspaceCwd = path.join(rootDir, 'repo');
    runtimeBaseDir = path.join(rootDir, 'runtime');
    fsSync.mkdirSync(workspaceCwd, { recursive: true });
    fsSync.mkdirSync(runtimeBaseDir, { recursive: true });
    chatsDir = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionService(workspaceCwd).getChatsDirForArchiveState('active'),
    );
    fsSync.mkdirSync(chatsDir, { recursive: true });
    vi.stubEnv('QWEN_SESSION_SCAN_MIN_FILES', '0');
  });

  afterEach(() => {
    clearPersistedSessionListCacheForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetSessionScannerCacheForTesting();
    fsSync.rmSync(rootDir, { recursive: true, force: true });
  });

  it.skipIf(!hasLocalScanner || !isNonDarwin)(
    'skips absent sidecar probes on cold page while reading all present sidecars, then stops skipping after dirty events',
    async () => {
      const watcher = installMockWatcher();
      const sEmpty = '11111111-1111-4111-8111-111111111100';
      const sFull = '11111111-1111-4111-8111-111111111101';
      writeTranscript(chatsDir, workspaceCwd, sEmpty);
      writeTranscript(chatsDir, workspaceCwd, sFull);

      // Populate all 5 sidecars on sFull; leave sEmpty with zero sidecars.
      await writeSessionPrs(path.join(chatsDir, `${sFull}.pr.json`), [
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'open',
          createdAt: '2026-12-12T00:00:00.000Z',
        },
      ]);
      const wtDir = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-full');
      fsSync.mkdirSync(wtDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtDir, sFull);
      await writeWorktreeSession(
        path.join(chatsDir, `${sFull}.worktree.json`),
        {
          slug: 'wt-full',
          worktreePath: wtDir,
          worktreeBranch: 'worktree-wt-full',
          originalCwd: workspaceCwd,
          workspaceCwd,
          originalBranch: 'main',
          originalHeadCommit: 'source-sha',
          worktreeBase: 'base-sha',
        },
      );
      writeSessionArtifactSummarySidecar(
        path.join(chatsDir, `${sFull}.artifacts.json`),
        3,
      );
      await writeSessionGoalSidecar(path.join(chatsDir, `${sFull}.goal.json`), {
        v: 1,
        goalId: 'goal-w10',
        status: 'active',
        objective: 'Ship W10',
        updatedAt: Date.parse('2026-12-12T00:00:00.000Z'),
      });
      fsSync.writeFileSync(
        path.join(chatsDir, `${sFull}.ledger.jsonl`),
        `${JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 })}\n`,
      );

      const probes = spySidecarProbes();
      const page1 = await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );

      const emptyRow = page1.sessions.find((s) => s.sessionId === sEmpty);
      const fullRow = page1.sessions.find((s) => s.sessionId === sFull);
      expect(emptyRow).toBeDefined();
      expect(fullRow).toBeDefined();

      // Zero probes touched any of sEmpty's 5 absent sidecars.
      expect(probes.probedPaths.filter((p) => p.startsWith(sEmpty))).toEqual(
        [],
      );
      // All 5 sidecar classes on sFull were read and projected accurately.
      expect(fullRow?.prs?.[0]?.number).toBe(42);
      expect(fullRow?.artifactCount).toBe(3);
      expect(fullRow?.goal?.objective).toBe('Ship W10');
      expect(fullRow?.needsContinuation).toBe(true);
      expect(fullRow?.worktree?.slug).toBe('wt-full');

      // Warm cache hit also skips worktree revalidation for sEmpty (mask bit 1 === 0).
      probes.clear();
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probes.probedPaths.filter((p) => p.startsWith(sEmpty))).toEqual(
        [],
      );

      // Now write a brand-new .pr.json for sEmpty and deliver watcher event.
      await writeSessionPrs(path.join(chatsDir, `${sEmpty}.pr.json`), [
        {
          number: 99,
          url: 'https://github.com/QwenLM/qwen-code/pull/99',
          state: 'open',
          createdAt: '2026-12-12T00:00:00.000Z',
        },
      ]);
      watcher.emit(`${sEmpty}.pr.json`);

      probes.clear();
      const pageAfterPr = await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      const updatedEmpty = pageAfterPr.sessions.find(
        (s) => s.sessionId === sEmpty,
      );
      expect(updatedEmpty?.prs?.[0]?.number).toBe(99);
      // Mask was evicted -> full probe ran for sEmpty (including other sidecars).
      expect(probes.probedPaths).toContain(`${sEmpty}.pr.json`);
      expect(probes.probedPaths).toContain(`${sEmpty}.goal.json`);

      // Also verify newly created .worktree.json on a clean masked row clears its mask.
      const sWtLater = '11111111-1111-4111-8111-111111111102';
      writeTranscript(chatsDir, workspaceCwd, sWtLater);
      clearPersistedSessionListCacheForTest();
      probes.clear();
      const coldWt = await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(
        coldWt.sessions.find((s) => s.sessionId === sWtLater)?.worktree,
      ).toBeUndefined();
      expect(probes.probedPaths.filter((p) => p.startsWith(sWtLater))).toEqual(
        [],
      );

      const wtDir2 = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-later');
      fsSync.mkdirSync(wtDir2, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtDir2, sWtLater);
      await writeWorktreeSession(
        path.join(chatsDir, `${sWtLater}.worktree.json`),
        {
          slug: 'wt-later',
          worktreePath: wtDir2,
          worktreeBranch: 'worktree-wt-later',
          originalCwd: workspaceCwd,
          workspaceCwd,
          originalBranch: 'main',
          originalHeadCommit: 'source-sha',
          worktreeBase: 'base-sha',
        },
      );
      watcher.emit(`${sWtLater}.worktree.json`);

      const afterWt = await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(
        afterWt.sessions.find((s) => s.sessionId === sWtLater)?.worktree?.slug,
      ).toBe('wt-later');
    },
  );

  it.skipIf(!hasLocalScanner || !isNonDarwin)(
    'isolates each of the 5 sidecarMask bits individually so only the present class is probed',
    async () => {
      installMockWatcher();
      const sPr = '33333333-3333-4333-8333-333333333301';
      const sWt = '33333333-3333-4333-8333-333333333302';
      const sArt = '33333333-3333-4333-8333-333333333303';
      const sGoal = '33333333-3333-4333-8333-333333333304';
      const sLedger = '33333333-3333-4333-8333-333333333305';

      for (const sid of [sPr, sWt, sArt, sGoal, sLedger]) {
        writeTranscript(chatsDir, workspaceCwd, sid);
      }
      await writeSessionPrs(path.join(chatsDir, `${sPr}.pr.json`), [
        {
          number: 7,
          url: 'https://github.com/QwenLM/qwen-code/pull/7',
          state: 'open',
          createdAt: '2026-12-12T00:00:00.000Z',
        },
      ]);
      const wtDir = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-only');
      fsSync.mkdirSync(wtDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtDir, sWt);
      await writeWorktreeSession(path.join(chatsDir, `${sWt}.worktree.json`), {
        slug: 'wt-only',
        worktreePath: wtDir,
        worktreeBranch: 'worktree-wt-only',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'source-sha',
        worktreeBase: 'base-sha',
      });
      writeSessionArtifactSummarySidecar(
        path.join(chatsDir, `${sArt}.artifacts.json`),
        5,
      );
      await writeSessionGoalSidecar(path.join(chatsDir, `${sGoal}.goal.json`), {
        v: 1,
        goalId: 'g-only',
        status: 'active',
        objective: 'Isolated goal',
        updatedAt: Date.parse('2026-12-12T00:00:00.000Z'),
      });
      fsSync.writeFileSync(
        path.join(chatsDir, `${sLedger}.ledger.jsonl`),
        `${JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 })}\n`,
      );

      const probes = spySidecarProbes();
      const res = await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );

      const probesFor = (sid: string) =>
        probes.probedPaths.filter((p) => p.startsWith(sid));
      expect(probesFor(sPr)).toEqual([`${sPr}.pr.json`]);
      expect(probesFor(sWt)).toEqual([`${sWt}.worktree.json`]);
      expect(probesFor(sArt)).toEqual([`${sArt}.artifacts.json`]);
      expect(probesFor(sGoal)).toEqual([`${sGoal}.goal.json`]);
      expect(probesFor(sLedger)).toEqual([`${sLedger}.ledger.jsonl`]);

      expect(
        res.sessions.find((s) => s.sessionId === sPr)?.prs?.[0]?.number,
      ).toBe(7);
      expect(
        res.sessions.find((s) => s.sessionId === sWt)?.worktree?.slug,
      ).toBe('wt-only');
      expect(
        res.sessions.find((s) => s.sessionId === sArt)?.artifactCount,
      ).toBe(5);
      expect(
        res.sessions.find((s) => s.sessionId === sGoal)?.goal?.objective,
      ).toBe('Isolated goal');
      expect(
        res.sessions.find((s) => s.sessionId === sLedger)?.needsContinuation,
      ).toBe(true);

      // Reconcile without sessionIds clears every cached mask on the snapshot
      // (exercising the sessionId === null branch in session-list.ts).
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: ['active'],
      });
      // Wait for worktree revalidation on sPr (originally mask bit 1 === 0) to
      // now probe .worktree.json because its mask was cleared by whole-snapshot reconcile.
      probes.clear();
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probesFor(sPr)).toContain(`${sPr}.worktree.json`);
    },
  );

  it.skipIf(!hasLocalScanner || !isNonDarwin)(
    'fails closed to full sidecar probing when watcher is unavailable, degrades, or sidecarMask is absent',
    async () => {
      const s0 = '22222222-2222-4222-8222-222222222200';
      writeTranscript(chatsDir, workspaceCwd, s0);

      // 1. Watcher unavailable -> full probe on cold page.
      vi.spyOn(fsSync, 'watch').mockImplementation(() => {
        throw new Error('ENOSPC: watch limit reached');
      });
      const probes = spySidecarProbes();
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probes.probedPaths).toContain(`${s0}.pr.json`);
      expect(probes.probedPaths).toContain(`${s0}.worktree.json`);
      expect(probes.probedPaths).toContain(`${s0}.artifacts.json`);
      expect(probes.probedPaths).toContain(`${s0}.goal.json`);
      expect(probes.probedPaths).toContain(`${s0}.ledger.jsonl`);

      // 2. Watcher starts healthy, then fails -> next call fails closed to full probe.
      clearPersistedSessionListCacheForTest();
      vi.restoreAllMocks();
      const watcher = installMockWatcher();
      const probes2 = spySidecarProbes();
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probes2.probedPaths.filter((p) => p.startsWith(s0))).toEqual([]);

      watcher.fail();
      probes2.clear();
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probes2.probedPaths).toContain(`${s0}.pr.json`);
      expect(probes2.probedPaths).toContain(`${s0}.worktree.json`);
      expect(probes2.probedPaths).toContain(`${s0}.artifacts.json`);
      expect(probes2.probedPaths).toContain(`${s0}.goal.json`);
      expect(probes2.probedPaths).toContain(`${s0}.ledger.jsonl`);

      // 3. Reconcile invalidates masks on a healthy snapshot.
      clearPersistedSessionListCacheForTest();
      vi.restoreAllMocks();
      installMockWatcher();
      const probes3 = spySidecarProbes();
      const catalogScans = vi.spyOn(SessionService.prototype, 'listSessions');
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probes3.probedPaths.filter((p) => p.startsWith(s0))).toEqual([]);

      fsSync.writeFileSync(
        path.join(chatsDir, `${s0}.artifacts.json`),
        JSON.stringify({ version: 1, artifactCount: 7, updatedAt: '' }),
      );
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: ['active'],
        sessionIds: [s0],
      });
      const reconciled = await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(
        reconciled.sessions.find((s) => s.sessionId === s0)?.artifactCount,
      ).toBe(7);
      // Targeted mask clearing, not a dropped snapshot: no second catalog scan,
      // and the row falls back to probing every sidecar class.
      expect(catalogScans).toHaveBeenCalledTimes(1);
      expect(probes3.probedPaths.filter((p) => p.startsWith(s0))).toEqual(
        expect.arrayContaining([
          `${s0}.pr.json`,
          `${s0}.worktree.json`,
          `${s0}.goal.json`,
          `${s0}.ledger.jsonl`,
        ]),
      );

      // 4. Rust disabled (no sidecarMask produced) -> full probe even with healthy watcher.
      clearPersistedSessionListCacheForTest();
      vi.restoreAllMocks();
      installMockWatcher();
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const probes4 = spySidecarProbes();
      await listWorkspaceSessionsForResponse(
        createFakeBridge(),
        workspaceCwd,
        { size: 50 },
        { runtimeBaseDir },
      );
      expect(probes4.probedPaths).toContain(`${s0}.pr.json`);
      expect(probes4.probedPaths).toContain(`${s0}.worktree.json`);
      expect(probes4.probedPaths).toContain(`${s0}.goal.json`);
      expect(probes4.probedPaths).toContain(`${s0}.ledger.jsonl`);
    },
  );

  it.skipIf(!hasLocalScanner || !isNonDarwin)(
    'discovers a silently missed sidecar when the row watchdog expires without rescanning',
    async () => {
      installMockWatcher();
      const id = '11111111-1111-4111-8111-111111111123';
      writeTranscript(chatsDir, workspaceCwd, id);
      const scan = vi.spyOn(SessionService.prototype, 'listSessions');
      const list = () =>
        listWorkspaceSessionsForResponse(
          createFakeBridge(),
          workspaceCwd,
          { size: 50 },
          { runtimeBaseDir },
        );
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      expect((await list()).sessions[0]?.artifactCount).toBeUndefined();
      writeSessionArtifactSummarySidecar(
        path.join(chatsDir, `${id}.artifacts.json`),
        9,
      );
      clock.mockReturnValue(now + 15_000);
      expect((await list()).sessions[0]?.artifactCount).toBe(9);
      expect(scan).toHaveBeenCalledTimes(1);
    },
  );

  it('flushes mid-scan watcher sidecar events and whole-snapshot reconciles to onSidecarMaskDirty', async () => {
    const scope = {
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active' as const,
    };
    let emitWatch: ((name: string | null) => void) | undefined;
    const onSidecarDirty = vi.fn();
    const onSidecarMaskDirty = vi.fn();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      enableDirectoryFingerprint: true,
      onSidecarDirty,
      onSidecarMaskDirty,
      watchDirectory: (_dir, onEvent) => {
        emitWatch = onEvent;
        return { close: vi.fn() };
      },
    });
    try {
      const snap: PersistedSessionListSnapshot = {
        sessions: [],
        truncated: false,
        scanPages: 1,
        scanDurationMs: 1,
        storageMetaById: new Map(),
        summaryById: new Map(),
      };
      let resolveLoader!: (s: PersistedSessionListSnapshot) => void;
      const lookupPromise = cache.lookup(
        scope,
        () =>
          new Promise<PersistedSessionListSnapshot>((resolve) => {
            resolveLoader = resolve;
          }),
        {
          watchDir: chatsDir,
          trustHealthyWatcher: true,
          refreshFiles: async () => snap,
        },
      );
      // Wait for ensureWatcherAsync to mount before loader finishes.
      await vi.waitFor(() => {
        expect(emitWatch).toBeDefined();
        expect(resolveLoader).toBeDefined();
      });

      // Mid-scan sidecar writes arrive while the cold scan is still in flight.
      emitWatch?.('sid-mid-pr.pr.json');
      emitWatch?.('sid-mid-wt.worktree.json');
      resolveLoader(snap);
      await (
        await lookupPromise
      ).promise;

      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, 'sid-mid-pr');
      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, 'sid-mid-wt');
      // Steady-state worktree sidecar notifies onSidecarMaskDirty without
      // invoking onSidecarDirty (preserving torn/corrupt worktree projections).
      onSidecarDirty.mockClear();
      onSidecarMaskDirty.mockClear();
      emitWatch?.('sid-wt.worktree.json');
      expect(onSidecarDirty).not.toHaveBeenCalled();
      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, 'sid-wt');
      emitWatch?.('sid.with.dots.1700000000000.42.worktree-snapshot.json');
      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, 'sid.with.dots');
      // Legacy `<sid>.<tag>.worktree-snapshot.*`: the Rust producer also keys
      // the bit under the first-dot stem, so that id must be invalidated too.
      onSidecarMaskDirty.mockClear();
      emitWatch?.('sid.older.worktree-snapshot.tar.gz');
      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, 'sid');
      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, 'sid.older');

      // Reconcile without sessionIds invalidates every mask on the snapshot.
      onSidecarMaskDirty.mockClear();
      cache.reconcile(scope);
      expect(onSidecarMaskDirty).toHaveBeenCalledWith(snap, null);
    } finally {
      cache.clear();
    }
  });

  it('invalidates every mask once the mid-scan dirty-id buffer overflows', async () => {
    const scope = {
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active' as const,
    };
    let emitWatch: ((name: string | null) => void) | undefined;
    const onSidecarMaskDirty = vi.fn();
    const cache = new PersistedSessionListCache(2_000, 50_000, {
      watchedTtlMs: 30_000,
      enableDirectoryFingerprint: true,
      onSidecarMaskDirty,
      watchDirectory: (_dir, onEvent) => {
        emitWatch = onEvent;
        return { close: vi.fn() };
      },
    });
    try {
      const snap: PersistedSessionListSnapshot = {
        sessions: [],
        truncated: false,
        scanPages: 1,
        scanDurationMs: 1,
        storageMetaById: new Map(),
        summaryById: new Map(),
      };
      let resolveLoader!: (s: PersistedSessionListSnapshot) => void;
      const lookupPromise = cache.lookup(
        scope,
        () =>
          new Promise<PersistedSessionListSnapshot>((resolve) => {
            resolveLoader = resolve;
          }),
        {
          watchDir: chatsDir,
          trustHealthyWatcher: true,
          refreshFiles: async () => snap,
        },
      );
      await vi.waitFor(() => {
        expect(emitWatch).toBeDefined();
        expect(resolveLoader).toBeDefined();
      });

      // MAX_INFLIGHT_DIRTY_SIDECAR_IDS is 256; the 257th distinct id must
      // escalate to a whole-snapshot invalidation instead of being dropped.
      for (let i = 0; i < 257; i += 1) {
        emitWatch?.(`overflow-${i}.pr.json`);
      }
      resolveLoader(snap);
      await (
        await lookupPromise
      ).promise;

      expect(onSidecarMaskDirty.mock.calls).toEqual([[snap, null]]);
    } finally {
      cache.clear();
    }
  });
});
