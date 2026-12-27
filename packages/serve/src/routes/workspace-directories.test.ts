/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  sendBridgeError as sendBridgeErrorResponse,
  type SendBridgeError,
} from '../server/error-response.js';
import {
  readEffectiveWorkspaceDirectories,
  registerWorkspaceDirectoriesRoutes,
} from './workspace-directories.js';

let scratch: string;
let workspace: string;

beforeEach(async () => {
  // Canonicalize the temp root: macOS `os.tmpdir()` returns `/var/...` while
  // the route resolves entries through `realpath` (`/private/var/...`).
  scratch = await fsp.realpath(
    await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-dirs-')),
  );
  workspace = path.join(scratch, 'ws');
  await fsp.mkdir(workspace);
});

afterEach(async () => {
  await fsp.rm(scratch, { recursive: true, force: true });
});

function makeApp(
  options: {
    trusted?: boolean;
    workspaceCwd?: string;
    invoke?: ReturnType<typeof vi.fn>;
    runtimeEnv?: Readonly<Record<string, string | undefined>>;
    envMode?: 'parent-process' | 'runtime-overlay';
    sshWorkspace?: { host: string; directory: string };
    sendBridgeError?: SendBridgeError;
  } = {},
) {
  const invoke = options.invoke ?? vi.fn();
  const workspaceCwd = options.workspaceCwd ?? workspace;
  const runtime = {
    workspaceCwd,
    trusted: options.trusted ?? true,
    bridge: { invokeWorkspaceCommand: invoke },
    routeFileSystemFactory: { sshWorkspace: options.sshWorkspace },
    env: {
      mode: options.envMode ?? 'runtime-overlay',
      overlayKeys: Object.keys(options.runtimeEnv ?? {}),
      effectiveEnv: options.runtimeEnv ?? process.env,
    },
  };
  const entry = {
    workspaceId: 'ws-1',
    workspaceCwd,
    state: 'active',
    current: { runtime },
    primary: true,
    removable: false,
    internal: false,
  };
  const registry = {
    getEntryByWorkspaceId: (id: string) =>
      id === 'ws-1' || id === workspaceCwd ? entry : undefined,
    getEntryByWorkspaceCwd: (cwd: string) =>
      cwd === workspaceCwd ? entry : undefined,
    listEntries: () => [entry],
  };
  const app = express();
  app.use(express.json());
  registerWorkspaceDirectoriesRoutes(app, {
    workspaceRegistry: registry as never,
    mutate: () => (_req, _res, next) => next(),
    ...(options.sendBridgeError
      ? { sendBridgeError: options.sendBridgeError as never }
      : {}),
  });
  return { app, invoke };
}

async function writeWorkspaceSettings(directories: string[]): Promise<void> {
  await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
  await fsp.writeFile(
    path.join(workspace, '.qwen', 'settings.json'),
    JSON.stringify({ context: { includeDirectories: directories } }),
  );
}

describe('GET /workspaces/:workspace/directories', () => {
  it('lists the workspace-scope extra directories', async () => {
    const extra = path.join(scratch, 'extra');
    await fsp.mkdir(extra);
    await writeWorkspaceSettings([extra]);
    const { app } = makeApp();

    const res = await request(app).get('/workspaces/ws-1/directories');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      primaryDirectory: workspace,
      directories: [extra],
    });
  });

  it('returns an empty list when the key is absent', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/workspaces/ws-1/directories');
    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([]);
  });

  it('resolves a relative persisted entry for display', async () => {
    const extra = path.join(scratch, 'extra');
    await fsp.mkdir(extra);
    await writeWorkspaceSettings([path.relative(workspace, extra)]);
    const { app } = makeApp();

    const res = await request(app).get('/workspaces/ws-1/directories');

    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([extra]);
  });

  it('resolves a variable that only the selected runtime environment defines', async () => {
    const outside = path.join(scratch, 'outside');
    await fsp.mkdir(outside);
    await writeWorkspaceSettings(['${QWEN_TEST_EXTRA_DIR}']);
    // The daemon process must not carry the variable: only the runtime
    // overlay (a workspace `.env`) defines it for the sessions.
    expect(process.env['QWEN_TEST_EXTRA_DIR']).toBeUndefined();
    const { app } = makeApp({
      runtimeEnv: {
        ...process.env,
        QWEN_TEST_EXTRA_DIR: outside,
      } as NodeJS.ProcessEnv,
    });

    const res = await request(app).get('/workspaces/ws-1/directories');

    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([outside]);
  });

  it('refuses an untrusted workspace', async () => {
    const { app } = makeApp({ trusted: false });
    const res = await request(app).get('/workspaces/ws-1/directories');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
  });

  it('refuses an SSH workspace', async () => {
    // Registration rewrites an `ssh://` URL to a local mirror directory, so a
    // production SSH workspace reaches this route with a plain local cwd and
    // only the runtime's own SSH marker distinguishes it.
    const { app } = makeApp({
      sshWorkspace: { host: 'host', directory: '/srv/ws' },
    });
    const res = await request(app).get('/workspaces/ws-1/directories');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('directory_management_unsupported');
  });
});

