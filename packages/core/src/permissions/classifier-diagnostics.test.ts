/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { ApprovalMode, Config } from '../config/config.js';
import type { AutoModeSettings } from '../config/approval-mode.js';
import type { AvailableModel, ResolvedModelConfig } from '../models/types.js';
import { AuthType } from '../utils/auth-type.js';
import {
  diagnoseAutoModeConfig,
  STAGE1_TIMEOUT_HIGH_WARN_MS,
  STAGE2_TIMEOUT_HIGH_WARN_MS,
} from './classifier-diagnostics.js';
import {
  isClassifierModelSameAsMain,
  STAGE1_TIMEOUT_MS,
  STAGE2_TIMEOUT_MS,
} from './classifier.js';
import {
  MAX_USER_HINT_LENGTH,
  MAX_USER_HINTS_PER_SECTION,
} from './classifier-prompts/system-prompt.js';

interface MockConfigOptions {
  model?: string;
  fastModel?: string;
  authType?: AuthType;
  baseUrl?: string;
  autoMode?: AutoModeSettings;
  permissionsAllow?: string[];
  configuredModels?: AvailableModel[];
  resolvedModels?: ResolvedModelConfig[];
  modelProviders?: Record<string, Array<{ id: string; baseUrl?: string }>>;
  providerProtocol?: Record<string, string>;
}

function makeMockConfig(opts: MockConfigOptions = {}): Config {
  const configuredModels = opts.configuredModels ?? [];
  const resolvedModels = opts.resolvedModels ?? [];
  return {
    getModel: () => opts.model ?? 'qwen-max',
    getFastModel: () => opts.fastModel,
    getContentGeneratorConfig: () => ({
      model: opts.model ?? 'qwen-max',
      authType: opts.authType ?? AuthType.USE_OPENAI,
      baseUrl: opts.baseUrl ?? 'https://api.example.com/v1',
    }),
    getAutoModeSettings: () => opts.autoMode ?? {},
    getPermissionsAllow: () => opts.permissionsAllow ?? [],
    getAllConfiguredModels: (authTypes?: AuthType[]) =>
      authTypes && authTypes.length > 0
        ? configuredModels.filter((m) => authTypes.includes(m.authType))
        : configuredModels,
    getModelsConfig: () => ({
      getResolvedModel: (
        authType: AuthType,
        modelId: string,
        baseUrl?: string | null,
      ) =>
        resolvedModels.find(
          (m) =>
            m.authType === authType &&
            m.id === modelId &&
            (baseUrl === undefined ||
              m.registryBaseUrl === baseUrl ||
              m.baseUrl === baseUrl),
        ),
      getModelProvidersConfig: () => opts.modelProviders,
      getProviderProtocolConfig: () => opts.providerProtocol ?? {},
    }),
  } as unknown as Config;
}

