/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import {
  readSettingsSnapshot,
  SettingScope,
} from '@qwen-code/settings/config/settings.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createSettingsBroadcaster } from '../settings-broadcast.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceSettingsWrite } from '../workspace-service/types.js';
import { registerWorkspaceModelsRoutes } from './workspace-models.js';

let homeDir: string;
let primaryCwd: string;
let secondaryCwd: string;
let untrustedCwd: string;
let prevHome: string | undefined;

function writeSettings(dir: string, settings: Record<string, unknown>) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ $version: 4, ...settings }, null, 2),
  );
}

function readSettings(dir: string) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
}

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  o: {
    trusted: boolean;
    primary?: boolean;
    effectiveEnv: Record<string, string>;
    publish: ReturnType<typeof vi.fn>;
    reload?: ReturnType<typeof vi.fn>;
    assertOpen?: () => void;
  },
) {
  return {
    workspaceId,
    workspaceCwd,
    trusted: o.trusted,
    primary: o.primary ?? false,
    env: {
      mode: 'runtime-overlay',
      effectiveEnv: o.effectiveEnv,
      overlayKeys: [],
    },
    bridge: {
      knownClientIds: () => new Set<string>(),
      publishWorkspaceEvent: o.publish,
    },
    ...(o.reload
      ? { workspaceService: { reloadModelProviders: o.reload } }
      : {}),
    ...(o.assertOpen ? { generationGuard: { assertOpen: o.assertOpen } } : {}),
  } as unknown as WorkspaceRuntime;
}

function makeHarness(opts?: {
  primaryEnv?: Record<string, string>;
  secondaryEnv?: Record<string, string>;
  secondaryClosed?: boolean;
  allowPrivateAuthBaseUrl?: boolean;
  probeHangsUntilAbort?: boolean;
  probeResult?: {
    ok: boolean;
    code: 'ok' | 'auth_failed' | 'missing_credential';
    httpStatus?: number;
    latencyMs?: number;
    message: string;
  };
}) {
  const gate = vi.fn();
  const mutate = vi.fn(
    (opts?: { strict?: boolean }) =>
      (req: express.Request, _res: express.Response, next: () => void) => {
        gate(opts, req.path);
        next();
      },
  );
  const secondaryPublish = vi.fn();
  const secondaryReload = vi
    .fn()
    .mockResolvedValue({ status: 'applied' as const });
  const syncModelProvidersRuntime = vi
    .fn()
    .mockResolvedValue({ status: 'applied' as const });

  const primaryEnv = { QWEN_HOME: homeDir, ...(opts?.primaryEnv ?? {}) };
  const secondaryEnv = { QWEN_HOME: homeDir, ...(opts?.secondaryEnv ?? {}) };

  const primaryRuntime = makeRuntime('primary', primaryCwd, {
    trusted: true,
    primary: true,
    effectiveEnv: primaryEnv,
    publish: vi.fn(),
    reload: vi.fn().mockResolvedValue({ status: 'applied' as const }),
    assertOpen: () => {},
  });
  const secondaryRuntime = makeRuntime('secondary', secondaryCwd, {
    trusted: true,
    effectiveEnv: secondaryEnv,
    publish: secondaryPublish,
    reload: secondaryReload,
    assertOpen: () => {
      if (opts?.secondaryClosed) {
        throw new WorkspaceGenerationClosedError('closed');
      }
    },
  });
  const untrustedRuntime = makeRuntime('untrusted', untrustedCwd, {
    trusted: false,
    effectiveEnv: { QWEN_HOME: homeDir },
    publish: vi.fn(),
  });

  const workspaceRegistry = createWorkspaceRegistry([
    primaryRuntime,
    secondaryRuntime,
    untrustedRuntime,
  ]);

  const realBroadcaster = createSettingsBroadcaster({
    primaryBridge: primaryRuntime.bridge as unknown as AcpSessionBridge,
    primaryBoundWorkspace: primaryCwd,
    workspaceRegistry,
    invalidateServeFeaturesCache: vi.fn(),
  });
  const broadcastSettingsChanged = vi.fn(
    (
      key: string,
      value: unknown,
      scope: string,
      clientId: string | undefined,
      origin?: { bridge: AcpSessionBridge; workspaceCwd: string },
    ) => realBroadcaster(key, value, scope, clientId, origin),
  );

  const persistSettings = vi.fn(
    async (
      ws: string,
      writes: WorkspaceSettingsWrite[],
      assertOpen?: () => void,
      snapshotEnv?: Readonly<NodeJS.ProcessEnv>,
    ) => {
      assertOpen?.();
      const loaded = readSettingsSnapshot(ws, {
        environment: snapshotEnv ?? primaryEnv,
        workspaceTrusted: true,
      });
      loaded.setValues(writes, undefined, assertOpen);
    },
  );

  const probeSpy = opts?.probeResult
    ? vi.fn(async (_loaded, _key, probeOpts) => {
        void probeOpts;
        return opts.probeResult!;
      })
    : undefined;
  const probeSignals: AbortSignal[] = [];
  const probeStarted = opts?.probeHangsUntilAbort
    ? vi.fn(async (_loaded, _key, probeOpts) => {
        const signal = (probeOpts as { signal?: AbortSignal }).signal;
        if (signal) probeSignals.push(signal);
        return new Promise((resolve) => {
          signal?.addEventListener(
            'abort',
            () => resolve({ ok: false, code: 'timeout' }),
            { once: true },
          );
        });
      })
    : undefined;

  const app = express();
  app.use(express.json());
  registerWorkspaceModelsRoutes(app, {
    boundWorkspace: primaryCwd,
    workspaceRegistry,
    env: primaryEnv,
    baseEnv: primaryEnv,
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
    allowPrivateAuthBaseUrl: opts?.allowPrivateAuthBaseUrl === true,
    ...(probeSpy ? { probeModelConnection: probeSpy } : {}),
    ...(probeStarted ? { probeModelConnection: probeStarted } : {}),
  });

  return {
    app,
    gate,
    mutate,
    broadcastSettingsChanged,
    secondaryPublish,
    secondaryReload,
    syncModelProvidersRuntime,
    probeSpy,
    probeSignals,
  };
}

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-models-s4-'));
  homeDir = path.join(root, 'home');
  primaryCwd = path.join(root, 'primary');
  secondaryCwd = path.join(root, 'secondary');
  untrustedCwd = path.join(root, 'untrusted');
  for (const dir of [homeDir, primaryCwd, secondaryCwd, untrustedCwd]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  prevHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = homeDir;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevHome;
  fs.rmSync(path.dirname(homeDir), { recursive: true, force: true });
});

