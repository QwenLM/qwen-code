/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { getQwenOAuthConfig } from '@qwen-code/qwen-code-core/qwen/oauth-config.js';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import { SUBSCRIPTION_MODELS_UNAVAILABLE } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { modelChannelKey } from '@qwen-code/qwen-code-core/telemetry/model-channel.js';
import {
  loadSettings,
  SettingScope,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/settings.js';
import {
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
  TrustLevel,
} from '@qwen-code/settings/config/trustedFolders.js';
import { createServeApp } from '../server.js';
import type { ServeOptions } from '../types.js';
import { MAX_VOICE_LANGUAGE_LENGTH } from '../validation-limits.js';
import { registerWorkspaceVoiceRoutes } from './workspace-voice.js';
import {
  WorkspaceVoiceStatusCache,
  type VoiceStatusCacheReadInput,
} from '../voice/voice-status-cache.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrites,
} from '../workspace-service/types.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';

const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../support/utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
  token: 'secret',
};
const hostHeader = `127.0.0.1:${baseOpts.port}`;

const originalQwenHome = process.env['QWEN_HOME'];
const originalTrustedFoldersPath =
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];

interface Harness {
  scratch: string;
  home: string;
  workspace: string;
  persistSetting: ReturnType<typeof vi.fn>;
  transcribe: ReturnType<typeof vi.fn>;
  app: ReturnType<typeof createServeApp>;
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

/** Counts cache misses so repeated-read tests can prove status reuse. */
class CountingVoiceStatusCache extends WorkspaceVoiceStatusCache {
  computes = 0;

