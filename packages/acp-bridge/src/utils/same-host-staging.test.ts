/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mkdtempGate = vi.hoisted(() => ({
  mode: 'pass' as 'pass' | 'hang' | 'fail',
  release: undefined as ((dir: string) => void) | undefined,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdtemp: ((...args: Parameters<typeof actual.mkdtemp>) => {
      if (mkdtempGate.mode === 'fail') {
        return Promise.reject(
          Object.assign(new Error('stale TMPDIR'), { code: 'ESTALE' }),
        );
      }
      if (mkdtempGate.mode === 'hang') {
        return new Promise<string>((resolve) => {
          mkdtempGate.release = resolve;
        });
      }
      return actual.mkdtemp(...args);
    }) as typeof actual.mkdtemp,
  };
});
import { MAX_RETAINED_SNAPSHOTS } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import { LOAD_REPLAY_META_KEY } from '../bridgeTypes.js';
import { resolveSessionTasksStatus } from '../session/workflow-history.js';
import {
  SAME_HOST_STAGING_CAPABILITY_META_KEY,
  SAME_HOST_STAGING_THRESHOLD_BYTES,
  STAGED_LOAD_REPLAY_META_KEY,
  STAGED_WRITE_MAX_BYTES,
  cleanupSameHostStagingDir,
  createSameHostStagingDir,
  createSameHostStagingManager,
  mergeLocalWorkflowHistoryTasks,
  parseSameHostStagingCapability,
  parseStagedPayloadRef,
  readAndUnlinkStagedPayload,
  resolveStagedLoadReplayState,
  stripWorkflowHistoryAnchor,
  writeStagedPayload,
} from './same-host-staging.js';
import type {
  ServeSessionTasksStatus,
  ServeSessionWorkflowTaskStatus,
} from '../status.js';

