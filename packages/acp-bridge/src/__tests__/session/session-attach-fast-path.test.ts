/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { BridgeEvent } from '../../eventBus.js';
import type { BridgeSessionTranscriptPage } from '../../bridgeTypes.js';
import {
  DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS,
  createSessionAttachFastPath,
  resolveGeneratedUiRefreshCacheTtlMs,
} from '../../session-attach-fast-path.js';
import { SessionArtifactStore } from '../../sessionArtifacts.js';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
  STATUS_SCHEMA_VERSION,
} from '../../status.js';
import { makeBridge, makeChannel } from '../../internal/testUtils.js';

const GENERATED_UI_ENABLED = { version: 1 as const, enabled: true as const };
const GENERATED_UI_DISABLED = {
  version: 1 as const,
  enabled: false as const,
  reason: 'setting-disabled' as const,
};

function contextStatusResponse(sessionId: string, generatedUi: unknown) {
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    state: { _meta: { generatedUi } },
  };
}

function makeTranscriptEvent(text: string, recordId = 'rec-1'): BridgeEvent {
  return {
    v: 1,
    type: 'session_update',
    data: {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text },
      _meta: { 'qwen.session.recordId': recordId },
    },
  };
}

describe('session attach fast path', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'acp-attach-fast-path-')),
    );
    workspaceDir = path.join(tmpRoot, 'ws');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function writeTranscriptFile(
    sessionId: string,
    content: string,
  ): Promise<string> {
    const transcriptPath = new SessionService(workspaceDir, {
      runtimeBaseDir,
    }).getSessionTranscriptPath(sessionId);
    await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
    await fs.writeFile(transcriptPath, content, 'utf8');
    return transcriptPath;
  }

  it('validates generatedUiRefreshCacheTtlMs bounds', () => {
    expect(DEFAULT_SERVE_GENERATED_UI_REFRESH_CACHE_TTL_MS).toBe(15_000);
    expect(resolveGeneratedUiRefreshCacheTtlMs(undefined)).toBe(0);
    expect(resolveGeneratedUiRefreshCacheTtlMs(0)).toBe(0);
    expect(resolveGeneratedUiRefreshCacheTtlMs(15_000)).toBe(15_000);
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => resolveGeneratedUiRefreshCacheTtlMs(invalid)).toThrow(
        TypeError,
      );
    }
  });

  it('caches idle attach replay + anchor by state and real file stamp and invalidates fail-closed on changes', async () => {
    const sessionId = '91000000-0000-4000-8000-000000000001';
    const transcriptPath = await writeTranscriptFile(sessionId, '{"turn":1}\n');

    let revision = 1;
    let flushOnlyCalls = 0;
    let holdPrompt = false;
    let finishPrompt: (() => void) | undefined;
    const readLocalTranscriptPage = vi.fn(
      async (req: {
        sessionId: string;
        limit?: number;
      }): Promise<BridgeSessionTranscriptPage> => {
        if (req.limit === 45) {
          // Return an unanchored history_truncated marker so anchor backfill (limit=50) runs.
          return {
            v: 1,
            sessionId: req.sessionId,
            events: [
              { v: 1, type: 'history_truncated', data: { dropped: 2 } },
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: `rev-${revision}` },
                },
              },
            ],
            hasMore: true,
          };
        }
        return {
          v: 1,
          sessionId: req.sessionId,
          events: [
            makeTranscriptEvent(`rev-${revision}`, `anchor-${revision}`),
          ],
          hasMore: false,
        };
      },
    );

    const handle = makeChannel({
      loadSessionImpl: () => ({}),
      promptImpl: async () => {
        if (holdPrompt) {
          await new Promise<void>((resolve) => {
            finishPrompt = resolve;
          });
        }
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: async (method, params) => {
        if (
          method === SERVE_STATUS_EXT_METHODS.sessionTranscript &&
          params['flushOnly'] === true
        ) {
          flushOnlyCalls++;
          return { events: [], hasMore: false };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceDir,
      channelFactory: async () => handle.channel,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      sessionPromptSettledCloseGraceMs: 300_000,
      readLocalTranscriptPage,
    });
    try {
      const cold = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      await bridge.detachClient(sessionId, cold.clientId);

      // Attach #1: cache miss -> reads persisted page (limit=40) and populates cache.
      const attach1 = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
      });
      expect(attach1.attached).toBe(true);
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(1);
      expect(flushOnlyCalls).toBe(1);
      expect(JSON.stringify(attach1.compactedReplay)).toContain('rev-1');
      await bridge.detachClient(sessionId, attach1.clientId);

      // Attach #2: identical idle state + unchanged transcript file -> CACHE HIT.
      const attach2 = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
      });
      expect(attach2.attached).toBe(true);
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(1);
      expect(flushOnlyCalls).toBe(1);
      expect(attach2.compactedReplay).toEqual(attach1.compactedReplay);
      await bridge.detachClient(sessionId, attach2.clientId);

      // Attach #3 with limit=45 triggers anchor backfill (limit=50) once, then hits cache on #4.
      const attach3 = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 45,
      });
      expect(attach3.historyAnchorRecordId).toBe('anchor-1');
      const readsAfterAnchorMiss = readLocalTranscriptPage.mock.calls.length;
      expect(readsAfterAnchorMiss).toBe(3);
      await bridge.detachClient(sessionId, attach3.clientId);

      const attach4 = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 45,
      });
      expect(attach4.historyAnchorRecordId).toBe('anchor-1');
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(
        readsAfterAnchorMiss,
      );
      await bridge.detachClient(sessionId, attach4.clientId);

      // Different liveReplayMode misses cache.
      const summaryAttach = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
        liveReplayMode: 'summary',
      });
      expect(readLocalTranscriptPage.mock.calls.length).toBeGreaterThan(
        readsAfterAnchorMiss,
      );
      await bridge.detachClient(sessionId, summaryAttach.clientId);

      // Mutating transcript file size/mtime on disk invalidates fail-closed.
      revision = 2;
      await fs.appendFile(transcriptPath, '{"turn":2}\n', 'utf8');
      const afterFileAppend = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
        liveReplayMode: 'summary',
      });
      expect(JSON.stringify(afterFileAppend.compactedReplay)).toContain(
        'rev-2',
      );
      await bridge.detachClient(sessionId, afterFileAppend.clientId);

      // Same-length rewrite with bumped mtime invalidates fail-closed.
      revision = 3;
      const currentRaw = await fs.readFile(transcriptPath, 'utf8');
      await fs.writeFile(transcriptPath, currentRaw, 'utf8');
      const future = new Date(Date.now() + 5_000);
      await fs.utimes(transcriptPath, future, future);
      const afterSameLenRewrite = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
        liveReplayMode: 'summary',
      });
      expect(JSON.stringify(afterSameLenRewrite.compactedReplay)).toContain(
        'rev-3',
      );
      await bridge.detachClient(sessionId, afterSameLenRewrite.clientId);

      // Deleting the transcript file fails closed (never serves stale cache).
      revision = 4;
      await fs.unlink(transcriptPath);
      const readsBeforeDelete = readLocalTranscriptPage.mock.calls.length;
      const afterDelete = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
        liveReplayMode: 'summary',
      });
      expect(readLocalTranscriptPage.mock.calls.length).toBe(
        readsBeforeDelete + 1,
      );
      expect(JSON.stringify(afterDelete.compactedReplay)).toContain('rev-4');
      await bridge.detachClient(sessionId, afterDelete.clientId);

      // Re-create file, populate cache, then verify active prompt bypasses & invalidates.
      await writeTranscriptFile(sessionId, '{"turn":4}\n');
      const seeded = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
      });
      const readsAfterSeed = readLocalTranscriptPage.mock.calls.length;

      holdPrompt = true;
      const inFlight = bridge.sendPrompt(
        sessionId,
        { sessionId, prompt: [{ type: 'text', text: 'busy' }] },
        undefined,
        { clientId: seeded.clientId },
      );
      await vi.waitFor(() => expect(finishPrompt).toBeDefined());

      revision = 5;
      const whileBusy = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
      });
      expect(whileBusy.hasActivePrompt).toBe(true);
      // Active prompt falls back to in-memory replay (does not read disk or hit stale cache).
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(readsAfterSeed);

      holdPrompt = false;
      finishPrompt!();
      await inFlight;
      await bridge.detachClient(sessionId, seeded.clientId);
      await bridge.detachClient(sessionId, whileBusy.clientId);

      // After prompt settles, previously cached rev-4 entry was invalidated so rev-5 is fetched.
      const afterSettle = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 40,
      });
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(readsAfterSeed + 1);
      expect(JSON.stringify(afterSettle.compactedReplay)).toContain('rev-5');
    } finally {
      await bridge.shutdown();
    }
  });

  it('skips replay cache when transcript changes mid-read (TOCTOU) or readLocalTranscriptPage is absent or partial', async () => {
    const sessionId = '91000000-0000-4000-8000-000000000002';
    const transcriptPath = await writeTranscriptFile(sessionId, '{"turn":1}\n');

    let mutateDuringRead = true;
    let returnPartial = false;
    let callCount = 0;
    const readLocalTranscriptPage = vi.fn(
      async (): Promise<BridgeSessionTranscriptPage> => {
        callCount++;
        if (mutateDuringRead) {
          mutateDuringRead = false;
          await fs.appendFile(transcriptPath, '{"turn":2}\n', 'utf8');
        }
        return {
          v: 1,
          sessionId,
          events: [makeTranscriptEvent(`call-${callCount}`)],
          hasMore: false,
          ...(returnPartial ? { partial: true as const } : {}),
        };
      },
    );

    const handle = makeChannel({
      loadSessionImpl: () => ({}),
      extMethodImpl: async () => ({ events: [], hasMore: false }),
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceDir,
      channelFactory: async () => handle.channel,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
      readLocalTranscriptPage,
    });
    try {
      await bridge.loadSession({ sessionId, workspaceCwd: workspaceDir });

      // Read #1 mutates file mid-read -> TOCTOU post-stat mismatch -> must NOT cache.
      await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 20,
      });
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(1);

      // Read #2 must re-read because #1 was not cached, and returns partial -> still NOT cached.
      returnPartial = true;
      await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 20,
      });
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(2);

      // Read #3 succeeds cleanly and populates cache; Read #4 hits cache.
      returnPartial = false;
      await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 20,
      });
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(3);

      await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 20,
      });
      expect(readLocalTranscriptPage).toHaveBeenCalledTimes(3);
    } finally {
      await bridge.shutdown();
    }

    // Without readLocalTranscriptPage (e.g. remote SSH host), fail closed: never cache.
    let remoteReads = 0;
    const remoteHandle = makeChannel({
      loadSessionImpl: () => ({}),
      extMethodImpl: async (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionTranscript) {
          remoteReads++;
          return {
            events: [makeTranscriptEvent(`remote-${remoteReads}`)],
            hasMore: false,
          };
        }
        return {};
      },
    });
    const remoteBridge = makeBridge({
      boundWorkspace: workspaceDir,
      channelFactory: async () => remoteHandle.channel,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
    });
    try {
      await remoteBridge.loadSession({ sessionId, workspaceCwd: workspaceDir });
      await remoteBridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 20,
      });
      await remoteBridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 20,
      });
      expect(remoteReads).toBe(2);
    } finally {
      await remoteBridge.shutdown();
    }
  });

  it('throttles refreshGeneratedUiStatus within TTL, invalidates on reload/MCP events, and fails closed on errors or in-flight races', async () => {
    vi.useFakeTimers();
    const sessionId = '91000000-0000-4000-8000-000000000003';
    let currentStatus: unknown = GENERATED_UI_ENABLED;
    let shouldThrow = false;
    let contextCalls = 0;
    let pauseContextRpc = false;
    let releaseContextRpc: (() => void) | undefined;

    const handle = makeChannel({
      loadSessionImpl: () => ({ _meta: { generatedUi: GENERATED_UI_ENABLED } }),
      extMethodImpl: async (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          contextCalls++;
          const snapshot = currentStatus;
          if (pauseContextRpc) {
            pauseContextRpc = false;
            await new Promise<void>((resolve) => {
              releaseContextRpc = resolve;
            });
          }
          if (shouldThrow) throw new Error('temporary context failure');
          return contextStatusResponse(sessionId, snapshot);
        }
        return {};
      },
    });
    const bridge = makeBridge({
      boundWorkspace: workspaceDir,
      channelFactory: async () => handle.channel,
      generatedUiRefreshCacheTtlMs: 15_000,
    });
    try {
      await bridge.loadSession({ sessionId, workspaceCwd: workspaceDir });
      const callsAfterCold = contextCalls;

      // Warm attach #1 populates TTL cache.
      const attach1 = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(attach1.generatedUi).toEqual(GENERATED_UI_ENABLED);
      expect(contextCalls).toBe(callsAfterCold + 1);

      // Warm attach #2 within 15s TTL reuses cached status with 0 ACP RPCs.
      await vi.advanceTimersByTimeAsync(5_000);
      const attach2 = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(attach2.generatedUi).toEqual(GENERATED_UI_ENABLED);
      expect(contextCalls).toBe(callsAfterCold + 1);

      // Workspace reload (e.g. experimental.generatedUi or MCP reload) invalidates immediately.
      currentStatus = GENERATED_UI_DISABLED;
      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: workspaceDir, generatedUiOnly: true },
      );
      const attachAfterReload = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(attachAfterReload.generatedUi).toEqual(GENERATED_UI_DISABLED);
      expect(contextCalls).toBe(callsAfterCold + 2);

      // Valid disabled receipt is also cached within TTL...
      await vi.advanceTimersByTimeAsync(5_000);
      const attachDisabledHit = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(attachDisabledHit.generatedUi).toEqual(GENERATED_UI_DISABLED);
      expect(contextCalls).toBe(callsAfterCold + 2);

      // ...and expires cleanly once TTL elapses.
      currentStatus = GENERATED_UI_ENABLED;
      await vi.advanceTimersByTimeAsync(10_000);
      const attachAfterTtl = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(attachAfterTtl.generatedUi).toEqual(GENERATED_UI_ENABLED);
      expect(contextCalls).toBe(callsAfterCold + 3);

      // Failed refresh clears receipt and is NEVER cached (fail-closed retry).
      await vi.advanceTimersByTimeAsync(16_000);
      shouldThrow = true;
      const failedAttach = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(failedAttach.generatedUi).toBeUndefined();
      expect(contextCalls).toBe(callsAfterCold + 4);

      shouldThrow = false;
      const recoveredAttach = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(recoveredAttach.generatedUi).toEqual(GENERATED_UI_ENABLED);
      expect(contextCalls).toBe(callsAfterCold + 5);

      // Concurrent workspaceReload during in-flight refresh prevents caching stale result.
      await vi.advanceTimersByTimeAsync(16_000);
      pauseContextRpc = true;
      const racingAttach = bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      await vi.waitFor(() => expect(releaseContextRpc).toBeDefined());
      currentStatus = GENERATED_UI_DISABLED;
      await bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: workspaceDir, generatedUiOnly: true },
      );
      releaseContextRpc!();
      await racingAttach;
      expect(contextCalls).toBe(callsAfterCold + 6);

      // Because an invalidation occurred mid-flight, next attach must re-query immediately.
      const afterRace = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(afterRace.generatedUi).toEqual(GENERATED_UI_DISABLED);
      expect(contextCalls).toBe(callsAfterCold + 7);
    } finally {
      await bridge.shutdown();
    }
  });

  it('runs refreshGeneratedUiStatus and history anchor backfill in parallel on warm attach', async () => {
    const sessionId = '91000000-0000-4000-8000-000000000004';
    let contextStarted!: () => void;
    const contextStartedPromise = new Promise<void>((resolve) => {
      contextStarted = resolve;
    });
    let anchorStarted!: () => void;
    const anchorStartedPromise = new Promise<void>((resolve) => {
      anchorStarted = resolve;
    });
    let releaseContext = false;

    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: {
          generatedUi: GENERATED_UI_ENABLED,
          'qwen.session.loadReplay': {
            v: 1,
            updates: [
              {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: `old-${'x'.repeat(600)}` },
              },
              {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `new-${'y'.repeat(600)}` },
              },
            ],
          },
        },
      }),
      extMethodImpl: async (method) => {
        if (method === SERVE_STATUS_EXT_METHODS.sessionContext) {
          if (releaseContext) {
            contextStarted();
            // Will deadlock if anchor backfill runs serially before/after context.
            await anchorStartedPromise;
          }
          return contextStatusResponse(sessionId, GENERATED_UI_ENABLED);
        }
        if (method === SERVE_STATUS_EXT_METHODS.sessionTranscript) {
          if (releaseContext) {
            anchorStarted();
            // Will deadlock if context refresh runs serially before/after anchor.
            await contextStartedPromise;
          }
          return {
            v: 1,
            sessionId,
            events: [makeTranscriptEvent('anchored', 'parallel-anchor')],
            hasMore: true,
          };
        }
        return {};
      },
    });

    const bridge = makeBridge({
      boundWorkspace: workspaceDir,
      channelFactory: async () => handle.channel,
      compactedReplayMaxBytes: 512,
    });
    try {
      const cold = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        historyReplay: 'response',
        historyPageSize: 100,
      });
      expect(cold.compactedReplay?.[0]?.type).toBe('history_truncated');

      releaseContext = true;
      const warm = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
        clientId: cold.clientId,
        historyReplay: 'response',
      });
      expect(warm.attached).toBe(true);
      expect(warm.generatedUi).toEqual(GENERATED_UI_ENABLED);
      expect(warm.historyAnchorRecordId).toBe('parallel-anchor');
    } finally {
      await bridge.shutdown();
    }
  });

  it('invalidates on inode swap (same size + mtime), MCP/settings events, and overlaps artifacts.listRestored with refreshGeneratedUi', async () => {
    const sessionId = '91000000-0000-4000-8000-000000000005';
    const transcriptPath = await writeTranscriptFile(sessionId, '{"v":1}\n');
    const fixedTime = new Date(1_700_000_000_000);
    await fs.utimes(transcriptPath, fixedTime, fixedTime);

    const statusCache = {
      invalidate: vi.fn(),
      delete: vi.fn(),
      onEvent: vi.fn(),
    };

    let artifactsStarted!: () => void;
    const artifactsStartedPromise = new Promise<void>((resolve) => {
      artifactsStarted = resolve;
    });
    let generatedUiStarted!: () => void;
    const generatedUiStartedPromise = new Promise<void>((resolve) => {
      generatedUiStarted = resolve;
    });

    let gateParallel = false;
    const entry = {
      sessionId,
      workspaceCwd: workspaceDir,
      events: {
        lastEventId: 10,
        epoch: 'epoch-1',
        replayProjectionWatermark: 10,
      },
      pendingInteractions: { size: 0 },
      promptActive: false,
      rewindGeneration: 0,
      generatedUi: GENERATED_UI_ENABLED as
        | typeof GENERATED_UI_ENABLED
        | typeof GENERATED_UI_DISABLED
        | undefined,
      generatedUiReceiptKnown: true as const,
      generatedUiRefreshGeneration: 0,
      artifacts: {
        async listRestored() {
          if (gateParallel) {
            artifactsStarted();
            await generatedUiStartedPromise;
          }
          return [];
        },
      },
    };

    const fastPath = createSessionAttachFastPath<typeof entry>({
      statusCache,
      hasLocalTranscriptReader: true,
      runtimeBaseDir,
      generatedUiRefreshCacheTtlMs: 15_000,
      isEntryLive: () => true,
    });

    interface TestReplay {
      rev: number;
      partial?: true;
      replayError?: string;
    }

    let fetchCount = 0;
    const fetchPersisted = async (): Promise<TestReplay> => {
      fetchCount++;
      const payload: TestReplay = { rev: fetchCount };
      return fastPath.markCacheableReplay(payload, true);
    };
    const buildInMemory = (): TestReplay => ({ rev: -1 });

    // Populate replay cache.
    const r1 = await fastPath.resolveReplay(
      entry,
      40,
      'full',
      fetchPersisted,
      buildInMemory,
      async () => undefined,
    );
    expect(r1.replayFields.rev).toBe(1);

    // Replace file via rename with IDENTICAL size and IDENTICAL mtime (different inode).
    const replacementPath = `${transcriptPath}.tmp`;
    await fs.writeFile(replacementPath, '{"v":2}\n', 'utf8');
    await fs.utimes(replacementPath, fixedTime, fixedTime);
    await fs.rename(replacementPath, transcriptPath);

    const r2 = await fastPath.resolveReplay(
      entry,
      40,
      'full',
      fetchPersisted,
      buildInMemory,
      async () => undefined,
    );
    expect(fetchCount).toBe(2);
    expect(r2.replayFields.rev).toBe(2);

    // In-place same-size rewrite with mtime restored: dev, ino, size, and mtimeNs
    // all match, so only kernel-set ctimeNs discriminates and must invalidate.
    const statBeforeInPlace = await fs.stat(transcriptPath, { bigint: true });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await fs.writeFile(transcriptPath, '{"v":3}\n', 'utf8');
    await fs.utimes(transcriptPath, fixedTime, fixedTime);
    const statAfterInPlace = await fs.stat(transcriptPath, { bigint: true });
    expect(statAfterInPlace.dev).toBe(statBeforeInPlace.dev);
    expect(statAfterInPlace.ino).toBe(statBeforeInPlace.ino);
    expect(statAfterInPlace.size).toBe(statBeforeInPlace.size);
    expect(statAfterInPlace.mtimeNs).toBe(statBeforeInPlace.mtimeNs);
    expect(statAfterInPlace.ctimeNs).not.toBe(statBeforeInPlace.ctimeNs);

    const rCtime = await fastPath.resolveReplay(
      entry,
      40,
      'full',
      fetchPersisted,
      buildInMemory,
      async () => undefined,
    );
    expect(fetchCount).toBe(3);
    expect(rCtime.replayFields.rev).toBe(3);

    // Bumping rewindGeneration invalidates immediately even before file/event changes.
    entry.rewindGeneration = 1;
    const r3 = await fastPath.resolveReplay(
      entry,
      40,
      'full',
      fetchPersisted,
      buildInMemory,
      async () => undefined,
    );
    expect(fetchCount).toBe(4);
    expect(r3.replayFields.rev).toBe(4);

    // Verify artifacts.listRestored() and refreshGeneratedUi run concurrently in finishAttachTail.
    let uiRefreshCount = 0;
    const mockRefreshUi = async (target: typeof entry) => {
      uiRefreshCount++;
      target.generatedUiRefreshGeneration =
        (target.generatedUiRefreshGeneration ?? 0) + 1;
      target.generatedUi = undefined;
      statusCache.invalidate(target.events, 'context');
      if (gateParallel) {
        generatedUiStarted();
        await artifactsStartedPromise;
      }
      target.generatedUi = GENERATED_UI_ENABLED;
      statusCache.invalidate(target.events, 'context');
    };

    gateParallel = true;
    await fastPath.finishAttachTail(entry, mockRefreshUi, undefined);
    expect(uiRefreshCount).toBe(1);
    gateParallel = false;

    // Cached hit skips refreshGeneratedUi.
    await fastPath.finishAttachTail(entry, mockRefreshUi, undefined);
    expect(uiRefreshCount).toBe(1);

    // Direct mcp_server_changed session event invalidates generatedUi cache immediately.
    statusCache.onEvent(entry.events, {
      type: 'mcp_server_changed',
      data: { server: 'demo' },
    });
    await fastPath.finishAttachTail(entry, mockRefreshUi, undefined);
    expect(uiRefreshCount).toBe(2);

    // Direct settings_changed session event also invalidates generatedUi cache immediately.
    statusCache.onEvent(entry.events, {
      type: 'settings_changed',
      data: {},
    });
    await fastPath.finishAttachTail(entry, mockRefreshUi, undefined);
    expect(uiRefreshCount).toBe(3);

    // Unrelated stats-only invalidation does NOT evict generatedUi cache.
    statusCache.invalidate(entry.events, 'stats');
    await fastPath.finishAttachTail(entry, mockRefreshUi, undefined);
    expect(uiRefreshCount).toBe(3);

    // Reject double instrumentation over the same statusCache coordinator.
    expect(() =>
      createSessionAttachFastPath<typeof entry>({
        statusCache,
        hasLocalTranscriptReader: true,
        runtimeBaseDir,
        generatedUiRefreshCacheTtlMs: 15_000,
        isEntryLive: () => true,
      }),
    ).toThrow(/cannot instrument the same statusCache twice/u);
  });

  it('rolls back approvalMode and client registration when artifacts.listRestored rejects on warm attach', async () => {
    const sessionId = '91000000-0000-4000-8000-000000000006';
    let currentMode = 'default';
    const modeCalls: string[] = [];
    const handle = makeChannel({
      loadSessionImpl: () => ({
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      }),
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionApprovalMode) {
          const nextMode = String(params['mode']);
          const previous = currentMode;
          currentMode = nextMode;
          modeCalls.push(nextMode);
          return { previous, current: currentMode };
        }
        return {};
      },
    });

    const bridge = makeBridge({
      boundWorkspace: workspaceDir,
      channelFactory: async () => handle.channel,
      artifactSnapshotRuntimeBaseDir: runtimeBaseDir,
    });
    const listRestoredSpy = vi.spyOn(
      SessionArtifactStore.prototype,
      'listRestored',
    );
    try {
      const initial = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(bridge.getSessionSummary(sessionId).clientCount).toBe(1);

      listRestoredSpy.mockRejectedValueOnce(
        new Error('artifact restore failed'),
      );
      await expect(
        bridge.loadSession({
          sessionId,
          workspaceCwd: workspaceDir,
          approvalMode: ApprovalMode.PLAN,
        }),
      ).rejects.toThrow('artifact restore failed');

      // Failed warm attach rolled back both client registration and approvalMode.
      expect(bridge.getSessionSummary(sessionId).clientCount).toBe(1);
      expect(modeCalls).toEqual(['plan', 'default']);
      expect(currentMode).toBe('default');

      // Subsequent warm attach succeeds cleanly.
      const recovered = await bridge.loadSession({
        sessionId,
        workspaceCwd: workspaceDir,
      });
      expect(recovered.attached).toBe(true);
      expect(recovered.clientId).not.toBe(initial.clientId);
      expect(bridge.getSessionSummary(sessionId).clientCount).toBe(2);
    } finally {
      listRestoredSpy.mockRestore();
      await bridge.shutdown();
    }
  });
});
