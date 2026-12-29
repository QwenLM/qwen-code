/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeHarnessPath } from '@qwen-code/acp-protocol/transcript/index.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { clearChatsDirIndexCacheForTesting } from '@qwen-code/qwen-code-core/services/session-dir-index-cache.js';
import { resetSessionTranscriptIndexCacheForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  archiveDaemonSessions,
  assertSessionArchived,
  deleteDaemonSessions,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from './session-archive.js';
import {
  clearPersistedSessionListCacheForTest,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
  peekFreshPersistedSessionListVersions,
  reconcileWorkspaceSessionListCache,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';

function writeHarnessTranscript(
  dir: string,
  sessionId: string,
  cwd: string,
  prompt: string,
  title?: string,
): string {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${sessionId}.jsonl`);
  const entries: Array<Record<string, unknown>> = [
    {
      type: 'user',
      uuid: `${sessionId}-u1`,
      parentUuid: null,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      timestamp: '2026-04-01T10:00:00.000Z',
      message: { role: 'user', content: prompt },
    },
    {
      type: 'assistant',
      uuid: `${sessionId}-a1`,
      parentUuid: `${sessionId}-u1`,
      isSidechain: false,
      userType: 'external',
      cwd,
      sessionId,
      version: '1.0.0',
      timestamp: '2026-04-01T10:00:03.000Z',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'qwen3-coder-plus',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: `Reply to ${prompt}` }],
      },
    },
  ];
  if (title) {
    entries.push({
      type: 'custom-title',
      sessionId,
      customTitle: title,
    });
  }
  fs.writeFileSync(
    filePath,
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
  return filePath;
}

function makeColdBridge() {
  return {
    closeSession: vi.fn(async (sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    deleteSessionAttachments: vi.fn(async () => undefined),
    getSessionSummary: vi.fn((sessionId: string) => {
      throw new SessionNotFoundError(sessionId);
    }),
    listWorkspaceSessions: vi.fn(() => []),
  };
}

describe('serve lifecycle (archive, unarchive, rename, delete, search) for Harness transcripts', () => {
  let tmpRoot: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let harnessDir: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-serve-harness-ops-'));
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    workspaceCwd = path.join(tmpRoot, 'Repo');
    fs.mkdirSync(workspaceCwd, { recursive: true });
    harnessDir = path.join(
      runtimeBaseDir,
      'projects',
      sanitizeHarnessPath(workspaceCwd),
    );
    clearPersistedSessionListCacheForTest();
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
  });

  afterEach(() => {
    clearPersistedSessionListCacheForTest();
    clearChatsDirIndexCacheForTesting();
    resetSessionTranscriptIndexCacheForTest();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('archives, lists archived, unarchives, cold-renames, searches, and deletes Harness sessions via serve helpers', async () => {
    const id = '11111111-aaaa-4111-8111-111111111111';
    writeHarnessTranscript(
      harnessDir,
      id,
      workspaceCwd,
      'Investigate cosmic ray detector calibration',
      'Original Harness Name',
    );
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const bridge = makeColdBridge();
    const coordinator = new SessionArchiveCoordinator();

    // 1. Search finds the Harness session and hydrates metadata
    const searchRes = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'cosmic ray detector',
      {},
      { runtimeBaseDir },
    );
    expect(searchRes.results).toHaveLength(1);
    expect(searchRes.results[0]?.session.sessionId).toBe(id);
    expect(searchRes.results[0]?.session.displayName).toBe(
      'Original Harness Name',
    );
    expect(searchRes.results[0]?.snippet).toContain('cosmic ray detector');

    // 2. Warm active list cache, then cold-rename and reconcile cache
    const initialActive = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(initialActive.sessions[0]?.displayName).toBe(
      'Original Harness Name',
    );

    expect(await service.renameSession(id, 'Updated Sidebar Name')).toBe(true);
    reconcileWorkspaceSessionListCache({
      runtimeBaseDir,
      workspaceCwd,
      archiveStates: ['active', 'archived'],
      sessionIds: [id],
    });
    const afterRename = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(afterRename.sessions[0]?.displayName).toBe('Updated Sidebar Name');

    // 3. Archive via archiveDaemonSessions
    const archiveRes = await archiveDaemonSessions({
      sessionIds: [id],
      service,
      bridge,
      coordinator,
    });
    expect(archiveRes.archived).toEqual([id]);
    expect(archiveRes.errors).toEqual([]);
    await expect(
      assertSessionArchived(workspaceCwd, id, runtimeBaseDir),
    ).resolves.toBeUndefined();

    invalidateWorkspaceSessionListCache({
      runtimeBaseDir,
      workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    const activeAfterArchive = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(activeAfterArchive.sessions).toEqual([]);

    const archivedList = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'archived' },
      { runtimeBaseDir },
    );
    expect(archivedList.sessions).toHaveLength(1);
    expect(archivedList.sessions[0]).toMatchObject({
      sessionId: id,
      displayName: 'Updated Sidebar Name',
      isArchived: true,
    });
    expect(archivedList.sessions[0]?.archivedAt).toBeTruthy();

    // 4. Unarchive via unarchiveDaemonSessions
    const unarchiveRes = await unarchiveDaemonSessions({
      sessionIds: [id],
      service,
      coordinator,
    });
    expect(unarchiveRes.unarchived).toEqual([id]);
    expect(unarchiveRes.errors).toEqual([]);
    invalidateWorkspaceSessionListCache({
      runtimeBaseDir,
      workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    const activeAfterUnarchive = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(activeAfterUnarchive.sessions.map((s) => s.sessionId)).toEqual([id]);

    // 5. Delete via deleteDaemonSessions (including sidecar under chats/)
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(chatsDir, { recursive: true });
    const prSidecar = path.join(chatsDir, `${id}.pr.json`);
    fs.writeFileSync(prSidecar, JSON.stringify({ prs: [] }));

    const deleteRes = await deleteDaemonSessions({
      sessionIds: [id],
      service,
      bridge,
      coordinator,
      runtimeWorkspaceCwd: workspaceCwd,
    });
    expect(deleteRes.removed).toEqual([id]);
    expect(deleteRes.errors).toEqual([]);
    expect(fs.existsSync(prSidecar)).toBe(false);

    invalidateWorkspaceSessionListCache({
      runtimeBaseDir,
      workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    const afterDelete = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(afterDelete.sessions).toEqual([]);
  });

  it('deletes both Harness and same-ID legacy shadow so deleted session does not reappear after refresh', async () => {
    const id = '22222222-bbbb-4222-8222-222222222222';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(chatsDir, { recursive: true });

    writeHarnessTranscript(
      harnessDir,
      id,
      workspaceCwd,
      'Harness version of session',
    );
    fs.writeFileSync(
      path.join(chatsDir, `${id}.jsonl`),
      JSON.stringify({
        uuid: 'legacy-1',
        parentUuid: null,
        sessionId: id,
        timestamp: '2026-04-01T08:00:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.32.0',
        message: { role: 'user', parts: [{ text: 'Legacy shadow' }] },
      }) + '\n',
    );

    const deleteRes = await deleteDaemonSessions({
      sessionIds: [id],
      service,
      bridge: makeColdBridge(),
      coordinator: new SessionArchiveCoordinator(),
      runtimeWorkspaceCwd: workspaceCwd,
    });
    expect(deleteRes.removed).toEqual([id]);
    expect(deleteRes.errors).toEqual([]);

    invalidateWorkspaceSessionListCache({
      runtimeBaseDir,
      workspaceCwd,
      archiveStates: ['active', 'archived'],
    });
    const afterRefresh = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(afterRefresh.sessions).toEqual([]);
  });

  it('refreshes warm list cache after Harness rename even when chats/ is unchanged and reconcileWorkspaceSessionListCache is called', async () => {
    const id = '33333333-cccc-4333-8333-333333333333';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const chatsDir = service.getChatsDirForArchiveState('active');
    fs.mkdirSync(chatsDir, { recursive: true });
    writeHarnessTranscript(harnessDir, id, workspaceCwd, 'Before reconcile');

    const initial = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(initial.sessions).toHaveLength(1);
    expect(initial.sessions[0]?.displayName).toBe('Before reconcile');

    // Mutate only the Harness transcript (chats/ stays untouched) and reconcile
    // without sessionIds (matching the catalog-revision-only path).
    expect(await service.renameSession(id, 'After Reconcile Title')).toBe(true);
    reconcileWorkspaceSessionListCache({
      runtimeBaseDir,
      workspaceCwd,
      archiveStates: ['active'],
      sessionIds: [],
    });

    const refreshed = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'active' },
      { runtimeBaseDir },
    );
    expect(refreshed.sessions).toHaveLength(1);
    expect(refreshed.sessions[0]?.displayName).toBe('After Reconcile Title');
  });

  it('deletes an archived Harness session directly without unarchiving', async () => {
    const id = '44444444-dddd-4444-8444-444444444444';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const coordinator = new SessionArchiveCoordinator();
    writeHarnessTranscript(
      harnessDir,
      id,
      workspaceCwd,
      'Delete while archived',
    );

    expect(
      (
        await archiveDaemonSessions({
          sessionIds: [id],
          service,
          bridge: makeColdBridge(),
          coordinator,
        })
      ).archived,
    ).toEqual([id]);

    const archivedChatsDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedChatsDir, { recursive: true });
    const archivedPrSidecar = path.join(archivedChatsDir, `${id}.pr.json`);
    fs.writeFileSync(archivedPrSidecar, JSON.stringify({ prs: [] }));
    const archivedHarnessPath = path.join(harnessDir, 'archive', `${id}.jsonl`);
    expect(fs.existsSync(archivedHarnessPath)).toBe(true);

    const deleteRes = await deleteDaemonSessions({
      sessionIds: [id],
      service,
      bridge: makeColdBridge(),
      coordinator,
      runtimeWorkspaceCwd: workspaceCwd,
    });
    expect(deleteRes.removed).toEqual([id]);
    expect(deleteRes.errors).toEqual([]);
    expect(fs.existsSync(archivedHarnessPath)).toBe(false);
    expect(fs.existsSync(archivedPrSidecar)).toBe(false);

    const archivedAfter = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'archived' },
      { runtimeBaseDir },
    );
    expect(archivedAfter.sessions).toEqual([]);
  });

  it('detects out-of-band archived Harness mutations via harness dir stamp without explicit cache invalidation', async () => {
    const id = '55555555-eeee-4555-8555-555555555555';
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    const coordinator = new SessionArchiveCoordinator();
    const archivedChatsDir = service.getChatsDirForArchiveState('archived');
    fs.mkdirSync(archivedChatsDir, { recursive: true });
    writeHarnessTranscript(harnessDir, id, workspaceCwd, 'Archived stamp init');

    expect(
      (
        await archiveDaemonSessions({
          sessionIds: [id],
          service,
          bridge: makeColdBridge(),
          coordinator,
        })
      ).archived,
    ).toEqual([id]);

    // Let archivedChatsDir's ctime/mtime settle past COARSE_FS_CLOCK_TICK_MS (50ms)
    // so the list cache captures clockTickSettled=true and serves fresh peeks.
    await new Promise((resolve) => setTimeout(resolve, 60));

    const initial = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'archived' },
      { runtimeBaseDir },
    );
    expect(initial.sessions).toHaveLength(1);
    expect(initial.sessions[0]?.displayName).toBe('Archived stamp init');

    // Confirm the archived cache reaches fresh state before mutating disk so
    // dropping the `archiveState === 'archived'` branch in getHarnessDirForScope
    // fails this test. Poll briefly after the initial list so Linux's
    // lightweight watcher settles past `installedAt + COARSE_FS_CLOCK_TICK_MS`.
    const archivedScope = {
      runtimeBaseDir,
      workspaceCwd,
      archiveState: 'archived' as const,
    };
    let freshBeforeMutation = await peekFreshPersistedSessionListVersions(
      archivedScope,
      archivedChatsDir,
    );
    for (let i = 0; i < 40 && freshBeforeMutation === undefined; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      freshBeforeMutation = await peekFreshPersistedSessionListVersions(
        archivedScope,
        archivedChatsDir,
      );
    }
    expect(freshBeforeMutation).toBeDefined();

    // Mutate the archived Harness transcript directly on disk without calling
    // invalidateWorkspaceSessionListCache.
    const archivedHarnessPath = path.join(harnessDir, 'archive', `${id}.jsonl`);
    fs.appendFileSync(
      archivedHarnessPath,
      JSON.stringify({
        type: 'custom-title',
        sessionId: id,
        customTitle: 'Mutated Archived Title',
        titleSource: 'manual',
      }) + '\n',
    );
    const future = new Date(Date.now() + 2_000);
    fs.utimesSync(archivedHarnessPath, future, future);

    const freshVersion = await peekFreshPersistedSessionListVersions(
      archivedScope,
      archivedChatsDir,
    );
    expect(freshVersion).toBeUndefined();

    const refreshed = await listWorkspaceSessionsForResponse(
      undefined,
      workspaceCwd,
      { view: 'organized', archiveState: 'archived' },
      { runtimeBaseDir },
    );
    expect(refreshed.sessions).toHaveLength(1);
    expect(refreshed.sessions[0]?.displayName).toBe('Mutated Archived Title');
  });
});
