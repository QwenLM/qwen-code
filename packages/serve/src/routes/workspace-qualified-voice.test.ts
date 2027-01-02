/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/settings.js';
import type { WorkspaceSettingsWrites } from '../workspace-service/types.js';
import { registerWorkspaceQualifiedVoiceRoutes } from './workspace-voice.js';
import { registerWorkspaceQualifiedSettingsRoutes } from './workspace-settings.js';
import { createVoiceWsConnectionHandler } from '../voice/voice-ws.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WorkspaceVoiceCoordinator,
  type VoiceAdmissionResult,
} from '../voice/workspace-voice-coordinator.js';

const homes: string[] = [];

function runtime(
  workspaceId: string,
  workspaceCwd: string,
  opts: {
    primary?: boolean;
    trusted?: boolean;
    envMode?: 'parent-process' | 'runtime-overlay';
    effectiveEnv?: Readonly<Record<string, string | undefined>>;
    provenance?: 'live-conversation';
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: opts.primary === true,
    trusted: opts.trusted !== false,
    env:
      opts.envMode === 'parent-process'
        ? { mode: 'parent-process', overlayKeys: [] }
        : {
            mode: 'runtime-overlay',
            overlayKeys: [],
            effectiveEnv: opts.effectiveEnv ?? {},
          },
    bridge: { publishWorkspaceEvent: vi.fn() },
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
  } as unknown as WorkspaceRuntime;
}

async function createApp(
  opts: {
    acquireVoiceLease?: (runtime: WorkspaceRuntime) => VoiceAdmissionResult;
    transcribe?: ReturnType<typeof vi.fn>;
    secondaryEnvMode?: 'parent-process' | 'runtime-overlay';
    persistSettings?: (
      workspace: string,
      writes: WorkspaceSettingsWrites,
      assertGenerationOpen?: () => void,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ) => Promise<void>;
  } = {},
): Promise<{
  app: express.Application;
  secondary: WorkspaceRuntime;
  untrusted: WorkspaceRuntime;
  registry: ReturnType<typeof createWorkspaceRegistry>;
  persistSetting: ReturnType<typeof vi.fn>;
  acquireVoiceLease: ReturnType<typeof vi.fn>;
  transcribe: ReturnType<typeof vi.fn>;
  invalidateServeFeaturesCache: ReturnType<typeof vi.fn>;
}> {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-voice-home-'));
  homes.push(home);
  const primaryCwd = path.join(home, 'primary');
  const secondaryCwd = path.join(home, 'secondary');
  const untrustedCwd = path.join(home, 'untrusted');
  await Promise.all(
    [primaryCwd, secondaryCwd, untrustedCwd].map((cwd) =>
      fsp.mkdir(cwd, { recursive: true }),
    ),
  );
  process.env['QWEN_HOME'] = home;
  resetHomeEnvBootstrapForTesting();

  const primary = runtime('primary-id', primaryCwd, {
    primary: true,
    effectiveEnv: { QWEN_HOME: home, HOME: home },
  });
  const secondary = runtime('secondary-id', secondaryCwd, {
    envMode: opts.secondaryEnvMode,
    effectiveEnv: {
      QWEN_HOME: home,
      HOME: home,
      SECONDARY_VOICE_KEY: 'secondary-secret',
    },
  });
  const untrusted = runtime('untrusted-id', untrustedCwd, { trusted: false });
  const registry = createWorkspaceRegistry([primary, secondary, untrusted]);
  const persistSetting = vi.fn(async () => undefined);
  const acquireVoiceLease = vi.fn(
    opts.acquireVoiceLease ??
      (() => ({
        kind: 'admitted' as const,
        lease: { signal: new AbortController().signal, release: () => {} },
      })),
  );
  const transcribe =
    opts.transcribe ??
    vi.fn(async () => ({
      text: 'secondary transcript',
      model: 'secondary-asr',
      transport: 'qwen-asr-chat' as const,
    }));
  const invalidateServeFeaturesCache = vi.fn();
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedVoiceRoutes(app, {
    workspaceRegistry: registry,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) => req.body as Record<string, unknown>,
    persistSetting,
    ...(opts.persistSettings ? { persistSettings: opts.persistSettings } : {}),
    acquireVoiceLease: (target) => acquireVoiceLease(target),
    transcribe,
    parseAndValidateClientId: () => undefined,
    invalidateServeFeaturesCache,
  });
  return {
    app,
    secondary,
    untrusted,
    registry,
    persistSetting,
    acquireVoiceLease,
    transcribe,
    invalidateServeFeaturesCache,
  };
}

