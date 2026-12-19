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
import {
  loadSettings,
  readSettingsSnapshot,
  SETTINGS_VERSION,
} from '@qwen-code/settings/config/settings.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { createMutationGate } from '../auth.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrites,
} from '../workspace-service/types.js';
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
    JSON.stringify({ $version: SETTINGS_VERSION, ...settings }, null, 2),
  );
}

function readUserSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
}

function writeSettings(dir: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.qwen', 'settings.json'),
    JSON.stringify({ $version: SETTINGS_VERSION, ...settings }, null, 2),
  );
}

function readSettings(dir: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(dir, '.qwen', 'settings.json'), 'utf8'),
  );
}

function makeBridge(
  overrides: { reloadFails?: boolean; clientIds?: string[] } = {},
) {
  return {
    invokeWorkspaceCommand: vi.fn(async () => {
      if (overrides.reloadFails) throw new Error('no live channel');
      return { reloaded: true };
    }),
    publishWorkspaceEvent: vi.fn(),
    knownClientIds: () => new Set<string>(overrides.clientIds ?? []),
  };
}

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  primary: boolean,
  bridge: ReturnType<typeof makeBridge>,
  guard = createWorkspaceGenerationGuard(),
  envOverride?: WorkspaceRuntime['env'],
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    trusted,
    primary,
    bridge,
    generationGuard: guard,
    env: envOverride ?? {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: primary
        ? { ...process.env, HOOK_A: 'primary' }
        : { ...process.env, HOOK_A: 'one', HOOK_B: 'two' },
    },
  } as unknown as WorkspaceRuntime;
}