describe('PATCH /workspace/models and /workspaces/:workspace/models in-place editing', () => {
  it('updates provider fields, migrates preferences + active baseUrl, returns refreshed key, and keeps fallbacks/aux models intact', async () => {
    const oldUrl = 'https://old.example.com/v1';
    const newUrl = 'https://new.example.com/v1';
    const oldPrefKey = getModelPreferenceKey('openai', 'gpt-4o', oldUrl);
    const newPrefKey = getModelPreferenceKey(
      'openai-responses',
      'gpt-4o',
      newUrl,
    );
    writeSettings(homeDir, {
      security: { auth: { selectedType: 'openai' } },
      model: {
        name: 'gpt-4o',
        baseUrl: oldUrl,
        preferences: { [oldPrefKey]: { contextWindow: 80000 } },
      },
      modelFallbacks: 'gpt-4o',
      fastModel: 'openai:gpt-4o',
      modelProviders: {
        openai: [
          {
            id: 'gpt-4o',
            name: 'Old GPT',
            baseUrl: oldUrl,
            envKey: 'OLD_KEY',
          },
        ],
      },
    });
    const { app, broadcastSettingsChanged, syncModelProvidersRuntime } =
      makeHarness();

    const before = await request(app).get('/workspace/models').expect(200);
    const oldKey = before.body.models[0].key as string;
    expect(before.body.models[0]).toMatchObject({
      wireApi: 'chat-completions',
      scope: 'user',
      purpose: 'chat',
    });

    const patched = await request(app)
      .patch('/workspace/models')
      .send({
        key: oldKey,
        name: 'Refreshed GPT',
        baseUrl: newUrl,
        envKey: 'NEW_KEY',
        wireApi: 'responses',
        purpose: 'fast',
        contextWindowSize: 128000,
      })
      .expect(200);

    expect(patched.body).toMatchObject({
      updated: true,
      requiresRestart: true,
      runtimeSync: { status: 'applied' },
    });
    expect(patched.body.key).toMatch(/^[a-f0-9]{64}$/);
    expect(patched.body.key).not.toBe(oldKey);

    const after = await request(app).get('/workspace/models').expect(200);
    expect(after.body.models[0]).toMatchObject({
      key: patched.body.key,
      authType: 'openai-responses',
      name: 'Refreshed GPT',
      baseUrl: newUrl,
      envKey: 'NEW_KEY',
      wireApi: 'responses',
      purpose: 'fast',
      contextWindowSize: 128000,
    });

    const saved = readSettings(homeDir);
    expect(saved.model.baseUrl).toBe(newUrl);
    expect(saved.model.preferences[oldPrefKey]).toBeUndefined();
    expect(saved.model.preferences[newPrefKey]).toEqual({
      contextWindow: 80000,
    });
    expect(saved.modelFallbacks).toBe('gpt-4o');
    expect(saved.fastModel).toBe('openai:gpt-4o');
    expect(syncModelProvidersRuntime).toHaveBeenCalledWith(
      SettingScope.User,
      'PATCH',
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      undefined,
      'user',
      undefined,
    );
  });

  it('isolates in-place edits on /workspaces/:workspace/models strictly to the secondary workspace', async () => {
    writeSettings(path.join(primaryCwd, '.qwen'), {
      modelProviders: {
        openai: [
          { id: 'primary-model', baseUrl: 'https://primary.example/v1' },
        ],
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [
          {
            id: 'secondary-model',
            name: 'Before',
            baseUrl: 'https://sec-old.example/v1',
            envKey: 'SEC_OLD',
          },
        ],
      },
    });
    const { app, secondaryReload, secondaryPublish } = makeHarness();
    const listed = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const oldKey = listed.body.models[0].key as string;
    const primaryBefore = fs.readFileSync(
      path.join(primaryCwd, '.qwen', 'settings.json'),
      'utf8',
    );

    const patched = await request(app)
      .patch('/workspaces/secondary/models')
      .send({
        key: oldKey,
        name: 'After',
        baseUrl: 'https://sec-new.example/v1',
        envKey: 'SEC_NEW',
      })
      .expect(200);
    expect(patched.body.key).not.toBe(oldKey);
    expect(
      fs.readFileSync(path.join(primaryCwd, '.qwen', 'settings.json'), 'utf8'),
    ).toBe(primaryBefore);
    expect(secondaryReload).toHaveBeenCalledOnce();
    expect(secondaryPublish).toHaveBeenCalled();

    const after = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    expect(after.body.models[0]).toMatchObject({
      key: patched.body.key,
      name: 'After',
      baseUrl: 'https://sec-new.example/v1',
      envKey: 'SEC_NEW',
      scope: 'workspace',
    });
  });

  it('returns 400 for non-OpenAI wireApi or invalid baseUrl and 409 for duplicate routes', async () => {
    writeSettings(homeDir, {
      modelProviders: {
        anthropic: [{ id: 'claude-4' }],
        openai: [
          { id: 'dup', baseUrl: 'https://one.example/v1' },
          { id: 'dup', baseUrl: 'https://two.example/v1' },
        ],
      },
    });
    const { app } = makeHarness();
    const listed = await request(app).get('/workspace/models').expect(200);
    const claude = listed.body.models.find(
      (m: { modelId: string }) => m.modelId === 'claude-4',
    );
    const dupOne = listed.body.models.find(
      (m: { baseUrl?: string }) => m.baseUrl === 'https://one.example/v1',
    );

    await request(app)
      .patch('/workspace/models')
      .send({ key: claude.key, wireApi: 'responses' })
      .expect(400);

    await request(app)
      .patch('/workspace/models')
      .send({ key: dupOne.key, baseUrl: 'http://127.0.0.1:8080/v1' })
      .expect(400);

    const conflict = await request(app)
      .patch('/workspace/models')
      .send({ key: dupOne.key, baseUrl: 'https://two.example/v1' })
      .expect(409);
    expect(conflict.body.code).toBe('duplicate_model_route');
  });
});