describe('POST /workspaces/:workspace/directories', () => {
  it('forwards an absolute path to the runtime', async () => {
    const extra = path.join(scratch, 'extra');
    const invoke = vi.fn().mockResolvedValue({
      primaryDirectory: workspace,
      directories: [extra],
      changed: true,
      warnings: [],
    });
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: extra });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ directories: [extra], changed: true });
    expect(invoke).toHaveBeenCalledWith(
      expect.stringContaining('workspace/directories'),
      { action: 'add', path: extra },
    );
  });

  it('rejects a relative path before reaching the runtime', async () => {
    const invoke = vi.fn();
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: 'extra' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('maps a primary-directory add to 400', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(
        new Error(
          'The primary workspace directory is already part of the workspace',
        ),
        {
          code: -32602,
          data: { errorKind: 'primary_directory' },
        },
      ),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: workspace });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('primary_directory');
  });

  it('maps a missing directory to 404', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(new Error('Directory not found'), {
        code: -32002,
        data: { errorKind: 'directory_not_found' },
      }),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: path.join(scratch, 'missing') });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('directory_not_found');
  });

  it('delegates unclassified bridge failures to the shared mapper', async () => {
    // A freshly opened workspace spawns its control channel on the first
    // mutation; that spawn can time out or be refused while the child starts,
    // which carries none of this route's error kinds. The shared mapper owns
    // those retryable semantics (503/504 + Retry-After), so the fallback must
    // reach it instead of collapsing into a flat 500 runtime_error.
    const shared = vi.fn(sendBridgeErrorResponse);
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('AcpSessionBridge spawn timed out'));
    const { app } = makeApp({ invoke, sendBridgeError: shared });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: path.join(scratch, 'extra') });

    expect(shared).toHaveBeenCalledOnce();
    expect(res.status).not.toBe(200);
  });

  it('maps restrictive sandbox to 409', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(new Error('Restrictive sandbox mode active'), {
        code: -32003,
        data: { errorKind: 'restrictive_sandbox' },
      }),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: path.join(scratch, 'extra') });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('restrictive_sandbox');
  });
});

describe('DELETE /workspaces/:workspace/directories', () => {
  it('forwards the remove action with the query path', async () => {
    const extra = path.join(scratch, 'extra');
    const invoke = vi.fn().mockResolvedValue({
      primaryDirectory: workspace,
      directories: [],
      changed: true,
      warnings: [],
    });
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .delete('/workspaces/ws-1/directories')
      .query({ path: extra });

    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([]);
    expect(invoke).toHaveBeenCalledWith(
      expect.stringContaining('workspace/directories'),
      { action: 'remove', path: extra },
    );
  });

  it('forwards a relative removal path', async () => {
    const invoke = vi.fn().mockResolvedValue({
      primaryDirectory: workspace,
      directories: [],
      changed: true,
      warnings: [],
    });
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .delete('/workspaces/ws-1/directories')
      .query({ path: '../extra' });

    expect(res.status).toBe(200);
    expect(invoke).toHaveBeenCalledWith(
      expect.stringContaining('workspace/directories'),
      { action: 'remove', path: '../extra' },
    );
  });

  it('maps a primary-directory removal to 400', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(
        new Error('The primary workspace directory cannot be removed'),
        {
          code: -32602,
          data: { errorKind: 'initial_directory' },
        },
      ),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .delete('/workspaces/ws-1/directories')
      .query({ path: workspace });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('initial_directory');
  });

  it('rejects a missing query path', async () => {
    const { app } = makeApp();
    const res = await request(app).delete('/workspaces/ws-1/directories');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });
});