function makeApp(
  overrides: {
    primaryReloadFails?: boolean;
    secondaryReloadFails?: boolean;
    primaryGuardClosed?: boolean;
    secondaryGuardClosed?: boolean;
    secondaryTrusted?: boolean;
    primaryTrusted?: boolean;
    tokenConfigured?: boolean;
    primaryClientIds?: string[];
    secondaryClientIds?: string[];
    secondaryEnv?: WorkspaceRuntime['env'];
    extraRuntimes?: WorkspaceRuntime[];
  } = {},
) {
  const app = express();
  app.use(express.json());
  const primaryBridge = makeBridge({
    reloadFails: overrides.primaryReloadFails,
    clientIds: overrides.primaryClientIds,
  });
  const secondaryBridge = makeBridge({
    reloadFails: overrides.secondaryReloadFails,
    clientIds: overrides.secondaryClientIds,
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
      overrides.secondaryEnv,
    ),
    ...(overrides.extraRuntimes ?? []),
  ]);
  const mutate = createMutationGate({
    tokenConfigured: overrides.tokenConfigured ?? true,
    requireAuth: false,
  });
  // Real persistence under a fresh load, mirroring the daemon's locked
  // read-modify-write (function form included).
  const persistSettings = vi.fn(
    async (
      ws: string,
      writes: WorkspaceSettingsWrites,
      assertOpen?: () => void,
      environment?: Readonly<NodeJS.ProcessEnv>,
    ) => {
      assertOpen?.();
      const trusted =
        ws === workspace
          ? (overrides.primaryTrusted ?? true)
          : ws === secondary
            ? (overrides.secondaryTrusted ?? true)
            : true;
      const fresh = environment
        ? readSettingsSnapshot(ws, { environment, workspaceTrusted: trusted })
        : loadSettings(ws, {
            skipLoadEnvironment: true,
            skipWorkspaceSettings: !trusted,
            workspaceTrusted: trusted,
          });
      const resolved = typeof writes === 'function' ? writes(fresh) : writes;
      fresh.setValues(resolved, undefined, assertOpen);
    },
  );
  registerWorkspaceHooksRoutes(app, {
    boundWorkspace: workspace,
    isWorkspaceTrusted: () => overrides.primaryTrusted ?? true,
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
    registry,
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
  it('hot-reloads the user master switch and still broadcasts on an untrusted primary', async () => {
    const { app, primaryBridge, persistSettings } = makeApp({
      primaryTrusted: false,
    });
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disableAllHooks: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      scope: 'user',
      reloaded: true,
    });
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

  it('clears a project hook disabled in both user and workspace owner scopes', async () => {
    writeUserSettings({ hooks: { disabled: [targetKey] } });
    writeSettings(workspace, {
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [target] }],
        disabled: [targetKey],
      },
    });
    const { app } = makeApp();
    const user = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', enable: [targetKey] });
    expect(user.status).toBe(200);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown> | undefined)?.[
        'disabled'
      ],
    ).toBeUndefined();
    const workspaceRes = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', enable: [targetKey] });
    expect(workspaceRes.status).toBe(200);
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)['disabled'],
    ).toBeUndefined();
  });

  it('batch-disables and enables hook keys in workspace scope', async () => {
    const { app } = makeApp();
    const disabled = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1', 'k2', 'k1'] });
    expect(disabled.status).toBe(200);
    expect(disabled.body).toEqual({ scope: 'workspace', reloaded: true });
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

  it('accepts long matcher keys for disable, enable and delete but bounds the key count', async () => {
    const matcher = 'X'.repeat(735);
    const hookKey = computeHookKey('PreToolUse', matcher, target);
    expect(hookKey.length).toBeGreaterThan(512);
    writeSettings(workspace, {
      hooks: { PreToolUse: [{ matcher, hooks: [target] }] },
    });
    const { app } = makeApp();
    const scope = 'workspace';
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, disable: Array(1001).fill('k') })
      .expect(400);
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, disable: ['ok', ''] })
      .expect(400);
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, disable: ['ok', 42] })
      .expect(400);
    const atLimit = Array.from({ length: 1000 }, (_, i) => `k-${i}`);
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, disable: atLimit })
      .expect(200);
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, enable: atLimit })
      .expect(200);
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, disable: [hookKey] })
      .expect(200);
    expect(readSettings(workspace)['hooks']).toMatchObject({
      disabled: [hookKey],
    });
    await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope, enable: [hookKey] })
      .expect(200);
    await request(app)
      .delete('/workspace/hooks')
      .send({ scope, hookKey })
      .expect(200);
    expect(readSettings(workspace)['hooks']).toBeUndefined();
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

  it('honors a negative child reload result and still notifies', async () => {
    const { app, primaryBridge } = makeApp();
    primaryBridge.invokeWorkspaceCommand.mockResolvedValueOnce({
      reloaded: false,
    });
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ scope: 'workspace', reloaded: false });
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

  it.each(['user', 'workspace'])(
    'rejects enable in %s when only the other scope holds the key',
    async (scope) => {
      const seed = { hooks: { disabled: [targetKey] } };
      if (scope === 'user') writeSettings(workspace, seed);
      else writeUserSettings(seed);
      const before = [readUserSettings(), readSettings(workspace)];
      const { app, primaryBridge } = makeApp();
      const res = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope, enable: [targetKey], disableAllHooks: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('hook_disabled_in_other_scope');
      expect([readUserSettings(), readSettings(workspace)]).toEqual(before);
      expect(primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    },
  );

  it('ignores global git user/system rows a sibling runtime reports', async () => {
    writeUserSettings({
      hooks: {
        disabled: ['tgt', targetKey],
        PreToolUse: [{ matcher: 'Bash', hooks: [target] }],
      },
    });
    const { app, secondaryBridge } = makeApp();
    (
      secondaryBridge as unknown as {
        queryWorkspaceStatus: ReturnType<typeof vi.fn>;
      }
    ).queryWorkspaceStatus = vi.fn(async () => ({
      hooks: [{ source: 'user', hookKey: targetKey, config: { name: 'tgt' } }],
    }));
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', enable: [targetKey] });
    expect(res.status).toBe(200);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
    ).toBeUndefined();
  });

  it('keeps a name entry the live runtime reports for an extension hook', async () => {
    writeUserSettings({
      hooks: {
        disabled: ['tgt', targetKey],
        PreToolUse: [{ matcher: 'Bash', hooks: [target] }],
      },
    });
    const { app, primaryBridge } = makeApp();
    (
      primaryBridge as unknown as {
        queryWorkspaceStatus: ReturnType<typeof vi.fn>;
      }
    ).queryWorkspaceStatus = vi.fn(async () => ({
      hooks: [
        { source: 'extensions', config: { name: 'tgt' } },
        { source: 'extensions', config: { name: 'other' } },
      ],
    }));
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', enable: [targetKey] });
    expect(res.status).toBe(200);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['tgt']);
  });

  it('keeps a shared name entry for a project hook an untrusted runtime reports', async () => {
    writeUserSettings({
      hooks: {
        disabled: ['tgt'],
        PreToolUse: [{ matcher: 'Bash', hooks: [target] }],
      },
    });
    const { app, primaryBridge } = makeApp({ primaryTrusted: false });
    (
      primaryBridge as unknown as {
        queryWorkspaceStatus: ReturnType<typeof vi.fn>;
      }
    ).queryWorkspaceStatus = vi.fn(async () => ({
      hooks: [
        { source: 'project', hookKey: targetKey, config: { name: 'tgt' } },
      ],
    }));
    const res = await request(app).delete('/workspace/hooks').send({
      scope: 'user',
      hookKey: targetKey,
    });
    expect(res.status).toBe(200);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['tgt']);
  });
});

