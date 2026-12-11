/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import express from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import request from 'supertest';
import {
  getAllowedKeys,
  registerWorkspaceQualifiedSettingsRoutes,
  registerWorkspaceSettingsRoutes,
} from './workspace-settings.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import {
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTINGS,
} from '../../config/settingsUtils.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { WorkspaceSettingsPartialPersistError } from '../workspace-service/types.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { buildAcpModelOptions } from '@qwen-code/serve/support/utils/acpModelUtils.js';

vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return { ...actual, loadSettings: vi.fn() };
});

beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
});

describe('fast-model ACP settings writes', () => {
  const privateUrl = 'https://user:secret@second.example/v1?token=value';
  const modelProviders = {
    openai: [
      { id: 'shared', name: 'First', baseUrl: 'https://first.example/v1' },
      { id: 'shared', name: 'Second', baseUrl: privateUrl },
    ],
  };
  const route = buildAcpModelOptions(
    new ModelsConfig({
      modelProvidersConfig: modelProviders,
    }).getAllConfiguredModels(),
  ).find((option) => option.model.registryBaseUrl === privateUrl)!.modelId;
  const pinned = `openai:shared\0${privateUrl}`;
  const publicPin = 'openai:shared\0https://second.example/v1';

  it.each(['user', 'workspace'])(
    'resolves an exact registered row for %s scope',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp({
        userSettings: { modelProviders },
      });
      const response = await request(app).post('/workspace/settings').send({
        key: 'fastModel',
        scope,
        value: route,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'fastModel',
        pinned,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'fastModel',
        publicPin,
        scope,
        undefined,
      );
      expect(JSON.stringify(response.body)).toContain('second.example');
      expect(JSON.stringify(response.body)).not.toContain('secret');
      expect(JSON.stringify(response.body)).not.toContain('token=value');
    },
  );

  it('uses the selected workspace registry without loading primary environment', async () => {
    const { app, persistSetting } = makeQualifiedApp({
      workspaceCwd: '/selected-workspace',
    });
    vi.mocked(loadSettings).mockImplementation(
      (workspace) =>
        ({
          merged: workspace === '/selected-workspace' ? { modelProviders } : {},
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        key: 'fastModel',
        scope: 'workspace',
        value: route,
      });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'fastModel',
      pinned,
      expect.any(Function),
    );
    expect(loadSettings).toHaveBeenCalledWith('/selected-workspace', {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: false,
      workspaceTrusted: true,
    });
  });

  it('does not persist an unavailable ACP route', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      key: 'fastModel',
      scope: 'workspace',
      value: 'qwen-route:v1:stale',
    });
    expect(response.status).toBe(500);
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });
});

function makeApp(
  overrides: {
    captureGenerationAssertion?: () => (() => void) | undefined;
    afterPersist?: () => void;
    imageSyncStatus?: 'applied' | 'deferred' | 'failed';
    isWorkspaceTrusted?: () => boolean;
    clientId?: string;
    mutate?: (opts?: { strict?: boolean }) => express.RequestHandler;
    userSettings?: Record<string, unknown>;
    workspaceSettings?: Record<string, unknown>;
    generatedUiRuntimes?: (userScope: boolean) => ReadonlyArray<{
      bridge: {
        sessionCount: number;
        invokeWorkspaceCommand: <T>() => Promise<T>;
      };
      workspaceCwd: string;
    }>;
  } = {},
) {
  const app = express();
  app.use(express.json());

  // The route derives the live Session Workflow value from the post-write
  // merged settings, so tests that exercise it seed the scopes `loadSettings`
  // should report. Only applied when seeded, so tests that install their own
  // `loadSettings` mock after makeApp() keep control of it.
  if (overrides.userSettings || overrides.workspaceSettings) {
    const user = structuredClone(overrides.userSettings ?? {});
    const workspace = structuredClone(overrides.workspaceSettings ?? {});
    // Mirror the real merge: a workspace value for a restricted key — either
    // list — is stripped before merging, though the raw workspace scope is
    // still reported under `workspace`.
    const mergeableWorkspace = structuredClone(workspace);
    for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
      delete (mergeableWorkspace as Record<string, unknown>)[key];
    }
    for (const { section, key } of WORKSPACE_RESTRICTED_SETTINGS) {
      const sectionValue = mergeableWorkspace[section];
      if (sectionValue && typeof sectionValue === 'object')
        delete (sectionValue as Record<string, unknown>)[key];
    }
    // Mirror the real precedence (workspace over user), merging one level deep
    // so sibling keys under `experimental` are not lost.
    const merged: Record<string, unknown> = { ...user };
    for (const [key, value] of Object.entries(mergeableWorkspace)) {
      const base = merged[key];
      merged[key] =
        base &&
        typeof base === 'object' &&
        !Array.isArray(base) &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value)
          ? { ...(base as object), ...(value as object) }
          : value;
    }
    vi.mocked(loadSettings).mockReturnValue({
      merged,
      user: { settings: user },
      workspace: { settings: workspace },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
  }

  const persistSetting = vi.fn(async () => {
    overrides.afterPersist?.();
  });
  const syncImageModel = vi
    .fn()
    .mockResolvedValue({ status: overrides.imageSyncStatus ?? 'applied' });
  const updateSessionWorkflow = vi.fn().mockResolvedValue(undefined);
  const broadcastSettingsChanged = vi.fn();
  const updateSiblingSessionWorkflows = vi.fn().mockResolvedValue(undefined);

  const strictMutateHits: string[] = [];
  const mutate =
    overrides.mutate ??
    vi.fn(
      (opts?: { strict?: boolean }) =>
        (
          req: express.Request,
          _res: express.Response,
          next: express.NextFunction,
        ) => {
          if (opts?.strict) {
            strictMutateHits.push(`${req.method} ${req.path}`);
          }
          next();
        },
    );

  registerWorkspaceSettingsRoutes(app, {
    boundWorkspace: '/workspace',
    isWorkspaceTrusted: overrides.isWorkspaceTrusted,
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSetting,
    syncImageModel,
    updateSessionWorkflow,
    updateSiblingSessionWorkflows,
    broadcastSettingsChanged,
    parseAndValidateClientId: () => overrides.clientId,
    captureGenerationAssertion: overrides.captureGenerationAssertion,
    generatedUiRuntimes: overrides.generatedUiRuntimes,
    includeLiveVoice: true,
  });

  return {
    app,
    mutate,
    strictMutateHits,
    persistSetting,
    syncImageModel,
    updateSessionWorkflow,
    updateSiblingSessionWorkflows,
    broadcastSettingsChanged,
  };
}

/** Minimal registry for the workspace-qualified routes. */
function makeQualifiedApp(
  overrides: {
    ssh?: boolean;
    sibling?: 'none' | 'local' | 'idle-local' | 'ssh';
    trusted?: boolean;
    workspaceCwd?: string;
    invokeWorkspaceCommand?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
  } = {},
) {
  const app = express();
  app.use(express.json());
  const reloadModelProviders = vi.fn().mockResolvedValue({ status: 'applied' });
  const persistSetting = vi.fn(async () => {});
  const persistSettings = vi.fn().mockResolvedValue(undefined);
  const invokeWorkspaceCommand =
    overrides.invokeWorkspaceCommand ?? vi.fn().mockResolvedValue(undefined);
  const publishWorkspaceEvent = vi.fn();
  const invalidateServeFeaturesCache = vi.fn();
  const entryFor = (workspaceCwd: string, ssh: boolean, sessionCount = 1) => ({
    state: 'active',
    current: {
      runtime: {
        trusted: overrides.trusted ?? true,
        workspaceCwd,
        routeFileSystemFactory: ssh
          ? {
              sshWorkspace: { host: 'host', directory: '/srv/project' },
            }
          : {},
        bridge: {
          sessionCount,
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
        },
        workspaceService: { reloadModelProviders },
        generationGuard: undefined,
      },
    },
  });
  const primary = entryFor(
    overrides.workspaceCwd ?? '/workspace',
    overrides.ssh === true,
  );
  const secondary =
    overrides.sibling === 'none'
      ? undefined
      : entryFor(
          '/selected-workspace',
          overrides.sibling === 'ssh',
          overrides.sibling === 'idle-local' ? 0 : 1,
        );
  const registry = {
    getEntryByWorkspaceId: (selector: string) =>
      selector === 'primary'
        ? primary
        : selector === 'secondary'
          ? secondary
          : undefined,
    listAll: () =>
      [primary, ...(secondary ? [secondary] : [])].map(
        (entry) => entry.current.runtime,
      ),
  };

  const strictMutateHits: string[] = [];
  registerWorkspaceQualifiedSettingsRoutes(app, {
    mutate: (opts) => (req, _res, next) => {
      if (opts?.strict) {
        strictMutateHits.push(`${req.method} ${req.path}`);
      }
      next();
    },
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSetting,
    persistSettings,
    workspaceRegistry: registry as unknown as Parameters<
      typeof registerWorkspaceQualifiedSettingsRoutes
    >[1]['workspaceRegistry'],
    invalidateServeFeaturesCache,
  });

  return {
    app,
    strictMutateHits,
    reloadModelProviders,
    persistSetting,
    persistSettings,
    invokeWorkspaceCommand,
    publishWorkspaceEvent,
    invalidateServeFeaturesCache,
  };
}

