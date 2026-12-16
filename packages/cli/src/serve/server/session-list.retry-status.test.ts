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
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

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
});
