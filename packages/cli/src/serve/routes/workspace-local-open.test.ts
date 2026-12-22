/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtemp,
  realpath,
  rm,
  writeFile,
  symlink,
  mkdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceFileSystemFactory } from '../fs/index.js';
import {
  localFileApplications,
  openWithApplication,
  revealLocalFile,
} from '../local-file-applications.js';
import { describe, it, expect, vi } from 'vitest';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { registerWorkspaceLocalOpenRoutes } from './workspace-local-open.js';
import { LocalPathOpenUnavailableError } from '../local-path-open.js';
import type {
  WorkspaceEntry,
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

vi.mock('../local-file-applications.js', () => ({
  localFileApplications: vi.fn(),
  openWithApplication: vi.fn(),
  revealLocalFile: vi.fn(),
}));

const WS_CWD = '/workspace/primary';

function makeRuntime(
  overrides: Partial<WorkspaceRuntime> = {},
): WorkspaceRuntime {
  return {
    workspaceId: 'primary-id',
    workspaceCwd: WS_CWD,
    primary: true,
    trusted: true,
    ...overrides,
  } as WorkspaceRuntime;
}

function createMockRegistry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  const entries = runtimes.map(
    (runtime) =>
      ({
        workspaceId: runtime.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        state: 'active',
        current: { runtime },
      }) as unknown as WorkspaceEntry,
  );
  return {
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
    listEntries: () => entries,
  } as unknown as WorkspaceRegistry;
}

function createApp(
  deps: {
    runtimes?: WorkspaceRuntime[];
    localFileOpenAvailable?: boolean;
    trustedLoopbackMode?: boolean;
    mutate?: (opts?: { strict?: boolean }) => RequestHandler;
    openPathLocally?: (path: string) => Promise<void>;
    openTerminalLocally?: (path: string) => Promise<void>;
  } = {},
) {
  const app = express();
  app.use(express.json());
  registerWorkspaceLocalOpenRoutes(app, {
    localFileOpenAvailable: deps.localFileOpenAvailable,
    trustedLoopbackMode: deps.trustedLoopbackMode,
    workspaceRegistry: createMockRegistry(deps.runtimes ?? [makeRuntime()]),
    mutate:
      deps.mutate ??
      (() => (_req, _res, next) => {
        next();
      }),
    ...(deps.openPathLocally ? { openPathLocally: deps.openPathLocally } : {}),
    ...(deps.openTerminalLocally
      ? { openTerminalLocally: deps.openTerminalLocally }
      : {}),
  });
  return app;
}

describe('POST /workspaces/:workspace/open', () => {
  it('opens the resolved workspace cwd and reports opened=true', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ openPathLocally });

    const res = await request(app).post('/workspaces/primary-id/open');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'workspace-local-open',
      opened: true,
      target: 'folder',
    });
    expect(openPathLocally).toHaveBeenCalledWith(WS_CWD);
  });

  it('resolves the workspace by absolute cwd too', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ openPathLocally });

    const res = await request(app).post(
      `/workspaces/${encodeURIComponent(WS_CWD)}/open`,
    );

    expect(res.status).toBe(200);
    expect(openPathLocally).toHaveBeenCalledWith(WS_CWD);
  });

  it('returns 501 when the host cannot open a GUI', async () => {
    const app = createApp({
      openPathLocally: vi
        .fn()
        .mockRejectedValue(new LocalPathOpenUnavailableError('no display')),
    });

    const res = await request(app).post('/workspaces/primary-id/open');

    expect(res.status).toBe(501);
    expect(res.body).toEqual({
      error: 'Local path open is unavailable',
      code: 'local_path_open_unavailable',
    });
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('local path open unavailable: no display'),
    );
  });

  it('returns 500 when the handoff fails unexpectedly', async () => {
    const app = createApp({
      openPathLocally: vi.fn().mockRejectedValue(new Error('boom')),
    });

    const res = await request(app).post('/workspaces/primary-id/open');

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('local_path_open_failed');
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('local path open failed: boom'),
    );
  });

  it('rejects an unknown workspace with workspace_mismatch', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ openPathLocally });

    const res = await request(app).post('/workspaces/unknown-id/open');

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
    expect(openPathLocally).not.toHaveBeenCalled();
  });

  it('rejects an untrusted workspace without opening anything', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({
      runtimes: [makeRuntime({ trusted: false })],
      openPathLocally,
    });

    const res = await request(app).post('/workspaces/primary-id/open');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(openPathLocally).not.toHaveBeenCalled();
  });

  it('applies the mutate middleware', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({
      openPathLocally,
      mutate: () => (_req, res) => {
        res.status(401).json({ code: 'token_required' });
      },
    });

    const res = await request(app).post('/workspaces/primary-id/open');

    expect(res.status).toBe(401);
    expect(openPathLocally).not.toHaveBeenCalled();
  });

  it('dispatches target=terminal to the terminal handoff', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const openTerminalLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ openPathLocally, openTerminalLocally });

    const res = await request(app)
      .post('/workspaces/primary-id/open')
      .send({ target: 'terminal' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'workspace-local-open',
      opened: true,
      target: 'terminal',
    });
    expect(openTerminalLocally).toHaveBeenCalledWith(WS_CWD);
    expect(openPathLocally).not.toHaveBeenCalled();
  });

  it('treats an absent or unrecognized target as folder', async () => {
    const openPathLocally = vi.fn().mockResolvedValue(undefined);
    const openTerminalLocally = vi.fn().mockResolvedValue(undefined);
    const app = createApp({ openPathLocally, openTerminalLocally });

    const empty = await request(app)
      .post('/workspaces/primary-id/open')
      .send({});
    const other = await request(app)
      .post('/workspaces/primary-id/open')
      .send({ target: 'files' });

    expect(empty.body.target).toBe('folder');
    expect(other.body.target).toBe('folder');
    expect(openPathLocally).toHaveBeenCalledTimes(2);
    expect(openTerminalLocally).not.toHaveBeenCalled();
  });

  it('returns 501 when the host cannot open a terminal', async () => {
    const app = createApp({
      openTerminalLocally: vi
        .fn()
        .mockRejectedValue(
          new LocalPathOpenUnavailableError('no terminal emulator'),
        ),
    });

    const res = await request(app)
      .post('/workspaces/primary-id/open')
      .send({ target: 'terminal' });

    expect(res.status).toBe(501);
    expect(res.body).toEqual({
      error: 'Local path open is unavailable',
      code: 'local_path_open_unavailable',
    });
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining(
        'local path open unavailable: no terminal emulator',
      ),
    );
  });

  it('returns 500 when the terminal handoff fails unexpectedly', async () => {
    const app = createApp({
      openTerminalLocally: vi.fn().mockRejectedValue(new Error('boom')),
    });

    const res = await request(app)
      .post('/workspaces/primary-id/open')
      .send({ target: 'terminal' });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('local_path_open_failed');
  });
});