describe('hooks write boundaries', () => {
  it.each(['patch', 'delete'] as const)(
    'rejects %s on an untrusted primary workspace before persistence',
    async (method) => {
      const { app, persistSettings } = makeApp({ primaryTrusted: false });
      const res = await request(app)
        [method](
          method === 'patch' ? '/workspace/hooks/state' : '/workspace/hooks',
        )
        .send({ scope: 'workspace', disable: ['k1'], hookKey: targetKey });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      expect(persistSettings).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['patch', 'primary'],
    ['delete', 'primary'],
    ['patch', 'qualified'],
    ['delete', 'qualified'],
  ] as const)(
    'strictly gates %s on the %s surface',
    async (method, surface) => {
      const { app, persistSettings } = makeApp({ tokenConfigured: false });
      const base =
        surface === 'primary'
          ? '/workspace'
          : `/workspaces/${encodeURIComponent(secondary)}`;
      const res = await request(app)
        [method](`${base}/hooks${method === 'patch' ? '/state' : ''}`)
        .send({ scope: 'workspace', disable: ['k1'], hookKey: targetKey });
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('token_required');
      expect(persistSettings).not.toHaveBeenCalled();
    },
  );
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

  it('refuses a v1 key shared by hooks differing only in if', async () => {
    const hooks = [
      { ...target, if: 'Bash(git *)' },
      { ...target, if: 'Bash(npm *)' },
    ];
    const seed = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks }] } };
    writeSettings(workspace, seed);
    const { app, primaryBridge } = makeApp();
    const res = await request(app).delete('/workspace/hooks').send({
      scope: 'workspace',
      hookKey: targetKey,
      eventName: 'PreToolUse',
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ambiguous_hook_key');
    expect(readSettings(workspace)).toEqual({
      $version: SETTINGS_VERSION,
      ...seed,
    });
    expect(primaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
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
  it('reports requiresRestart when clearing the master switch cannot reload live sessions', async () => {
    writeSettings(secondary, { disableAllHooks: true });
    const { app, secondaryBridge } = makeApp({ secondaryReloadFails: true });
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disableAllHooks: false, disable: ['k9'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      scope: 'workspace',
      reloaded: false,
      requiresRestart: true,
    });
    expect(readSettings(secondary)).toMatchObject({
      disableAllHooks: false,
      hooks: { disabled: ['k9'] },
    });
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalled();
  });

  it('uses the primary runtime overlay rather than the daemon environment on primary deletes', async () => {
    writeSettings(workspace, {
      hooks: {
        PreToolUse: [{ hooks: [{ type: 'prompt', prompt: 'echo ${HOOK_A}' }] }],
      },
    });
    const { app } = makeApp();
    const hookKey = computeHookKey('PreToolUse', undefined, {
      type: 'prompt',
      prompt: 'echo primary',
    });
    await request(app)
      .delete('/workspace/hooks')
      .send({ scope: 'workspace', hookKey })
      .expect(200);
    expect(readSettings(workspace)['hooks']).toBeUndefined();
  });

  it('deletes by the selected environment when the primary resolves the same key to the opposite position', async () => {
    vi.stubEnv('HOOK_A', 'two');
    vi.stubEnv('HOOK_B', 'one');
    try {
      const first = { type: 'prompt', prompt: 'echo ${HOOK_A}' };
      const second = { type: 'prompt', prompt: 'echo ${HOOK_B}' };
      writeSettings(secondary, {
        hooks: { PreToolUse: [{ hooks: [first, second] }] },
      });
      const { app } = makeApp();
      const res = await request(app)
        .delete(`/workspaces/${encodeURIComponent(secondary)}/hooks`)
        .send({
          scope: 'workspace',
          hookKey: computeHookKey('PreToolUse', undefined, {
            type: 'prompt',
            prompt: 'echo two',
          }),
        });
      expect(res.status).toBe(200);
      expect(readSettings(secondary)['hooks']).toEqual({
        PreToolUse: [{ hooks: [first] }],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('writes workspace scope on the resolved runtime only', async () => {
    const { app, secondaryBridge, primaryBridge, persistSettings } = makeApp();
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(200);
    expect(
      (readSettings(secondary)['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual(['k9']);
    expect(persistSettings.mock.calls[0][3]).toMatchObject({
      HOOK_A: 'one',
      HOOK_B: 'two',
    });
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
    const persist = persistSettings.getMockImplementation()!;
    persistSettings.mockImplementationOnce(async (...args) => {
      secondaryGuard.close();
      await persist(...args);
    });
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(readSettings(secondary)['hooks']).not.toHaveProperty('disabled');
  });
});

describe('generation-closed error mapping', () => {
  it('unwraps a generation closure from the settings persistence error', async () => {
    const { app, persistSettings, primaryBridge } = makeApp();
    persistSettings.mockRejectedValueOnce(
      new WorkspaceSettingsPartialPersistError(
        'persist failed',
        [],
        new WorkspaceGenerationClosedError(),
      ),
    );
    const res = await request(app)
      .delete('/workspace/hooks')
      .send({ scope: 'workspace', hookKey: targetKey });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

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
    expect(res.body.reloaded).toBe(true);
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

  it('stores a user-tier key written at workspace scope in the workspace file only', async () => {
    // The write surface edits the named list by key; core's HookRegistry decides
    // reach, and a workspace list only addresses project hooks. The entry is
    // therefore inert for this user hook, and the read surface keeps reporting
    // it enabled (pinned in workspace-hooks-status.test.ts). What the write must
    // not do is spill the key into the file that DOES own the hook.
    const userKey = computeHookKey('PreToolUse', undefined, {
      type: 'command',
      command: 'echo u',
    });
    const { app } = makeApp();
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'workspace', disable: [userKey] });
    expect(res.status).toBe(200);
    expect(
      (readSettings(workspace)['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([userKey]);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
    ).toBeUndefined();
  });

  it('accepts a secondary workspace X-Qwen-Client-Id on user-scope writes and rejects it on workspace writes', async () => {
    const { app, secondaryBridge } = makeApp({
      primaryClientIds: ['client-primary'],
      secondaryClientIds: ['client-secondary'],
    });
    const ok = await request(app)
      .patch('/workspace/hooks/state')
      .set('X-Qwen-Client-Id', 'client-secondary')
      .send({ scope: 'user', disable: ['k1'] });
    expect(ok.status).toBe(200);
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ originatorClientId: 'client-secondary' }),
    );
    const rejected = await request(app)
      .patch('/workspace/hooks/state')
      .set('X-Qwen-Client-Id', 'client-secondary')
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(rejected.status).toBe(400);
    expect(rejected.body.code).toBe('invalid_client_id');
  });

  it('keeps runtime-overlay isolated with an empty snapshot env when effectiveEnv is absent', async () => {
    const { app, persistSettings } = makeApp({
      secondaryEnv: { mode: 'runtime-overlay', overlayKeys: [] },
    });
    persistSettings.mockResolvedValueOnce(undefined);
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k1'] });
    expect(res.status).toBe(200);
    expect(persistSettings).toHaveBeenCalledWith(
      secondary,
      expect.any(Function),
      expect.any(Function),
      {},
    );
  });

  it('fans out non-primary user-scope reloads in parallel so a slow sibling does not block a fast one', async () => {
    const third = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-route-ws3-'));
    try {
      const order: string[] = [];
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const thirdBridge = makeBridge();
      thirdBridge.invokeWorkspaceCommand.mockImplementation(async () => {
        order.push('reload:fast');
        return { reloaded: true };
      });
      thirdBridge.publishWorkspaceEvent.mockImplementation(() => {
        order.push('publish:fast');
      });
      const { app, secondaryBridge } = makeApp({
        extraRuntimes: [makeRuntime('third', third, true, false, thirdBridge)],
      });
      secondaryBridge.invokeWorkspaceCommand.mockImplementation(async () => {
        order.push('reload:slow:start');
        await slowGate;
        order.push('reload:slow:end');
        return { reloaded: true };
      });
      secondaryBridge.publishWorkspaceEvent.mockImplementation(() => {
        order.push('publish:slow');
      });
      const pending = request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', disable: ['k1'] })
        .then((res) => res);
      await vi.waitFor(() => expect(order).toContain('publish:fast'));
      expect(order).not.toContain('publish:slow');
      releaseSlow();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(order.indexOf('publish:fast')).toBeLessThan(
        order.indexOf('publish:slow'),
      );
    } finally {
      fs.rmSync(third, { recursive: true, force: true });
    }
  });

  it('returns reloaded:true on user-scope writes when a sibling runtime is merely cold (SessionNotFoundError)', async () => {
    const { app, primaryBridge, secondaryBridge } = makeApp();
    secondaryBridge.invokeWorkspaceCommand.mockRejectedValueOnce(
      new SessionNotFoundError('no live session'),
    );
    const mixed = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disable: ['k1'] });
    expect(mixed.status).toBe(200);
    expect(mixed.body).toEqual({ scope: 'user', reloaded: true });

    // When every runtime is cold, reloaded stays false.
    primaryBridge.invokeWorkspaceCommand.mockRejectedValueOnce(
      new SessionNotFoundError('no live session'),
    );
    secondaryBridge.invokeWorkspaceCommand.mockRejectedValueOnce(
      new SessionNotFoundError('no live session'),
    );
    const allCold = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disable: ['k2'] });
    expect(allCold.status).toBe(200);
    expect(allCold.body).toEqual({ scope: 'user', reloaded: false });
  });

  it('skips sshWorkspace siblings during user-scope fan-out so SSH does not downgrade reloaded', async () => {
    const sshBridge = makeBridge({ reloadFails: true });
    const sshDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-route-ssh-'));
    try {
      const sshRuntime = {
        ...makeRuntime('ssh-ws', sshDir, true, false, sshBridge),
        routeFileSystemFactory: { sshWorkspace: true },
      } as unknown as WorkspaceRuntime;
      const { app } = makeApp({ extraRuntimes: [sshRuntime] });
      const res = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', disable: ['k1'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ scope: 'user', reloaded: true });
      expect(sshBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(sshDir, { recursive: true, force: true });
    }
  });

  it('resolves user-scope http/prompt hooks using environmentWorkspace and expands equivalent keys across runtimes', async () => {
    writeUserSettings({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'http', url: 'https://${HOOK_HOST}/notify' }],
          },
        ],
        UserPromptSubmit: [
          { hooks: [{ type: 'prompt', prompt: '${HOOK_DOCUMENT}' }] },
        ],
      },
    });
    const primaryPromptKey = computeHookKey('UserPromptSubmit', undefined, {
      type: 'prompt',
      prompt: 'primary-prompt.txt',
    });
    const secondaryPromptKey = computeHookKey('UserPromptSubmit', undefined, {
      type: 'prompt',
      prompt: 'secondary-prompt.txt',
    });
    expect(primaryPromptKey).not.toBe(secondaryPromptKey);
    const primaryKey = computeHookKey('PreToolUse', 'Bash', {
      type: 'http',
      url: 'https://primary.example/notify',
    });
    const secondaryKey = computeHookKey('PreToolUse', 'Bash', {
      type: 'http',
      url: 'https://secondary.example/notify',
    });
    expect(primaryKey).not.toBe(secondaryKey);

    vi.stubEnv('HOOK_HOST', 'primary.example');
    vi.stubEnv('HOOK_DOCUMENT', 'primary-prompt.txt');
    try {
      const { app } = makeApp({
        secondaryEnv: {
          mode: 'parent-process',
          overlayKeys: [],
          effectiveEnv: {
            ...process.env,
            HOOK_HOST: 'secondary.example',
            HOOK_DOCUMENT: 'secondary-prompt.txt',
          },
        },
      });
      // Unknown environmentWorkspace is refused with 400 (never silently falls back).
      const badEnv = await request(app).delete('/workspace/hooks').send({
        scope: 'user',
        hookKey: secondaryKey,
        environmentWorkspace: '/no/such/workspace',
      });
      expect(badEnv.status).toBe(400);
      expect(badEnv.body.code).toBe('workspace_mismatch');

      for (const hookKey of [secondaryPromptKey]) {
        const disabled = await request(app)
          .patch('/workspace/hooks/state')
          .send({ scope: 'user', disable: [hookKey] });
        expect(disabled.status).toBe(200);
        expect(
          (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
        ).toEqual([secondaryPromptKey, primaryPromptKey]);
        const enabled = await request(app)
          .patch('/workspace/hooks/state')
          .send({ scope: 'user', enable: [hookKey] });
        expect(enabled.status).toBe(200);
        expect(
          (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
        ).toBeUndefined();
      }
      expect(readUserSettings()).toHaveProperty('hooks.UserPromptSubmit');
      const primaryOnlyPrompt = await request(app)
        .delete('/workspace/hooks')
        .send({ scope: 'user', hookKey: secondaryPromptKey });
      expect(primaryOnlyPrompt.status).toBe(404);
      const deletedPrompt = await request(app).delete('/workspace/hooks').send({
        scope: 'user',
        hookKey: secondaryPromptKey,
        environmentWorkspace: secondary,
      });
      expect(deletedPrompt.status).toBe(200);

      // PATCH disable with secondary's key records both equivalent keys so primary sees it disabled too.
      const patchRes = await request(app)
        .patch('/workspace/hooks/state')
        .send({
          scope: 'user',
          disable: [secondaryKey],
          environmentWorkspace: secondary,
        });
      expect(patchRes.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toEqual([secondaryKey, primaryKey]);

      // PATCH enable with secondary's key clears both equivalent keys.
      const enableRes = await request(app)
        .patch('/workspace/hooks/state')
        .send({
          scope: 'user',
          enable: [secondaryKey],
          environmentWorkspace: secondary,
        });
      expect(enableRes.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toBeUndefined();

      // DELETE clears the alias keys a prior disable recorded for every runtime.
      const disableAgain = await request(app)
        .patch('/workspace/hooks/state')
        .send({
          scope: 'user',
          disable: [secondaryKey],
          environmentWorkspace: secondary,
        });
      expect(disableAgain.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toEqual([secondaryKey, primaryKey]);

      // Without environmentWorkspace (primary-only env), secondary's key 404s.
      const primaryOnlyDel = await request(app)
        .delete('/workspace/hooks')
        .send({ scope: 'user', hookKey: secondaryKey });
      expect(primaryOnlyDel.status).toBe(404);

      // With environmentWorkspace set to the secondary workspace, DELETE finds and removes the entry.
      const delRes = await request(app).delete('/workspace/hooks').send({
        scope: 'user',
        hookKey: secondaryKey,
        environmentWorkspace: secondary,
      });
      expect(delRes.status).toBe(200);
      expect(readUserSettings()['hooks']).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps runtime-overlay isolated, preserves literal command keys, and expands env matchers across runtimes', async () => {
    writeUserSettings({
      hooks: {
        PreToolUse: [
          {
            matcher: '${HOOK_MATCHER}',
            hooks: [
              { type: 'command', command: '${TOOL_DIR}/check.sh' },
              { type: 'http', url: 'https://${HOOK_HOST}/notify' },
            ],
          },
        ],
      },
    });
    vi.stubEnv('HOOK_HOST', 'daemon.example');
    vi.stubEnv('HOOK_MATCHER', 'Bash');
    vi.stubEnv('TOOL_DIR', '/opt/primary');
    try {
      const { app } = makeApp({
        secondaryEnv: {
          mode: 'runtime-overlay',
          overlayKeys: ['HOOK_MATCHER', 'TOOL_DIR'],
          effectiveEnv: { HOOK_MATCHER: 'Edit', TOOL_DIR: '/opt/secondary' },
        },
      });
      const cmdPrimary = computeHookKey('PreToolUse', 'Bash', {
        type: 'command',
        command: '${TOOL_DIR}/check.sh',
      });
      const cmdSecondary = computeHookKey('PreToolUse', 'Edit', {
        type: 'command',
        command: '${TOOL_DIR}/check.sh',
      });
      const httpPrimary = computeHookKey('PreToolUse', 'Bash', {
        type: 'http',
        url: 'https://daemon.example/notify',
      });
      const httpSecondaryLiteral = computeHookKey('PreToolUse', 'Edit', {
        type: 'http',
        url: 'https://${HOOK_HOST}/notify',
      });

      const res = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', disable: [cmdPrimary, httpPrimary] });
      expect(res.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toEqual([cmdPrimary, cmdSecondary, httpPrimary, httpSecondaryLiteral]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('expands a lowercase placeholder alias through the Windows runtime env view', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    writeUserSettings({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'http', url: 'https://${hook_host}/notify' }],
          },
        ],
      },
    });
    vi.stubEnv('HOOK_HOST', 'daemon.example');
    // A Windows runtime looks names up case-insensitively, so its registry
    // keys this hook by the resolved host even though the settings spell the
    // placeholder in lower case.
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const { app } = makeApp({
        secondaryEnv: {
          mode: 'runtime-overlay',
          overlayKeys: ['HOOK_HOST'],
          effectiveEnv: { HOOK_HOST: 'secondary.example' },
        },
      });
      const primaryKey = computeHookKey('PreToolUse', 'Bash', {
        type: 'http',
        url: 'https://daemon.example/notify',
      });
      const secondaryKey = computeHookKey('PreToolUse', 'Bash', {
        type: 'http',
        url: 'https://secondary.example/notify',
      });
      const literalKey = computeHookKey('PreToolUse', 'Bash', {
        type: 'http',
        url: 'https://${hook_host}/notify',
      });
      expect(new Set([primaryKey, secondaryKey, literalKey]).size).toBe(3);

      const res = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', disable: [primaryKey] });
      expect(res.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toEqual([primaryKey, secondaryKey]);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
    }
  });

  it('does not expand a key resolved by unrelated raw hooks in different runtimes', async () => {
    writeUserSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'prompt', prompt: '${HOOK_LEFT}' }] },
          { hooks: [{ type: 'prompt', prompt: '${HOOK_RIGHT}' }] },
        ],
      },
    });
    const wantedKey = computeHookKey('UserPromptSubmit', undefined, {
      type: 'prompt',
      prompt: 'secondary-doc.txt',
    });
    const ambiguousOriginKey = computeHookKey('UserPromptSubmit', undefined, {
      type: 'prompt',
      prompt: 'primary-left.txt',
    });
    expect(wantedKey).not.toBe(ambiguousOriginKey);
    const thirdWorkspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'hooks-third-ws-'),
    );
    vi.stubEnv('HOOK_LEFT', 'primary-left.txt');
    vi.stubEnv('HOOK_RIGHT', 'primary-right.txt');
    try {
      const { app } = makeApp({
        secondaryEnv: {
          mode: 'runtime-overlay',
          overlayKeys: ['HOOK_LEFT', 'HOOK_RIGHT'],
          effectiveEnv: {
            QWEN_HOME: home,
            HOOK_LEFT: 'secondary-doc.txt',
            HOOK_RIGHT: 'secondary-left.txt',
          },
        },
        extraRuntimes: [
          makeRuntime(
            'third-runtime',
            thirdWorkspace,
            true,
            false,
            makeBridge(),
            undefined,
            {
              mode: 'runtime-overlay',
              overlayKeys: ['HOOK_LEFT', 'HOOK_RIGHT'],
              effectiveEnv: {
                QWEN_HOME: home,
                HOOK_LEFT: 'third-left.txt',
                HOOK_RIGHT: 'secondary-doc.txt',
              },
            },
          ),
        ],
      });
      const disabled = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', disable: [wantedKey] });
      expect(disabled.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toEqual([wantedKey]);
      const enabled = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', enable: [wantedKey] });
      expect(enabled.status).toBe(200);
      expect(
        (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
      ).toBeUndefined();

      const deleted = await request(app).delete('/workspace/hooks').send({
        scope: 'user',
        hookKey: wantedKey,
        environmentWorkspace: thirdWorkspace,
      });
      expect(deleted.status).toBe(200);
      expect(readUserSettings()['hooks']).toEqual({
        UserPromptSubmit: [
          { hooks: [{ type: 'prompt', prompt: '${HOOK_LEFT}' }] },
        ],
      });
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(thirdWorkspace, { recursive: true, force: true });
    }
  });

  for (const scenario of [
    {
      name: 'the primary layer is ambiguous',
      primaryLeft: 'echo secondary-doc.txt',
      primaryRight: 'echo secondary-doc.txt',
      secondaryLeft: 'echo alternate-secondary.txt',
      secondaryRight: 'echo alternate-secondary.txt',
      thirdLeft: 'echo secondary-doc.txt',
      thirdRight: 'echo secondary-doc.txt',
    },
    {
      name: 'a secondary runtime layer is ambiguous',
      primaryLeft: 'echo primary-left.txt',
      primaryRight: 'echo primary-right.txt',
      secondaryLeft: 'echo secondary-doc.txt',
      secondaryRight: 'echo secondary-doc.txt',
      thirdLeft: 'echo alternate-third.txt',
      thirdRight: 'echo secondary-doc.txt',
    },
  ]) {
    it(`does not expand another runtime when ${scenario.name}`, async () => {
      writeUserSettings({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'command', command: 'echo ${HOOK_LEFT}' },
                { type: 'command', command: 'echo ${HOOK_RIGHT}' },
              ],
            },
          ],
        },
      });
      const wantedKey = computeHookKey('PreToolUse', 'Bash', {
        type: 'command',
        command: 'echo secondary-doc.txt',
      });
      const thirdWorkspace = fs.mkdtempSync(
        path.join(os.tmpdir(), 'hooks-third-ws-'),
      );
      vi.stubEnv('HOOK_LEFT', scenario.primaryLeft);
      vi.stubEnv('HOOK_RIGHT', scenario.primaryRight);
      try {
        const { app } = makeApp({
          secondaryEnv: {
            mode: 'runtime-overlay',
            overlayKeys: ['HOOK_LEFT', 'HOOK_RIGHT'],
            effectiveEnv: {
              QWEN_HOME: home,
              HOOK_LEFT: scenario.secondaryLeft,
              HOOK_RIGHT: scenario.secondaryRight,
            },
          },
          extraRuntimes: [
            makeRuntime(
              'third-runtime',
              thirdWorkspace,
              true,
              false,
              makeBridge(),
              undefined,
              {
                mode: 'runtime-overlay',
                overlayKeys: ['HOOK_LEFT', 'HOOK_RIGHT'],
                effectiveEnv: {
                  QWEN_HOME: home,
                  HOOK_LEFT: scenario.thirdLeft,
                  HOOK_RIGHT: scenario.thirdRight,
                },
              },
            ),
          ],
        });
        const response = await request(app)
          .patch('/workspace/hooks/state')
          .send({ scope: 'user', disable: [wantedKey] });
        expect(response.status).toBe(200);
        expect(
          (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
        ).toEqual([wantedKey]);
      } finally {
        vi.unstubAllEnvs();
        fs.rmSync(thirdWorkspace, { recursive: true, force: true });
      }
    });
  }

  it('does not expand aliases to a sibling with the same resolved key', async () => {
    writeUserSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'prompt', prompt: '${DOC}' }] },
          { hooks: [{ type: 'prompt', prompt: 'alpha' }] },
        ],
      },
    });
    const dynamicKey = computeHookKey('UserPromptSubmit', undefined, {
      type: 'prompt',
      prompt: 'beta',
    });
    const unrelatedLiteralKey = computeHookKey('UserPromptSubmit', undefined, {
      type: 'prompt',
      prompt: 'alpha',
    });
    expect(dynamicKey).not.toBe(unrelatedLiteralKey);
    vi.stubEnv('DOC', 'alpha');
    const { app } = makeApp({
      secondaryEnv: {
        mode: 'runtime-overlay',
        overlayKeys: ['DOC'],
        effectiveEnv: { QWEN_HOME: home, DOC: 'beta' },
      },
    });

    const disabled = await request(app)
      .patch('/workspace/hooks/state')
      .send({
        scope: 'user',
        disable: [dynamicKey],
        environmentWorkspace: secondary,
      });
    expect(disabled.status).toBe(200);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([dynamicKey]);

    writeUserSettings({ hooks: { disabled: [unrelatedLiteralKey] } });
    const enabled = await request(app)
      .patch('/workspace/hooks/state')
      .send({
        scope: 'user',
        enable: [dynamicKey],
        environmentWorkspace: secondary,
      });
    expect(enabled.status).toBe(200);
    expect(
      (readUserSettings()['hooks'] as Record<string, unknown>)['disabled'],
    ).toEqual([unrelatedLiteralKey]);
  });

  it.each(['primary', 'secondary'])(
    'reports incomplete reload after %s failure but still tries and notifies both',
    async (failed) => {
      const { app, primaryBridge, secondaryBridge } = makeApp({
        primaryReloadFails: failed === 'primary',
        secondaryReloadFails: failed === 'secondary',
      });
      const res = await request(app)
        .patch('/workspace/hooks/state')
        .send({ scope: 'user', disable: ['k1'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ scope: 'user', reloaded: false });
      expect(readUserSettings()['hooks']).toMatchObject({ disabled: ['k1'] });
      for (const bridge of [primaryBridge, secondaryBridge]) {
        expect(bridge.invokeWorkspaceCommand).toHaveBeenCalledTimes(1);
        expect(bridge.publishWorkspaceEvent).toHaveBeenCalledTimes(1);
      }
    },
  );
});

