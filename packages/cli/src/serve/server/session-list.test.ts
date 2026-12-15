/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn as nodeSpawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasRustPromptTimeScanHelper,
  resetSessionPromptTimeScannerCacheForTesting,
  setSessionPromptTimeScanSpawnForTesting,
  type SessionPromptTimeScanSpawn,
} from '@qwen-code/qwen-code-core/services/session-prompt-time-scanner.js';
import { buildPromptUuidBloom } from '@qwen-code/qwen-code-core/services/session-prompt-time-sidecar.js';
import { resolveSessionScanner } from '@qwen-code/qwen-code-core/services/session-scanner.js';
import {
  SessionOrganizationService,
  GROUP_COLOR_OPTIONS,
} from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
  resetSessionTranscriptIndexCacheForTest,
  setSessionTranscriptCooperativeReadBudgetForTest,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import * as promptLedger from '@qwen-code/acp-bridge/promptLedger';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  InvalidCursorError,
  clearPersistedSessionListCacheForTest,
  getPersistedSessionListCacheVersions,
  hasActivePersistedSessionsCached,
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import { resetDetachedWorkProbeCache } from './detached-work-liveness.js';

// Mid-scan abort harness: the wrapper aborts the caller's signal as the
// second async sidecar read starts, deterministically landing the abort
// inside the enrichment loop (no timer race against fast local reads).
const abortHarness = vi.hoisted(() => ({
  controller: undefined as AbortController | undefined,
  reads: 0,
  abortOnRead: 2,
  beforeRead: undefined as (() => Promise<void>) | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js',
  async (importOriginal) => {
    const mod =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js')
      >();
    return {
      ...mod,
      readSessionArtifactSummarySidecarAsync: async (
        filePath: string,
        options?: { signal?: AbortSignal },
      ) => {
        abortHarness.reads += 1;
        if (abortHarness.reads === abortHarness.abortOnRead) {
          abortHarness.controller?.abort();
        }
        await abortHarness.beforeRead?.();
        return mod.readSessionArtifactSummarySidecarAsync(filePath, options);
      },
    };
  },
);

// Detached-shell probe harness: keeps the real resolver (real sidecar
// reads, TTL cache) but injects the pid verdict so tests are deterministic
// across platforms.
const detachedHarness = vi.hoisted(() => ({
  inspector: undefined as
    | import('./detached-work-liveness.js').ProcessInspector
    | undefined,
}));

vi.mock('./detached-work-liveness.js', async (importOriginal) => {
  const mod =
    await importOriginal<typeof import('./detached-work-liveness.js')>();
  return {
    ...mod,
    resolveDetachedBackgroundWork: async (
      options: Parameters<typeof mod.resolveDetachedBackgroundWork>[0],
    ) =>
      mod.resolveDetachedBackgroundWork({
        ...options,
        ...(detachedHarness.inspector
          ? { inspector: detachedHarness.inspector }
          : {}),
      }),
  };
});

function mockSidecarWatcher(available: boolean) {
  vi.spyOn(fsSync, 'watch').mockImplementation(() => {
    if (!available) throw new Error('watch unavailable');
    return { on: vi.fn(), close: vi.fn() } as unknown as fsSync.FSWatcher;
  });
  return available && process.platform !== 'darwin';
}

describe('merged session catalog pagination', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-catalog-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetSessionTranscriptIndexCacheForTest();
    clearPersistedSessionListCacheForTest();
    abortHarness.controller = undefined;
    abortHarness.abortOnRead = 2;
    abortHarness.beforeRead = undefined;
    await fs.rm(directory, { recursive: true, force: true });
  }, 30_000);

  function summary(index: number): BridgeSessionSummary {
    return {
      sessionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      workspaceCwd,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      clientCount: 1,
      hasActivePrompt: false,
    };
  }

  async function persist(
    session: BridgeSessionSummary,
    promptTime = session.createdAt,
    archived = false,
  ): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      ...(archived ? ['archive'] : []),
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${session.sessionId}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${session.sessionId}-user`,
        parentUuid: null,
        sessionId: session.sessionId,
        timestamp: promptTime,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const time = new Date(session.createdAt);
    await fs.utimes(file, time, time);
  }

  function bridgeFor(sessions: BridgeSessionSummary[]) {
    const list = vi.fn(() => sessions);
    const getSessionSummary = vi.fn((sessionId: string) => {
      const session = sessions.find((row) => row.sessionId === sessionId);
      if (!session) throw new SessionNotFoundError(sessionId);
      return session;
    });
    return {
      list,
      bridge: {
        listWorkspaceSessions: list,
        getSessionSummary,
      } as unknown as AcpSessionBridge,
    };
  }

  it.each([
    [undefined, true],
    ['organized', true],
    [undefined, false],
    ['organized', false],
  ] as const)(
    'reads sidecars only for the selected page (%s, watch available: %s)',
    async (view, watchAvailable) => {
      const watched = mockSidecarWatcher(watchAvailable);
      const first = summary(2);
      const second = summary(1);
      const live = summary(0);
      await persist(first);
      await persist(second);
      const { bridge } = bridgeFor([live]);
      const options = { size: 1, ...(view ? { view } : {}) };
      const readOptions = { runtimeBaseDir, paginateMerged: true };
      const worktree = vi.spyOn(
        SessionService.prototype,
        'getWorktreeSessionPathForArchiveState',
      );
      const pr = vi.spyOn(
        SessionService.prototype,
        'getPrSessionPathForArchiveState',
      );
      const artifact = vi.spyOn(
        SessionService.prototype,
        'getArtifactSummaryPathForArchiveState',
      );
      const goal = vi.spyOn(
        SessionService.prototype,
        'getGoalSessionPathForArchiveState',
      );
      const ledger = vi.spyOn(SessionService.prototype, 'getPromptLedgerPath');

      const firstPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        readOptions,
      );
      expect(firstPage.sessions.map((row) => row.sessionId)).toEqual([
        first.sessionId,
      ]);
      for (const reader of [worktree, pr, artifact, goal]) {
        expect(reader.mock.calls).toEqual([[first.sessionId, 'active']]);
      }
      expect(ledger.mock.calls).toEqual([[first.sessionId]]);

      const secondPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: firstPage.nextCursor },
        readOptions,
      );
      const lastPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: secondPage.nextCursor },
        readOptions,
      );
      expect(secondPage.sessions.map((row) => row.sessionId)).toEqual([
        second.sessionId,
      ]);
      expect(lastPage.sessions.map((row) => row.sessionId)).toEqual([
        live.sessionId,
      ]);
      expect(lastPage.nextCursor).toBeUndefined();
      const persistedReads = [
        [first.sessionId, 'active'],
        [second.sessionId, 'active'],
      ];
      expect(worktree.mock.calls).toEqual(persistedReads);
      expect(artifact.mock.calls).toEqual(persistedReads);
      expect(goal.mock.calls).toEqual(persistedReads);
      expect(pr.mock.calls).toEqual([
        ...persistedReads,
        [live.sessionId, 'active'],
      ]);

      // A later request that reuses the settled projection revalidates the
      // selected row instead of trusting the cached removal state.
      const repeatedPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: firstPage.nextCursor },
        readOptions,
      );
      expect(repeatedPage.sessions.map((row) => row.sessionId)).toEqual([
        second.sessionId,
      ]);
      expect(worktree.mock.calls).toEqual([
        ...persistedReads,
        [second.sessionId, 'active'],
      ]);
      expect(ledger.mock.calls).toEqual([
        [first.sessionId],
        [second.sessionId],
        ...(watched ? [] : [[second.sessionId]]),
      ]);
    },
  );

  it.each([undefined, 'organized'] as const)(
    'sorts the complete set by question time before paging (%s)',
    async (view) => {
      for (let index = 0; index < 4; index++) await persist(summary(index));
      const { bridge } = bridgeFor([
        { ...summary(0), updatedAt: summary(20).createdAt },
      ]);
      const options = {
        size: 2,
        sortBy: 'lastUserPromptAt' as const,
        ...(view ? { view } : {}),
      };
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(first.sessions.map((row) => row.sessionId)).toEqual([
        summary(3).sessionId,
        summary(2).sessionId,
      ]);
      const next = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: first.nextCursor },
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(next.sessions.map((row) => row.sessionId)).toEqual([
        summary(1).sessionId,
        summary(0).sessionId,
      ]);
      await expect(
        listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {
            ...options,
            sortBy: 'updatedAt',
            cursor: first.nextCursor,
          },
          { runtimeBaseDir, paginateMerged: true },
        ),
      ).rejects.toThrow();
    },
  );

  it.each([undefined, 'organized'] as const)(
    'sorts and pages by persisted recency independently of activity (%s)',
    async (view) => {
      for (let index = 0; index < 4; index++) await persist(summary(index));
      const times = [4, 1, 3, 2];
      const read = vi
        .spyOn(SessionService.prototype, 'getSessionRecencyAt')
        .mockImplementation(
          async (id) => summary(times[Number(id.slice(-1))]!).createdAt,
        );
      const { bridge } = bridgeFor([
        { ...summary(1), updatedAt: summary(20).createdAt },
      ]);
      const options = {
        size: 2,
        sortBy: 'recencyAt' as const,
        ...(view ? { view } : {}),
      };
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(first.sessions.map((row) => row.sessionId)).toEqual([
        summary(0).sessionId,
        summary(2).sessionId,
      ]);
      expect(read).toHaveBeenCalledTimes(4);
      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: first.nextCursor },
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(second.sessions.map((row) => row.sessionId)).toEqual([
        summary(3).sessionId,
        summary(1).sessionId,
      ]);
      await expect(
        listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { ...options, sortBy: 'updatedAt', cursor: first.nextCursor },
          { runtimeBaseDir, paginateMerged: true },
        ),
      ).rejects.toThrow();
      const defaultPage = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 4 },
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(defaultPage.sessions[0]?.sessionId).toBe(summary(1).sessionId);
    },
  );

  it.each([undefined, 'organized'] as const)(
    'does not repeat a recency-promoted row after its live instance closes (%s)',
    async (view) => {
      for (let index = 0; index < 4; index++) await persist(summary(index));
      vi.spyOn(
        SessionService.prototype,
        'getSessionRecencyAt',
      ).mockImplementation(
        async (id) => summary(Number(id.slice(-1))).createdAt,
      );
      const { bridge, list } = bridgeFor([
        { ...summary(0), recencyAt: summary(10).createdAt },
      ]);
      const options = {
        size: 2,
        sortBy: 'recencyAt' as const,
        ...(view ? { view } : {}),
      };
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(first.sessions.map((row) => row.sessionId)).toEqual(
        [0, 3].map((index) => summary(index).sessionId),
      );
      list.mockReturnValue([]);
      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor: first.nextCursor },
        { runtimeBaseDir, paginateMerged: true },
      );
      expect(second.sessions.map((row) => row.sessionId)).toEqual(
        [2, 1].map((index) => summary(index).sessionId),
      );
      expect(second.nextCursor).toBeUndefined();
    },
  );

  it('keeps recency across internal transcript writes and a cold catalog reload', async () => {
    const session = summary(1);
    await persist(session);
    const { bridge } = bridgeFor([]);
    const options = { size: 10, sortBy: 'recencyAt' as const };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    const file = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      `${session.sessionId}.jsonl`,
    );
    await fs.appendFile(
      file,
      JSON.stringify({
        type: 'system',
        subtype: 'turn_attempt',
        sessionId: session.sessionId,
        timestamp: summary(30).createdAt,
      }) + '\n',
    );
    await fs.utimes(
      file,
      new Date(summary(30).createdAt),
      new Date(summary(30).createdAt),
    );
    clearPersistedSessionListCacheForTest();
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions[0]?.recencyAt).toBe(session.createdAt);
    expect(second.sessions[0]?.recencyAt).toBe(session.createdAt);
    expect(second.sessions[0]?.updatedAt).not.toBe(
      first.sessions[0]?.updatedAt,
    );
  });

  it('uses live recency for ordering and forbids writes on read-only runtimes', async () => {
    const rows = [summary(1), summary(2)];
    await Promise.all(rows.map((row) => persist(row)));
    const read = vi
      .spyOn(SessionService.prototype, 'getSessionRecencyAt')
      .mockImplementation(
        async (id) => rows.find((row) => row.sessionId === id)?.createdAt,
      );
    const { bridge } = bridgeFor([
      { ...rows[0]!, recencyAt: summary(10).createdAt },
    ]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { sortBy: 'recencyAt' },
      { runtimeBaseDir, allowSidecarWrite: false },
    );
    expect(page.sessions[0]?.sessionId).toBe(rows[0]!.sessionId);
    expect(page.sessions[0]?.recencyAt).toBe(summary(10).createdAt);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toBe(rows[1]!.sessionId);
    expect(
      read.mock.calls.every(
        ([, state, options]) =>
          state === 'active' && options?.allowSidecarWrite === false,
      ),
    ).toBe(true);
  });

  it('keeps prompt-time reads O(1) above the legacy 256 MiB limit', async () => {
    const session = summary(0);
    await persist(session);
    const chats = path.join(
      runtimeBaseDir,
      'projects',
      workspaceCwd.replace(/[^a-zA-Z0-9]/g, '-'),
      'chats',
    );
    const file = path.join(chats, `${session.sessionId}.jsonl`);
    await fs.truncate(file, 257 * 1024 * 1024);

    let scannedLines = 0;
    setSessionTranscriptCooperativeReadBudgetForTest(1, 0, () => {
      scannedLines += 1;
    });
    const snapshot = await new SessionService(workspaceCwd, {
      runtimeBaseDir,
    }).getLastUserPromptAt(session.sessionId);

    expect(snapshot).toBeUndefined();
    expect(scannedLines).toBe(0);
  });

  it('sorts archived sessions by their archived question time, not activity', async () => {
    const sessions = [summary(0), summary(1), summary(2)];
    await persist(sessions[0]!, '2026-01-01T00:02:00.000Z', true);
    await persist(sessions[1]!, '2026-01-01T00:03:00.000Z', true);
    await persist(sessions[2]!, '2026-01-01T00:01:00.000Z', true);
    const { bridge } = bridgeFor([]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        size: 10,
        sortBy: 'lastUserPromptAt' as const,
        archiveState: 'archived' as const,
      },
      { runtimeBaseDir },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      sessions[1]!.sessionId,
      sessions[0]!.sessionId,
      sessions[2]!.sessionId,
    ]);
    expect(page.sessions.map((row) => row.lastUserPromptAt)).toEqual([
      '2026-01-01T00:03:00.000Z',
      '2026-01-01T00:02:00.000Z',
      '2026-01-01T00:01:00.000Z',
    ]);
  });

  it('places unknown question times last with stable ties and preserves organized pins', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    vi.spyOn(
      SessionService.prototype,
      'getLastUserPromptAt',
    ).mockImplementation(async (id) =>
      id === summary(0).sessionId ? undefined : summary(1).createdAt,
    );
    const options = { size: 10, sortBy: 'lastUserPromptAt' as const };
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      summary(1).sessionId,
      summary(2).sessionId,
      summary(0).sessionId,
    ]);
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        summary(0).sessionId,
        { isPinned: true },
      ),
    );
    const pinned = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { ...options, view: 'organized' },
      { runtimeBaseDir },
    );
    expect(pinned.sessions[0]?.sessionId).toBe(summary(0).sessionId);
  });

  it('enriches only returned rows with the recorded user time, independent of live activity', async () => {
    await persist(summary(0));
    await persist(summary(1));
    const { bridge } = bridgeFor([
      { ...summary(0), updatedAt: summary(10).createdAt },
    ]);
    const read = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]?.sessionId).toBe(summary(0).sessionId);
    expect(page.sessions[0]?.lastUserPromptAt).toBe(summary(0).createdAt);
    expect(page.sessions[0]?.updatedAt).toBe(summary(10).createdAt);
    expect(read.mock.calls).toEqual([
      [summary(0).sessionId, 'active'],
      [summary(0).sessionId, 'active', { allowSidecarWrite: true }],
    ]);
  });

  it('rejects a cross-sort cursor before reading any transcript', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(first.nextCursor).toBeDefined();
    const read = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 1, sortBy: 'lastUserPromptAt', cursor: first.nextCursor },
        { runtimeBaseDir, paginateMerged: true },
      ),
    ).rejects.toThrow(InvalidCursorError);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps the whole page when one transcript cannot be read', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1)]);
    vi.spyOn(
      SessionService.prototype,
      'getLastUserPromptAt',
    ).mockImplementation(async (id) => {
      if (id === summary(0).sessionId)
        throw new Error('transcript replaced during read');
      return summary(1).createdAt;
    });
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(page.sessions.map((row) => row.sessionId).sort()).toEqual([
      summary(0).sessionId,
      summary(1).sessionId,
    ]);
    const rows = new Map(
      page.sessions.map((row) => [row.sessionId, row.lastUserPromptAt]),
    );
    expect(rows.get(summary(0).sessionId)).toBeUndefined();
    expect(rows.get(summary(1).sessionId)).toBe(summary(1).createdAt);
  });

  it('keeps an oversized historical row visible without inventing its question time', async () => {
    const item = summary(0);
    await persist(item);
    const file = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
      `${item.sessionId}.jsonl`,
    );
    const assistants = Array.from(
      { length: 12 },
      (_, index) =>
        JSON.stringify({
          uuid: `assistant-${index}`,
          parentUuid: index
            ? `assistant-${index - 1}`
            : `${item.sessionId}-user`,
          sessionId: item.sessionId,
          timestamp: item.createdAt,
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'output' }] },
          cwd: workspaceCwd,
        }) + '\n',
    ).join('');
    await fs.appendFile(file, assistants);
    await fs.truncate(file, SESSION_TRANSCRIPT_MAX_INDEX_BYTES + 1);
    const { bridge } = bridgeFor([]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([item.sessionId]);
    expect(page.sessions[0]?.lastUserPromptAt).toBeUndefined();
  });

  it('bounds concurrent timestamp reads and aborts the waiter without starting later rows', async () => {
    const totalRows = 18;
    const expectedConcurrency = 16;
    const { bridge } = bridgeFor(
      Array.from({ length: totalRows }, (_, index) => summary(index + 1)),
    );
    const pending: Array<(value: string | undefined) => void> = [];
    const read = vi
      .spyOn(SessionService.prototype, 'getLastUserPromptAt')
      .mockImplementation(
        () => new Promise((resolve) => pending.push(resolve)),
      );
    const controller = new AbortController();
    const request = listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: totalRows },
      { runtimeBaseDir, paginateMerged: true, signal: controller.signal },
    );
    await vi.waitFor(() =>
      expect(read).toHaveBeenCalledTimes(expectedConcurrency),
    );
    const reason = new Error('test stopped');
    controller.abort(reason);
    await expect(request).rejects.toBe(reason);
    pending.forEach((resolve) => resolve(undefined));
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(expectedConcurrency);
    expect(read.mock.calls[0]?.[2]).toMatchObject({
      signal: controller.signal,
    });
  });

  it('disables prompt-time sidecar writes when listing persisted-only / untrusted secondary workspaces', async () => {
    const item = summary(0);
    await persist(item);
    const chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    const sidecarPath = path.join(
      chatsDir,
      `${item.sessionId}.prompt-time.json`,
    );
    const { bridge } = bridgeFor([]);

    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true, mergeLive: false },
    );
    expect(page.sessions[0]?.lastUserPromptAt).toBe(item.createdAt);
    await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('paginates persisted and live-only rows without dropping or duplicating merged rows', async () => {
    await persist(summary(0));
    await persist(summary(2));
    const live = [1, 2, 3, 4, 5].map(summary);
    live[1] = { ...live[1]!, updatedAt: summary(6).createdAt };
    const { bridge } = bridgeFor(live);
    const readOptions = { runtimeBaseDir, paginateMerged: true };

    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2 },
      readOptions,
    );
    expect(first.sessions.map((session) => session.sessionId)).toEqual(
      [2, 5].map((index) => summary(index).sessionId),
    );
    expect(first.sessions[0]?.clientCount).toBe(1);
    expect(first.nextCursor).toEqual(expect.any(String));

    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2, cursor: first.nextCursor },
      readOptions,
    );
    expect(second.sessions.map((session) => session.sessionId)).toEqual(
      [4, 3].map((index) => summary(index).sessionId),
    );
    expect(second.nextCursor).toEqual(expect.any(String));

    const last = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2, cursor: second.nextCursor },
      readOptions,
    );
    expect(last.sessions.map((session) => session.sessionId)).toEqual(
      [1, 0].map((index) => summary(index).sessionId),
    );
    expect(last.nextCursor).toBeUndefined();
  });

  it.each([
    { options: undefined, expectedSize: 20 },
    { options: { size: 1_000 }, expectedSize: 100 },
  ])(
    'bounds live-only pages to $expectedSize rows',
    async ({ options, expectedSize }) => {
      const { bridge } = bridgeFor(
        Array.from({ length: 101 }, (_, i) => summary(i)),
      );

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        options,
        { runtimeBaseDir, paginateMerged: true },
      );

      expect(result.sessions).toHaveLength(expectedSize);
      expect(result.nextCursor).toEqual(expect.any(String));
    },
  );

  it('continues live-only organized pages when merged pagination is enabled', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    const options = { size: 1, view: 'organized' as const, group: 'all' };
    const readOptions = { runtimeBaseDir, paginateMerged: true };
    const seen: string[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < 3; page++) {
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor },
        readOptions,
      );
      expect(result.sessions).toHaveLength(1);
      seen.push(result.sessions[0]!.sessionId);
      cursor = result.nextCursor;
      if (page < 2) expect(cursor).toEqual(expect.any(String));
    }

    expect(seen).toEqual([2, 1, 0].map((index) => summary(index).sessionId));
    expect(cursor).toBeUndefined();
  });

  it('keeps legacy organized live-only rows on the first page only', async () => {
    const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
    const options = { size: 1, view: 'organized' as const, group: 'all' };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions.map((row) => row.sessionId)).toEqual([
      summary(2).sessionId,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { ...options, cursor: first.nextCursor },
      { runtimeBaseDir },
    );
    expect(second.sessions).toEqual([]);
    expect(second.nextCursor).toBeUndefined();
  });

  it('keeps a live-only row reachable on later organized pages under question sort', async () => {
    for (let index = 0; index < 4; index++) await persist(summary(index));
    const { bridge } = bridgeFor([
      { ...summary(9), updatedAt: summary(20).createdAt },
    ]);
    const options = {
      size: 2,
      view: 'organized' as const,
      group: 'all',
      sortBy: 'lastUserPromptAt' as const,
    };
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { ...options, cursor },
        { runtimeBaseDir },
      );
      seen.push(...result.sessions.map((row) => row.sessionId));
      cursor = result.nextCursor;
      if (cursor === undefined) break;
    }
    expect(seen).toEqual(
      [3, 2, 1, 0, 9].map((index) => summary(index).sessionId),
    );
  });

  it('binds a metadata page cursor to the question ordering', async () => {
    // Prompt order (0,1,2,3) is the reverse of the file mtimes (3,2,1,0), so
    // a cursor keyed by activity time sends page 2 back to page 1.
    for (let index = 0; index < 4; index++) {
      await persist(
        summary(index),
        new Date(Date.UTC(2026, 0, 1, 0, 9 - index)).toISOString(),
      );
    }
    const { bridge } = bridgeFor([]);
    const options = { size: 2, sortBy: 'lastUserPromptAt' as const };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      options,
      { runtimeBaseDir },
    );
    expect(first.sessions.map((row) => row.sessionId)).toEqual([
      summary(0).sessionId,
      summary(1).sessionId,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { ...options, cursor: first.nextCursor },
      { runtimeBaseDir },
    );
    expect(second.sessions.map((row) => row.sessionId)).toEqual([
      summary(2).sessionId,
      summary(3).sessionId,
    ]);
  });

  it('rejects an unfiltered legacy cursor as a metadata cursor', async () => {
    const { bridge } = bridgeFor([]);
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { cursor: '40' },
        { runtimeBaseDir, paginateMerged: true },
      ),
    ).rejects.toThrow('not a valid metadata cursor');
  });

  it('rejects an organized cursor when switching to activity ordering', async () => {
    await Promise.all([0, 1, 2].map((index) => persist(summary(index))));
    vi.spyOn(
      SessionOrganizationService.prototype,
      'readSnapshot',
    ).mockResolvedValue({
      groups: [],
      sessions: new Map([
        [
          summary(0).sessionId,
          {
            groupId: null,
            color: null,
            isPinned: true,
            updatedAt: summary(0).createdAt,
          },
        ],
      ]),
    });
    const { bridge } = bridgeFor([]);
    const readOptions = { runtimeBaseDir, paginateMerged: true };
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1, view: 'organized' },
      readOptions,
    );
    expect(first.sessions.map((row) => row.sessionId)).toEqual([
      summary(0).sessionId,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 1, cursor: first.nextCursor },
        readOptions,
      ),
    ).rejects.toThrow('not a valid metadata cursor');
  });

  describe.each(['organized', 'metadata'] as const)(
    '%s cursor context',
    (kind) => {
      it.each([true, false])(
        'rejects a change from paginateMerged=%s',
        async (paginateMerged) => {
          const { bridge } = bridgeFor([summary(0), summary(1), summary(2)]);
          const options =
            kind === 'organized'
              ? { size: 1, view: 'organized' as const }
              : { size: 1, sourceType: 'default' };
          const first = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            options,
            { runtimeBaseDir, paginateMerged },
          );
          expect(first.nextCursor).toEqual(expect.any(String));
          await expect(
            listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { ...options, cursor: first.nextCursor },
              { runtimeBaseDir, paginateMerged: !paginateMerged },
            ),
          ).rejects.toThrow(`not a valid ${kind} cursor`);
        },
      );

      it('rejects a foreign family marker even when the cursor structure matches', async () => {
        const { bridge } = bridgeFor([summary(0), summary(1)]);
        const options =
          kind === 'organized'
            ? { size: 1, view: 'organized' as const }
            : { size: 1 };
        const readOptions = { runtimeBaseDir, paginateMerged: true };
        const first = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          readOptions,
        );
        expect(first.nextCursor).toEqual(expect.any(String));
        const payload = JSON.parse(
          Buffer.from(first.nextCursor!, 'base64url').toString('utf8'),
        );
        payload.catalogKind = kind === 'organized' ? 'metadata' : 'organized';
        const cursor = Buffer.from(JSON.stringify(payload)).toString(
          'base64url',
        );
        await expect(
          listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { ...options, cursor },
            readOptions,
          ),
        ).rejects.toThrow(`not a valid ${kind} cursor`);
      });

      it.each([true, false])(
        'accepts marker-free pre-upgrade cursors with paginateMerged=%s',
        async (paginateMerged) => {
          await Promise.all([0, 1, 2].map((index) => persist(summary(index))));
          const { bridge } = bridgeFor([]);
          const options =
            kind === 'organized'
              ? { size: 1, view: 'organized' as const }
              : { size: 1, sourceType: 'default' };
          const readOptions = { runtimeBaseDir, paginateMerged };
          const first = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            options,
            readOptions,
          );
          expect(first.nextCursor).toEqual(expect.any(String));
          const payload = JSON.parse(
            Buffer.from(first.nextCursor!, 'base64url').toString('utf8'),
          );
          delete payload.catalogKind;
          delete payload.paginateMerged;
          const cursor = Buffer.from(JSON.stringify(payload)).toString(
            'base64url',
          );
          const second = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { ...options, cursor },
            readOptions,
          );
          expect(second.sessions.map((row) => row.sessionId)).toEqual([
            summary(1).sessionId,
          ]);
          expect(second.nextCursor).toEqual(expect.any(String));
        },
      );
    },
  );

  it('returns groups from the same snapshot used to organize rows', async () => {
    await persist(summary(0));
    const { bridge } = bridgeFor([]);
    const groups = [
      {
        id: 'group-1',
        name: 'Group',
        color: 'blue' as const,
        order: 0,
        createdAt: summary(0).createdAt,
        updatedAt: summary(0).createdAt,
      },
    ];
    const snapshot = vi
      .spyOn(SessionOrganizationService.prototype, 'readSnapshot')
      .mockResolvedValue({
        groups,
        sessions: new Map([
          [
            summary(0).sessionId,
            {
              groupId: 'group-1',
              color: null,
              isPinned: false,
              updatedAt: summary(0).createdAt,
            },
          ],
        ]),
      });
    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized' },
      { runtimeBaseDir, paginateMerged: true, includeGroups: true },
    );
    expect(snapshot).toHaveBeenCalledOnce();
    expect(result.sessions[0]?.groupId).toBe('group-1');
    expect(result.groups).toEqual({
      groups,
      colorOptions: [...GROUP_COLOR_OPTIONS],
    });
  });

  it('honors persisted-only reads without querying the live bridge', async () => {
    await persist(summary(0));
    await persist(summary(2));
    const { bridge, list } = bridgeFor([summary(3)]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir, paginateMerged: true, mergeLive: false },
    );

    expect(result.sessions.map((session) => session.sessionId)).toEqual([
      summary(2).sessionId,
    ]);
    expect(result.sessions[0]?.clientCount).toBe(0);
    expect(result.nextCursor).toEqual(expect.any(String));
    expect(list).not.toHaveBeenCalled();
  });

  it('preserves the legacy first-page live overlay unless explicitly enabled', async () => {
    await persist(summary(0));
    const { bridge } = bridgeFor([summary(1), summary(2)]);

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1 },
      { runtimeBaseDir },
    );

    expect(result.sessions.map((session) => session.sessionId)).toEqual(
      [2, 1, 0].map((index) => summary(index).sessionId),
    );
    expect(result.nextCursor).toBeUndefined();
  });

  describe('PR sidecar read failures (R2-3)', () => {
    async function writePrSidecar(
      session: BridgeSessionSummary,
      content: string,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.pr.json`),
        content,
      );
    }

    // Both corruption forms must read as UNKNOWN bindings: broken JSON and
    // a shape-check failure. A well-formed empty list is NOT corruption —
    // it is an authoritative clear and must keep reading as prs: [].
    it.each(['{not json', '{"prs":[{"number":1}]}'])(
      'leaves prs unset for a corrupt persisted PR sidecar instead of an authoritative clear: %s',
      async (content) => {
        const corrupt = summary(0);
        const cleared = summary(1);
        const unbound = summary(2);
        await Promise.all([
          persist(corrupt),
          persist(cleared),
          persist(unbound),
        ]);
        await writePrSidecar(corrupt, content);
        await writePrSidecar(cleared, JSON.stringify({ prs: [] }));
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {},
          { runtimeBaseDir },
        );

        const byId = new Map(
          result.sessions.map((session) => [session.sessionId, session]),
        );
        // A corrupt sidecar must not emit an authoritative tombstone
        // (prs: []): that would read as an unbind — nor drop the row.
        expect(byId.has(corrupt.sessionId)).toBe(true);
        expect(byId.get(corrupt.sessionId)?.prs).toBeUndefined();
        expect(byId.get(cleared.sessionId)?.prs).toEqual([]);
        expect(byId.get(unbound.sessionId)?.prs).toBeUndefined();
      },
    );

    it.each(['{not json', '{"prs":[{"number":1}]}'])(
      'leaves prs unset for a corrupt PR sidecar on a live-only session: %s',
      async (content) => {
        const live = summary(7);
        await writePrSidecar(live, content);
        const { bridge } = bridgeFor([live]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {},
          { runtimeBaseDir },
        );

        expect(result.sessions).toHaveLength(1);
        expect(result.sessions[0]?.sessionId).toBe(live.sessionId);
        expect(result.sessions[0]?.prs).toBeUndefined();
      },
    );

    it('lets persisted sidecar activity win over a live entry carrying stale PR activity (R3-8)', async () => {
      const live = summary(0);
      await persist(live);
      await writePrSidecar(
        live,
        JSON.stringify({
          prs: [
            {
              number: 42,
              url: 'https://github.com/QwenLM/qwen-code/pull/42',
              createdAt: live.createdAt,
              state: 'open',
              activity: {
                observedAt: '2026-12-01T10:05:00Z',
                headSha: 'b'.repeat(40),
                mergeable: 'conflicting',
                checks: 'failing',
                failingChecks: ['CI / unit'],
                failingChecksTotal: 3,
                reviewDecision: 'changes_requested',
              },
            },
          ],
        }),
      );
      const { bridge } = bridgeFor([
        {
          ...live,
          prs: [
            {
              number: 42,
              url: 'https://github.com/QwenLM/qwen-code/pull/42',
              state: 'open',
              activity: {
                observedAt: '2026-12-01T10:00:00Z',
                headSha: 'a'.repeat(40),
                checks: 'passing',
              },
            },
          ],
        },
      ]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.prs).toEqual([
        expect.objectContaining({
          number: 42,
          state: 'open',
          activity: expect.objectContaining({
            observedAt: '2026-12-01T10:05:00Z',
            headSha: 'b'.repeat(40),
            mergeable: 'conflicting',
            checks: 'failing',
            failingChecks: ['CI / unit'],
            failingChecksTotal: 3,
            reviewDecision: 'changes_requested',
          }),
        }),
      ]);
    });
  });

  describe('artifact summary sidecar enrichment', () => {
    async function writeArtifactSummarySidecar(
      session: BridgeSessionSummary,
      content: string,
      archived = false,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
        ...(archived ? ['archive'] : []),
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.artifacts.json`),
        content,
      );
    }

    const sidecarBody = (artifactCount: number) =>
      JSON.stringify({
        version: 1,
        artifactCount,
        updatedAt: '2026-11-17T00:00:00.000Z',
      });

    it.each([undefined, 'organized'] as const)(
      'preserves sidecar values and live precedence across deferred pages (%s)',
      async (view) => {
        const sessions = [summary(2), summary(1)];
        for (const session of sessions) {
          await persist(session);
          await writeArtifactSummarySidecar(session, sidecarBody(99));
        }
        const { bridge } = bridgeFor(
          sessions.map((session) => ({ ...session, artifactCount: 3 })),
        );
        const options = { size: 1, ...(view ? { view } : {}) };
        const readOptions = { runtimeBaseDir, paginateMerged: true };
        const first = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          readOptions,
        );
        expect(first.sessions).toEqual([
          expect.objectContaining({
            sessionId: sessions[0]!.sessionId,
            artifactCount: 3,
          }),
        ]);
        expect(first.nextCursor).toEqual(expect.any(String));
        const second = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { ...options, cursor: first.nextCursor },
          readOptions,
        );
        expect(second.sessions).toEqual([
          expect.objectContaining({
            sessionId: sessions[1]!.sessionId,
            artifactCount: 3,
          }),
        ]);
        expect(second.nextCursor).toBeUndefined();
      },
    );

    it.each([undefined, 'organized'] as const)(
      'reads all deferred sidecar values from the archive directory (%s)',
      async (view) => {
        const archived = summary(0);
        await persist(archived, archived.createdAt, true);
        await writeArtifactSummarySidecar(archived, sidecarBody(5), true);
        const chats = path.join(
          new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
          'chats',
          'archive',
        );
        const worktreePath = path.join(directory, 'archived-worktree');
        await fs.mkdir(worktreePath);
        await createWorktreeSessionMarkerExclusive(
          worktreePath,
          archived.sessionId,
        );
        await writeWorktreeSession(
          path.join(chats, `${archived.sessionId}.worktree.json`),
          {
            slug: 'archived-worktree',
            worktreePath,
            worktreeBranch: 'topic',
            originalCwd: workspaceCwd,
            workspaceCwd,
            originalBranch: 'main',
            originalHeadCommit: 'source-sha',
            worktreeBase: 'base-sha',
          },
        );
        const pr = {
          number: 17738,
          url: 'https://github.com/QwenLM/qwen-code/pull/17738',
          createdAt: archived.createdAt,
          state: 'merged',
        };
        await fs.writeFile(
          path.join(chats, `${archived.sessionId}.pr.json`),
          JSON.stringify({ prs: [pr] }),
        );
        const { bridge } = bridgeFor([]);
        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { archiveState: 'archived', ...(view ? { view } : {}) },
          { runtimeBaseDir, paginateMerged: true },
        );
        expect(result.sessions).toEqual([
          expect.objectContaining({
            sessionId: archived.sessionId,
            artifactCount: 5,
            worktree: {
              slug: 'archived-worktree',
              path: worktreePath,
              branch: 'topic',
              baseCommit: 'base-sha',
              baseBranch: 'main',
            },
            prs: [
              expect.objectContaining({
                number: pr.number,
                url: pr.url,
                state: 'merged',
              }),
            ],
          }),
        ]);
      },
    );

    it.each([undefined, 'organized'] as const)(
      'isolates cancellation while sharing a deferred sidecar read (%s)',
      async (view) => {
        const session = summary(0);
        await persist(session);
        await writeArtifactSummarySidecar(session, sidecarBody(7));
        const { bridge, list } = bridgeFor([]);
        function deferred() {
          let resolve!: () => void;
          const promise = new Promise<void>((done) => {
            resolve = done;
          });
          return { promise, resolve };
        }
        const started = deferred();
        const release = deferred();
        const joined = deferred();
        const controller = new AbortController();
        const healthyController = new AbortController();
        const addListener = healthyController.signal.addEventListener.bind(
          healthyController.signal,
        );
        vi.spyOn(
          healthyController.signal,
          'addEventListener',
        ).mockImplementation((...args) => {
          addListener(...args);
          // The first request is already blocked in enrichment. After the
          // second live overlay, its next abort listener belongs to the
          // shared sidecar wait, rather than the earlier catalog scan.
          if (args[0] === 'abort' && list.mock.calls.length === 2)
            joined.resolve();
        });
        abortHarness.reads = 0;
        abortHarness.beforeRead = async () => {
          started.resolve();
          await release.promise;
        };
        const options = { size: 1, ...(view ? { view } : {}) };
        const readOptions = { runtimeBaseDir, paginateMerged: true };
        const cancelled = listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          { ...readOptions, signal: controller.signal },
        );
        const cancelledOutcome = cancelled.then(
          () => {
            throw new Error('Expected the cancelled request to reject');
          },
          (error: unknown) => error,
        );
        await started.promise;
        const healthy = listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          { ...readOptions, signal: healthyController.signal },
        );
        try {
          await joined.promise;
          controller.abort();
          expect(await cancelledOutcome).toMatchObject({ name: 'AbortError' });
        } finally {
          release.resolve();
        }
        expect((await healthy).sessions[0]?.artifactCount).toBe(7);
        expect(abortHarness.reads).toBe(1);
      },
    );

    it('enriches a cold session with the restorable count from the sidecar', async () => {
      const cold = summary(0);
      await persist(cold);
      await writeArtifactSummarySidecar(cold, sidecarBody(3));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(3);
    });

    it.each(['missing', '{not json', '{"version":1,"artifactCount":-1}'])(
      'leaves artifactCount unset for a missing or corrupt sidecar: %s',
      async (content) => {
        const cold = summary(0);
        await persist(cold);
        if (content !== 'missing') {
          await writeArtifactSummarySidecar(cold, content);
        }
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          {},
          { runtimeBaseDir },
        );

        expect(result.sessions[0]?.artifactCount).toBeUndefined();
      },
    );

    it('keeps the list page resolving when a sidecar read throws (EISDIR)', async () => {
      const cold = summary(0);
      const healthy = summary(1);
      await persist(cold);
      await persist(healthy);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      // A directory at the sidecar path makes the async reader throw
      // EISDIR (not ENOENT); the enricher's catch must contain it so one
      // unreadable sidecar cannot reject the whole page.
      await fs.mkdir(path.join(chats, `${cold.sessionId}.artifacts.json`), {
        recursive: true,
      });
      await writeArtifactSummarySidecar(healthy, sidecarBody(4));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );

      const byId = new Map(
        result.sessions.map((session) => [session.sessionId, session]),
      );
      expect(byId.get(cold.sessionId)?.artifactCount).toBeUndefined();
      expect(byId.get(healthy.sessionId)?.artifactCount).toBe(4);
    });

    it('lets the live count supersede a stale sidecar count', async () => {
      const session = summary(0);
      await persist(session);
      await writeArtifactSummarySidecar(session, sidecarBody(99));
      const { bridge } = bridgeFor([{ ...session, artifactCount: 3 }]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(3);
    });

    it('drops the stale sidecar count when the live entry reports none', async () => {
      const session = summary(0);
      await persist(session);
      await writeArtifactSummarySidecar(session, sidecarBody(99));
      // A live entry without artifactCount has zero artifacts; the sidecar's
      // 99 must not survive the merge.
      const { bridge } = bridgeFor([session]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBeUndefined();
    });

    it('keeps the sidecar count while the live entry marks its restore pending', async () => {
      const session = summary(0);
      await persist(session);
      await writeArtifactSummarySidecar(session, sidecarBody(3));
      // A restoring entry is live but not hydrated: the omitted count is
      // unknown, not zero, so the sidecar-enriched count must survive.
      const { bridge } = bridgeFor([
        { ...session, artifactCountPending: true },
      ]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(3);
    });

    it('enriches the organized view from the same sidecar', async () => {
      const cold = summary(0);
      await persist(cold);
      await writeArtifactSummarySidecar(cold, sidecarBody(2));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(2);
    });

    it('enriches archived sessions from the archive chats dir', async () => {
      const archived = summary(0);
      await persist(archived, archived.createdAt, true);
      await writeArtifactSummarySidecar(archived, sidecarBody(5), true);
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { archiveState: 'archived' },
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.artifactCount).toBe(5);
    });

    it('enriches search hits with the sidecar count', async () => {
      const cold = summary(0);
      await persist(cold);
      await writeArtifactSummarySidecar(cold, sidecarBody(3));

      const result = await searchWorkspaceSessionsForResponse(
        workspaceCwd,
        'stored prompt',
        {},
        { runtimeBaseDir },
      );

      const hit = result.results.find(
        (r) => r.session.sessionId === cold.sessionId,
      );
      expect(hit?.session.artifactCount).toBe(3);
    });

    it.each([true, false])(
      'rejects when the signal aborts during page enrichment (watch available: %s)',
      async (watchAvailable) => {
        const watched = mockSidecarWatcher(watchAvailable);
        // Seed more rows than the page sidecar concurrency (8) so at least one
        // row finishes before the 9th read aborts and the 10th row never starts.
        const rows = Array.from({ length: 10 }, (_, index) => summary(index));
        await Promise.all(
          rows.map(async (row, index) => {
            await persist(row);
            await writeArtifactSummarySidecar(row, sidecarBody(index + 3));
          }),
        );
        const { bridge } = bridgeFor([]);
        abortHarness.controller = new AbortController();
        abortHarness.abortOnRead = 9;
        abortHarness.reads = 0;

        await expect(
          listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized' },
            { runtimeBaseDir, signal: abortHarness.controller.signal },
          ),
        ).rejects.toMatchObject({ name: 'AbortError' });
        // The request stops once the 9th read aborts and never starts the 10th row.
        expect(abortHarness.reads).toBe(9);

        // Only a healthy watcher permits reuse of rows completed before abort.
        const readsBeforeRetry = abortHarness.reads;
        const retry = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized' },
          { runtimeBaseDir },
        );
        const retryReads = abortHarness.reads - readsBeforeRetry;
        if (watched) expect(retryReads).toBeLessThan(rows.length);
        else expect(retryReads).toBe(rows.length);
        expect(
          retry.sessions
            .map((session) => session.artifactCount)
            .sort((a, b) => (a ?? 0) - (b ?? 0)),
        ).toEqual(rows.map((_, index) => index + 3));
        abortHarness.controller = undefined;
      },
    );
  });

  describe('goal sidecar projection', () => {
    async function writeGoalSidecar(
      session: BridgeSessionSummary,
      content: string,
      archived = false,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
        ...(archived ? ['archive'] : []),
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.goal.json`),
        content,
      );
    }

    const projection = {
      v: 1,
      goalId: 'goal-1',
      status: 'paused',
      objective: 'ship it',
      updatedAt: 1_700_000_000_000,
    };

    it('projects the goal sidecar onto a persisted summary', async () => {
      const session = summary(0);
      await persist(session);
      await writeGoalSidecar(session, JSON.stringify(projection));
      const { bridge } = bridgeFor([]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.goal).toEqual({
        status: 'paused',
        objective: 'ship it',
        updatedAt: new Date(1_700_000_000_000).toISOString(),
      });
    });

    it.each([undefined, 'organized'] as const)(
      'projects the goal sidecar of an archived session (%s)',
      async (view) => {
        const session = summary(0);
        await persist(session, session.createdAt, true);
        await writeGoalSidecar(session, JSON.stringify(projection), true);
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { archiveState: 'archived', view },
          { runtimeBaseDir },
        );

        expect(result.sessions[0]?.goal?.status).toBe('paused');
      },
    );

    it.each([undefined, 'organized'] as const)(
      'leaves goal unset for a corrupt or absent sidecar (%s)',
      async (view) => {
        const corrupt = summary(0);
        const invalid = summary(2);
        const absent = summary(1);
        await Promise.all([
          persist(corrupt),
          persist(invalid),
          persist(absent),
        ]);
        await writeGoalSidecar(corrupt, '{not json');
        await writeGoalSidecar(invalid, '{"v":1}');
        const { bridge } = bridgeFor([]);

        const result = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view },
          { runtimeBaseDir },
        );

        expect(result.sessions).toHaveLength(3);
        for (const session of result.sessions) {
          expect(session.goal).toBeUndefined();
        }
      },
    );

    it('keeps the goal projection through the live overlay merge', async () => {
      // A goal-bearing session always has a transcript: the journal hook
      // appends the goal_state record before writing the sidecar, so the
      // persisted list (transcript-driven) always sees it. The live bridge
      // summary carries no goal field; the overlay must not drop the
      // sidecar projection enriched onto the persisted entry.
      const session = summary(0);
      await persist(session);
      await writeGoalSidecar(session, JSON.stringify(projection));
      const { bridge } = bridgeFor([
        { ...session, clientCount: 2, hasActivePrompt: true },
      ]);

      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );

      expect(result.sessions[0]?.goal?.objective).toBe('ship it');
      expect(result.sessions[0]?.clientCount).toBe(2);
    });

    it.each([undefined, 'organized'] as const)(
      'preserves persisted and live Goal precedence across deferred pages (%s)',
      async (view) => {
        const first = summary(1);
        const second = summary(0);
        for (const session of [first, second]) {
          await persist(session);
          await writeGoalSidecar(session, JSON.stringify(projection));
        }
        const persistedGoal = {
          status: 'paused',
          objective: 'ship it',
          updatedAt: new Date(projection.updatedAt).toISOString(),
        } as const;
        const liveGoal = {
          ...persistedGoal,
          status: 'active',
          objective: 'live goal',
        } as const;
        const { bridge } = bridgeFor([
          { ...first, goal: liveGoal },
          { ...second, clientCount: 2 },
        ]);
        const options = { size: 1, view };
        const readOptions = { runtimeBaseDir, paginateMerged: true };

        const firstPage = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          options,
          readOptions,
        );
        expect(firstPage.sessions).toEqual([
          expect.objectContaining({
            sessionId: first.sessionId,
            goal: liveGoal,
          }),
        ]);
        expect(firstPage.nextCursor).toEqual(expect.any(String));

        const secondPage = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { ...options, cursor: firstPage.nextCursor },
          readOptions,
        );
        expect(secondPage.sessions).toEqual([
          expect.objectContaining({
            sessionId: second.sessionId,
            goal: persistedGoal,
            clientCount: 2,
          }),
        ]);
        expect(secondPage.nextCursor).toBeUndefined();
      },
    );

    it('projects the goal sidecar onto search results', async () => {
      const session = summary(0);
      await persist(session);
      await writeGoalSidecar(session, JSON.stringify(projection));

      const result = await searchWorkspaceSessionsForResponse(
        workspaceCwd,
        'stored',
        {},
        { runtimeBaseDir },
      );

      const hit = result.results.find(
        (item) => item.session.sessionId === session.sessionId,
      );
      expect(hit).toBeDefined();
      expect(hit?.session.goal).toEqual({
        status: 'paused',
        objective: 'ship it',
        updatedAt: new Date(1_700_000_000_000).toISOString(),
      });
    });
  });
  describe('prompt-ledger continuation enrichment', () => {
    const inFlight = { v: 1, promptId: 'p1', state: 'in_flight', at: 1 };
    const terminal = (
      value: string,
      extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      v: 1,
      promptId: 'p1',
      terminal: value,
      at: 2,
      ...extra,
    });

    async function writeLedger(
      session: BridgeSessionSummary,
      records: Array<Record<string, unknown>>,
      archived = false,
    ): Promise<void> {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
        ...(archived ? ['archive'] : []),
      );
      await fs.mkdir(chats, { recursive: true });
      await fs.writeFile(
        path.join(chats, `${session.sessionId}.ledger.jsonl`),
        records.map((record) => JSON.stringify(record)).join('\n') + '\n',
      );
    }

    async function listSessions(
      live: BridgeSessionSummary[] = [],
      options: Parameters<typeof listWorkspaceSessionsForResponse>[2] = {},
    ) {
      const { bridge } = bridgeFor(live);
      return listWorkspaceSessionsForResponse(bridge, workspaceCwd, options, {
        runtimeBaseDir,
      });
    }

    it.each([
      ['dangling admission', [inFlight]],
      ['reconciled interruption', [inFlight, terminal('interrupted')]],
      [
        'daemon shutdown flush',
        [inFlight, terminal('error', { code: 'daemon_shutdown' })],
      ],
      [
        'channel exit flush',
        [inFlight, terminal('error', { code: 'channel_closed' })],
      ],
      [
        'session close flush',
        [inFlight, terminal('error', { code: 'session_closed' })],
      ],
      [
        'session kill flush',
        [inFlight, terminal('error', { code: 'session_killed' })],
      ],
    ] as const)('flags a cut-off last record: %s', async (_label, records) => {
      const session = summary(0);
      await persist(session);
      await writeLedger(session, [...records]);
      const result = await listSessions();
      expect(result.sessions[0]?.needsContinuation).toBe(true);
    });

    it.each([
      ['completed', [inFlight, terminal('completed')]],
      ['cancelled', [inFlight, terminal('cancelled')]],
      ['model error', [inFlight, terminal('error', { code: 'model_error' })]],
      [
        'deadline exceeded',
        [inFlight, terminal('error', { code: 'prompt_deadline_exceeded' })],
      ],
      [
        'superseded interruption',
        [
          inFlight,
          terminal('interrupted'),
          { v: 1, promptId: 'p2', state: 'in_flight', at: 3 },
          { v: 1, promptId: 'p2', terminal: 'completed', at: 4 },
        ],
      ],
    ] as const)('leaves the field absent: %s', async (_label, records) => {
      const session = summary(0);
      await persist(session);
      await writeLedger(session, [...records]);
      const result = await listSessions();
      expect(result.sessions[0]?.needsContinuation).toBeUndefined();
    });

    it('leaves the field absent for an unreadable ledger', async () => {
      const session = summary(0);
      await persist(session);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      // A directory at the ledger path makes the read throw (EISDIR).
      await fs.mkdir(path.join(chats, `${session.sessionId}.ledger.jsonl`));
      const result = await listSessions();
      expect(result.sessions[0]?.needsContinuation).toBeUndefined();
    });

    it('reads prompt ledgers asynchronously without sync fs calls and skips symlinks/FIFOs safely', async () => {
      const normal = summary(0);
      const linked = summary(1);
      const fifo = summary(2);
      await Promise.all([persist(normal), persist(linked), persist(fifo)]);
      await writeLedger(normal, [inFlight]);
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      if (process.platform !== 'win32') {
        await fs.symlink(
          path.join(chats, `${normal.sessionId}.ledger.jsonl`),
          path.join(chats, `${linked.sessionId}.ledger.jsonl`),
        );
        const { execFileSync } = await import('node:child_process');
        execFileSync('mkfifo', [
          path.join(chats, `${fifo.sessionId}.ledger.jsonl`),
        ]);
      }

      const asyncLedgerSpy = vi.spyOn(
        promptLedger,
        'readPromptLedgerRecordsAsync',
      );
      const result = await listSessions([], { view: 'organized' });
      const byId = new Map(
        result.sessions.map((row) => [row.sessionId, row.needsContinuation]),
      );
      expect(byId.get(normal.sessionId)).toBe(true);
      expect(byId.get(linked.sessionId)).toBeUndefined();
      expect(byId.get(fifo.sessionId)).toBeUndefined();

      expect(asyncLedgerSpy).toHaveBeenCalledTimes(3);
    });

    it('does not enrich archived listings', async () => {
      const session = summary(0);
      await persist(session, session.createdAt, true);
      await writeLedger(session, [inFlight], true);
      const result = await listSessions([], { archiveState: 'archived' });
      expect(result.sessions[0]?.needsContinuation).toBeUndefined();
    });

    it.each([
      ['active prompt', { hasActivePrompt: true }],
      ['active work', { activeWorkState: 'active' as const }],
      ['running background tasks', { hasRunningBackgroundTasks: true }],
      [
        'background turn',
        {
          backgroundTurn: {
            turnId: 't1',
            taskId: 'task1',
            kind: 'shell' as const,
            startedAt: 1,
          },
        },
      ],
    ] as const)(
      'drops the persisted flag when live state shows %s',
      async (_label, liveExtra) => {
        const session = summary(0);
        await persist(session);
        await writeLedger(session, [inFlight]);
        const result = await listSessions([
          { ...session, clientCount: 1, ...liveExtra },
        ]);
        expect(result.sessions[0]?.needsContinuation).toBeUndefined();
      },
    );

    it('keeps the flag when the live session is idle', async () => {
      const session = summary(0);
      await persist(session);
      await writeLedger(session, [inFlight]);
      const result = await listSessions([
        { ...session, clientCount: 1, hasActivePrompt: false },
      ]);
      expect(result.sessions[0]?.needsContinuation).toBe(true);
    });

    describe.each([
      ['organized', { view: 'organized' as const }],
      ['metadata-filtered', { sourceType: 'default' }],
    ] as const)('%s list', (_label, options) => {
      it('returns the continuation hint on the second page', async () => {
        const first = summary(2);
        const second = summary(1);
        await persist(first);
        await persist(second);
        await writeLedger(second, [inFlight, terminal('interrupted')]);

        const firstPage = await listSessions([second], { ...options, size: 1 });
        expect(firstPage.sessions.map((row) => row.sessionId)).toEqual([
          first.sessionId,
        ]);
        expect(firstPage.sessions[0]?.needsContinuation).toBeUndefined();
        expect(firstPage.nextCursor).toEqual(expect.any(String));

        const secondPage = await listSessions([second], {
          ...options,
          size: 1,
          cursor: firstPage.nextCursor,
        });
        expect(secondPage.sessions.map((row) => row.sessionId)).toEqual([
          second.sessionId,
        ]);
        expect(secondPage.sessions[0]?.needsContinuation).toBe(true);
        expect(secondPage.nextCursor).toBeUndefined();
      });

      it('clears the hint when a prompt starts during page enrichment', async () => {
        const first = summary(2);
        const second = summary(1);
        await persist(first);
        await persist(second);
        const completed = [inFlight, terminal('completed')];
        await writeLedger(second, completed);
        const live = [second];
        abortHarness.beforeRead = async () => {
          abortHarness.beforeRead = undefined;
          live[0] = { ...second, hasActivePrompt: true };
          await writeLedger(second, [
            ...completed,
            { ...inFlight, promptId: 'p2', at: 3 },
          ]);
        };

        const result = await listSessions(live, { ...options, size: 2 });
        expect(result.sessions.map((row) => row.sessionId)).toEqual([
          first.sessionId,
          second.sessionId,
        ]);
        expect(live[0]?.hasActivePrompt).toBe(true);
        expect(result.sessions[1]?.needsContinuation).toBeUndefined();
      });
    });
  });
});

