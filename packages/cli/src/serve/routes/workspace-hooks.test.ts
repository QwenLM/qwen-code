/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { loadSettings } from '../../config/settings.js';
import type { WorkspaceSettingsWrites } from '../workspace-service/types.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { computeHookKey } from '../hooks-management-contract.js';
import { registerWorkspaceHooksRoutes } from './workspace-hooks.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

let home: string;
let workspace: string;
let secondary: string;
let prevHome: string | undefined;

const target = { type: 'command', command: 'echo target', name: 'tgt' };
const sibling = { type: 'command', command: 'echo sibling', name: 'sib' };
const targetKey = computeHookKey('PreToolUse', 'Bash', target);

function writeUserSettings(settings: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(home, 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

function readUserSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
}

function writeSettings(dir: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.qwen', 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

function readSettings(dir: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(dir, '.qwen', 'settings.json'), 'utf8'),
  );
}

function makeBridge(overrides: { reloadFails?: boolean } = {}) {
  return {
    invokeWorkspaceCommand: vi.fn(async () => {
      if (overrides.reloadFails) throw new Error('no live channel');
      return { reloaded: true };
    }),
    publishWorkspaceEvent: vi.fn(),
    knownClientIds: () => new Set<string>(),
  };
}

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  primary: boolean,
  bridge: ReturnType<typeof makeBridge>,
  guard = createWorkspaceGenerationGuard(),
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    trusted,
    primary,
    bridge,
    generationGuard: guard,
    env: { mode: 'parent-process', overlayKeys: [] },
  } as unknown as WorkspaceRuntime;
}

function makeApp(
  overrides: {
    primaryReloadFails?: boolean;
    secondaryReloadFails?: boolean;
    primaryGuardClosed?: boolean;
    secondaryGuardClosed?: boolean;
    secondaryTrusted?: boolean;
  } = {},
) {
  const app = express();
  app.use(express.json());
  const primaryBridge = makeBridge({
    reloadFails: overrides.primaryReloadFails,
  });
  const secondaryBridge = makeBridge({
    reloadFails: overrides.secondaryReloadFails,
  });
  const primaryGuard = createWorkspaceGenerationGuard();
  if (overrides.primaryGuardClosed) primaryGuard.close();
  const secondaryGuard = createWorkspaceGenerationGuard();
  if (overrides.secondaryGuardClosed) secondaryGuard.close();
  const registry = createWorkspaceRegistry([
    makeRuntime('primary', workspace, true, true, primaryBridge, primaryGuard),
    makeRuntime(
      'secondary',
      secondary,
      overrides.secondaryTrusted ?? true,
      false,
      secondaryBridge,
      secondaryGuard,
    ),
  ]);
  const mutate = vi.fn(
    (_opts?: { strict?: boolean }) =>
      (_req: express.Request, _res: express.Response, next: () => void) =>
        next(),
  );
  // Real persistence under a fresh load, mirroring the daemon's locked
  // read-modify-write (function form included).
  const persistSettings = vi.fn(
    async (
      ws: string,
      writes: WorkspaceSettingsWrites,
      assertOpen?: () => void,
    ) => {
      assertOpen?.();
      const fresh = loadSettings(ws, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      });
      const resolved = typeof writes === 'function' ? writes(fresh) : writes;
      fresh.setValues(resolved, undefined, assertOpen);
    },
  );
  registerWorkspaceHooksRoutes(app, {
    boundWorkspace: workspace,
    primaryBridge: primaryBridge as never,
    workspaceRegistry: registry,
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSettings,
    captureGenerationAssertion: () => () => primaryGuard.assertOpen(),
  });
  return {
    app,
    mutate,
    persistSettings,
    primaryBridge,
    primaryGuard,
    secondaryBridge,
    secondaryGuard,
  };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-routes-home-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-routes-ws-'));
  secondary = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-routes-2nd-'));
  prevHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = home;
  mockedHome.dir = home;
  writeUserSettings({
    hooks: {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo u' }] }],
    },
  });
  writeSettings(workspace, {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [target, sibling] }] },
  });
  writeSettings(secondary, {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [target] }] },
  });
});

