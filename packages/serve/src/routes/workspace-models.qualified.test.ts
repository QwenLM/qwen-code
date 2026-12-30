/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { registerWorkspaceModelsRoutes } from './workspace-models.js';
import { createSettingsBroadcaster } from '../settings-broadcast.js';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  readSettingsSnapshot,
  SETTINGS_VERSION,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
} from '../workspace-service/types.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

let rootDir: string;
let homeDir: string;
let primaryCwd: string;
let secondaryCwd: string;
let siblingCwd: string;
let untrustedCwd: string;
let prevQwenHome: string | undefined;

function writeSettings(dir: string, settings: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

const readPrimary = () =>
  fs.readFileSync(path.join(primaryCwd, '.qwen', 'settings.json'), 'utf8');

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-models-qualified-'));
  homeDir = path.join(rootDir, 'home');
  primaryCwd = path.join(rootDir, 'primary');
  secondaryCwd = path.join(rootDir, 'secondary');
  siblingCwd = path.join(rootDir, 'sibling');
  untrustedCwd = path.join(rootDir, 'untrusted');
  for (const dir of [
    homeDir,
    primaryCwd,
    secondaryCwd,
    siblingCwd,
    untrustedCwd,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  mockedHome.dir = homeDir;
  prevQwenHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = homeDir;
  writeSettings(homeDir, {});
  for (const [cwd, id, baseUrl] of [
    [primaryCwd, 'primary-model', 'https://primary.example/v1'],
    [secondaryCwd, 'secondary-model', 'https://secondary.example/v1'],
    [siblingCwd, 'sibling-model', 'https://sibling.example/v1'],
  ] as const) {
    writeSettings(path.join(cwd, '.qwen'), {
      modelProviders: { openai: [{ id, baseUrl }] },
    });
  }
});

afterEach(() => {
  mockedHome.dir = '';
  if (prevQwenHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevQwenHome;
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function makeQualifiedHarness(opts?: {
  closedSecondary?: boolean;
  secondaryEnv?: Record<string, string>;
  daemonEnv?: Record<string, string>;
  secondaryKnownClients?: string[];
  persistSettings?: (
    workspace: string,
    writes: WorkspaceSettingsWrite[],
    assertOpen?: () => void,
    snapshotEnv?: Readonly<NodeJS.ProcessEnv>,
  ) => Promise<void>;
  syncModelProvidersRuntime?: (
    writeScope: SettingScope,
    method: 'PATCH' | 'DELETE',
    route?: string,
  ) => Promise<{ status: 'applied' | 'failed' }>;
}) {
  const makeBridge = (knownClients: string[] = []) => {
    const publishWorkspaceEvent = vi.fn();
    const known = new Set(knownClients);
    return {
      publishWorkspaceEvent,
      knownClientIds: () => known,
    };
  };

  const primaryBridge = makeBridge(['primary-client']);
  const secondaryBridge = makeBridge(
    opts?.secondaryKnownClients ?? ['sec-client'],
  );
  const siblingBridge = makeBridge(['sib-client']);
  const untrustedBridge = makeBridge();

  const primaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
  const secondaryReload = vi.fn().mockResolvedValue({ status: 'applied' });
  const siblingReload = vi.fn().mockResolvedValue({ status: 'applied' });
  const invalidateServeFeaturesCache = vi.fn();

  const runtime = (
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
    bridge: ReturnType<typeof makeBridge>,
    reloadModelProviders: ReturnType<typeof vi.fn>,
    primary = false,
    closed = false,
  ) =>
    ({
      workspaceId,
      workspaceCwd,
      trusted,
      primary,
      bridge: bridge as unknown as AcpSessionBridge,
      workspaceService: { reloadModelProviders },
      env: {
        mode: 'runtime-overlay',
        effectiveEnv:
          workspaceId === 'secondary' ? (opts?.secondaryEnv ?? {}) : {},
        overlayKeys: [],
      },
      generationGuard: {
        assertOpen: () => {
          if (closed) {
            throw new WorkspaceGenerationClosedError();
          }
        },
      },
    }) as unknown as WorkspaceRuntime;

  const registry = createWorkspaceRegistry([
    runtime('primary', primaryCwd, true, primaryBridge, primaryReload, true),
    runtime(
      'secondary',
      secondaryCwd,
      true,
      secondaryBridge,
      secondaryReload,
      false,
      opts?.closedSecondary,
    ),
    runtime('sibling', siblingCwd, true, siblingBridge, siblingReload),
    runtime('untrusted', untrustedCwd, false, untrustedBridge, vi.fn()),
  ]);

  const broadcastSettingsChanged = createSettingsBroadcaster({
    primaryBridge: primaryBridge as unknown as AcpSessionBridge,
    primaryBoundWorkspace: primaryCwd,
    workspaceRegistry: registry,
    invalidateServeFeaturesCache,
  });

  const syncModelProvidersRuntime = vi.fn(
    opts?.syncModelProvidersRuntime ??
      (async () => ({ status: 'applied' as const })),
  );

  const persistSettings = vi.fn(
    opts?.persistSettings ??
      (async (
        ws: string,
        writes: WorkspaceSettingsWrite[],
        assertOpen?: () => void,
        snapshotEnv?: Readonly<NodeJS.ProcessEnv>,
      ) => {
        assertOpen?.();
        const loaded = readSettingsSnapshot(ws, {
          environment: snapshotEnv ?? {},
          workspaceTrusted: true,
        });
        loaded.setValues(writes, undefined, assertOpen);
      }),
  );

  const app = express();
  app.use(express.json());
  const gate = vi.fn();
  const mutate = vi.fn(
    (opts?: { strict?: boolean }) =>
      (req: express.Request, _res: express.Response, next: () => void) => {
        gate(opts, req.path);
        next();
      },
  );
  registerWorkspaceModelsRoutes(app, {
    boundWorkspace: primaryCwd,
    workspaceRegistry: registry,
    env: { QWEN_HOME: homeDir, ...(opts?.daemonEnv ?? {}) },
    baseEnv: { QWEN_HOME: homeDir },
    isWorkspaceTrusted: () => true,
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {},
    persistSettings,
    broadcastSettingsChanged,
    parseAndValidateClientId: () => undefined,
    syncModelProvidersRuntime,
  });
  return {
    app,
    gate,
    mutate,
    primaryBridge,
    secondaryBridge,
    siblingBridge,
    primaryReload,
    secondaryReload,
    siblingReload,
    syncModelProvidersRuntime,
    invalidateServeFeaturesCache,
    persistSettings,
  };
}

function makeApp(opts?: {
  closedSecondary?: boolean;
  secondaryEnv?: Record<string, string>;
  daemonEnv?: Record<string, string>;
}) {
  return makeQualifiedHarness(opts).app;
}

describe('GET /workspaces/:workspace/models', () => {
  it('lists model configurations from the selected trusted workspace instead of primary', async () => {
    const app = makeApp();
    const res = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const ids = (res.body.models as Array<{ modelId: string }>).map(
      (m) => m.modelId,
    );
    expect(ids).toEqual(['secondary-model']);
  });

  it('resolves ${VAR} through the selected runtime overlay, not the daemon environment', async () => {
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'secondary-model', baseUrl: '${SECONDARY_BASE_URL}' }],
      },
    });
    const app = makeApp({
      secondaryEnv: {
        SECONDARY_BASE_URL: 'https://secondary-runtime.example/v1',
      },
      // The daemon holds the same variable with a different value; reading
      // through process.env would leak the primary endpoint into this answer.
      daemonEnv: { SECONDARY_BASE_URL: 'https://primary-daemon.example/v1' },
    });

    const res = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    expect(res.body.models[0].baseUrl).toBe(
      'https://secondary-runtime.example/v1',
    );
  });

  it('does not rewrite a corrupt settings file just because someone listed models', async () => {
    const file = path.join(secondaryCwd, '.qwen', 'settings.json');
    const corrupt = '{ "modelProviders": { broken';
    fs.writeFileSync(file, corrupt);
    const app = makeApp();

    await request(app).get('/workspaces/secondary/models').expect(500);

    expect(fs.readFileSync(file, 'utf8')).toBe(corrupt);
    expect(fs.existsSync(`${file}.corrupted`)).toBe(false);
  });

  it('refuses unknown, untrusted, and draining workspaces without falling back to primary', async () => {
    await request(makeApp()).get('/workspaces/missing/models').expect(400);
    await request(makeApp()).get('/workspaces/untrusted/models').expect(403);
    await request(makeApp({ closedSecondary: true }))
      .get('/workspaces/secondary/models')
      .expect(503);
  });

  it('resolves ${VAR} on legacy GET /workspace/models from deps.env rather than process.env', async () => {
    writeSettings(path.join(primaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'primary-model', baseUrl: '${PRIMARY_BASE_URL}' }],
      },
    });
    const prev = process.env['PRIMARY_BASE_URL'];
    process.env['PRIMARY_BASE_URL'] = 'https://process-env.example/v1';
    try {
      const app = makeApp({
        daemonEnv: { PRIMARY_BASE_URL: 'https://primary-runtime.example/v1' },
      });
      const res = await request(app).get('/workspace/models').expect(200);
      expect(res.body.models[0].baseUrl).toBe(
        'https://primary-runtime.example/v1',
      );
    } finally {
      if (prev === undefined) delete process.env['PRIMARY_BASE_URL'];
      else process.env['PRIMARY_BASE_URL'] = prev;
    }
  });

  it.each([
    ['/workspace/models', () => primaryCwd, 'primary-model'],
    ['/workspaces/secondary/models', () => secondaryCwd, 'secondary-model'],
  ] as const)(
    'GET %s tolerates a future or non-numeric $version in memory without rewriting the file',
    async (url, getCwd, expectedModelId) => {
      const file = path.join(getCwd(), '.qwen', 'settings.json');
      for (const version of [SETTINGS_VERSION + 5, '5']) {
        const raw = JSON.stringify(
          {
            $version: version,
            modelProviders: {
              openai: [
                {
                  id: expectedModelId,
                  baseUrl: 'https://versioned.example/v1',
                },
              ],
            },
          },
          null,
          2,
        );
        fs.writeFileSync(file, raw);

        const res = await request(makeApp()).get(url).expect(200);
        expect(
          (res.body.models as Array<{ modelId: string }>).map((m) => m.modelId),
        ).toEqual([expectedModelId]);
        expect(fs.readFileSync(file, 'utf8')).toBe(raw);
      }
    },
  );
});

