/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  InvalidCursorError,
  invalidateWorkspaceSessionListCache,
  listWorkspaceSessionsForResponse,
  reconcileWorkspaceSessionListCache,
} from './session-list.js';

vi.mock('@qwen-code/native', () => ({
  isNativePackageAvailable: vi.fn(() => false),
  openWriteStream: vi.fn(),
  scrapeNative: vi.fn(() => null),
  execNativeBinary: vi.fn(),
}));

let root: string;
let runtimeBaseDir: string;
let workspaceCwd: string;

function summary(minute: number): BridgeSessionSummary {
  return {
    sessionId: `00000000-0000-4000-8000-${String(minute + 1).padStart(12, '0')}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  } as BridgeSessionSummary;
}

async function persist(
  session: BridgeSessionSummary,
  archived = false,
): Promise<string> {
  const project = new Storage(workspaceCwd, runtimeBaseDir).getProjectDir();
  const file = path.join(
    project,
    'chats',
    archived ? 'archive' : '',
    `${session.sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    `${JSON.stringify({
      type: 'user',
      uuid: `${session.sessionId}-user`,
      parentUuid: null,
      sessionId: session.sessionId,
      timestamp: session.createdAt,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'persisted' }] },
      cwd: workspaceCwd,
    })}\n`,
  );
  return file;
}

function bridgeFor(live: BridgeSessionSummary[]): {
  bridge: AcpSessionBridge;
  list: ReturnType<typeof vi.fn>;
} {
  const list = vi.fn(() => live);
  return {
    list,
    bridge: {
      listWorkspaceSessions: list,
    } as unknown as AcpSessionBridge,
  };
}

describe('session family activity sorting', () => {
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-session-family-'));
    runtimeBaseDir = path.join(root, 'runtime');
    workspaceCwd = path.join(root, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const archiveState of ['active', 'archived'] as const) {
      invalidateWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: [archiveState],
      });
      reconcileWorkspaceSessionListCache({
        runtimeBaseDir,
        workspaceCwd,
        archiveStates: [archiveState],
      });
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([undefined, 'organized'] as const)(
    'pages family keys in %s view without changing source timestamps',
    async (view) => {
      const rootRow = summary(9);
      const middle = { ...summary(8), parentSessionId: rootRow.sessionId };
      const leaf = { ...summary(1), parentSessionId: middle.sessionId };
      const peer = summary(2);
      const rows = [leaf, middle, peer, rootRow].map((row, index) => ({
        ...row,
        updatedAt: summary([20, 4, 20, 3][index]!).createdAt,
        recencyAt: summary([15, 5, 11, 6][index]!).createdAt,
        lastUserPromptAt: summary([14, 14, 12, 7][index]!).createdAt,
      }));
      const { bridge } = bridgeFor(rows);
      for (const sortBy of [
        'recencyAt',
        'updatedAt',
        'lastUserPromptAt',
      ] as const) {
        const options = { view, sortBy, size: 1, sourceType: 'default' };
        const get = (cursor?: string, groupByParent = true) =>
          listWorkspaceSessionsForResponse(
            bridge,
            workspaceCwd,
            { ...options, cursor, groupByParent },
            { runtimeBaseDir },
          );
        const first = await get();
        expect(first.sessions).toMatchObject([
          { ...rows[3], groupSortAt: rows[0]![sortBy] },
        ]);
        await expect(get(first.nextCursor, false)).rejects.toThrow(
          InvalidCursorError,
        );
        let page = first;
        for (const row of [rows[1]!, rows[0]!, rows[2]!]) {
          expect(page.nextCursor).toBeTruthy();
          page = await get(page.nextCursor);
          expect(page.sessions).toMatchObject([row]);
          expect(page.sessions[0]?.groupSortAt).toBe(
            row === rows[1] && sortBy !== 'lastUserPromptAt'
              ? rows[0]![sortBy]
              : undefined,
          );
        }
        expect(page.nextCursor).toBeUndefined();
        expect((await get(undefined, false)).sessions[0]?.sessionId).toBe(
          leaf.sessionId,
        );
      }
      expect(rows.some((row) => 'groupSortAt' in row)).toBe(false);
    },
  );

  it('does not promote an unpinned parent from a pinned child', async () => {
    const parent = summary(1);
    const peer = summary(2);
    const child = {
      ...summary(3),
      parentSessionId: parent.sessionId,
      isPinned: true,
    };
    const { bridge } = bridgeFor([parent, peer, child]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { groupByParent: true, size: 50, sourceType: 'default' },
      { runtimeBaseDir, mergeLive: true },
    );
    expect(page.sessions.map((row) => row.sessionId)).toEqual([
      child.sessionId,
      peer.sessionId,
      parent.sessionId,
    ]);
    expect(page.sessions[2]!.groupSortAt).toBeUndefined();
  });

  it('keeps archived parents at their own time', async () => {
    const parent = summary(1);
    const child = summary(2);
    await persist(parent, true);
    const file = await persist(child, true);
    await fs.appendFile(
      file,
      `${JSON.stringify({
        type: 'system',
        subtype: 'parent_session',
        sessionId: child.sessionId,
        timestamp: child.createdAt,
        systemPayload: { parentSessionId: parent.sessionId },
      })}\n`,
    );
    const { bridge } = bridgeFor([]);
    const page = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        archiveState: 'archived',
        groupByParent: true,
        sortBy: 'lastUserPromptAt',
      },
      { runtimeBaseDir },
    );
    expect(page.sessions).toMatchObject([
      { sessionId: child.sessionId, parentSessionId: parent.sessionId },
      { sessionId: parent.sessionId },
    ]);
    expect(page.sessions[1]?.groupSortAt).toBeUndefined();
  });

  it('preserves pins, ignores filtered descendants and cycles, and leaves creation order alone', async () => {
    const parent = summary(1);
    const peer = summary(2);
    const pin = summary(0);
    const child = {
      ...summary(4),
      parentSessionId: parent.sessionId,
      sourceType: 'channel',
    };
    const { bridge } = bridgeFor([
      parent,
      peer,
      pin,
      child,
      { ...summary(5), parentSessionId: summary(6).sessionId },
      { ...summary(6), parentSessionId: summary(5).sessionId },
    ]);
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      new SessionOrganizationService(workspaceCwd).updateSessionOrganization(
        pin.sessionId,
        { isPinned: true },
      ),
    );
    const get = async (
      sortBy: 'createdAt' | 'updatedAt',
      sourceType?: string,
    ) =>
      (
        await listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view: 'organized', sortBy, sourceType, groupByParent: true },
          { runtimeBaseDir },
        )
      ).sessions.map((row) => row.sessionId);
    expect(await get('updatedAt')).toEqual(
      [0, 6, 5, 1, 4, 2].map((i) => summary(i).sessionId),
    );
    expect(await get('updatedAt', 'default')).toEqual(
      [0, 6, 5, 2, 1].map((i) => summary(i).sessionId),
    );
    expect(await get('createdAt')).toEqual(
      [0, 6, 5, 4, 2, 1].map((i) => summary(i).sessionId),
    );
  });
});