afterEach(() => {
  if (prevHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevHome;
  mockedHome.dir = '';
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.rmSync(secondary, { recursive: true, force: true });
});

describe('PATCH /workspace/hooks/state (primary)', () => {
  it('writes disableAllHooks to user scope, reloads and broadcasts', async () => {
    const { app, primaryBridge, persistSettings } = makeApp();
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disableAllHooks: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ scope: 'user', reloaded: true });
    expect(readUserSettings()['disableAllHooks']).toBe(true);
    expect(readSettings(workspace)['disableAllHooks']).toBeUndefined();
    expect(primaryBridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: workspace },
    );
    expect(primaryBridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings_changed',
        data: { key: 'hooks', scope: 'user' },
      }),
    );
    expect(persistSettings).toHaveBeenCalledTimes(1);
  });

  it('batch-disables and enables hook keys in workspace scope', async () => {
    const { app } = makeApp();
    const disabled = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1', 'k2', 'k1'] });
    expect(disabled.status).toBe(200);
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['k1', 'k2']);
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', enable: ['k1'] });
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['k2']);
  });

  it('rejects an empty change and malformed key lists', async () => {
    const { app, persistSettings } = makeApp();
    expect(
      (
        await request(app)
          .patch('/workspace/hooks/state')
          .send({ scope: 'user' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch('/workspace/hooks/state')
          .send({ scope: 'user', disable: 'k1' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch('/workspace/hooks/state')
          .send({ scope: 'user', disableAllHooks: 'yes' })
      ).status,
    ).toBe(400);
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('answers reloaded:false on a cold daemon but still persists and notifies', async () => {
    const { app, primaryBridge } = makeApp({ primaryReloadFails: true });
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(res.status).toBe(200);
    expect(res.body.reloaded).toBe(false);
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['k1']);
    expect(primaryBridge.publishWorkspaceEvent).toHaveBeenCalled();
  });

  it('fails closed when the primary generation is closed', async () => {
    const { app, persistSettings } = makeApp({ primaryGuardClosed: true });
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('requests strict mutation gating', async () => {
    const { app, mutate } = makeApp();
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(mutate).toHaveBeenCalledWith({ strict: true });
  });
});

describe('DELETE /workspace/hooks (primary)', () => {
  it('removes exactly one hook and keeps the sibling', async () => {
    const { app } = makeApp();
    const res = await request(app).delete('/workspace/hooks').send({
      scope: 'workspace',
      hookKey: targetKey,
      eventName: 'PreToolUse',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hookKey: targetKey, reloaded: true });
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)[
        'PreToolUse'
      ],
    ).toEqual([{ matcher: 'Bash', hooks: [sibling] }]);
  });

  it('answers 404 for an unknown key without writing', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .delete('/workspace/hooks')
      .send({ scope: 'workspace', hookKey: 'v1:PreToolUse:Bash:0' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('hook_not_found');
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)[
        'PreToolUse'
      ],
    ).toEqual([{ matcher: 'Bash', hooks: [target, sibling] }]);
  });

  it('deletes a user-scope hook without touching the workspace file', async () => {
    const userHook = { type: 'command', command: 'echo u' };
    const userKey = computeHookKey('PreToolUse', undefined, userHook);
    const { app } = makeApp();
    const res = await request(app)
      .delete('/workspace/hooks')
      .send({ scope: 'user', hookKey: userKey });
    expect(res.status).toBe(200);
    expect(readUserSettings()['hooks']).toBeUndefined();
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)[
        'PreToolUse'
      ],
    ).toEqual([{ matcher: 'Bash', hooks: [target, sibling] }]);
  });
});