describe('generation closed after the write landed', () => {
  it('answers 503 JSON (not 500) when primaryEntry is transitioning during PATCH or DELETE', async () => {
    const { app, registry, persistSettings } = makeApp();
    registry.beginReplacement(registry.primaryEntry, 'policy-2');
    const patchRes = await request(app)
      .patch('/workspace/hooks/state')
      .send({ scope: 'user', disable: ['k1'] });
    expect(patchRes.status).toBe(503);
    expect(patchRes.body.code).toBe('workspace_runtime_unavailable');
    const delRes = await request(app)
      .delete('/workspace/hooks')
      .send({ scope: 'workspace', hookKey: targetKey });
    expect(delRes.status).toBe(503);
    expect(delRes.body.code).toBe('workspace_runtime_unavailable');
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('refuses cross-workspace environmentWorkspace for scope workspace (400)', async () => {
    const { app, persistSettings } = makeApp();
    const res = await request(app)
      .patch('/workspace/hooks/state')
      .send({
        scope: 'workspace',
        disable: ['k1'],
        environmentWorkspace: secondary,
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_scope');
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('primary surface answers 503 and skips the reload', async () => {
    const { app, persistSettings, primaryGuard, primaryBridge } = makeApp();
    const original = persistSettings.getMockImplementation()!;
    persistSettings.mockImplementation(async (...args) => {
      await original(...args);
      primaryGuard.close();
    });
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
    persistSettings.mockImplementation(async (...args) => {
      await original(...args);
      secondaryGuard.close();
    });
    const res = await request(app)
      .patch(`/workspaces/${encodeURIComponent(secondary)}/hooks/state`)
      .send({ scope: 'workspace', disable: ['k9'] });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(secondaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });
});
