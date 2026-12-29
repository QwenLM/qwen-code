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
  prepareSettingWrite,
  registerWorkspaceSettingsRoutes,
} from './workspace-settings.js';
import {
  loadSettings,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { WorkspaceSettingsPartialPersistError } from '../workspace-service/types.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { buildAcpModelOptions } from '../support/utils/acpModelUtils.js';
import {
  makeApp,
  makeQualifiedApp,
} from './workspace-settings.test-helpers.js';

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  const loadSettings = vi.fn();
  return { ...actual, loadSettings, readSettingsSnapshot: loadSettings };
});

beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
});

function makeLoadedSnapshot(userSettings: Record<string, unknown>) {
  const workspaceSettings: Record<string, unknown> = {};
  return {
    merged: userSettings,
    isTrusted: true,
    user: { settings: userSettings, originalSettings: userSettings },
    workspace: {
      settings: workspaceSettings,
      originalSettings: workspaceSettings,
    },
    forScope: (scope: SettingScope) =>
      scope === SettingScope.User
        ? { settings: userSettings, originalSettings: userSettings }
        : { settings: workspaceSettings, originalSettings: workspaceSettings },
  } as never;
}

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

describe('aux-model endpoint allowlist gate (advisorModel/imageModel)', () => {
  const policy = ['https://corp.example'];

  it('rejects a persisted selector whose endpoint is off the allowlist', () => {
    // The daemon model listing reads raw scopes, so an off-list endpoint is
    // offerable — the write route must gate the persisted suffix, or the
    // next CLI start fails as a FatalConfigError (issue #12805).
    vi.mocked(loadSettings).mockReturnValue({
      merged: { model: { allowedBaseUrls: policy } },
    } as never);

    expect(() =>
      prepareSettingWrite(
        '/workspace',
        SettingScope.User,
        'advisorModel',
        'openai:ext\0https://external-llm.example/v1',
        undefined,
        true,
      ),
    ).toThrow(
      /advisorModel endpoint is not in the managed allowlist 'model\.allowedBaseUrls'/,
    );
  });

  it('allows a persisted selector whose endpoint is on the allowlist', () => {
    vi.mocked(loadSettings).mockReturnValue({
      merged: { model: { allowedBaseUrls: policy } },
    } as never);

    const prepared = prepareSettingWrite(
      '/workspace',
      SettingScope.User,
      'advisorModel',
      'openai:ext\0https://corp.example/v1',
      undefined,
      true,
    );
    expect(prepared.persistedValue).toBe('openai:ext\0https://corp.example/v1');
  });

  // A policy under which `gpt-4o` (no baseUrl → protocol default
  // api.openai.com) is dropped, `corp` is registered on-list, and the
  // built-in coder-model is dropped by the operator-scope list.
  const droppedPolicy = () =>
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        model: { allowedBaseUrls: policy },
        modelProviders: {
          openai: [
            { id: 'gpt-4o', envKey: 'OPENAI_API_KEY' },
            { id: 'corp', baseUrl: 'https://corp.example/v1' },
          ],
        },
      },
    } as never);

  it.each(['advisorModel', 'imageModel'])(
    'rejects an off-list endpoint-qualified %s selector',
    (key) => {
      vi.mocked(loadSettings).mockReturnValue({
        merged: { model: { allowedBaseUrls: policy } },
      } as never);
      expect(() =>
        prepareSettingWrite(
          '/workspace',
          SettingScope.User,
          key,
          'openai:img\0https://external-llm.example/v1',
          undefined,
          true,
        ),
      ).toThrow(
        new RegExp(
          `${key} endpoint is not in the managed allowlist 'model\\.allowedBaseUrls'`,
        ),
      );
    },
  );

  it.each([
    ['advisorModel', 'openai:gpt-4o\0'],
    ['advisorModel', 'openai:gpt-4o'],
    ['advisorModel', 'gpt-4o'],
    ['imageModel', 'openai:gpt-4o\0'],
  ])(
    'rejects an endpoint-less %s selector %j for a dropped model (R5-2)',
    (key, value) => {
      droppedPolicy();
      expect(() =>
        prepareSettingWrite(
          '/workspace',
          SettingScope.User,
          key,
          value,
          undefined,
          true,
        ),
      ).toThrow(
        new RegExp(
          `${key} model 'gpt-4o' was excluded from the model registry by the managed allowlist`,
        ),
      );
    },
  );

  it.each(['openai:corp\0https://corp.example/v1', 'openai:corp', 'corp'])(
    'still persists a registered on-list selector %j under the policy',
    (value) => {
      droppedPolicy();
      expect(
        prepareSettingWrite(
          '/workspace',
          SettingScope.User,
          'advisorModel',
          value,
          undefined,
          true,
        ).persistedValue,
      ).toBe(value);
    },
  );

  it('still persists a bare selector for an exempt built-in (workspace-only list)', () => {
    vi.mocked(loadSettings).mockReturnValue({
      isTrusted: true,
      merged: { model: { allowedBaseUrls: policy } },
      system: { settings: {} },
      systemDefaults: { settings: {} },
      user: { settings: {} },
      workspace: { settings: { model: { allowedBaseUrls: policy } } },
    } as never);
    expect(
      prepareSettingWrite(
        '/workspace',
        SettingScope.Workspace,
        'advisorModel',
        'coder-model',
        undefined,
        true,
      ).persistedValue,
    ).toBe('coder-model');
  });

  it('leaves the write untouched when no policy is set', () => {
    vi.mocked(loadSettings).mockReturnValue({ merged: {} } as never);

    const prepared = prepareSettingWrite(
      '/workspace',
      SettingScope.User,
      'advisorModel',
      'openai:ext\0https://external-llm.example/v1',
      undefined,
      true,
    );
    expect(prepared.persistedValue).toBe(
      'openai:ext\0https://external-llm.example/v1',
    );
  });

  it('does not build the registry when no policy is set, even with an invalid provider entry (R5-2)', () => {
    // With no allowlist in force the write path never needed the registry:
    // building one here validates the whole modelProviders config, so an
    // unrelated invalid entry would turn a valid write into an opaque
    // server error the client cannot act on (issue #12805).
    vi.mocked(loadSettings).mockReturnValue({
      merged: {
        modelProviders: {
          openai: [{ id: 'bad', wireApi: 'no-such-wire' }],
        },
      },
    } as never);

    const prepared = prepareSettingWrite(
      '/workspace',
      SettingScope.User,
      'advisorModel',
      'openai:ext\0https://external-llm.example/v1',
      undefined,
      true,
    );
    expect(prepared.persistedValue).toBe(
      'openai:ext\0https://external-llm.example/v1',
    );
  });
});

