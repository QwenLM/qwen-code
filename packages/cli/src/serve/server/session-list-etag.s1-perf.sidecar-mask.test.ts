/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { writeSessionGoalSidecar } from '@qwen-code/qwen-code-core/services/session-goal-sidecar.js';
import { writeSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import {
  resetSessionScannerCacheForTesting,
  resolveSessionScanner,
} from '@qwen-code/qwen-code-core/services/session-scanner.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';
import * as sessionListSidecars from './session-list-sidecars.js';

const hasLocalScanner = resolveSessionScanner() !== undefined;
const isNonDarwin = process.platform !== 'darwin';

async function writeTranscript(
  chatsDir: string,
  workspaceCwd: string,
  sessionId: string,
  options: {
    text?: string;
    timestamp?: string;
    sourceType?: string;
    sourceId?: string;
    includeUserPrompt?: boolean;
  } = {},
): Promise<void> {
  const {
    text = `prompt-${sessionId}`,
    timestamp = '2026-06-01T00:00:00.000Z',
    sourceType,
    sourceId,
    includeUserPrompt = true,
  } = options;
  await fs.mkdir(chatsDir, { recursive: true });
  const lines: string[] = [];
  if (includeUserPrompt) {
    lines.push(
      JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      }),
    );
  }
  if (sourceType !== undefined) {
    lines.push(
      JSON.stringify({
        uuid: `${sessionId}-src`,
        parentUuid: includeUserPrompt ? `${sessionId}-u1` : null,
        sessionId,
        timestamp,
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
        },
        cwd: workspaceCwd,
      }),
    );
  }
  await fs.writeFile(
    path.join(chatsDir, `${sessionId}.jsonl`),
    `${lines.join('\n')}\n`,
  );
}

