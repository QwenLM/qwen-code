/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { recordSessionArchived } from '@qwen-code/qwen-code-core/services/session-archive-metadata.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  InvalidCursorError,
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

function makeUuid(suffix: string): string {
  return `aaaaaaaa-bbbb-4ccc-8ddd-${suffix.padStart(12, '0')}`;
}

function writeArchivedTranscript(
  archiveChatsDir: string,
  sessionId: string,
  workspaceCwd: string,
  options: {
    prompt: string;
    startTime: string;
    mtimeIso: string;
  },
): void {
  fs.mkdirSync(archiveChatsDir, { recursive: true });
  const filePath = path.join(archiveChatsDir, `${sessionId}.jsonl`);
  const record = {
    uuid: `rec-${sessionId}`,
    parentUuid: null,
    sessionId,
    timestamp: options.startTime,
    type: 'user',
    cwd: workspaceCwd,
    version: '0.29.0',
    message: { role: 'user', parts: [{ text: options.prompt }] },
  };
  fs.writeFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  const mtime = new Date(options.mtimeIso);
  fs.utimesSync(filePath, mtime, mtime);
}

function createEmptyBridge(): AcpSessionBridge {
  return {
    listWorkspaceSessions: () => [],
  } as unknown as AcpSessionBridge;
}

