/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type Response } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { DaemonLogger } from '../daemon-logger.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { registerSessionRoutes } from './session.js';

describe('POST /session optional initial displayName', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  async function createFixture(options?: {
    attached?: boolean;
    updateMetadataImpl?: (
      sessionId: string,
      metadata: { displayName?: string; titleSource?: 'manual' | 'auto' },
      context?: { clientId?: string },
    ) => { displayName?: string };
  }) {
    const baseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'session-route-initial-title-'),
    );
    tempDirs.push(baseDir);
    const workspaceCwd = path.join(baseDir, 'project');
    const runtimeBaseDir = path.join(baseDir, 'runtime');
    await fs.mkdir(workspaceCwd, { recursive: true });

    const spawnOrAttach = vi.fn(async () => ({
      sessionId: 'sess-initial-title-1',
      workspaceCwd,
      attached: options?.attached ?? false,
      clientId: 'client-create-1',
      createdAt: '2026-12-17T00:00:00.000Z',
    }));

    const updateSessionMetadata = vi.fn(
      options?.updateMetadataImpl ??
        ((
          _sessionId: string,
          metadata: { displayName?: string; titleSource?: 'manual' | 'auto' },
        ) => ({
          displayName: metadata.displayName?.trim(),
        })),
    );

    const bridge = {
      spawnOrAttach,
      updateSessionMetadata,
    } as unknown as AcpSessionBridge;

    const warn = vi.fn();
    const daemonLog = {
      info: vi.fn(),
      warn,
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as DaemonLogger;

    const rt = {
      workspaceId: 'primary',
      workspaceCwd,
      primary: true,
      bridge,
      sessionRuntimeBaseDir: runtimeBaseDir,
      trusted: true,
      routeFileSystemFactory: {
        forRequest: vi.fn(),
        assertCanWrite: vi.fn(),
      } as WorkspaceFileSystemFactory,
    } as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([rt]);
    registerSessionRoutes(app, {
      boundWorkspace: workspaceCwd,
      bridge,
      workspaceRegistry: registry,
      archiveCoordinator: {
        runSharedMany: async (_sessionIds, fn) => await fn(),
      } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError: (res: Response, err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        res.status(500).json({ error: message });
      },
      daemonLog,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });

    return {
      app,
      workspaceCwd,
      spawnOrAttach,
      updateSessionMetadata,
      warn,
    };
  }

  it('keeps default behavior unchanged when displayName is omitted', async () => {
    const { app, workspaceCwd, spawnOrAttach, updateSessionMetadata } =
      await createFixture();

    const res = await request(app).post('/session').send({ cwd: workspaceCwd });

    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe('sess-initial-title-1');
    expect(res.body.displayName).toBeUndefined();
    expect(spawnOrAttach).toHaveBeenCalledOnce();
    expect(updateSessionMetadata).not.toHaveBeenCalled();
  });

  it('applies displayName atomically on fresh spawn with default titleSource auto and echoes it', async () => {
    const { app, workspaceCwd, updateSessionMetadata } = await createFixture();

    const res = await request(app)
      .post('/session')
      .send({ cwd: workspaceCwd, displayName: '  Fix mobile header  ' });

    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Fix mobile header');
    expect(updateSessionMetadata).toHaveBeenCalledExactlyOnceWith(
      'sess-initial-title-1',
      {
        displayName: '  Fix mobile header  ',
        titleSource: 'auto',
      },
      { clientId: 'client-create-1' },
    );
  });

  it('preserves explicit titleSource manual when carried across /clear', async () => {
    const { app, workspaceCwd, updateSessionMetadata } = await createFixture();

    const res = await request(app).post('/session').send({
      cwd: workspaceCwd,
      displayName: 'Carried Title',
      titleSource: 'manual',
    });

    expect(res.status).toBe(200);
    expect(res.body.displayName).toBe('Carried Title');
    expect(updateSessionMetadata).toHaveBeenCalledExactlyOnceWith(
      'sess-initial-title-1',
      {
        displayName: 'Carried Title',
        titleSource: 'manual',
      },
      { clientId: 'client-create-1' },
    );
  });

  it('truncates displayName longer than 256 UTF-16 code units matching PATCH metadata', async () => {
    const { app, workspaceCwd, updateSessionMetadata } = await createFixture();
    const longTitle = 'a'.repeat(300);

    const res = await request(app)
      .post('/session')
      .send({ cwd: workspaceCwd, displayName: longTitle });

    expect(res.status).toBe(200);
    expect(res.body.displayName).toHaveLength(256);
    expect(updateSessionMetadata).toHaveBeenCalledWith(
      'sess-initial-title-1',
      {
        displayName: 'a'.repeat(256),
        titleSource: 'auto',
      },
      { clientId: 'client-create-1' },
    );
  });

  it('does not overwrite an existing session title when POST /session attaches instead of spawning', async () => {
    const { app, workspaceCwd, updateSessionMetadata } = await createFixture({
      attached: true,
    });

    const res = await request(app).post('/session').send({
      cwd: workspaceCwd,
      sessionScope: 'single',
      displayName: 'Should not overwrite',
    });

    expect(res.status).toBe(200);
    expect(res.body.attached).toBe(true);
    expect(res.body.displayName).toBeUndefined();
    expect(updateSessionMetadata).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'non-string displayName',
      payload: { displayName: 42 },
      field: 'displayName',
    },
    {
      label: 'empty displayName',
      payload: { displayName: '' },
      field: 'displayName',
    },
    {
      label: 'whitespace-only displayName',
      payload: { displayName: '   \t ' },
      field: 'displayName',
    },
    {
      label: 'C0 control character in displayName',
      payload: { displayName: 'bad\nname' },
      field: 'displayName',
    },
    {
      label: 'DEL character in displayName',
      payload: { displayName: 'bad\x7fname' },
      field: 'displayName',
    },
    {
      label: 'invalid titleSource value',
      payload: { displayName: 'Valid', titleSource: 'user' },
      field: 'titleSource',
    },
    {
      label: 'titleSource without displayName',
      payload: { titleSource: 'manual' },
      field: 'titleSource',
    },
  ])(
    'rejects $label with 400 invalid_metadata before spawning a session',
    async ({ payload, field }) => {
      const { app, workspaceCwd, spawnOrAttach, updateSessionMetadata } =
        await createFixture();

      const res = await request(app)
        .post('/session')
        .send({ cwd: workspaceCwd, ...payload });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_metadata',
        field,
      });
      expect(spawnOrAttach).not.toHaveBeenCalled();
      expect(updateSessionMetadata).not.toHaveBeenCalled();
    },
  );

  it('keeps the created session 200 without displayName if updateSessionMetadata throws', async () => {
    const { app, workspaceCwd, warn } = await createFixture({
      updateMetadataImpl: () => {
        throw new Error('bridge busy');
      },
    });

    const res = await request(app)
      .post('/session')
      .send({ cwd: workspaceCwd, displayName: 'Fallback title' });

    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe('sess-initial-title-1');
    expect(res.body.displayName).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      'failed to apply initial displayName on session create',
      expect.objectContaining({
        route: 'POST /session',
        sessionId: 'sess-initial-title-1',
        error: 'bridge busy',
      }),
    );
  });
});
