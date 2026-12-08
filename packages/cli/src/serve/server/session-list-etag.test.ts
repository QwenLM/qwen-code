/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionOrganizationService,
  SessionService,
  Storage,
  createWorktreeSessionMarkerExclusive,
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { createServeApp } from '../server.js';
import { PersistedSessionListCache } from './persisted-session-list-cache.js';
import {
  clearPersistedSessionListCacheForTest,
  getPersistedSessionListCacheVersions,
} from './session-list.js';
import {
  clearSessionListEtagCache,
  matchesIfNoneMatch,
  resolveUsePersistedForSessionList,
} from './session-list-etag.js';

describe('matchesIfNoneMatch', () => {
  it('supports weak comparison, wildcards, and comma-separated lists including quoted commas', () => {
    const etag = 'W/"sl-abcdef0123456789abcdef01"';
    expect(matchesIfNoneMatch(undefined, etag)).toBe(false);
    expect(matchesIfNoneMatch('', etag)).toBe(false);
    expect(matchesIfNoneMatch('*', etag)).toBe(true);
    expect(matchesIfNoneMatch(etag, etag)).toBe(true);
    expect(matchesIfNoneMatch('"sl-abcdef0123456789abcdef01"', etag)).toBe(
      true,
    );
    expect(
      matchesIfNoneMatch(
        '"other,with,comma", W/"sl-abcdef0123456789abcdef01"',
        etag,
      ),
    ).toBe(true);
    expect(matchesIfNoneMatch('"sl-000000000000000000000000"', etag)).toBe(
      false,
    );
    // RFC 9110 §8.8.3: whitespace after W/ is malformed, and a quoted `,*,` is not a wildcard.
    expect(matchesIfNoneMatch('W/ "sl-abcdef0123456789abcdef01"', etag)).toBe(
      false,
    );
    expect(matchesIfNoneMatch('"a,*,b"', etag)).toBe(false);
  });
});

