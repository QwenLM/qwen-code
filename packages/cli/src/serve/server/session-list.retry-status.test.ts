/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

async function listFilesRecursive(dir: string): Promise<string[]> {
  const entries = await fs
    .readdir(dir, { withFileTypes: true })
    .catch(() => []);
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const fullPath = path.join(dir, entry.name);
      return entry.isDirectory() ? listFilesRecursive(fullPath) : [fullPath];
    }),
  );
  return nested.flat();
}

it('surfaces live retryStatus on workspace session rows and omits it when absent', async ({
  onTestFinished,
}) => {
  const workspaceCwd = await fs.mkdtemp(
    path.join(os.tmpdir(), 'session-list-retry-status-'),
  );
  onTestFinished(async () => {
    clearPersistedSessionListCacheForTest();
    await fs.rm(workspaceCwd, { recursive: true, force: true });
  });
  const runtimeBaseDir = path.join(workspaceCwd, 'runtime');
  const retryStatus = {
    attempt: 3,
    maxRetries: 10,
    delayMs: 60_000,
    retryAt: 1_800_000_000_000,
    statusCode: 503,
    phase: 'http' as const,
    errorMessage: 'Service unavailable',
  };
  const retrying: BridgeSessionSummary = {
    sessionId: randomUUID(),
    workspaceCwd,
    createdAt: new Date().toISOString(),
    clientCount: 1,
    hasActivePrompt: true,
    retryStatus,
  };
  const running: BridgeSessionSummary = {
    sessionId: randomUUID(),
    workspaceCwd,
    createdAt: new Date().toISOString(),
    clientCount: 1,
    hasActivePrompt: true,
  };
  const chatsDir = path.join(
    new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
    'chats',
  );
  await fs.mkdir(chatsDir, { recursive: true });
  for (const session of [retrying, running]) {
    await fs.writeFile(
      path.join(chatsDir, `${session.sessionId}.jsonl`),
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
  }
  const bridge = {
    listWorkspaceSessions: () => [retrying, running],
  } as unknown as AcpSessionBridge;

  const { sessions } = await listWorkspaceSessionsForResponse(
    bridge,
    workspaceCwd,
    { size: 10 },
    { runtimeBaseDir, paginateMerged: true },
  );
  const byId = new Map(sessions.map((row) => [row.sessionId, row]));
  expect(byId.get(retrying.sessionId)?.retryStatus).toEqual(retryStatus);
  expect(byId.get(running.sessionId)).toBeDefined();
  expect(byId.get(running.sessionId)).not.toHaveProperty('retryStatus');

  const persistedFiles = await listFilesRecursive(runtimeBaseDir);
  expect(persistedFiles.some((file) => file.endsWith('.jsonl'))).toBe(true);
  const offendingFiles: string[] = [];
  for (const file of persistedFiles) {
    const contents = await fs.readFile(file, 'utf8');
    if (contents.includes('retryStatus')) offendingFiles.push(file);
  }
  expect(offendingFiles).toEqual([]);
});