describe('session-list S1 sidecarMask rebuild after 15s watchdog', () => {
  let rootDir: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;

  function createFakeBridge(): AcpSessionBridge {
    return {
      listWorkspaceSessions: () => [],
      getSessionSummary: (sessionId: string) => {
        throw new SessionNotFoundError(sessionId);
      },
    } as unknown as AcpSessionBridge;
  }

  function installMockWatcher(): {
    emit: (filename: string | null) => void;
    fail: () => void;
  } {
    let listener:
      | ((eventType: string, filename: string | null) => void)
      | null = null;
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

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    resetSessionScannerCacheForTesting();
    rootDir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'qwen-s1-mask-'));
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
    'rebuilds persistedSidecarMasks after 15s watchdog refresh without breaking missed-create discovery or watcher-degraded read-through',
    async () => {
      const watcher = installMockWatcher();
      const sid = '44444444-4444-4444-8444-444444444401';
      await writeTranscript(chatsDir, workspaceCwd, sid);
      const probes = spySidecarProbes();
      const list = () =>
        listWorkspaceSessionsForResponse(
          createFakeBridge(),
          workspaceCwd,
          { size: 50 },
          { runtimeBaseDir },
        );

      const t0 = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);

      // t=0: cold page uses Rust sidecarMask=0 -> zero sidecar probes.
      await list();
      expect(probes.probedPaths.filter((p) => p.startsWith(sid))).toEqual([]);

      // t=+15s: watchdog expires -> full probe runs once, then rebuilds mask=0.
      probes.clear();
      clock.mockReturnValue(t0 + 15_000);
      await list();
      expect(probes.probedPaths.filter((p) => p.startsWith(sid))).toEqual(
        expect.arrayContaining([
          `${sid}.pr.json`,
          `${sid}.worktree.json`,
          `${sid}.artifacts.json`,
          `${sid}.goal.json`,
          `${sid}.ledger.jsonl`,
        ]),
      );

      // t=+16s: warm hit inside the new 15s window skips worktree revalidation
      // because the rebuilt mask has WORKTREE bit === 0.
      probes.clear();
      clock.mockReturnValue(t0 + 16_000);
      await list();
      expect(probes.probedPaths.filter((p) => p.startsWith(sid))).toEqual([]);

      // Silently create .goal.json without a watcher event -> next 15s watchdog
      // at t=+30s still discovers it and rebuilds mask with GOAL bit only.
      await writeSessionGoalSidecar(path.join(chatsDir, `${sid}.goal.json`), {
        v: 1,
        goalId: 'g-watchdog',
        status: 'active',
        objective: 'Found after rebuild',
        updatedAt: t0 + 20_000,
      });
      probes.clear();
      clock.mockReturnValue(t0 + 30_000);
      const afterSecondWatchdog = await list();
      expect(afterSecondWatchdog.sessions[0]?.goal?.objective).toBe(
        'Found after rebuild',
      );

      // t=+31s: warm hit still skips worktree probe (mask has GOAL only, no WORKTREE).
      probes.clear();
      clock.mockReturnValue(t0 + 31_000);
      const warmAfterGoal = await list();
      expect(warmAfterGoal.sessions[0]?.goal?.objective).toBe(
        'Found after rebuild',
      );
      expect(probes.probedPaths.filter((p) => p.startsWith(sid))).toEqual([]);

      // Watcher failure without recovery degrades back to read-through full probing.
      vi.spyOn(fsSync, 'watch').mockImplementation(() => {
        throw new Error('ENOSPC: watch limit reached');
      });
      watcher.fail();
      probes.clear();
      clock.mockReturnValue(t0 + 32_000);
      await list();
      expect(probes.probedPaths.filter((p) => p.startsWith(sid))).toEqual(
        expect.arrayContaining([
          `${sid}.pr.json`,
          `${sid}.worktree.json`,
          `${sid}.artifacts.json`,
          `${sid}.goal.json`,
          `${sid}.ledger.jsonl`,
        ]),
      );
    },
  );

  it.skipIf(!hasLocalScanner || !isNonDarwin)(
    'does not write back a stale mask when onSidecarMaskDirty fires mid-refresh',
    async () => {
      const watcher = installMockWatcher();
      const sid = '44444444-4444-4444-8444-444444444402';
      await writeTranscript(chatsDir, workspaceCwd, sid);
      const list = () =>
        listWorkspaceSessionsForResponse(
          createFakeBridge(),
          workspaceCwd,
          { size: 50 },
          { runtimeBaseDir },
        );

      const t0 = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
      expect((await list()).sessions[0]?.worktree).toBeUndefined();

      // Pause enrichGoalSidecars during the 15s watchdog refresh AFTER the
      // concurrent worktree probe has seen ENOENT, then create .worktree.json
      // and fire watcher.emit while the refresh is still in flight.
      const origGoal = sessionListSidecars.enrichGoalSidecars;
      let releaseGoal!: () => void;
      let goalReached!: () => void;
      const goalStarted = new Promise<void>((resolve) => {
        goalReached = resolve;
      });
      const goalGate = new Promise<void>((resolve) => {
        releaseGoal = resolve;
      });
      const goalSpy = vi
        .spyOn(sessionListSidecars, 'enrichGoalSidecars')
        .mockImplementation(async (...args) => {
          goalReached();
          await goalGate;
          return origGoal(...args);
        });

      clock.mockReturnValue(t0 + 15_000);
      const refreshPromise = list();
      await goalStarted;
      // Let sibling worktree probe finish observing ENOENT before creating the file.
      await new Promise((r) => setTimeout(r, 30));

      // Create .worktree.json mid-refresh and emit its watcher event
      // (which invokes onSidecarMaskDirty without clearing persistedSidecarLoads).
      const wtDir = path.join(workspaceCwd, '.qwen', 'worktrees', 'wt-race');
      await fs.mkdir(wtDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(wtDir, sid);
      await writeWorktreeSession(path.join(chatsDir, `${sid}.worktree.json`), {
        slug: 'wt-race',
        worktreePath: wtDir,
        worktreeBranch: 'worktree/wt-race',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc',
      });
      await writeSessionPrs(path.join(chatsDir, `${sid}.pr.json`), []);
      watcher.emit(`${sid}.worktree.json`);

      goalSpy.mockRestore();
      releaseGoal();
      await refreshPromise;

      // Next request within the 15s window MUST NOT skip worktree revalidation
      // via a stale mask=0; it must discover wt-race immediately.
      clock.mockReturnValue(t0 + 16_000);
      const next = await list();
      expect(next.sessions[0]?.worktree?.slug).toBe('wt-race');
    },
  );

  it.skipIf(!isNonDarwin)(
    'does not synthesize persistedSidecarMasks for JS-fallback summaries without scanner masks',
    async () => {
      installMockWatcher();
      vi.stubEnv('QWEN_DISABLE_RUST_SESSION_SCAN', '1');
      const sid = '44444444-4444-4444-8444-444444444403';
      await writeTranscript(chatsDir, workspaceCwd, sid);
      const probes = spySidecarProbes();
      const list = () =>
        listWorkspaceSessionsForResponse(
          createFakeBridge(),
          workspaceCwd,
          { size: 50 },
          { runtimeBaseDir },
        );

      const t0 = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
      await list();

      // Within the 15s TTL window, JS-fallback rows without scanner masks must
      // keep revalidating .worktree.json instead of being silenced by a rebuilt mask.
      probes.clear();
      clock.mockReturnValue(t0 + 1_000);
      await list();
      expect(probes.probedPaths).toContain(`${sid}.worktree.json`);
    },
  );

  it.skipIf(!hasLocalScanner || !isNonDarwin)(
    'keeps revalidating .worktree.json after a rebuild whose worktree probe failed to read',
    async () => {
      installMockWatcher();
      const sid = '44444444-4444-4444-8444-444444444404';
      await writeTranscript(chatsDir, workspaceCwd, sid);
      // A directory in place of the sidecar makes the worktree probe fail; the
      // rebuilt mask must carry the WORKTREE fail-safe bit, not silence it.
      fsSync.mkdirSync(path.join(chatsDir, `${sid}.worktree.json`));
      const probes = spySidecarProbes();
      const list = () =>
        listWorkspaceSessionsForResponse(
          createFakeBridge(),
          workspaceCwd,
          { size: 50 },
          { runtimeBaseDir },
        );

      const t0 = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0);
      await list();

      probes.clear();
      clock.mockReturnValue(t0 + 15_000);
      await list();
      expect(probes.probedPaths).toContain(`${sid}.worktree.json`);

      probes.clear();
      clock.mockReturnValue(t0 + 16_000);
      await list();
      expect(probes.probedPaths).toContain(`${sid}.worktree.json`);
    },
  );

  it('reports present goal and artifact sidecars through onObservedFile so the rebuilt mask keeps their presence bits', async () => {
    const sid = '44444444-4444-4444-8444-444444444405';
    await writeTranscript(chatsDir, workspaceCwd, sid);
    await writeSessionGoalSidecar(path.join(chatsDir, `${sid}.goal.json`), {
      v: 1,
      goalId: 'g-observed',
      status: 'active',
      objective: 'Present goal',
      updatedAt: Date.now(),
    });
    expect(
      writeSessionArtifactSummarySidecar(
        sessionArtifactSummarySidecarPath(chatsDir, sid),
        2,
      ),
    ).toBe(true);
    const service = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => new SessionService(workspaceCwd),
    );
    const summary = { sessionId: sid } as BridgeSessionSummary;

    // The 15s watchdog rebuild passes markBit(GOAL)/markBit(ARTIFACTS) as
    // onObservedFile; a present sidecar must invoke it so the rebuilt mask
    // keeps the presence bit. Pin the observation directly: the rebuilt mask
    // itself is only consumed via the WORKTREE warm-hit revalidation path, so
    // the GOAL/ARTIFACTS bits cannot be observed through list probing.
    const goalObserved: string[] = [];
    await sessionListSidecars.enrichGoalSidecars(
      new Map([[sid, summary]]),
      service,
      'active',
      undefined,
      (id) => {
        goalObserved.push(id);
      },
    );
    expect(goalObserved).toEqual([sid]);

    const artifactObserved: string[] = [];
    await sessionListSidecars.enrichArtifactSummaries(
      new Map([[sid, summary]]),
      service,
      'active',
      undefined,
      (id) => {
        artifactObserved.push(id);
      },
    );
    expect(artifactObserved).toEqual([sid]);
  });
});
