/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AvailableModel } from '@qwen-code/qwen-code-core';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import {
  buildSubscriptionModelProviders,
  getSubscriptionModelConfig,
} from '@qwen-code/serve/support/config/subscription-model-persistence.js';
import {
  ACP_ROUTE_ID_PREFIX,
  buildAcpModelOptions,
  parseAcpModelOption,
} from '@qwen-code/serve/support/utils/acpModelUtils.js';
import {
  loadSettings,
  type LoadedSettings,
  type SettingScope,
} from '@qwen-code/settings/config/settings.js';
import type { WorkspaceSettingsWrite } from './workspace-service/types.js';

export const LIVE_RELOAD_AUX_MODEL_KEYS = new Set([
  'imageModel',
  'fastModel',
  'compactionModel',
  'visionModel',
] as const);

export type LiveReloadAuxModelKey =
  typeof LIVE_RELOAD_AUX_MODEL_KEYS extends Set<infer K> ? K : never;

export function isLiveReloadAuxModelKey(
  key: string,
): key is LiveReloadAuxModelKey {
  return LIVE_RELOAD_AUX_MODEL_KEYS.has(key as LiveReloadAuxModelKey);
}

type AuxCommandModelKey = 'fastModel' | 'compactionModel';

function isEligibleAuxCommandModel(
  model: AvailableModel,
  key: AuxCommandModelKey,
): boolean {
  if (
    model.isRuntimeModel ||
    model.visionOnly ||
    model.voiceOnly ||
    model.imageOnly
  ) {
    return false;
  }
  if (key === 'compactionModel' && model.fastOnly) {
    return false;
  }
  if (model.authType === AuthType.QWEN_SUBSCRIPTION) {
    const scene = key === 'fastModel' ? 'fast' : 'compaction';
    if (model.subscriptionScenes !== undefined) {
      return model.subscriptionScenes.includes(scene);
    }
    return model.subscriptionChatModel !== false;
  }
  return true;
}

function buildSubscriptionCompanionWrites(
  loaded: LoadedSettings,
  model: AvailableModel,
  scope: SettingScope,
): WorkspaceSettingsWrite[] {
  const selected = getSubscriptionModelConfig(model);
  if (!selected) return [];
  return [
    {
      scope,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
      value: buildSubscriptionModelProviders(loaded, selected, scope),
    },
  ];
}

export function resolveAuxModelSettingWrites(params: {
  workspace: string;
  scope: SettingScope;
  key: string;
  value: unknown;
  workspaceTrusted: boolean;
}): { persistedValue: unknown; companionWrites: WorkspaceSettingsWrite[] } {
  const { workspace, scope, key, value, workspaceTrusted } = params;
  if (
    (key !== 'fastModel' && key !== 'compactionModel') ||
    typeof value !== 'string'
  ) {
    return { persistedValue: value, companionWrites: [] };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { persistedValue: value, companionWrites: [] };
  }

  const parsedAcp = parseAcpModelOption(trimmed);
  const isAcpOption =
    trimmed.startsWith(ACP_ROUTE_ID_PREFIX) || parsedAcp.authType !== undefined;
  const [selectorPart = '', explicitBaseUrl] = trimmed.split('\0');
  const parsedSelector = !isAcpOption
    ? resolveModelId(selectorPart)
    : undefined;
  const isSubscriptionSelector =
    parsedSelector?.authType === AuthType.QWEN_SUBSCRIPTION;

  if (!isAcpOption && !isSubscriptionSelector) {
    return { persistedValue: value, companionWrites: [] };
  }

  const loaded = loadSettings(workspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !workspaceTrusted,
    workspaceTrusted,
  });
  const models = new ModelsConfig({
    modelProvidersConfig: loaded.merged.modelProviders,
    providerProtocolConfig: loaded.merged.providerProtocol,
  });
  const allModels = models.getAllConfiguredModels();

  if (isAcpOption) {
    let matched = buildAcpModelOptions(allModels).find(
      (candidate) => candidate.modelId === trimmed,
    )?.model;
    // `buildAcpModelOptions` excludes `fastOnly` and non-chat subscription
    // scene models (such as fast-only or compaction-only subscription entries),
    // so a direct `<id>(<authType>)` selector falls back to a unique eligible
    // match in the full registry.
    if (!matched && parsedAcp.authType !== undefined) {
      const directMatches = allModels.filter(
        (candidate) =>
          candidate.id === parsedAcp.modelId &&
          candidate.authType === parsedAcp.authType &&
          isEligibleAuxCommandModel(candidate, key),
      );
      if (directMatches.length === 1) {
        matched = directMatches[0];
      }
    }
    if (!matched || !isEligibleAuxCommandModel(matched, key)) {
      throw new Error(
        key === 'compactionModel'
          ? 'Compaction model ACP route is unavailable'
          : 'Fast model ACP route is unavailable',
      );
    }
    const selector = `${matched.authType}:${matched.id}`;
    const persistedValue =
      matched.authType === AuthType.QWEN_OAUTH
        ? selector
        : `${selector}\0${matched.registryBaseUrl ?? ''}`;
    return {
      persistedValue,
      companionWrites: buildSubscriptionCompanionWrites(loaded, matched, scope),
    };
  }

  const candidates = allModels.filter(
    (candidate) =>
      !candidate.isRuntimeModel &&
      candidate.authType === AuthType.QWEN_SUBSCRIPTION &&
      candidate.id === parsedSelector!.modelId &&
      (!explicitBaseUrl || candidate.baseUrl === explicitBaseUrl),
  );
  if (candidates.length === 1) {
    const matched = candidates[0]!;
    if (!isEligibleAuxCommandModel(matched, key)) {
      throw new Error(
        key === 'compactionModel'
          ? 'Compaction model is not eligible for compaction'
          : 'Fast model is not eligible for fast tasks',
      );
    }
    return {
      persistedValue: value,
      companionWrites: buildSubscriptionCompanionWrites(loaded, matched, scope),
    };
  }
  return { persistedValue: value, companionWrites: [] };
}