describe('Mods settings', () => {
  it.each([
    { route: '/workspace/settings', scope: 'user', qualified: false },
    {
      route: '/workspaces/primary/settings',
      scope: 'workspace',
      qualified: true,
    },
  ])(
    'serves Mods in $route, whose sessions the Web Shell draws',
    async ({ route, scope, qualified }) => {
      const { app, persistSetting } = qualified
        ? makeQualifiedApp()
        : makeApp();

      const read = await request(app).get(route);
      expect(read.status).toBe(200);
      expect(
        read.body.settings.map((setting: { key: string }) => setting.key),
      ).toContain('experimental.mods');

      const write = await request(app).post(route).send({
        scope,
        key: 'experimental.mods',
        value: true,
      });
      expect(write.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledTimes(1);
    },
  );
});

describe('POST /workspace/settings', () => {
  it.each([
    { state: undefined, sessionCount: 0, activeWork: false, complete: true },
    { state: 'idle', sessionCount: 0, activeWork: false, complete: true },
    { state: 'starting', sessionCount: 0, activeWork: true, complete: false },
    { state: 'active', sessionCount: 1, activeWork: true, complete: false },
  ] as const)(
    'reports Generated UI restart coverage with sibling state $state',
    async ({ state, sessionCount, activeWork, complete }) => {
      const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
        restartRequired: false,
      });
      const siblingCommand = vi
        .fn()
        .mockResolvedValue({ restartRequired: true });
      const primary = {
        workspaceCwd: '/workspace',
        bridge: { sessionCount: 1, invokeWorkspaceCommand },
      };
      const sibling = {
        workspaceCwd: '/sibling',
        bridge: {
          sessionCount,
          getWorkspaceRuntimeLifecycleSnapshot: () => ({
            state: state ?? 'cold',
            runtimeLive: state === 'active' || state === 'idle',
            runtimeEpoch: 1,
            activeWork,
          }),
          invokeWorkspaceCommand: siblingCommand,
        },
      };
      const { app } = makeApp({
        generatedUiRuntimes: (userScope) =>
          userScope && state !== undefined ? [primary, sibling] : [primary],
      });

      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'experimental.generatedUi',
        value: false,
      });

      expect(res.status).toBe(200);
      expect(res.body.requiresRestart).toBe(false);
      if (complete) {
        expect(res.body.restartCheckCoversAllWorkspaces).toBe(true);
      } else {
        expect(res.body).not.toHaveProperty('restartCheckCoversAllWorkspaces');
      }
      expect(invokeWorkspaceCommand).toHaveBeenCalledOnce();
      expect(siblingCommand).not.toHaveBeenCalled();
    },
  );

  it('applies Generated UI to live sessions before announcing the change', async () => {
    const order: string[] = [];
    const runtime = (workspaceCwd: string, answer: unknown) => ({
      workspaceCwd,
      bridge: {
        sessionCount: 1,
        invokeWorkspaceCommand: vi.fn(async () => {
          order.push(`reload ${workspaceCwd}`);
          if (answer instanceof Error) throw answer;
          return { restartRequired: answer };
        }),
      },
    });
    const primary = runtime('/workspace', false);
    const sibling = runtime(
      '/sibling',
      new SessionNotFoundError('workspace-command'),
    );
    const generatedUiRuntimes = vi.fn((userScope: boolean) =>
      userScope ? [primary, sibling] : [primary],
    );
    const { app, broadcastSettingsChanged } = makeApp({
      generatedUiRuntimes: generatedUiRuntimes as never,
    });
    broadcastSettingsChanged.mockImplementation(() => order.push('broadcast'));
    const write = (scope: string, value: boolean) =>
      request(app)
        .post('/workspace/settings')
        .send({ scope, key: 'experimental.generatedUi', value });

    const off = await write('user', false);
    expect(off.status).toBe(200);
    // A runtime without live sessions has nothing to restart.
    expect(off.body.requiresRestart).toBe(false);
    expect(generatedUiRuntimes).toHaveBeenLastCalledWith(true);
    expect(order).toEqual([
      'reload /workspace',
      'reload /sibling',
      'broadcast',
    ]);
    for (const { bridge, workspaceCwd } of [primary, sibling]) {
      expect(bridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: workspaceCwd, generatedUiOnly: true },
      );
    }

    primary.bridge.invokeWorkspaceCommand.mockResolvedValueOnce({
      restartRequired: true,
    } as never);
    const on = await write('workspace', true);
    expect(on.status).toBe(200);
    expect(on.body.requiresRestart).toBe(true);
    expect(generatedUiRuntimes).toHaveBeenCalledWith(false);

    sibling.bridge.invokeWorkspaceCommand.mockRejectedValueOnce(
      new Error('channel closed'),
    );
    const failed = await write('user', false);
    expect(failed.status).toBe(200);
    expect(failed.body.requiresRestart).toBe(true);
  });

  it('updates live sessions when Session Workflow changes', async () => {
    // Seeded as the post-write state: the route reads back the effective value.
    const { app, updateSessionWorkflow } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(updateSessionWorkflow).toHaveBeenCalledWith(true);
  });

  it('still broadcasts when the live Session Workflow push fails after persist', async () => {
    // The persist succeeded (the file now carries the new value) but the
    // push to live sessions failed with a generic transport error (bridge
    // channel closed, push timeout — anything that is not
    // SessionNotFoundError). The requester gets the 500, but every other
    // observer must still hear about the disk change instead of staying
    // stale until the next write or daemon restart.
    const {
      app,
      updateSessionWorkflow,
      broadcastSettingsChanged,
      persistSetting,
    } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });
    updateSessionWorkflow.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'runtime_update_error' });
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(updateSessionWorkflow).toHaveBeenCalledWith(true);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.sessionWorkflow',
      true,
      'workspace',
      undefined,
    );
  });

  it('still fans out a user write when the primary live push fails', async () => {
    const { app, updateSessionWorkflow, updateSiblingSessionWorkflows } =
      makeApp({
        workspaceSettings: { experimental: { sessionWorkflow: true } },
      });
    updateSessionWorkflow.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(500);
    expect(updateSiblingSessionWorkflows).toHaveBeenCalledOnce();
  });

  it('applies the effective value when a user write is shadowed by workspace', async () => {
    // A user-scoped write persists to the user file but stays shadowed by the
    // workspace value, so live sessions must keep following the merged value.
    const { app, updateSessionWorkflow, persistSetting } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'experimental.sessionWorkflow',
      value: false,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalled();
    expect(updateSessionWorkflow).toHaveBeenCalledWith(true);
    expect(updateSessionWorkflow).not.toHaveBeenCalledWith(false);
  });

  it('fans a user-scope Session Workflow write out to sibling workspaces', async () => {
    // A user-scope write lands in the global user file and flips the gate
    // for every workspace; the route must fan the re-derivation out to the
    // non-primary runtimes after the primary push succeeds.
    const { app, updateSiblingSessionWorkflows } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(updateSiblingSessionWorkflows).toHaveBeenCalledTimes(1);
  });

  it('does not fan out a workspace-scope Session Workflow write', async () => {
    // A workspace-scope write only touches this workspace's file; siblings
    // keep their own value, so no fan-out may fire.
    const { app, updateSiblingSessionWorkflows } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(updateSiblingSessionWorkflows).not.toHaveBeenCalled();
  });

  it('holds a second Session Workflow write until the first write finished its live push', async () => {
    // The daemon-side settings lock only covers the persist; the readback +
    // live push happen after it. The route must serialize the whole
    // persist → readback → push critical section per workspace, otherwise a
    // second write's persist + push can overtake the first write's push and
    // live sessions end on a value that contradicts the file.
    const app = express();
    app.use(express.json());

    let diskValue = false;
    vi.mocked(loadSettings).mockImplementation(
      () =>
        ({
          get merged() {
            return { experimental: { sessionWorkflow: diskValue } };
          },
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );

    let releaseFirstPush: (() => void) | undefined;
    const firstPushBlocked = new Promise<void>((resolve) => {
      releaseFirstPush = resolve;
    });
    const persistedValues: boolean[] = [];
    const persistSetting = vi.fn(
      async (
        _workspace: string,
        _scope: SettingScope,
        _key: string,
        value: unknown,
      ) => {
        persistedValues.push(value === true);
        diskValue = value === true;
      },
    );
    const pushedValues: boolean[] = [];
    const updateSessionWorkflow = vi.fn(async (enabled: boolean) => {
      if (pushedValues.length === 0) {
        // Hold the first live push; the second write must not be able to
        // start its persist while this push is still in flight.
        await firstPushBlocked;
      }
      pushedValues.push(enabled);
    });

    registerWorkspaceSettingsRoutes(app, {
      boundWorkspace: '/workspace',
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        req.body && typeof req.body === 'object' ? req.body : {},
      persistSetting,
      updateSessionWorkflow,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
    });

    // supertest requests are lazy until consumed; `.then()` both starts the
    // request and yields a plain promise we can await later.
    const first = request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'experimental.sessionWorkflow',
        value: false,
      })
      .then((res) => res);
    await vi.waitFor(() =>
      expect(updateSessionWorkflow).toHaveBeenCalledTimes(1),
    );

    const second = request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'experimental.sessionWorkflow',
        value: true,
      })
      .then((res) => res);
    // Give the second request time to reach the route handler. Without the
    // write-chain it would persist (and push) right here, overtaking the
    // first write's in-flight push.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(persistSetting).toHaveBeenCalledTimes(1);

    releaseFirstPush!();
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);

    // Persists, readbacks, and pushes all serialized in request order: each
    // push carries its own post-write effective value and the final disk
    // state (true) is the final pushed state.
    expect(persistedValues).toEqual([false, true]);
    expect(pushedValues).toEqual([false, true]);
    expect(diskValue).toBe(true);
  });

  it('exposes the Live shortcut as user-global and rejects generic writes', async () => {
    vi.mocked(loadSettings).mockReturnValue({
      merged: { experimental: { liveVoice: { shortcut: 'Command+W' } } },
      user: {
        settings: {
          experimental: {
            liveVoice: { enabled: true, shortcut: 'Command+E' },
          },
        },
      },
      workspace: {
        settings: {
          experimental: { liveVoice: { shortcut: 'Command+W' } },
        },
      },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
    const { app, persistSetting } = makeApp();

    const read = await request(app).get('/workspace/settings');
    const shortcut = read.body.settings.find(
      (setting: { key?: string }) =>
        setting.key === 'experimental.liveVoice.shortcut',
    );
    expect(shortcut).toMatchObject({
      requiresRestart: false,
      default: 'Command+E',
      values: { effective: 'Command+E', user: 'Command+E' },
    });
    expect(shortcut.values.workspace).toBeUndefined();

    for (const scope of ['user', 'workspace']) {
      const write = await request(app).post('/workspace/settings').send({
        scope,
        key: 'experimental.liveVoice.shortcut',
        value: 'Command+K',
      });
      expect(write.status).toBe(400);
      expect(write.body.code).toBe('live_managed_setting');
    }
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('exposes disabled Live setup settings on the supported WebShell surface', async () => {
    const { app } = makeApp();

    const read = await request(app).get('/workspace/settings');

    expect(
      read.body.settings.map((setting: { key?: string }) => setting.key),
    ).toEqual(
      expect.arrayContaining([
        'experimental.liveVoice.enabled',
        'experimental.liveVoice.shortcut',
      ]),
    );
  });

  it('returns 503 without broadcasting when the runtime closes after persist', async () => {
    let generationOpen = true;
    const { app, broadcastSettingsChanged } = makeApp({
      captureGenerationAssertion: () => () => {
        if (!generationOpen) throw new WorkspaceGenerationClosedError();
      },
      afterPersist: () => {
        generationOpen = false;
      },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.cleanupPeriodDays',
      value: 7,
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  it('rejects negative general.cleanupPeriodDays values', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    for (const value of [-1, -5]) {
      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.cleanupPeriodDays',
        value,
      });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_value',
        error: 'Value must be >= 0',
      });
    }

    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  it.each([0, 30])('accepts general.cleanupPeriodDays=%s', async (value) => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'general.cleanupPeriodDays',
      value,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      key: 'general.cleanupPeriodDays',
      scope: 'workspace',
      value,
      requiresRestart: true,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      expect.any(String),
      'general.cleanupPeriodDays',
      value,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.cleanupPeriodDays',
      value,
      'workspace',
      undefined,
    );
  });

  it('persists to the user scope (~/.qwen/settings.json)', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.cleanupPeriodDays',
      value: 7,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      key: 'general.cleanupPeriodDays',
      scope: 'user',
      value: 7,
    });
    // 'user' must map to SettingScope.User ('User') so the value lands in
    // ~/.qwen/settings.json rather than the workspace file.
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      'User',
      'general.cleanupPeriodDays',
      7,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.cleanupPeriodDays',
      7,
      'user',
      undefined,
    );
  });

  it('rejects scopes other than workspace/user', async () => {
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'system',
      key: 'general.cleanupPeriodDays',
      value: 7,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_scope' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // R8-1: `stripWorkspaceRestrictedSettings` drops these before every merge, so
  // a workspace-scope write persists a committable dead entry into the repo's
  // .qwen/settings.json and answers 200 + requiresRestart while the feature
  // never turns on. The TUI dialog already filters them; the API did not.
  it.each([
    ['tools.workflowsEnabled', true],
    ['general.displayLanguage', 'zh-CN'],
  ])('rejects the workspace-restricted setting %s', async (key, value) => {
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key,
      value,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_restricted_setting' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('rejects a root-level workspace-restricted key at workspace scope', async () => {
    // `advisorModel` is served to the Web Shell, whose model panel persists to
    // the scope of the active settings tab, so it reaches this route; its
    // Workspace value is stripped on merge, since the root list has no section
    // to flatten into WORKSPACE_RESTRICTED_SETTING_KEYS.
    const { app, persistSetting } = makeApp();

    const workspace = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'advisorModel',
      value: 'openai:configured-test-model',
    });

    expect(workspace.status).toBe(400);
    expect(workspace.body).toMatchObject({
      code: 'workspace_restricted_setting',
    });
    expect(persistSetting).not.toHaveBeenCalled();

    const user = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'advisorModel',
      value: 'openai:configured-test-model',
    });

    expect(user.status).toBe(200);
    expect(persistSetting).toHaveBeenCalled();
  });

  it('still accepts the same key at user scope', async () => {
    // User scope honors the setting — the guard must not reach beyond
    // workspace scope, or this PR's whole enablement path dies with it.
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'tools.workflowsEnabled',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalled();
  });

  it('serves visionBridgeTimeoutMs to the Web Shell and writes it at workspace scope', async () => {
    // showInDialog: false; Web Shell's /model --vision --timeout writes it.
    const { app, persistSetting } = makeApp();

    const list = await request(app).get('/workspace/settings');
    expect(
      list.body.settings.some(
        (setting: { key: string }) => setting.key === 'visionBridgeTimeoutMs',
      ),
    ).toBe(true);

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'visionBridgeTimeoutMs',
      value: 60_000,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requiresRestart: true });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'visionBridgeTimeoutMs',
      60_000,
    );
  });

  it('serves serve.maxSessions to the Web Shell and writes it at user scope only', async () => {
    // The key is showInDialog: false, so WEB_SHELL_SETTINGS is what puts it in
    // the panel; the workspace restriction still refuses a workspace write.
    const { app, persistSetting } = makeApp();

    const list = await request(app).get('/workspace/settings');
    expect(list.status).toBe(200);
    expect(
      list.body.settings.some(
        (setting: { key: string }) => setting.key === 'serve.maxSessions',
      ),
    ).toBe(true);

    const workspace = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'workspace', key: 'serve.maxSessions', value: 64 });
    expect(workspace.status).toBe(400);
    expect(workspace.body).toMatchObject({
      code: 'workspace_restricted_setting',
    });
    expect(persistSetting).not.toHaveBeenCalled();

    const user = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'serve.maxSessions', value: 64 });
    expect(user.status).toBe(200);
    expect(user.body).toMatchObject({ requiresRestart: true });
    expect(persistSetting).toHaveBeenCalled();
  });

  it('refuses workspace pluginConfigs without persisting operator options', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'pluginConfigs',
        value: { example: { options: { greeting: 'injected' } } },
      });
    expect(response.status).toBe(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });

  describe('aux-model selector credential scrubbing', () => {
    // visionModel / imageModel / advisorModel / fastModel persist as
    // `authType:id\0baseUrl`; a userinfo-bearing baseUrl is a credential and
    // must never leave this route verbatim.
    const AUX_VALUE = 'openai:vm\0https://user:sk-secret@host.example/v1';
    const SCRUBBED = 'openai:vm\0https://host.example/v1';

    it('redacts userinfo from aux-model selectors served by GET /workspace/settings', async () => {
      const { app } = makeApp({
        userSettings: {
          visionModel: AUX_VALUE,
          imageModel: AUX_VALUE,
          advisorModel: AUX_VALUE,
          fastModel: AUX_VALUE,
        },
      });

      const res = await request(app).get('/workspace/settings');

      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('sk-secret');
      const byKey = new Map<string, { values: { effective: unknown } }>(
        res.body.settings.map(
          (s: { key: string; values: { effective: unknown } }) => [s.key, s],
        ),
      );
      for (const key of [
        'visionModel',
        'imageModel',
        'advisorModel',
        'fastModel',
      ]) {
        expect(byKey.get(key)?.values.effective).toBe(SCRUBBED);
      }
    });

    it('persists the raw selector but answers and broadcasts the scrubbed value', async () => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();

      const res = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key: 'imageModel',
        value: AUX_VALUE,
      });

      expect(res.status).toBe(200);
      // Persistence keeps the raw selector: the suffix is the endpoint
      // disambiguator runtime routing resolves against.
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        expect.anything(),
        'imageModel',
        AUX_VALUE,
      );
      expect(JSON.stringify(res.body)).not.toContain('sk-secret');
      expect(res.body.value).toBe(SCRUBBED);
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'imageModel',
        SCRUBBED,
        'user',
        undefined,
      );
    });

    it('serves a clean aux-model selector byte-identically', async () => {
      const { app } = makeApp({
        userSettings: { visionModel: SCRUBBED },
      });

      const res = await request(app).get('/workspace/settings');

      expect(res.status).toBe(200);
      const descriptor = res.body.settings.find(
        (s: { key: string }) => s.key === 'visionModel',
      );
      expect(descriptor?.values.effective).toBe(SCRUBBED);
    });
  });

  it('rejects a security-sensitive key even at user scope', async () => {
    // Enabling user-scope writes must not expose SECURITY_SENSITIVE_SETTINGS
    // (e.g. tools.approvalMode) — getAllowedKeys() filters them out regardless
    // of scope. Guards against a future allowlist change leaking them.
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'tools.approvalMode',
      value: 'yolo',
    });

    expect(res.status).toBe(400);
    // 'disallowed_key' (recognized but blocked), not 'invalid_key' (unknown).
    expect(res.body).toMatchObject({ code: 'disallowed_key' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it.each(['ui.mouseTracking', 'ui.showScrollbar', 'ui.showToolCallArgs'])(
    'rejects a TUI-only key (%s) that has no effect in the web shell',
    async (key) => {
      // These keys are read only inside the ink TUI (mouseTracking also
      // requires a TTY), so exposing them here would be dead toggles in serve
      // mode. They are filtered out via TUI_ONLY_SETTINGS even though they
      // declare showInDialog: true.
      const { app, persistSetting } = makeApp();

      const res = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key,
        value: false,
      });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'disallowed_key' });
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );

  it('serves general.outputLanguage read-only for host display', async () => {
    const { app, persistSetting } = makeApp({
      userSettings: { general: { outputLanguage: '中文' } },
    });

    const read = await request(app).get('/workspace/settings');
    expect(read.status).toBe(200);
    const descriptor = read.body.settings.find(
      (setting: { key?: string }) => setting.key === 'general.outputLanguage',
    );
    expect(descriptor?.values.effective).toBe('中文');
    expect(descriptor?.options).toEqual(
      expect.arrayContaining([
        { value: 'Chinese', label: '中文 (Chinese)' },
        { value: 'English', label: 'English' },
      ]),
    );
    // Suggestions carry the full names the command persists, not locale codes.
    expect(
      (descriptor?.options ?? []).map(
        (option: { value: string }) => option.value,
      ),
    ).not.toContain('zh');

    // Persisting this key alone would leave output-language.md and running
    // sessions stale, so the language command stays the only write path.
    const write = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.outputLanguage',
      value: 'English',
    });
    expect(write.status).toBe(400);
    expect(write.body).toMatchObject({ code: 'disallowed_key' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it.each(['ui.brand', 'ui.brand.name', 'ui.brand.logoPath'])(
    'keeps the web shell brand (%s) off the settings surface',
    async (key) => {
      // Brand is deployment configuration served by `GET /brand` from the
      // system and user layers only. Exposing it here would make it writable
      // from any connected browser, and would report a merged effective value
      // that includes the workspace layer `GET /brand` deliberately excludes.
      const { app, persistSetting } = makeApp();

      const read = await request(app).get('/workspace/settings');
      expect(
        read.body.settings.map((setting: { key?: string }) => setting.key),
      ).not.toContain(key);

      const res = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key,
        value: 'QiuQiu Code',
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'disallowed_key' });
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );

  it.each(['workspace', 'user'] as const)(
    'accepts %s mcpServers for the MCP manager',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();
      const value = {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem'],
        },
      };

      const res = await request(app).post('/workspace/settings').send({
        scope,
        key: 'mcpServers',
        value,
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        key: 'mcpServers',
        scope,
        value,
        requiresRestart: false,
      });
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        expect.any(String),
        'mcpServers',
        value,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'mcpServers',
        value,
        scope,
        undefined,
      );
    },
  );

  it('atomically adds one MCP server without replacing existing servers', async () => {
    const existing = { docs: { command: 'docs-server' } };
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: existing },
      user: { settings: {} },
      workspace: { settings: { mcpServers: existing } },
      forScope: vi.fn().mockReturnValue({
        settings: { mcpServers: existing },
      }),
    } as never);
    const { app, persistSetting } = makeApp();

    const res = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: { command: 'new-server' },
        mcpServerMutation: { operation: 'set', name: 'new' },
      });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      expect.any(String),
      'mcpServers',
      {
        docs: { command: 'docs-server' },
        new: { command: 'new-server' },
      },
    );
  });

  it('atomically removes only the named MCP server', async () => {
    const existing = {
      docs: { command: 'docs-server' },
      keep: { command: 'keep-server' },
    };
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: existing },
      user: { settings: {} },
      workspace: { settings: { mcpServers: existing } },
      forScope: vi.fn().mockReturnValue({
        settings: { mcpServers: existing },
      }),
    } as never);
    const { app, persistSetting } = makeApp();

    const res = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: {},
        mcpServerMutation: { operation: 'remove', name: 'docs' },
      });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      expect.any(String),
      'mcpServers',
      { keep: { command: 'keep-server' } },
    );
  });

  it('redacts MCP secrets in reads and restores them on writes', async () => {
    const existing = {
      secure: {
        command: 'node',
        env: { API_TOKEN: 'env-secret' },
        headers: { Authorization: 'Bearer header-secret' },
        oauth: { clientId: 'client', clientSecret: 'oauth-secret' },
      },
    };
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: existing },
      user: { settings: {} },
      workspace: { settings: { mcpServers: existing } },
      forScope: vi.fn().mockReturnValue({
        settings: { mcpServers: existing },
      }),
    } as never);
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const read = await request(app).get('/workspace/settings');
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain('env-secret');
    expect(JSON.stringify(read.body)).not.toContain('header-secret');
    expect(JSON.stringify(read.body)).not.toContain('oauth-secret');
    expect(JSON.stringify(read.body)).toContain('__redacted__');

    const redacted = read.body.settings.find(
      (setting: { key?: string }) => setting.key === 'mcpServers',
    ).values.workspace;
    const write = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'mcpServers',
      value: redacted,
    });

    expect(write.status).toBe(200);
    expect(JSON.stringify(write.body)).not.toContain('env-secret');
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      'Workspace',
      'mcpServers',
      existing,
    );
    expect(JSON.stringify(broadcastSettingsChanged.mock.calls)).not.toContain(
      'env-secret',
    );
  });

  it('rejects non-positive general.sessionRecapAwayThresholdMinutes values', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    for (const value of [0, -1]) {
      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.sessionRecapAwayThresholdMinutes',
        value,
      });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_value',
        error: 'Value must be >= 1',
      });
    }

    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  it.each([1, 5])(
    'accepts general.sessionRecapAwayThresholdMinutes=%s',
    async (value) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();

      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.sessionRecapAwayThresholdMinutes',
        value,
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        key: 'general.sessionRecapAwayThresholdMinutes',
        scope: 'workspace',
        value,
        requiresRestart: false,
      });
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        expect.any(String),
        'general.sessionRecapAwayThresholdMinutes',
        value,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'general.sessionRecapAwayThresholdMinutes',
        value,
        'workspace',
        undefined,
      );
    },
  );
});

