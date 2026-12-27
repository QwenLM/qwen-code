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
import { getCronFilePath } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import {
  clearPersistedSessionListCacheForTest,
  listWorkspaceSessionsForResponse,
} from './session-list.js';

it('marks only waiting controllers and rechecks history without a transcript write', async ({
  onTestFinished,
}) => {
  const workspaceCwd = await fs.mkdtemp(
    path.join(os.tmpdir(), 'pending-tasks-'),
  );
  onTestFinished(async () => {
    clearPersistedSessionListCacheForTest();
    await fs.rm(workspaceCwd, { recursive: true, force: true });
  });
  const runtimeBaseDir = path.join(workspaceCwd, 'runtime');
  const chat: BridgeSessionSummary = {
    sessionId: randomUUID(),
    workspaceCwd,
    createdAt: new Date().toISOString(),
    clientCount: 1,
    hasActivePrompt: false,
  };
  const controller = {
    ...chat,
    sessionId: randomUUID(),
    sourceType: 'scheduled_task',
    sourceId: 'task',
  };
  const other = { ...controller, sessionId: randomUUID() };
  const bridge = {
    listWorkspaceSessions: () => [controller, other, chat],
  } as unknown as AcpSessionBridge;
  const file = Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
    getCronFilePath(workspaceCwd),
  );
  const task = {
    id: 'task',
    sessionId: controller.sessionId,
    cron: '0 9 * * *',
    prompt: 'reminder',
    recurring: true,
    createdAt: 61000,
    lastFiredAt: 60000,
  };
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify([task]));
  const pendingIds = async () => {
    const { sessions: rows } = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { size: 10 },
      { runtimeBaseDir, paginateMerged: true },
    );
    expect(rows).toHaveLength(3);
    return rows
      .filter((row) => row.scheduledTaskPending)
      .map((row) => row.sessionId);
  };
  expect(await pendingIds()).toEqual([controller.sessionId]);
  await fs.writeFile(
    file,
    JSON.stringify([{ ...task, runs: [{ at: 120000, kind: 'manual' }] }]),
  );
  expect(await pendingIds()).toEqual([]);
  await fs.writeFile(file, 'invalid');
  expect(await pendingIds()).toEqual([]);
});