describe('POST /workspace/models/test and /workspaces/:workspace/models/test', () => {
  it('registers behind strict mutation gating and isolates runtime env per workspace', async () => {
    writeSettings(path.join(primaryCwd, '.qwen'), {
      modelProviders: {
        openai: [
          {
            id: 'primary-model',
            baseUrl: 'https://api.example.com/v1',
            envKey: 'PRIMARY_ONLY_KEY',
          },
        ],
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [
          {
            id: 'secondary-model',
            baseUrl: 'https://api.example.com/v1',
            envKey: 'PRIMARY_ONLY_KEY',
          },
        ],
      },
    });

    const { app, gate, mutate } = makeHarness({
      primaryEnv: { PRIMARY_ONLY_KEY: 'sk-primary' },
      secondaryEnv: {},
    });
    expect(mutate).toHaveBeenCalledWith({ strict: true });

    const secListed = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const secKey = secListed.body.models[0].key as string;

    // Secondary workspace does NOT inherit primary's env -> returns missing_credential immediately.
    const secRes = await request(app)
      .post('/workspaces/secondary/models/test')
      .send({ key: secKey })
      .expect(200);
    expect(secRes.body).toMatchObject({
      ok: false,
      code: 'missing_credential',
      envKey: 'PRIMARY_ONLY_KEY',
    });

    // An invalid key fails closed inside the handler, after the route's
    // mutation middleware has already run for this request.
    await request(app)
      .post('/workspace/models/test')
      .send({ key: 'bad' })
      .expect(400);

    expect(gate).toHaveBeenCalledTimes(2);
    expect(gate).toHaveBeenCalledWith(
      { strict: true },
      '/workspace/models/test',
    );
    expect(gate).toHaveBeenCalledWith(
      { strict: true },
      '/workspaces/secondary/models/test',
    );
  });

  it('returns probe results on primary and secondary routes and fails closed for unknown/untrusted/closed workspaces', async () => {
    writeSettings(path.join(primaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'p-model', baseUrl: 'https://api.example.com/v1' }],
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 's-model', baseUrl: 'https://api.example.com/v1' }],
      },
    });

    const { app, gate, probeSpy } = makeHarness({
      probeResult: {
        ok: true,
        code: 'ok',
        httpStatus: 200,
        latencyMs: 42,
        message: 'Connection succeeded.',
      },
    });

    const primaryListed = await request(app)
      .get('/workspace/models')
      .expect(200);
    const primaryRes = await request(app)
      .post('/workspace/models/test')
      .send({ key: primaryListed.body.models[0].key })
      .expect(200);
    expect(primaryRes.body).toMatchObject({
      ok: true,
      code: 'ok',
      latencyMs: 42,
    });

    const secListed = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const secRes = await request(app)
      .post('/workspaces/secondary/models/test')
      .send({ key: secListed.body.models[0].key })
      .expect(200);
    expect(secRes.body).toMatchObject({ ok: true, code: 'ok', latencyMs: 42 });
    expect(probeSpy).toHaveBeenCalledTimes(2);
    expect(gate).toHaveBeenCalledTimes(2);
    expect(gate).toHaveBeenCalledWith(
      { strict: true },
      '/workspace/models/test',
    );
    expect(gate).toHaveBeenCalledWith(
      { strict: true },
      '/workspaces/secondary/models/test',
    );

    await request(app)
      .post('/workspace/models/test')
      .send({ key: 'bad' })
      .expect(400);
    await request(app)
      .post('/workspaces/missing/models/test')
      .send({ key: secListed.body.models[0].key })
      .expect(400);
    await request(app)
      .post('/workspaces/untrusted/models/test')
      .send({ key: secListed.body.models[0].key })
      .expect(403);

    const closed = makeHarness({ secondaryClosed: true });
    await request(closed.app)
      .post('/workspaces/secondary/models/test')
      .send({ key: secListed.body.models[0].key })
      .expect(503);
  });

  it('returns 404 when the model key is not found', async () => {
    const { app } = makeHarness();
    const res = await request(app)
      .post('/workspace/models/test')
      .send({ key: 'c'.repeat(64) })
      .expect(404);
    expect(res.body.code).toBe('model_not_found');
  });

  // A client that walks away mid-probe must abort the probe, otherwise the
  // upstream request keeps running for a response nobody will read.
  it('aborts the in-flight probe when the client disconnects', async () => {
    writeSettings(path.join(primaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'p-model', baseUrl: 'https://api.example.com/v1' }],
      },
    });
    const { app, probeSignals } = makeHarness({ probeHangsUntilAbort: true });
    const listed = await request(app).get('/workspace/models').expect(200);
    const key = listed.body.models[0].key as string;

    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address() as { port: number };
    try {
      const payload = JSON.stringify({ key });
      const req = http.request({
        host: '127.0.0.1',
        port: address.port,
        path: '/workspace/models/test',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      });
      req.on('error', () => {});
      req.end(payload);

      await vi.waitFor(() => expect(probeSignals).toHaveLength(1));
      expect(probeSignals[0].aborted).toBe(false);
      req.destroy();
      await vi.waitFor(() => expect(probeSignals[0].aborted).toBe(true));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('renames modelId alongside name and baseUrl on primary and secondary workspaces and validates collisions', async () => {
    writeSettings(homeDir, {
      security: { auth: { selectedType: 'openai' } },
      model: { name: 'gpt-old', baseUrl: 'https://old.example.com/v1' },
      modelFallbacks: 'gpt-old, fallback-1',
      modelProviders: {
        openai: [
          {
            id: 'gpt-old',
            name: 'Old Name',
            baseUrl: 'https://old.example.com/v1',
          },
          { id: 'fallback-1', baseUrl: 'https://new.example.com/v1' },
        ],
      },
    });
    writeSettings(path.join(secondaryCwd, '.qwen'), {
      modelProviders: {
        openai: [{ id: 'sec-old', baseUrl: 'https://sec.example.com/v1' }],
      },
    });

    const { app, broadcastSettingsChanged, secondaryPublish } = makeHarness();
    const listed = await request(app).get('/workspace/models').expect(200);
    const oldEntry = (
      listed.body.models as Array<{ key: string; modelId: string }>
    ).find((m) => m.modelId === 'gpt-old')!;

    await request(app)
      .patch('/workspace/models')
      .send({ key: oldEntry.key, modelId: '   ' })
      .expect(400)
      .expect((res) => expect(res.body.code).toBe('invalid_model_id'));

    await request(app)
      .patch('/workspace/models')
      .send({
        key: oldEntry.key,
        modelId: 'fallback-1',
        baseUrl: 'https://new.example.com/v1',
      })
      .expect(409)
      .expect((res) => expect(res.body.code).toBe('duplicate_model_route'));

    const res = await request(app)
      .patch('/workspace/models')
      .send({
        key: oldEntry.key,
        modelId: 'gpt-new',
        name: 'New Name',
        baseUrl: 'https://new.example.com/v1',
      })
      .expect(200);
    expect(res.body.updated).toBe(true);
    expect(res.body.key).not.toBe(oldEntry.key);

    const savedHome = readSettings(homeDir);
    expect(savedHome.modelProviders.openai[0]).toMatchObject({
      id: 'gpt-new',
      name: 'New Name',
      baseUrl: 'https://new.example.com/v1',
    });
    expect(savedHome.model).toMatchObject({
      name: 'gpt-new',
      baseUrl: 'https://new.example.com/v1',
    });
    expect(savedHome.modelFallbacks).toBe('gpt-new, fallback-1');
    expect(broadcastSettingsChanged.mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining([
        'modelProviders',
        'modelFallbacks',
        'model.name',
        'model.baseUrl',
      ]),
    );

    const secListed = await request(app)
      .get('/workspaces/secondary/models')
      .expect(200);
    const secEntry = (
      secListed.body.models as Array<{ key: string; modelId: string }>
    ).find((m) => m.modelId === 'sec-old')!;
    const secRes = await request(app)
      .patch('/workspaces/secondary/models')
      .send({ key: secEntry.key, modelId: 'sec-new' })
      .expect(200);
    expect(secRes.body.key).not.toBe(secEntry.key);
    expect(
      readSettings(path.join(secondaryCwd, '.qwen')).modelProviders.openai[0]
        .id,
    ).toBe('sec-new');
    expect(readSettings(homeDir).model.name).toBe('gpt-new');
    expect(secondaryPublish).toHaveBeenCalled();
  });
});