describe('session list ETag & pre-scan 304 short-circuit (issue #19442)', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;
  let chatsDir: string;
  let liveSessions: BridgeSessionSummary[];
  let bridge: AcpSessionBridge;

  const sessionA = '550e8400-e29b-41d4-a716-446655440501';
  const sessionB = '550e8400-e29b-41d4-a716-446655440502';

  async function writeTranscript(
    sessionId: string,
    text: string,
    timestamp = '2026-06-01T00:00:00.000Z',
  ): Promise<void> {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-u1`,
        parentUuid: null,
        sessionId,
        timestamp,
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      })}\n`,
    );
  }

  function makeApp(extraDeps?: { trusted?: boolean }) {
    const port = 43210;
    const token = 'etag-test-token';
    const app = createServeApp(
      {
        port,
        hostname: '127.0.0.1',
        workspace: workspaceCwd,
        token,
        mode: 'http-bridge',
      },
      undefined,
      {
        bridge,
        boundWorkspace: workspaceCwd,
        primaryWorkspaceTrusted: extraDeps?.trusted ?? true,
      },
    );
    const get = (url: string) =>
      request(app)
        .get(url)
        .set('Host', `127.0.0.1:${port}`)
        .set('Authorization', `Bearer ${token}`);
    return { app, get };
  }

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'session-list-etag-'));
    workspaceCwd = path.join(tmpRoot, 'workspace');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
    chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    liveSessions = [];
    bridge = {
      listWorkspaceSessions: vi.fn(() => liveSessions),
      getSessionCatalogVersion: vi.fn(() => ({
        generation: 1,
        revision: 0,
      })),
      getSessionSummary: vi.fn((id: string) => {
        const hit = liveSessions.find((s) => s.sessionId === id);
        if (!hit) {
          throw new SessionNotFoundError(id);
        }
        return hit;
      }),
    } as unknown as AcpSessionBridge;
  });

  afterEach(async () => {
    clearPersistedSessionListCacheForTest();
    clearSessionListEtagCache();
    delete process.env['QWEN_RUNTIME_DIR'];
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('accepts recency sorting and invalidates conditional responses on a new live turn', async () => {
    await writeTranscript(sessionA, 'older', '2026-06-01T00:01:00.000Z');
    await writeTranscript(sessionB, 'newer', '2026-06-01T00:02:00.000Z');
    liveSessions = [
      {
        sessionId: sessionA,
        workspaceCwd,
        createdAt: '2026-06-01T00:01:00.000Z',
        updatedAt: '2026-06-01T00:10:00.000Z',
        recencyAt: '2026-06-01T00:01:00.000Z',
        clientCount: 1,
        hasActivePrompt: false,
      },
    ];
    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?sortBy=recencyAt&size=20`;
    const initial = await get(url).expect(200);
    expect(
      initial.body.sessions.map((row: BridgeSessionSummary) => row.sessionId),
    ).toEqual([sessionB, sessionA]);
    liveSessions[0]!.recencyAt = '2026-06-01T00:20:00.000Z';
    const updated = await get(url)
      .set('If-None-Match', initial.headers['etag'])
      .expect(200);
    expect(
      updated.body.sessions.map((row: BridgeSessionSummary) => row.sessionId),
    ).toEqual([sessionA, sessionB]);
    expect(updated.body.sessions[0].recencyAt).toBe(liveSessions[0]!.recencyAt);
    const snapshot = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions/live-state`,
    ).expect(200);
    expect(snapshot.body.sessions[0].recencyAt).toBe(
      liveSessions[0]!.recencyAt,
    );
  });

  it('short-circuits 304 without scanning disk, preserves weak ETag under gzip, and invalidates on live, org, sidecar, or file mutations', async () => {
    await writeTranscript(
      sessionA,
      'first session '.repeat(80),
      '2026-06-01T00:01:00.000Z',
    );
    await writeTranscript(
      sessionB,
      'second session '.repeat(80),
      '2026-06-01T00:02:00.000Z',
    );

    const { get } = makeApp();
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const promptSpy = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');

    // Wait past the 50ms coarse FS clock window after creating fixtures so the
    // cached directory stat settles before measuring the 304 fast path.
    await new Promise((r) => setTimeout(r, 80));

    // 1. Initial gzip response emits a weak ETag alongside gzip encoding.
    const initial = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('Accept-Encoding', 'gzip')
      .expect(200);
    const etag = initial.headers['etag'];
    expect(typeof etag).toBe('string');
    expect(etag).toMatch(/^W\/"sl-[0-9a-f]{24}"$/);
    expect(initial.headers['content-encoding']).toBe('gzip');
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Wait past the 50ms coarse window from scan installation; the first 304
    // reconciles chats/ mtime after initial lazily persisted .prompt-time.json,
    // and once settled the next conditional request must hit the pre-scan 304
    // short-circuit without entering PersistedSessionListCache.lookup at all.
    await new Promise((r) => setTimeout(r, 80));
    await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag as string)
      .expect(304);
    await new Promise((r) => setTimeout(r, 80));
    listSpy.mockClear();
    promptSpy.mockClear();
    lookupSpy.mockClear();

    // 2. Conditional request hits the pre-scan 304 short-circuit without even
    // entering PersistedSessionListCache.lookup, listSessions, or getLastUserPromptAt.
    const notModified = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', etag as string)
      .expect(304);
    expect(notModified.headers['etag']).toBe(etag);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();

    // 3. Volatile live state change (no catalogVersion bump) invalidates fast 304 -> 200.
    liveSessions = [
      {
        sessionId: sessionA,
        workspaceCwd,
        createdAt: '2026-06-01T00:01:00.000Z',
        updatedAt: '2026-06-01T00:05:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
      },
    ];
    const afterLive = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etag as string)
      .expect(200);
    const etagAfterLive = afterLive.headers['etag'] as string;
    expect(etagAfterLive).not.toBe(etag);
    expect(
      afterLive.body.sessions.find(
        (s: BridgeSessionSummary) => s.sessionId === sessionA,
      )?.hasActivePrompt,
    ).toBe(true);

    // Confirm etagAfterLive is memoized on the pre-scan 304 path before mutating
    // ONLY session-organization.json (chats/ and liveSessions stay untouched).
    lookupSpy.mockClear();
    await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterLive)
      .expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // 4. Organization store change (pin) invalidates fast 304 -> 200 via orgStamp.
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        sessionB,
        { isPinned: true },
      ),
    );
    const afterPin = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterLive)
      .expect(200);
    const etagAfterPin = afterPin.headers['etag'] as string;
    expect(etagAfterPin).not.toBe(etagAfterLive);
    expect(afterPin.body.sessions[0]?.sessionId).toBe(sessionB);

    // 5. Row sidecar update (.artifacts.json) invalidates fast 304 -> 200 without rescanning transcripts.
    const isDarwin = process.platform === 'darwin';
    const artifactSidecar = sessionArtifactSummarySidecarPath(
      chatsDir,
      sessionB,
    );
    expect(writeSessionArtifactSummarySidecar(artifactSidecar, 4)).toBe(true);
    let etagAfterSidecar = '';
    if (isDarwin) {
      await vi.waitFor(
        async () => {
          const afterSidecar = await get(
            `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
          )
            .set('If-None-Match', etagAfterPin)
            .expect(200);
          expect(afterSidecar.headers['etag']).not.toBe(etagAfterPin);
          expect(afterSidecar.body.sessions[0]?.artifactCount).toBe(4);
          etagAfterSidecar = afterSidecar.headers['etag'] as string;
        },
        { timeout: 4_500 },
      );
    } else {
      await new Promise((r) => setTimeout(r, 80));
      const afterSidecar = await get(
        `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
      )
        .set('If-None-Match', etagAfterPin)
        .expect(200);
      expect(afterSidecar.headers['etag']).not.toBe(etagAfterPin);
      expect(afterSidecar.body.sessions[0]?.artifactCount).toBe(4);
      expect(listSpy).not.toHaveBeenCalled();
      etagAfterSidecar = afterSidecar.headers['etag'] as string;
    }

    // 6. Transcript append on disk invalidates fast 304 -> 200 via incremental refresh (still 0 full rescans on watched platforms).
    await fs.appendFile(
      path.join(chatsDir, `${sessionB}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionB}-title`,
        parentUuid: `${sessionB}-u1`,
        sessionId: sessionB,
        timestamp: '2026-06-01T00:09:00.000Z',
        type: 'system',
        subtype: 'custom_title',
        customTitle: 'Updated Incremental Title',
        titleSource: 'manual',
        cwd: workspaceCwd,
      })}\n`,
    );
    let etagAfterAppend = '';
    if (isDarwin) {
      await vi.waitFor(
        async () => {
          const afterAppend = await get(
            `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
          )
            .set('If-None-Match', etagAfterSidecar)
            .expect(200);
          expect(afterAppend.body.sessions[0]?.displayName).toBe(
            'Updated Incremental Title',
          );
          etagAfterAppend = afterAppend.headers['etag'] as string;
        },
        { timeout: 4_500 },
      );
    } else {
      await new Promise((r) => setTimeout(r, 80));
      const afterAppend = await get(
        `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
      )
        .set('If-None-Match', etagAfterSidecar)
        .expect(200);
      expect(afterAppend.body.sessions[0]?.displayName).toBe(
        'Updated Incremental Title',
      );
      expect(listSpy).not.toHaveBeenCalled();
      etagAfterAppend = afterAppend.headers['etag'] as string;
    }

    // 7. After an incremental refresh whose prompt-time sidecar atomically
    // updated chats/ mtime, wait past the 50ms coarse clock window so the
    // first conditional request reconciles the dir mtime with zero full scans
    // (304); once settled, subsequent conditional requests hit the zero-scan,
    // zero-prompt fast 304 short-circuit.
    await new Promise((r) => setTimeout(r, 80));
    listSpy.mockClear();
    const reconcile304 = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterAppend)
      .expect(304);
    expect(reconcile304.headers['etag']).toBe(etagAfterAppend);
    expect(listSpy).not.toHaveBeenCalled();

    await new Promise((r) => setTimeout(r, 80));
    promptSpy.mockClear();
    lookupSpy.mockClear();
    const fastAfterAppend = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterAppend)
      .expect(304);
    expect(fastAfterAppend.headers['etag']).toBe(etagAfterAppend);
    expect(lookupSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
    expect(promptSpy).not.toHaveBeenCalled();
  });

  it('invalidates memoized fast 304 when an existing .ledger.jsonl sidecar is appended in place without changing chats/ mtime', async () => {
    await writeTranscript(
      sessionA,
      'ledger session',
      '2026-06-01T00:01:00.000Z',
    );
    const ledgerPath = path.join(chatsDir, `${sessionA}.ledger.jsonl`);
    await fs.writeFile(
      ledgerPath,
      [
        JSON.stringify({ v: 1, promptId: 'p1', state: 'in_flight', at: 1 }),
        JSON.stringify({ v: 1, promptId: 'p1', terminal: 'completed', at: 2 }),
      ].join('\n') + '\n',
    );

    const { get } = makeApp();
    const listSpy = vi.spyOn(SessionService.prototype, 'listSessions');
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

    await new Promise((r) => setTimeout(r, 80));
    const initial = await get(url).expect(200);
    expect(initial.body.sessions[0]?.needsContinuation).toBeUndefined();
    const etag = initial.headers['etag'] as string;
    expect(listSpy).toHaveBeenCalledTimes(1);

    // Wait past coarse clock window and confirm fast 304 short-circuits lookup.
    // (If initial lazily wrote .prompt-time.json, one 304 reconciles dir mtime.)
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    listSpy.mockClear();
    lookupSpy.mockClear();
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // Append in place to the existing .ledger.jsonl: chats/ directory mtime does
    // not change, so only sidecarVersion guards against serving a stale 304.
    const dirStatBefore = await fs.stat(chatsDir);
    await fs.appendFile(
      ledgerPath,
      `${JSON.stringify({ v: 1, promptId: 'p2', state: 'in_flight', at: 3 })}\n`,
    );
    const dirStatAfter = await fs.stat(chatsDir);
    expect(dirStatAfter.mtimeMs).toBe(dirStatBefore.mtimeMs);

    if (process.platform === 'darwin') {
      await vi.waitFor(
        async () => {
          const afterLedgerAppend = await get(url)
            .set('If-None-Match', etag)
            .expect(200);
          expect(afterLedgerAppend.headers['etag']).not.toBe(etag);
          expect(afterLedgerAppend.body.sessions[0]?.needsContinuation).toBe(
            true,
          );
        },
        { timeout: 4_500 },
      );
    } else {
      await new Promise((r) => setTimeout(r, 80));
      const afterLedgerAppend = await get(url)
        .set('If-None-Match', etag)
        .expect(200);
      expect(afterLedgerAppend.headers['etag']).not.toBe(etag);
      expect(afterLedgerAppend.body.sessions[0]?.needsContinuation).toBe(true);
      expect(listSpy).not.toHaveBeenCalled();
    }
  });

  it('does not bypass workspace trust checks when a conditional If-None-Match header matches a cached ETag', async () => {
    await writeTranscript(sessionA, 'trust boundary test');
    const trusted = makeApp({ trusted: true });
    await new Promise((r) => setTimeout(r, 80));
    const warm = await trusted
      .get(`/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`)
      .expect(200);
    await new Promise((r) => setTimeout(r, 80));

    const untrusted = makeApp({ trusted: false });
    const res = await untrusted
      .get(`/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?size=20`)
      .set('If-None-Match', warm.headers['etag'] as string)
      .expect(403);
    expect(res.body.code).toBe('untrusted_workspace');
  });

  it('keeps contentVersion unchanged and serves 304 after appends to a hidden subagent transcript (R1-10)', async () => {
    const subagentId = '550e8400-e29b-41d4-a716-446655440999';
    await writeTranscript(sessionA, 'visible session');
    await fs.writeFile(
      path.join(chatsDir, `${subagentId}.jsonl`),
      [
        JSON.stringify({
          uuid: `${subagentId}-u1`,
          parentUuid: null,
          sessionId: subagentId,
          timestamp: '2026-06-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hidden subagent' }] },
          cwd: workspaceCwd,
        }),
        JSON.stringify({
          uuid: `${subagentId}-src`,
          parentUuid: `${subagentId}-u1`,
          sessionId: subagentId,
          timestamp: '2026-06-01T00:00:01.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'agent' },
          cwd: workspaceCwd,
        }),
      ].join('\n') + '\n',
    );

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    await new Promise((r) => setTimeout(r, 80));
    const initial = await get(url).expect(200);
    const etag = initial.headers['etag'] as string;

    // Settle after initial prompt-time sidecar write.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const scope = {
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active' as const,
    };
    const versionBefore =
      getPersistedSessionListCacheVersions(scope)?.contentVersion;
    expect(versionBefore).toBeDefined();

    // Append to the hidden subagent transcript (in-place, no visible change).
    await fs.appendFile(
      path.join(chatsDir, `${subagentId}.jsonl`),
      `${JSON.stringify({
        uuid: `${subagentId}-a1`,
        parentUuid: `${subagentId}-src`,
        sessionId: subagentId,
        timestamp: '2026-06-01T00:02:00.000Z',
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'subagent chunk' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 80));

    const afterSubagent = await get(url).set('If-None-Match', etag).expect(304);
    expect(afterSubagent.headers['etag']).toBe(etag);
    expect(getPersistedSessionListCacheVersions(scope)?.contentVersion).toBe(
      versionBefore,
    );
  });

  it('invalidates memoized fast 304 when a worktree checkout marker outside chats/ is removed or rewritten (R1-14)', async () => {
    await writeTranscript(sessionA, 'worktree session');
    const worktreeDir = path.join(
      workspaceCwd,
      '.qwen',
      'worktrees',
      'etag-task',
    );
    await fs.mkdir(worktreeDir, { recursive: true });
    await createWorktreeSessionMarkerExclusive(worktreeDir, sessionA);
    await writeWorktreeSession(
      path.join(chatsDir, `${sessionA}.worktree.json`),
      {
        slug: 'etag-task',
        worktreePath: worktreeDir,
        worktreeBranch: 'worktree-etag-task',
        originalCwd: workspaceCwd,
        workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc1234',
      },
    );

    const { get } = makeApp();
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

    await new Promise((r) => setTimeout(r, 80));
    const initial = await get(url).expect(200);
    expect(initial.body.sessions[0]?.worktree?.path).toBe(worktreeDir);
    const etag = initial.headers['etag'] as string;

    // Reconcile lazy prompt-time sidecar write, then confirm pre-scan fast 304.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));
    lookupSpy.mockClear();
    await get(url).set('If-None-Match', etag).expect(304);
    expect(lookupSpy).not.toHaveBeenCalled();

    // Remove the worktree checkout directory outside chats/ (chats/ stays untouched).
    await fs.rm(worktreeDir, { recursive: true, force: true });

    const afterRemove = await get(url).set('If-None-Match', etag).expect(200);
    expect(afterRemove.headers['etag']).not.toBe(etag);
    expect(afterRemove.body.sessions[0]?.worktree).toBeUndefined();
  });

  it('refuses to bind a cold-start response ETag to a newer snapshot installed before recording completes (R2-2)', async () => {
    await writeTranscript(
      sessionA,
      'initial prompt text',
      '2026-06-01T00:01:00.000Z',
    );
    await fs.writeFile(
      path.join(chatsDir, `${sessionA}.title.json`),
      JSON.stringify({
        version: 1,
        displayName: 'Initial Title',
        source: 'manual',
        updatedAt: '2026-06-01T00:01:00.000Z',
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;

    let reachedPromptEnrich!: () => void;
    const promptEnrichStarted = new Promise<void>((resolve) => {
      reachedPromptEnrich = resolve;
    });
    let releaseRequestA!: () => void;
    const requestAGate = new Promise<void>((resolve) => {
      releaseRequestA = resolve;
    });

    const origGetLastUserPromptAt =
      SessionService.prototype.getLastUserPromptAt;
    let promptCalls = 0;
    const promptSpy = vi
      .spyOn(SessionService.prototype, 'getLastUserPromptAt')
      .mockImplementation(async function (this: SessionService, ...args) {
        promptCalls += 1;
        if (promptCalls === 1) {
          reachedPromptEnrich();
          await requestAGate;
        }
        return origGetLastUserPromptAt.apply(this, args);
      });

    try {
      // Request A starts on a completely cold cache (versionsBefore would be
      // undefined), installs snapshot S1 ("Initial Title"), and pauses during
      // prompt-time enrichment before recordSessionListResponseEtag runs.
      const requestAPromise = Promise.resolve().then(() =>
        get(url).expect(200),
      );
      await promptEnrichStarted;

      // While Request A is paused, atomically update the title sidecar so
      // chats/ mtime advances on every platform and Request B refreshes the
      // cache to a newer snapshot S2 ("Concurrently Updated Title").
      await new Promise((r) => setTimeout(r, 80));
      const tmpTitle = path.join(chatsDir, `${sessionA}.title.json.tmp`);
      await fs.writeFile(
        tmpTitle,
        JSON.stringify({
          version: 1,
          displayName: 'Concurrently Updated Title',
          source: 'manual',
          updatedAt: '2026-06-01T00:05:00.000Z',
        }),
      );
      await fs.rename(tmpTitle, path.join(chatsDir, `${sessionA}.title.json`));
      await new Promise((r) => setTimeout(r, 80));

      const requestB = await get(url).expect(200);
      expect(requestB.body.sessions[0]?.displayName).toBe(
        'Concurrently Updated Title',
      );
      const etagB = requestB.headers['etag'] as string;

      // Let chats/ settle past the 50ms coarse clock window and reconcile any
      // lazy .prompt-time.json write from Request B so fast 304 is genuinely
      // armed for S2 before Request A resumes (otherwise a stale dir mtime
      // would mask an accidental etagA overwrite on followUp).
      await new Promise((r) => setTimeout(r, 80));
      await get(url).set('If-None-Match', etagB).expect(304);
      await new Promise((r) => setTimeout(r, 80));

      // Resume Request A: it finishes serializing the older snapshot S1 and
      // attempts to record etagA. It must NOT overwrite fastEtagEntries with
      // etagA bound to S2's newer contentVersion.
      releaseRequestA();
      const requestA = await requestAPromise;
      expect(requestA.body.sessions[0]?.displayName).toBe('Initial Title');
      const etagA = requestA.headers['etag'] as string;
      expect(etagA).not.toBe(etagB);

      // Sending If-None-Match: etagA must return 200 with the newer title,
      // never a stale 304; and S2's memoized etagB remains intact.
      const followUp = await get(url).set('If-None-Match', etagA).expect(200);
      expect(followUp.body.sessions[0]?.displayName).toBe(
        'Concurrently Updated Title',
      );
      expect(followUp.headers['etag']).toBe(etagB);
    } finally {
      releaseRequestA();
      promptSpy.mockRestore();
    }
  });

  it('isolates fast-path ETag entries across size, sortBy, view, and archiveState query options', async () => {
    await writeTranscript(sessionA, 'alpha', '2026-06-01T00:01:00.000Z');
    await writeTranscript(sessionB, 'beta', '2026-06-01T00:02:00.000Z');
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const base = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`;

    const defaultPage = await get(`${base}?size=20`).expect(200);
    const defaultEtag = defaultPage.headers['etag'] as string;

    // Settle fast ETag entry for `?size=20`.
    await new Promise((r) => setTimeout(r, 80));
    await get(`${base}?size=20`).set('If-None-Match', defaultEtag).expect(304);

    // Distinct query parameters must never hit the `?size=20` fast 304 entry.
    const size1 = await get(`${base}?size=1`)
      .set('If-None-Match', defaultEtag)
      .expect(200);
    expect(size1.body.sessions).toHaveLength(1);
    expect(size1.headers['etag']).not.toBe(defaultEtag);

    const archived = await get(`${base}?archiveState=archived&size=20`)
      .set('If-None-Match', defaultEtag)
      .expect(200);
    expect(archived.body.sessions).toHaveLength(0);
    expect(archived.headers['etag']).not.toBe(defaultEtag);

    const organized = await get(`${base}?view=organized&size=20`)
      .set('If-None-Match', defaultEtag)
      .expect(200);
    expect(organized.body.sessions).toHaveLength(2);

    const sorted = await get(
      `${base}?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', defaultEtag)
      .expect(200);
    expect(sorted.body.sessions).toHaveLength(2);
  });

  it('expires memoized fast 304 entries after UNWATCHED_ETAG_MAX_AGE_MS when no healthy watcher is active', async () => {
    await writeTranscript(sessionA, 'unwatched ttl test');
    await new Promise((r) => setTimeout(r, 80));

    const { get } = makeApp();
    const url = `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&size=20`;
    const initial = await get(url).expect(200);
    const etag = initial.headers['etag'] as string;

    // Reconcile initial lazy prompt-time write so fastEtagEntries is populated.
    await new Promise((r) => setTimeout(r, 80));
    await get(url).set('If-None-Match', etag).expect(304);
    await new Promise((r) => setTimeout(r, 80));

    const versions = getPersistedSessionListCacheVersions({
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'active',
    });
    expect(versions).toBeDefined();

    // Simulate an unwatched slot (e.g. darwin or watcher fallback) via
    // peekFreshVersion while keeping Date.now controllable.
    const lookupSpy = vi.spyOn(PersistedSessionListCache.prototype, 'lookup');
    const peekSpy = vi
      .spyOn(PersistedSessionListCache.prototype, 'peekFreshVersion')
      .mockResolvedValue({
        contentVersion: versions!.contentVersion,
        sidecarVersion: versions!.sidecarVersion,
        hasHealthyWatcher: false,
        recordedAt: versions!.recordedAt,
      });
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow + 500);

    try {
      // Within 2,000 ms unwatched window -> pre-scan fast 304 skips lookup.
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag).expect(304);
      expect(lookupSpy).not.toHaveBeenCalled();

      // Once >= 2,000 ms has elapsed -> unwatched fast 304 expires and falls
      // back to PersistedSessionListCache.lookup.
      nowSpy.mockReturnValue(baseNow + 2_500);
      lookupSpy.mockClear();
      await get(url).set('If-None-Match', etag).expect(304);
      expect(lookupSpy).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      peekSpy.mockRestore();
      lookupSpy.mockRestore();
    }
  });
});

