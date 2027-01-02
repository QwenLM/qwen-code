/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { resetSessionTranscriptIndexCacheForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from '@qwen-code/qwen-code-core/services/session-artifact-summary-sidecar.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { BridgeSessionSummary } from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';

type Hits = Awaited<ReturnType<SessionService['searchSessionContent']>>['hits'];

describe('searchWorkspaceSessionsForResponse streaming hits', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-stream-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetSessionTranscriptIndexCacheForTest();
    clearPersistedSessionListCacheForTest();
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

  async function persist(session: BridgeSessionSummary): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${session.sessionId}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${session.sessionId}-user`,
        parentUuid: null,
        sessionId: session.sessionId,
        timestamp: session.createdAt,
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    const time = new Date(session.createdAt);
    await fs.utimes(file, time, time);
  }

  /**
   * Drives the scanner contract directly: each hit is confirmed in turn and the
   * microtask queue is allowed to flush between confirmations, which is exactly
   * the shape a slow native helper produces. `lookupsAt` records how many
   * summary reads had run when each hit reached the caller.
   */
  async function writeArtifactSidecar(
    session: BridgeSessionSummary,
    artifactCount: number,
  ): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    writeSessionArtifactSummarySidecar(
      sessionArtifactSummarySidecarPath(chats, session.sessionId),
      artifactCount,
    );
  }

  /**
   * Drives the scanner contract directly. `confirmedAt` records how many hits
   * the scanner had confirmed when each row reached the caller: 1,2,3 means
   * per-hit streaming rather than one batch at scan end. Each confirmation
   * waits for the previous row to be emitted, so measurement never depends on
   * how long the enrichment IO happens to take.
   */
  async function drive(
    hits: Hits,
    timedOut: boolean,
    streaming: boolean,
    gateEmissions = true,
  ): Promise<{
    emitted: Array<{
      sessionId: string;
      confirmedAt: number;
      session: BridgeSessionSummary;
      matchField?: 'content' | 'title_history';
    }>;
    result: Awaited<ReturnType<typeof searchWorkspaceSessionsForResponse>>;
  }> {
    const emitted: Array<{
      sessionId: string;
      confirmedAt: number;
      session: BridgeSessionSummary;
      matchField?: 'content' | 'title_history';
    }> = [];
    let confirmed = 0;
    let nextGate: Promise<void>;
    let resolveEmission: () => void = () => {};
    const resetGate = () => {
      nextGate = new Promise<void>((resolve) => {
        resolveEmission = resolve;
      });
    };
    resetGate();

    vi.spyOn(
      SessionService.prototype,
      'searchSessionContent',
    ).mockImplementation(async (query, options) => {
      await Promise.resolve(query);
      for (const hit of hits) {
        confirmed += 1;
        const gate = nextGate;
        options?.onHit?.(hit);
        // Wait for THIS hit's emission before confirming the next one. The
        // non-streaming arm has no consumer to resolve the gate; skipping it
        // also demonstrates that streaming alone drives a different shape.
        if (streaming && gateEmissions) await gate;
      }
      return { hits, timedOut };
    });

    const result = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'stored prompt',
      {
        ...(streaming
          ? {
              onHit: (row: {
                session: BridgeSessionSummary;
                snippet: string;
                matchField?: 'content' | 'title_history';
              }) => {
                emitted.push({
                  sessionId: row.session.sessionId,
                  confirmedAt: confirmed,
                  session: row.session,
                  ...(row.matchField ? { matchField: row.matchField } : {}),
                });
                resolveEmission();
                resetGate();
              },
            }
          : {}),
      },
      { runtimeBaseDir },
    );
    return { emitted, result };
  }

  it('emits each enriched hit as it is confirmed instead of one batch at scan end', async () => {
    const rows = [summary(2), summary(1), summary(0)];
    await Promise.all(rows.map(persist));
    const hits: Hits = rows.map((row) => ({
      sessionId: row.sessionId,
      snippet: 'stored prompt',
    }));

    const { emitted, result } = await drive(hits, false, true);

    expect(emitted.map((row) => row.sessionId)).toEqual(
      rows.map((row) => row.sessionId),
    );
    // Load-bearing: the first callback happens when the scanner has confirmed
    // ONE hit, not after all three confirmations. One flush per hit.
    expect(emitted.map((row) => row.confirmedAt)).toEqual([1, 2, 3]);
    expect(result.results.map((row) => row.session.sessionId)).toEqual(
      emitted.map((row) => row.sessionId),
    );
    expect(result.timedOut).toBeUndefined();
  });

  it('returns the same rows when onHit is omitted', async () => {
    const rows = [summary(2), summary(1), summary(0)];
    await Promise.all(rows.map(persist));
    const hits: Hits = rows.map((row) => ({
      sessionId: row.sessionId,
      snippet: 'stored prompt',
    }));

    const streamed = await drive(hits, false, true);
    const batch = await drive(hits, false, false);

    expect(batch.emitted).toEqual([]);
    expect(batch.result.results.map((row) => row.session.sessionId)).toEqual(
      streamed.result.results.map((row) => row.session.sessionId),
    );
    expect(batch.result.results.map((row) => row.snippet)).toEqual(
      streamed.result.results.map((row) => row.snippet),
    );
  });

  it('propagates former-title matchField identically to streamed and batch rows', async () => {
    const row = summary(0);
    await persist(row);
    const hits: Hits = [
      {
        sessionId: row.sessionId,
        snippet: 'former title excerpt',
        matchField: 'title_history',
      },
    ];

    const streamed = await drive(hits, false, true);
    const batch = await drive(hits, false, false);

    expect(streamed.emitted[0]?.matchField).toBe('title_history');
    expect(streamed.result.results[0]?.matchField).toBe('title_history');
    expect(batch.result.results[0]?.matchField).toBe('title_history');
  });

  it('flushes hits the scanner confirmed before a timeout instead of discarding them', async () => {
    const rows = [summary(1), summary(0)];
    await Promise.all(rows.map(persist));
    const hits: Hits = rows.map((row) => ({
      sessionId: row.sessionId,
      snippet: 'stored prompt',
    }));

    const { emitted, result } = await drive(hits, true, true);

    expect(emitted.map((row) => row.sessionId)).toEqual(
      rows.map((row) => row.sessionId),
    );
    expect(result.timedOut).toBe(true);
    expect(result.results).toHaveLength(2);
  });
  it('carries sidecar enrichment into the rows emitted per hit', async () => {
    const row = summary(0);
    await persist(row);
    await writeArtifactSidecar(row, 7);

    const { emitted, result } = await drive(
      [{ sessionId: row.sessionId, snippet: 'stored prompt' }],
      false,
      true,
    );

    // Enrichment writes back to the emitted object before onHit fires, so
    // streaming cannot drop artifact counts / PR badges / recency timestamps.
    expect(emitted[0]?.session.artifactCount).toBe(7);
    expect(result.results[0]?.session.artifactCount).toBe(7);
  });

  it('resolves git runtime roots at most once across per-hit flushes', async () => {
    const rows = [summary(2), summary(1), summary(0)];
    await Promise.all(rows.map(persist));
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    for (const row of rows) {
      await writeWorktreeSession(
        path.join(chats, `${row.sessionId}.worktree.json`),
        {
          slug: `task-${row.sessionId.slice(-2)}`,
          worktreePath: path.join(workspaceCwd, '.missing-wt', row.sessionId),
          worktreeBranch: 'feat/test',
          originalCwd: workspaceCwd,
          workspaceCwd,
          originalBranch: 'main',
          originalHeadCommit: 'source-sha',
          worktreeBase: 'base-sha',
        },
      );
    }
    const repoTopSpy = vi
      .spyOn(GitWorktreeService.prototype, 'getRepoTopLevel')
      .mockResolvedValue(workspaceCwd);

    const { emitted } = await drive(
      rows.map((row) => ({
        sessionId: row.sessionId,
        snippet: 'stored prompt',
      })),
      false,
      true,
    );

    expect(emitted.map((row) => row.confirmedAt)).toEqual([1, 2, 3]);
    expect(repoTopSpy).toHaveBeenCalledTimes(1);
  });
  it('emits a session only once even if the native attempt confirms it twice', async () => {
    const row = summary(0);
    await persist(row);
    const dupes = [
      { sessionId: row.sessionId, snippet: 'stored prompt' },
      { sessionId: row.sessionId, snippet: 'stored prompt' },
    ];

    const { emitted, result } = await drive(dupes, false, true, false);

    expect(emitted).toHaveLength(1);
    expect(result.results).toHaveLength(1);
  });
});
