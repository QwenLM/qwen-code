/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthType, type InputModalities } from '../core/contentGenerator.js';
import { tryResolveModelProtocol } from './modelRegistry.js';
import type {
  ModelConfig,
  ModelProvidersConfig,
  ProviderProtocolConfig,
  ResolvedModelConfig,
} from './types.js';

/** Look up the raw declaration before registry defaults were applied. */
export function findDeclaredModelEntry(
  model: ResolvedModelConfig,
  providers: ModelProvidersConfig | undefined,
  protocolMap?: ProviderProtocolConfig,
): ModelConfig | undefined {
  // These protocols only register the built-in catalog.
  if (
    !providers ||
    model.authType === AuthType.QWEN_OAUTH ||
    model.authType === AuthType.QWEN_SUBSCRIPTION
  ) {
    return undefined;
  }
  for (const [providerId, entries] of Object.entries(providers)) {
    if (!Array.isArray(entries)) continue;
    const entry = entries.find(
      (candidate) =>
        candidate.id === model.id &&
        (candidate.baseUrl || undefined) === model.registryBaseUrl &&
        tryResolveModelProtocol(providerId, candidate, protocolMap) ===
          model.authType,
    );
    if (entry) return entry;
  }
  return undefined;
}

/** Omitted and false both describe an unsupported modality. */
export function sameModalities(
  declared: InputModalities | undefined,
  used: InputModalities | undefined,
): boolean {
  const keys: Array<keyof InputModalities> = ['image', 'pdf', 'audio', 'video'];
  return keys.every((key) => Boolean(declared?.[key]) === Boolean(used?.[key]));
}
