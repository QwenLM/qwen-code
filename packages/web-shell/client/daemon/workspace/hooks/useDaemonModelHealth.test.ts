/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonModelHealthResponse,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import type { DaemonModelInfo } from '../../session/types';
import { mapDaemonModelHealthById } from './useDaemonModelHealth';

describe('mapDaemonModelHealthById', () => {
  it('matches same-ID multi-provider models strictly by preferenceKey without cross-talk', () => {
    const models: DaemonModelInfo[] = [
      {
        id: 'qwen-route:v1:proxy-a',
        label: '[CLIProxy] claude-opus-5-5-high',
        authType: 'anthropic',
        baseModelId: 'claude-opus-5-5-high',
        preferenceKey: 'anthropic/claude-opus-5-5-high#hash-a',
      },
      {
        id: 'qwen-route:v1:proxy-b',
        label: '[CLIProxy_GG] claude-opus-5-5-high',
        authType: 'anthropic',
        baseModelId: 'claude-opus-5-5-high',
        preferenceKey: 'anthropic/claude-opus-5-5-high#hash-b',
      },
    ];
    const snapshot: DaemonModelHealthResponse = {
      v: 1,
      generatedAt: 1_700_000_000_000,
      windowMs: 900_000,
      activeSessionWindowMs: 300_000,
      routes: [
        {
          routeKey: 'anthropic/claude-opus-5-5-high#hash-a',
          authType: 'anthropic',
          modelId: 'claude-opus-5-5-high',
          endpointHost: 'proxy-a.example',
          source: 'local',
          status: 'unhealthy',
          errors: 4,
          requests: 4,
          activeSessions: 1,
          updatedAt: 1_700_000_000_000,
        },
        {
          routeKey: 'anthropic/claude-opus-5-5-high#hash-b',
          authType: 'anthropic',
          modelId: 'claude-opus-5-5-high',
          endpointHost: 'proxy-b.example',
          source: 'provider',
          status: 'healthy',
          outputTokensPerSec: 82,
          ttftP50Ms: 450,
          activeSessions: 2,
          updatedAt: 1_700_000_000_000,
        },
      ],
    };

    const map = mapDaemonModelHealthById(models, undefined, snapshot);
    expect(map.get('qwen-route:v1:proxy-a')).toMatchObject({
      status: 'unhealthy',
      endpointHost: 'proxy-a.example',
    });
    expect(map.get('qwen-route:v1:proxy-b')).toMatchObject({
      source: 'provider',
      status: 'healthy',
      outputTokensPerSec: 82,
      endpointHost: 'proxy-b.example',
    });
  });

  it('backfills preferenceKey from providers catalog and refuses ambiguous fallback when duplicate (authType, modelId) lack keys', () => {
    const models: DaemonModelInfo[] = [
      { id: 'deepseek-v4.1-flash-1214(openai)', label: 'DashScope DS' },
      {
        id: 'dup-a',
        label: 'Dup A',
        authType: 'openai',
        baseModelId: 'shared-id',
      },
      {
        id: 'dup-b',
        label: 'Dup B',
        authType: 'openai',
        baseModelId: 'shared-id',
      },
    ];
    const providers = {
      providers: [
        {
          authType: 'openai',
          models: [
            {
              modelId: 'deepseek-v4.1-flash-1214(openai)',
              baseModelId: 'deepseek-v4.1-flash-1214',
              preferenceKey: 'openai/deepseek-v4.1-flash-1214#dashscope',
            },
          ],
        },
      ],
    } as unknown as DaemonWorkspaceProvidersStatus;

    const snapshot: DaemonModelHealthResponse = {
      v: 1,
      generatedAt: 1_700_000_000_000,
      windowMs: 900_000,
      activeSessionWindowMs: 300_000,
      routes: [
        {
          routeKey: 'openai/deepseek-v4.1-flash-1214#dashscope',
          authType: 'openai',
          modelId: 'deepseek-v4.1-flash-1214',
          source: 'local',
          status: 'healthy',
          outputTokensPerSec: 64,
          activeSessions: 1,
          updatedAt: 1_700_000_000_000,
        },
        {
          routeKey: 'openai/shared-id#only-one',
          authType: 'openai',
          modelId: 'shared-id',
          source: 'local',
          status: 'unhealthy',
          activeSessions: 0,
          updatedAt: 1_700_000_000_000,
        },
      ],
    };

    const map = mapDaemonModelHealthById(models, providers, snapshot);
    expect(
      map.get('deepseek-v4.1-flash-1214(openai)')?.outputTokensPerSec,
    ).toBe(64);
    // Ambiguous duplicate models without preferenceKey must not inherit another route's health.
    expect(map.get('dup-a')).toBeUndefined();
    expect(map.get('dup-b')).toBeUndefined();
  });

  it('does not fall back across endpoint identity when a canonical key misses', () => {
    const models: DaemonModelInfo[] = [
      {
        id: 'm',
        label: 'M',
        authType: 'openai',
        baseModelId: 'x',
        preferenceKey: 'openai/x#hash-a',
      },
    ];
    const snapshot: DaemonModelHealthResponse = {
      v: 1,
      generatedAt: 1_700_000_000_000,
      windowMs: 900_000,
      activeSessionWindowMs: 300_000,
      routes: [
        {
          routeKey: 'openai/x#hash-b',
          authType: 'openai',
          modelId: 'x',
          endpointHost: 'proxy-b.example',
          source: 'local',
          status: 'unhealthy',
          activeSessions: 1,
          updatedAt: 0,
        },
      ],
    };
    expect(mapDaemonModelHealthById(models, undefined, snapshot).size).toBe(0);
  });

  it('accepts an unhashed fallback candidate and rejects a hashed candidate when endpointHost is unknown', () => {
    const baseModel: DaemonModelInfo = {
      id: 'm',
      label: 'M',
      authType: 'openai',
      baseModelId: 'x',
    };
    const makeSnapshot = (routeKey: string): DaemonModelHealthResponse => ({
      v: 1,
      generatedAt: 1_700_000_000_000,
      windowMs: 900_000,
      activeSessionWindowMs: 300_000,
      routes: [
        {
          routeKey,
          authType: 'openai',
          modelId: 'x',
          source: 'local',
          status: 'healthy',
          activeSessions: 1,
          updatedAt: 0,
        },
      ],
    });
    expect(
      mapDaemonModelHealthById(
        [baseModel],
        undefined,
        makeSnapshot('openai/x'),
      ).get('m'),
    ).toBeDefined();
    expect(
      mapDaemonModelHealthById(
        [baseModel],
        undefined,
        makeSnapshot('openai/x#hash-b'),
      ).get('m'),
    ).toBeUndefined();
  });
});
