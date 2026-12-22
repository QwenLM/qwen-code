/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type Request } from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readCronTasks,
  writeCronTasks,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { registerScheduledTasksRoutes } from './scheduled-tasks.js';

const { stderrLines, changeLinkMock } = vi.hoisted(() => ({
  stderrLines: [] as string[],
  changeLinkMock: vi.fn(),
}));

vi.mock(
  '@qwen-code/serve/support/utils/stdioHelpers.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
    >()),
    writeStderrLine: (line: string) => stderrLines.push(line),
  }),
);

vi.mock('./pr-link-lifecycle.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./pr-link-lifecycle.js')>()),
  changeLink: (...args: unknown[]) => changeLinkMock(...args),
}));

function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}

const SESSION_ID = '10000000-0000-4000-8000-000000000001';

describe('scheduled-tasks PR lifecycle routes', () => {
  let workspaceDir: string;
  let runtimeBaseDir: string;
  let bridge: Record<string, unknown>;
  let runtime: WorkspaceRuntime;
  let resolveLiveSessionOwner: ReturnType<typeof vi.fn>;
  let app: express.Express;

  beforeEach(() => {
    stderrLines.length = 0;
    changeLinkMock.mockReset();
    workspaceDir = mkdtempSync(path.join(tmpdir(), 'st-pr-lifecycle-ws-'));
    runtimeBaseDir = mkdtempSync(path.join(tmpdir(), 'st-pr-lifecycle-rt-'));
    bridge = {
      getSessionSummary: vi.fn(() => ({
        sessionId: SESSION_ID,
        workspaceCwd: workspaceDir,
      })),
    };
    runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: workspaceDir,
      sessionRuntimeBaseDir: runtimeBaseDir,
      primary: true,
      trusted: true,
      provenance: 'configured',
      bridge,
    } as unknown as WorkspaceRuntime;
    resolveLiveSessionOwner = vi.fn(() => ({
      kind: 'found' as const,
      runtime,
    }));
    app = express();
    app.use(express.json());
    registerScheduledTasksRoutes(app, {
      boundWorkspace: workspaceDir,
      mutate: () => (_req, _res, next) => next(),
      safeBody,
      bridge: bridge as never,
      getRuntime: () => runtime,
      workspaceRegistry: {
        resolveLiveSessionOwner: resolveLiveSessionOwner as never,
      } as never,
    });
  });

  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(runtimeBaseDir, { recursive: true, force: true });
  });

  it('rejects malformed lifecycle body with 400', async () => {
    const res = await request(app)
      .post('/scheduled-tasks/task-1/pr-lifecycle')
      .send({ action: 'invalid', sessionId: SESSION_ID, revision: 'r1' });
    expect(res.status).toBe(400);
    expect(changeLinkMock).not.toHaveBeenCalled();
  });

  it('returns 409 when live watch owner is missing or untrusted', async () => {
    resolveLiveSessionOwner.mockReturnValueOnce({ kind: 'not_found' });
    const res = await request(app)
      .post('/scheduled-tasks/task-1/pr-lifecycle')
      .send({ action: 'pause', sessionId: SESSION_ID, revision: 'r1' });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Live watch owner unavailable');
    // The client localizes only the stale-revision race, so this refusal must
    // not carry that code.
    expect(res.body.code).toBeUndefined();
  });

  it('maps non-SessionNotFoundError thrown by resolveLiveSessionOwner to 500 with code and route stderr', async () => {
    resolveLiveSessionOwner.mockImplementationOnce(() => {
      throw new Error('bridge disconnected');
    });
    const res = await request(app)
      .post('/scheduled-tasks/task-1/pr-lifecycle')
      .send({ action: 'pause', sessionId: SESSION_ID, revision: 'r1' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Failed to update scheduled task',
      code: 'scheduled_tasks_write_failed',
    });
    expect(
      stderrLines.some((line) =>
        line.includes('POST /scheduled-tasks/task-1/pr-lifecycle failed:'),
      ),
    ).toBe(true);
  });

  it('returns 204 when changeLink mutates and 409 when revision is stale', async () => {
    changeLinkMock.mockResolvedValueOnce(true);
    const ok = await request(app)
      .post('/scheduled-tasks/task-1/pr-lifecycle')
      .send({ action: 'pause', sessionId: SESSION_ID, revision: 'r1' });
    expect(ok.status).toBe(204);

    changeLinkMock.mockResolvedValueOnce(false);
    const stale = await request(app)
      .post('/scheduled-tasks/task-1/pr-lifecycle')
      .send({ action: 'pause', sessionId: SESSION_ID, revision: 'r-stale' });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('pr_lifecycle_stale_revision');
  });

  it('clears prLink when PATCH edits gate or prompt on a linked task', async () => {
    await Storage.runWithResolvedRuntimeBaseDir(runtimeBaseDir, async () => {
      await writeCronTasks(workspaceDir, [
        {
          id: 'task-linked',
          cron: '*/5 * * * *',
          prompt: 'original prompt',
          recurring: true,
          enabled: true,
          createdAt: Date.now(),
          lastFiredAt: null,
          sessionId: SESSION_ID,
          prLink: {
            url: 'https://github.com/o/r/pull/7',
            owner: 'a'.repeat(64),
            changedAt: Date.now(),
            state: 'active',
          },
        },
      ]);
    });

    const res = await request(app)
      .patch('/scheduled-tasks/task-linked')
      .send({ prompt: 'edited prompt' });
    expect(res.status).toBe(200);

    const after = await Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () => readCronTasks(workspaceDir),
    );
    expect(after[0]?.prompt).toBe('edited prompt');
    expect(after[0]?.prLink).toBeUndefined();
  });
});
