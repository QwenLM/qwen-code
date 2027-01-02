/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  writeCronTasks,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  registerScheduledTasksRoutes,
  type ScheduledTasksSessionBridge,
} from './scheduled-tasks.js';

describe('scheduled-tasks routes daemonScheduledTasks notices', () => {
  let tmpRoot: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sched-notices-'));
    workspaceCwd = path.join(tmpRoot, 'project');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });
    await fs.mkdir(runtimeBaseDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  const buildApp = (daemonScheduledTasks: boolean) => {
    const bridge: ScheduledTasksSessionBridge = {
      spawnOrAttach: vi.fn(async () => ({ sessionId: 'sess-new' })),
      sendPrompt: vi.fn(async () => ({ stopReason: 'end_turn' })),
      closeSession: vi.fn(async () => {}),
      updateSessionMetadata: vi.fn(),
      getSessionSummary: vi.fn(() => ({
        workspaceCwd,
        hasActivePrompt: false,
      })),
      supportsDaemonScheduledTasks: () => daemonScheduledTasks,
    };
    const app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: workspaceCwd,
      bridge,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        req.body && typeof req.body === 'object'
          ? (req.body as Record<string, unknown>)
          : {},
    });
    return { app, bridge };
  };

  it('annotates gated and channel-delivery tasks under daemon scheduling while leaving legacy unchanged', async () => {
    const now = Date.now();
    const tasks: DurableCronTask[] = [
      {
        id: 'gate0001',
        cron: '* * * * *',
        prompt: 'Gated task',
        recurring: true,
        createdAt: now - 60_000,
        lastFiredAt: now - 60_000,
        enabled: true,
        sessionId: 'sess-g',
        gate: 'echo ping',
        condition: 'echo ping',
      },
      {
        id: 'chan0001',
        cron: '* * * * *',
        prompt: 'Channel task',
        recurring: true,
        createdAt: now - 60_000,
        lastFiredAt: now - 60_000,
        enabled: true,
        sessionId: 'sess-c',
        delivery: {
          kind: 'channel',
          target: { channelName: 'telegram', type: 'chat', id: 'chat-1' },
        },
      },
    ];
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, () =>
      writeCronTasks(workspaceCwd, tasks),
    );

    const nextApp = buildApp(true).app;
    const nextRes = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => request(nextApp).get('/scheduled-tasks'),
    );
    expect(nextRes.status).toBe(200);
    const nextGate = nextRes.body.tasks.find(
      (t: { id: string }) => t.id === 'gate0001',
    );
    const nextChan = nextRes.body.tasks.find(
      (t: { id: string }) => t.id === 'chan0001',
    );
    expect(nextGate.nextRunAt).toBeNull();
    expect(nextGate.gateSchedulingUnsupported?.code).toBe('gate_not_supported');
    expect(nextChan.nextRunAt).toEqual(expect.any(Number));
    expect(nextChan.channelDeliveryUnsupported?.code).toBe(
      'channel_delivery_not_supported',
    );

    // Manual "Run now" still works for gated tasks under daemon scheduling.
    const manualRes = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => request(nextApp).post('/scheduled-tasks/gate0001/run'),
    );
    expect(manualRes.status).toBe(200);
    expect(manualRes.body.runs.at(-1)?.kind).toBe('manual');

    // Legacy child (daemonScheduledTasks = false): no unsupported notices,
    // gated task keeps its normal nextRunAt countdown.
    const legacyApp = buildApp(false).app;
    const legacyRes = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => request(legacyApp).get('/scheduled-tasks'),
    );
    expect(legacyRes.status).toBe(200);
    const legacyGate = legacyRes.body.tasks.find(
      (t: { id: string }) => t.id === 'gate0001',
    );
    const legacyChan = legacyRes.body.tasks.find(
      (t: { id: string }) => t.id === 'chan0001',
    );
    expect(legacyGate.nextRunAt).toEqual(expect.any(Number));
    expect(legacyGate.gateSchedulingUnsupported).toBeUndefined();
    expect(legacyChan.channelDeliveryUnsupported).toBeUndefined();
  });
});