describe('POST /workspaces/:workspace/open-file', () => {
  const route = '/workspaces/other/open-file';
  const player = {
    id: 'player',
    name: 'Player',
    path: '/Applications/Player.app',
    isDefault: true,
  };
  async function setup() {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'local-open-')));
    const file = join(cwd, 'dog clip.mp4');
    await writeFile(file, 'video');
    const runtime = makeRuntime({
      primary: false,
      workspaceId: 'other',
      workspaceCwd: cwd,
      routeFileSystemFactory: createWorkspaceFileSystemFactory({
        boundWorkspaces: [cwd],
        trusted: true,
        emit: () => {},
      }),
    });
    const openPathLocally = vi.fn();
    const deps = {
      runtimes: [makeRuntime(), runtime],
      openPathLocally,
      trustedLoopbackMode: true,
      localFileOpenAvailable: true,
    };
    vi.mocked(localFileApplications).mockResolvedValue([player]);
    return { cwd, file, openPathLocally, app: createApp(deps), deps };
  }

  it('uses the selected workspace and exposes only compatible application metadata', async ({
    onTestFinished,
  }) => {
    const { cwd, file, openPathLocally, app } = await setup();
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const send = (action: string, applicationId?: string) =>
      request(app)
        .post(route)
        .send({ action, path: 'dog clip.mp4', applicationId });
    const list = await send('applications');
    expect(list.status).toBe(200);
    expect(list.body.applications).toEqual([
      { id: 'player', name: 'Player', isDefault: true },
    ]);
    expect(openPathLocally).not.toHaveBeenCalled();
    expect((await send('open')).status).toBe(200);
    expect(openPathLocally).toHaveBeenCalledWith(file);
    expect((await send('open', 'player')).status).toBe(200);
    expect(openWithApplication).toHaveBeenCalledWith(file, player);
    expect((await send('reveal')).status).toBe(200);
    expect(revealLocalFile).toHaveBeenCalledWith(file);
    expect((await send('open', '/bin/sh')).status).toBe(400);
    expect(openWithApplication).toHaveBeenCalledTimes(1);
  });

  it('rejects disallowed origins, non-operators, unavailable hosts and unsafe paths', async ({
    onTestFinished,
  }) => {
    const { cwd, file, openPathLocally, app, deps } = await setup();
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const body = { path: 'dog clip.mp4', action: 'open' };
    await request(app)
      .post(route)
      .set('Origin', 'https://outside.example')
      .send(body)
      .expect(403);
    for (const deny of [
      { localFileOpenAvailable: false },
      { trustedLoopbackMode: false },
    ]) {
      await request(createApp({ ...deps, ...deny }))
        .post(route)
        .send(body)
        .expect(403);
    }
    await mkdir(join(cwd, 'folder.mp4'));
    if (process.platform !== 'win32') {
      await symlink(file, join(cwd, 'link.mp4'));
      await request(app)
        .post(route)
        .send({ ...body, path: 'link.mp4' })
        .expect(403);
    }
    for (const path of [
      file,
      '../movie.mp4',
      'folder/../dog clip.mp4',
      'run.command',
      'movie.mp4.exe',
    ]) {
      await request(app)
        .post(route)
        .send({ ...body, path })
        .expect(400);
    }
    await request(app)
      .post(route)
      .send({ ...body, path: 'folder.mp4' })
      .expect(403);
    expect(openPathLocally).not.toHaveBeenCalled();
  });
});
