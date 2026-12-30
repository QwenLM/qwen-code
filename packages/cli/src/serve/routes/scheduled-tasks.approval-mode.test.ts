/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Request } from 'express';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { registerScheduledTasksRoutes } from './scheduled-tasks.js';
import { ChannelDeliveryAuthorizationStore } from '../channel-delivery-authorization.js';
import { isolateScheduledTasksSettingsHome } from './scheduled-tasks.test-helpers.js';

vi.mock(
  '@qwen-code/serve/support/utils/stdioHelpers.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
    >()),
    writeStderrLine: vi.fn(),
  }),
);

function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}

describe('scheduled-tasks routes approval mode', () => {
  let app: express.Application;
  let scratch: string;
  let workspace: string;
  let spawnApprovalModes: Array<string | undefined>;
  let restoreEnv: () => void;

  beforeEach(async () => {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'sched-route-mode-'));
    workspace = path.join(scratch, 'workspace');
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(path.join(scratch, 'qwen-home'), { recursive: true });
    restoreEnv = isolateScheduledTasksSettingsHome(scratch);
    Storage.setRuntimeBaseDir(scratch);

    spawnApprovalModes = [];
    let counter = 0;
    const bridge = {
      spawnOrAttach: async (req: { approvalMode?: string }) => {
        spawnApprovalModes.push(req.approvalMode);
        return { sessionId: `stub-sess-${++counter}` };
      },
      sendPrompt: async () => ({ promptId: 'p-1', lastEventId: 0 }),
      closeSession: async () => {},
      subscribeSession: () => () => {},
      getSessionExecutionSnapshot: () => ({ state: 'idle' }),
      sessionExists: () => true,
      getSession: () => undefined,
      isSessionModelApplied: () => false,
    };

    app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: workspace,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      bridge: bridge as never,
      channelDeliveryAuthorizations: new ChannelDeliveryAuthorizationStore(),
    });
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    restoreEnv();
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  it('honors a workspace plan pin on unattended scheduled-task spawns', async () => {
    await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
    await fsp.writeFile(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ tools: { approvalMode: 'plan' } }),
      'utf8',
    );
    const created = await request(app).post('/scheduled-tasks').send({
      cron: '0 * * * *',
      prompt: 'review the next PR',
      sessionMode: 'per_run',
    });
    expect(created.status).toBe(201);
    const run = await request(app).post(
      `/scheduled-tasks/${created.body.id}/run`,
    );
    expect(run.status).toBe(200);
    expect(spawnApprovalModes[0]).toBe('plan');
    expect(spawnApprovalModes[1]).toBe('plan');
  });
});
