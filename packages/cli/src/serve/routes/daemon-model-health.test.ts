/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { resolveModelRouteKey } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { ModelRouteHealthTracker } from '../model-route-health.js';
import {
  collectConfiguredProviderHealthTargets,
  collectConfiguredProviderHealthTargetsFromSettings,
  registerDaemonModelHealthRoutes,
} from './daemon-model-health.js';

describe('daemon model-health routes', () => {
  function makeApp(opts?: {
    tracker?: ModelRouteHealthTracker;
    resolveTargets?: Parameters<
      typeof registerDaemonModelHealthRoutes
    >[1]['resolveConfiguredProviderHealthTargets'];
    mutate?: Parameters<typeof registerDaemonModelHealthRoutes>[1]['mutate'];
    authorize?: Parameters<
      typeof registerDaemonModelHealthRoutes
    >[1]['authorize'];
    trustedLoopbackMode?: boolean;
  }) {
    const app = express();
    app.use(express.json());
    const tracker = opts?.tracker ?? new ModelRouteHealthTracker();
    registerDaemonModelHealthRoutes(app, {
      tracker,
      resolveConfiguredProviderHealthTargets: opts?.resolveTargets,
      mutate: opts?.mutate,
      authorize: opts?.authorize,
      trustedLoopbackMode: opts?.trustedLoopbackMode,
    });
    return { app, tracker };
  }

  it('serves GET /daemon/model-health and accepts POST /daemon/model-health/provider batches', async () => {
    const { app, tracker } = makeApp();
    const localKey = resolveModelRouteKey(
      'openai',
      'deepseek-v4.1-flash',
      'https://local-obs.example/v1',
    );
    tracker.recordLocalEvent({
      kind: 'success',
      routeKey: localKey,
      authType: 'openai',
      modelId: 'deepseek-v4.1-flash',
      endpointHost: 'local-obs.example',
      sessionId: 'sess-1',
      timestamp: Date.now(),
      durationMs: 1000,
      ttftMs: 300,
      generationMs: 700,
      outputTokens: 60,
    });

    const pushRes = await request(app)
      .post('/daemon/model-health/provider')
      .send({
        routes: [
          {
            authType: 'openai',
            modelId: 'deepseek-v4.1-flash',
            baseUrl: 'https://provider-reported.example/v1',
            status: 'healthy',
            outputTokensPerSec: 112,
            ttftP50Ms: 290,
            note: 'Gateway telemetry',
          },
        ],
      })
      .expect(200);
    expect(pushRes.body).toEqual({ ok: true, accepted: 1 });

    const getRes = await request(app).get('/daemon/model-health').expect(200);
    expect(getRes.body.v).toBe(1);
    expect(getRes.body.routes).toHaveLength(2);
    const providerRoute = getRes.body.routes.find(
      (r: { endpointHost?: string }) =>
        r.endpointHost === 'provider-reported.example',
    );
    expect(providerRoute).toMatchObject({
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 112,
      ttftP50Ms: 290,
      note: 'Gateway telemetry',
    });
  });

  it('accepts route-key map and consecutiveErrors-only provider pushes', async () => {
    const { app, tracker } = makeApp();
    await request(app)
      .post('/daemon/model-health/provider')
      .send({
        routes: {
          'openai/deepseek-v4.1-flash#mapkey': {
            status: 'healthy',
            outputTokensPerSec: 100,
          },
        },
      })
      .expect(200);
    await request(app)
      .post('/daemon/model-health/provider')
      .send({
        routes: [
          {
            authType: 'openai',
            modelId: 'deepseek-v4.1-flash',
            consecutiveErrors: 2,
          },
        ],
      })
      .expect(200);

    const snapshot = tracker.snapshot();
    expect(
      snapshot.routes.find(
        (route) => route.routeKey === 'openai/deepseek-v4.1-flash#mapkey',
      ),
    ).toMatchObject({ status: 'healthy', outputTokensPerSec: 100 });
    expect(
      snapshot.routes.find(
        (route) =>
          route.authType === 'openai' &&
          route.modelId === 'deepseek-v4.1-flash' &&
          route.status === 'unhealthy',
      ),
    ).toMatchObject({ consecutiveErrors: 2 });
  });

  it('rejects empty or invalid POST /daemon/model-health/provider payloads with 400', async () => {
    const { app } = makeApp();
    await request(app)
      .post('/daemon/model-health/provider')
      .send({ routes: [{ modelId: 'missing-metrics' }] })
      .expect(400);
    await request(app)
      .post('/daemon/model-health/provider')
      .send({})
      .expect(400);
  });

  it('triggers on-demand healthUrl refresh on GET /daemon/model-health and respects ?refresh=1', async () => {
    const fetchUrl = vi.fn(async () => ({
      status: 'healthy',
      outputTokensPerSec: 77,
      ttftP50Ms: 500,
    }));
    const tracker = new ModelRouteHealthTracker({
      healthUrlCacheMs: 60_000,
      fetchUrl,
      resolveUrl: async () => undefined,
    });
    const { app } = makeApp({
      tracker,
      resolveTargets: () => [
        {
          healthUrl: 'https://gw.example/v1/health',
          authType: 'openai',
          modelId: 'deepseek-v4.1-flash',
          baseUrl: 'https://gw.example/v1',
        },
      ],
    });

    const first = await request(app).get('/daemon/model-health').expect(200);
    expect(fetchUrl).toHaveBeenCalledTimes(1);
    expect(first.body.routes[0]).toMatchObject({
      source: 'provider',
      outputTokensPerSec: 77,
    });

    await request(app).get('/daemon/model-health').expect(200);
    expect(fetchUrl).toHaveBeenCalledTimes(1);

    await request(app).get('/daemon/model-health?refresh=1').expect(200);
    expect(fetchUrl).toHaveBeenCalledTimes(2);
  });

  it('collectConfiguredProviderHealthTargets resolves protocol and envKey cleanly', () => {
    const targets = collectConfiguredProviderHealthTargets(
      {
        idealab: [
          {
            id: 'DeepSeek/deepseek-v4.1-flash',
            baseUrl: 'https://idealab.example/v1',
            healthUrl: 'https://idealab.example/health',
            envKey: 'IDEALAB_KEY',
          },
          {
            id: 'no-health-url',
            baseUrl: 'https://idealab.example/v1',
          },
        ],
      },
      { idealab: 'anthropic' },
      { IDEALAB_KEY: 'sk-test' },
    );

    expect(targets).toEqual([
      {
        healthUrl: 'https://idealab.example/health',
        authType: 'anthropic',
        modelId: 'DeepSeek/deepseek-v4.1-flash',
        baseUrl: 'https://idealab.example/v1',
        apiKey: 'sk-test',
      },
    ]);
  });

  it('skips invalid protocols and resolves omitted baseUrl and API key from effective config', () => {
    const targets = collectConfiguredProviderHealthTargets(
      {
        openai: [
          {
            id: 'm-env',
            healthUrl: 'https://gw.example/health',
            envKey: 'OPENAI_API_KEY',
          },
          {
            id: 'm-bad-wire',
            wireApi: 'invalid' as unknown as 'chat-completions',
            healthUrl: 'https://gw.example/health',
          },
        ],
        unknownProvider: [
          { id: 'm-unknown', healthUrl: 'https://gw.example/health' },
        ],
      },
      {},
      {
        OPENAI_API_KEY: 'sk-env',
        OPENAI_BASE_URL: 'https://env.example/v1',
      },
    );

    expect(targets).toEqual([
      {
        healthUrl: 'https://gw.example/health',
        authType: 'openai',
        modelId: 'm-env',
        baseUrl: 'https://env.example/v1',
        apiKey: 'sk-env',
      },
    ]);

    const defaultTargets = collectConfiguredProviderHealthTargets(
      {
        openai: [{ id: 'm-default', healthUrl: 'https://gw.example/health' }],
      },
      {},
      {},
      { security: { auth: { baseUrl: 'https://settings.example/v1' } } },
    );
    expect(defaultTargets[0]?.baseUrl).toBe('https://settings.example/v1');

    const envDefault = collectConfiguredProviderHealthTargets(
      {
        openai: [{ id: 'm-default', healthUrl: 'https://gw.example/health' }],
      },
      {},
      {},
    );
    expect(envDefault[0]?.baseUrl).toBe('https://api.openai.com/v1');
  });

  it('uses settings security apiKey and settings.env with auth-type compatibility gating', () => {
    const fromAuth = collectConfiguredProviderHealthTargetsFromSettings(
      {
        modelProviders: {
          openai: [{ id: 'm', healthUrl: 'https://gw.example/health' }],
        },
        providerProtocol: {},
        security: {
          auth: {
            selectedType: AuthType.USE_OPENAI,
            baseUrl: 'https://settings.example/v1',
            apiKey: 'sk-settings',
          },
        },
        env: {},
      },
      {},
    );
    expect(fromAuth[0]).toMatchObject({
      baseUrl: 'https://settings.example/v1',
      apiKey: 'sk-settings',
    });

    const fromSettingsEnv = collectConfiguredProviderHealthTargetsFromSettings(
      {
        modelProviders: {
          openai: [
            {
              id: 'm',
              healthUrl: 'https://gw.example/health',
              envKey: 'CUSTOM_KEY',
            },
          ],
        },
        providerProtocol: {},
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        env: { CUSTOM_KEY: 'sk-settings-env' },
      },
      {},
    );
    expect(fromSettingsEnv[0]?.apiKey).toBe('sk-settings-env');

    const incompatible = collectConfiguredProviderHealthTargetsFromSettings(
      {
        modelProviders: {
          openai: [{ id: 'm', healthUrl: 'https://gw.example/health' }],
        },
        providerProtocol: {},
        security: {
          auth: {
            selectedType: AuthType.USE_ANTHROPIC,
            baseUrl: 'https://settings.example/v1',
            apiKey: 'sk-settings',
          },
        },
        env: {},
      },
      {},
    );
    expect(incompatible[0]?.baseUrl).toBe('https://api.openai.com/v1');
    expect(incompatible[0]?.apiKey).toBeUndefined();
  });

  it('denies primary-only health routes when trusted loopback mode is off', async () => {
    const { app } = makeApp({ trustedLoopbackMode: false });
    await request(app).get('/daemon/model-health').expect(403);
    await request(app)
      .post('/daemon/model-health/provider')
      .send({ routes: [{ modelId: 'm', status: 'healthy' }] })
      .expect(403);
  });

  it('gates process-global health routes on primary authority and strict mutations', async () => {
    const strictDenier: (opts?: { strict?: boolean }) => RequestHandler = (
      opts,
    ) =>
      opts?.strict
        ? (_req, res) => {
            res.status(401).json({ code: 'token_required' });
          }
        : (_req, _res, next) => next();
    const { app, tracker } = makeApp({
      mutate: strictDenier,
      authorize: () => false,
    });
    await request(app).get('/daemon/model-health').expect(403);
    await request(app)
      .post('/daemon/model-health/provider')
      .send({ routes: [{ modelId: 'm', status: 'healthy' }] })
      .expect(401);
    expect(tracker.snapshot().routes).toEqual([]);
  });
});