describe('POST /workspaces/:workspace/settings', () => {
  it.each([
    { sibling: 'none', complete: true },
    { sibling: 'ssh', complete: true },
    { sibling: 'idle-local', complete: true },
    { sibling: 'local', complete: false },
  ] as const)(
    'reports full Generated UI restart coverage across local runtimes with live sessions ($sibling)',
    async ({ sibling, complete }) => {
      const { app, invokeWorkspaceCommand } = makeQualifiedApp({
        sibling,
        invokeWorkspaceCommand: vi.fn().mockResolvedValue({
          restartRequired: false,
        }),
      });

      const res = await request(app).post('/workspaces/primary/settings').send({
        scope: 'workspace',
        key: 'experimental.generatedUi',
        value: false,
      });

      expect(res.status).toBe(200);
      expect(res.body.requiresRestart).toBe(false);
      if (complete) {
        expect(res.body.restartCheckCoversAllWorkspaces).toBe(true);
      } else {
        expect(res.body).not.toHaveProperty('restartCheckCoversAllWorkspaces');
      }
      expect(invokeWorkspaceCommand).toHaveBeenCalledExactlyOnceWith(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        { cwd: '/workspace', generatedUiOnly: true },
      );
    },
  );

  it('applies Generated UI to the resolved runtime before announcing the change', async () => {
    const order: string[] = [];
    const { app, invokeWorkspaceCommand, publishWorkspaceEvent } =
      makeQualifiedApp({
        invokeWorkspaceCommand: vi.fn(async () => {
          order.push('reload');
          return { restartRequired: true };
        }),
      });
    publishWorkspaceEvent.mockImplementation(() => order.push('publish'));

    const res = await request(app).post('/workspaces/secondary/settings').send({
      scope: 'workspace',
      key: 'experimental.generatedUi',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.requiresRestart).toBe(true);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/selected-workspace', generatedUiOnly: true },
    );
    expect(order).toEqual(['reload', 'publish']);
  });

  it('does not push Generated UI to an SSH workspace', async () => {
    const { app, invokeWorkspaceCommand } = makeQualifiedApp({ ssh: true });

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'experimental.generatedUi',
      value: false,
    });

    expect(res.status).toBe(200);
    expect(res.body.requiresRestart).toBe(false);
    expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
  });

  // R8-1, second call site: the qualified route accepts workspace scope only,
  // so without the guard it is the easier of the two paths to write a dead
  // entry through. Fixing the sibling route does not fix this one.
  it('rejects a workspace-restricted key', async () => {
    const { app, persistSetting } = makeQualifiedApp();

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'tools.workflowsEnabled',
      value: true,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_restricted_setting' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('still publishes settings_changed when the live Session Workflow push fails after persist', async () => {
    // Same contract as the legacy route: the on-disk value changed, so the
    // qualified route must invalidate the serve-features cache and publish
    // settings_changed even though the requester got the push-failure 500.
    vi.mocked(loadSettings).mockReturnValue({
      merged: { experimental: { sessionWorkflow: true } },
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
    const {
      app,
      persistSetting,
      invokeWorkspaceCommand,
      publishWorkspaceEvent,
      invalidateServeFeaturesCache,
    } = makeQualifiedApp({
      invokeWorkspaceCommand: vi
        .fn()
        .mockRejectedValue(new Error('bridge channel closed')),
    });

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'runtime_update_error' });
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      'qwen/control/workspace/session-workflow',
      { enabled: true },
    );
    expect(invalidateServeFeaturesCache).toHaveBeenCalledTimes(1);
    expect(publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings_changed',
        data: {
          key: 'experimental.sessionWorkflow',
          value: true,
          scope: 'workspace',
        },
      }),
    );
  });
});

