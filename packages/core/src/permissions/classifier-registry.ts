/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { AvailableModel, ResolvedModelConfig } from '../models/types.js';
import { AuthType } from '../utils/auth-type.js';

export type MatchedRegistryModel = Pick<
  ResolvedModelConfig | AvailableModel,
  | 'id'
  | 'authType'
  | 'baseUrl'
  | 'registryBaseUrl'
  | 'voiceOnly'
  | 'imageOnly'
  | 'visionOnly'
> & {
  realtimeOnly?: boolean;
  videoOnly?: boolean;
};

const KNOWN_AUTH_TYPES = new Set<string>(Object.values(AuthType));
const ALL_AUTH_TYPES: readonly AuthType[] = Object.values(AuthType);

export function lookupConfiguredModel(
  config: Config,
  modelId: string,
  preferredAuthType: AuthType | undefined,
  strictAuthType: boolean,
  pinBaseUrl: string | undefined,
): MatchedRegistryModel | undefined {
  const modelsConfig = config.getModelsConfig?.();
  const mainAuthType = config.getContentGeneratorConfig?.()?.authType;

  const candidateAuthTypes: AuthType[] = [];
  if (strictAuthType) {
    if (preferredAuthType) candidateAuthTypes.push(preferredAuthType);
  } else {
    for (const auth of [preferredAuthType, mainAuthType, ...ALL_AUTH_TYPES]) {
      if (auth && !candidateAuthTypes.includes(auth)) {
        candidateAuthTypes.push(auth);
      }
    }
  }

  if (modelsConfig?.getResolvedModel) {
    for (const authType of candidateAuthTypes) {
      const resolved =
        pinBaseUrl !== undefined
          ? modelsConfig.getResolvedModel(authType, modelId, pinBaseUrl)
          : modelsConfig.getResolvedModel(authType, modelId);
      if (resolved) return resolved;
    }
  }

  const allConfigured = config.getAllConfiguredModels?.(
    strictAuthType && preferredAuthType ? [preferredAuthType] : undefined,
  );
  if (!Array.isArray(allConfigured) || allConfigured.length === 0) {
    return undefined;
  }

  const matchesModel = (model: AvailableModel): boolean => {
    if (model.id !== modelId) return false;
    if (pinBaseUrl !== undefined) {
      return (
        model.registryBaseUrl === pinBaseUrl || model.baseUrl === pinBaseUrl
      );
    }
    return true;
  };

  for (const authType of candidateAuthTypes) {
    const found = allConfigured.find(
      (model) => model.authType === authType && matchesModel(model),
    );
    if (found) return found;
  }
  return strictAuthType ? undefined : allConfigured.find(matchesModel);
}

export function getSpelledAuthType(modelPart: string): AuthType | undefined {
  const colonIndex = modelPart.indexOf(':');
  if (colonIndex === -1) return undefined;
  const candidate = modelPart.slice(0, colonIndex).trim();
  return KNOWN_AUTH_TYPES.has(candidate) ? (candidate as AuthType) : undefined;
}
