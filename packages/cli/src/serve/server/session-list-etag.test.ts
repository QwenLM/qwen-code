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
    const artifactSidecar = sessionArtifactSummarySidecarPath(
      chatsDir,
      sessionB,
    );
    expect(writeSessionArtifactSummarySidecar(artifactSidecar, 4)).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    const afterSidecar = await get(
      `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions?view=organized&sortBy=lastUserPromptAt&size=20`,
    )
      .set('If-None-Match', etagAfterPin)
      .expect(200);
    expect(afterSidecar.headers['etag']).not.toBe(etagAfterPin);
    expect(afterSidecar.body.sessions[0]?.artifactCount).toBe(4);
    expect(listSpy).not.toHaveBeenCalled();

    // 6. Transcript append on disk invalidates fast 304 -> 200 via incremental refresh (still 0 full rescans).
    const etagAfterSidecar = afterSidecar.headers['etag'] as string;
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

    // 7. After an incremental refresh whose prompt-time sidecar atomically
    // updated chats/ mtime, the first conditional request reconciles the dir
    // mtime with zero full scans (304); once settled past the coarse clock
    // window, subsequent conditional requests hit the zero-scan, zero-prompt
    // fast 304 short-circuit.
    const etagAfterAppend = afterAppend.headers['etag'] as string;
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

    await new Promise((r) => setTimeout(r, 80));
    const afterLedgerAppend = await get(url)
      .set('If-None-Match', etag)
      .expect(200);
    expect(afterLedgerAppend.headers['etag']).not.toBe(etag);
    expect(afterLedgerAppend.body.sessions[0]?.needsContinuation).toBe(true);
    expect(listSpy).not.toHaveBeenCalled();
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
});
