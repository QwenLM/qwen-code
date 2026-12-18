/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import {
  computeModelDeleteImpact,
  type ModelDeleteImpactEntry,
} from './model-delete-impact';

function makeSetting(
  key: string,
  values: DaemonSettingDescriptor['values'],
): DaemonSettingDescriptor {
  return {
    key,
    type: 'string',
    label: key,
    category: 'Model',
    requiresRestart: false,
    default: '',
    values,
  };
}

function makeEntry(
  overrides: Partial<ModelDeleteImpactEntry> & {
    rowKey: string;
    modelId: string;
  },
): ModelDeleteImpactEntry {
  return {
    authType: 'openai',
    ...overrides,
  };
}

describe('computeModelDeleteImpact', () => {
  it('surfaces owning scope and active model status while respecting same-route chat survivors', () => {
    const primary = makeEntry({
      rowKey: 'openai:gpt-4o:https://api.openai.com/v1',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      isCurrent: true,
      configuration: {
        key: 'cfg-1',
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
        scope: 'workspace',
        purpose: 'chat',
      },
    });
    expect(computeModelDeleteImpact(primary, [primary], [])).toEqual({
      scope: 'workspace',
      clearsActiveModel: true,
      affectedReferences: [],
    });

    // A runtime-only row or a non-chat row on the same route does NOT keep the
    // active selection alive.
    const runtimeCopy = makeEntry({
      rowKey: 'runtime:gpt-4o',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      isRuntime: true,
    });
    const imageSameRoute = makeEntry({
      rowKey: 'img:gpt-4o',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      configuration: {
        key: 'cfg-img',
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
        scope: 'user',
        purpose: 'image',
      },
    });
    expect(
      computeModelDeleteImpact(primary, [primary, runtimeCopy, imageSameRoute]),
    ).toEqual({
      scope: 'workspace',
      clearsActiveModel: true,
      affectedReferences: [],
    });

    // Another persisted chat entry on the exact same route preserves the active model.
    const chatSurvivor = makeEntry({
      rowKey: 'chat:gpt-4o:dup',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com/v1',
      configuration: {
        key: 'cfg-2',
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
        scope: 'user',
        purpose: 'chat',
      },
    });
    expect(
      computeModelDeleteImpact(primary, [primary, chatSurvivor]),
    ).toMatchObject({
      scope: 'workspace',
      clearsActiveModel: false,
    });
  });

  it('detects all auxiliary settings across workspace, user, and effective values including endpoint-pinned and colon-bearing IDs', () => {
    const entry = makeEntry({
      rowKey: 'openai:gpt-4o:online:https://proxy.example/v1',
      authType: 'openai',
      modelId: 'gpt-4o:online',
      baseUrl: 'https://proxy.example/v1',
      configuration: {
        key: 'cfg-proxy',
        authType: 'openai',
        modelId: 'gpt-4o:online',
        baseUrl: 'https://proxy.example/v1',
        scope: 'user',
        purpose: 'chat',
      },
    });

    const settings: DaemonSettingDescriptor[] = [
      makeSetting('fastModel', {
        effective: 'gpt-4o:online',
        workspace: 'gpt-4o:online',
        user: 'openai:gpt-4o:online\0https://proxy.example/v1',
      }),
      makeSetting('compactionModel', {
        effective: 'openai:gpt-4o:online',
        user: 'openai:gpt-4o:online',
      }),
      makeSetting('visionModel', {
        effective: 'openai:gpt-4o:online\0https://proxy.example/v1',
      }),
      makeSetting('advisorModel', {
        effective: 'openai:gpt-4o:online\0https://other.example/v1',
        user: 'openai:gpt-4o:online\0https://other.example/v1',
      }),
      makeSetting('imageModel', {
        effective: 'openai:gpt-4o:online\0https://proxy.example/v1',
        workspace: 'openai:gpt-4o:online\0https://proxy.example/v1',
      }),
      makeSetting('voiceModel', {
        effective: 'gpt-4o:online',
        user: 'gpt-4o:online',
      }),
      makeSetting('modelFallbacks', {
        effective: 'other-model, gpt-4o:online',
        workspace: 'other-model, gpt-4o:online',
      }),
    ];

    const impact = computeModelDeleteImpact(entry, [entry], settings);
    expect(impact).toEqual({
      scope: 'user',
      clearsActiveModel: false,
      affectedReferences: [
        { kind: 'fastModel', scopes: ['workspace', 'user'] },
        { kind: 'compactionModel', scopes: ['user'] },
        { kind: 'visionModel' },
        { kind: 'imageModel', scopes: ['workspace'] },
        { kind: 'voiceModel', scopes: ['user'] },
        { kind: 'modelFallbacks', scopes: ['workspace'] },
      ],
    });
  });

  it('ignores non-matching selectors (inherit, fast, malformed authType:, different authType)', () => {
    const entry = makeEntry({
      rowKey: 'anthropic:claude-sonnet',
      authType: 'anthropic',
      modelId: 'claude-sonnet',
    });
    const settings: DaemonSettingDescriptor[] = [
      makeSetting('fastModel', { effective: 'inherit', user: 'inherit' }),
      makeSetting('compactionModel', { effective: 'fast', user: 'fast' }),
      makeSetting('visionModel', { effective: 'openai:', user: 'openai:' }),
      makeSetting('advisorModel', {
        effective: 'openai:claude-sonnet',
        user: 'openai:claude-sonnet',
      }),
    ];
    expect(computeModelDeleteImpact(entry, [entry], settings)).toEqual({
      scope: undefined,
      clearsActiveModel: false,
      affectedReferences: [],
    });
  });

  it('keeps modelFallbacks and bare selectors when another configured provider keeps the same bare modelId, while scrubbing route-pinned selectors', () => {
    const openaiEntry = makeEntry({
      rowKey: 'openai:gpt-4o:a',
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://a.example/v1',
      configuration: {
        key: 'cfg-a',
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://a.example/v1',
        scope: 'user',
        purpose: 'chat',
      },
    });
    const anthropicSurvivor = makeEntry({
      rowKey: 'anthropic:gpt-4o:b',
      authType: 'anthropic',
      modelId: 'gpt-4o',
      baseUrl: 'https://b.example/v1',
      configuration: {
        key: 'cfg-b',
        authType: 'anthropic',
        modelId: 'gpt-4o',
        baseUrl: 'https://b.example/v1',
        scope: 'user',
        purpose: 'chat',
      },
    });
    const settings: DaemonSettingDescriptor[] = [
      // Bare selectors survive because anthropic still configures gpt-4o.
      makeSetting('modelFallbacks', { effective: 'gpt-4o', user: 'gpt-4o' }),
      makeSetting('voiceModel', { effective: 'gpt-4o', user: 'gpt-4o' }),
      makeSetting('fastModel', { effective: 'gpt-4o', user: 'gpt-4o' }),
      // Provider-qualified selector for openai is cleared because the survivor is anthropic.
      makeSetting('compactionModel', {
        effective: 'openai:gpt-4o',
        user: 'openai:gpt-4o',
      }),
      // Endpoint-pinned selector is cleared because only a.example matches.
      makeSetting('advisorModel', {
        effective: 'openai:gpt-4o\0https://a.example/v1',
        user: 'openai:gpt-4o\0https://a.example/v1',
      }),
    ];

    expect(
      computeModelDeleteImpact(
        openaiEntry,
        [openaiEntry, anthropicSurvivor],
        settings,
      ),
    ).toEqual({
      scope: 'user',
      clearsActiveModel: false,
      affectedReferences: [
        { kind: 'compactionModel', scopes: ['user'] },
        { kind: 'advisorModel', scopes: ['user'] },
      ],
    });
  });

  it('enforces purpose eligibility on survivors matching workspace-models.ts scrubbing', () => {
    const chatEntry = makeEntry({
      rowKey: 'openai:multi:chat',
      authType: 'openai',
      modelId: 'multi',
      baseUrl: 'https://chat.example/v1',
      configuration: {
        key: 'cfg-chat',
        authType: 'openai',
        modelId: 'multi',
        baseUrl: 'https://chat.example/v1',
        purpose: 'chat',
      },
    });
    const visionOnlySurvivor = makeEntry({
      rowKey: 'openai:multi:vision',
      authType: 'openai',
      modelId: 'multi',
      baseUrl: 'https://vision.example/v1',
      configuration: {
        key: 'cfg-vision',
        authType: 'openai',
        modelId: 'multi',
        baseUrl: 'https://vision.example/v1',
        purpose: 'vision',
      },
    });

    const settings: DaemonSettingDescriptor[] = [
      makeSetting('visionModel', {
        effective: 'openai:multi',
        user: 'openai:multi',
      }),
      makeSetting('fastModel', {
        effective: 'openai:multi',
        user: 'openai:multi',
      }),
      makeSetting('advisorModel', {
        effective: 'openai:multi',
        user: 'openai:multi',
      }),
      makeSetting('compactionModel', {
        effective: 'openai:multi',
        user: 'openai:multi',
      }),
      makeSetting('voiceModel', {
        effective: 'openai:multi',
        user: 'openai:multi',
      }),
    ];

    // Vision-only survivor satisfies visionModel and voiceModel, but NOT fastModel,
    // advisorModel, or compactionModel.
    expect(
      computeModelDeleteImpact(
        chatEntry,
        [chatEntry, visionOnlySurvivor],
        settings,
      ).affectedReferences,
    ).toEqual([
      { kind: 'fastModel', scopes: ['user'] },
      { kind: 'compactionModel', scopes: ['user'] },
      { kind: 'advisorModel', scopes: ['user'] },
    ]);
  });

  it('honors workspace own-key shadowing for modelFallbacks including empty-string tombstones', () => {
    const entry = makeEntry({
      rowKey: 'openai:solo',
      authType: 'openai',
      modelId: 'solo',
    });
    // Workspace explicitly sets "" which shadows user "solo".
    const shadowedSettings: DaemonSettingDescriptor[] = [
      makeSetting('modelFallbacks', {
        effective: '',
        workspace: '',
        user: 'solo',
      }),
    ];
    expect(
      computeModelDeleteImpact(entry, [entry], shadowedSettings)
        .affectedReferences,
    ).toEqual([]);

    // Without a workspace override, user owns modelFallbacks.
    const userOwnedSettings: DaemonSettingDescriptor[] = [
      makeSetting('modelFallbacks', {
        effective: 'solo',
        user: 'solo',
      }),
    ];
    expect(
      computeModelDeleteImpact(entry, [entry], userOwnedSettings)
        .affectedReferences,
    ).toEqual([{ kind: 'modelFallbacks', scopes: ['user'] }]);
  });

  it('does not treat unconfigured qwen-subscription catalog rows as modelProviders survivors', () => {
    const customOpenAi = makeEntry({
      rowKey: 'openai:qwen3-coder-plus',
      authType: 'openai',
      modelId: 'qwen3-coder-plus',
      configuration: {
        key: 'cfg-custom',
        authType: 'openai',
        modelId: 'qwen3-coder-plus',
        scope: 'user',
        purpose: 'chat',
      },
    });
    const subscriptionCatalog = makeEntry({
      rowKey: 'qwen-subscription:qwen3-coder-plus',
      authType: 'qwen-subscription',
      modelId: 'qwen3-coder-plus',
    });
    const settings: DaemonSettingDescriptor[] = [
      makeSetting('fastModel', {
        effective: 'qwen3-coder-plus',
        user: 'qwen3-coder-plus',
      }),
      makeSetting('voiceModel', {
        effective: 'qwen3-coder-plus',
        user: 'qwen3-coder-plus',
      }),
      makeSetting('modelFallbacks', {
        effective: 'qwen3-coder-plus',
        user: 'qwen3-coder-plus',
      }),
    ];
    expect(
      computeModelDeleteImpact(
        customOpenAi,
        [customOpenAi, subscriptionCatalog],
        settings,
      ).affectedReferences,
    ).toEqual([
      { kind: 'fastModel', scopes: ['user'] },
      { kind: 'voiceModel', scopes: ['user'] },
      { kind: 'modelFallbacks', scopes: ['user'] },
    ]);
  });
});
