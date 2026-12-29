/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge';
import {
  MAX_SESSION_PAGE_SIZE,
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
  parseSessionPageSizeQuery,
} from './session-list.js';

function makeBridge(summaries: BridgeSessionSummary[]): AcpSessionBridge {
  return {
    listSessions: () => summaries,
    listWorkspaceSessions: () => summaries,
    getSession: (id: string) => summaries.find((s) => s.sessionId === id),
    getLiveSession: () => undefined,
  } as unknown as AcpSessionBridge;
}

function makeSessionId(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

async function seedPersistedSessions(
  runtimeBaseDir: string,
  workspaceCwd: string,
  count: number,
): Promise<string[]> {
  const storage = new Storage(workspaceCwd, runtimeBaseDir);
  const chatsDir = path.join(storage.getProjectDir(), 'chats');
  await fs.mkdir(chatsDir, { recursive: true });
  const baseMs = Date.UTC(2026, 11, 15, 0, 0, 0);
  const ids: string[] = [];

  for (let i = 0; i < count; i++) {
    const sessionId = makeSessionId(i + 1);
    ids.push(sessionId);
    const ts = new Date(baseMs + i * 1_000).toISOString();
    const record = JSON.stringify({
      uuid: `u-${i}`,
      parentUuid: null,
      sessionId,
      timestamp: ts,
      type: 'user',
      cwd: workspaceCwd,
      version: '0.30.0',
      message: { role: 'user', parts: [{ text: `session ${i}` }] },
    });
    const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
    await fs.writeFile(filePath, `${record}\n`, 'utf8');
    const sec = (baseMs + i * 1_000) / 1000;
    await fs.utimes(filePath, sec, sec);
  }
  return ids;
}

describe('session-list MAX_SESSION_PAGE_SIZE ceiling', () => {
  let tempDir: string;
  let runtimeBaseDir: string;
  let workspaceCwd: string;

  beforeEach(async () => {
    clearPersistedSessionListCacheForTest();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-list-size-'));
    runtimeBaseDir = path.join(tempDir, 'runtime');
    workspaceCwd = path.join(tempDir, 'workspace');
    await fs.mkdir(workspaceCwd, { recursive: true });
  });

  afterEach(async () => {
    clearPersistedSessionListCacheForTest();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('exports MAX_SESSION_PAGE_SIZE = 500 and clamps overflowing query strings to it', () => {
    expect(MAX_SESSION_PAGE_SIZE).toBe(500);
    expect(parseSessionPageSizeQuery('250')).toBe(250);
    expect(parseSessionPageSizeQuery('500')).toBe(500);
    expect(parseSessionPageSizeQuery('1000')).toBe(1000);
    expect(parseSessionPageSizeQuery('99999999999999999999999999')).toBe(
      MAX_SESSION_PAGE_SIZE,
    );
  });

  it('returns more than 100 sessions per page up to 500 in organized view and continues via nextCursor', async () => {
    const total = MAX_SESSION_PAGE_SIZE + 25;
    await seedPersistedSessions(runtimeBaseDir, workspaceCwd, total);
    const bridge = makeBridge([]);
    const readOptions = { runtimeBaseDir, paginateMerged: true };

    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 1_000, view: 'organized', group: 'all', archiveState: 'active' },
      readOptions,
    );
    expect(page1.sessions).toHaveLength(MAX_SESSION_PAGE_SIZE);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {
        size: 1_000,
        view: 'organized',
        group: 'all',
        archiveState: 'active',
        cursor: page1.nextCursor,
      },
      readOptions,
    );
    expect(page2.sessions).toHaveLength(25);
    expect(page2.nextCursor).toBeUndefined();

    const combined = new Set([
      ...page1.sessions.map((s) => s.sessionId),
      ...page2.sessions.map((s) => s.sessionId),
    ]);
    expect(combined.size).toBe(total);
  });

  it('honors intermediate page sizes above the former 100 cap (e.g. size=250) in default view', async () => {
    await seedPersistedSessions(runtimeBaseDir, workspaceCwd, 260);
    const bridge = makeBridge([]);
    const readOptions = { runtimeBaseDir, paginateMerged: true };

    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 250, archiveState: 'active' },
      readOptions,
    );
    expect(page1.sessions).toHaveLength(250);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 250, archiveState: 'active', cursor: page1.nextCursor },
      readOptions,
    );
    expect(page2.sessions).toHaveLength(10);
    expect(page2.nextCursor).toBeUndefined();
  });

  it('returns up to 500 rows on the legacy persisted branch the sidebar drives', async () => {
    const total = MAX_SESSION_PAGE_SIZE + 1;
    await seedPersistedSessions(runtimeBaseDir, workspaceCwd, total);
    const bridge = makeBridge([]);
    const readOptions = { runtimeBaseDir };

    const page1 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 500, archiveState: 'active' },
      readOptions,
    );
    expect(page1.sessions).toHaveLength(MAX_SESSION_PAGE_SIZE);
    expect(page1.nextCursor).toEqual(expect.any(String));

    const page2 = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 500, archiveState: 'active', cursor: page1.nextCursor },
      readOptions,
    );
    expect(page2.sessions).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
  });
});