describe('session-list archivedAt and alphabetical sorting', () => {
  let runtimeBaseDir: string;
  let workspaceCwd: string;
  let archiveChatsDir: string;
  const bridge = createEmptyBridge();

  beforeEach(() => {
    clearPersistedSessionListCacheForTest();
    runtimeBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-arch-rt-'));
    workspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'serve-arch-ws-'));
    const service = new SessionService(workspaceCwd, { runtimeBaseDir });
    archiveChatsDir = service.getChatsDirForArchiveState('archived');
  });

  afterEach(() => {
    clearPersistedSessionListCacheForTest();
    fs.rmSync(runtimeBaseDir, { recursive: true, force: true });
    fs.rmSync(workspaceCwd, { recursive: true, force: true });
  });

  it('orders archivedAt descending ahead of legacy archives and paginates deterministically', async () => {
    const newestArchived = makeUuid('1');
    const olderArchived = makeUuid('2');
    const legacyNewerMtime = makeUuid('3');
    const legacyOlderMtime = makeUuid('4');

    writeArchivedTranscript(archiveChatsDir, newestArchived, workspaceCwd, {
      prompt: 'Old transcript archived recently',
      startTime: '2026-09-01T00:00:00.000Z',
      mtimeIso: '2026-09-01T01:00:00.000Z',
    });
    writeArchivedTranscript(archiveChatsDir, olderArchived, workspaceCwd, {
      prompt: 'Archived earlier',
      startTime: '2026-10-01T00:00:00.000Z',
      mtimeIso: '2026-10-05T00:00:00.000Z',
    });
    writeArchivedTranscript(archiveChatsDir, legacyNewerMtime, workspaceCwd, {
      prompt: 'Legacy archive newer mtime',
      startTime: '2026-11-01T00:00:00.000Z',
      mtimeIso: '2026-11-26T00:00:00.000Z',
    });
    writeArchivedTranscript(archiveChatsDir, legacyOlderMtime, workspaceCwd, {
      prompt: 'Legacy archive older mtime',
      startTime: '2026-10-10T00:00:00.000Z',
      mtimeIso: '2026-10-15T00:00:00.000Z',
    });

    await recordSessionArchived(archiveChatsDir, newestArchived, {
      archivedAt: '2026-11-25T12:00:00.000Z',
    });
    await recordSessionArchived(archiveChatsDir, olderArchived, {
      archivedAt: '2026-11-24T12:00:00.000Z',
    });

    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { archiveState: 'archived', sortBy: 'archivedAt', size: 2 },
      { runtimeBaseDir, mergeLive: false },
    );
    expect(page1.sessions.map((s) => s.sessionId)).toEqual([
      newestArchived,
      olderArchived,
    ]);
    expect(page1.sessions[0]?.archivedAt).toBe('2026-11-25T12:00:00.000Z');
    expect(page1.sessions[1]?.archivedAt).toBe('2026-11-24T12:00:00.000Z');
    expect(page1.nextCursor).toBeDefined();

    // Cross-sort cursor must be rejected.
    await expect(
      listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {
          archiveState: 'archived',
          sortBy: 'updatedAt',
          cursor: page1.nextCursor,
          size: 2,
        },
        { runtimeBaseDir, mergeLive: false },
      ),
    ).rejects.toThrow(InvalidCursorError);

    const page2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        archiveState: 'archived',
        sortBy: 'archivedAt',
        cursor: page1.nextCursor,
        size: 2,
      },
      { runtimeBaseDir, mergeLive: false },
    );
    expect(page2.sessions.map((s) => s.sessionId)).toEqual([
      legacyNewerMtime,
      legacyOlderMtime,
    ]);
    expect(page2.sessions[0]?.archivedAt).toBeUndefined();
    expect(page2.sessions[1]?.archivedAt).toBeUndefined();
    expect(page2.nextCursor).toBeUndefined();
  });

  it('orders alphabetical case-insensitively with untitled rows last and deterministic cursor pagination', async () => {
    const beta = makeUuid('10');
    const alpha = makeUuid('20');
    const untitled = makeUuid('05');

    writeArchivedTranscript(archiveChatsDir, beta, workspaceCwd, {
      prompt: 'beta task',
      startTime: '2026-11-01T00:00:00.000Z',
      mtimeIso: '2026-11-01T00:00:00.000Z',
    });
    writeArchivedTranscript(archiveChatsDir, alpha, workspaceCwd, {
      prompt: 'Alpha task',
      startTime: '2026-11-02T00:00:00.000Z',
      mtimeIso: '2026-11-02T00:00:00.000Z',
    });
    writeArchivedTranscript(archiveChatsDir, untitled, workspaceCwd, {
      prompt: '   ',
      startTime: '2026-11-03T00:00:00.000Z',
      mtimeIso: '2026-11-03T00:00:00.000Z',
    });

    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { archiveState: 'archived', sortBy: 'alphabetical', size: 2 },
      { runtimeBaseDir, mergeLive: false },
    );
    expect(page1.sessions.map((s) => s.sessionId)).toEqual([alpha, beta]);
    expect(page1.nextCursor).toBeDefined();

    const page2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        archiveState: 'archived',
        sortBy: 'alphabetical',
        cursor: page1.nextCursor,
        size: 2,
      },
      { runtimeBaseDir, mergeLive: false },
    );
    expect(page2.sessions.map((s) => s.sessionId)).toEqual([untitled]);
    expect(page2.nextCursor).toBeUndefined();
  });

  it('preserves pinned-first order in organized view under archivedAt sort', async () => {
    const pinnedOld = makeUuid('30');
    const unpinnedNew = makeUuid('31');

    writeArchivedTranscript(archiveChatsDir, pinnedOld, workspaceCwd, {
      prompt: 'Pinned old archive',
      startTime: '2026-10-01T00:00:00.000Z',
      mtimeIso: '2026-10-01T00:00:00.000Z',
    });
    writeArchivedTranscript(archiveChatsDir, unpinnedNew, workspaceCwd, {
      prompt: 'Unpinned new archive',
      startTime: '2026-11-01T00:00:00.000Z',
      mtimeIso: '2026-11-01T00:00:00.000Z',
    });
    await recordSessionArchived(archiveChatsDir, pinnedOld, {
      archivedAt: '2026-11-01T00:00:00.000Z',
    });
    await recordSessionArchived(archiveChatsDir, unpinnedNew, {
      archivedAt: '2026-11-25T00:00:00.000Z',
    });

    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        pinnedOld,
        { isPinned: true },
      ),
    );

    const organized = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        archiveState: 'archived',
        view: 'organized',
        sortBy: 'archivedAt',
        size: 10,
      },
      { runtimeBaseDir, mergeLive: false },
    );
    expect(organized.sessions.map((s) => s.sessionId)).toEqual([
      pinnedOld,
      unpinnedNew,
    ]);
  });
});
