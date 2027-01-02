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
} from './support/config/subscription-model-persistence.js';
import {
  ACP_ROUTE_ID_PREFIX,
  buildAcpModelOptions,
  parseAcpModelOption,
} from './support/utils/acpModelUtils.js';
import {
  loadSettings,
  readModelPolicyOptions,
  type LoadedSettings,
  type SettingScope,
} from '@qwen-code/settings/config/settings.js';
import type { WorkspaceSettingsWrite } from './workspace-service/types.js';

export const LIVE_RELOAD_AUX_MODEL_KEYS: ReadonlySet<string> = new Set([
  'imageModel',
  'videoModel',
  'fastModel',
  'compactionModel',
  'visionModel',
]);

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

function readPersistedAuxModelSetting(
  settings: LoadedSettings,
  scope: SettingScope,
  key: AuxCommandModelKey,
): unknown {
  const file = settings.forScope(scope) as unknown as {
    settings?: Record<string, unknown>;
    originalSettings?: Record<string, unknown>;
  };
  const scoped = file.originalSettings?.[key] ?? file.settings?.[key];
  if (scoped !== undefined) return scoped;
  return (settings.merged as unknown as Record<string, unknown>)[key];
}

function resolvePinnedAuxModelSelection(
  persisted: unknown,
  selector: { authType?: AuthType; modelId: string },
): { baseUrl: string; authType?: AuthType } | undefined {
  if (typeof persisted !== 'string' || !persisted.includes('\0')) {
    return undefined;
  }
  const [selectorPart = '', baseUrl = ''] = persisted.trim().split('\0');
  if (!selectorPart) return undefined;
  try {
    const pinned = resolveModelId(selectorPart);
    if (
      pinned?.modelId === selector.modelId &&
      (!selector.authType ||
        !pinned.authType ||
        pinned.authType === selector.authType)
    ) {
      return {
        baseUrl,
        ...(pinned.authType ? { authType: pinned.authType } : {}),
      };
    }
  } catch {
    // An unparseable pin is not preserved.
  }
  return undefined;
}

function currentPinnedAuxModelSetting(matched: AvailableModel): string {
  const selector = `${matched.authType}:${matched.id}`;
  return matched.authType === AuthType.QWEN_OAUTH
    ? selector
    : `${selector}\0${matched.registryBaseUrl ?? ''}`;
}

function preservePinnedAuxModelSetting(
  persisted: unknown,
  requested: string,
  selector: { authType?: AuthType; modelId: string },
  matched: AvailableModel,
): string {
  if (requested.includes('\0')) return requested;
  const pinned = resolvePinnedAuxModelSelection(persisted, selector);
  if (!pinned) return requested;
  if (
    (!pinned.authType || pinned.authType === matched.authType) &&
    (matched.registryBaseUrl === pinned.baseUrl ||
      matched.baseUrl === pinned.baseUrl)
  ) {
    return persisted as string;
  }
  return currentPinnedAuxModelSetting(matched);
}

type CompanionSettingsWriteFactory = (
  settings: LoadedSettings,
) => WorkspaceSettingsWrite[];

function buildSubscriptionCompanionWriteFactory(
  model: AvailableModel,
  scope: SettingScope,
): CompanionSettingsWriteFactory | undefined {
  const selected = getSubscriptionModelConfig(model);
  if (!selected) return undefined;
  return (settings) => [
    {
      scope,
      key: `modelProviders.${AuthType.QWEN_SUBSCRIPTION}`,
      value: buildSubscriptionModelProviders(settings, selected, scope),
    },
  ];
}