describe('worktree sidecar enrichment (R3-1)', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-wt-enrich-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearPersistedSessionListCacheForTest();
    await fs.rm(directory, { recursive: true, force: true });
  }, 30_000);

  it('reads worktree.baseCommit from worktreeBase, not originalHeadCommit, for restart survivors', async () => {
    // enrichWorktreeSidecars is the sole producer of worktree meta for sessions
    // listed after a daemon restart. worktreeBase is the worktree's own base;
    // originalHeadCommit is the source checkout's HEAD (differs for a worktree
    // created from a sibling managed worktree). The precedence must prefer
    // worktreeBase, and baseBranch comes from originalBranch.
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'my-task',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    await writeWorktreeSession(path.join(chats, `${sessionId}.worktree.json`), {
      slug: 'my-task',
      worktreePath: worktreeDir,
      worktreeBranch: 'worktree-my-task',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      originalHeadCommit: 'source-sha',
      worktreeBase: 'base-sha',
    });
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.worktree).toMatchObject({
      baseCommit: 'base-sha',
      baseBranch: 'main',
    });
  });

  it('falls back to originalHeadCommit for a legacy sidecar with no worktreeBase', async () => {
    // Every released daemon writes originalHeadCommit (required) and no
    // worktreeBase (optional). The sibling above sets both, so it cannot see
    // the legacy fallback arm: dropping `|| sidecar.originalHeadCommit` from
    // the enrichment would leave it green. This sidecar omits worktreeBase
    // entirely, so baseCommit must come from originalHeadCommit.
    const sessionId = '00000000-0000-4000-8000-000000000002';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'legacy-task',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    await writeWorktreeSession(path.join(chats, `${sessionId}.worktree.json`), {
      slug: 'legacy-task',
      worktreePath: worktreeDir,
      worktreeBranch: 'worktree-legacy-task',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      originalHeadCommit: 'legacy-sha',
    });
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.worktree).toMatchObject({
      baseCommit: 'legacy-sha',
      baseBranch: 'main',
    });
  });

  it('wires the 30s watched catalog cache and invalidates via real fs.watch on external writes', async () => {
    const firstId = '00000000-0000-4000-8000-000000000101';
    const secondId = '00000000-0000-4000-8000-000000000102';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const writeTranscript = async (sessionId: string, text: string) => {
      await fs.writeFile(
        path.join(chats, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `${sessionId}-user`,
          parentUuid: null,
          sessionId,
          timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
          type: 'user',
          message: { role: 'user', parts: [{ text }] },
          cwd: workspaceCwd,
        })}\n`,
      );
    };
    await writeTranscript(firstId, 'initial cached session');

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const origWatch = fsSync.watch.bind(fsSync);
    let watchCalls = 0;
    let closeCalls = 0;
    const watchSpy = vi.spyOn(fsSync, 'watch').mockImplementation(((
      ...args: Parameters<typeof fsSync.watch>
    ) => {
      watchCalls += 1;
      const watcher = origWatch(...args);
      const origClose = watcher.close.bind(watcher);
      watcher.close = () => {
        closeCalls += 1;
        return origClose();
      };
      return watcher;
    }) as typeof fsSync.watch);

    const expectNativeWatch = process.platform !== 'darwin';

    try {
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );
      expect(first.sessions.map((s) => s.sessionId)).toEqual([firstId]);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(watchCalls).toBe(expectNativeWatch ? 1 : 0);
      expect(closeCalls).toBe(0);

      // Wait past the unwatched 2s TTL: with watchDir wired, the second fetch
      // must still hit the 30s watched cache and avoid rescanning disk.
      await new Promise((resolve) => setTimeout(resolve, 2_200));
      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );
      expect(second.sessions.map((s) => s.sessionId)).toEqual([firstId]);
      expect(listSpy).toHaveBeenCalledTimes(1);
      expect(watchCalls).toBe(expectNativeWatch ? 1 : 0);
      expect(closeCalls).toBe(0);

      // An external transcript write in chats/ detected synchronously on the
      // lookup path (before fs.watch delivers an event, as under macOS FSEvents)
      // must invalidate the snapshot and return both sessions while reusing the
      // watcher (zero synchronous FSWatcher.close() calls).
      fsSync.writeFileSync(
        path.join(chats, `${secondId}.jsonl`),
        `${JSON.stringify({
          uuid: `${secondId}-user`,
          parentUuid: null,
          sessionId: secondId,
          timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
          type: 'user',
          message: {
            role: 'user',
            parts: [{ text: 'externally added session' }],
          },
          cwd: workspaceCwd,
        })}\n`,
      );
      const refreshStart = performance.now();
      let maxEventLoopTickMs = 0;
      let lastTick = performance.now();
      const tickTimer = setInterval(() => {
        const now = performance.now();
        maxEventLoopTickMs = Math.max(maxEventLoopTickMs, now - lastTick);
        lastTick = now;
      }, 20);
      try {
        const refreshed = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized' },
          { runtimeBaseDir },
        );
        expect(refreshed.sessions.map((s) => s.sessionId)).toContain(secondId);

        // Also exercise the async fs.watch event-first path on the same dir.
        const secondAsyncId = '00000000-0000-4000-8000-000000000104';
        await writeTranscript(secondAsyncId, 'async externally added session');
        await vi.waitFor(
          async () => {
            const afterAsync = await listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { view: 'organized' },
              { runtimeBaseDir },
            );
            expect(afterAsync.sessions.map((s) => s.sessionId)).toContain(
              secondAsyncId,
            );
          },
          { timeout: 3_000 },
        );
      } finally {
        clearInterval(tickTimer);
      }
      expect(performance.now() - refreshStart).toBeLessThan(3_000);
      expect(maxEventLoopTickMs).toBeLessThan(1_000);
      expect(watchCalls).toBe(expectNativeWatch ? 1 : 0);
      expect(closeCalls).toBe(0);
      // External single-file writes patch the cached snapshot incrementally
      // instead of triggering a full directory rescan.
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Replacing chats/ itself (new directory inode) must close the orphaned
      // watcher (when native watching is active) and rebind / rescan so new
      // transcripts stay visible.
      const thirdId = '00000000-0000-4000-8000-000000000103';
      const movedChats = `${chats}-replaced`;
      await fs.rename(chats, movedChats);
      await fs.mkdir(chats, { recursive: true });
      try {
        await writeTranscript(thirdId, 'after directory replace');
        await vi.waitFor(
          async () => {
            const afterReplace = await listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { view: 'organized' },
              { runtimeBaseDir },
            );
            expect(afterReplace.sessions.map((s) => s.sessionId)).toEqual([
              thirdId,
            ]);
          },
          { timeout: 3_000 },
        );
        expect(closeCalls).toBe(expectNativeWatch ? 1 : 0);
        expect(watchCalls).toBe(expectNativeWatch ? 2 : 0);
      } finally {
        await fs.rm(movedChats, { recursive: true, force: true });
      }
    } finally {
      watchSpy.mockRestore();
      listSpy.mockRestore();
    }
  }, 15_000);

  it('refreshes row sidecar metadata (.artifacts.json) after 2s without rescanning cached transcripts even on atomic writes', async () => {
    const sessionId = '00000000-0000-4000-8000-000000000201';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'artifact sidecar test' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const artifactSidecar = sessionArtifactSummarySidecarPath(chats, sessionId);
    expect(writeSessionArtifactSummarySidecar(artifactSidecar, 2)).toBe(true);

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');

    try {
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );
      expect(first.sessions[0]?.artifactCount).toBe(2);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Atomically overwrite .artifacts.json via the production writer 170ms
      // later: must NOT trigger a transcript rescan.
      await new Promise((resolve) => setTimeout(resolve, 170));
      expect(writeSessionArtifactSummarySidecar(artifactSidecar, 7)).toBe(true);
      await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Wait past the 2s sidecar TTL (still inside the 30s catalog watched TTL):
      // row sidecars refresh to 7 while catalog transcripts are STILL not rescanned.
      await new Promise((resolve) => setTimeout(resolve, 2_050));
      const refreshed = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized' },
        { runtimeBaseDir },
      );
      expect(refreshed.sessions[0]?.artifactCount).toBe(7);
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
    }
  }, 15_000);

  it('serves default non-organized listings from the persisted cache and paginates with storage cursors', async () => {
    const ids = [
      '00000000-0000-4000-8000-000000000301',
      '00000000-0000-4000-8000-000000000302',
      '00000000-0000-4000-8000-000000000303',
    ];
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    for (let i = 0; i < ids.length; i += 1) {
      const file = path.join(chats, `${ids[i]}.jsonl`);
      await fs.writeFile(
        file,
        `${JSON.stringify({
          uuid: `${ids[i]}-user`,
          parentUuid: null,
          sessionId: ids[i],
          timestamp: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
          type: 'user',
          message: { role: 'user', parts: [{ text: `session ${i}` }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      const t = new Date(Date.UTC(2026, 0, 1, 0, i));
      await fs.utimes(file, t, t);
    }

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    try {
      const p1 = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 2 },
        { runtimeBaseDir },
      );
      expect(p1.sessions.map((s) => s.sessionId)).toEqual([ids[2], ids[1]]);
      expect(p1.nextCursor).toBeDefined();
      expect(listSpy).toHaveBeenCalledTimes(1);

      const p2 = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 2, cursor: p1.nextCursor },
        { runtimeBaseDir },
      );
      expect(p2.sessions.map((s) => s.sessionId)).toEqual([ids[0]]);
      expect(p2.nextCursor).toBeUndefined();
      // Page 2 reused the cached catalog snapshot without rescanning disk.
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('reuses cached prompt times across sortBy=lastUserPromptAt requests and re-reads only updated files', async () => {
    const idA = '00000000-0000-4000-8000-000000000401';
    const idB = '00000000-0000-4000-8000-000000000402';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    for (const [id, ts] of [
      [idA, '2026-06-01T00:01:00.000Z'],
      [idB, '2026-06-01T00:02:00.000Z'],
    ] as const) {
      await fs.writeFile(
        path.join(chats, `${id}.jsonl`),
        `${JSON.stringify({
          uuid: `${id}-u1`,
          parentUuid: null,
          sessionId: id,
          timestamp: ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: `prompt ${id}` }] },
          cwd: workspaceCwd,
        })}\n`,
      );
    }

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const promptSpy = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    try {
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
        { runtimeBaseDir },
      );
      expect(first.sessions.map((s) => s.sessionId)).toEqual([idB, idA]);
      expect(promptSpy).toHaveBeenCalledTimes(4);
      for (const id of [idA, idB]) {
        expect(promptSpy).toHaveBeenCalledWith(id, 'active', {
          preferCache: true,
        });
        expect(promptSpy).toHaveBeenCalledWith(id, 'active', {
          allowSidecarWrite: true,
        });
      }

      // Warm repeat must not call getLastUserPromptAt again for cold sessions.
      promptSpy.mockClear();
      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
        { runtimeBaseDir },
      );
      expect(second.sessions.map((s) => s.sessionId)).toEqual([idB, idA]);
      expect(promptSpy).not.toHaveBeenCalled();

      // Appending a newer user prompt to idA invalidates only idA's cached time.
      await fs.appendFile(
        path.join(chats, `${idA}.jsonl`),
        `${JSON.stringify({
          uuid: `${idA}-u2`,
          parentUuid: `${idA}-u1`,
          sessionId: idA,
          timestamp: '2026-06-01T00:05:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'newer prompt' }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await vi.waitFor(
        async () => {
          promptSpy.mockClear();
          const third = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', sortBy: 'lastUserPromptAt', size: 10 },
            { runtimeBaseDir },
          );
          expect(third.sessions.map((s) => s.sessionId)).toEqual([idA, idB]);
        },
        { timeout: 3_000 },
      );
      // Only idA was re-queried on the refresh (or already cached on subsequent poll).
      expect(promptSpy.mock.calls.every(([calledId]) => calledId === idA)).toBe(
        true,
      );
    } finally {
      promptSpy.mockRestore();
    }
  });

  it('hasActivePersistedSessionsCached detects the first persisted session immediately after chats/ is created', async () => {
    expect(
      await hasActivePersistedSessionsCached(workspaceCwd, { runtimeBaseDir }),
    ).toBe(false);

    const id = '00000000-0000-4000-8000-000000000501';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${id}.jsonl`),
      `${JSON.stringify({
        uuid: `${id}-u1`,
        parentUuid: null,
        sessionId: id,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'first persisted' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    expect(
      await hasActivePersistedSessionsCached(workspaceCwd, { runtimeBaseDir }),
    ).toBe(true);
  });

  it('does not evict the cold catalog on sidecar writes when 70+ excluded subagent or non-UUID .jsonl files exist in chats/', async () => {
    const visibleId = '00000000-0000-4000-8000-000000000601';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${visibleId}.jsonl`),
      `${JSON.stringify({
        uuid: `${visibleId}-u1`,
        parentUuid: null,
        sessionId: visibleId,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'visible session' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    for (let i = 0; i < 70; i += 1) {
      const subId = `00000000-0000-4000-8000-${String(1000 + i).padStart(12, '0')}`;
      await fs.writeFile(
        path.join(chats, `${subId}.jsonl`),
        [
          JSON.stringify({
            uuid: `${subId}-u1`,
            parentUuid: null,
            sessionId: subId,
            timestamp: '2026-06-01T00:00:00.000Z',
            type: 'user',
            message: { role: 'user', parts: [{ text: 'subagent' }] },
            cwd: workspaceCwd,
          }),
          JSON.stringify({
            uuid: `${subId}-src`,
            parentUuid: `${subId}-u1`,
            sessionId: subId,
            timestamp: '2026-06-01T00:00:01.000Z',
            type: 'system',
            subtype: 'session_source',
            systemPayload: { sourceType: 'agent' },
            cwd: workspaceCwd,
          }),
        ].join('\n') + '\n',
      );
    }
    await fs.writeFile(path.join(chats, 'scratch-debug.jsonl'), '{}\n');

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(first.sessions.map((s) => s.sessionId)).toEqual([visibleId]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Atomic sidecar write updates chats/ mtime; must not overflow dirtyFiles
      // or evict the catalog due to the 70 excluded subagents / non-UUID file.
      await new Promise((r) => setTimeout(r, 80));
      const sidecarPath = sessionArtifactSummarySidecarPath(chats, visibleId);
      expect(writeSessionArtifactSummarySidecar(sidecarPath, 3)).toBe(true);
      await fs.appendFile(path.join(chats, 'scratch-debug.jsonl'), '{}\n');
      await new Promise((r) => setTimeout(r, 60));

      const immediate = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(immediate.sessions.map((s) => s.sessionId)).toEqual([visibleId]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      if (process.platform === 'darwin') {
        // darwin deliberately disables fs.watch, so the degraded watcher
        // bypasses retained row sidecars and every read refreshes them.
        await vi.waitFor(
          async () => {
            const refreshed = await listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { view: 'organized', size: 20 },
              { runtimeBaseDir },
            );
            expect(refreshed.sessions.map((s) => s.sessionId)).toEqual([
              visibleId,
            ]);
            expect(refreshed.sessions[0]?.artifactCount).toBe(3);
          },
          { timeout: 4_500 },
        );
      } else {
        // Non-darwin platforms have a live watcher, so onSidecarDirty must
        // invalidate the sidecar well inside the 2s TTL with zero rescans.
        await vi.waitFor(
          async () => {
            const refreshed = await listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { view: 'organized', size: 20 },
              { runtimeBaseDir },
            );
            expect(refreshed.sessions.map((s) => s.sessionId)).toEqual([
              visibleId,
            ]);
            expect(refreshed.sessions[0]?.artifactCount).toBe(3);
          },
          { timeout: 1_000 },
        );
        expect(listSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      listSpy.mockRestore();
    }
  });

  it('refreshes dashless 32-hex session ids across title updates, creates, and deletes without rescanning (R1-9 / Verify F1)', async () => {
    const legacyId = '0123456789abcdef0123456789abcdef';
    const createdId = 'fedcba9876543210fedcba9876543210';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${legacyId}.jsonl`),
      `${JSON.stringify({
        uuid: `${legacyId}-u1`,
        parentUuid: null,
        sessionId: legacyId,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'legacy dashless session' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const initial = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(initial.sessions.map((s) => s.sessionId)).toEqual([legacyId]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Append a custom title to the dashless 32-hex transcript.
      await fs.appendFile(
        path.join(chats, `${legacyId}.jsonl`),
        `${JSON.stringify({
          uuid: `${legacyId}-t1`,
          parentUuid: `${legacyId}-u1`,
          sessionId: legacyId,
          timestamp: '2026-06-01T00:02:00.000Z',
          type: 'system',
          subtype: 'custom_title',
          customTitle: 'Legacy Title',
          titleSource: 'manual',
          cwd: workspaceCwd,
        })}\n`,
      );
      await vi.waitFor(
        async () => {
          const updated = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(updated.sessions[0]?.displayName).toBe('Legacy Title');
        },
        { timeout: 3_000 },
      );

      // Create a second dashless 32-hex session.
      await fs.writeFile(
        path.join(chats, `${createdId}.jsonl`),
        `${JSON.stringify({
          uuid: `${createdId}-u1`,
          parentUuid: null,
          sessionId: createdId,
          timestamp: '2026-06-01T00:03:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'new dashless' }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await vi.waitFor(
        async () => {
          const afterCreate = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterCreate.sessions.map((s) => s.sessionId).sort()).toEqual(
            [legacyId, createdId].sort(),
          );
        },
        { timeout: 3_000 },
      );

      // Delete the original dashless 32-hex session — must disappear with no ghost row.
      await fs.unlink(path.join(chats, `${legacyId}.jsonl`));
      await vi.waitFor(
        async () => {
          const afterDelete = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterDelete.sessions.map((s) => s.sessionId)).toEqual([
            createdId,
          ]);
        },
        { timeout: 3_000 },
      );
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('keeps both sessions catalogued when two transcripts differ only by UUID case during incremental refresh (R1-3)', async () => {
    const lowerId = '550e8400-e29b-41d4-a716-446655440aa1';
    const upperId = '550E8400-E29B-41D4-A716-446655440AA1';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    // Skip only on case-insensitive filesystems where both files alias.
    await fs.writeFile(
      path.join(chats, `${lowerId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-lower',
        parentUuid: null,
        sessionId: lowerId,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'lower twin' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    await fs.writeFile(
      path.join(chats, `${upperId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-upper',
        parentUuid: null,
        sessionId: upperId,
        timestamp: '2026-06-01T00:02:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'upper twin' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const entries = await fs.readdir(chats);
    if (
      !entries.includes(`${lowerId}.jsonl`) ||
      !entries.includes(`${upperId}.jsonl`)
    ) {
      return;
    }

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const first = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', size: 20 },
      { runtimeBaseDir },
    );
    expect(first.sessions.map((s) => s.sessionId).sort()).toEqual(
      [lowerId, upperId].sort(),
    );

    // Dirty the uppercase twin; the lowercase twin must never be evicted.
    await fs.appendFile(
      path.join(chats, `${upperId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-upper-title',
        parentUuid: 'u-upper',
        sessionId: upperId,
        timestamp: '2026-06-01T00:03:00.000Z',
        type: 'system',
        subtype: 'custom_title',
        customTitle: 'Upper Twin Updated',
        titleSource: 'manual',
        cwd: workspaceCwd,
      })}\n`,
    );
    await vi.waitFor(
      async () => {
        const after = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized', size: 20 },
          { runtimeBaseDir },
        );
        expect(after.sessions.map((s) => s.sessionId).sort()).toEqual(
          [lowerId, upperId].sort(),
        );
        expect(
          after.sessions.find((s) => s.sessionId === upperId)?.displayName,
        ).toBe('Upper Twin Updated');
      },
      { timeout: 3_000 },
    );
  });

  it('preserves an existing session during a transient EMFILE on incremental refresh and retries once readable (R1-4)', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440bb1';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${id}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${id}-u1`,
        parentUuid: null,
        sessionId: id,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'original prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const readSpy = vi.spyOn(
      SessionService.prototype,
      'readCatalogSessionItem',
    );
    try {
      await new Promise((r) => setTimeout(r, 80));
      const initial = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(initial.sessions.map((s) => s.sessionId)).toEqual([id]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Append a new title, then inject a single transient unreadable (undefined) read.
      readSpy.mockResolvedValueOnce(undefined);
      await fs.appendFile(
        file,
        `${JSON.stringify({
          uuid: `${id}-t1`,
          parentUuid: `${id}-u1`,
          sessionId: id,
          timestamp: '2026-06-01T00:02:00.000Z',
          type: 'system',
          subtype: 'custom_title',
          customTitle: 'Recovered Title',
          titleSource: 'manual',
          cwd: workspaceCwd,
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 80));

      // First lookup hits transient undefined: existing row must remain visible (not deleted).
      const duringEmfile = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(duringEmfile.sessions.map((s) => s.sessionId)).toEqual([id]);

      // Next lookup retries the re-queued dirty file and reflects the updated title.
      const afterRecovery = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(afterRecovery.sessions.map((s) => s.sessionId)).toEqual([id]);
      expect(afterRecovery.sessions[0]?.displayName).toBe('Recovered Title');
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      readSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('invalidates cached row sidecars in O(1) when record sessionId casing differs from filename casing (R1-8)', async () => {
    const fileId = '550e8400-e29b-41d4-a716-446655440cc1';
    const recordId = '550E8400-E29B-41D4-A716-446655440CC1';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${fileId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-case',
        parentUuid: null,
        sessionId: recordId,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'mixed case id' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    expect(
      writeSessionArtifactSummarySidecar(
        sessionArtifactSummarySidecarPath(chats, recordId),
        2,
      ),
    ).toBe(true);

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const initial = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(initial.sessions[0]?.sessionId).toBe(recordId);
      expect(initial.sessions[0]?.artifactCount).toBe(2);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // On watched platforms (Linux/Windows), update the sidecar well inside
      // the 15s WATCHED_PERSISTED_SIDECAR_TTL_MS window and assert immediate
      // invalidation with zero full rescans. On darwin (no fs.watch), the
      // degraded watcher reads through, so the refresh is immediate too.
      expect(
        writeSessionArtifactSummarySidecar(
          sessionArtifactSummarySidecarPath(chats, recordId),
          6,
        ),
      ).toBe(true);
      const isDarwin = process.platform === 'darwin';
      await vi.waitFor(
        async () => {
          const refreshed = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(refreshed.sessions[0]?.artifactCount).toBe(6);
        },
        { timeout: isDarwin ? 4_500 : 1_000 },
      );
      // Also trigger a lowercase transcript append (mismatched with uppercase recordId)
      // so the O(1) lowercase index path is exercised alongside sidecar invalidation.
      await fs.appendFile(
        path.join(chats, `${fileId}.jsonl`),
        `${JSON.stringify({
          uuid: 'u-case-title',
          parentUuid: 'u-case',
          sessionId: recordId,
          timestamp: '2026-06-01T00:02:00.000Z',
          type: 'system',
          subtype: 'custom_title',
          customTitle: 'Mixed Case Updated',
          titleSource: 'manual',
          cwd: workspaceCwd,
        })}\n`,
      );
      await vi.waitFor(
        async () => {
          const afterAppend = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterAppend.sessions[0]?.displayName).toBe(
            'Mixed Case Updated',
          );
          expect(afterAppend.sessions[0]?.artifactCount).toBe(6);
        },
        { timeout: isDarwin ? 4_500 : 3_000 },
      );
      if (!isDarwin) {
        expect(listSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      listSpy.mockRestore();
    }
  });

  it('paginates equal-mtime default listings deterministically by filename tie-break using shared core cursor semantics (R1-12)', async () => {
    const ids = [
      '00000000-0000-4000-8000-000000000701',
      '00000000-0000-4000-8000-000000000702',
      '00000000-0000-4000-8000-000000000703',
    ];
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const sharedMtime = new Date(Date.UTC(2026, 5, 1, 12, 0, 0));
    for (const id of ids) {
      const file = path.join(chats, `${id}.jsonl`);
      await fs.writeFile(
        file,
        `${JSON.stringify({
          uuid: `${id}-u1`,
          parentUuid: null,
          sessionId: id,
          timestamp: sharedMtime.toISOString(),
          type: 'user',
          message: { role: 'user', parts: [{ text: `tie ${id}` }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await fs.utimes(file, sharedMtime, sharedMtime);
    }

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const p1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2 },
      { runtimeBaseDir },
    );
    expect(p1.sessions.map((s) => s.sessionId)).toEqual([ids[0], ids[1]]);
    expect(p1.nextCursor).toBeDefined();

    const p2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 2, cursor: p1.nextCursor },
      { runtimeBaseDir },
    );
    expect(p2.sessions.map((s) => s.sessionId)).toEqual([ids[2]]);
    expect(p2.nextCursor).toBeUndefined();
  });

  it('preserves existing row when a case-only twin is created after the cold scan and keeps the surviving twin on delete (verify round-4 Finding 1)', async () => {
    const lowerId = '550e8400-e29b-41d4-a716-446655440dd1';
    const upperId = '550E8400-E29B-41D4-A716-446655440DD1';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    // Skip only on case-insensitive filesystems where both names alias.
    const probeLower = path.join(chats, 'probe-case.tmp');
    const probeUpper = path.join(chats, 'PROBE-CASE.tmp');
    await fs.writeFile(probeLower, 'a');
    await fs.writeFile(probeUpper, 'b');
    const isCaseSensitive = (await fs.readFile(probeLower, 'utf8')) === 'a';
    await fs.rm(probeLower, { force: true });
    await fs.rm(probeUpper, { force: true });
    if (!isCaseSensitive) return;

    await fs.writeFile(
      path.join(chats, `${lowerId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-lower-1',
        parentUuid: null,
        sessionId: lowerId,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'lower before scan' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const initial = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(initial.sessions.map((s) => s.sessionId)).toEqual([lowerId]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Create the uppercase twin AFTER the cold scan.
      await fs.writeFile(
        path.join(chats, `${upperId}.jsonl`),
        `${JSON.stringify({
          uuid: 'u-upper-1',
          parentUuid: null,
          sessionId: upperId,
          timestamp: '2026-06-01T00:02:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'upper after scan' }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await vi.waitFor(
        async () => {
          const afterCreate = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterCreate.sessions.map((s) => s.sessionId).sort()).toEqual(
            [lowerId, upperId].sort(),
          );
        },
        { timeout: 3_000 },
      );
      // Default non-organized listing also sees both twins from the shared cache.
      const defaultAfterCreate = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { size: 20 },
        { runtimeBaseDir },
      );
      expect(
        defaultAfterCreate.sessions.map((s) => s.sessionId).sort(),
      ).toEqual([lowerId, upperId].sort());

      // Deleting the lowercase file must leave the surviving uppercase twin intact.
      await fs.unlink(path.join(chats, `${lowerId}.jsonl`));
      await vi.waitFor(
        async () => {
          const afterDeleteLower = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterDeleteLower.sessions.map((s) => s.sessionId)).toEqual([
            upperId,
          ]);
        },
        { timeout: 3_000 },
      );

      // Deleting the surviving uppercase file empties the listing cleanly.
      await fs.unlink(path.join(chats, `${upperId}.jsonl`));
      await vi.waitFor(
        async () => {
          const afterDeleteBoth = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterDeleteBoth.sessions).toEqual([]);
        },
        { timeout: 3_000 },
      );
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('refreshes mixed-case header transcripts on uppercase .title.json writes and falls back to full scan when two files declare the same sessionId', async () => {
    const fileId = '550e8400-e29b-41d4-a716-446655440ee1';
    const recordId = '550E8400-E29B-41D4-A716-446655440EE1';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const probeLower = path.join(chats, 'probe-dup.tmp');
    const probeUpper = path.join(chats, 'PROBE-DUP.tmp');
    await fs.writeFile(probeLower, 'a');
    await fs.writeFile(probeUpper, 'b');
    const isCaseSensitive = (await fs.readFile(probeLower, 'utf8')) === 'a';
    await fs.rm(probeLower, { force: true });
    await fs.rm(probeUpper, { force: true });
    if (!isCaseSensitive) return;

    await fs.writeFile(
      path.join(chats, `${fileId}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-mixed-head',
        parentUuid: null,
        sessionId: recordId,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'mixed head' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    try {
      await new Promise((r) => setTimeout(r, 80));
      const initial = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(initial.sessions.map((s) => s.sessionId)).toEqual([recordId]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Write <recordId>.title.json (uppercase, matching header sessionId rather
      // than lowercase fileId.jsonl): must refresh fileId.jsonl and not evict recordId.
      await fs.writeFile(
        path.join(chats, `${recordId}.title.json`),
        JSON.stringify({
          version: 1,
          displayName: 'Header Cased Sidecar Title',
          source: 'manual',
          updatedAt: '2026-06-01T00:02:00.000Z',
        }),
      );
      await vi.waitFor(
        async () => {
          const updated = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(updated.sessions.map((s) => s.sessionId)).toEqual([recordId]);
          expect(updated.sessions[0]?.displayName).toBe(
            'Header Cased Sidecar Title',
          );
        },
        { timeout: 3_000 },
      );
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Creating a second distinct file declaring the EXACT same recordId must
      // fail closed to a full scan so full-scan mtime precedence governs.
      await fs.writeFile(
        path.join(chats, `${recordId}.jsonl`),
        `${JSON.stringify({
          uuid: 'u-dup-owner',
          parentUuid: null,
          sessionId: recordId,
          timestamp: '2026-06-01T00:03:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'duplicate id file' }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await vi.waitFor(
        async () => {
          await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 3_000 },
      );
    } finally {
      listSpy.mockRestore();
    }
  });

  it('queues cold-scan transient .title.json EMFILE files for incremental retry instead of pinning title-less rows (R3-28)', async () => {
    const sidA = '00000000-0000-4000-8000-000000000901';
    const sidB = '00000000-0000-4000-8000-000000000902';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sidA}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-a',
        parentUuid: null,
        sessionId: sidA,
        timestamp: '2026-06-01T00:02:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Fallback Prompt A' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    await fs.writeFile(
      path.join(chats, `${sidA}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'User Title A',
        source: 'manual',
        updatedAt: '2026-06-01T00:02:30.000Z',
      }),
    );
    await fs.writeFile(
      path.join(chats, `${sidB}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-b',
        parentUuid: null,
        sessionId: sidB,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Prompt B' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const fsPromisesObj = (await import('node:fs')).promises;
    const realOpen = fsPromisesObj.open.bind(fsPromisesObj);
    const emfile = Object.assign(new Error('too many open files'), {
      code: 'EMFILE',
    });
    let failTitleOnce = true;
    const openSpy = vi
      .spyOn(fsPromisesObj, 'open')
      .mockImplementation(async (targetPath, ...rest) => {
        if (
          failTitleOnce &&
          String(targetPath).endsWith(`${sidA}.title.json`)
        ) {
          throw emfile;
        }
        return realOpen(targetPath, ...rest);
      });

    try {
      // Cold scan sees EMFILE on sidA.title.json: sidA must not be baked into
      // the snapshot without its title, and the slot must retain sidA.jsonl in
      // dirtyFiles so fast ETag versions stay unavailable until retried.
      const cold = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(cold.sessions.map((s) => s.sessionId)).toEqual([sidB]);
      expect(listSpy).toHaveBeenCalledTimes(1);

      // Once the transient EMFILE clears, the next lookup retries only
      // sidA.jsonl via incremental refresh (0 full rescans) and restores the
      // intact manual title.
      failTitleOnce = false;
      const recovered = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      const rowA = recovered.sessions.find((s) => s.sessionId === sidA);
      expect(rowA?.displayName).toBe('User Title A');
      expect(recovered.sessions.map((s) => s.sessionId)).toContain(sidB);
      expect(listSpy).toHaveBeenCalledTimes(1);
    } finally {
      openSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('continues paginating past a zero-item page when all files on that page were skipped into retryFilenames (F2/A6)', async () => {
    const sidPage2 = '00000000-0000-4000-8000-000000000952';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const filePath2 = path.join(chats, `${sidPage2}.jsonl`);
    await fs.writeFile(
      filePath2,
      `${JSON.stringify({
        uuid: 'u-p2',
        parentUuid: null,
        sessionId: sidPage2,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'Page 2 Session' }] },
        cwd: workspaceCwd,
      })}\n`,
    );

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;
    const listSpy = vi
      .spyOn(SessionService.prototype, 'listSessions')
      .mockResolvedValueOnce({
        items: [],
        hasMore: true,
        nextCursor: '1700000000000|00000000-0000-4000-8000-000000000951.jsonl',
        catalogReadFallbacks: 0,
        retryFilenames: ['00000000-0000-4000-8000-000000000951.jsonl'],
      })
      .mockResolvedValueOnce({
        items: [
          {
            sessionId: sidPage2,
            cwd: workspaceCwd,
            startTime: '2026-06-01T00:01:00.000Z',
            mtime: 1_700_000_000_000,
            prompt: 'Page 2 Session',
            filePath: filePath2,
          },
        ],
        hasMore: false,
        nextCursor: undefined,
        catalogReadFallbacks: 0,
      });

    try {
      const res = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(listSpy).toHaveBeenCalledTimes(2);
      expect(listSpy.mock.calls[1]?.[0]?.cursor).toBe(
        '1700000000000|00000000-0000-4000-8000-000000000951.jsonl',
      );
      expect(res.sessions.map((s) => s.sessionId)).toEqual([sidPage2]);
    } finally {
      listSpy.mockRestore();
    }
  });

  it('keeps row sidecars cached past 2s with a healthy watcher, evicts exact writes, and reads through degraded watchers (issue #19594)', async () => {
    const sid = '00000000-0000-4000-8000-000000000960';
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(
      path.join(chats, `${sid}.jsonl`),
      `${JSON.stringify({
        uuid: 'u-item5',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-06-01T00:01:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'healthy watcher sidecar' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const sidecarPath = sessionArtifactSummarySidecarPath(chats, sid);
    expect(writeSessionArtifactSummarySidecar(sidecarPath, 3)).toBe(true);

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    abortHarness.reads = 0;
    abortHarness.abortOnRead = Number.MAX_SAFE_INTEGER;

    try {
      const first = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(first.sessions[0]?.artifactCount).toBe(3);
      expect(abortHarness.reads).toBe(1);

      // An unhealthy watcher must not reuse even a just-settled sidecar read.
      const second = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view: 'organized', size: 20 },
        { runtimeBaseDir },
      );
      expect(second.sessions[0]?.artifactCount).toBe(3);
      if (process.platform === 'darwin') {
        // Unwatched platforms read through instead of retaining settled rows.
        expect(abortHarness.reads).toBe(2);
      } else {
        // Healthy watcher avoids re-reading unchanged sidecars every 2s.
        expect(abortHarness.reads).toBe(1);

        // Mutating the sidecar invalidates the row via watcher immediately.
        expect(writeSessionArtifactSummarySidecar(sidecarPath, 8)).toBe(true);
        await vi.waitFor(
          async () => {
            const updated = await listWorkspaceSessionsForResponse(
              bridge,
              workspaceCwd,
              { view: 'organized', size: 20 },
              { runtimeBaseDir },
            );
            expect(updated.sessions[0]?.artifactCount).toBe(8);
          },
          { timeout: 2_000, interval: 50 },
        );
        expect(abortHarness.reads).toBe(2);

        // Positive control for unwatched fallback on non-darwin: when fs.watch
        // fails to attach, even an immediate second list reads the sidecar again.
        clearPersistedSessionListCacheForTest();
        const watchFailSpy = vi
          .spyOn(fsSync, 'watch')
          .mockImplementation(() => {
            throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
          });
        try {
          abortHarness.reads = 0;
          const unwatched1 = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(unwatched1.sessions[0]?.artifactCount).toBe(8);
          expect(abortHarness.reads).toBe(1);
          const unwatched2 = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(unwatched2.sessions[0]?.artifactCount).toBe(8);
          expect(abortHarness.reads).toBe(2);
        } finally {
          watchFailSpy.mockRestore();
        }

        // Watchdog bound on a silent healthy watcher: even if fs.watch misses
        // an in-place sidecar overwrite (directory mtime unchanged) while the
        // 30s catalog snapshot stays warm, row sidecars still expire and
        // refresh at the 15s watchdog ceiling instead of staying stale
        // indefinitely. If the watcher emits an error, live health degrades
        // immediately to read-through behavior.
        clearPersistedSessionListCacheForTest();
        let watcherErrorHandler: (() => void) | undefined;
        const silentWatchSpy = vi.spyOn(fsSync, 'watch').mockReturnValue({
          close: vi.fn(),
          unref: vi.fn(),
          on: vi.fn((event: string, listener: () => void) => {
            if (event === 'error') watcherErrorHandler = listener;
          }),
        } as unknown as fsSync.FSWatcher);
        const listSessionsSpy = vi.spyOn(
          SessionService.prototype,
          'listSessions',
        );
        const baseNow = Date.now();
        let fakeNow = baseNow;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
        const activeScope = {
          runtimeBaseDir: new Storage(
            workspaceCwd,
            runtimeBaseDir,
          ).getRuntimeBaseDir(),
          workspaceCwd,
          archiveState: 'active' as const,
        };
        try {
          abortHarness.reads = 0;
          const watched1 = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(watched1.sessions[0]?.artifactCount).toBe(8);
          expect(abortHarness.reads).toBe(1);
          expect(listSessionsSpy).toHaveBeenCalledTimes(1);
          // Positive control: watcher actually attached in healthy mode.
          expect(
            getPersistedSessionListCacheVersions(activeScope)
              ?.hasHealthyWatcher,
          ).toBe(true);

          // In-place overwrite (no directory rename/mtime change) with silent
          // watcher: past 2s stays cached...
          await fs.writeFile(
            sidecarPath,
            JSON.stringify({
              version: 1,
              artifactCount: 11,
              updatedAt: new Date(fakeNow).toISOString(),
            }),
          );
          fakeNow = baseNow + 2_500;
          const watchedMid = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(watchedMid.sessions[0]?.artifactCount).toBe(8);
          expect(abortHarness.reads).toBe(1);

          // ...but once the 15s watchdog ceiling elapses (well inside the 30s
          // catalog TTL), the sidecar refreshes without rescanning transcripts.
          fakeNow = baseNow + 15_100;
          const watchedBound = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(watchedBound.sessions[0]?.artifactCount).toBe(11);
          expect(abortHarness.reads).toBe(2);
          expect(listSessionsSpy).toHaveBeenCalledTimes(1);

          // Watcher error immediately degrades live watcher health to false
          // while the snapshot is still cached, forcing fresh sidecar reads.
          clearPersistedSessionListCacheForTest();
          watcherErrorHandler = undefined;
          const baseNow2 = baseNow + 40_000;
          fakeNow = baseNow2;
          abortHarness.reads = 0;
          const beforeErr = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(beforeErr.sessions[0]?.artifactCount).toBe(11);
          expect(abortHarness.reads).toBe(1);
          expect(
            getPersistedSessionListCacheVersions(activeScope)
              ?.hasHealthyWatcher,
          ).toBe(true);
          expect(watcherErrorHandler).toBeDefined();

          fakeNow = baseNow2 + 100;
          watcherErrorHandler!();
          expect(
            getPersistedSessionListCacheVersions(activeScope)
              ?.hasHealthyWatcher,
          ).toBe(false);

          await fs.writeFile(
            sidecarPath,
            JSON.stringify({
              version: 1,
              artifactCount: 14,
              updatedAt: new Date(fakeNow).toISOString(),
            }),
          );
          const afterErr = await listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { view: 'organized', size: 20 },
            { runtimeBaseDir },
          );
          expect(afterErr.sessions[0]?.artifactCount).toBe(14);
          expect(abortHarness.reads).toBe(2);
        } finally {
          nowSpy.mockRestore();
          listSessionsSpy.mockRestore();
          silentWatchSpy.mockRestore();
        }
      }
    } finally {
      abortHarness.abortOnRead = 2;
    }
  });
  it('batches cold sortBy=lastUserPromptAt enrichment into a single Rust helper spawn and matches JS order', async () => {
    const hasHelper = Boolean(resolveSessionScanner());
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const fixtures = [
      {
        sid: '00000000-0000-4000-8000-000000000961',
        ts: '2026-06-01T01:00:00.000Z',
        mtime: new Date('2026-06-01T05:00:00.000Z'),
      },
      {
        sid: '00000000-0000-4000-8000-000000000962',
        ts: '2026-06-01T03:00:00.000Z',
        mtime: new Date('2026-06-01T04:00:00.000Z'),
      },
      {
        sid: '00000000-0000-4000-8000-000000000963',
        ts: '2026-06-01T02:00:00.000Z',
        mtime: new Date('2026-06-01T06:00:00.000Z'),
      },
    ];
    for (const f of fixtures) {
      const fp = path.join(chats, `${f.sid}.jsonl`);
      await fs.writeFile(
        fp,
        `${JSON.stringify({
          uuid: `u-${f.sid}`,
          parentUuid: null,
          sessionId: f.sid,
          timestamp: f.ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: `Prompt ${f.sid}` }] },
          cwd: workspaceCwd,
        })}\n`,
      );
      await fs.utimes(fp, f.mtime, f.mtime);
    }

    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const prevMinFiles = process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'];
    const prevMinBytes = process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
    const prevDisable = process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
    let spawnCount = 0;
    const nativeOkKeys = new Set<string>();
    try {
      // JS baseline (without persisting sidecars so the Rust arm runs cold)
      process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = '1';
      const jsRes = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { sortBy: 'lastUserPromptAt', size: 20 },
        { runtimeBaseDir, allowSidecarWrite: false },
      );

      // Rust batched fast track (single spawn for all 3 cold sessions)
      delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
      process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '2';
      process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
      resetSessionTranscriptIndexCacheForTest();
      clearPersistedSessionListCacheForTest();
      resetSessionPromptTimeScannerCacheForTesting();
      setSessionPromptTimeScanSpawnForTesting(((
        ...args: Parameters<typeof nodeSpawn>
      ) => {
        spawnCount += 1;
        const child = nodeSpawn(...args);
        let stdoutBuf = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const lines = stdoutBuf.split('\n');
          stdoutBuf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line) as {
                type?: string;
                status?: string;
                key?: string;
              };
              if (ev.type === 'result' && ev.status === 'ok' && ev.key) {
                nativeOkKeys.add(ev.key);
              }
            } catch {
              // Ignore non-JSON lines if any.
            }
          }
        });
        return child;
      }) as SessionPromptTimeScanSpawn);

      const rustRes = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { sortBy: 'lastUserPromptAt', size: 20 },
        { runtimeBaseDir },
      );

      expect(rustRes.sessions.map((s) => s.sessionId)).toEqual([
        fixtures[1]!.sid,
        fixtures[2]!.sid,
        fixtures[0]!.sid,
      ]);
      expect(
        rustRes.sessions.map((s) => ({
          id: s.sessionId,
          ts: s.lastUserPromptAt,
        })),
      ).toEqual(
        jsRes.sessions.map((s) => ({
          id: s.sessionId,
          ts: s.lastUserPromptAt,
        })),
      );
      if (hasHelper) {
        expect(spawnCount).toBe(1);
        expect(nativeOkKeys.size).toBe(3);
      }

      // Repeat call after sidecars are written must NOT spawn Rust again.
      resetSessionTranscriptIndexCacheForTest();
      clearPersistedSessionListCacheForTest();
      const repeatRes = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { sortBy: 'lastUserPromptAt', size: 20 },
        { runtimeBaseDir },
      );
      expect(repeatRes.sessions.map((s) => s.sessionId)).toEqual(
        rustRes.sessions.map((s) => s.sessionId),
      );
      if (hasHelper) {
        expect(spawnCount).toBe(1);
      }
    } finally {
      resetSessionPromptTimeScannerCacheForTesting();
      if (prevMinFiles === undefined) {
        delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'];
      } else {
        process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = prevMinFiles;
      }
      if (prevMinBytes === undefined) {
        delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
      } else {
        process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = prevMinBytes;
      }
      if (prevDisable === undefined) {
        delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
      } else {
        process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = prevDisable;
      }
    }
  });

  it.each(['exit-1-mid-stream', 'malformed-frame-mid-stream'] as const)(
    'falls back to JS and preserves page order when native batch fails mid-page (%s)',
    async (failureMode) => {
      if (!resolveSessionScanner()) return;
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fs.mkdir(chats, { recursive: true });
      const fixtures = [
        {
          sid: '00000000-0000-4000-8000-000000000971',
          ts: '2026-06-02T01:00:00.000Z',
          mtime: new Date('2026-06-02T05:00:00.000Z'),
        },
        {
          sid: '00000000-0000-4000-8000-000000000972',
          ts: '2026-06-02T03:00:00.000Z',
          mtime: new Date('2026-06-02T04:00:00.000Z'),
        },
        {
          sid: '00000000-0000-4000-8000-000000000973',
          ts: '2026-06-02T02:00:00.000Z',
          mtime: new Date('2026-06-02T06:00:00.000Z'),
        },
      ];
      const fileContents = new Map<string, string>();
      for (const f of fixtures) {
        const fp = path.join(chats, `${f.sid}.jsonl`);
        const content = `${JSON.stringify({
          uuid: `u-${f.sid}`,
          parentUuid: null,
          sessionId: f.sid,
          timestamp: f.ts,
          type: 'user',
          message: { role: 'user', parts: [{ text: `Prompt ${f.sid}` }] },
          cwd: workspaceCwd,
        })}\n`;
        fileContents.set(fp, content);
        await fs.writeFile(fp, content);
        await fs.utimes(fp, f.mtime, f.mtime);
      }

      const bridge = {
        listWorkspaceSessions: vi.fn(() => []),
      } as unknown as AcpSessionBridge;

      const prevMinFiles = process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'];
      const prevMinBytes = process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
      const prevDisable = process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
      let spawnCount = 0;
      let killedMidStream = false;
      try {
        delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
        process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = '2';
        process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = '0';
        resetSessionTranscriptIndexCacheForTest();
        clearPersistedSessionListCacheForTest();
        resetSessionPromptTimeScannerCacheForTesting();

        setSessionPromptTimeScanSpawnForTesting((() => {
          spawnCount += 1;
          const child = new EventEmitter() as EventEmitter & {
            stdin: PassThrough;
            stdout: PassThrough;
            kill: ReturnType<typeof vi.fn>;
          };
          child.stdin = new PassThrough();
          child.stdout = new PassThrough();
          child.kill = vi.fn(() => {
            killedMidStream = true;
            return true;
          });
          let stdinText = '';
          child.stdin.on('data', (chunk: Buffer) => {
            stdinText += chunk.toString('utf8');
          });
          child.stdin.on('end', () => {
            const firstReqLine = stdinText
              .split('\n')
              .map((l) => l.trim())
              .find((l) => l.length > 0);
            const firstReq = JSON.parse(firstReqLine!) as {
              key: string;
              expectedSessionId: string;
            };
            const firstContent = fileContents.get(firstReq.key)!;
            const firstFixture = fixtures.find(
              (f) => f.sid === firstReq.expectedSessionId,
            )!;
            child.stdout.write('{"version":1,"type":"header"}\n');
            child.stdout.write(
              `${JSON.stringify({
                type: 'result',
                key: firstReq.key,
                status: 'ok',
                lastUserPromptAt: firstFixture.ts,
                leafUuid: `u-${firstFixture.sid}`,
                firstRecordOwner: {
                  sessionId: firstFixture.sid,
                  cwd: workspaceCwd,
                },
                prefixSha256: crypto
                  .createHash('sha256')
                  .update(firstContent)
                  .digest('hex'),
                prefixUuidBloom: buildPromptUuidBloom(
                  [`u-${firstFixture.sid}`],
                  1,
                ),
                estimatedBytes: 1024,
              })}\n`,
            );
            if (failureMode === 'malformed-frame-mid-stream') {
              child.stdout.end('{malformed-json\n');
              queueMicrotask(() => child.emit('close', 0, null));
            } else {
              child.stdout.end();
              queueMicrotask(() => child.emit('close', 1, null));
            }
          });
          return child;
        }) as unknown as SessionPromptTimeScanSpawn);

        const res = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { sortBy: 'lastUserPromptAt', size: 20 },
          { runtimeBaseDir, allowSidecarWrite: false },
        );

        expect(res.sessions.map((s) => s.sessionId)).toEqual([
          fixtures[1]!.sid,
          fixtures[2]!.sid,
          fixtures[0]!.sid,
        ]);
        expect(res.sessions.map((s) => s.lastUserPromptAt)).toEqual([
          fixtures[1]!.ts,
          fixtures[2]!.ts,
          fixtures[0]!.ts,
        ]);
        // Failed batched sessions must fall back straight to JS via wasIncluded
        // without spawning replacement single-file helpers or retiring the binary.
        expect(spawnCount).toBe(1);
        expect(killedMidStream).toBe(
          failureMode === 'malformed-frame-mid-stream',
        );
        expect(hasRustPromptTimeScanHelper()).toBe(true);
      } finally {
        resetSessionPromptTimeScannerCacheForTesting();
        if (prevMinFiles === undefined) {
          delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'];
        } else {
          process.env['QWEN_PROMPT_TIME_SCAN_MIN_FILES'] = prevMinFiles;
        }
        if (prevMinBytes === undefined) {
          delete process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'];
        } else {
          process.env['QWEN_PROMPT_TIME_SCAN_MIN_BYTES'] = prevMinBytes;
        }
        if (prevDisable === undefined) {
          delete process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'];
        } else {
          process.env['QWEN_DISABLE_RUST_PROMPT_TIME_SCAN'] = prevDisable;
        }
      }
    },
  );
});

describe('detached background-shell enrichment (#17819)', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-detached-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    detachedHarness.inspector = undefined;
    resetDetachedWorkProbeCache();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const sessionIdFor = (index: number) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

  async function persistSession(sessionId: string): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${sessionId}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
  }

  async function writeShellSidecar(
    sessionId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    // Mirrors projectTempDirFor, pinned to this test's runtime root: the
    // helper runs OUTSIDE the resolved-runtime scope the list call uses.
    const shellDir = path.join(
      runtimeBaseDir,
      'tmp',
      getProjectHash(workspaceCwd),
      'background-shells',
      sessionId,
    );
    await fs.mkdir(shellDir, { recursive: true });
    await fs.writeFile(
      path.join(shellDir, 'shell-bg_01.status'),
      JSON.stringify(payload),
    );
  }

  // A factory, not a constant: describe-level evaluation would read
  // workspaceCwd before beforeEach assigns it.
  const runningSidecar = () => ({
    id: 'bg_01',
    status: 'running',
    command: 'npm run dev',
    cwd: workspaceCwd,
    pid: 4321,
    startTime: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  });

  it('marks a persisted-only session whose shell pid is alive', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBe('running');
  });

  it('does not report a shell started by the live session as detached', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, {
      ...runningSidecar(),
      startTime: '2026-01-02T00:00:01.000Z',
    });
    detachedHarness.inspector = () => 'alive-verified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => [
        {
          sessionId,
          workspaceCwd,
          createdAt: '2026-01-02T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          hasRunningBackgroundTasks: true,
        } as BridgeSessionSummary,
      ]),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBeUndefined();
    expect(row?.hasRunningBackgroundTasks).toBe(true);
  });

  it.each([undefined, 'organized'] as const)(
    'keeps an older shell observable across new live tasks (view %s)',
    async (view) => {
      const sessionId = sessionIdFor(1);
      await persistSession(sessionId);
      await writeShellSidecar(sessionId, runningSidecar());
      detachedHarness.inspector = () => 'alive-verified';
      let hasRunningBackgroundTasks = true;
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          {
            sessionId,
            workspaceCwd,
            createdAt: '2026-01-02T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            hasRunningBackgroundTasks,
          } as BridgeSessionSummary,
        ]),
      } as unknown as AcpSessionBridge;

      const list = () =>
        listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view },
          { runtimeBaseDir },
        );
      expect(
        (await list()).sessions.find((s) => s.sessionId === sessionId),
      ).toMatchObject({
        detachedBackgroundWork: 'running',
        hasRunningBackgroundTasks: true,
      });

      hasRunningBackgroundTasks = false;
      expect(
        (await list()).sessions.find((s) => s.sessionId === sessionId),
      ).toMatchObject({
        detachedBackgroundWork: 'running',
        hasRunningBackgroundTasks: false,
      });

      resetDetachedWorkProbeCache();
      detachedHarness.inspector = () => 'dead';
      expect(
        (await list()).sessions.find((s) => s.sessionId === sessionId)
          ?.detachedBackgroundWork,
      ).toBeUndefined();
    },
  );

  it('stays silent when every running pid is provably dead', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'dead';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBeUndefined();
  });

  it('projects the unknown grade for an unverifiable pid', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-unverified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBe('unknown');
  });

  it('enriches the organized view page as well', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', group: 'all' },
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBe('running');
  });

  it('enriches a search hit with the detached verdict', async () => {
    // Search hits fall back to the captured summary at delete-confirm time,
    // so an unenriched hit lets an orphaned shell stay invisible to the
    // delete guard (R1-8).
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';

    const onHit = vi.fn();
    const result = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'stored prompt',
      { onHit },
      { runtimeBaseDir, liveRows: [] },
    );

    const hit = result.results.find((r) => r.session.sessionId === sessionId);
    expect(hit?.session.detachedBackgroundWork).toBe('running');
    expect(onHit).toHaveBeenCalledExactlyOnceWith(hit);
  });

  it('scopes the search-path probe by the supplied live rows', async () => {
    // A shell started by the live session is registry-owned: without the
    // liveSince cutoff the probe would report its own shells as detached.
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, {
      ...runningSidecar(),
      startTime: '2026-01-02T00:00:01.000Z',
    });
    detachedHarness.inspector = () => 'alive-verified';

    const result = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'stored prompt',
      {},
      {
        runtimeBaseDir,
        liveRows: [
          {
            sessionId,
            workspaceCwd,
            createdAt: '2026-01-02T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            hasRunningBackgroundTasks: true,
          } as BridgeSessionSummary,
        ],
      },
    );

    const hit = result.results.find((r) => r.session.sessionId === sessionId);
    expect(hit?.session.detachedBackgroundWork).toBeUndefined();
  });
});
