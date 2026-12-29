/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonModelConfiguration,
  DaemonSettingDescriptor,
} from '@qwen-code/sdk/daemon';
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

const same = (key: string, value: string) =>
  makeSetting(key, { effective: value, user: value });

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

const cfg = (
  key: string,
  modelId: string,
  overrides: Partial<DaemonModelConfiguration> = {},
): DaemonModelConfiguration => ({
  key,
  authType: 'openai',
  modelId,
  purpose: 'chat',
  ...overrides,
});

describe('computeModelDeleteImpact', () => {
  it('surfaces owning scope and active model status while respecting same-route chat survivors', () => {
    const baseUrl = 'https://api.openai.com/v1';
    const primary = makeEntry({
      rowKey: 'openai:gpt-4o:https://api.openai.com/v1',
      modelId: 'gpt-4o',
      baseUrl,
      isCurrent: true,
      configuration: cfg('cfg-1', 'gpt-4o', { baseUrl, scope: 'workspace' }),
    });
    const cleared = {
      scope: 'workspace',
      clearsActiveModel: true,
      affectedReferences: [],
    };
    expect(computeModelDeleteImpact(primary, [primary], [])).toEqual(cleared);

    // A runtime-only row or a non-chat row on the same route does NOT keep the
    // active selection alive.
    const runtimeCopy = makeEntry({
      rowKey: 'runtime:gpt-4o',
      modelId: 'gpt-4o',
      baseUrl,
      isRuntime: true,
    });
    const imageSameRoute = makeEntry({
      rowKey: 'img:gpt-4o',
      modelId: 'gpt-4o',
      baseUrl,
      configuration: cfg('cfg-img', 'gpt-4o', {
        baseUrl,
        scope: 'user',
        purpose: 'image',
      }),
    });
    expect(
      computeModelDeleteImpact(primary, [primary, runtimeCopy, imageSameRoute]),
    ).toEqual(cleared);

    // Another persisted chat entry on the exact same route preserves the active model.
    const chatSurvivor = makeEntry({
      rowKey: 'chat:gpt-4o:dup',
      modelId: 'gpt-4o',
      baseUrl,
      configuration: cfg('cfg-2', 'gpt-4o', { baseUrl, scope: 'user' }),
    });
    expect(
      computeModelDeleteImpact(primary, [primary, chatSurvivor]),
    ).toMatchObject({ scope: 'workspace', clearsActiveModel: false });
  });

  it('detects auxiliary settings from writable scopes only, including endpoint-pinned and colon-bearing IDs', () => {
    const baseUrl = 'https://proxy.example/v1';
    const entry = makeEntry({
      rowKey: 'openai:gpt-4o:online:https://proxy.example/v1',
      modelId: 'gpt-4o:online',
      baseUrl,
      configuration: cfg('cfg-proxy', 'gpt-4o:online', {
        baseUrl,
        scope: 'user',
      }),
    });
    const pinned = 'openai:gpt-4o:online\0' + baseUrl;
    const settings: DaemonSettingDescriptor[] = [
      makeSetting('fastModel', {
        effective: 'gpt-4o:online',
        workspace: 'gpt-4o:online',
        user: pinned,
      }),
      same('compactionModel', 'openai:gpt-4o:online'),
      makeSetting('visionModel', { effective: pinned }),
      same('advisorModel', 'openai:gpt-4o:online\0https://other.example/v1'),
      makeSetting('imageModel', { effective: pinned, workspace: pinned }),
      same('voiceModel', 'gpt-4o:online'),
      makeSetting('modelFallbacks', {
        effective: 'other-model, gpt-4o:online',
        workspace: 'other-model, gpt-4o:online',
      }),
    ];
    expect(computeModelDeleteImpact(entry, [entry], settings)).toEqual({
      scope: 'user',
      clearsActiveModel: false,
      affectedReferences: [
        { kind: 'fastModel', scopes: ['workspace', 'user'] },
        { kind: 'compactionModel', scopes: ['user'] },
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
      same('fastModel', 'inherit'),
      same('compactionModel', 'fast'),
      same('visionModel', 'openai:'),
      same('advisorModel', 'openai:claude-sonnet'),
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
      modelId: 'gpt-4o',
      baseUrl: 'https://a.example/v1',
      configuration: cfg('cfg-a', 'gpt-4o', {
        baseUrl: 'https://a.example/v1',
        scope: 'user',
      }),
    });
    const anthropicSurvivor = makeEntry({
      rowKey: 'anthropic:gpt-4o:b',
      authType: 'anthropic',
      modelId: 'gpt-4o',
      baseUrl: 'https://b.example/v1',
      configuration: cfg('cfg-b', 'gpt-4o', {
        authType: 'anthropic',
        baseUrl: 'https://b.example/v1',
        scope: 'user',
      }),
    });
    const settings: DaemonSettingDescriptor[] = [
      // Bare selectors survive because anthropic still configures gpt-4o.
      same('modelFallbacks', 'gpt-4o'),
      same('voiceModel', 'gpt-4o'),
      same('fastModel', 'gpt-4o'),
      // Provider-qualified selector for openai is cleared because the survivor is anthropic.
      same('compactionModel', 'openai:gpt-4o'),
      // Endpoint-pinned selector is cleared because only a.example matches.
      same('advisorModel', 'openai:gpt-4o\0https://a.example/v1'),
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
      modelId: 'multi',
      baseUrl: 'https://chat.example/v1',
      configuration: cfg('cfg-chat', 'multi', {
        baseUrl: 'https://chat.example/v1',
      }),
    });
    const visionOnlySurvivor = makeEntry({
      rowKey: 'openai:multi:vision',
      modelId: 'multi',
      baseUrl: 'https://vision.example/v1',
      configuration: cfg('cfg-vision', 'multi', {
        baseUrl: 'https://vision.example/v1',
        purpose: 'vision',
      }),
    });
    const settings: DaemonSettingDescriptor[] = [
      same('visionModel', 'openai:multi'),
      same('fastModel', 'openai:multi'),
      same('advisorModel', 'openai:multi'),
      same('compactionModel', 'openai:multi'),
      same('voiceModel', 'openai:multi'),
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

  it('treats image-capable survivors as imageModel replacements, matching the daemon imageModel rule', () => {
    const baseUrl = 'https://images.example/v1';
    const pinned = `openai:wanx-v1\0${baseUrl}`;
    const deleted = makeEntry({
      rowKey: 'openai:wanx-v1:deleted',
      modelId: 'wanx-v1',
      baseUrl,
      configuration: cfg('cfg-deleted', 'wanx-v1', {
        baseUrl,
        scope: 'user',
        purpose: 'image',
        envKey: 'IMAGE_API_KEY',
      }),
    });
    const pinnedSetting = makeSetting('imageModel', {
      effective: pinned,
      user: pinned,
    });

    // The daemon omits `imageModel` on an ambiguous route, so a same-route
    // image-purpose survivor has to qualify through its purpose alone.
    const imagePurposeSurvivor = makeEntry({
      rowKey: 'openai:wanx-v1:image-purpose',
      modelId: 'wanx-v1',
      baseUrl,
      configuration: cfg('cfg-image-purpose', 'wanx-v1', {
        baseUrl,
        scope: 'workspace',
        purpose: 'image',
        envKey: 'IMAGE_API_KEY',
      }),
    });
    expect(
      computeModelDeleteImpact(
        deleted,
        [deleted, imagePurposeSurvivor],
        [pinnedSetting],
      ).affectedReferences,
    ).toEqual([]);

    // A dual-role chat survivor owns a unique route, so the daemon emits its
    // `imageModel` selector while the purpose stays chat.
    const dualRoleBaseUrl = 'https://images-alt.example/v1';
    const dualRoleSurvivor = makeEntry({
      rowKey: 'openai:wanx-v1:dual-role',
      modelId: 'wanx-v1',
      baseUrl: dualRoleBaseUrl,
      configuration: cfg('cfg-dual-role', 'wanx-v1', {
        baseUrl: dualRoleBaseUrl,
        scope: 'workspace',
        purpose: 'chat',
        envKey: 'IMAGE_API_KEY',
        imageModel: `openai:wanx-v1\0${dualRoleBaseUrl}`,
      }),
    });
    expect(
      computeModelDeleteImpact(
        deleted,
        [deleted, dualRoleSurvivor],
        [
          makeSetting('imageModel', {
            effective: 'openai:wanx-v1',
            user: 'openai:wanx-v1',
          }),
        ],
      ).affectedReferences,
    ).toEqual([]);

    // A plain chat survivor is not image-capable, so imageModel is cleared.
    const chatSurvivor = makeEntry({
      rowKey: 'openai:wanx-v1:chat',
      modelId: 'wanx-v1',
      baseUrl,
      configuration: cfg('cfg-chat', 'wanx-v1', {
        baseUrl,
        scope: 'workspace',
        purpose: 'chat',
      }),
    });
    expect(
      computeModelDeleteImpact(
        deleted,
        [deleted, chatSurvivor],
        [pinnedSetting],
      ).affectedReferences,
    ).toEqual([{ kind: 'imageModel', scopes: ['user'] }]);
  });

  it('honors workspace own-key shadowing for modelFallbacks including empty-string tombstones', () => {
    const entry = makeEntry({ rowKey: 'openai:solo', modelId: 'solo' });
    // Workspace explicitly sets "" which shadows user "solo".
    expect(
      computeModelDeleteImpact(
        entry,
        [entry],
        [
          makeSetting('modelFallbacks', {
            effective: '',
            workspace: '',
            user: 'solo',
          }),
        ],
      ).affectedReferences,
    ).toEqual([]);
    // Without a workspace override, user owns modelFallbacks.
    expect(
      computeModelDeleteImpact(
        entry,
        [entry],
        [makeSetting('modelFallbacks', { effective: 'solo', user: 'solo' })],
      ).affectedReferences,
    ).toEqual([{ kind: 'modelFallbacks', scopes: ['user'] }]);
  });

  it('matches endpoint-pinned selectors across trailing-slash and host-case normalization', () => {
    const baseUrl = 'https://api.example/v1';
    const entry = makeEntry({
      rowKey: 'openai:gpt-4o:https://api.example/v1',
      modelId: 'gpt-4o',
      baseUrl,
      configuration: cfg('cfg-gpt-4o', 'gpt-4o', {
        baseUrl,
        scope: 'user',
      }),
    });
    const settings: DaemonSettingDescriptor[] = [
      same('fastModel', `openai:gpt-4o\0${baseUrl}/`),
      same('compactionModel', 'openai:gpt-4o\0https://api.example/v1?key=1'),
      same('visionModel', 'openai:gpt-4o\0https://API.EXAMPLE/v1/'),
    ];
    expect(
      computeModelDeleteImpact(entry, [entry], settings).affectedReferences,
    ).toEqual([
      { kind: 'fastModel', scopes: ['user'] },
      { kind: 'compactionModel', scopes: ['user'] },
      { kind: 'visionModel', scopes: ['user'] },
    ]);
  });

  it('ignores auxiliary selectors that name a different model id', () => {
    const baseUrl = 'https://api.example/v1';
    const entry = makeEntry({
      rowKey: 'openai:gpt-4o:https://api.example/v1',
      modelId: 'gpt-4o',
      baseUrl,
      configuration: cfg('cfg-gpt-4o', 'gpt-4o', {
        baseUrl,
        scope: 'user',
      }),
    });
    const settings: DaemonSettingDescriptor[] = [
      same('fastModel', `openai:gpt-5-mini\0${baseUrl}`),
      same('compactionModel', 'openai:other-model'),
      same('visionModel', 'other-model'),
      same('advisorModel', 'gpt-4o-mini'),
      same('voiceModel', 'openai:other-voice'),
      same('imageModel', `openai:other-image\0${baseUrl}`),
    ];
    expect(
      computeModelDeleteImpact(entry, [entry], settings).affectedReferences,
    ).toEqual([]);
  });

  it('does not treat unconfigured qwen-subscription catalog rows as modelProviders survivors', () => {
    const customOpenAi = makeEntry({
      rowKey: 'openai:qwen3-coder-plus',
      modelId: 'qwen3-coder-plus',
      configuration: cfg('cfg-custom', 'qwen3-coder-plus', { scope: 'user' }),
    });
    const subscriptionCatalog = makeEntry({
      rowKey: 'qwen-subscription:qwen3-coder-plus',
      authType: 'qwen-subscription',
      modelId: 'qwen3-coder-plus',
    });
    const settings: DaemonSettingDescriptor[] = [
      same('fastModel', 'qwen3-coder-plus'),
      same('voiceModel', 'qwen3-coder-plus'),
      same('modelFallbacks', 'qwen3-coder-plus'),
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
