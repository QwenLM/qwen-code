/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOAD_REPLAY_META_KEY,
  type BridgeLoadReplayEnvelope,
} from '@qwen-code/acp-bridge/bridgeTypes';
import {
  STAGED_LOAD_REPLAY_META_KEY,
  readAndUnlinkStagedPayload,
  STAGED_LOAD_REPLAY_MAX_BYTES,
} from '@qwen-code/acp-bridge/sameHostStaging';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkflowSnapshot } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import {
  buildLoadReplayMetaWithStaging,
  buildSessionTasksStatusForAgent,
  orderWorkflowTombstonesByRecency,
  cleanupStagedReplayFile,
  parseSessionTranscriptParams,
  resolveTrustedSameHostStaging,
  resolveWorkflowHistoryStorageAnchor,
} from './same-host-replay-staging.js';

describe('same-host replay staging and agent helpers', () => {
  const dirsToCleanup: string[] = [];

  afterEach(async () => {
    for (const dir of dirsToCleanup.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeStagingDir(): Promise<string> {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-replay-stage-')),
    );
    if (process.platform !== 'win32') {
      await fs.chmod(dir, 0o700);
    }
    dirsToCleanup.push(dir);
    return dir;
  }

  it('honors same-host staging capability only for trusted managed parents', () => {
    const meta = {
      qwenSameHostStaging: { v: 1, dir: '/tmp/stage', thresholdBytes: 1024 },
    };
    expect(resolveTrustedSameHostStaging(false, meta)).toBeUndefined();
    expect(resolveTrustedSameHostStaging(true, meta)).toEqual({
      v: 1,
      dir: '/tmp/stage',
      thresholdBytes: 1024,
    });
  });

  it('stages oversized LOAD_REPLAY envelopes, falls back inline on write failure, and cleans up on failure', async () => {
    const dir = await makeStagingDir();
    const bigEnvelope: BridgeLoadReplayEnvelope = {
      v: 1,
      updates: [
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'z'.repeat(2048) },
        },
      ],
      hasMore: false,
    };

    const small = await buildLoadReplayMetaWithStaging(
      { v: 1, updates: [], hasMore: false },
      { v: 1, dir, thresholdBytes: 1024 },
    );
    expect(small.stagedFilePath).toBeUndefined();
    expect(small.meta[LOAD_REPLAY_META_KEY]).toBeDefined();

    const staged = await buildLoadReplayMetaWithStaging(bigEnvelope, {
      v: 1,
      dir,
      thresholdBytes: 1024,
    });
    expect(staged.stagedFilePath).toBeDefined();
    expect(staged.meta[LOAD_REPLAY_META_KEY]).toBeUndefined();
    const rawJson = await readAndUnlinkStagedPayload(
      dir,
      staged.meta[STAGED_LOAD_REPLAY_META_KEY],
      'json',
      STAGED_LOAD_REPLAY_MAX_BYTES,
    );
    expect(JSON.parse(rawJson)).toEqual(bigEnvelope);

    // Cleanup helper removes a staged file when loadSession fails before returning.
    const toCleanup = await buildLoadReplayMetaWithStaging(bigEnvelope, {
      v: 1,
      dir,
      thresholdBytes: 1024,
    });
    await cleanupStagedReplayFile(toCleanup.stagedFilePath);
    await expect(fs.stat(toCleanup.stagedFilePath!)).rejects.toMatchObject({
      code: 'ENOENT',
    });

    // Missing staging dir falls back cleanly to inline LOAD_REPLAY.
    const debug = vi.fn();
    const fallback = await buildLoadReplayMetaWithStaging(
      bigEnvelope,
      { v: 1, dir: path.join(dir, 'nonexistent'), thresholdBytes: 1024 },
      { debug },
    );
    expect(fallback.stagedFilePath).toBeUndefined();
    expect(fallback.meta[LOAD_REPLAY_META_KEY]).toEqual(bigEnvelope);
    expect(debug).toHaveBeenCalledTimes(1);
  });

  it('omits persisted workflow disk refresh when includeWorkflowHistory=false and reports exact storage anchor', async () => {
    const workspaceDir = await makeStagingDir();
    const worktreeDir = await makeStagingDir();
    const runtimeBase = await makeStagingDir();

    const makeMockConfig = (storageCwd: string, targetDir: string): Config =>
      ({
        storage: new Storage(storageCwd, runtimeBase),
        getTargetDir: () => targetDir,
        getSessionRuntimeBaseDir: () => runtimeBase,
        getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
        getBackgroundShellRegistry: () => ({ getAll: () => [] }),
        getMonitorRegistry: () => ({ getAll: () => [] }),
        getWorkflowRunRegistry: () => ({ list: () => [] }),
        getCronScheduler: () => undefined,
      }) as unknown as Config;

    const worktreeConfig = makeMockConfig(workspaceDir, worktreeDir);
    const cdConfig = makeMockConfig(worktreeDir, worktreeDir);
    expect(resolveWorkflowHistoryStorageAnchor(worktreeConfig)).toBe(
      'workspace',
    );
    expect(resolveWorkflowHistoryStorageAnchor(cdConfig)).toBe('effective');

    const unpersisted: WorkflowSnapshot = {
      runId: 'wf_mem',
      workflowName: 'mem',
      description: 'in-memory',
      meta: null,
      status: 'completed',
      script: '',
      startTime: 500,
      endTime: 600,
      phases: [],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      agentsRespawned: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      events: [],
    };
    const refreshWorkflowHistory = vi.fn().mockResolvedValue([]);
    const recoverInterruptedWorkflows = vi.fn().mockResolvedValue(undefined);

    const lightStatus = await buildSessionTasksStatusForAgent({
      sessionId: 'sess-1',
      config: worktreeConfig,
      includeWorkflows: true,
      includeWorkflowHistory: false,
      recoverInterruptedWorkflows,
      refreshWorkflowHistory,
      getUnpersistedWorkflowHistory: () => [unpersisted],
      getDeletedWorkflowRunIds: () => ['wf_deleted_1'],
    });
    expect(recoverInterruptedWorkflows).toHaveBeenCalledTimes(1);
    expect(refreshWorkflowHistory).not.toHaveBeenCalled();
    expect(lightStatus.workflowHistoryAnchor).toBe('workspace');
    expect(lightStatus.deletedWorkflowRunIds).toEqual(['wf_deleted_1']);
    expect(lightStatus.tasks.map((t) => t.id)).toEqual(['wf_mem']);

    const fullStatus = await buildSessionTasksStatusForAgent({
      sessionId: 'sess-1',
      config: worktreeConfig,
      includeWorkflows: true,
      includeWorkflowHistory: true,
      recoverInterruptedWorkflows,
      refreshWorkflowHistory,
      getUnpersistedWorkflowHistory: () => [unpersisted],
      getDeletedWorkflowRunIds: () => ['wf_deleted_1'],
    });
    expect(refreshWorkflowHistory).toHaveBeenCalledTimes(1);
    expect(fullStatus.workflowHistoryAnchor).toBeUndefined();
    expect(fullStatus.deletedWorkflowRunIds).toBeUndefined();
  });

  it('caps the tombstones shipped per tasks poll so the payload cannot grow without bound', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-tomb-ws-')),
    );
    dirsToCleanup.push(workspaceCwd);
    const config = {
      storage: new Storage(workspaceCwd),
      getTargetDir: () => workspaceCwd,
      getSessionRuntimeBaseDir: () => undefined,
      getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
      getBackgroundShellRegistry: () => ({ getAll: () => [] }),
      getMonitorRegistry: () => ({ getAll: () => [] }),
      getWorkflowRunRegistry: () => ({ list: () => [] }),
      getCronScheduler: () => undefined,
    } as unknown as Config;
    const ids = Array.from({ length: 200 }, (_, i) => `wf_tomb_${i}`);
    const build = () =>
      buildSessionTasksStatusForAgent({
        sessionId: 'sess-tomb',
        config,
        includeWorkflows: true,
        includeWorkflowHistory: false,
        recoverInterruptedWorkflows: async () => {},
        refreshWorkflowHistory: async () => [],
        getUnpersistedWorkflowHistory: () => [],
        getDeletedWorkflowRunIds: () => ids,
      });

    const first = await build();
    const second = await build();
    expect(first.deletedWorkflowRunIds).toHaveLength(64);
    expect(second.deletedWorkflowRunIds).toEqual(first.deletedWorkflowRunIds);
    // The most recent deletions are the ones that can race a directory read.
    expect(first.deletedWorkflowRunIds).toEqual(ids.slice(-64));
  });

  it('keeps a re-deleted run inside the most-recent tombstone window', async () => {
    // Map.set on an existing key keeps its position, so insertion order is
    // not recency: delete A, delete 64 others, re-run A and delete it again.
    const seqByRunId = new Map<string, number>();
    let seq = 0;
    seqByRunId.set('wf_a', ++seq);
    for (let i = 0; i < 64; i += 1) seqByRunId.set(`wf_b${i}`, ++seq);
    seqByRunId.set('wf_a', ++seq);
    expect([...seqByRunId.keys()][0]).toBe('wf_a');

    const ordered = orderWorkflowTombstonesByRecency(seqByRunId);
    expect(ordered).toHaveLength(65);
    expect(ordered.slice(-64)).toContain('wf_a');

    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-tomb-reorder-')),
    );
    dirsToCleanup.push(workspaceCwd);
    const config = {
      storage: new Storage(workspaceCwd),
      getTargetDir: () => workspaceCwd,
      getSessionRuntimeBaseDir: () => undefined,
      getBackgroundTaskRegistry: () => ({ getAll: () => [] }),
      getBackgroundShellRegistry: () => ({ getAll: () => [] }),
      getMonitorRegistry: () => ({ getAll: () => [] }),
      getWorkflowRunRegistry: () => ({ list: () => [] }),
      getCronScheduler: () => undefined,
    } as unknown as Config;
    const status = await buildSessionTasksStatusForAgent({
      sessionId: 'sess-reorder',
      config,
      includeWorkflows: true,
      includeWorkflowHistory: false,
      recoverInterruptedWorkflows: async () => {},
      refreshWorkflowHistory: async () => [],
      getUnpersistedWorkflowHistory: () => [],
      getDeletedWorkflowRunIds: () => ordered,
    });
    expect(status.deletedWorkflowRunIds).toContain('wf_a');
  });

  it('Session.getDeletedWorkflowRunIds wires the recency ordering', async () => {
    const { Session } = await import('./Session.js');
    const seqByRunId = new Map<string, number>();
    let seq = 0;
    seqByRunId.set('wf_a', ++seq);
    for (let i = 0; i < 64; i += 1) seqByRunId.set(`wf_b${i}`, ++seq);
    seqByRunId.set('wf_a', ++seq);
    const ids = Session.prototype.getDeletedWorkflowRunIds.call({
      workflowDeletionSeqByRunId: seqByRunId,
    } as never);
    expect(ids).toHaveLength(65);
    expect(ids[ids.length - 1]).toBe('wf_a');
    expect(ids.slice(-64)).toContain('wf_a');
  });

  it('validates flushOnly flag in parseSessionTranscriptParams', () => {
    const pattern = /^[0-9a-f-]{32,36}$/i;
    const validId = '11111111-2222-4333-8444-555555555555';
    expect(
      parseSessionTranscriptParams(
        {
          sessionId: validId,
          direction: 'backward',
          limit: 1,
          flushOnly: true,
        },
        pattern,
      ),
    ).toEqual({
      sessionId: validId,
      direction: 'backward',
      limit: 1,
      flushOnly: true,
    });

    expect(() =>
      parseSessionTranscriptParams(
        { sessionId: validId, flushOnly: 'yes' },
        pattern,
      ),
    ).toThrow(/flushOnly/i);
  });
});