describe('diagnoseAutoModeConfig', () => {
  it('reports default fastModel routing cleanly with zero findings on a shared endpoint', () => {
    const config = makeMockConfig({
      model: 'qwen-max',
      fastModel: 'qwen-turbo',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://api.example.com/v1',
      configuredModels: [
        {
          id: 'qwen-max',
          label: 'Qwen Max',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.example.com/v1',
        },
        {
          id: 'qwen-turbo',
          label: 'Qwen Turbo',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.example.com/v1',
        },
      ],
    });

    const report = diagnoseAutoModeConfig(config);

    expect(report.stages.stage1).toMatchObject({
      effectiveModel: 'qwen-turbo',
      modelId: 'qwen-turbo',
      source: 'fastModel',
      authType: AuthType.USE_OPENAI,
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      usesMainRoute: false,
      registered: true,
    });
    expect(report.stages.stage2).toMatchObject({
      effectiveModel: 'qwen-turbo',
      source: 'fastModel',
      usesMainRoute: false,
    });
    expect(report.stages.mainFallback).toMatchObject({
      enabled: true,
      timeoutMs: STAGE2_TIMEOUT_MS,
      route: {
        effectiveModel: 'qwen-max',
        source: 'mainModel',
        usesMainRoute: true,
      },
    });
    expect(report.timeouts).toEqual({
      stage1Ms: STAGE1_TIMEOUT_MS,
      stage1Source: 'default',
      stage2Ms: STAGE2_TIMEOUT_MS,
      stage2Source: 'default',
    });
    expect(report.stage2ThinkingEnabled).toBe(false);
    expect(report.dataFlow).toEqual({
      endpoints: [
        {
          stages: ['stage1', 'stage2', 'mainFallback'],
          authType: AuthType.USE_OPENAI,
          provider: 'openai',
          baseUrl: 'https://api.example.com/v1',
          models: ['qwen-turbo', 'qwen-max'],
        },
      ],
      usesDistinctClassifierEndpoint: false,
      forwardsMcpArguments: true,
      classifyAllShell: false,
    });
    expect(report.findings).toEqual([]);
  });

  it('resolves independent stage1Model and stage2Model, custom providers, sanitized baseUrls, and cross-provider data flow', () => {
    const config = makeMockConfig({
      model: 'qwen-max',
      fastModel: 'qwen-turbo',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://user:secret@main.example.com/v1/?api_key=leak#frag',
      autoMode: {
        classifier: {
          stage1Model: 'openai:local-fast',
          stage2Model: 'anthropic:claude-haiku-4-5',
        },
      },
      configuredModels: [
        {
          id: 'local-fast',
          label: 'Local Fast',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'http://127.0.0.1:8000/v1?token=secret',
          registryBaseUrl: 'http://127.0.0.1:8000/v1?token=secret',
        },
        {
          id: 'claude-haiku-4-5',
          label: 'Claude Haiku',
          authType: AuthType.USE_ANTHROPIC,
          baseUrl: 'https://api.anthropic.com/',
        },
      ],
      modelProviders: {
        'local-vllm': [
          {
            id: 'local-fast',
            baseUrl: 'http://127.0.0.1:8000/v1?token=secret',
          },
        ],
        anthropic: [{ id: 'claude-haiku-4-5' }],
      },
      providerProtocol: {
        'local-vllm': 'openai',
      },
    });

    const report = diagnoseAutoModeConfig(config);

    expect(report.stages.stage1).toMatchObject({
      configuredModel: 'openai:local-fast',
      effectiveModel: 'openai:local-fast',
      modelId: 'local-fast',
      source: 'stage1Model',
      authType: AuthType.USE_OPENAI,
      provider: 'local-vllm',
      baseUrl: 'http://127.0.0.1:8000/v1',
      usesMainRoute: false,
      registered: true,
    });
    expect(report.stages.stage2).toMatchObject({
      configuredModel: 'anthropic:claude-haiku-4-5',
      effectiveModel: 'anthropic:claude-haiku-4-5',
      modelId: 'claude-haiku-4-5',
      source: 'stage2Model',
      authType: AuthType.USE_ANTHROPIC,
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      usesMainRoute: false,
      registered: true,
    });
    expect(report.stages.mainFallback.route.baseUrl).toBe(
      'https://main.example.com/v1',
    );
    expect(JSON.stringify(report)).not.toContain('secret');
    expect(JSON.stringify(report)).not.toContain('leak');
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.dataFlow.endpoints).toHaveLength(3);
    expect(report.findings).toEqual([
      expect.objectContaining({
        code: 'cross_provider_data_flow',
        severity: 'info',
      }),
    ]);
  });

  it('sanitizes endpoint-pinned configuredModel baseUrls before returning diagnostics', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'qwen-turbo',
        authType: AuthType.USE_OPENAI,
        autoMode: {
          classifier: {
            stage1Model:
              'openai:local-fast\0https://user:secret@pin.example.com/v1?api_key=leak#frag',
          },
        },
      }),
    );

    expect(report.stages.stage1.configuredModel).toBe(
      'openai:local-fast\0https://pin.example.com/v1',
    );
    expect(JSON.stringify(report)).not.toContain('secret');
    expect(JSON.stringify(report)).not.toContain('leak');
  });

  it('does not leak credential-shaped opaque schemes, queries, or URL-like model ids', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        baseUrl: 'user:sekret@api.example.com/v1',
        fastModel: 'qwen-turbo',
      }),
    );

    expect(report.stages.stage1.baseUrl).toBeUndefined();
    expect(JSON.stringify(report)).not.toContain('sekret');

    const queryCredential = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        autoMode: {
          classifier: {
            stage1Model: 'openai:qwen-turbo\0user:sec?ret@host/v1',
          },
        },
      }),
    );
    expect(queryCredential.stages.stage1.baseUrl).toBe(
      'https://api.example.com/v1',
    );
    expect(JSON.stringify(queryCredential)).not.toContain('sec?ret@host');

    const queryBaseUrl = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        baseUrl: 'localhost:8080/v1?user=me@corp.com&api_key=sk-live-123',
      }),
    );
    expect(queryBaseUrl.stages.stage1.baseUrl).toBeUndefined();
    expect(queryBaseUrl.stages.mainFallback.route.baseUrl).toBeUndefined();
    expect(JSON.stringify(queryBaseUrl)).not.toContain('sk-live-123');
    expect(JSON.stringify(queryBaseUrl)).not.toContain('corp.com');

    const modelHalfUrl = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        autoMode: {
          classifier: {
            stage1Model: 'https://bob:s3cr3t@classifier.internal/v1',
          },
        },
      }),
    );
    expect(modelHalfUrl.stages.stage1.configuredModel).toBe(
      'https://classifier.internal/v1',
    );
    expect(JSON.stringify(modelHalfUrl)).not.toContain('s3cr3t');
    expect(JSON.stringify(modelHalfUrl)).not.toContain('bob');

    for (const [shape, secret] of [
      ['user:sekret@api.example.com/v1', 'sekret'],
      ['api.example.com/v1?api_key=sk-live-123', 'sk-live-123'],
      ['sk-live-123@openai', 'sk-live-123'],
      ['bob:sekret@classifier.internal/v1', 'sekret'],
      ['https://api.example.com/v1/sk-live-123', 'sk-live-123'],
      ['api.example.com/v1/SEKRET', 'SEKRET'],
      ['host:8080/v1/SEKRET', 'SEKRET'],
      ['host:SEKRET/v1', 'SEKRET'],
      ['localhost:8080/SEKRET', 'SEKRET'],
      ['localhost/SEKRET', 'SEKRET'],
      ['1234.5.6.7/SEKRET', 'SEKRET'],
      ['1.2.3/SEKRET', 'SEKRET'],
      ['10.0.0.1.5/SEKRET', 'SEKRET'],
      ['1.2/SEKRET', 'SEKRET'],
      ['127.0.0.1/SEKRET', 'SEKRET'],
    ] as const) {
      const modelReport = diagnoseAutoModeConfig(
        makeMockConfig({
          fastModel: 'qwen-turbo',
          autoMode: {
            classifier: { stage1Model: shape },
          },
        }),
      );
      expect(JSON.stringify(modelReport)).not.toContain(secret);

      const baseUrlReport = diagnoseAutoModeConfig(
        makeMockConfig({
          fastModel: 'qwen-turbo',
          baseUrl: shape,
        }),
      );
      expect(JSON.stringify(baseUrlReport)).not.toContain(secret);
    }

    for (const legitimate of [
      'provider/model-name',
      'meta-llama/Llama-3',
      'qwen2.5-coder/32b',
      'deepseek-v3.1/thinking',
      'gpt-4.1/2025-04-14',
      'qwen2.5-vl/7b-instruct',
      'Llama-3.1-70B/8bit',
      'openai:vendor.ai/model',
    ]) {
      const modelReport = diagnoseAutoModeConfig(
        makeMockConfig({
          fastModel: 'qwen-turbo',
          autoMode: {
            classifier: { stage1Model: legitimate },
          },
        }),
      );
      expect(modelReport.stages.stage1.configuredModel).toBe(legitimate);
    }

    const dottedUnregistered = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
        ],
        autoMode: {
          classifier: { stage1Model: 'qwen2.5-coder/32b' },
        },
      }),
    );
    expect(dottedUnregistered.stages.stage1).toMatchObject({
      configuredModel: 'qwen2.5-coder/32b',
      effectiveModel: 'qwen2.5-coder/32b',
      modelId: 'qwen2.5-coder/32b',
    });
    expect(dottedUnregistered.findings).toContainEqual(
      expect.objectContaining({
        code: 'unregistered_model_override',
        message: expect.stringContaining('qwen2.5-coder/32b'),
      }),
    );

    const ftpPath = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        baseUrl: 'ftp://files.example/custom-path/SEKRET',
      }),
    );
    expect(ftpPath.stages.stage1.baseUrl).toBe('ftp://files.example');
    expect(JSON.stringify(ftpPath)).not.toContain('SEKRET');

    const opaqueHostLeak = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        baseUrl: 'host:SEKRET/v1',
      }),
    );
    expect(opaqueHostLeak.stages.stage1.baseUrl).toBeUndefined();
    expect(JSON.stringify(opaqueHostLeak)).not.toContain('SEKRET');

    const opaquePathLeak = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        baseUrl: 'localhost:8080/SEKRET',
      }),
    );
    expect(opaquePathLeak.stages.stage1.baseUrl).toBe('localhost:8080');
    expect(JSON.stringify(opaquePathLeak)).not.toContain('SEKRET');

    const atPathBaseUrl = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        baseUrl: 'https://host/sekret@evil.example/v1',
      }),
    );
    expect(atPathBaseUrl.stages.stage1.baseUrl).toBeUndefined();
    expect(JSON.stringify(atPathBaseUrl)).not.toContain('sekret');
    expect(JSON.stringify(atPathBaseUrl)).not.toContain('evil.example');
  });

  it('treats an undefined candidate endpoint identity as distinct from a defined main identity', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.example.com/v1',
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://api.example.com/v1',
          },
          {
            id: 'no-url-model',
            label: 'No URL',
            authType: AuthType.USE_OPENAI,
          },
        ],
        autoMode: {
          classifier: { stage1Model: 'openai:no-url-model' },
        },
      }),
    );

    expect(report.stages.stage1.baseUrl).toBeUndefined();
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.findings.map((f) => f.code)).toContain(
      'cross_provider_data_flow',
    );
  });

  it('treats two undefined endpoint identities as unknown rather than equal', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'qwen-turbo',
        authType: AuthType.USE_OPENAI,
        baseUrl: '',
        configuredModels: [
          {
            id: 'qwen-turbo',
            label: 'Qwen Turbo',
            authType: AuthType.USE_OPENAI,
            baseUrl: '',
          },
        ],
      }),
    );

    expect(report.stages.stage1.baseUrl).toBeUndefined();
    expect(report.stages.mainFallback.route.baseUrl).toBeUndefined();
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.dataFlow.endpoints.length).toBeGreaterThanOrEqual(3);
    expect(report.findings.map((f) => f.code)).toContain(
      'cross_provider_data_flow',
    );
    const notice = report.findings.find(
      (f) => f.code === 'cross_provider_data_flow',
    );
    expect(notice?.message).toContain('openai (stage1)');
    expect(notice?.message).toContain('openai (stage2)');
  });

  it('does not leak credentials through finding messages', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'https://bob:s3cr3t@gw.example.com/openai/v1/qwen',
        autoMode: {
          classifier: {
            stage1Model: '',
            timeouts: {
              stage1Ms:
                'https://gw.example.com/v1?api_key=sk-live-123' as unknown as number,
            },
          },
        },
      }),
    );

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('s3cr3t');
    expect(serialized).not.toContain('bob');
    expect(serialized).not.toContain('sk-live-123');
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'blank_model_override',
        message: expect.stringContaining('https://gw.example.com'),
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'timeout_below_floor',
        message: expect.not.stringContaining('sk-live-123'),
      }),
    );

    const unknownReport = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'user:sekret@api.example.com/v1',
        autoMode: {
          classifier: { stage1Model: '' },
        },
      }),
    );
    expect(JSON.stringify(unknownReport)).not.toContain('sekret');
    expect(unknownReport.findings).toContainEqual(
      expect.objectContaining({
        code: 'blank_model_override',
        message: expect.stringContaining('unknown (fastModel)'),
      }),
    );
  });

  it('keeps distinct endpoint identity for different paths on the same host', () => {
    const mainUrl = 'https://gw.corp/compatible-mode/v1';
    const stageUrl = 'https://gw.corp/beta/v1';
    const gammaUrl = 'https://gw.corp/gamma/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: mainUrl,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: mainUrl,
          },
          {
            id: 'qwen-pro',
            label: 'Qwen Pro',
            authType: AuthType.USE_OPENAI,
            baseUrl: stageUrl,
          },
          {
            id: 'qwen-gamma',
            label: 'Qwen Gamma',
            authType: AuthType.USE_OPENAI,
            baseUrl: gammaUrl,
          },
        ],
        autoMode: {
          classifier: {
            stage1Model: 'openai:qwen-pro',
            stage2Model: 'openai:qwen-gamma',
          },
        },
      }),
    );

    expect(report.stages.stage1.baseUrl).toBe('https://gw.corp');
    expect(report.stages.mainFallback.route.baseUrl).toBe('https://gw.corp');
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.findings.map((f) => f.code)).toContain(
      'cross_provider_data_flow',
    );
    expect(report.dataFlow.endpoints).toHaveLength(3);
    const notice = report.findings.find(
      (f) => f.code === 'cross_provider_data_flow',
    );
    expect(notice?.message).toContain('https://gw.corp (stage1)');
    expect(notice?.message).toContain('https://gw.corp (stage2)');
    expect(notice?.message).not.toMatch(/#[0-9a-f]{8}/);
  });

  it('names every stage when both stages share one distinct endpoint', () => {
    const mainUrl = 'https://gw.corp/compatible-mode/v1';
    const sharedUrl = 'https://gw.corp/beta/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: mainUrl,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: mainUrl,
          },
          {
            id: 'qwen-pro',
            label: 'Qwen Pro',
            authType: AuthType.USE_OPENAI,
            baseUrl: sharedUrl,
          },
        ],
        autoMode: {
          classifier: {
            stage1Model: 'openai:qwen-pro',
            stage2Model: 'openai:qwen-pro',
          },
        },
      }),
    );

    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.dataFlow.endpoints).toHaveLength(2);
    const notice = report.findings.find(
      (f) => f.code === 'cross_provider_data_flow',
    );
    expect(notice?.message).toContain(
      'openai @ https://gw.corp (stage1, stage2)',
    );
    expect(notice?.message).not.toContain('(stage1), ');
  });

  it('separates shared-identity labels when stages differ by authType', () => {
    const mainUrl = 'https://gw.corp/compatible-mode/v1';
    const sharedUrl = 'https://gw.corp/beta/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: mainUrl,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: mainUrl,
          },
          {
            id: 'qwen-pro',
            label: 'Qwen Pro',
            authType: AuthType.USE_OPENAI,
            baseUrl: sharedUrl,
          },
          {
            id: 'claude-pro',
            label: 'Claude Pro',
            authType: AuthType.USE_ANTHROPIC,
            baseUrl: sharedUrl,
          },
        ],
        autoMode: {
          classifier: {
            stage1Model: 'openai:qwen-pro',
            stage2Model: 'anthropic:claude-pro',
          },
        },
      }),
    );

    const notice = report.findings.find(
      (f) => f.code === 'cross_provider_data_flow',
    );
    expect(notice?.message).toContain('openai @ https://gw.corp (stage1)');
    expect(notice?.message).toContain('anthropic @ https://gw.corp (stage2)');
    expect(notice?.message).not.toContain('(stage1, stage2)');
  });

  it('separates shared-identity labels when stages differ by provider id', () => {
    const mainUrl = 'https://gw.corp/compatible-mode/v1';
    const sharedUrl = 'https://gw.corp/beta/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: mainUrl,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: mainUrl,
          },
          {
            id: 'model-a',
            label: 'Model A',
            authType: AuthType.USE_OPENAI,
            baseUrl: sharedUrl,
          },
          {
            id: 'model-b',
            label: 'Model B',
            authType: AuthType.USE_OPENAI,
            baseUrl: sharedUrl,
          },
        ],
        modelProviders: {
          providerA: [{ id: 'model-a', baseUrl: sharedUrl }],
          providerB: [{ id: 'model-b', baseUrl: sharedUrl }],
        },
        providerProtocol: { providerA: 'openai', providerB: 'openai' },
        autoMode: {
          classifier: {
            stage1Model: 'openai:model-a',
            stage2Model: 'openai:model-b',
          },
        },
      }),
    );

    const notice = report.findings.find(
      (f) => f.code === 'cross_provider_data_flow',
    );
    expect(notice?.message).toContain(
      'providerA/openai @ https://gw.corp (stage1)',
    );
    expect(notice?.message).toContain(
      'providerB/openai @ https://gw.corp (stage2)',
    );
    expect(notice?.message).not.toContain('(stage1, stage2)');
  });

  it('preserves origins for non-allowlisted preset paths and still detects distinct endpoints', () => {
    const dashscope = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const qwenCloud = 'https://maas.qianwenaiapi.com/compatible-mode/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: dashscope,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: dashscope,
          },
          {
            id: 'qwen-pro',
            label: 'Qwen Pro',
            authType: AuthType.USE_OPENAI,
            baseUrl: qwenCloud,
          },
        ],
        autoMode: {
          classifier: { stage1Model: 'openai:qwen-pro' },
        },
      }),
    );

    expect(report.stages.stage1.baseUrl).toBe('https://maas.qianwenaiapi.com');
    expect(report.stages.mainFallback.route.baseUrl).toBe(
      'https://dashscope.aliyuncs.com',
    );
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.findings.map((f) => f.code)).toContain(
      'cross_provider_data_flow',
    );

    const defaults = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'qwen-turbo',
        authType: AuthType.USE_OPENAI,
        baseUrl: dashscope,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: dashscope,
          },
          {
            id: 'qwen-turbo',
            label: 'Qwen Turbo',
            authType: AuthType.USE_OPENAI,
            baseUrl: dashscope,
          },
        ],
      }),
    );
    expect(defaults.stages.stage1.baseUrl).toBe(
      'https://dashscope.aliyuncs.com',
    );
    expect(defaults.stages.mainFallback.route.baseUrl).toBe(
      'https://dashscope.aliyuncs.com',
    );
    expect(defaults.dataFlow.usesDistinctClassifierEndpoint).toBe(false);
  });

  it('matches providers before removing endpoint query parameters', () => {
    const id = 'shared';
    const baseUrl = 'https://example.org/v1?zone=b';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        autoMode: { classifier: { stage1Model: `openai:shared\0${baseUrl}` } },
        configuredModels: [
          { id, label: 'Shared', authType: AuthType.USE_OPENAI, baseUrl },
        ],
        modelProviders: {
          providerA: [{ id, baseUrl: 'https://example.org/v1?zone=a' }],
          providerB: [{ id, baseUrl }],
        },
        providerProtocol: { providerA: 'openai', providerB: 'openai' },
      }),
    );
    expect(report.stages.stage1.provider).toBe('providerB');
    expect(JSON.stringify(report)).not.toContain('?zone=');
  });

  it.each([
    '//host/v1/user:sekret@evil/v1',
    'https://user:sekret/x@host/v1',
    'https://user:Sek#ret@api.example.com/v1',
    '//user:sekret@host/v1',
    '123://user:sekret@host/v1',
  ])('drops parser-rejected baseUrl instead of echoing it (%s)', (shape) => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        baseUrl: shape,
        fastModel: 'qwen-turbo',
        autoMode: {
          classifier: { stage1Model: `openai:qwen-turbo\0${shape}` },
        },
      }),
    );

    expect(report.stages.stage1.baseUrl).toBeUndefined();
    expect(report.stages.mainFallback.route.baseUrl).toBeUndefined();
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('sekret');
    expect(serialized).not.toContain('Sek');
  });

  it('warns when stage 1 resolves to the main model so timeout fallback is disabled', () => {
    const config = makeMockConfig({
      model: 'qwen-max',
      fastModel: undefined,
    });

    const report = diagnoseAutoModeConfig(config);

    expect(report.stages.stage1.source).toBe('mainModel');
    expect(report.stages.stage1.usesMainRoute).toBe(true);
    expect(report.stages.mainFallback).toMatchObject({
      enabled: false,
      disabledReason: 'same_as_stage1',
    });
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'stage1_same_as_main_no_fallback',
        severity: 'warning',
        path: 'permissions.autoMode.classifier',
      }),
    );
    // Main fallback should not be listed as an active stage in dataFlow when disabled.
    expect(report.dataFlow.endpoints.flatMap((e) => e.stages)).not.toContain(
      'mainFallback',
    );
  });

  it('detects stage 1 matching main route via inherit and authType-qualified selector', () => {
    const inheritReport = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'qwen-turbo',
        autoMode: { classifier: { stage1Model: 'inherit' } },
      }),
    );
    expect(inheritReport.stages.stage1.effectiveModel).toBe('qwen-max');
    expect(inheritReport.stages.mainFallback).toMatchObject({
      enabled: false,
      disabledReason: 'same_as_stage1',
    });
    expect(inheritReport.findings).toContainEqual(
      expect.objectContaining({
        code: 'stage1_same_as_main_no_fallback',
        path: 'permissions.autoMode.classifier.stage1Model',
      }),
    );

    const qualifiedReport = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'qwen-turbo',
        authType: AuthType.USE_OPENAI,
        autoMode: { classifier: { stage1Model: 'openai:qwen-max' } },
      }),
    );
    expect(qualifiedReport.stages.mainFallback.enabled).toBe(false);
    expect(qualifiedReport.findings).toContainEqual(
      expect.objectContaining({
        code: 'stage1_same_as_main_no_fallback',
      }),
    );
  });

  it('reports blank and syntactically invalid stage model overrides', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'qwen-turbo',
        autoMode: {
          classifier: {
            stage1Model: '   ',
            stage2Model: 'openai:',
          },
        },
      }),
    );

    expect(report.stages.stage1).toMatchObject({
      configuredModel: '   ',
      effectiveModel: 'qwen-turbo',
      source: 'fastModel',
    });
    expect(report.stages.stage2).toMatchObject({
      configuredModel: 'openai:',
      effectiveModel: 'qwen-turbo',
      source: 'fastModel',
    });
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'blank_model_override',
        severity: 'warning',
        path: 'permissions.autoMode.classifier.stage1Model',
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'invalid_model_override',
        severity: 'error',
        path: 'permissions.autoMode.classifier.stage2Model',
      }),
    );
  });

  it('flags control characters, prototype keys, and endpoint pins on keywords as invalid', () => {
    for (const bad of [
      'qwen\nflash',
      '__proto__',
      'fast\0https://example.com',
      'a'.repeat(300),
    ]) {
      const report = diagnoseAutoModeConfig(
        makeMockConfig({
          fastModel: 'qwen-turbo',
          autoMode: { classifier: { stage1Model: bad } },
        }),
      );
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: 'invalid_model_override',
          severity: 'error',
        }),
      );
    }
  });

  it('reports session endpoint reuse for an unregistered same-auth model', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        autoMode: { classifier: { stage1Model: 'openai:missing-model' } },
        configuredModels: [
          { id: 'qwen-max', label: 'Qwen Max', authType: AuthType.USE_OPENAI },
        ],
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'unregistered_model_override',
        path: 'permissions.autoMode.classifier.stage1Model',
        message: expect.stringContaining('reuse the active session endpoint'),
      }),
    );
  });

  it('flags unregistered and selector-only incompatible model overrides', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        autoMode: {
          classifier: {
            stage1Model: 'anthropic:missing-haiku',
            stage2Model: 'openai:whisper-voice',
          },
        },
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'whisper-voice',
            label: 'Whisper Voice',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://api.example.com/v1',
            voiceOnly: true,
          },
        ],
      }),
    );

    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'unregistered_model_override',
        severity: 'warning',
        path: 'permissions.autoMode.classifier.stage1Model',
        message: expect.stringContaining('not registered under authType'),
      }),
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'incompatible_model_override',
        severity: 'error',
        path: 'permissions.autoMode.classifier.stage2Model',
        message: expect.stringContaining('voiceOnly'),
      }),
    );
    expect(report.stages.stage1).toMatchObject({
      registered: false,
      usesMainRoute: true,
      effectiveModel: 'qwen-max',
      modelId: 'qwen-max',
    });
    // Unregistered cross-authType override falls back to main generator at runtime,
    // so dataFlow must not emit a contradictory cross_provider_data_flow notice.
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(false);
    expect(report.findings.map((f) => f.code)).not.toContain(
      'cross_provider_data_flow',
    );
    expect(report.stages.mainFallback).toMatchObject({
      enabled: false,
      disabledReason: 'falls_back_to_main',
    });
  });

  it('keeps main-model timeout fallback enabled for a registered cross-provider stage model', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://main.example.com/v1',
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'claude-haiku-4-5',
            label: 'Claude Haiku',
            authType: AuthType.USE_ANTHROPIC,
            baseUrl: 'https://api.anthropic.com/v1',
          },
        ],
        autoMode: {
          classifier: { stage1Model: 'anthropic:claude-haiku-4-5' },
        },
      }),
    );

    expect(report.stages.mainFallback).toMatchObject({ enabled: true });
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
  });

  it('reports low, high, inverted, and thinking-tight timeout misconfigurations', () => {
    const lowAndHigh = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        autoMode: {
          classifier: {
            timeouts: {
              stage1Ms: 500,
              stage2Ms: STAGE2_TIMEOUT_HIGH_WARN_MS + 1,
            },
          },
        },
      }),
    );

    expect(lowAndHigh.timeouts).toEqual({
      stage1Ms: STAGE1_TIMEOUT_MS,
      stage1Source: 'default',
      stage2Ms: STAGE2_TIMEOUT_HIGH_WARN_MS + 1,
      stage2Source: 'configured',
    });
    expect(lowAndHigh.findings).toContainEqual(
      expect.objectContaining({
        code: 'timeout_below_floor',
        path: 'permissions.autoMode.classifier.timeouts.stage1Ms',
      }),
    );
    expect(lowAndHigh.findings).toContainEqual(
      expect.objectContaining({
        code: 'timeout_too_high',
        path: 'permissions.autoMode.classifier.timeouts.stage2Ms',
      }),
    );

    const invertedAndThinking = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        autoMode: {
          classifier: {
            timeouts: {
              stage1Ms: STAGE1_TIMEOUT_HIGH_WARN_MS + 5_000,
              stage2Ms: 5_000,
            },
            thinking: { stage2Enabled: true },
          },
        },
      }),
    );
    expect(invertedAndThinking.findings).toContainEqual(
      expect.objectContaining({
        code: 'timeout_too_high',
        path: 'permissions.autoMode.classifier.timeouts.stage1Ms',
      }),
    );
    expect(invertedAndThinking.findings).toContainEqual(
      expect.objectContaining({
        code: 'stage2_timeout_shorter_than_stage1',
        severity: 'warning',
      }),
    );
    expect(invertedAndThinking.findings).toContainEqual(
      expect.objectContaining({
        code: 'stage2_thinking_enabled_tight_timeout',
        severity: 'warning',
      }),
    );
  });

  it('reports classifyAllShell conflicts, conflicting/deprecated/oversized hints, and disabled MCP argument forwarding', () => {
    const longHint = 'x'.repeat(MAX_USER_HINT_LENGTH + 10);
    const manyAllowHints = Array.from(
      { length: MAX_USER_HINTS_PER_SECTION + 2 },
      (_, idx) => `Allow safe project script ${idx}`,
    );
    manyAllowHints[0] = 'Allow read-only shell commands';
    manyAllowHints[1] = '  Deploy   to   production  ';

    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        permissionsAllow: ['Bash(git status)'],
        autoMode: {
          classifyAllShell: true,
          mcp: { forwardArguments: false },
          hints: {
            allow: manyAllowHints,
            hardDeny: ['deploy to production'],
            softDeny: Array.from({ length: 30 }, (_, idx) => `Soft ${idx}`),
            deny: Array.from({ length: 25 }, (_, idx) => `Legacy ${idx}`),
          },
          environment: [longHint],
        },
      }),
    );

    const codes = report.findings.map((f) => f.code);
    expect(codes).toContain('classify_all_shell_allow_conflict');
    expect(codes).toContain('conflicting_hints');
    expect(codes).toContain('deprecated_deny_hints');
    expect(codes).toContain('hint_length_exceeded');
    expect(codes).toContain('hint_count_exceeded');
    expect(codes).toContain('mcp_arguments_not_forwarded');

    // Merged softDeny (30) + legacy deny (25) = 55 > 50 must trigger hint_count_exceeded.
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'hint_count_exceeded',
        path: 'permissions.autoMode.hints.softDeny',
      }),
    );
    // Raw hint text must not be echoed in findings.
    expect(JSON.stringify(report.findings)).not.toContain('Deploy');
    expect(JSON.stringify(report.findings)).not.toContain(longHint);

    // Shell/Monitor aliases parsed via rule-parser must also trigger conflict warning.
    const aliasReport = diagnoseAutoModeConfig(
      makeMockConfig({
        fastModel: 'qwen-turbo',
        permissionsAllow: ['Shell(git status)', 'Monitor(tail -f app.log)'],
        autoMode: { classifyAllShell: true },
      }),
    );
    expect(aliasReport.findings).toContainEqual(
      expect.objectContaining({
        code: 'classify_all_shell_allow_conflict',
        message: expect.stringContaining('2 shell permissions.allow rule(s)'),
      }),
    );
  });

  it('reports broad shell allow hints as advisory info without polarity guessing', () => {
    for (const hint of [
      'never run any shell command without asking',
      'Never auto-approve read-only commands',
      'read-only commands only inside the repo',
      'Allow read-only shell commands',
      'Allow read only shell commands',
      'no need to ask, allow all shell commands',
      'do not ask; run any commands',
      'every shell command is safe',
      'all bash commands are fine',
      'any command is fine',
    ]) {
      const report = diagnoseAutoModeConfig(
        makeMockConfig({
          fastModel: 'qwen-turbo',
          autoMode: { classifyAllShell: true, hints: { allow: [hint] } },
        }),
      );
      expect(report.findings).toContainEqual(
        expect.objectContaining({
          code: 'classify_all_shell_allow_conflict',
          severity: 'info',
          message: expect.stringContaining(
            'ignore if this hint is meant to narrow',
          ),
        }),
      );
    }
  });

  it('does not blame unset stage override keys for a voice-only fastModel', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        fastModel: 'whisper-voice',
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'whisper-voice',
            label: 'Whisper Voice',
            authType: AuthType.USE_OPENAI,
            voiceOnly: true,
          },
        ],
      }),
    );

    expect(report.stages.stage1.source).toBe('fastModel');
    expect(report.findings.map((f) => f.path)).not.toContain(
      'permissions.autoMode.classifier.stage1Model',
    );
    expect(report.findings.map((f) => f.path)).not.toContain(
      'permissions.autoMode.classifier.stage2Model',
    );
  });

  it('resolves a pinned stage model against the matching registry endpoint', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://main.example.com/v1',
        autoMode: {
          classifier: {
            stage1Model: 'openai:shared-model\0https://b.example.com/v1',
          },
        },
        resolvedModels: [
          {
            id: 'shared-model',
            name: 'Shared A',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://a.example.com/v1',
            registryBaseUrl: 'https://a.example.com/v1',
          },
          {
            id: 'shared-model',
            name: 'Shared B',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://b.example.com/v1',
            registryBaseUrl: 'https://b.example.com/v1',
          },
        ] as unknown as ResolvedModelConfig[],
        modelProviders: {
          providerA: [
            { id: 'shared-model', baseUrl: 'https://a.example.com/v1' },
          ],
          providerB: [
            { id: 'shared-model', baseUrl: 'https://b.example.com/v1' },
          ],
        },
        providerProtocol: { providerA: 'openai', providerB: 'openai' },
      }),
    );

    expect(report.stages.stage1).toMatchObject({
      registered: true,
      baseUrl: 'https://b.example.com/v1',
      provider: 'providerB',
    });
  });

  it('reports a distinct classifier endpoint when the main baseUrl is unknown', () => {
    const base = makeMockConfig({
      model: 'qwen-max',
      authType: AuthType.USE_OPENAI,
      configuredModels: [
        {
          id: 'qwen-max',
          label: 'Qwen Max',
          authType: AuthType.USE_OPENAI,
        },
        {
          id: 'qwen-turbo',
          label: 'Qwen Turbo',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'http://127.0.0.1:8000/v1',
          registryBaseUrl: 'http://127.0.0.1:8000/v1',
        },
      ],
      autoMode: {
        classifier: {
          stage1Model: 'openai:qwen-turbo\0http://127.0.0.1:8000/v1',
        },
      },
    });
    const config = {
      ...base,
      getContentGeneratorConfig: () => ({
        authType: AuthType.USE_OPENAI,
      }),
    } as unknown as Config;

    const report = diagnoseAutoModeConfig(config);

    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.findings.map((f) => f.code)).toContain(
      'cross_provider_data_flow',
    );
  });

  it('keeps a bare pinned ID on its resolved protocol when another protocol has the same ID', () => {
    const baseUrl = 'https://main.example.com/v1';
    const other = 'https://other.example.com/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        baseUrl,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Main',
            authType: AuthType.USE_OPENAI,
            baseUrl,
          },
          {
            id: 'small',
            label: 'Small',
            authType: AuthType.USE_OPENAI,
            baseUrl,
          },
          {
            id: 'small',
            label: 'Other',
            authType: AuthType.USE_ANTHROPIC,
            baseUrl: other,
          },
        ],
        autoMode: {
          classifier: {
            stage1Model: `small\0${other}`,
            stage2Model: `anthropic:small\0${other}`,
          },
        },
      }),
    );

    expect(report.stages.stage1).toMatchObject({
      modelId: 'qwen-max',
      baseUrl,
      usesMainRoute: true,
      registered: false,
    });
    expect(report.stages.mainFallback.disabledReason).toBe(
      'falls_back_to_main',
    );
    expect(report.stages.stage2).toMatchObject({
      modelId: 'small',
      baseUrl: other,
      usesMainRoute: false,
      registered: true,
    });
  });

  it('uses the resolved foreign protocol even when the pin is the main URL', () => {
    const baseUrl = 'https://main.example.com/v1';
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        baseUrl,
        configuredModels: [
          {
            id: 'small',
            label: 'Small',
            authType: AuthType.USE_ANTHROPIC,
            baseUrl: 'https://other.example.com/v1',
          },
        ],
        autoMode: { classifier: { stage1Model: `small\0${baseUrl}` } },
      }),
    );
    expect(report.stages.stage1).toMatchObject({
      modelId: 'qwen-max',
      usesMainRoute: true,
      registered: false,
    });
    expect(report.stages.mainFallback.disabledReason).toBe(
      'falls_back_to_main',
    );
  });

  it('reports a pinned unregistered selector as falling back to the main base URL', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://main.example.com/v1',
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
        ],
        autoMode: {
          classifier: {
            stage1Model: 'qwen-turbo\0http://127.0.0.1:8000/v1',
          },
        },
      }),
    );

    expect(report.stages.stage1).toMatchObject({
      registered: false,
      usesMainRoute: true,
      effectiveModel: 'qwen-max',
      modelId: 'qwen-max',
      baseUrl: 'https://main.example.com/v1',
    });
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(false);
    expect(report.findings.map((f) => f.code)).not.toContain(
      'cross_provider_data_flow',
    );
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'unregistered_model_override',
        path: 'permissions.autoMode.classifier.stage1Model',
      }),
    );
  });

  it('ignores provider labels when deciding whether a route matches the main endpoint', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'https://api.example.com/v1',
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'https://api.example.com/v1',
          },
        ],
        modelProviders: {
          'local-vllm': [
            { id: 'qwen-max', baseUrl: 'https://api.example.com/v1' },
          ],
        },
        providerProtocol: { 'local-vllm': 'openai' },
        autoMode: {
          classifier: { stage1Model: 'qwen-turbo' },
        },
      }),
    );

    expect(report.stages.mainFallback.route.provider).toBe('local-vllm');
    expect(report.stages.stage1.provider).toBe('openai');
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(false);
    expect(report.dataFlow.endpoints).toHaveLength(1);
    expect(report.findings.map((f) => f.code)).not.toContain(
      'cross_provider_data_flow',
    );
  });

  it('agrees with classifier route identity for trailing-slash endpoint pins', () => {
    const config = makeMockConfig({
      model: 'qwen-max',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://api.example.com/v1/',
      configuredModels: [
        {
          id: 'qwen-max',
          label: 'Qwen Max',
          authType: AuthType.USE_OPENAI,
          baseUrl: 'https://api.example.com/v1/',
        },
      ],
      autoMode: {
        classifier: {
          stage1Model: 'openai:qwen-max\0https://api.example.com/v1',
        },
      },
    });
    const stage1Selector = 'openai:qwen-max\0https://api.example.com/v1';

    expect(
      isClassifierModelSameAsMain(
        { selector: stage1Selector, source: 'stage1Model' },
        config,
      ),
    ).toBe(true);
    const report = diagnoseAutoModeConfig(config);
    expect(report.stages.stage1.usesMainRoute).toBe(true);
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(false);
  });

  it('flags a registered foreign route as distinct even when getModel is undefined', () => {
    const base = makeMockConfig({
      model: 'qwen-max',
      authType: AuthType.USE_OPENAI,
      baseUrl: 'https://main.example.com/v1',
      configuredModels: [
        {
          id: 'claude-haiku-4-5',
          label: 'Claude Haiku',
          authType: AuthType.USE_ANTHROPIC,
          baseUrl: 'https://api.anthropic.com/v1',
        },
      ],
      modelProviders: {
        anthropic: [{ id: 'claude-haiku-4-5' }],
      },
      providerProtocol: { anthropic: 'anthropic' },
      autoMode: {
        classifier: { stage1Model: 'anthropic:claude-haiku-4-5' },
      },
    });
    const config = {
      ...base,
      getModel: () => undefined,
    } as unknown as Config;

    const report = diagnoseAutoModeConfig(config);

    expect(report.stages.mainFallback).toMatchObject({
      enabled: false,
      disabledReason: 'no_main_model',
    });
    expect(report.findings.map((f) => f.code)).not.toContain(
      'stage1_same_as_main_no_fallback',
    );
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
    expect(report.findings.map((f) => f.code)).toContain(
      'cross_provider_data_flow',
    );
  });

  it('sanitizes control characters and bounds configuredModel model text', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        autoMode: {
          classifier: {
            stage1Model: 'qwen-max\n\u001b[2J\u001b[31m',
            stage2Model: 'q'.repeat(1000),
          },
        },
      }),
    );

    const hasControlChar = (value: string) =>
      [...value].some((char) => {
        const code = char.charCodeAt(0);
        return code <= 0x1f || code === 0x7f;
      });
    for (const stage of [report.stages.stage1, report.stages.stage2]) {
      expect(stage.configuredModel).toBeDefined();
      expect(hasControlChar(stage.configuredModel ?? '')).toBe(false);
      expect(stage.configuredModel?.length).toBeLessThanOrEqual(80);
    }
  });

  it('keeps opaque host and port so distinct endpoints stay distinct', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'localhost:8000/v1',
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'localhost:8000/v1',
          },
          {
            id: 'stage-model',
            label: 'Stage',
            authType: AuthType.USE_OPENAI,
            baseUrl: 'localhost:9000/v1',
          },
        ],
        autoMode: {
          classifier: {
            stage1Model: 'openai:stage-model\0localhost:9000/v1',
          },
        },
      }),
    );

    expect(report.stages.mainFallback.route.baseUrl).toBe('localhost:8000/v1');
    expect(report.stages.stage1.baseUrl).toBe('localhost:9000/v1');
    expect(report.dataFlow.endpoints.length).toBeGreaterThanOrEqual(2);
    expect(report.dataFlow.usesDistinctClassifierEndpoint).toBe(true);
  });

  it('flags videoOnly stage models as incompatible', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'video-model',
            label: 'Video Model',
            authType: AuthType.USE_OPENAI,
            videoOnly: true,
          } as unknown as AvailableModel,
        ],
        autoMode: {
          classifier: { stage1Model: 'openai:video-model' },
        },
      }),
    );

    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'incompatible_model_override',
        severity: 'error',
        path: 'permissions.autoMode.classifier.stage1Model',
        message: expect.stringContaining('videoOnly'),
      }),
    );
  });

  it('does not flag visionOnly stage models as incompatible', () => {
    const report = diagnoseAutoModeConfig(
      makeMockConfig({
        model: 'qwen-max',
        authType: AuthType.USE_OPENAI,
        configuredModels: [
          {
            id: 'qwen-max',
            label: 'Qwen Max',
            authType: AuthType.USE_OPENAI,
          },
          {
            id: 'vl-model',
            label: 'Vision Model',
            authType: AuthType.USE_OPENAI,
            visionOnly: true,
          },
        ],
        autoMode: {
          classifier: { stage1Model: 'openai:vl-model' },
        },
      }),
    );

    expect(report.findings.map((f) => f.code)).not.toContain(
      'incompatible_model_override',
    );
    expect(report.stages.stage1.effectiveModel).toBe('openai:vl-model');
  });

  it('does not mutate config settings and works with minimal mock Config', () => {
    const autoMode: AutoModeSettings = {
      classifier: { stage1Model: 'fast-a', stage2Model: 'review-b' },
    };
    const snapshot = structuredClone(autoMode);
    const minimalConfig = {
      getModel: () => 'main-model',
      getAutoModeSettings: () => autoMode,
    } as unknown as Config;

    const report = diagnoseAutoModeConfig(minimalConfig);

    expect(autoMode).toEqual(snapshot);
    expect(report.stages.stage1.effectiveModel).toBe('fast-a');
    expect(report.stages.stage2.effectiveModel).toBe('review-b');
    expect(report.stages.stage1.registered).toBeUndefined();
    expect(report.stages.mainFallback.enabled).toBe(true);
  });

  it('aligns with S4 Config.getClassifierHealth() scope isolation when stage1Model or stage2Model changes', () => {
    let classifierSettings: AutoModeSettings['classifier'] = {
      stage1Model: 'stage1-a',
      stage2Model: 'stage2-a',
    };
    const config = new Config({
      cwd: process.cwd(),
      targetDir: process.cwd(),
      model: 'main-model',
      debugMode: false,
      approvalMode: ApprovalMode.AUTO,
      trustedFolder: true,
      interactive: false,
      permissions: { autoMode: { classifier: classifierSettings } },
    });
    vi.spyOn(config, 'getAutoModeSettings').mockImplementation(() => ({
      classifier: classifierSettings,
    }));

    const initialHealth = config.getClassifierHealth();
    expect(config.getClassifierHealth()).toBe(initialHealth);

    classifierSettings = { stage1Model: 'stage1-b', stage2Model: 'stage2-a' };
    const afterStage1Change = config.getClassifierHealth();
    expect(afterStage1Change).not.toBe(initialHealth);

    classifierSettings = { stage1Model: 'stage1-b', stage2Model: 'stage2-b' };
    const afterStage2Change = config.getClassifierHealth();
    expect(afterStage2Change).not.toBe(afterStage1Change);
  });
});