describe('PATCH /workspaces/:workspace/models', () => {
  it('updates and resets contextWindowSize strictly in the secondary workspace with isolated broadcast and reload', async () => {
    const h = makeQualifiedHarness();
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;
    const primaryBefore = readPrimary();

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, contextWindowSize: 65536 })
      .expect(200);

    expect(res.body).toEqual({
      updated: true,
      key,
      requiresRestart: true,
      runtimeSync: { status: 'applied' },
    });
    const after = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    expect(after.body.models[0].contextWindowSize).toBe(65536);
    expect(readPrimary()).toBe(primaryBefore);

    // Workspace-scoped write only notifies and reloads the target secondary runtime.
    expect(
      h.secondaryBridge.publishWorkspaceEvent,
    ).toHaveBeenCalledExactlyOnceWith({
      type: 'settings_changed',
      data: { key: 'modelProviders', value: undefined, scope: 'workspace' },
      originatorClientId: 'sec-client',
    });
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.siblingBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.secondaryReload).toHaveBeenCalledExactlyOnceWith({
      route: 'PATCH /workspaces/:workspace/models',
      workspaceCwd: secondaryCwd,
    });
    expect(h.primaryReload).not.toHaveBeenCalled();
    expect(h.siblingReload).not.toHaveBeenCalled();
    expect(h.syncModelProvidersRuntime).not.toHaveBeenCalled();

    // Reset to default via null.
    await request(h.app)
      .patch('/workspaces/secondary/models')
      .send({ key, contextWindowSize: null })
      .expect(200);
    const reset = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    expect(reset.body.models[0].contextWindowSize).toBeUndefined();
  });

  it('resolves ${VAR} from the secondary runtime overlay when matching keys on PATCH', async () => {
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'secondary-model', baseUrl: '${SECONDARY_BASE_URL}' }],
      },
    });
    const h = makeQualifiedHarness({
      secondaryEnv: {
        SECONDARY_BASE_URL: 'https://secondary-overlay.example/v1',
      },
      daemonEnv: {
        SECONDARY_BASE_URL: 'https://primary-daemon.example/v1',
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    await request(h.app)
      .patch('/workspaces/secondary/models')
      .send({ key, contextWindowSize: 131072 })
      .expect(200);

    const updated = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    expect(updated.body.models[0].contextWindowSize).toBe(131072);
  });

  it('fans out broadcast and cross-runtime reload when PATCH mutates a User-scoped model from a secondary workspace', async () => {
    writeSettings(path.join(homeDir, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'user-model', baseUrl: 'https://user.example/v1' }],
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {});
    const h = makeQualifiedHarness();
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, contextWindowSize: 32768 })
      .expect(200);

    for (const [bridge, originator] of [
      [h.secondaryBridge, 'sec-client'],
      [h.primaryBridge, undefined],
      [h.siblingBridge, undefined],
    ] as const) {
      expect(bridge.publishWorkspaceEvent).toHaveBeenCalledExactlyOnceWith({
        type: 'settings_changed',
        data: { key: 'modelProviders', value: undefined, scope: 'user' },
        ...(originator ? { originatorClientId: originator } : {}),
      });
    }
    expect(h.syncModelProvidersRuntime).toHaveBeenCalledExactlyOnceWith(
      SettingScope.User,
      'PATCH',
      'PATCH /workspaces/:workspace/models',
    );
  });

  it('fans out the User-scoped writes a Workspace-owned model patch carries', async () => {
    const oldUrl = 'https://old.example/v1';
    writeSettings(path.join(homeDir, '.qwen'), {
      model: {
        preferences: {
          [getModelPreferenceKey('openai', 'ws-model', oldUrl)]: {
            contextWindow: 65536,
          },
        },
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'ws-model', baseUrl: oldUrl }],
      },
    });
    const h = makeQualifiedHarness();
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, baseUrl: 'https://new.example/v1' })
      .expect(200);

    const userEvents = h.primaryBridge.publishWorkspaceEvent.mock.calls.filter(
      ([event]) =>
        (event as { data?: { scope?: string } }).data?.scope === 'user',
    );
    expect(userEvents.length).toBeGreaterThan(0);
    expect(
      userEvents.some(
        ([event]) =>
          (event as { data?: { key?: string } }).data?.key ===
          'model.preferences',
      ),
    ).toBe(true);
    expect(h.siblingBridge.publishWorkspaceEvent).toHaveBeenCalled();
    // Broadcasting is only half of it: the live reload must fan out too, which
    // requires upgrading the sync scope to User like the DELETE path does.
    expect(h.syncModelProvidersRuntime).toHaveBeenCalledWith(
      SettingScope.User,
      'PATCH',
      expect.anything(),
    );
  });

  it('fails closed for unknown, untrusted, closed, and invalid-clientId requests without touching primary', async () => {
    const validKey = 'a'.repeat(64);
    const h = makeQualifiedHarness();

    await request(h.app)
      .patch('/workspaces/missing/models')
      .send({ key: validKey, contextWindowSize: 8192 })
      .expect(400);
    await request(h.app)
      .patch('/workspaces/untrusted/models')
      .send({ key: validKey, contextWindowSize: 8192 })
      .expect(403);
    await request(makeQualifiedHarness({ closedSecondary: true }).app)
      .patch('/workspaces/secondary/models')
      .send({ key: validKey, contextWindowSize: 8192 })
      .expect(503);
    // Client id registered on primary must be rejected on secondary bridge.
    await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'primary-client')
      .send({ key: validKey, contextWindowSize: 8192 })
      .expect(400);
    await request(h.app)
      .patch('/workspaces/secondary/models')
      .send({ key: 'not-a-sha', contextWindowSize: 8192 })
      .expect(400);

    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.primaryReload).not.toHaveBeenCalled();
  });

  it('maps a stale-snapshot partial persist with zero committed writes to 409 without broadcast or reload', async () => {
    const h = makeQualifiedHarness({
      persistSettings: async (_ws, _writes, assertOpen) => {
        writeSettings(path.join(secondaryCwd, '.qwen'), {
          modelProviders: {
            openai: [
              {
                id: 'changed-concurrently',
                baseUrl: 'https://other.example/v1',
              },
            ],
          },
        });
        try {
          assertOpen?.();
        } catch (cause) {
          throw new WorkspaceSettingsPartialPersistError('partial', [], cause);
        }
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, contextWindowSize: 65536 })
      .expect(409);
    expect(res.body).toEqual({
      error:
        'Model configuration changed or is ambiguous. Reload and try again.',
      code: 'stale_or_ambiguous',
    });
    expect(h.secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.secondaryReload).not.toHaveBeenCalled();
  });

  // The plan writes the User scope too (preference migration), so a concurrent
  // edit there must invalidate the snapshot even though the model's own scope
  // is untouched.
  it('rejects a concurrent write to a non-owning scope the patch also writes', async () => {
    const oldUrl = 'https://old.example/v1';
    writeSettings(path.join(homeDir, '.qwen'), {
      model: {
        preferences: {
          [getModelPreferenceKey('openai', 'ws-model', oldUrl)]: {
            contextWindow: 65536,
          },
        },
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: { openai: [{ id: 'ws-model', baseUrl: oldUrl }] },
    });
    const h = makeQualifiedHarness({
      persistSettings: async (_ws, _writes, assertOpen) => {
        writeSettings(path.join(homeDir, '.qwen'), {
          model: { preferences: { 'openai/other': { contextWindow: 1024 } } },
        });
        assertOpen?.();
        return { ok: true } as never;
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, baseUrl: 'https://new.example/v1' })
      .expect(409);
    expect(res.body.code).toBe('stale_or_ambiguous');
    expect(h.secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // The snapshot only covers scopes the patch writes: a concurrent edit to a
  // writable scope the patch does not touch must not reject it.
  it('tolerates a concurrent write to a writable scope the patch does not write', async () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: { openai: [{ id: 'ws-model', baseUrl: oldUrl }] },
    });
    const h = makeQualifiedHarness({
      persistSettings: async (_ws, writes, assertOpen) => {
        writeSettings(path.join(homeDir, '.qwen'), {
          model: { preferences: { 'openai/other': { contextWindow: 1024 } } },
        });
        assertOpen?.();
        const loaded = readSettingsSnapshot(secondaryCwd, {
          environment: { QWEN_HOME: homeDir },
          workspaceTrusted: true,
        });
        loaded.setValues(writes, undefined, assertOpen);
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, baseUrl: newUrl })
      .expect(200);
    expect(res.body).toMatchObject({ updated: true });
  });

  // A partial persist whose cause is a closed generation must surface the
  // runtime-unavailable response, not a generic 500.
  it('maps a wrapped generation-closed cause in partial persist to 503', async () => {
    const h = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError('partial', [], {
          code: 'workspace_generation_closed',
        });
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, contextWindowSize: 65536 })
      .expect(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // Committed writes do not buy a broadcast when the wrapped cause is a closed
  // generation: the precheck must win over the partial-persist recovery so no
  // peer is told about writes belonging to a retired generation.
  it('suppresses broadcasts and reload when a partial persist with committed writes wraps a closed generation', async () => {
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'secondary-model', baseUrl: 'https://old.example/v1' }],
      },
    });
    const h = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError(
          'partial',
          [
            { scope: SettingScope.Workspace, key: 'modelProviders', value: {} },
            {
              scope: SettingScope.User,
              key: 'model.baseUrl',
              value: 'https://new.example/v1',
            },
          ],
          new WorkspaceGenerationClosedError('closed mid-persist'),
        );
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, baseUrl: 'https://new.example/v1' })
      .expect(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.secondaryReload).not.toHaveBeenCalled();
    expect(h.syncModelProvidersRuntime).not.toHaveBeenCalled();
  });

  it('broadcasts committed writes, reloads the target runtime when modelProviders committed, and returns partial_persist_error with committedKeys', async () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'secondary-model', baseUrl: oldUrl }],
      },
      model: { name: 'secondary-model', baseUrl: oldUrl },
    });
    const h = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError(
          'partial',
          [
            { scope: SettingScope.Workspace, key: 'modelProviders', value: {} },
            {
              scope: SettingScope.Workspace,
              key: 'model.baseUrl',
              value: newUrl,
            },
          ],
          new Error('disk full'),
        );
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, baseUrl: newUrl })
      .expect(500);
    expect(res.body).toEqual({
      error: 'Model configuration update only partially persisted',
      code: 'partial_persist_error',
      committedKeys: ['modelProviders', 'model.baseUrl'],
    });
    expect(h.secondaryBridge.publishWorkspaceEvent).toHaveBeenCalledTimes(2);
    expect(h.secondaryBridge.publishWorkspaceEvent).toHaveBeenNthCalledWith(1, {
      type: 'settings_changed',
      data: { key: 'modelProviders', value: undefined, scope: 'workspace' },
      originatorClientId: 'sec-client',
    });
    expect(h.secondaryBridge.publishWorkspaceEvent).toHaveBeenNthCalledWith(2, {
      type: 'settings_changed',
      data: { key: 'model.baseUrl', value: newUrl, scope: 'workspace' },
      originatorClientId: 'sec-client',
    });
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.siblingBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.secondaryReload).toHaveBeenCalledTimes(1);
    expect(h.syncModelProvidersRuntime).not.toHaveBeenCalled();
  });

  it('fans out partial-persist runtime reload to User scope when any committed write is User-scoped', async () => {
    const oldUrl = 'https://old.example/v1';
    const newUrl = 'https://new.example/v1';
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'secondary-model', baseUrl: oldUrl }],
      },
    });
    const h = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError(
          'partial',
          [
            { scope: SettingScope.Workspace, key: 'modelProviders', value: {} },
            { scope: SettingScope.User, key: 'model.baseUrl', value: newUrl },
          ],
          new Error('eacces'),
        );
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, baseUrl: newUrl })
      .expect(500);
    expect(res.body).toEqual({
      error: 'Model configuration update only partially persisted',
      code: 'partial_persist_error',
      committedKeys: ['modelProviders', 'model.baseUrl'],
    });
    expect(h.syncModelProvidersRuntime).toHaveBeenCalledWith(
      SettingScope.User,
      'PATCH',
      expect.anything(),
    );
  });

  it('skips runtime reload on partial persist when modelProviders did not commit', async () => {
    const h = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError(
          'partial',
          [
            {
              scope: SettingScope.Workspace,
              key: 'model.preferences',
              value: {},
            },
          ],
          new Error('disk full'),
        );
      },
    });
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, contextWindowSize: 65536 })
      .expect(500);
    expect(res.body).toEqual({
      error: 'Model configuration update only partially persisted',
      code: 'partial_persist_error',
      committedKeys: ['model.preferences'],
    });
    expect(h.secondaryReload).not.toHaveBeenCalled();
    expect(h.syncModelProvidersRuntime).not.toHaveBeenCalled();
  });

  it('returns 503 when the generation closes during partial-persist runtime reload', async () => {
    const h = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError(
          'partial',
          [{ scope: SettingScope.Workspace, key: 'modelProviders', value: {} }],
          new Error('disk full'),
        );
      },
    });
    h.secondaryReload.mockRejectedValueOnce(
      new WorkspaceGenerationClosedError('closed during partial reload'),
    );
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const key = listed.body.models[0].key as string;

    const res = await request(h.app)
      .patch('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({ key, contextWindowSize: 65536 })
      .expect(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });
});