async function enableSecondaryVoice(runtime: WorkspaceRuntime): Promise<void> {
  await fsp.mkdir(path.join(runtime.workspaceCwd, '.qwen'), {
    recursive: true,
  });
  await fsp.writeFile(
    path.join(runtime.workspaceCwd, '.qwen', 'settings.json'),
    JSON.stringify({
      voiceModel: 'secondary-asr',
      general: { voice: { enabled: true } },
    }),
    'utf8',
  );
}

describe('workspace-qualified Voice routes', () => {
  const originalQwenHome = process.env['QWEN_HOME'];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      homes
        .splice(0)
        .map((home) => fsp.rm(home, { recursive: true, force: true })),
    );
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    resetHomeEnvBootstrapForTesting();
  });

  it.each(['failure', 'success'] as const)(
    'keeps the newest runtime voice directory after an older %s',
    async (outcome) => {
      const { app } = await createApp();
      vi.spyOn(
        QwenSubscriptionSession.prototype,
        'getIdentity',
      ).mockReturnValue('account');
      type Result = Awaited<ReturnType<QwenSubscriptionSession['getScenes']>>;
      let resolveOld!: (result: Result) => void;
      let rejectOld!: (error: Error) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const pending = new Promise<Result>((resolve, reject) => {
        resolveOld = resolve;
        rejectOld = reject;
      });
      vi.spyOn(QwenSubscriptionSession.prototype, 'getScenes')
        .mockImplementationOnce(() => {
          markStarted();
          return pending;
        })
        .mockResolvedValueOnce({
          scenes: { voice: [{ id: 'new-asr' }] },
          cached: false,
        });
      const get = (query = '') =>
        request(app).get(`/workspaces/secondary-id/voice${query}`);
      const old = get('?refreshModels=true').then((response) => response);
      await started;
      const latest = await get('?refreshModels=true');
      expect(latest.status).toBe(200);
      if (outcome === 'failure') rejectOld(new Error('older failed'));
      else
        resolveOld({ scenes: { voice: [{ id: 'stale-asr' }] }, cached: false });
      await old;
      expect((await get()).body.availableVoiceModels).toEqual([
        expect.objectContaining({ id: 'qwen-subscription:new-asr' }),
      ]);
    },
  );

  it('refreshes only the selected runtime picker and never falls back for invalid targets', async () => {
    const { app, secondary, registry } = await createApp();
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'account-a',
    );
    const refresh = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getScenes')
      .mockResolvedValue({ scenes: {}, cached: false });
    await request(app).get('/workspaces/secondary-id/voice');
    expect(refresh).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      const response = await request(app).get(
        '/workspaces/secondary-id/voice?refreshModels=true',
      );
      expect(response.status).toBe(200);
      expect(response.body.workspaceCwd).toBe(secondary.workspaceCwd);
    }
    expect(refresh).toHaveBeenCalledTimes(2);
    for (const target of ['missing', 'untrusted-id']) {
      const response = await request(app).get(
        `/workspaces/${target}/voice?refreshModels=true`,
      );
      expect(response.status).toBe(target === 'missing' ? 400 : 403);
    }
    registry.beginDrain(secondary);
    const draining = await request(app).get(
      '/workspaces/secondary-id/voice?refreshModels=true',
    );
    expect(draining.status).toBe(503);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps discovered voice models in their runtime and drops them after an account change', async () => {
    const { app } = await createApp();
    const identity = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getIdentity')
      .mockReturnValue('account-a');
    const refresh = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getScenes')
      .mockResolvedValue({
        scenes: { voice: [{ id: 'secondary-account-asr' }] },
        cached: false,
      });
    const discovered = await request(app).get(
      '/workspaces/secondary-id/voice?refreshModels=true',
    );
    expect(discovered.body.availableVoiceModels).toEqual([
      expect.objectContaining({
        id: 'qwen-subscription:secondary-account-asr',
      }),
    ]);
    expect(
      (await request(app).get('/workspaces/primary-id/voice')).body
        .availableVoiceModels,
    ).toEqual([]);
    expect(
      (await request(app).get('/workspaces/secondary-id/voice')).body
        .availableVoiceModels,
    ).toHaveLength(1);
    identity.mockReturnValue('account-b');
    expect(
      (await request(app).get('/workspaces/secondary-id/voice')).body
        .availableVoiceModels,
    ).toEqual([]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('selects only the trusted target runtime and writes Voice settings in workspace scope', async () => {
    const { app, secondary, persistSetting, invalidateServeFeaturesCache } =
      await createApp();

    await expect(
      request(app).get('/workspaces/secondary-id/voice'),
    ).resolves.toMatchObject({
      status: 200,
      body: { workspaceCwd: secondary.workspaceCwd },
    });
    await expect(
      request(app)
        .post('/workspaces/secondary-id/voice')
        .send({ enabled: false }),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      request(app).get(
        `/workspaces/${encodeURIComponent(secondary.workspaceCwd)}/voice`,
      ),
    ).resolves.toMatchObject({
      status: 200,
      body: { workspaceCwd: secondary.workspaceCwd },
    });

    expect(persistSetting).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      SettingScope.Workspace,
      'general.voice.enabled',
      false,
    );
    expect(
      secondary.bridge.publishWorkspaceEvent as ReturnType<typeof vi.fn>,
    ).toHaveBeenCalled();
    expect(invalidateServeFeaturesCache).not.toHaveBeenCalled();
  });

  it('invalidates the primary-derived feature cache for primary Voice updates', async () => {
    const { app, invalidateServeFeaturesCache } = await createApp();

    await expect(
      request(app)
        .post('/workspaces/primary-id/voice')
        .send({ enabled: false }),
    ).resolves.toMatchObject({ status: 200 });

    expect(invalidateServeFeaturesCache).toHaveBeenCalledOnce();
  });

  it('rejects an unknown selector before reading settings and untrusted targets without fallback', async () => {
    const { app, acquireVoiceLease } = await createApp();

    await expect(
      request(app).get('/workspaces/missing/voice'),
    ).resolves.toMatchObject({
      status: 400,
      body: { code: 'workspace_mismatch' },
    });
    await expect(
      request(app).get('/workspaces/untrusted-id/voice'),
    ).resolves.toMatchObject({
      status: 403,
      body: { code: 'untrusted_workspace' },
    });
    expect(acquireVoiceLease).not.toHaveBeenCalled();
  });

  it('rejects the internal runtime by id and cwd without falling back', async () => {
    const { app, registry, acquireVoiceLease, transcribe } = await createApp();
    const liveCwd = path.join(homes.at(-1)!, 'conversations');
    await fsp.mkdir(liveCwd, { recursive: true });
    registry.add(
      runtime('live-id', liveCwd, { provenance: 'live-conversation' }),
    );

    for (const selector of ['live-id', encodeURIComponent(liveCwd)]) {
      await expect(
        request(app).get(`/workspaces/${selector}/voice`),
      ).resolves.toMatchObject({
        status: 400,
        body: { code: 'workspace_mismatch' },
      });
    }
    expect(acquireVoiceLease).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('transcribes with the selected runtime cwd and effective environment', async () => {
    const { app, secondary, transcribe } = await createApp();
    await enableSecondaryVoice(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(200);
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: secondary.workspaceCwd,
        env: secondary.env.effectiveEnv,
        voiceModel: 'secondary-asr',
        abortSignal: expect.any(AbortSignal),
      }),
    );
  });

  it('inherits the parent process environment for parent-process runtimes', async () => {
    const { app, secondary, transcribe } = await createApp({
      secondaryEnvMode: 'parent-process',
    });
    await enableSecondaryVoice(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(200);
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ env: undefined }),
    );
  });

  it('rejects capacity before reading the audio body', async () => {
    const { app, secondary, transcribe, acquireVoiceLease } = await createApp({
      acquireVoiceLease: () => ({ kind: 'rejected', reason: 'capacity' }),
    });
    await enableSecondaryVoice(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.code).toBe('voice_capacity_exceeded');
    expect(acquireVoiceLease).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('reports workspace draining after the registry drain gate closes', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const { app, secondary, registry, transcribe, acquireVoiceLease } =
      await createApp({
        acquireVoiceLease: (runtime) => coordinator.acquire(runtime),
      });
    await enableSecondaryVoice(secondary);
    expect(registry.beginDrain(secondary)).toBe(true);
    coordinator.beginWorkspaceDrain(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.code).toBe('workspace_draining');
    expect(acquireVoiceLease).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('isolates voice status caches between primary and secondary workspaces and discards cache on runtime removal', async () => {
    const { app, secondary, registry } = await createApp();
    const primary = registry.primaryEntry.current!.runtime;
    await fsp.mkdir(path.join(primary.workspaceCwd, '.qwen'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(primary.workspaceCwd, '.qwen', 'settings.json'),
      JSON.stringify({ general: { voice: { enabled: true, mode: 'tap' } } }),
      'utf8',
    );
    await fsp.mkdir(path.join(secondary.workspaceCwd, '.qwen'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(secondary.workspaceCwd, '.qwen', 'settings.json'),
      JSON.stringify({ general: { voice: { enabled: false, mode: 'hold' } } }),
      'utf8',
    );

    const primaryRes = await request(app).get(
      '/workspaces/primary-id/voice?includeModels=false',
    );
    const secondaryRes = await request(app).get(
      '/workspaces/secondary-id/voice?includeModels=false',
    );
    expect(primaryRes.status).toBe(200);
    expect(primaryRes.body).toMatchObject({
      workspaceCwd: primary.workspaceCwd,
      enabled: true,
      mode: 'tap',
      availableVoiceModels: [],
    });
    expect(secondaryRes.status).toBe(200);
    expect(secondaryRes.body).toMatchObject({
      workspaceCwd: secondary.workspaceCwd,
      enabled: false,
      mode: 'hold',
      availableVoiceModels: [],
    });

    // Removing the secondary runtime closes its generation and prevents stale reads.
    expect(registry.beginDrain(secondary)).toBe(true);
    registry.completeDrain(secondary);
    const removedRes = await request(app).get(
      '/workspaces/secondary-id/voice?includeModels=false',
    );
    expect(removedRes.status).toBe(400);
    expect(removedRes.body.code).toBe('workspace_mismatch');
  });

  it('writes inherited user values explicitly into workspace scope and skips repeated same-scope workspace updates', async () => {
    const committedBatches: unknown[][] = [];
    const persistSettings = vi.fn(
      async (
        workspace: string,
        writes: WorkspaceSettingsWrites,
        assertGenerationOpen?: () => void,
      ) => {
        assertGenerationOpen?.();
        const fresh = loadSettings(workspace, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
        });
        const resolved = typeof writes === 'function' ? writes(fresh) : writes;
        if (resolved.length > 0) {
          committedBatches.push(resolved);
          fresh.setValues(resolved, undefined, assertGenerationOpen);
        }
      },
    );
    const { app, secondary } = await createApp({ persistSettings });
    const activeHome = homes.at(-1)!;
    await fsp.writeFile(
      path.join(activeHome, 'settings.json'),
      JSON.stringify({ general: { voice: { enabled: false, mode: 'tap' } } }),
      'utf8',
    );

    // First POST writes inherited values explicitly to workspace scope.
    const first = await request(app)
      .post('/workspaces/secondary-id/voice')
      .send({ enabled: false, mode: 'tap' });
    expect(first.status).toBe(200);
    expect(committedBatches).toEqual([
      [
        {
          scope: SettingScope.Workspace,
          key: 'general.voice.mode',
          value: 'tap',
        },
        {
          scope: SettingScope.Workspace,
          key: 'general.voice.enabled',
          value: false,
        },
      ],
    ]);

    // Once persisted in workspace scope, repeating the same update is a no-op.
    committedBatches.length = 0;
    (
      secondary.bridge.publishWorkspaceEvent as ReturnType<typeof vi.fn>
    ).mockClear();

    const second = await request(app)
      .post('/workspaces/secondary-id/voice')
      .send({ enabled: false, mode: 'tap' });
    expect(second.status).toBe(200);
    expect(committedBatches).toEqual([]);
    expect(
      secondary.bridge.publishWorkspaceEvent as ReturnType<typeof vi.fn>,
    ).not.toHaveBeenCalled();
  });

  it('uses the runtime environment for placeholder voice models across settings, status and voice ws ready', async () => {
    const { app, secondary, registry, invalidateServeFeaturesCache } =
      await createApp();
    const home = path.dirname(secondary.workspaceCwd);
    const env = {
      QWEN_HOME: home,
      DICTATION_MODEL: 'qwen3-asr-flash',
      DASHSCOPE_API_KEY: 'sk-test',
    };
    (
      secondary.env as { effectiveEnv: Readonly<Record<string, string>> }
    ).effectiveEnv = env;
    await Promise.all([
      fsp.writeFile(
        path.join(home, 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              {
                id: 'qwen3-asr-flash',
                baseUrl: 'https://dashscope.example/v1',
                envKey: 'DASHSCOPE_API_KEY',
              },
            ],
          },
        }),
      ),
      fsp.mkdir(path.join(secondary.workspaceCwd, '.qwen'), {
        recursive: true,
      }),
    ]);
    await fsp.writeFile(
      path.join(secondary.workspaceCwd, '.qwen', 'settings.json'),
      JSON.stringify({
        voiceModel: '${DICTATION_MODEL}',
        general: { voice: { enabled: true } },
      }),
    );

    const settingsApp = express();
    settingsApp.use(express.json());
    registerWorkspaceQualifiedSettingsRoutes(settingsApp, {
      workspaceRegistry: registry,
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: vi.fn(),
      invalidateServeFeaturesCache,
    });
    const settingsRes = await request(settingsApp).get(
      '/workspaces/secondary-id/settings',
    );
    expect(settingsRes.status).toBe(200);
    expect(
      settingsRes.body.settings.find(
        (setting: { key: string }) => setting.key === 'voiceModel',
      )?.values.effective,
    ).toBe('qwen3-asr-flash');

    const statusRes = await request(app).get(
      '/workspaces/secondary-id/voice?includeModels=false',
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toMatchObject({
      enabled: true,
      voiceModel: 'qwen3-asr-flash',
    });

    const frames: string[] = [];
    const handlers: Record<string, Array<(arg: Buffer) => void>> = {};
    const ws = {
      OPEN: 1,
      readyState: 1,
      on(event: string, cb: (arg: Buffer) => void) {
        (handlers[event] ??= []).push(cb);
        return ws;
      },
      send(data: string | Uint8Array) {
        frames.push(typeof data === 'string' ? data : 'binary');
      },
      close() {
        ws.readyState = 3;
      },
    };
    createVoiceWsConnectionHandler(secondary.workspaceCwd, {
      env,
      isWorkspaceTrusted: () => true,
    })(ws as never, {} as never);
    handlers['message']?.forEach((cb) =>
      cb(Buffer.from(JSON.stringify({ type: 'start' }))),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      frames
        .map((frame) => JSON.parse(frame) as Record<string, unknown>)
        .find((frame) => frame['type'] === 'ready'),
    ).toMatchObject({ streaming: false, model: 'qwen3-asr-flash' });
  });

  it('keeps the resolved placeholder model on repeated disable and mode updates', async () => {
    const committed: unknown[][] = [];
    const persistSettings = vi.fn(
      async (
        workspace: string,
        requestedWrites: WorkspaceSettingsWrites,
        assertGenerationOpen?: () => void,
        snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
      ) => {
        assertGenerationOpen?.();
        const fresh = snapshotEnvironment
          ? readSettingsSnapshot(workspace, {
              environment: snapshotEnvironment,
              workspaceTrusted: true,
              tolerateUnsupportedVersion: true,
            })
          : loadSettings(workspace, {
              skipLoadEnvironment: true,
              workspaceTrusted: true,
            });
        const resolved =
          typeof requestedWrites === 'function'
            ? requestedWrites(fresh)
            : requestedWrites;
        if (resolved.length > 0) {
          committed.push(resolved);
          fresh.setValues(resolved, undefined, assertGenerationOpen);
        }
      },
    );
    const { app, secondary } = await createApp({ persistSettings });
    const home = path.dirname(secondary.workspaceCwd);
    const env = {
      QWEN_HOME: home,
      HOME: home,
      DICTATION_MODEL: 'qwen3-asr-flash',
      DASHSCOPE_API_KEY: 'sk-test',
    };
    (
      secondary.env as { effectiveEnv: Readonly<Record<string, string>> }
    ).effectiveEnv = env;
    await Promise.all([
      fsp.writeFile(
        path.join(home, 'settings.json'),
        JSON.stringify({
          modelProviders: {
            openai: [
              {
                id: 'qwen3-asr-flash',
                baseUrl: 'https://dashscope.example/v1',
                envKey: 'DASHSCOPE_API_KEY',
              },
            ],
          },
        }),
      ),
      fsp.mkdir(path.join(secondary.workspaceCwd, '.qwen'), {
        recursive: true,
      }),
    ]);
    await fsp.writeFile(
      path.join(secondary.workspaceCwd, '.qwen', 'settings.json'),
      JSON.stringify({
        voiceModel: '${DICTATION_MODEL}',
        general: { voice: { enabled: true, mode: 'hold' } },
      }),
    );
    const post = (body: Record<string, unknown>) =>
      request(app).post('/workspaces/secondary-id/voice').send(body);

    const mode = await post({ mode: 'tap' });
    expect(mode.status).toBe(200);
    expect(mode.body.voiceModel).toBe('qwen3-asr-flash');
    const first = await post({ enabled: false });
    expect(first.status).toBe(200);
    expect(first.body.voiceModel).toBe('qwen3-asr-flash');
    const second = await post({ enabled: false });
    expect(second.status).toBe(200);
    expect(second.body.voiceModel).toBe('qwen3-asr-flash');
    expect(committed).toHaveLength(2);
  });
});