describe('resolveUsePersistedForSessionList', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    tmpRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'resolve-use-persisted-'),
    );
    workspaceCwd = path.join(tmpRoot, 'workspace');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    clearPersistedSessionListCacheForTest();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('routes primary, readOnlySecondary, persisted filters, cursors, and live-only guards correctly', async () => {
    const signal = new AbortController().signal;

    // Primary always uses persisted when not liveOnly.
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: true,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: {},
        signal,
      }),
    ).toBe(true);

    // Secondary with no persisted sessions on disk stays on live path.
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: false,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: {},
        signal,
      }),
    ).toBe(false);

    // Secondary with a persisted cursor uses persisted path.
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: false,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: { cursor: '1700000000000|session.jsonl' },
        signal,
      }),
    ).toBe(true);

    // Secondary with a persisted transcript on disk detects active persisted sessions.
    const chatsDir = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chatsDir, { recursive: true });
    const sid = '550e8400-e29b-41d4-a716-446655440777';
    await fs.writeFile(
      path.join(chatsDir, `${sid}.jsonl`),
      `${JSON.stringify({
        uuid: 'u1',
        parentUuid: null,
        sessionId: sid,
        timestamp: '2026-06-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
    clearPersistedSessionListCacheForTest();
    expect(
      await resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: false,
        isPrimary: false,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: {},
        signal,
      }),
    ).toBe(true);

    // liveOnly rejects persisted-only options fail-closed.
    await expect(
      resolveUsePersistedForSessionList({
        readOnlySecondary: false,
        liveOnly: true,
        isPrimary: true,
        workspaceCwd,
        runtimeBaseDir,
        worktreeRoot: undefined,
        options: { view: 'organized' },
        signal,
      }),
    ).rejects.toThrow('session list live path received persisted-only options');
  });
});