describe('DELETE /workspaces/:workspace/models', () => {
  it('deletes a workspace-scoped model strictly from the secondary workspace with isolated broadcast and reload', async () => {
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [
          { id: 'secondary-model', baseUrl: '${SECONDARY_BASE_URL}' },
          { id: 'keep-model', baseUrl: 'https://keep.example/v1' },
        ],
      },
      model: { name: 'secondary-model' },
    });
    const h = makeQualifiedHarness({
      secondaryEnv: {
        SECONDARY_BASE_URL: 'https://secondary-overlay.example/v1',
      },
    });
    const primaryBefore = readPrimary();
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const target = (
      listed.body.models as Array<{
        key: string;
        authType: string;
        modelId: string;
        baseUrl?: string;
      }>
    ).find((m) => m.modelId === 'secondary-model')!;

    const res = await request(h.app)
      .delete('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({
        key: target.key,
        authType: target.authType,
        modelId: target.modelId,
        baseUrl: target.baseUrl,
      })
      .expect(200);

    expect(res.body).toEqual({
      removed: true,
      clearedActiveModel: true,
      requiresRestart: false,
      runtimeSync: { status: 'applied' },
    });
    const remaining = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    expect(
      (remaining.body.models as Array<{ modelId: string }>).map(
        (m) => m.modelId,
      ),
    ).toEqual(['keep-model']);
    expect(readPrimary()).toBe(primaryBefore);

    expect(h.secondaryBridge.publishWorkspaceEvent).toHaveBeenCalled();
    expect(
      h.secondaryBridge.publishWorkspaceEvent.mock.calls.every(
        ([event]) =>
          event.data.scope === 'workspace' &&
          event.originatorClientId === 'sec-client',
      ),
    ).toBe(true);
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.siblingBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.secondaryReload).toHaveBeenCalledExactlyOnceWith({
      route: 'DELETE /workspaces/:workspace/models',
      workspaceCwd: secondaryCwd,
    });
    expect(h.primaryReload).not.toHaveBeenCalled();
    expect(h.siblingReload).not.toHaveBeenCalled();
    expect(h.syncModelProvidersRuntime).not.toHaveBeenCalled();
  });

  it('fans out broadcast and cross-runtime reload when DELETE removes a User-scoped model from a secondary workspace', async () => {
    writeSettings(path.join(homeDir, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'user-model', baseUrl: 'https://user.example/v1' }],
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {});
    const h = makeQualifiedHarness();
    const listed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const target = listed.body.models[0];

    await request(h.app)
      .delete('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'sec-client')
      .send({
        key: target.key,
        authType: target.authType,
        modelId: target.modelId,
        baseUrl: target.baseUrl,
      })
      .expect(200);

    for (const [bridge, originator] of [
      [h.secondaryBridge, 'sec-client'],
      [h.primaryBridge, undefined],
      [h.siblingBridge, undefined],
    ] as const) {
      expect(bridge.publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'settings_changed',
          data: expect.objectContaining({
            key: 'modelProviders',
            scope: 'user',
          }),
          ...(originator ? { originatorClientId: originator } : {}),
        }),
      );
    }
    expect(h.syncModelProvidersRuntime).toHaveBeenCalledExactlyOnceWith(
      SettingScope.User,
      'DELETE',
      'DELETE /workspaces/:workspace/models',
    );
  });

  it('fails closed for unknown, untrusted, closed, invalid-clientId, and partial-persist cases on DELETE', async () => {
    const payload = { authType: 'openai', modelId: 'secondary-model' };
    const h = makeQualifiedHarness();

    await request(h.app)
      .delete('/workspaces/missing/models')
      .send(payload)
      .expect(400);
    await request(h.app)
      .delete('/workspaces/untrusted/models')
      .send(payload)
      .expect(403);
    await request(makeQualifiedHarness({ closedSecondary: true }).app)
      .delete('/workspaces/secondary/models')
      .send(payload)
      .expect(503);
    await request(h.app)
      .delete('/workspaces/secondary/models')
      .set('X-Qwen-Client-Id', 'primary-client')
      .send(payload)
      .expect(400);
    expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();

    const partial = makeQualifiedHarness({
      persistSettings: async () => {
        throw new WorkspaceSettingsPartialPersistError(
          'partial',
          [{ scope: SettingScope.Workspace, key: 'modelProviders', value: {} }],
          new Error('disk full'),
        );
      },
    });
    const res = await request(partial.app)
      .delete('/workspaces/secondary/models')
      .send(payload)
      .expect(500);
    expect(res.body.code).toBe('partial_persist_error');
    expect(res.body.committedKeys).toEqual(['modelProviders']);
    expect(
      partial.secondaryBridge.publishWorkspaceEvent,
    ).toHaveBeenCalledOnce();
    expect(partial.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(partial.secondaryReload).toHaveBeenCalledExactlyOnceWith({
      route: 'DELETE /workspaces/:workspace/models',
      workspaceCwd: secondaryCwd,
    });

    // Optimistic concurrency conflict when secondary workspace settings change before commit.
    const conflictHarness = makeQualifiedHarness({
      persistSettings: async (_ws, _writes, assertOpen) => {
        writeSettings(path.join(secondaryCwd, '.qwen'), {
          modelProviders: {
            openai: [
              {
                id: 'changed-concurrently',
                baseUrl: 'https://other.example/v1',
              },
            ],
          },
        });
        assertOpen?.();
      },
    });
    await request(conflictHarness.app)
      .delete('/workspaces/secondary/models')
      .send(payload)
      .expect(409);
    expect(
      conflictHarness.secondaryBridge.publishWorkspaceEvent,
    ).not.toHaveBeenCalled();
    expect(conflictHarness.secondaryReload).not.toHaveBeenCalled();
  });
});

describe('POST models/test mutation gating', () => {
  it('runs both models/test routes behind the strict gate on every request', async () => {
    const h = makeQualifiedHarness();
    const primaryListed = await request(h.app)
      .get('/workspace/models')
      .expect(200);
    const secondaryListed = await request(h.app)
      .get('/workspaces/secondary/models')
      .expect(200);

    const primaryRes = await request(h.app)
      .post('/workspace/models/test')
      .send({ key: primaryListed.body.models[0].key })
      .expect(200);
    expect(primaryRes.body).toMatchObject({
      ok: false,
      code: 'missing_credential',
    });
    const secondaryRes = await request(h.app)
      .post('/workspaces/secondary/models/test')
      .send({ key: secondaryListed.body.models[0].key })
      .expect(200);
    expect(secondaryRes.body).toMatchObject({
      ok: false,
      code: 'missing_credential',
    });

    expect(h.gate).toHaveBeenCalledTimes(2);
    expect(h.gate).toHaveBeenCalledWith(
      { strict: true },
      '/workspace/models/test',
    );
    expect(h.gate).toHaveBeenCalledWith(
      { strict: true },
      '/workspaces/secondary/models/test',
    );
  });
});