describe('POST /workspaces/:workspace/settings/vision-bridge', () => {
  const route = '/workspaces/secondary/settings/vision-bridge';

  it('commits both settings to the selected workspace in one write', async () => {
    const { app, persistSetting, persistSettings, publishWorkspaceEvent } =
      makeQualifiedApp();
    const model = 'openai:qwen-vl\0https://user:secret@vision.example/v1';
    const result = await request(app)
      .post(route)
      .send({ model, timeoutMs: 60_000 });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      key: 'visionBridgeTimeoutMs',
      scope: 'workspace',
      value: 60_000,
      requiresRestart: true,
    });
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledExactlyOnceWith(
      '/selected-workspace',
      [
        { scope: SettingScope.Workspace, key: 'visionModel', value: model },
        {
          scope: SettingScope.Workspace,
          key: 'visionBridgeTimeoutMs',
          value: 60_000,
        },
      ],
      expect.any(Function),
    );
    expect(publishWorkspaceEvent.mock.calls).toEqual([
      [
        {
          type: 'settings_changed',
          data: {
            key: 'visionModel',
            value: 'openai:qwen-vl\0https://vision.example/v1',
            scope: 'workspace',
          },
        },
      ],
      [
        {
          type: 'settings_changed',
          data: {
            key: 'visionBridgeTimeoutMs',
            value: 60_000,
            scope: 'workspace',
          },
        },
      ],
    ]);
  });

  it.each([
    ['missing timeout', { model: 'qwen-vl' }],
    ['missing model', { timeoutMs: 60_000 }],
    ['option as model', { model: '--global', timeoutMs: 60_000 }],
    ['missing model after auth type', { model: 'openai:', timeoutMs: 60_000 }],
    ['trailing option separator', { model: 'qwen-vl  --', timeoutMs: 60_000 }],
    ['option after auth type', { model: 'openai:--global', timeoutMs: 60_000 }],
    ['model too long', { model: 'm'.repeat(1_025), timeoutMs: 60_000 }],
    ['zero timeout', { model: 'qwen-vl', timeoutMs: 0 }],
    ['timeout too large', { model: 'qwen-vl', timeoutMs: 2_147_483_648 }],
  ])(
    'rejects an invalid pair without any writes (%s)',
    async (_scenario, body) => {
      const { app, persistSetting, persistSettings, publishWorkspaceEvent } =
        makeQualifiedApp();
      const result = await request(app).post(route).send(body);

      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ code: 'invalid_value' });
      expect(persistSetting).not.toHaveBeenCalled();
      expect(persistSettings).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    },
  );

  it('refuses an untrusted workspace before persisting', async () => {
    const { app, persistSettings } = makeQualifiedApp({ trusted: false });
    const result = await request(app)
      .post(route)
      .send({ model: 'qwen-vl', timeoutMs: 60_000 });

    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ code: 'untrusted_workspace' });
    expect(persistSettings).not.toHaveBeenCalled();
  });

  it('reports a generation closed during the batch commit without broadcasting', async () => {
    const { app, persistSettings, publishWorkspaceEvent } = makeQualifiedApp();
    persistSettings.mockRejectedValue(
      new WorkspaceSettingsPartialPersistError(
        'commit refused',
        [],
        new WorkspaceGenerationClosedError(),
      ),
    );
    const result = await request(app)
      .post(route)
      .send({ model: 'qwen-vl', timeoutMs: 60_000 });

    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });
});