describe('readEffectiveWorkspaceDirectories', () => {
  function isolatedEnvironment(
    overrides: Record<string, string> = {},
  ): NodeJS.ProcessEnv {
    return {
      QWEN_HOME: path.join(scratch, 'qwen-home'),
      QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(scratch, 'system.json'),
      QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
        scratch,
        'system-defaults.json',
      ),
      ...overrides,
    };
  }

  it('memoizes until a settings file changes', async () => {
    const first = path.join(scratch, 'aaaa');
    const second = path.join(scratch, 'bbbb');
    await fsp.mkdir(first);
    await fsp.mkdir(second);
    await writeWorkspaceSettings([first]);
    const settingsFile = path.join(workspace, '.qwen', 'settings.json');
    const stampTime = new Date('2026-01-01T00:00:00.000Z');
    await fsp.utimes(settingsFile, stampTime, stampTime);
    const before = await fsp.stat(settingsFile);
    // A fresh isolated environment per test keeps the per-environment
    // cache from leaking across cases and keeps operator-configured
    // system settings out of the exact-equality assertions.
    const environment = isolatedEnvironment();

    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([first]);

    // Same stamp (mtime and size restored): the cached list is served
    // without re-reading the snapshot.
    await writeWorkspaceSettings([second]);
    await fsp.utimes(settingsFile, before.atime, before.mtime);
    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([first]);

    // A changed stamp invalidates the cache.
    const later = new Date(before.mtimeMs + 60_000);
    await fsp.utimes(settingsFile, later, later);
    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([second]);
  });

  async function writeSettingsFile(
    file: string,
    directories: string[],
  ): Promise<void> {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(
      file,
      JSON.stringify({ context: { includeDirectories: directories } }),
    );
  }

  it('invalidates when a system or system-defaults settings file changes', async () => {
    const first = path.join(scratch, 'notes1');
    const second = path.join(scratch, 'notes2');
    const third = path.join(scratch, 'notes3');
    const fourth = path.join(scratch, 'notes4');
    for (const dir of [first, second, third, fourth]) {
      await fsp.mkdir(dir);
    }
    const environment = isolatedEnvironment();
    const systemFile = environment['QWEN_CODE_SYSTEM_SETTINGS_PATH']!;
    const defaultsFile = environment['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!;
    await writeSettingsFile(defaultsFile, [first]);
    await writeSettingsFile(systemFile, [second]);

    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([first, second]);

    await writeSettingsFile(systemFile, [second, third]);
    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([first, second, third]);

    await writeSettingsFile(defaultsFile, [first, fourth]);
    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([first, fourth, second, third]);
  });

  it('invalidates when QWEN_HOME uses a home-relative spelling', async () => {
    const first = path.join(scratch, 'notes1');
    const second = path.join(scratch, 'notes2');
    await fsp.mkdir(first);
    await fsp.mkdir(second);
    const fakeHome = path.join(scratch, 'home');
    const userSettings = path.join(fakeHome, 'custom', 'settings.json');
    await writeSettingsFile(userSettings, [first]);
    const environment = isolatedEnvironment({ QWEN_HOME: '~/custom' });
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('USERPROFILE', fakeHome);
    try {
      expect(
        readEffectiveWorkspaceDirectories(workspace, environment, true),
      ).toEqual([first]);

      await writeSettingsFile(userSettings, [first, second]);
      expect(
        readEffectiveWorkspaceDirectories(workspace, environment, true),
      ).toEqual([first, second]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('invalidates when the same environment object is mutated in place', async () => {
    const first = path.join(scratch, 'notes1');
    const second = path.join(scratch, 'notes2');
    await fsp.mkdir(first);
    await fsp.mkdir(second);
    await writeWorkspaceSettings(['${EXTRA_DIR}']);
    const environment = isolatedEnvironment({ EXTRA_DIR: first });

    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([first]);

    environment['EXTRA_DIR'] = second;
    expect(
      readEffectiveWorkspaceDirectories(workspace, environment, true),
    ).toEqual([second]);
  });
});