describe('workspace-qualified hooks writes', () => {
  it('writes workspace scope on the resolved runtime only', async () => {
    const { app, secondaryBridge, primaryBridge } = makeApp();
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(200);
    expect(
      (readSettings(secondary)['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['k9']);
    expect(readSettings(workspace)['hooks']).not.toHaveProperty('disabled');
    expect(secondaryBridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: secondary },
    );
    expect(primaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalled();
  });

  it('refuses user scope with 400 and never touches the global file', async () => {
    const { app, persistSettings } = makeApp();
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'user', disableAllHooks: true });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_scope');
    expect(readUserSettings()['disableAllHooks']).toBeUndefined();
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('refuses user-scope delete on the qualified surface', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .delete(`/workspaces/${encodeURIComponent(secondary)}/hooks`)
      .send({ scope: 'user', hookKey: targetKey });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_scope');
  });

  it('deletes precisely on the qualified surface', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .delete(`/workspaces/${encodeURIComponent(secondary)}/hooks`)
      .send({ scope: 'workspace', hookKey: targetKey });
    expect(res.status).toBe(200);
    expect(readSettings(secondary)['hooks']).toBeUndefined();
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)[
        'PreToolUse'
      ],
    ).toEqual([{ matcher: 'Bash', hooks: [target, sibling] }]);
  });

  it('rejects an untrusted runtime with 403', async () => {
    const { app, persistSettings } = makeApp({ secondaryTrusted: false });
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('rejects an unknown workspace with 400', async () => {
    const { app } = makeApp();
    const res = await request(app)
      .patch('/workspaces/not-registered/hooks/state')
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(400);
  });

  it('fails closed when the runtime generation is closed', async () => {
    const { app, persistSettings } = makeApp({ secondaryGuardClosed: true });
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(503);
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('surfaces a generation closed mid-persist as 503 without writing', async () => {
    const { app, persistSettings, secondaryGuard } = makeApp();
    persistSettings.mockImplementationOnce(
      async (
        _ws: string,
        _writes: WorkspaceSettingsWrites,
        assertOpen?: () => void,
      ) => {
        secondaryGuard.close();
        assertOpen?.();
      },
    );
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(readSettings(secondary)['hooks']).not.toHaveProperty('disabled');
  });
});

describe('generation-closed error mapping', () => {
  it('maps WorkspaceGenerationClosedError to the unavailable response', async () => {
    const { app } = makeApp({ primaryGuardClosed: true });
    const res = await request(app)
      .delete('/workspace/hooks')
      .send({ scope: 'workspace', hookKey: targetKey });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(new WorkspaceGenerationClosedError().code).toBe(
      'workspace_generation_closed',
    );
  });
});

describe('user-scope fan-out across runtimes', () => {
  it('reloads and notifies every non-primary runtime after a user-scope PATCH', async () => {
    const { app, primaryBridge, secondaryBridge } = makeApp();
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disableAllHooks: true });
    expect(res.status).toBe(200);
    expect(primaryBridge.invokeWorkspaceCommand).toHaveBeenCalledTimes(1);
    expect(secondaryBridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: secondary },
    );
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings_changed',
        data: { key: 'hooks', scope: 'user' },
      }),
    );
  });

  it('fans a user-scope DELETE out to the sibling runtime as well', async () => {
    const userHook = { type: 'command', command: 'echo u' };
    const { app, secondaryBridge } = makeApp();
    const res = await request(app)
      .delete('/workspace/hooks')
      .send({
        scope: 'user',
        hookKey: computeHookKey('PreToolUse', undefined, userHook),
      });
    expect(res.status).toBe(200);
    expect(secondaryBridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceHooksReload,
      { cwd: secondary },
    );
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalled();
  });

  it('keeps a workspace-scope write on the target runtime', async () => {
    const { app, secondaryBridge } = makeApp();
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(res.status).toBe(200);
    expect(secondaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('a dead sibling does not fail the write or stop the broadcast', async () => {
    const { app, secondaryBridge } = makeApp({ secondaryReloadFails: true });
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disableAllHooks: true });
    expect(res.status).toBe(200);
    expect(res.body.reloaded).toBe(true);
    expect(readUserSettings()['disableAllHooks']).toBe(true);
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalled();
  });
});

describe('generation closed after the write landed', () => {
  it('primary surface answers 503 and skips the reload', async () => {
    const { app, persistSettings, primaryGuard, primaryBridge } = makeApp();
    const original = persistSettings.getMockImplementation()!;
    persistSettings.mockImplementation(
      async (
        ws: string,
        writes: WorkspaceSettingsWrites,
        assertOpen?: () => void,
      ) => {
        await original(ws, writes, assertOpen);
        primaryGuard.close();
      },
    );
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(primaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  it('qualified surface answers 503 and skips the reload', async () => {
    const { app, persistSettings, secondaryGuard, secondaryBridge } = makeApp();
    const original = persistSettings.getMockImplementation()!;
    persistSettings.mockImplementation(
      async (
        ws: string,
        writes: WorkspaceSettingsWrites,
        assertOpen?: () => void,
      ) => {
        await original(ws, writes, assertOpen);
        secondaryGuard.close();
      },
    );
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(secondaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });
});