describe('image model settings', () => {
  it.each(['user', 'workspace'])(
    'syncs the actual %s write scope after persistence',
    async (scope) => {
      const { app, persistSetting, syncImageModel } = makeApp();
      const value = 'openai:image-01\0https://images.example/v1';
      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope, key: 'imageModel', value });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ value, requiresRestart: false });
      expect(syncImageModel).toHaveBeenCalledWith(
        scope === 'user' ? 'User' : 'Workspace',
      );
      expect(persistSetting.mock.invocationCallOrder[0]).toBeLessThan(
        syncImageModel.mock.invocationCallOrder[0]!,
      );
    },
  );
  it('reports a required restart when persistence succeeds but runtime sync fails', async () => {
    const { app, broadcastSettingsChanged } = makeApp({
      imageSyncStatus: 'failed',
    });
    const response = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'workspace', key: 'imageModel', value: '' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ value: '', requiresRestart: true });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'imageModel',
      '',
      'workspace',
      undefined,
    );
  });
});

it('refreshes only the resolved runtime for a qualified image model write', async () => {
  const { app, reloadModelProviders } = makeQualifiedApp();
  const response = await request(app)
    .post('/workspaces/primary/settings')
    .send({ scope: 'workspace', key: 'imageModel', value: '' });
  expect(response.status).toBe(200);
  expect(response.body.requiresRestart).toBe(false);
  expect(reloadModelProviders).toHaveBeenCalledExactlyOnceWith({
    route: 'POST /workspaces/:workspace/settings imageModel',
    workspaceCwd: '/workspace',
  });
});