  override read(input: VoiceStatusCacheReadInput) {
    return super.read({
      ...input,
      compute: () => {
        this.computes += 1;
        return input.compute();
      },
    });
  }
}

async function makeHarness(
  opts: {
    persistSetting?: boolean;
    token?: string;
    trusted?: boolean;
    hostname?: string;
  } = {},
): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-workspace-voice-${randomBytes(4).toString('hex')}-`,
    ),
  );
  const home = path.join(scratch, 'home');
  const workspace = path.join(scratch, 'workspace');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(workspace, { recursive: true });
  process.env['QWEN_HOME'] = home;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
    home,
    TRUSTED_FOLDERS_FILENAME,
  );
  if (opts.trusted !== undefined) {
    await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
      [workspace]: opts.trusted
        ? TrustLevel.TRUST_FOLDER
        : TrustLevel.DO_NOT_TRUST,
    });
  }
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();

  const persistSetting = vi.fn(
    async (
      _workspace: string,
      _scope: SettingScope,
      _key: string,
      _value: unknown,
    ) => {},
  );
  const transcribe = vi.fn(async () => ({
    text: 'hello from audio',
    model: 'qwen3-asr-flash',
    transport: 'qwen-asr-chat',
  }));
  const serveOpts: ServeOptions = { ...baseOpts };
  serveOpts.hostname = opts.hostname ?? baseOpts.hostname;
  if ('token' in opts) {
    serveOpts.token = opts.token;
  }
  const deps = {
    boundWorkspace: workspace,
    voiceTranscriber: transcribe,
    ...(opts.persistSetting === false ? {} : { persistSetting }),
  };
  const app = createServeApp(serveOpts, undefined, deps as never);

  return { scratch, home, workspace, persistSetting, transcribe, app };
}

async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
  if (originalQwenHome === undefined) {
    delete process.env['QWEN_HOME'];
  } else {
    process.env['QWEN_HOME'] = originalQwenHome;
  }
  if (originalTrustedFoldersPath === undefined) {
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  } else {
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = originalTrustedFoldersPath;
  }
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
}

async function writeVoiceModelSettings(
  h: Harness,
  baseUrl = 'https://dashscope.example/compatible-mode/v1',
): Promise<void> {
  await writeJson(path.join(h.home, 'settings.json'), {
    modelProviders: {
      openai: [
        {
          id: 'qwen3-asr-flash',
          name: 'Qwen ASR',
          baseUrl,
          envKey: 'DASHSCOPE_API_KEY',
          generationConfig: { contextWindowSize: 65536 },
        },
        {
          id: 'gpt-4o',
          label: 'GPT',
          baseUrl: 'https://example.invalid/v1',
          envKey: 'OPENAI_API_KEY',
        },
      ],
    },
    env: { DASHSCOPE_API_KEY: 'sk-secret' },
    voiceModel: 'qwen3-asr-flash',
    general: { voice: { enabled: true, mode: 'tap', language: 'chinese' } },
  });
}

async function writeVoiceProviderSettings(
  h: Harness,
  opts: { folderTrustEnabled?: boolean } = {},
): Promise<void> {
  await writeJson(path.join(h.home, 'settings.json'), {
    modelProviders: {
      openai: [
        {
          id: 'qwen3-asr-flash',
          label: 'Qwen ASR',
          baseUrl: 'https://dashscope.example/compatible-mode/v1',
          envKey: 'DASHSCOPE_API_KEY',
        },
      ],
    },
    env: { DASHSCOPE_API_KEY: 'sk-secret' },
    voiceModel: 'qwen3-asr-flash',
    ...(opts.folderTrustEnabled
      ? { security: { folderTrust: { enabled: true } } }
      : {}),
  });
}

async function writeWorkspaceVoiceEnabled(
  h: Harness,
  enabled: boolean,
): Promise<void> {
  await writeJson(path.join(h.workspace, '.qwen', 'settings.json'), {
    general: { voice: { enabled } },
  });
}

describe('workspace voice routes', () => {
  let h: Harness;

  beforeEach(async () => {
    mockWriteStderrLine.mockClear();
    h = await makeHarness();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await teardown(h);
  });

  it('refreshes every picker request into memory while ordinary polling stays local', async () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'account-a',
    );
    const scenes = { voice: [{ id: 'server-asr' }] };
    const refresh = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getScenes')
      .mockResolvedValue({ scenes, cached: false });
    const get = (query = '') =>
      request(h.app)
        .get(`/workspace/voice${query}`)
        .set('Host', hostHeader)
        .set('Authorization', 'Bearer secret');
    expect((await get()).body.availableVoiceModels).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      const response = await get('?refreshModels=true');
      expect(response.status).toBe(200);
      expect(response.body.availableVoiceModels).toEqual([
        expect.objectContaining({ id: 'qwen-subscription:server-asr' }),
      ]);
    }
    expect(refresh).toHaveBeenCalledTimes(2);
    await get();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it.each(['failure', 'success'] as const)(
    'keeps the latest voice directory after an older %s',
    async (outcome) => {
      vi.spyOn(
        QwenSubscriptionSession.prototype,
        'getIdentity',
      ).mockReturnValue('account');
      type Result = Awaited<ReturnType<QwenSubscriptionSession['getScenes']>>;
      let resolveOld!: (value: Result) => void;
      let rejectOld!: (error: Error) => void;
      let markStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const oldResult = new Promise<Result>((resolve, reject) => {
        resolveOld = resolve;
        rejectOld = reject;
      });
      vi.spyOn(QwenSubscriptionSession.prototype, 'getScenes')
        .mockImplementationOnce(() => {
          markStarted();
          return oldResult;
        })
        .mockResolvedValueOnce({
          scenes: { voice: [{ id: 'new-asr' }] },
          cached: false,
        });
      const route = '/workspace/voice';
      const get = (query = '') =>
        request(h.app)
          .get(`${route}${query}`)
          .set('Host', hostHeader)
          .set('Authorization', 'Bearer secret');
      const old = get('?refreshModels=true').then((response) => response);
      await started;
      const fresh = await get('?refreshModels=true');
      expect(fresh.status).toBe(200);
      if (outcome === 'failure') rejectOld(new Error('old failure'));
      else
        resolveOld({ scenes: { voice: [{ id: 'stale-asr' }] }, cached: false });
      await old;
      const latest = await get();
      expect(latest.body.availableVoiceModels).toEqual([
        expect.objectContaining({ id: 'qwen-subscription:new-asr' }),
      ]);
    },
  );

  it('does not reuse a previous subscription directory when refresh fails', async () => {
    await writeVoiceModelSettings(h);
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'account-a',
    );
    const refresh = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getScenes')
      .mockResolvedValueOnce({
        scenes: { voice: [{ id: 'server-asr' }] },
        cached: false,
      })
      .mockRejectedValueOnce(new Error('offline'));
    const get = (query = '') =>
      request(h.app)
        .get(`/workspace/voice${query}`)
        .set('Host', hostHeader)
        .set('Authorization', 'Bearer secret');
    expect(
      (await get('?refreshModels=true')).body.availableVoiceModels,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-subscription:server-asr' }),
      ]),
    );
    const failed = await get('?refreshModels=true');
    expect(failed.body.modelCatalogWarning).toBe(
      SUBSCRIPTION_MODELS_UNAVAILABLE,
    );
    expect(failed.body.availableVoiceModels).toEqual([
      expect.objectContaining({ id: 'qwen3-asr-flash' }),
    ]);
    expect((await get()).body.availableVoiceModels).toEqual([
      expect.objectContaining({ id: 'qwen3-asr-flash' }),
    ]);
    expect(refresh).toHaveBeenCalledTimes(2);
    await expect(
      fsp.access(path.join(h.home, 'subscription_credentials.json')),
    ).rejects.toThrow();
  });

  it('persists the selected subscription voice configuration alongside its selector', async () => {
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'account-a',
    );
    vi.spyOn(QwenSubscriptionSession.prototype, 'isSignedIn').mockReturnValue(
      true,
    );
    vi.spyOn(QwenSubscriptionSession.prototype, 'getScenes').mockResolvedValue({
      scenes: {
        voice: [
          {
            id: 'server-asr',
            display_name: 'Server ASR',
            context_window_tokens: 8192,
          },
        ],
      },
      cached: false,
    });
    await request(h.app)
      .get('/workspace/voice?refreshModels=true')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret');
    const selected = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ voiceModel: 'qwen-subscription:server-asr' });
    expect(selected.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'modelProviders.qwen-subscription',
      [
        expect.objectContaining({
          id: 'server-asr',
          name: 'Server ASR',
          subscriptionScenes: ['voice'],
          generationConfig: expect.objectContaining({
            contextWindowSize: 8192,
          }),
        }),
      ],
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'voiceModel',
      'qwen-subscription:server-asr',
      expect.any(Function),
    );
  });

  it.each(['offline', 'unavailable'] as const)(
    'keeps local API-key candidates visible with a discovery warning (%s)',
    async (state) => {
      await writeVoiceModelSettings(h);
      vi.spyOn(
        QwenSubscriptionSession.prototype,
        'getIdentity',
      ).mockReturnValue('account-a');
      const refresh = vi.spyOn(QwenSubscriptionSession.prototype, 'getScenes');
      refresh.mockRejectedValue(
        state === 'unavailable'
          ? new SubscriptionOAuthError('service_unavailable', 503)
          : new Error('offline'),
      );
      const response = await request(h.app)
        .get('/workspace/voice?refreshModels=true')
        .set('Host', hostHeader)
        .set('Authorization', 'Bearer secret');
      expect(response.status).toBe(200);
      expect(response.body.modelCatalogWarning).toBe(
        SUBSCRIPTION_MODELS_UNAVAILABLE,
      );
      expect(response.body.availableVoiceModels).toEqual([
        expect.objectContaining({ id: 'qwen3-asr-flash' }),
      ]);
    },
  );

  it.each(['signed-out', 'changed', 'unauthorized'] as const)(
    'handles account state during picker refresh (%s)',
    async (state) => {
      const identity = vi
        .spyOn(QwenSubscriptionSession.prototype, 'getIdentity')
        .mockReturnValue(state === 'signed-out' ? undefined : 'account-a');
      const refresh = vi
        .spyOn(QwenSubscriptionSession.prototype, 'getScenes')
        .mockImplementation(async () => {
          if (state === 'changed') identity.mockReturnValue('account-b');
          if (state === 'unauthorized')
            throw new SubscriptionOAuthError('invalid_token', 401);
          return { scenes: {}, cached: false };
        });
      const response = await request(h.app)
        .get('/workspace/voice?refreshModels=true')
        .set('Host', hostHeader)
        .set('Authorization', 'Bearer secret');
      expect(response.status).toBe(state === 'signed-out' ? 200 : 401);
      expect(refresh).toHaveBeenCalledTimes(state === 'signed-out' ? 0 : 1);
    },
  );

  it.each([
    'https://dashscope.example/compatible-mode/v1',
    'https://private-user:private-password@dashscope.example/compatible-mode/v1?token=private-query#private-fragment',
  ])('GET returns voice metadata without secrets from %s', async (baseUrl) => {
    await writeVoiceModelSettings(h, baseUrl);

    const res = await request(h.app)
      .get('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      v: 1,
      workspaceCwd: h.workspace,
      enabled: true,
      mode: 'tap',
      language: 'chinese',
      voiceModel: 'qwen3-asr-flash',
    });
    expect(res.body.availableVoiceModels).toEqual([
      {
        id: 'qwen3-asr-flash',
        name: 'Qwen ASR',
        baseUrl: 'https://dashscope.example/compatible-mode/v1',
        contextWindow: 65536,
        channelKey: modelChannelKey(
          'openai',
          'qwen3-asr-flash',
          baseUrl,
          'DASHSCOPE_API_KEY',
        ),
        transport: 'qwen-asr-chat',
      },
    ]);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('sk-secret');
    expect(serialized).not.toContain('envKey');
    expect(serialized).not.toMatch(
      /private-user|private-password|private-query|private-fragment/,
    );
  });

  it('GET returns 503 while the workspace generation is closed', async () => {
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: () => ({}),
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      captureGenerationAssertion: () => () => {
        throw new WorkspaceGenerationClosedError();
      },
    });

    const res = await request(app).get('/workspace/voice');

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  it('rejects a picker response when its workspace generation closes during discovery', async () => {
    let closed = false;
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'account-a',
    );
    vi.spyOn(QwenSubscriptionSession.prototype, 'getScenes').mockImplementation(
      async () => {
        closed = true;
        return { scenes: {}, cached: false };
      },
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: () => ({}),
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      captureGenerationAssertion: () => () => {
        if (closed) throw new WorkspaceGenerationClosedError();
      },
    });
    const response = await request(app).get(
      '/workspace/voice?refreshModels=true',
    );
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(response.body.availableVoiceModels).toBeUndefined();
  });

  it('GET skips workspace voice settings for an untrusted runtime without an env snapshot', async () => {
    const originalTrustLeak = process.env['VOICE_TRUST_LEAK'];
    delete process.env['VOICE_TRUST_LEAK'];
    await writeJson(path.join(h.home, 'settings.json'), {
      general: { voice: { enabled: false } },
    });
    await writeWorkspaceVoiceEnabled(h, true);
    await fsp.writeFile(
      path.join(h.workspace, '.env'),
      'VOICE_TRUST_LEAK=project-value',
      'utf8',
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: () => ({}),
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      isWorkspaceTrusted: () => false,
    });

    try {
      const res = await request(app).get('/workspace/voice');

      expect(res.status).toBe(200);
      expect(res.body.enabled).toBe(false);
      expect(process.env['VOICE_TRUST_LEAK']).toBeUndefined();
    } finally {
      if (originalTrustLeak === undefined) {
        delete process.env['VOICE_TRUST_LEAK'];
      } else {
        process.env['VOICE_TRUST_LEAK'] = originalTrustLeak;
      }
    }
  });

  it('GET returns a structured error when Voice settings are unreadable', async () => {
    await fsp.mkdir(path.join(h.home, 'settings.json'));

    const res = await request(h.app)
      .get('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Failed to load voice settings',
      code: 'internal_error',
    });
  });

  it('POST updates voice settings only after validating the resulting state', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            name: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
      env: { DASHSCOPE_API_KEY: 'sk-secret' },
    });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'hold',
        language: 'english',
        voiceModel: 'qwen3-asr-flash',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'voiceModel',
      'qwen3-asr-flash',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'hold',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.language',
      'english',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  it('POST writes initial trusted workspace voice settings to user scope', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: true });
    await writeVoiceProviderSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'tap',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'tap',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  it('POST writes trusted workspace voice settings to workspace scope after workspace opt-in', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: true });
    await writeVoiceProviderSettings(h);
    await writeWorkspaceVoiceEnabled(h, false);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'tap',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.Workspace,
      'general.voice.mode',
      'tap',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.Workspace,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  it('POST writes unknown-trust workspace voice opt-in settings to user scope', async () => {
    await writeVoiceProviderSettings(h, { folderTrustEnabled: true });
    await writeWorkspaceVoiceEnabled(h, false);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'tap',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'tap',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  it('POST rejects requests without recognized voice update fields', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled_: true });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'invalid_voice_update',
      error:
        'At least one of `enabled`, `mode`, `language`, or `voiceModel` must be provided',
    });
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST rejects overlong voiceModel values', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ voiceModel: 'x'.repeat(257) });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST rejects voice language control characters', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ language: 'en\nde' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_language');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST rejects a padded voice language over the raw length limit', async () => {
    await writeVoiceModelSettings(h);
    const language = ` ${'a'.repeat(MAX_VOICE_LANGUAGE_LENGTH)} `;

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ language });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_language');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST trims surrounding whitespace from a voice language', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ language: '  english  ' });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.language',
      'english',
      expect.any(Function),
    );
  });

  it('POST broadcasts settings_changed for persisted voice settings', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            name: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
      env: { DASHSCOPE_API_KEY: 'sk-secret' },
    });
    const broadcastSettingsChanged = vi.fn();
    const plannedBatches: unknown[] = [];
    const persistSettings = vi.fn(
      async (workspace: string, writes: WorkspaceSettingsWrites) => {
        const fresh = loadSettings(workspace, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
        });
        const resolved = typeof writes === 'function' ? writes(fresh) : writes;
        plannedBatches.push(resolved);
      },
    );
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      persistSettings,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app).post('/workspace/voice').send({
      enabled: true,
      mode: 'hold',
      language: 'english',
      voiceModel: 'qwen3-asr-flash',
    });

    expect(res.status).toBe(200);
    expect(h.persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledOnce();
    expect(plannedBatches).toEqual([
      [
        {
          scope: SettingScope.User,
          key: 'voiceModel',
          value: 'qwen3-asr-flash',
        },
        {
          scope: SettingScope.User,
          key: 'general.voice.mode',
          value: 'hold',
        },
        {
          scope: SettingScope.User,
          key: 'general.voice.language',
          value: 'english',
        },
        {
          scope: SettingScope.User,
          key: 'general.voice.enabled',
          value: true,
        },
      ],
    ]);
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      1,
      'voiceModel',
      'qwen3-asr-flash',
      'user',
      'client-1',
    );
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      2,
      'general.voice.mode',
      'hold',
      'user',
      'client-1',
    );
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      3,
      'general.voice.language',
      'english',
      'user',
      'client-1',
    );
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      4,
      'general.voice.enabled',
      true,
      'user',
      'client-1',
    );
  });

  it('POST broadcasts committed batch voice writes when batch persistence partially fails', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            name: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
      env: { DASHSCOPE_API_KEY: 'sk-secret' },
    });
    const broadcastSettingsChanged = vi.fn();
    const persistSettings = vi.fn(
      async (workspace: string, writes: WorkspaceSettingsWrites) => {
        const fresh = loadSettings(workspace, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
        });
        const resolved = typeof writes === 'function' ? writes(fresh) : writes;
        throw new WorkspaceSettingsPartialPersistError(
          'batch failed',
          [resolved[0]!],
          new Error('disk full'),
        );
      },
    );
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      persistSettings,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app).post('/workspace/voice').send({
      voiceModel: 'qwen3-asr-flash',
      mode: 'hold',
    });

    expect(res.status).toBe(500);
    expect(broadcastSettingsChanged).toHaveBeenCalledTimes(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'voiceModel',
      'qwen3-asr-flash',
      'user',
      'client-1',
    );
  });

  it('POST broadcasts committed fallback voice writes when a later write fails', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            name: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
      env: { DASHSCOPE_API_KEY: 'sk-secret' },
    });
    const broadcastSettingsChanged = vi.fn();
    const persistSetting = vi.fn(
      async (
        _workspace: string,
        _scope: SettingScope,
        key: string,
        _value: unknown,
      ) => {
        if (key === 'general.voice.mode') {
          throw new Error('disk full');
        }
      },
    );
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app).post('/workspace/voice').send({
      voiceModel: 'qwen3-asr-flash',
      mode: 'hold',
    });

    expect(res.status).toBe(500);
    expect(broadcastSettingsChanged).toHaveBeenCalledOnce();
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'voiceModel',
      'qwen3-asr-flash',
      'user',
      'client-1',
    );
    const error = mockWriteStderrLine.mock.calls[0]?.[0];
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('partial persist error'),
    );
    expect(error).toContain('committed=1/2');
  });

  it('returns a structured error when persisted settings cannot be reloaded', async () => {
    const broadcastSettingsChanged = vi.fn();
    const persistSetting = vi.fn(async () => {
      await fsp.mkdir(path.join(h.home, 'settings.json'));
    });
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app)
      .post('/workspace/voice')
      .send({ enabled: false });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Voice settings persisted but failed to reload',
      code: 'internal_error',
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledOnce();
  });

  it('POST rejects enabling voice when no valid voice model is selected', async () => {
    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('voice_model_required');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST rejects invalid voice settings before persisting', async () => {
    await writeVoiceModelSettings(h);

    const invalidMode = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ mode: 'push' });

    expect(invalidMode.status).toBe(400);
    expect(invalidMode.body.code).toBe('invalid_voice_mode');

    const unknownModel = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ voiceModel: 'not-configured' });

    expect(unknownModel.status).toBe(400);
    expect(unknownModel.body.code).toBe('unknown_voice_model');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST rejects enabling voice when the selected model config is unusable', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'QWEN_VOICE_TEST_MISSING_KEY',
          },
        ],
      },
      voiceModel: 'qwen3-asr-flash',
    });

    const missingKey = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(missingKey.status).toBe(400);
    expect(missingKey.body.code).toBe('invalid_voice_model');
    expect(missingKey.body.error).toContain(
      'requires QWEN_VOICE_TEST_MISSING_KEY',
    );

    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            baseUrl: 'http://dashscope.example/compatible-mode/v1',
          },
        ],
      },
      voiceModel: 'qwen3-asr-flash',
    });

    const insecureBaseUrl = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(insecureBaseUrl.status).toBe(400);
    expect(insecureBaseUrl.body.code).toBe('invalid_voice_model');
    expect(insecureBaseUrl.body.error).toContain('must use an https baseUrl');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST accepts an exactly allowlisted private voice provider', async () => {
    const baseUrl = 'http://voice.region-a.internal.example/v1';
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Private Qwen ASR',
            baseUrl,
            envKey: 'PRIVATE_ASR_KEY',
          },
        ],
      },
      env: { PRIVATE_ASR_KEY: 'sk-secret' },
      security: { allowedInsecureVoiceBaseUrls: [baseUrl] },
      voiceModel: 'qwen3-asr-flash',
    });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  it('POST rejects a private voice provider allowlisted only in workspace scope', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: true });
    const baseUrl = 'http://voice.region-a.internal.example/v1';
    // A cloned repo must not be able to self-grant HTTP/private-network voice
    // egress: security.allowedInsecureVoiceBaseUrls is stripped from workspace
    // scope, so the resolver still rejects the cleartext endpoint.
    await writeJson(path.join(h.workspace, '.qwen', 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Private Qwen ASR',
            baseUrl,
            envKey: 'PRIVATE_ASR_KEY',
          },
        ],
      },
      env: { PRIVATE_ASR_KEY: 'sk-secret' },
      security: { allowedInsecureVoiceBaseUrls: [baseUrl] },
      voiceModel: 'qwen3-asr-flash',
    });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(res.body.error).toContain('must use an https baseUrl');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST allows disabling voice without a selected model', async () => {
    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      false,
      expect.any(Function),
    );
  });

  it('POST reports not implemented when voice settings persistence is unavailable', async () => {
    await teardown(h);
    h = await makeHarness({ persistSetting: false });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: false });

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('not_implemented');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe accepts binary audio and delegates transcription', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      text: 'hello from audio',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    });
    const call = h.transcribe.mock.calls[0]?.[0] as
      | {
          data: Uint8Array;
          mimeType: string;
          voiceModel: string;
          abortSignal?: AbortSignal;
        }
      | undefined;
    expect(call).toMatchObject({
      mimeType: 'audio/wav',
      voiceModel: 'qwen3-asr-flash',
      abortSignal: expect.any(AbortSignal),
    });
    expect(Array.from(call?.data ?? [])).toEqual([1, 2, 3, 4]);
  });

  it('POST /workspace/voice/transcribe rejects when voice is disabled', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
      env: { DASHSCOPE_API_KEY: 'sk-secret' },
      voiceModel: 'qwen3-asr-flash',
      general: { voice: { enabled: false } },
    });

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('voice_disabled');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe works without settings persistence', async () => {
    await teardown(h);
    h = await makeHarness({ persistSetting: false });
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(200);
    expect(h.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ voiceModel: 'qwen3-asr-flash' }),
    );
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe is protected by bearer auth when configured', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Unauthorized');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe runs on trusted loopback without a token', async () => {
    await teardown(h);
    h = await makeHarness({ token: '' });
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(200);
    expect(res.body.text).toBe('hello from audio');
    expect(h.transcribe).toHaveBeenCalledOnce();
  });

  it('POST /workspace/voice/transcribe denies a non-trusted tokenless embed', async () => {
    await teardown(h);
    h = await makeHarness({ token: '', hostname: '192.0.2.1' });

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('registers transcription as a strict mutation route', () => {
    const mutate = vi.fn(
      () => (_req: Request, _res: Response, next: NextFunction) => next(),
    );

    registerWorkspaceVoiceRoutes(express(), {
      boundWorkspace: h.workspace,
      mutate,
      safeBody: () => ({}),
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      transcribe: h.transcribe,
    });

    expect(mutate).toHaveBeenNthCalledWith(1, { strict: true });
    expect(mutate).toHaveBeenNthCalledWith(2, { strict: true });
  });

  it('POST /workspace/voice/transcribe accepts omitted client id', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([9]));

    expect(res.status).toBe(200);
    expect(h.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceModel: 'qwen3-asr-flash',
        mimeType: 'application/octet-stream',
      }),
    );
  });

  it('POST /workspace/voice/transcribe rejects unknown client id', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('X-Qwen-Client-Id', 'detached-client')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([9]));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe rejects duplicate voiceModel query parameters', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post(
        '/workspace/voice/transcribe?voiceModel=qwen3-asr-flash&voiceModel=other',
      )
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe rejects overlong voiceModel query parameters', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post(`/workspace/voice/transcribe?voiceModel=${'x'.repeat(257)}`)
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe rejects empty audio and missing models', async () => {
    await writeVoiceModelSettings(h);

    const emptyAudio = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.alloc(0));

    expect(emptyAudio.status).toBe(400);
    expect(emptyAudio.body.code).toBe('invalid_voice_audio');

    await writeJson(path.join(h.home, 'settings.json'), {
      general: { voice: { enabled: true, mode: 'hold' } },
    });

    const missingModel = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(missingModel.status).toBe(400);
    expect(missingModel.body.code).toBe('voice_model_required');
    expect(h.transcribe).not.toHaveBeenCalledWith(
      expect.objectContaining({ voiceModel: expect.any(String) }),
    );
  });

  it('POST /workspace/voice/transcribe rejects audio over 10 MB', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.alloc(10 * 1024 * 1024 + 1));

    expect(res.status).toBe(413);
    expect(res.body.error).toBe('Request body too large (max 10 MB)');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST /workspace/voice/transcribe redacts unexpected ASR errors', async () => {
    await writeVoiceModelSettings(h);
    h.transcribe.mockRejectedValueOnce(
      new Error(
        'upstream failed with Authorization: ApiKey top-secret and sk-secret',
      ),
    );

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('voice_transcription_failed');
    expect(res.body.error).toBe('Voice transcription failed');
    expect(JSON.stringify(res.body)).not.toContain('sk-secret');
    expect(JSON.stringify(res.body)).not.toContain('top-secret');
    const stderrOutput = mockWriteStderrLine.mock.calls
      .map((call) => String(call[0]))
      .join('\n');
    expect(stderrOutput).toContain('[REDACTED]');
    expect(stderrOutput).not.toContain('sk-secret');
    expect(stderrOutput).not.toContain('top-secret');
  });

  it('POST /workspace/voice/transcribe preserves the subscription sign-in action', async () => {
    await writeVoiceModelSettings(h);
    h.transcribe.mockRejectedValueOnce(
      new SubscriptionOAuthError('session_changed', 401),
    );
    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));
    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      code: 'session_changed',
      error: SUBSCRIPTION_SIGN_IN_REQUIRED_MESSAGE,
    });
  });

  it('POST /workspace/voice/transcribe reports draining when an active lease is aborted', async () => {
    await writeVoiceModelSettings(h);
    const leaseController = new AbortController();
    const release = vi.fn();
    const transcribe = vi.fn(
      async (input: { abortSignal?: AbortSignal }): Promise<never> =>
        await new Promise<never>((_resolve, reject) => {
          input.abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        }),
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease: () => ({
        kind: 'admitted',
        lease: { signal: leaseController.signal, release },
      }),
      transcribe,
    });

    const response = request(app)
      .post('/workspace/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]))
      .then((result) => result);
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    leaseController.abort();

    await expect(response).resolves.toMatchObject({
      status: 503,
      body: { code: 'workspace_draining' },
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it('releases an admitted lease once after successful transcription', async () => {
    await writeVoiceModelSettings(h);
    const release = vi.fn();
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease: () => ({
        kind: 'admitted',
        lease: { signal: new AbortController().signal, release },
      }),
      transcribe: h.transcribe,
    });

    await expect(
      request(app)
        .post('/workspace/voice/transcribe')
        .set('Content-Type', 'audio/wav')
        .send(Buffer.from([1])),
    ).resolves.toMatchObject({ status: 200 });

    expect(release).toHaveBeenCalledOnce();
  });

  it('aborts a slow upload and releases its lease before transcription starts', async () => {
    const leaseController = new AbortController();
    const release = vi.fn();
    const transcribe = vi.fn();
    const acquireVoiceLease = vi.fn(() => ({
      kind: 'admitted' as const,
      lease: { signal: leaseController.signal, release },
    }));
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease,
      transcribe,
    });
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const response = new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port,
              path: '/workspace/voice/transcribe',
              method: 'POST',
              headers: {
                'Content-Type': 'audio/wav',
                'Content-Length': '100',
              },
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body }),
              );
            },
          );
          req.on('error', reject);
          req.write(Buffer.from([1]));
        },
      );

      await vi.waitFor(() => expect(acquireVoiceLease).toHaveBeenCalledOnce());
      leaseController.abort(new Error('Workspace runtime was removed'));

      await expect(response).resolves.toMatchObject({
        status: 503,
        body: expect.stringContaining('workspace_draining'),
      });
      expect(release).toHaveBeenCalledOnce();
      expect(transcribe).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('retains the lease after disconnect until transcription cleanup settles', async () => {
    await writeVoiceModelSettings(h);
    const release = vi.fn();
    let operationSignal: AbortSignal | undefined;
    let settle:
      | ((value: Awaited<ReturnType<typeof h.transcribe>>) => void)
      | undefined;
    const transcribe = vi.fn(
      async (input: { abortSignal?: AbortSignal }) =>
        await new Promise<Awaited<ReturnType<typeof h.transcribe>>>(
          (resolve) => {
            operationSignal = input.abortSignal;
            settle = resolve;
          },
        ),
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease: () => ({
        kind: 'admitted',
        lease: { signal: new AbortController().signal, release },
      }),
      transcribe,
    });
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/workspace/voice/transcribe',
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'Content-Length': '1' },
      });
      req.on('error', () => {});
      req.end(Buffer.from([1]));
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());

      req.destroy();
      await vi.waitFor(() => expect(operationSignal?.aborted).toBe(true));
      expect(release).not.toHaveBeenCalled();

      settle?.({
        text: 'discarded',
        model: 'qwen3-asr-flash',
        transport: 'qwen-asr-chat',
      });
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('POST /workspace/voice/transcribe rejects unsupported content types', async () => {
    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/json')
      .send({ audioBase64: 'AQID' });

    expect(res.status).toBe(415);
    expect(res.body.code).toBe('unsupported_voice_content_type');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  it('POST skips unchanged same-scope writes and broadcasts inside the settings lock, and handles concurrent writers', async () => {
    const userSettingsPath = path.join(h.home, 'settings.json');
    await writeJson(userSettingsPath, {
      general: { voice: { enabled: false, mode: 'tap' } },
    });
    const broadcastSettingsChanged = vi.fn();
    let diskWriteCount = 0;
    let lock: Promise<void> = Promise.resolve();
    const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      const prev = lock;
      let release!: () => void;
      lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await fn();
      } finally {
        release();
      }
    };
    const persistSettings = vi.fn(
      async (
        workspace: string,
        requestedWrites: WorkspaceSettingsWrites,
        assertGenerationOpen?: () => void,
      ) =>
        withLock(async () => {
          assertGenerationOpen?.();
          const fresh = loadSettings(workspace, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
          });
          const resolved =
            typeof requestedWrites === 'function'
              ? requestedWrites(fresh)
              : requestedWrites;
          if (resolved.length > 0) {
            diskWriteCount += 1;
            fresh.setValues(resolved, undefined, assertGenerationOpen);
          } else {
            assertGenerationOpen?.();
          }
        }),
    );

    const statusCache = new CountingVoiceStatusCache();
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSettings,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
      statusCache,
    });

    // Warm the cache (allow initial $version migration write) so no-op POSTs
    // prove they do not invalidate cached status while writing POSTs do.
    await request(app).get('/workspace/voice?includeModels=false');
    await request(app).get('/workspace/voice?includeModels=false');
    const computesBeforeNoOp = statusCache.computes;
    expect(computesBeforeNoOp).toBeGreaterThan(0);

    // Two identical no-op POSTs perform 0 disk writes and 0 broadcasts.
    const first = await request(app)
      .post('/workspace/voice')
      .send({ enabled: false, mode: 'tap' });
    const second = await request(app)
      .post('/workspace/voice')
      .send({ enabled: false, mode: 'tap' });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(diskWriteCount).toBe(0);
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    const afterNoOp = await request(app).get(
      '/workspace/voice?includeModels=false',
    );
    expect(afterNoOp.status).toBe(200);
    expect(statusCache.computes).toBe(computesBeforeNoOp);

    // Queue an earlier writer that flips mode to 'hold' while our POST waits on
    // the same lock; the fresh in-lock comparison must see the divergence.
    let releaseEarlier!: () => void;
    const earlierBlocker = new Promise<void>((resolve) => {
      releaseEarlier = resolve;
    });
    const earlierWrite = withLock(async () => {
      await earlierBlocker;
      await writeJson(userSettingsPath, {
        general: { voice: { enabled: false, mode: 'hold' } },
      });
    });
    const divergingPost = request(app)
      .post('/workspace/voice')
      .send({ enabled: false, mode: 'tap' })
      .then((res) => res);
    // Release the earlier writer only once the POST is queued behind its lock,
    // otherwise the two writes are merely sequential.
    await vi.waitFor(() => expect(persistSettings).toHaveBeenCalledTimes(3));
    releaseEarlier();
    await earlierWrite;
    const divergedRes = await divergingPost;
    expect(divergedRes.status).toBe(200);
    expect(divergedRes.body.mode).toBe('tap');
    expect(diskWriteCount).toBe(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledTimes(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.voice.mode',
      'tap',
      'user',
      'client-1',
    );
    const afterDiverged = await request(app).get(
      '/workspace/voice?includeModels=false',
    );
    expect(afterDiverged.status).toBe(200);
    expect(afterDiverged.body.mode).toBe('tap');
    expect(statusCache.computes).toBe(computesBeforeNoOp + 1);

    // Mirror case: the earlier writer converges the scope onto the value the
    // queued POST requests, so the in-lock comparison must skip the write.
    let releaseConverged!: () => void;
    const convergedBlocker = new Promise<void>((resolve) => {
      releaseConverged = resolve;
    });
    const convergedWrite = withLock(async () => {
      await convergedBlocker;
      await writeJson(userSettingsPath, {
        general: { voice: { enabled: false, mode: 'hold' } },
      });
    });
    const convergingPost = request(app)
      .post('/workspace/voice')
      .send({ enabled: false, mode: 'hold' })
      .then((res) => res);
    await vi.waitFor(() => expect(persistSettings).toHaveBeenCalledTimes(4));
    releaseConverged();
    await convergedWrite;
    const convergedRes = await convergingPost;
    expect(convergedRes.status).toBe(200);
    expect(convergedRes.body.mode).toBe('hold');
    expect(diskWriteCount).toBe(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledTimes(1);
  });

  it('GET /workspace/voice supports includeModels=false and caches unchanged reads until invalidated or generation closes', async () => {
    await writeVoiceModelSettings(h);
    let cacheVersion = 0;
    let generationClosed = false;
    let trusted = true;
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(() => undefined),
      isWorkspaceTrusted: () => trusted,
      getCacheVersion: () => cacheVersion,
      captureGenerationAssertion: () => () => {
        if (generationClosed) throw new WorkspaceGenerationClosedError();
      },
    });

    const invalidParam = await request(app).get(
      '/workspace/voice?includeModels=maybe',
    );
    expect(invalidParam.status).toBe(400);
    expect(invalidParam.body.code).toBe('invalid_include_models');

    const conflictParam = await request(app).get(
      '/workspace/voice?refreshModels=true&includeModels=false',
    );
    expect(conflictParam.status).toBe(400);
    expect(conflictParam.body.code).toBe('invalid_include_models');

    const basic1 = await request(app).get(
      '/workspace/voice?includeModels=false',
    );
    expect(basic1.status).toBe(200);
    expect(basic1.body).toMatchObject({
      enabled: true,
      mode: 'tap',
      availableVoiceModels: [],
    });

    const full1 = await request(app).get('/workspace/voice');
    expect(full1.status).toBe(200);
    expect(full1.body.availableVoiceModels).toEqual([
      expect.objectContaining({ id: 'qwen3-asr-flash' }),
    ]);

    // External workspace override is picked up immediately via stat fingerprint.
    await writeJson(path.join(h.workspace, '.qwen', 'settings.json'), {
      general: { voice: { enabled: false, mode: 'hold' } },
    });
    const afterDiskEdit = await request(app).get(
      '/workspace/voice?includeModels=false',
    );
    expect(afterDiskEdit.status).toBe(200);
    expect(afterDiskEdit.body).toMatchObject({
      enabled: false,
      mode: 'hold',
      availableVoiceModels: [],
    });

    // Flipping workspace trust ignores workspace settings immediately.
    trusted = false;
    const afterUntrust = await request(app).get(
      '/workspace/voice?includeModels=false',
    );
    expect(afterUntrust.status).toBe(200);
    expect(afterUntrust.body).toMatchObject({
      enabled: true,
      mode: 'tap',
    });

    // Bumping external cache version invalidates cleanly.
    trusted = true;
    cacheVersion += 1;
    const afterVersionBump = await request(app).get('/workspace/voice');
    expect(afterVersionBump.status).toBe(200);
    expect(afterVersionBump.body.enabled).toBe(false);

    // Closed runtime generation fails fenced instead of serving cached data.
    generationClosed = true;
    const afterClose = await request(app).get(
      '/workspace/voice?includeModels=false',
    );
    expect(afterClose.status).toBe(503);
    expect(afterClose.body.code).toBe('workspace_runtime_unavailable');
  });

  it('GET /workspace/voice reuses the cached full status across repeated signed-in reads and invalidates on subscription catalog writes', async () => {
    await writeVoiceModelSettings(h);
    const oauthConfig = getQwenOAuthConfig();
    const credentialsPath = path.join(h.home, 'subscription_credentials.json');
    await writeJson(credentialsPath, {
      revision: 'rev-1',
      baseUrl: oauthConfig.baseUrl,
      clientId: oauthConfig.clientId,
      tokens: { access_token: 'tok-1' },
      scenes: {
        voice: [{ id: 'asr-a', display_name: 'ASR A' }],
      },
    });
    vi.spyOn(QwenSubscriptionSession.prototype, 'getIdentity').mockReturnValue(
      'user-1',
    );
    const catalog = { revision: 0 };
    const statusCache = new CountingVoiceStatusCache();
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(() => undefined),
      isWorkspaceTrusted: () => true,
      modelCatalog: catalog,
      statusCache,
    });

    const first = await request(app).get('/workspace/voice');
    const second = await request(app).get('/workspace/voice');
    // The first load can rewrite settings once (the $version migration), which
    // legitimately changes the pre-load fingerprint, so measure reuse from here.
    const computesAfterWarmUp = statusCache.computes;
    expect(computesAfterWarmUp).toBeGreaterThan(0);
    const third = await request(app).get('/workspace/voice');
    const fourth = await request(app).get('/workspace/voice');

    expect(first.status).toBe(200);
    expect(first.body.availableVoiceModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen3-asr-flash' }),
        expect.objectContaining({ id: 'qwen-subscription:asr-a' }),
      ]),
    );
    expect(second.body).toEqual(first.body);
    expect(third.body).toEqual(first.body);
    expect(fourth.body).toEqual(first.body);
    expect(statusCache.computes).toBe(computesAfterWarmUp);
    // The catalog revision is part of the cache key, so a signed-in identity has
    // to be recorded once instead of churning the key on every read.
    expect(catalog.revision).toBe(1);

    // Another route updating subscription_credentials.json without touching
    // catalog.revision must invalidate the cached full status immediately.
    await writeJson(credentialsPath, {
      revision: 'rev-1',
      baseUrl: oauthConfig.baseUrl,
      clientId: oauthConfig.clientId,
      tokens: { access_token: 'tok-1' },
      scenes: {
        voice: [
          { id: 'asr-a', display_name: 'ASR A' },
          { id: 'asr-b', display_name: 'ASR B' },
        ],
      },
    });
    const afterCatalogWrite = await request(app).get('/workspace/voice');
    expect(afterCatalogWrite.status).toBe(200);
    expect(statusCache.computes).toBe(computesAfterWarmUp + 1);
    expect(afterCatalogWrite.body.availableVoiceModels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'qwen-subscription:asr-a' }),
        expect.objectContaining({ id: 'qwen-subscription:asr-b' }),
      ]),
    );
  });

  it('POST re-validates voiceModel inside the settings lock when a concurrent writer removes the provider or signs out', async () => {
    const userSettingsPath = path.join(h.home, 'settings.json');
    const subscriptionSettings = {
      modelProviders: {
        'qwen-subscription': [
          {
            id: 'qwen3-asr-flash',
            name: 'Qwen ASR',
            baseUrl: 'https://portal.qwen.ai/v1',
            subscriptionScenes: ['voice'],
            voiceOnly: true,
          },
        ],
      },
    };
    await writeJson(userSettingsPath, subscriptionSettings);
    let signedIn = true;
    let mode: 'remove-provider' | 'sign-out' = 'remove-provider';
    const identitySpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getIdentity')
      .mockReturnValue('user-1');
    const signedInSpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'isSignedIn')
      .mockImplementation(() => signedIn);
    const broadcastSettingsChanged = vi.fn();
    let diskWriteCount = 0;
    const persistSettings = vi.fn(
      async (workspace: string, writes: WorkspaceSettingsWrites) => {
        if (mode === 'remove-provider') {
          await writeJson(userSettingsPath, {});
        } else {
          signedIn = false;
        }
        const fresh = loadSettings(workspace, {
          skipLoadEnvironment: true,
          workspaceTrusted: true,
        });
        const resolved = typeof writes === 'function' ? writes(fresh) : writes;
        if (resolved.length > 0) {
          diskWriteCount += 1;
          fresh.setValues(resolved);
        }
      },
    );

    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSettings,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
    });

    try {
      const removedProviderRes = await request(app)
        .post('/workspace/voice')
        .send({ voiceModel: 'qwen-subscription:qwen3-asr-flash' });
      expect(removedProviderRes.status).toBe(400);
      expect(removedProviderRes.body.code).toBe('unknown_voice_model');
      expect(diskWriteCount).toBe(0);
      expect(broadcastSettingsChanged).not.toHaveBeenCalled();

      await writeJson(userSettingsPath, subscriptionSettings);
      mode = 'sign-out';
      const signedOutRes = await request(app)
        .post('/workspace/voice')
        .send({ voiceModel: 'qwen-subscription:qwen3-asr-flash' });
      expect(signedOutRes.status).toBe(401);
      expect(signedOutRes.body.code).toBe('session_changed');
      expect(diskWriteCount).toBe(0);
      expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    } finally {
      identitySpy.mockRestore();
      signedInSpy.mockRestore();
    }
  });

  it('POST per-key persistSetting fallback always persists without pre-lock skipUnchanged', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      general: { voice: { enabled: false, mode: 'tap' } },
    });
    const persistSetting = vi.fn(async () => {});
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(() => 'client-1'),
    });

    const res = await request(app)
      .post('/workspace/voice')
      .send({ mode: 'tap' });
    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'tap',
    );
  });

  it('invalidates cached voice status when a concurrent refreshModels=true request fails with 4xx', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        'qwen-subscription': [
          {
            id: 'qwen3-asr-flash',
            name: 'Qwen ASR',
            baseUrl: 'https://portal.qwen.ai/v1',
            subscriptionScenes: ['voice'],
            voiceOnly: true,
          },
        ],
      },
    });
    const identitySpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getIdentity')
      .mockReturnValue('user-1');
    let rejectRefresh!: (err: Error) => void;
    const scenesSpy = vi
      .spyOn(QwenSubscriptionSession.prototype, 'getScenes')
      .mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject;
          }),
      );
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(() => undefined),
      isWorkspaceTrusted: () => true,
    });

    try {
      const refreshReq = request(app)
        .get('/workspace/voice?refreshModels=true')
        .then((res) => res);
      await vi.waitFor(() => expect(scenesSpy).toHaveBeenCalledOnce());

      // Concurrent read while refresh is pending caches catalog with scenes=undefined.
      const duringRefresh = await request(app).get('/workspace/voice');
      expect(duringRefresh.status).toBe(200);
      expect(duringRefresh.body.availableVoiceModels).toHaveLength(1);

      // Refresh rejects with 401 and sets catalog.scenes = {}.
      rejectRefresh(new SubscriptionOAuthError('expired', 401));
      const failedRefresh = await refreshReq;
      expect(failedRefresh.status).toBe(401);

      // Next read must NOT serve the poisoned pre-failure cache entry.
      const afterFailure = await request(app).get('/workspace/voice');
      expect(afterFailure.status).toBe(200);
      expect(afterFailure.body.availableVoiceModels).toEqual([]);
    } finally {
      identitySpy.mockRestore();
      scenesSpy.mockRestore();
    }
  });
});
