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
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { resetSessionTranscriptIndexCacheForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  InvalidCursorError,
  clearPersistedSessionListCacheForTest,
  listLiveWorkspaceSessionsForResponse,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

describe('creation-time session catalog pagination', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'session-catalog-created-'),
    );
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

  async function persist(
    session: BridgeSessionSummary,
    promptTime = session.createdAt,
  ): Promise<void> {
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

  it('binds live-only cursors to their sort, including legacy activity cursors', async () => {
    const { bridge } = bridgeFor([
      { ...summary(0), updatedAt: summary(2).createdAt },
      summary(1),
    ]);
    const list = (sortBy?: 'createdAt', cursor?: string) =>
      listLiveWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { sortBy, cursor, size: 1 },
        { runtimeBaseDir },
      );
    const activity = await list();
    const created = await list('createdAt');
    expect(created.sessions[0]?.sessionId).toBe(summary(1).sessionId);
    const next = await list('createdAt', created.nextCursor);
    expect(next.sessions[0]?.sessionId).toBe(summary(0).sessionId);
    await expect(list(undefined, created.nextCursor)).rejects.toThrow(
      InvalidCursorError,
    );
    await expect(list('createdAt', activity.nextCursor)).rejects.toThrow(
      InvalidCursorError,
    );
  });

  it.each([undefined, 'organized'] as const)(
    'keeps the creation anchor when the first transcript record lands after registration (%s)',
    async (view) => {
      // A session created but never prompted has no transcript; its first turn
      // writes a first record later than the bridge registered it. Preferring
      // the persisted anchor alone would move this row to the front on that turn.
      const older = summary(0);
      const newer = summary(1);
      await persist(older, summary(5).createdAt);
      await persist(newer);
      const { bridge } = bridgeFor([older, newer]);
      const page = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        { view, sortBy: 'createdAt', size: 10 },
        { runtimeBaseDir },
      );
      expect(page.sessions.map((row) => row.sessionId)).toEqual([
        newer.sessionId,
        older.sessionId,
      ]);
      expect(page.sessions[1]?.createdAt).toBe(older.createdAt);
    },
  );

  it.each([undefined, 'organized'] as const)(
    'pages by creation time with stable ties, unknown dates and pins (%s)',
    async (view) => {
      await persist(summary(0));
      await persist(summary(1));
      await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
        new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
          summary(0).sessionId,
          { isPinned: true },
        ),
      );
      const missing = summary(4);
      Reflect.deleteProperty(missing, 'createdAt');
      const active = { ...summary(0), createdAt: summary(10).createdAt };
      const { bridge } = bridgeFor([
        missing,
        {
          ...summary(3),
          createdAt: 'invalid',
          updatedAt: summary(9).createdAt,
        },
        { ...summary(2), createdAt: summary(1).createdAt },
        active,
      ]);
      const prompt = vi.spyOn(SessionService.prototype, 'getLastUserPromptAt');
      const recency = vi.spyOn(SessionService.prototype, 'getSessionRecencyAt');
      const order = view ? [0, 1, 2, 3, 4] : [1, 2, 0, 3, 4];
      let cursor: string | undefined;
      for (const index of order) {
        const page = await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view, size: 1, sortBy: 'createdAt', cursor },
          { runtimeBaseDir },
        );
        expect(page.sessions.map((row) => row.sessionId)).toEqual([
          summary(index).sessionId,
        ]);
        if (!cursor) {
          const returned = new Set([summary(index).sessionId]);
          expect(new Set(prompt.mock.calls.map(([id]) => id))).toEqual(
            returned,
          );
          expect(new Set(recency.mock.calls.map(([id]) => id))).toEqual(
            returned,
          );
          active.updatedAt = summary(20).createdAt;
          active.recencyAt = summary(20).createdAt;
        }
        cursor = page.nextCursor;
      }
      expect(cursor).toBeUndefined();
    },
  );
});