describe('same-host staging helpers', () => {
  const dirsToCleanup: string[] = [];

  afterEach(async () => {
    for (const dir of dirsToCleanup.splice(0)) {
      await cleanupSameHostStagingDir(dir);
    }
  });

  async function makeStagingDir(): Promise<string> {
    const dir = await createSameHostStagingDir();
    dirsToCleanup.push(dir);
    return dir;
  }

  it('validates capability metadata strictly', () => {
    expect(
      parseSameHostStagingCapability({
        [SAME_HOST_STAGING_CAPABILITY_META_KEY]: {
          v: 1,
          dir: path.resolve(os.tmpdir(), 'stage'),
          thresholdBytes: SAME_HOST_STAGING_THRESHOLD_BYTES,
        },
      }),
    ).toEqual({
      v: 1,
      dir: path.resolve(os.tmpdir(), 'stage'),
      thresholdBytes: SAME_HOST_STAGING_THRESHOLD_BYTES,
    });

    expect(
      parseSameHostStagingCapability({
        [SAME_HOST_STAGING_CAPABILITY_META_KEY]: {
          v: 2,
          dir: '/tmp/stage',
          thresholdBytes: 1024,
        },
      }),
    ).toBeUndefined();
    expect(
      parseSameHostStagingCapability({
        [SAME_HOST_STAGING_CAPABILITY_META_KEY]: {
          v: 1,
          dir: 'relative/path',
          thresholdBytes: 1024,
        },
      }),
    ).toBeUndefined();
    expect(
      parseSameHostStagingCapability({
        [SAME_HOST_STAGING_CAPABILITY_META_KEY]: {
          v: 1,
          dir: '/tmp/stage',
          thresholdBytes: 0,
        },
      }),
    ).toBeUndefined();
  });

  it('rejects traversal, wrong extensions, and oversize payload refs', () => {
    const validHex = 'a'.repeat(32);
    expect(
      parseStagedPayloadRef(
        { v: 1, fileName: `${validHex}.txt`, byteLength: 10 },
        'txt',
        1024,
      ),
    ).toEqual({ v: 1, fileName: `${validHex}.txt`, byteLength: 10 });
    expect(
      parseStagedPayloadRef(
        { v: 1, fileName: `../${validHex}.txt`, byteLength: 10 },
        'txt',
        1024,
      ),
    ).toBeUndefined();
    expect(
      parseStagedPayloadRef(
        { v: 1, fileName: `${validHex}.json`, byteLength: 10 },
        'txt',
        1024,
      ),
    ).toBeUndefined();
    expect(
      parseStagedPayloadRef(
        { v: 1, fileName: `${validHex}.txt`, byteLength: 2048 },
        'txt',
        1024,
      ),
    ).toBeUndefined();
    expect(
      parseStagedPayloadRef(
        { v: 1, fileName: `${validHex}.txt`, byteLength: -1 },
        'txt',
        1024,
      ),
    ).toBeUndefined();
  });

  it('round-trips UTF-8 payloads including BOM and CJK and unlinks after read', async () => {
    const dir = await makeStagingDir();
    const payload = `\uFEFF中文负载\n${'x'.repeat(200 * 1024)}`;
    const { ref, filePath } = await writeStagedPayload(dir, payload, 'txt');

    const content = await readAndUnlinkStagedPayload(
      dir,
      ref,
      'txt',
      STAGED_WRITE_MAX_BYTES,
    );
    expect(content).toBe(payload);
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects symlinks, hard links, size mismatches, and loose directory permissions', async () => {
    const dir = await makeStagingDir();
    const outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-stage-outside-'),
    );
    dirsToCleanup.push(outsideDir);

    const secretFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(secretFile, 'secret', 'utf8');
    const symName = `${'1'.repeat(32)}.txt`;
    await fs.symlink(secretFile, path.join(dir, symName));
    await expect(
      readAndUnlinkStagedPayload(
        dir,
        { v: 1, fileName: symName, byteLength: 6 },
        'txt',
        1024,
      ),
    ).rejects.toThrow();
    expect(await fs.readFile(secretFile, 'utf8')).toBe('secret');

    if (process.platform !== 'win32') {
      const hardName = `${'2'.repeat(32)}.txt`;
      const hardPath = path.join(dir, hardName);
      await fs.writeFile(hardPath, 'hello', { mode: 0o600 });
      await fs.link(hardPath, path.join(outsideDir, 'alias.txt'));
      await expect(
        readAndUnlinkStagedPayload(
          dir,
          { v: 1, fileName: hardName, byteLength: 5 },
          'txt',
          1024,
        ),
      ).rejects.toThrow('hard links');
    }

    const { ref, filePath } = await writeStagedPayload(dir, 'abcdef', 'txt');
    await expect(
      readAndUnlinkStagedPayload(dir, { ...ref, byteLength: 3 }, 'txt', 1024),
    ).rejects.toThrow('size mismatch');
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });

    if (process.platform !== 'win32') {
      await fs.chmod(dir, 0o755);
      await expect(writeStagedPayload(dir, 'data', 'txt')).rejects.toThrow(
        '0700',
      );
      await fs.chmod(dir, 0o700);

      // Symlinked staging directory itself must be rejected.
      const dirLink = path.join(outsideDir, 'stage-link');
      await fs.symlink(dir, dirLink);
      await expect(writeStagedPayload(dirLink, 'data', 'txt')).rejects.toThrow(
        'not a regular directory',
      );

      // Named pipe (FIFO) must fail immediately via O_NONBLOCK without blocking.
      const { execFileSync } = await import('node:child_process');
      const fifoName = `${'3'.repeat(32)}.txt`;
      const fifoPath = path.join(dir, fifoName);
      execFileSync('mkfifo', ['-m', '600', fifoPath]);
      await expect(
        readAndUnlinkStagedPayload(
          dir,
          { v: 1, fileName: fifoName, byteLength: 0 },
          'txt',
          1024,
        ),
      ).rejects.toThrow('not a regular file');
    }
  });

  it('manages lazy staging directory creation and cleanup', async () => {
    const disabled = createSameHostStagingManager(false);
    expect(await disabled.getCapability()).toBeUndefined();
    expect(disabled.getDir()).toBeUndefined();

    const enabled = createSameHostStagingManager(true);
    const [capA, capB] = await Promise.all([
      enabled.getCapability(),
      enabled.getCapability(),
    ]);
    expect(capA).toBeDefined();
    expect(capB).toEqual(capA);
    expect(enabled.getDir()).toBe(capA!.dir);
    expect((await fs.stat(capA!.dir)).isDirectory()).toBe(true);

    await enabled.cleanup();
    expect(enabled.getDir()).toBeUndefined();
    expect(await enabled.getCapability()).toBeUndefined();
    await expect(fs.stat(capA!.dir)).rejects.toMatchObject({ code: 'ENOENT' });

    // R1-6: the disposed-during-creation branch must finish removing the
    // 0700 dir *before* the in-flight capability settles. Asserting at that
    // settlement point (rather than after cleanup resolves) is what kills a
    // fire-and-forget cleanup: its rm is still queued I/O there. A private
    // TMPDIR keeps concurrent workers' staging dirs out of scope.
    const privateTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-r16-'));
    const previousTmpDir = process.env['TMPDIR'];
    process.env['TMPDIR'] = privateTmp;
    try {
      const racing = createSameHostStagingManager(true);
      const capPromise = racing.getCapability();
      const cleanupPromise = racing.cleanup();
      expect(await capPromise).toBeUndefined();
      expect(await fs.readdir(privateTmp)).toEqual([]);
      await cleanupPromise;
      expect(racing.getDir()).toBeUndefined();
    } finally {
      if (previousTmpDir === undefined) {
        delete process.env['TMPDIR'];
      } else {
        process.env['TMPDIR'] = previousTmpDir;
      }
      await fs.rm(privateTmp, { recursive: true, force: true });
    }
  });

  it('resolves staged LOAD_REPLAY envelopes and fails closed when disabled or conflicting', async () => {
    const dir = await makeStagingDir();
    const envelope = {
      v: 1,
      updates: [{ sessionUpdate: 'agent_message_chunk' }],
      hasMore: false,
    };
    const { ref, filePath } = await writeStagedPayload(
      dir,
      JSON.stringify(envelope),
      'json',
    );

    await expect(
      resolveStagedLoadReplayState(
        { _meta: { [STAGED_LOAD_REPLAY_META_KEY]: ref } },
        undefined,
      ),
    ).rejects.toThrow('disabled');

    await expect(
      resolveStagedLoadReplayState(
        {
          _meta: {
            [STAGED_LOAD_REPLAY_META_KEY]: ref,
            [LOAD_REPLAY_META_KEY]: envelope,
          },
        },
        dir,
      ),
    ).rejects.toThrow('both inline and staged');

    const resolved = await resolveStagedLoadReplayState(
      { _meta: { [STAGED_LOAD_REPLAY_META_KEY]: ref, other: 'kept' } },
      dir,
    );
    expect(resolved._meta).toEqual({
      [LOAD_REPLAY_META_KEY]: envelope,
      other: 'kept',
    });
    await expect(fs.stat(filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  const makeWf = (
    id: string,
    startTime: number,
    extra: Partial<ServeSessionWorkflowTaskStatus> = {},
  ): ServeSessionWorkflowTaskStatus => ({
    id,
    kind: 'workflow',
    status: 'completed',
    startTime,
    runtimeMs: 10,
    label: id,
    description: id,
    workflowName: id,
    isBackgrounded: false,
    currentPhase: null,
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    isHistorical: true,
    ...extra,
  });

  it('merges local persisted workflow history identically to Session.refreshWorkflowHistory', () => {
    const rawStatus: ServeSessionTasksStatus & {
      workflowHistoryAnchor?: 'workspace' | 'effective';
    } = {
      v: 1,
      sessionId: 'sess-1',
      now: 1000,
      workflowHistoryAnchor: 'workspace',
      tasks: [
        {
          id: 'shell-1',
          kind: 'shell',
          label: 'npm test',
          description: 'npm test',
          status: 'running',
          startTime: 50,
          runtimeMs: 10,
          command: 'npm test',
          cwd: '/tmp',
        },
        makeWf('wf-live', 20_000, {
          status: 'running',
          isHistorical: undefined,
        }),
        makeWf('wf-unpersisted', 300, { description: 'in-memory' }),
        makeWf('wf-overlap', 400, { description: 'stale-unpersisted' }),
      ],
    };

    const { clean, anchor, deletedRunIds } = stripWorkflowHistoryAnchor({
      ...rawStatus,
      deletedWorkflowRunIds: ['wf-tombstoned'],
    });
    expect(anchor).toBe('workspace');
    expect(deletedRunIds).toEqual(['wf-tombstoned']);
    expect('workflowHistoryAnchor' in clean).toBe(false);
    expect('deletedWorkflowRunIds' in clean).toBe(false);

    // Put wf-live at startTime 20_000 (rank 1 of 37, strictly inside the
    // MAX_RETAINED_SNAPSHOTS window) so deleting the live-id dedupe filter
    // fails the assertion rather than passing vacuously.
    const persisted: ServeSessionWorkflowTaskStatus[] = [
      makeWf('wf-live', 20_000, { description: 'persisted-shadowed-by-live' }),
      makeWf('wf-overlap', 400, { description: 'authoritative-persisted' }),
      makeWf('wf-tombstoned', 20_001, { description: 'deleted-on-child' }),
      ...Array.from({ length: MAX_RETAINED_SNAPSHOTS + 5 }, (_, idx) =>
        makeWf(`wf-old-${idx}`, 1000 + idx),
      ),
    ];

    const merged = mergeLocalWorkflowHistoryTasks(
      clean,
      persisted,
      deletedRunIds,
    );
    const workflowTasks = merged.tasks.filter((t) => t.kind === 'workflow');
    const historicalWorkflows = workflowTasks.filter((t) => t.isHistorical);
    expect(merged.tasks[0]?.id).toBe('shell-1');
    expect(
      workflowTasks.some((t) => t.id === 'wf-live' && !t.isHistorical),
    ).toBe(true);
    expect(historicalWorkflows.some((t) => t.id === 'wf-live')).toBe(false);
    expect(historicalWorkflows.some((t) => t.id === 'wf-tombstoned')).toBe(
      false,
    );
    expect(historicalWorkflows.length).toBeLessThanOrEqual(
      MAX_RETAINED_SNAPSHOTS,
    );
    expect(
      merged.tasks.every(
        (t, idx) =>
          idx === 0 || merged.tasks[idx - 1]!.startTime <= t.startTime,
      ),
    ).toBe(true);

    // When persisted + unpersisted fit within cap, persisted wins on duplicate ID
    // and tombstoned IDs are excluded even if still present in persistedHistory.
    const smallMerged = mergeLocalWorkflowHistoryTasks(
      clean,
      [
        makeWf('wf-overlap', 400, { description: 'authoritative-persisted' }),
        makeWf('wf-tombstoned', 450, { description: 'deleted-on-child' }),
      ],
      deletedRunIds,
    );
    expect(
      smallMerged.tasks.find((t) => t.id === 'wf-overlap')?.description,
    ).toBe('authoritative-persisted');
    expect(
      smallMerged.tasks.find((t) => t.id === 'wf-unpersisted')?.description,
    ).toBe('in-memory');
    expect(smallMerged.tasks.some((t) => t.id === 'wf-tombstoned')).toBe(false);
  });

  it('scopes capture to each caller without changing shared history', () => {
    const cached = ['a', 'b', undefined].map((parentSessionId, i) =>
      makeWf(`wf-${i}`, i, {
        parentSessionId,
        workflowName: undefined,
        captureAvailable: true,
      }),
    );
    for (const sessionId of ['a', 'b', 'a']) {
      const result = mergeLocalWorkflowHistoryTasks(
        { v: 1, now: 1000, sessionId, tasks: [] },
        cached,
      );
      expect(result.tasks).toHaveLength(3);
      expect(result.tasks.filter((task) => 'captureAvailable' in task)).toEqual(
        [cached[sessionId === 'a' ? 0 : 1]],
      );
    }
  });

  it('scopes capture on anchorless responses and matches UUID owners', async () => {
    const id = 'a5aa07cb-19b0-4d66-aa05-3153ce68066b';
    const status = await resolveSessionTasksStatus({
      includeWorkflows: true,
      request: async () =>
        ({
          v: 1,
          sessionId: id,
          now: 1,
          tasks: [
            makeWf('wf-uuid', 1, {
              parentSessionId: id.toUpperCase(),
              workflowName: undefined,
              captureAvailable: true,
            }),
            makeWf('wf-other', 2, {
              parentSessionId: 'other',
              workflowName: undefined,
              captureAvailable: true,
            }),
            makeWf('wf-none', 3, {
              workflowName: undefined,
              captureAvailable: true,
            }),
          ],
        }) as never,
      readLocalWorkflowHistory: async () => [],
      lookupEntry: () => undefined,
      fallbackCwd: '/bound',
    });
    const at = (taskId: string) =>
      status.tasks.find((task) => task.id === taskId)!;
    expect(at('wf-uuid')).toMatchObject({ captureAvailable: true });
    expect(at('wf-other')).not.toHaveProperty('captureAvailable');
    expect(at('wf-none')).not.toHaveProperty('captureAvailable');
  });
});

describe('same-host staging shutdown with a hung creation', () => {
  afterEach(() => {
    mkdtempGate.mode = 'pass';
    mkdtempGate.release = undefined;
  });

  it('resolves cleanup even when the staging-dir creation never settles', async () => {
    mkdtempGate.mode = 'hang';
    const manager = createSameHostStagingManager(true);
    void manager.getCapability();
    // bridge.shutdown() awaits this inside Promise.allSettled; a hung
    // TMPDIR must not pin shutdown (and leak the child) forever.
    await expect(manager.cleanup()).resolves.toBeUndefined();
    expect(manager.getDir()).toBeUndefined();
  });

  it('does not let a fail-fast attempt make a later hung retry pin cleanup', async () => {
    // Settled-ness is per creation: the first attempt rejects (clearing
    // `pending`), the retry hangs. Manager-lifetime settled state would be
    // stale-true here and re-pin shutdown.
    mkdtempGate.mode = 'fail';
    const manager = createSameHostStagingManager(true);
    expect(await manager.getCapability()).toBeUndefined();

    mkdtempGate.mode = 'hang';
    void manager.getCapability();
    await expect(manager.cleanup()).resolves.toBeUndefined();
    expect(manager.getDir()).toBeUndefined();
  });

  it('gives up staging after a bounded creation instead of re-awaiting the hung attempt', async () => {
    mkdtempGate.mode = 'hang';
    const manager = createSameHostStagingManager(true);
    vi.useFakeTimers();
    try {
      const first = manager.getCapability();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await first).toBeUndefined();
      // A later channel startup must return immediately rather than
      // re-awaiting the same wedged creation for the process lifetime.
      expect(await manager.getCapability()).toBeUndefined();
      await expect(manager.cleanup()).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the creation expiry timer once creation wins the race', async () => {
    const manager = createSameHostStagingManager(true);
    vi.useFakeTimers();
    try {
      const cap = await manager.getCapability();
      expect(cap).toBeDefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await manager.cleanup();
    }
  });

  it('clears the creation expiry timer when creation fails', async () => {
    mkdtempGate.mode = 'fail';
    const manager = createSameHostStagingManager(true);
    vi.useFakeTimers();
    try {
      expect(await manager.getCapability()).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await manager.cleanup();
    }
  });

  it('removes a directory that materialises after the 10s give-up', async () => {
    // The detached creation.then arm is the only remover once the manager
    // has abandoned staging; the disposed arm cannot fire here.
    mkdtempGate.mode = 'hang';
    const manager = createSameHostStagingManager(true);
    vi.useFakeTimers();
    let release!: (dir: string) => void;
    try {
      const first = manager.getCapability();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await first).toBeUndefined();
      release = mkdtempGate.release!;
      expect(release).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
    mkdtempGate.mode = 'pass';
    const lateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-giveup-'));
    release(lateDir);
    await vi.waitFor(async () => {
      await expect(fs.stat(lateDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    await manager.cleanup();
    expect(manager.getDir()).toBeUndefined();
  });

  it('still removes the directory when an abandoned creation completes after cleanup', async () => {
    mkdtempGate.mode = 'hang';
    const manager = createSameHostStagingManager(true);
    void manager.getCapability();
    await manager.cleanup();
    const release = mkdtempGate.release;
    expect(release).toBeDefined();

    // The disposed late-completion arm is the only protection left once
    // cleanup stops awaiting unsettled creations. The pending creation
    // already captured its resolver, so the gate can go back to pass-through.
    mkdtempGate.mode = 'pass';
    const lateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-late-'));
    release!(lateDir);
    await vi.waitFor(async () => {
      await expect(fs.stat(lateDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    expect(manager.getDir()).toBeUndefined();
  });
});

describe('session tasks cwd sampling', () => {
  it('anchors the daemon-local history read to the cwd registered during the round trip', async () => {
    let entry: { workspaceCwd?: string; effectiveCwd?: string } | undefined;
    const seen: Array<{ workspaceCwd: string; effectiveCwd: string }> = [];
    const status = await resolveSessionTasksStatus({
      includeWorkflows: true,
      request: async () => {
        // Drive the helper's late-arriving entry independently of bridge
        // lifecycle guarantees; the real bridge discriminates by cd.
        entry = { workspaceCwd: '/late/ws', effectiveCwd: '/late/eff' };
        return {
          v: 1,
          sessionId: 's-late',
          now: 1,
          tasks: [],
          workflowHistoryAnchor: 'workspace',
        } as never;
      },
      readLocalWorkflowHistory: async (p: {
        workspaceCwd: string;
        effectiveCwd: string;
      }) => {
        seen.push({
          workspaceCwd: p.workspaceCwd,
          effectiveCwd: p.effectiveCwd,
        });
        return [];
      },
      lookupEntry: () => entry,
      fallbackCwd: '/bound',
    });
    expect(status.tasks).toEqual([]);
    expect(seen).toEqual([
      { workspaceCwd: '/late/ws', effectiveCwd: '/late/eff' },
    ]);
  });

  it('falls back per field when the entry is absent or incomplete', async () => {
    const entries: Array<
      | {
          workspaceCwd?: string;
          effectiveCwd?: string;
        }
      | undefined
    > = [
      undefined,
      { workspaceCwd: '/workspace' },
      { effectiveCwd: '/effective' },
    ];
    const seen: Array<{ workspaceCwd: string; effectiveCwd: string }> = [];
    for (const [index, entry] of entries.entries()) {
      await resolveSessionTasksStatus({
        includeWorkflows: true,
        request: async () =>
          ({
            v: 1,
            sessionId: `s-fallback-${index}`,
            now: 1,
            tasks: [],
            workflowHistoryAnchor: 'workspace',
          }) as never,
        readLocalWorkflowHistory: async (p: {
          workspaceCwd: string;
          effectiveCwd: string;
        }) => {
          seen.push({
            workspaceCwd: p.workspaceCwd,
            effectiveCwd: p.effectiveCwd,
          });
          return [];
        },
        lookupEntry: () => entry,
        fallbackCwd: '/bound',
      });
    }
    expect(seen).toEqual([
      { workspaceCwd: '/bound', effectiveCwd: '/bound' },
      { workspaceCwd: '/workspace', effectiveCwd: '/bound' },
      { workspaceCwd: '/bound', effectiveCwd: '/effective' },
    ]);
  });
});