it.each(['failed', 'deferred', 'rejected', 'closed'] as const)(
  'reports a qualified image runtime sync outcome: %s',
  async (status) => {
    const { app, reloadModelProviders, persistSetting } = makeQualifiedApp();
    if (status === 'closed' || status === 'rejected') {
      reloadModelProviders.mockRejectedValueOnce(
        status === 'closed'
          ? new WorkspaceGenerationClosedError()
          : new Error('sync unavailable'),
      );
    } else {
      reloadModelProviders.mockResolvedValueOnce({ status });
    }
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({ scope: 'workspace', key: 'imageModel', value: '' });
    expect(persistSetting).toHaveBeenCalledOnce();
    expect(response.status).toBe(status === 'closed' ? 503 : 200);
    if (status === 'closed')
      expect(response.body.code).toBe('workspace_runtime_unavailable');
    else expect(response.body.requiresRestart).toBe(status !== 'deferred');
  },
);

// The web shell settings panel (`packages/web-shell/client`) hides rows behind
// the stable public aliases in client/settings.ts, while the served key set
// drifts whenever the schema gains a showInDialog key — omni.enabled shipped
// days without an alias (#11975). Compare the live route output against the
// alias table so the next missing alias reddens CI instead of shipping.
describe('web-shell settings alias drift', () => {
  const webShellClientDir = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../../web-shell/client',
  );

  function parseKeySet(source: string, name: string): Set<string> {
    const match = source.match(
      new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`),
    );
    if (!match) throw new Error(`${name} not found`);
    return new Set(
      [...match[1].replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)].map(
        (m) => m[1]!,
      ),
    );
  }

  it('aliases every rendered row and serves every published alias', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/workspace/settings');
    expect(res.status).toBe(200);
    const servedKeys = (res.body.settings as Array<{ key: string }>).map(
      (setting) => setting.key,
    );

    // The panel drops HIDDEN/LIVE keys before rendering; parse both sets from
    // the component so a change on either side is caught here.
    const panelSource = readFileSync(
      join(webShellClientDir, 'components/messages/SettingsMessage.tsx'),
      'utf8',
    );
    const hidden = parseKeySet(panelSource, 'HIDDEN_SETTING_KEYS');
    const live = parseKeySet(panelSource, 'LIVE_SETTING_KEYS');
    const rendered = servedKeys.filter(
      (key) => !hidden.has(key) && !live.has(key),
    );

    const aliasSource = readFileSync(
      join(webShellClientDir, 'settings.ts'),
      'utf8',
    );
    const table = aliasSource.match(
      /const SETTING_KEYS = \{([\s\S]*?)\} as const/,
    );
    if (!table) throw new Error('SETTING_KEYS not found in settings.ts');
    const aliased = [...table[1].matchAll(/'[^']+':\s*'([^']+)'/g)].map(
      (m) => m[1]!,
    );

    // A second stable ID for one control is invisible to the two membership
    // checks below, and once published it cannot be removed without breaking
    // a host that adopted it.
    expect(aliased.length).toBe(new Set(aliased).size);
    expect(rendered.filter((key) => !aliased.includes(key))).toEqual([]);
    expect(aliased.filter((key) => !rendered.includes(key))).toEqual([]);
  });
  it('persists SSH workflow defaults without pushing disabled workflow controls to live sessions', async () => {
    const {
      app,
      persistSetting,
      invokeWorkspaceCommand,
      publishWorkspaceEvent,
    } = makeQualifiedApp({
      ssh: true,
      invokeWorkspaceCommand: vi
        .fn()
        .mockRejectedValue(new Error('unsupported_operation')),
    });
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        scope: 'workspace',
        key: 'experimental.sessionWorkflow',
        value: true,
      });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledOnce();
    expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'settings_changed' }),
    );
  });
});

describe('Removed loading phrase settings', () => {
  it('omits deprecated loading phrase keys from GET /workspace/settings', async () => {
    const { app } = makeApp({
      userSettings: {
        ui: {
          accessibility: { enableLoadingPhrases: true },
          customWittyPhrases: ['legacy'],
        },
      },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const keys = response.body.settings.map(
      (setting: { key: string }) => setting.key,
    );
    expect(keys).not.toContain('ui.accessibility.enableLoadingPhrases');
    expect(keys).not.toContain('ui.customWittyPhrases');
  });

  it('omits deprecated loading phrase keys from the qualified workspace route', async () => {
    const { app } = makeQualifiedApp();
    vi.mocked(loadSettings).mockImplementation(
      () =>
        ({
          merged: {
            ui: {
              accessibility: { enableLoadingPhrases: true },
              customWittyPhrases: ['legacy'],
            },
          },
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );
    const response = await request(app).get('/workspaces/secondary/settings');
    expect(response.status).toBe(200);
    const keys = response.body.settings.map(
      (setting: { key: string }) => setting.key,
    );
    expect(keys).not.toContain('ui.accessibility.enableLoadingPhrases');
    expect(keys).not.toContain('ui.customWittyPhrases');
  });

  it('rejects writes to deprecated loading phrase keys', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'ui.accessibility.enableLoadingPhrases',
      value: true,
    });
    expect(response.status).toBe(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });
});

describe('Web Shell approval mode allowlist settings', () => {
  it('serves the effective list and its settings scopes', async () => {
    const { app } = makeApp({
      userSettings: { ui: { allowedApprovalModes: ['default', 'auto'] } },
      workspaceSettings: { ui: { allowedApprovalModes: [] } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(
      response.body.settings.find(
        (setting: { key: string }) => setting.key === 'ui.allowedApprovalModes',
      ),
    ).toMatchObject({
      values: {
        effective: ['default', 'auto'],
        user: ['default', 'auto'],
        workspace: [],
      },
    });
  });

  it('rejects a workspace-scope write of the allowlist', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'ui.allowedApprovalModes',
      value: [],
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'workspace_restricted_setting',
    });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('reads the list from the selected runtime rather than primary', async () => {
    // Primary keeps its own cwd, so a route that falls back to it serves the
    // ['yolo'] list instead of the selected workspace's ['default'].
    const { app } = makeQualifiedApp();
    vi.mocked(loadSettings).mockImplementation(
      (cwd) =>
        ({
          merged: {
            ui: {
              allowedApprovalModes:
                cwd === '/selected-workspace' ? ['default'] : ['yolo'],
            },
          },
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );
    const response = await request(app).get('/workspaces/secondary/settings');
    expect(response.status).toBe(200);
    expect(
      response.body.settings.find(
        (setting: { key: string }) => setting.key === 'ui.allowedApprovalModes',
      )?.values.effective,
    ).toEqual(['default']);
  });

  it('serves the operator value for a root-level restricted key set at workspace scope', async () => {
    const { app } = makeApp({
      userSettings: { advisorMaxUses: 3 },
      workspaceSettings: { advisorMaxUses: 9 },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(
      response.body.settings.find(
        (setting: { key: string }) => setting.key === 'advisorMaxUses',
      )?.values,
    ).toMatchObject({ effective: 3, user: 3, workspace: 9 });
  });
});

describe('Web Shell worktree default setting', () => {
  it('is served to Web Shell clients with its default', async () => {
    expect(getAllowedKeys().has('worktree.defaultForNewSessions')).toBe(true);
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.defaultForNewSessions',
        type: 'boolean',
        default: true,
        values: { effective: true },
      }),
    );
  });

  it('serves the follow-up chip opt-in despite showInDialog: false', async () => {
    expect(getAllowedKeys().has('ui.followupSuggestionCount')).toBe(true);
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'ui.followupSuggestionCount',
        type: 'number',
        default: 1,
        values: { effective: 1 },
      }),
    );
  });

  it('serves user/workspace overrides with workspace precedence', async () => {
    const { app } = makeApp({
      userSettings: { worktree: { defaultForNewSessions: true } },
      workspaceSettings: { worktree: { defaultForNewSessions: false } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.defaultForNewSessions',
        values: { effective: false, user: true, workspace: false },
      }),
    );
  });

  it.each(['user', 'workspace'] as const)(
    'accepts a %s override',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope,
        key: 'worktree.defaultForNewSessions',
        value: false,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'worktree.defaultForNewSessions',
        false,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'worktree.defaultForNewSessions',
        false,
        scope,
        undefined,
      );
    },
  );

  it('rejects a non-boolean value', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'worktree.defaultForNewSessions',
      value: 'yes',
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'invalid_value' });
    expect(persistSetting).not.toHaveBeenCalled();
  });
});

describe('Web Shell worktree retention setting', () => {
  it('serves its integer default and preserves a workspace zero', async () => {
    const { app } = makeApp({
      userSettings: { worktree: { maxRetained: 15 } },
      workspaceSettings: { worktree: { maxRetained: 0 } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.maxRetained',
        type: 'integer',
        default: 15,
        values: { effective: 0, user: 15, workspace: 0 },
      }),
    );
  });

  it.each([
    ['user', 0],
    ['workspace', 1],
  ] as const)('accepts a %s integer override', async (scope, value) => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope,
      key: 'worktree.maxRetained',
      value,
    });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      scope === 'user' ? SettingScope.User : SettingScope.Workspace,
      'worktree.maxRetained',
      value,
    );
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null])(
    'rejects invalid retention count %s without persisting it',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.maxRetained',
        value,
      });
      expect(response.status).toBe(400);
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});

describe('worktree.root setting', () => {
  it('exposes worktree.root in GET /workspace/settings with default .qwen/worktrees', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const descriptor = response.body.settings.find(
      (setting: { key: string }) => setting.key === 'worktree.root',
    );
    expect(descriptor).toMatchObject({
      key: 'worktree.root',
      type: 'string',
      default: '.qwen/worktrees',
      values: { effective: '.qwen/worktrees' },
    });
  });

  it.each(['.worktrees', 'tmp/qwen-wt', '.qwen/wt'])(
    'persists valid repository-relative worktree.root %s',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.root',
        value,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        SettingScope.Workspace,
        'worktree.root',
        value,
      );
    },
  );

  it.each([
    '/tmp/outside',
    '../escape',
    'a/../../escape',
    '.git',
    '.git/wt',
    '.qwen',
    '.',
    '',
    '~/wt',
    'C:\\wt',
    '.worktrees\n*',
    42,
    null,
  ])(
    'rejects invalid worktree.root %s without persisting it',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.root',
        value,
      });
      expect(response.status).toBe(400);
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});

describe('unset boolean settings', () => {
  it('serves the unset toggle value when the schema has no default', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const descriptor = response.body.settings.find(
      (setting: { key: string }) =>
        setting.key === 'experimental.unifiedAgentLoop',
    );
    // With no stored value and no schema default, a host needs the schema's
    // unset toggle value to know what the first flip means: the setting's
    // per-surface default keeps ACP/headless/TUIs on the shared loop, so the
    // first flip must not read as "off".
    expect(descriptor).toMatchObject({
      type: 'boolean',
      unsetToggleValue: true,
      values: {},
    });
    expect(descriptor.default).toBeUndefined();
  });

  it('omits unsetToggleValue when the schema does not declare one', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const descriptor = response.body.settings.find(
      (setting: { key: string }) =>
        setting.key === 'worktree.defaultForNewSessions',
    );
    expect(descriptor).toBeDefined();
    expect(descriptor).not.toHaveProperty('unsetToggleValue');
  });
});

describe('DELETE /workspace/settings', () => {
  it('publishes writableScopes on GET /workspace/settings matching write guards', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/workspace/settings');
    expect(res.status).toBe(200);
    const byKey = new Map<string, { writableScopes?: string[] }>(
      (
        res.body.settings as Array<{ key: string; writableScopes?: string[] }>
      ).map((s) => [s.key, s]),
    );
    expect(byKey.get('ui.theme')?.writableScopes).toEqual([
      'workspace',
      'user',
    ]);
    expect(byKey.get('serve.maxSessions')?.writableScopes).toEqual(['user']);
    expect(byKey.get('tools.workflowsEnabled')?.writableScopes).toEqual([
      'user',
    ]);
    expect(byKey.get('general.outputLanguage')?.writableScopes).toEqual([]);
    expect(byKey.get('experimental.liveVoice.enabled')?.writableScopes).toEqual(
      [],
    );
  });

  it('unsets a user-scope setting via query params, passes through strict mutate gate, and broadcasts settings_changed', async () => {
    const { app, strictMutateHits, persistSetting, broadcastSettingsChanged } =
      makeApp({
        clientId: 'client-1',
      });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=ui.theme',
    );
    expect(res.status).toBe(200);
    expect(strictMutateHits).toEqual(['DELETE /workspace/settings']);
    expect(res.body).toEqual({
      key: 'ui.theme',
      scope: 'user',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'ui.theme',
      undefined,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'ui.theme',
      undefined,
      'user',
      'client-1',
    );
  });

  it('unsets a workspace-scope setting via JSON body', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();
    const res = await request(app).delete('/workspace/settings').send({
      scope: 'workspace',
      key: 'worktree.defaultForNewSessions',
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      key: 'worktree.defaultForNewSessions',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'worktree.defaultForNewSessions',
      undefined,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'worktree.defaultForNewSessions',
      undefined,
      'workspace',
      undefined,
    );
  });

  it('enforces workspace trust on workspace scope while allowing user scope', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp({
      isWorkspaceTrusted: () => false,
    });

    const blocked = await request(app).delete(
      '/workspace/settings?scope=workspace&key=ui.theme',
    );
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('untrusted_workspace');
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();

    const allowed = await request(app).delete(
      '/workspace/settings?scope=user&key=ui.theme',
    );
    expect(allowed.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'ui.theme',
      undefined,
    );
  });

  it('rejects workspace-restricted keys at workspace scope and allows them at user scope', async () => {
    const { app, persistSetting } = makeApp();

    const wsRes = await request(app).delete(
      '/workspace/settings?scope=workspace&key=tools.workflowsEnabled',
    );
    expect(wsRes.status).toBe(400);
    expect(wsRes.body.code).toBe('workspace_restricted_setting');
    expect(persistSetting).not.toHaveBeenCalled();

    const userRes = await request(app).delete(
      '/workspace/settings?scope=user&key=tools.workflowsEnabled',
    );
    expect(userRes.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'tools.workflowsEnabled',
      undefined,
    );
  });

  it('rejects read-only, live-managed, unknown, disallowed, and malformed keys/scopes', async () => {
    const { app, persistSetting } = makeApp();

    const readOnly = await request(app).delete(
      '/workspace/settings?scope=user&key=general.outputLanguage',
    );
    expect(readOnly.status).toBe(400);
    expect(readOnly.body.code).toBe('disallowed_key');

    const liveManaged = await request(app).delete(
      '/workspace/settings?scope=user&key=experimental.liveVoice.enabled',
    );
    expect(liveManaged.status).toBe(400);
    expect(liveManaged.body.code).toBe('live_managed_setting');

    const unknown = await request(app).delete(
      '/workspace/settings?scope=user&key=does.not.exist',
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('disallowed_key');

    const badScope = await request(app).delete(
      '/workspace/settings?scope=system&key=ui.theme',
    );
    expect(badScope.status).toBe(400);
    expect(badScope.body.code).toBe('invalid_scope');

    const duplicateScope = await request(app).delete(
      '/workspace/settings?scope=user&scope=workspace&key=ui.theme',
    );
    expect(duplicateScope.status).toBe(400);
    expect(duplicateScope.body.code).toBe('invalid_scope');

    const missingKey = await request(app).delete(
      '/workspace/settings?scope=user',
    );
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.code).toBe('invalid_key');

    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('syncs experimental.sessionWorkflow with the post-unset effective value and fans out siblings on user scope', async () => {
    const {
      app,
      persistSetting,
      updateSessionWorkflow,
      updateSiblingSessionWorkflows,
      broadcastSettingsChanged,
    } = makeApp({
      userSettings: { experimental: { sessionWorkflow: true } },
      workspaceSettings: {},
    });
    // Flip loadSettings inside persistSetting so reading before persist would
    // observe stale `true` while reading after persist observes the absent key
    // (default `false`).
    persistSetting.mockImplementationOnce(async () => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: {},
        user: { settings: {} },
        workspace: { settings: {} },
      } as unknown as ReturnType<typeof loadSettings>);
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=experimental.sessionWorkflow',
    );
    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      'experimental.sessionWorkflow',
      undefined,
    );
    expect(updateSessionWorkflow).toHaveBeenCalledWith(false);
    expect(updateSiblingSessionWorkflows).toHaveBeenCalledOnce();
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.sessionWorkflow',
      undefined,
      'user',
      undefined,
    );
  });

  it('serializes DELETE mcpServers with concurrent same-scope POST writes', async () => {
    const { app, persistSetting } = makeApp({
      workspaceSettings: { mcpServers: { existing: { command: 'node' } } },
    });
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      persistSetting.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    const order: string[] = [];
    persistSetting.mockImplementationOnce(async () => {
      order.push('post');
    });

    const deleteReq = request(app)
      .delete('/workspace/settings?scope=workspace&key=mcpServers')
      .then((r) => r);
    await firstEntered;

    const postReq = request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: { added: { command: 'python' } },
        mcpServerMutation: { operation: 'set', name: 'added' },
      })
      .then((r) => r);
    // Let the POST request reach the lock queue while DELETE holds it.
    await new Promise((r) => setTimeout(r, 25));
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'mcpServers',
      undefined,
    );

    order.push('release-delete');
    releaseFirst();
    const [delRes, postRes] = await Promise.all([deleteReq, postReq]);
    expect(delRes.status).toBe(200);
    expect(postRes.status).toBe(200);
    expect(order).toEqual(['release-delete', 'post']);
  });

  it('reloads live Generated UI on unset and reflects restart status', async () => {
    const invokeWorkspaceCommand = vi
      .fn()
      .mockResolvedValue({ restartRequired: false });
    const runtime = {
      workspaceCwd: '/workspace',
      bridge: { sessionCount: 1, invokeWorkspaceCommand },
    };
    const { app, broadcastSettingsChanged } = makeApp({
      generatedUiRuntimes: () => [runtime],
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=experimental.generatedUi',
    );
    expect(res.status).toBe(200);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/workspace', generatedUiOnly: true },
    );
    expect(res.body).toEqual({
      key: 'experimental.generatedUi',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
      restartCheckCoversAllWorkspaces: true,
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.generatedUi',
      undefined,
      'workspace',
      undefined,
    );
  });

  it('syncs imageModel on unset and sets requiresRestart when sync fails', async () => {
    const { app, syncImageModel, broadcastSettingsChanged } = makeApp({
      imageSyncStatus: 'failed',
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=user&key=imageModel',
    );
    expect(res.status).toBe(200);
    expect(syncImageModel).toHaveBeenCalledWith(SettingScope.User);
    expect(res.body).toEqual({
      key: 'imageModel',
      scope: 'user',
      unset: true,
      requiresRestart: true,
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'imageModel',
      undefined,
      'user',
      undefined,
    );
  });

  it('still broadcasts settings_changed when live Session Workflow push fails after unset', async () => {
    const { app, updateSessionWorkflow, broadcastSettingsChanged } = makeApp();
    updateSessionWorkflow.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=experimental.sessionWorkflow',
    );
    expect(res.status).toBe(500);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.sessionWorkflow',
      undefined,
      'workspace',
      undefined,
    );
  });

  it('returns 503 without broadcasting when generation closes during unset', async () => {
    const { app, broadcastSettingsChanged } = makeApp({
      captureGenerationAssertion: () => () => {
        throw new WorkspaceGenerationClosedError();
      },
    });

    const res = await request(app).delete(
      '/workspace/settings?scope=workspace&key=ui.theme',
    );
    expect(res.status).toBe(503);
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });
});

describe('DELETE /workspaces/:workspace/settings', () => {
  it('unsets a workspace-scope setting on a secondary workspace, runs strict mutate gate, and broadcasts', async () => {
    const {
      app,
      strictMutateHits,
      persistSetting,
      invalidateServeFeaturesCache,
      publishWorkspaceEvent,
    } = makeQualifiedApp();

    const res = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=ui.theme',
    );
    expect(res.status).toBe(200);
    expect(strictMutateHits).toEqual(['DELETE /workspaces/secondary/settings']);
    expect(res.body).toEqual({
      key: 'ui.theme',
      scope: 'workspace',
      unset: true,
      requiresRestart: false,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'ui.theme',
      undefined,
      expect.any(Function),
    );
    expect(invalidateServeFeaturesCache).toHaveBeenCalledOnce();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'ui.theme', value: undefined, scope: 'workspace' },
    });
  });

  it('rejects user scope, untrusted workspace, workspace-restricted, read-only, and unknown keys', async () => {
    const { app, persistSetting, invalidateServeFeaturesCache } =
      makeQualifiedApp();

    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=user&key=ui.theme',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=workspace&key=tools.workflowsEnabled',
        )
      ).body.code,
    ).toBe('workspace_restricted_setting');
    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=workspace&key=general.outputLanguage',
        )
      ).body.code,
    ).toBe('disallowed_key');
    expect(
      (
        await request(app).delete(
          '/workspaces/secondary/settings?scope=workspace&key=does.not.exist',
        )
      ).body.code,
    ).toBe('disallowed_key');
    expect(
      (
        await request(app).delete(
          '/workspaces/missing/settings?scope=workspace&key=ui.theme',
        )
      ).body.code,
    ).toBe('workspace_mismatch');
    expect(persistSetting).not.toHaveBeenCalled();
    expect(invalidateServeFeaturesCache).not.toHaveBeenCalled();

    const untrusted = makeQualifiedApp({ trusted: false });
    const untrustedRes = await request(untrusted.app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=ui.theme',
    );
    expect(untrustedRes.status).toBe(403);
    expect(untrusted.persistSetting).not.toHaveBeenCalled();
  });

  it('syncs sessionWorkflow, generatedUi, and imageModel on qualified unset', async () => {
    const invokeWorkspaceCommand = vi.fn().mockImplementation((method) => {
      if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
        return Promise.resolve({ restartRequired: true });
      }
      return Promise.resolve(undefined);
    });
    const { app, persistSetting, reloadModelProviders, publishWorkspaceEvent } =
      makeQualifiedApp({
        sibling: 'local',
        invokeWorkspaceCommand,
      });

    vi.mocked(loadSettings).mockReturnValue({
      merged: { experimental: { sessionWorkflow: true } },
      user: { settings: {} },
      workspace: { settings: { experimental: { sessionWorkflow: true } } },
    } as unknown as ReturnType<typeof loadSettings>);
    persistSetting.mockImplementationOnce(async () => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: {},
        user: { settings: {} },
        workspace: { settings: {} },
      } as unknown as ReturnType<typeof loadSettings>);
    });

    const swRes = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=experimental.sessionWorkflow',
    );
    expect(swRes.status).toBe(200);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
      { enabled: false },
    );

    const guiRes = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=experimental.generatedUi',
    );
    expect(guiRes.status).toBe(200);
    expect(guiRes.body).toEqual({
      key: 'experimental.generatedUi',
      scope: 'workspace',
      unset: true,
      requiresRestart: true,
    });
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: '/selected-workspace', generatedUiOnly: true },
    );

    const imgRes = await request(app).delete(
      '/workspaces/secondary/settings?scope=workspace&key=imageModel',
    );
    expect(imgRes.status).toBe(200);
    expect(reloadModelProviders).toHaveBeenCalledWith({
      route: 'DELETE /workspaces/:workspace/settings imageModel',
      workspaceCwd: '/selected-workspace',
    });
    expect(publishWorkspaceEvent).toHaveBeenCalledWith({
      type: 'settings_changed',
      data: { key: 'imageModel', value: undefined, scope: 'workspace' },
    });
  });

  it('serializes qualified DELETE mcpServers with concurrent same-scope POST writes', async () => {
    const wsSettings = { mcpServers: { existing: { command: 'node' } } };
    vi.mocked(loadSettings).mockReturnValue({
      merged: wsSettings,
      user: { settings: {} },
      workspace: { settings: wsSettings },
      forScope: (scope: SettingScope) => ({
        settings: scope === SettingScope.Workspace ? wsSettings : {},
      }),
    } as unknown as ReturnType<typeof loadSettings>);
    const { app, persistSetting } = makeQualifiedApp();
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      persistSetting.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    const order: string[] = [];
    persistSetting.mockImplementationOnce(async () => {
      order.push('post');
    });

    const deleteReq = request(app)
      .delete('/workspaces/secondary/settings?scope=workspace&key=mcpServers')
      .then((r) => r);
    await firstEntered;

    const postReq = request(app)
      .post('/workspaces/secondary/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: { added: { command: 'python' } },
        mcpServerMutation: { operation: 'set', name: 'added' },
      })
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 25));
    expect(persistSetting).toHaveBeenCalledTimes(1);

    order.push('release-delete');
    releaseFirst();
    const [delRes, postRes] = await Promise.all([deleteReq, postReq]);
    expect(delRes.status).toBe(200);
    expect(postRes.status).toBe(200);
    expect(order).toEqual(['release-delete', 'post']);
  });
});