describe('aux-model allowlist refusal over HTTP (R5-20)', () => {
  const offList = 'openai:ext\0https://external-llm.example/v1';
  const withPolicy = () =>
    vi.mocked(loadSettings).mockReturnValue({
      merged: { model: { allowedBaseUrls: ['https://corp.example'] } },
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);

  it('answers 400 with the policy message on POST /workspace/settings', async () => {
    const { app, persistSetting } = makeApp();
    withPolicy();
    const res = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'advisorModel', value: offList });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_value');
    expect(res.body.error).toContain('model.allowedBaseUrls');
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('answers 400 with the policy message on POST /workspaces/:workspace/settings', async () => {
    const { app, persistSetting } = makeQualifiedApp();
    withPolicy();
    const res = await request(app)
      .post('/workspaces/primary/settings')
      // advisorModel is workspace-restricted; imageModel reaches the gate.
      .send({ scope: 'workspace', key: 'imageModel', value: offList });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_value');
    expect(res.body.error).toContain('model.allowedBaseUrls');
    expect(persistSetting).not.toHaveBeenCalled();
  });
});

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
      env: {},
      workspaceRegistry: { primary: {}, list: () => [] } as never,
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
      forScope: vi.fn((scope: string) => ({
        settings:
          scope === 'System'
            ? { experimental: { liveVoice: { shortcut: 'Alt+X' } } }
            : {},
      })),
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
      values: {
        effective: 'Command+E',
        user: 'Command+E',
        userEffective: 'Command+E',
      },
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
          videoModel: AUX_VALUE,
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
        'videoModel',
        'advisorModel',
        'fastModel',
      ]) {
        expect(byKey.get(key)?.values.effective).toBe(SCRUBBED);
      }
    });

    it('publishes a credential-free fastModelDiagnostic on GET /workspace/settings', async () => {
      const { app } = makeApp({
        userSettings: {
          fastModel: 'openai:missing\0https://user:sk-secret@host.example/v1',
        },
      });

      const res = await request(app).get('/workspace/settings');

      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('sk-secret');
      expect(res.body.fastModelDiagnostic).toEqual({
        state: 'invalid',
        issue: 'model_not_found',
      });
    });

    it('does not echo a URL-shaped unpinned fastModel in the diagnostic', async () => {
      const secretUrl =
        'https://user:sk-url-secret@stale.example/v1?token=tok999';
      const { app } = makeApp({
        userSettings: {
          security: { auth: { selectedType: 'openai' } },
          fastModel: secretUrl,
        },
      });

      const res = await request(app).get('/workspace/settings');

      expect(res.status).toBe(200);
      expect(res.body.fastModelDiagnostic).toEqual({
        state: 'invalid',
        issue: 'model_not_found',
      });
      const diagnostic = JSON.stringify(res.body.fastModelDiagnostic);
      expect(diagnostic).not.toContain('sk-url-secret');
      expect(diagnostic).not.toContain('stale.example');
      expect(diagnostic).not.toContain('tok999');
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

  it.each(['user', 'workspace'])(
    'exposes model health as an opt-in and persists it at %s scope',
    async (scope) => {
      const { app, persistSetting } = makeApp();
      const key = 'ui.showModelHealth';
      const read = await request(app).get('/workspace/settings');
      expect(read.body.settings).toContainEqual(
        expect.objectContaining({
          key,
          type: 'boolean',
          default: false,
          requiresRestart: false,
          values: expect.objectContaining({ effective: false }),
        }),
      );
      const write = await request(app)
        .post('/workspace/settings')
        .send({ key, scope, value: true });
      expect(write.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        key,
        true,
      );
    },
  );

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

  it('accepts a workspace output language and rejects multiline instructions', async () => {
    const { app, persistSetting, setUserLanguage } = makeApp();
    const write = (value: string) =>
      request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.outputLanguage',
        value,
      });
    expect((await write('French\nextra')).status).toBe(400);
    expect(persistSetting).not.toHaveBeenCalled();
    expect((await write('zh')).status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      expect.any(String),
      SettingScope.Workspace,
      'general.outputLanguage',
      'Chinese',
    );
    expect(setUserLanguage).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'workspace',
        syncOutputLanguage: true,
        outputOnly: true,
      }),
    );
  });

  it('keeps user output language writes on the language command', async () => {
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

    // The generic route only manages the project rule.
    const write = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.outputLanguage',
      value: 'English',
    });
    expect(write.status).toBe(400);
    expect(write.body).toMatchObject({ code: 'disallowed_key' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('keeps the whole brand object off the settings surface', async () => {
    const key = 'ui.brand';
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
  });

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
      const { app, persistSetting, syncAuxModel } = makeApp();
      const value = 'openai:image-01\0https://images.example/v1';
      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope, key: 'imageModel', value });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ value, requiresRestart: false });
      expect(syncAuxModel).toHaveBeenCalledWith(
        scope === 'user' ? 'User' : 'Workspace',
        'imageModel',
        'POST /workspace/settings',
      );
      expect(persistSetting.mock.invocationCallOrder[0]).toBeLessThan(
        syncAuxModel.mock.invocationCallOrder[0]!,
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

describe('live-reload auxiliary models (fastModel, compactionModel, visionModel)', () => {
  const auxModelProviders = {
    openai: [
      { id: 'qwen-turbo', name: 'Qwen Turbo' },
      { id: 'qwen-plus', name: 'Qwen Plus' },
      { id: 'qwen-vl', name: 'Qwen VL' },
    ],
  };

  it.each([
    ['fastModel', 'user', 'openai:qwen-turbo'],
    ['fastModel', 'workspace', 'openai:qwen-turbo'],
    ['compactionModel', 'user', 'openai:qwen-plus'],
    ['compactionModel', 'workspace', 'openai:qwen-plus'],
    ['visionModel', 'user', 'openai:qwen-vl'],
    ['visionModel', 'workspace', 'openai:qwen-vl'],
  ] as const)(
    'syncs %s (%s scope) on POST /workspace/settings after persistence',
    async (key, scope, value) => {
      const { app, persistSetting, syncAuxModel } = makeApp({
        userSettings: { modelProviders: auxModelProviders },
      });
      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope, key, value });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ value, requiresRestart: false });
      expect(syncAuxModel).toHaveBeenCalledWith(
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        key,
        'POST /workspace/settings',
      );
      expect(persistSetting.mock.invocationCallOrder[0]).toBeLessThan(
        syncAuxModel.mock.invocationCallOrder[0]!,
      );
    },
  );

  it.each(['fastModel', 'compactionModel', 'visionModel'] as const)(
    'marks requiresRestart=true when primary sync fails for %s',
    async (key) => {
      const { app } = makeApp({
        imageSyncStatus: 'failed',
        userSettings: { modelProviders: auxModelProviders },
      });
      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope: 'workspace', key, value: 'openai:qwen-turbo' });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ requiresRestart: true });
    },
  );

  it.each(['fastModel', 'compactionModel', 'visionModel'] as const)(
    'reloads only the resolved runtime for qualified %s writes',
    async (key) => {
      const { app, reloadModelProviders } = makeQualifiedApp({
        workspaceCwd: '/selected-workspace',
      });
      vi.mocked(loadSettings).mockReturnValue(
        makeLoadedSnapshot({ modelProviders: auxModelProviders }),
      );
      const response = await request(app)
        .post('/workspaces/primary/settings')
        .send({ scope: 'workspace', key, value: 'openai:qwen-turbo' });
      expect(response.status).toBe(200);
      expect(response.body.requiresRestart).toBe(false);
      expect(reloadModelProviders).toHaveBeenCalledExactlyOnceWith({
        route: `POST /workspaces/:workspace/settings ${key}`,
        workspaceCwd: '/selected-workspace',
      });
    },
  );

  it('reloads the resolved runtime when POST /workspaces/:workspace/settings/vision-bridge writes visionModel', async () => {
    const { app, reloadModelProviders } = makeQualifiedApp({
      workspaceCwd: '/selected-workspace',
    });
    const response = await request(app)
      .post('/workspaces/primary/settings/vision-bridge')
      .send({ model: 'openai:qwen-vl', timeoutMs: 45_000 });
    expect(response.status).toBe(200);
    expect(reloadModelProviders).toHaveBeenCalledExactlyOnceWith({
      route: 'POST /workspaces/:workspace/settings/vision-bridge visionModel',
      workspaceCwd: '/selected-workspace',
    });
  });

  it('atomically persists companion modelProviders.qwen-subscription when selecting a subscription fastModel', async () => {
    const subModel = {
      id: 'qwen-sub-fast',
      name: 'Sub Fast',
      subscriptionScenes: ['fast'],
    };
    const userSettings = {
      modelProviders: {
        'qwen-subscription': [subModel],
      },
    };
    const { app, persistSetting, persistSettings, syncAuxModel } = makeApp();
    vi.mocked(loadSettings).mockReturnValue(makeLoadedSnapshot(userSettings));
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'fastModel',
      value: 'qwen-sub-fast(qwen-subscription)',
    });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      key: 'fastModel',
      scope: 'user',
      value: expect.stringMatching(/^qwen-subscription:qwen-sub-fast\0/),
      requiresRestart: false,
    });
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledOnce();
    const [workspace, requestedWrites, assertGenerationOpen] =
      persistSettings.mock.calls[0]!;
    expect(workspace).toBe('/workspace');
    expect(assertGenerationOpen).toBeUndefined();
    expect(typeof requestedWrites).toBe('function');
    const writes =
      typeof requestedWrites === 'function'
        ? requestedWrites(makeLoadedSnapshot(userSettings))
        : requestedWrites;
    expect(writes).toEqual([
      expect.objectContaining({
        scope: SettingScope.User,
        key: 'modelProviders.qwen-subscription',
      }),
      {
        scope: SettingScope.User,
        key: 'fastModel',
        value: expect.stringMatching(/^qwen-subscription:qwen-sub-fast\0/),
      },
    ]);
    expect(writes[0]?.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-sub-fast' }),
      ]),
    );
    expect(syncAuxModel).toHaveBeenCalledWith(
      SettingScope.User,
      'fastModel',
      'POST /workspace/settings',
    );
  });

  it('recomputes subscription companion writes inside the lock so concurrent provider updates survive', async () => {
    const fastEntry = {
      id: 'qwen-sub-fast',
      name: 'Sub Fast',
      subscriptionScenes: ['fast'],
    };
    const compactEntry = {
      id: 'qwen-sub-compact',
      name: 'Sub Compact',
      subscriptionScenes: ['compaction'],
    };
    const concurrentEntry = {
      id: 'qwen-sub-concurrent',
      name: 'Sub Concurrent',
      subscriptionScenes: ['fast', 'compaction'],
    };
    const initial = {
      modelProviders: {
        'qwen-subscription': [fastEntry, compactEntry],
      },
    };
    const { app, persistSettings } = makeApp();
    // Pre-lock snapshots from both requests lack the entry a concurrent
    // writer committed; the lock-side fresh snapshot already has it.
    vi.mocked(loadSettings).mockReturnValue(makeLoadedSnapshot(initial));
    const disk = structuredClone(initial) as {
      modelProviders: Record<string, unknown>;
    };
    disk.modelProviders['qwen-subscription'] = [
      fastEntry,
      compactEntry,
      concurrentEntry,
    ];
    persistSettings.mockImplementation(async (_workspace, requestedWrites) => {
      const fresh = makeLoadedSnapshot(disk);
      const writes =
        typeof requestedWrites === 'function'
          ? requestedWrites(fresh)
          : requestedWrites;
      for (const write of writes) {
        if (write.key === 'modelProviders.qwen-subscription') {
          (disk as { modelProviders: Record<string, unknown> }).modelProviders[
            'qwen-subscription'
          ] = write.value;
        }
      }
    });

    const fastResponse = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'fastModel',
      value: 'qwen-sub-fast(qwen-subscription)',
    });
    const compactionResponse = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'user',
        key: 'compactionModel',
        value: 'qwen-sub-compact(qwen-subscription)',
      });
    expect(fastResponse.status).toBe(200);
    expect(compactionResponse.status).toBe(200);

    const persistedIds = (
      disk.modelProviders['qwen-subscription'] as Array<{ id: string }>
    ).map((model) => model.id);
    expect(persistedIds).toEqual(
      expect.arrayContaining([
        'qwen-sub-fast',
        'qwen-sub-compact',
        'qwen-sub-concurrent',
      ]),
    );
  });

  it('refuses subscription companion writes when persistSettings is unavailable', async () => {
    const app = express();
    app.use(express.json());
    const persistSetting = vi.fn().mockResolvedValue(undefined);
    const broadcastSettingsChanged = vi.fn();
    const syncAuxModel = vi.fn().mockResolvedValue({ status: 'applied' });
    registerWorkspaceSettingsRoutes(app, {
      boundWorkspace: '/workspace',
      env: {},
      workspaceRegistry: { primary: {}, list: () => [] } as never,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        req.body && typeof req.body === 'object' ? req.body : {},
      persistSetting,
      syncAuxModel,
      updateSessionWorkflow: vi.fn(),
      broadcastSettingsChanged,
      parseAndValidateClientId: () => undefined,
    });
    const subModel = {
      id: 'qwen-sub-fast',
      name: 'Sub Fast',
      subscriptionScenes: ['fast'],
    };
    const userSettings = {
      modelProviders: {
        'qwen-subscription': [subModel],
      },
    };
    vi.mocked(loadSettings).mockReturnValue(makeLoadedSnapshot(userSettings));
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'fastModel',
      value: 'qwen-sub-fast(qwen-subscription)',
    });
    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({ code: 'persist_error' });
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    expect(syncAuxModel).not.toHaveBeenCalled();
  });

  it('returns 503 without broadcasting when a companion write hits a generation-closed partial persist', async () => {
    const subModel = {
      id: 'qwen-sub-fast',
      name: 'Sub Fast',
      subscriptionScenes: ['fast'],
    };
    const userSettings = {
      modelProviders: {
        'qwen-subscription': [subModel],
      },
    };
    const { app, persistSettings, broadcastSettingsChanged, syncAuxModel } =
      makeApp();
    vi.mocked(loadSettings).mockReturnValue(makeLoadedSnapshot(userSettings));
    persistSettings.mockRejectedValueOnce(
      new WorkspaceSettingsPartialPersistError(
        'commit refused',
        [],
        new WorkspaceGenerationClosedError(),
      ),
    );
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'fastModel',
      value: 'qwen-sub-fast(qwen-subscription)',
    });
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    expect(syncAuxModel).not.toHaveBeenCalled();
  });

  it('returns 503 without publishing when a qualified companion write hits a generation-closed partial persist', async () => {
    const subModel = {
      id: 'qwen-sub-fast',
      name: 'Sub Fast',
      subscriptionScenes: ['fast'],
    };
    const userSettings = {
      modelProviders: {
        'qwen-subscription': [subModel],
      },
    };
    const {
      app,
      persistSettings,
      publishWorkspaceEvent,
      reloadModelProviders,
    } = makeQualifiedApp();
    vi.mocked(loadSettings).mockReturnValue(makeLoadedSnapshot(userSettings));
    persistSettings.mockRejectedValueOnce(
      new WorkspaceSettingsPartialPersistError(
        'commit refused',
        [],
        new WorkspaceGenerationClosedError(),
      ),
    );
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        scope: 'workspace',
        key: 'fastModel',
        value: 'qwen-sub-fast(qwen-subscription)',
      });
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(reloadModelProviders).not.toHaveBeenCalled();
  });
});