export function resolveAuxModelSettingWrites(params: {
  workspace: string;
  scope: SettingScope;
  key: string;
  value: unknown;
  workspaceTrusted: boolean;
}): {
  persistedValue: unknown;
  companionWriteFactory?: CompanionSettingsWriteFactory;
} {
  const { workspace, scope, key, value, workspaceTrusted } = params;
  if (
    (key !== 'fastModel' && key !== 'compactionModel') ||
    typeof value !== 'string'
  ) {
    return { persistedValue: value };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { persistedValue: value };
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

  const loaded = loadSettings(workspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !workspaceTrusted,
    workspaceTrusted,
  });
  const models = new ModelsConfig({
    modelProvidersConfig: loaded.merged.modelProviders,
    providerProtocolConfig: loaded.merged.providerProtocol,
    // The registry these selectors resolve against is built under the
    // managed model policy (issue #12805) exactly as a session would build
    // it, so a policy-excluded model is refused here, not just at the next
    // CLI start.
    ...readModelPolicyOptions(loaded),
    // The registry's allowlist judge needs the env baseUrl layer, exactly
    // as a session's Config hands it over (issue #12805).
    env: process.env,
  });
  const allModels = models.getAllConfiguredModels();

  if (!isAcpOption && !isSubscriptionSelector) {
    if (!parsedSelector) {
      throw new Error(
        key === 'compactionModel'
          ? 'Compaction model is unavailable'
          : 'Fast model is unavailable',
      );
    }
    const persisted = readPersistedAuxModelSetting(loaded, scope, key);
    let matches = allModels.filter(
      (candidate) =>
        candidate.id === parsedSelector.modelId &&
        (!parsedSelector.authType ||
          candidate.authType === parsedSelector.authType) &&
        (!explicitBaseUrl ||
          candidate.registryBaseUrl === explicitBaseUrl ||
          candidate.baseUrl === explicitBaseUrl),
    );
    if (!explicitBaseUrl && matches.length > 1) {
      const pinned = resolvePinnedAuxModelSelection(persisted, parsedSelector);
      if (pinned?.baseUrl) {
        const pinnedMatches = matches.filter(
          (candidate) =>
            (!pinned.authType || candidate.authType === pinned.authType) &&
            (candidate.registryBaseUrl === pinned.baseUrl ||
              candidate.baseUrl === pinned.baseUrl),
        );
        if (pinnedMatches.length === 1) matches = pinnedMatches;
      }
    }
    if (matches.length !== 1) {
      throw new Error(
        key === 'compactionModel'
          ? 'Compaction model is unavailable'
          : 'Fast model is unavailable',
      );
    }
    const matched = matches[0]!;
    if (!isEligibleAuxCommandModel(matched, key)) {
      throw new Error(
        key === 'compactionModel'
          ? 'Compaction model is not eligible for compaction'
          : 'Fast model is not eligible for fast tasks',
      );
    }
    const companionWriteFactory = buildSubscriptionCompanionWriteFactory(
      matched,
      scope,
    );
    const persistedValue =
      matched.authType === AuthType.QWEN_SUBSCRIPTION
        ? `${matched.authType}:${matched.id}\0${matched.registryBaseUrl ?? ''}`
        : preservePinnedAuxModelSetting(
            persisted,
            trimmed,
            parsedSelector,
            matched,
          );
    return {
      persistedValue,
      ...(companionWriteFactory ? { companionWriteFactory } : {}),
    };
  }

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
    const persistedValue = currentPinnedAuxModelSetting(matched);
    const companionWriteFactory = buildSubscriptionCompanionWriteFactory(
      matched,
      scope,
    );
    return {
      persistedValue,
      ...(companionWriteFactory ? { companionWriteFactory } : {}),
    };
  }

  const candidates = allModels.filter(
    (candidate) =>
      !candidate.isRuntimeModel &&
      candidate.authType === AuthType.QWEN_SUBSCRIPTION &&
      candidate.id === parsedSelector!.modelId &&
      (!explicitBaseUrl || candidate.baseUrl === explicitBaseUrl),
  );
  if (candidates.length !== 1) {
    throw new Error(
      key === 'compactionModel'
        ? 'Compaction model subscription selector is unavailable'
        : 'Fast model subscription selector is unavailable',
    );
  }
  const matched = candidates[0]!;
  if (!isEligibleAuxCommandModel(matched, key)) {
    throw new Error(
      key === 'compactionModel'
        ? 'Compaction model is not eligible for compaction'
        : 'Fast model is not eligible for fast tasks',
    );
  }
  const companionWriteFactory = buildSubscriptionCompanionWriteFactory(
    matched,
    scope,
  );
  return {
    persistedValue: trimmed,
    ...(companionWriteFactory ? { companionWriteFactory } : {}),
  };
}
