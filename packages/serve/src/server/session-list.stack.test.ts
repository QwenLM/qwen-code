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
import { resetSessionTranscriptIndexCacheForTest } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

describe('session-list stack metadata and PR branch refs', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-list-stack-'));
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

  async function writePrSidecar(
    session: BridgeSessionSummary,
    raw: string,
  ): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    await fs.writeFile(path.join(chats, `${session.sessionId}.pr.json`), raw);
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

  describe('PR branch refs live merge', () => {
    it('publishes branch refs the sweep persisted for a live binding that never carried them', async () => {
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
              headRefName: 'feat/b',
              baseRefName: 'feat/a',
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
          headRefName: 'feat/b',
          baseRefName: 'feat/a',
        }),
      ]);
    });

    it('invents no branch refs when neither the sidecar nor the live binding has them', async () => {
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
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'open',
        },
      ]);
    });
  });

  describe('stack dependency metadata', () => {
    const sessionId = '00000000-0000-4000-8000-0000000000a1';
    const upstreamId = '00000000-0000-4000-8000-0000000000b1';

    async function seedSession(
      sidecar: Record<string, unknown> | null,
    ): Promise<string> {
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
        'stacked-task',
      );
      await fs.mkdir(worktreeDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
      if (sidecar) {
        await writeWorktreeSession(
          path.join(chats, `${sessionId}.worktree.json`),
          {
            slug: 'stacked-task',
            worktreePath: worktreeDir,
            worktreeBranch: '',
            originalCwd: workspaceCwd,
            workspaceCwd,
            originalBranch: 'feat/upstream',
            originalHeadCommit: 'source-sha',
            worktreeBase: 'base-sha',
            ...sidecar,
          } as Parameters<typeof writeWorktreeSession>[1],
        );
      }
      return chats;
    }

    const emptyBridge = () =>
      ({
        listWorkspaceSessions: vi.fn(() => []),
      }) as unknown as AcpSessionBridge;

    it('lifts the sidecar dependency list onto the summary for a restart survivor', async () => {
      await seedSession({ dependsOnSessionIds: [upstreamId, 'sibling'] });
      const result = await listWorkspaceSessionsForResponse(
        emptyBridge(),
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      const row = result.sessions.find((s) => s.sessionId === sessionId);
      expect(row?.dependsOnSessionIds).toEqual([upstreamId, 'sibling']);
      expect(row?.worktree?.dependsOnSessionIds).toEqual([
        upstreamId,
        'sibling',
      ]);
    });

    it('omits the field for a sidecar written before dependencies existed', async () => {
      await seedSession({});
      const result = await listWorkspaceSessionsForResponse(
        emptyBridge(),
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      const row = result.sessions.find((s) => s.sessionId === sessionId);
      expect(row?.worktree).toMatchObject({ baseBranch: 'feat/upstream' });
      expect(row).not.toHaveProperty('dependsOnSessionIds');
    });

    it('rejects a malformed dependency list with the whole sidecar', async () => {
      const chats = await seedSession({ dependsOnSessionIds: [1, 2] });
      const sidecarPath = path.join(chats, `${sessionId}.worktree.json`);
      const raw = JSON.parse(await fs.readFile(sidecarPath, 'utf8')) as Record<
        string,
        unknown
      >;
      raw['dependsOnSessionIds'] = [1, 2];
      await fs.writeFile(sidecarPath, JSON.stringify(raw));
      const result = await listWorkspaceSessionsForResponse(
        emptyBridge(),
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      const row = result.sessions.find((s) => s.sessionId === sessionId);
      expect(row?.worktree).toBeUndefined();
      expect(row).not.toHaveProperty('dependsOnSessionIds');
    });

    it('keeps the durable list over a live entry and falls back when absent', async () => {
      await seedSession({ dependsOnSessionIds: [upstreamId] });
      const live = {
        sessionId,
        workspaceCwd,
        createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        clientCount: 1,
        hasActivePrompt: false,
        dependsOnSessionIds: ['live-only'],
        worktree: {
          slug: 'stacked-task',
          path: path.join(workspaceCwd, '.qwen', 'worktrees', 'stacked-task'),
          branch: '',
          dependsOnSessionIds: ['live-only'],
        },
      };
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [live]),
      } as unknown as AcpSessionBridge;
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      const row = result.sessions.find((s) => s.sessionId === sessionId);
      expect(row?.dependsOnSessionIds).toEqual([upstreamId]);
      // Both surfaces are published wire fields. Leaving the live copy on the
      // nested one would let a consumer render a stack link the durable
      // sidecar says was cleared.
      expect(row?.worktree?.dependsOnSessionIds).toEqual([upstreamId]);
    });

    it('publishes an explicitly cleared durable list over a live entry', async () => {
      await seedSession({ dependsOnSessionIds: [] });
      const live = {
        sessionId,
        workspaceCwd,
        createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        clientCount: 1,
        hasActivePrompt: false,
        dependsOnSessionIds: ['live-only'],
        worktree: {
          slug: 'stacked-task',
          path: path.join(workspaceCwd, '.qwen', 'worktrees', 'stacked-task'),
          branch: '',
          dependsOnSessionIds: ['live-only'],
        },
      };
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [live]),
      } as unknown as AcpSessionBridge;
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      const row = result.sessions.find((s) => s.sessionId === sessionId);
      expect(row?.dependsOnSessionIds).toEqual([]);
      expect(row?.worktree?.dependsOnSessionIds).toEqual([]);
    });

    it('carries a live-only dependency list for a session with no sidecar yet', async () => {
      const chats = path.join(
        new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
        'chats',
      );
      await fs.mkdir(chats, { recursive: true });
      const live = {
        sessionId,
        workspaceCwd,
        createdAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        clientCount: 1,
        hasActivePrompt: false,
        dependsOnSessionIds: [upstreamId],
        worktree: {
          slug: 'stacked-task',
          path: path.join(workspaceCwd, '.qwen', 'worktrees', 'stacked-task'),
          branch: '',
          dependsOnSessionIds: [upstreamId],
        },
      };
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [live]),
      } as unknown as AcpSessionBridge;
      const result = await listWorkspaceSessionsForResponse(
        bridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      const row = result.sessions.find((s) => s.sessionId === sessionId);
      expect(row?.dependsOnSessionIds).toEqual([upstreamId]);
    });
  });
});