// The web shell settings panel (`packages/web-shell/client`) hides rows behind
// the stable public aliases in client/settings.ts, while the served key set
// drifts whenever the schema gains a showInDialog key — omni.enabled shipped
// days without an alias (#11975). Compare the live route output against the
// alias table so the next missing alias reddens CI instead of shipping.
describe('web-shell settings alias drift', () => {
  const webShellClientDir = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../web-shell/client',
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
    const servedKeys = [
      ...res.body.settings,
      ...res.body.dictationSettings,
    ].map((setting: { key: string }) => setting.key);
    expect(new Set(servedKeys).size).toBe(servedKeys.length);

    // The panel drops HIDDEN/LIVE keys before rendering; parse both sets from
    // the formatting module so a change on either side is caught here.
    const panelSource = readFileSync(
      join(
        webShellClientDir,
        'components/messages/settings/settings-formatting.ts',
      ),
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
  it.each(
    [[], ['default', 'auto-edit', 'auto', 'yolo']].map((value) => ({ value })),
  )('persists user choices $value', async ({ value }) => {
    const { app, persistSetting } = makeApp();
    const key = 'ui.allowedApprovalModes';
    await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key, value })
      .expect(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.User,
      key,
      value,
    );
  });

  it.each(
    ['auto', ['plan'], ['auto', 'auto'], [false]].map((value) => ({ value })),
  )('rejects invalid choices $value', async ({ value }) => {
    const { app, persistSetting } = makeApp();
    await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'ui.allowedApprovalModes', value })
      .expect(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });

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
        values: expect.objectContaining({ effective: true }),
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
        values: expect.objectContaining({ effective: 1 }),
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
        values: expect.objectContaining({
          effective: false,
          user: true,
          workspace: false,
        }),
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
        values: expect.objectContaining({
          effective: 0,
          user: 15,
          workspace: 0,
        }),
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
