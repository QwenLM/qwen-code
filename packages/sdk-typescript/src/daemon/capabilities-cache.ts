/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonCapabilities } from './types.js';

const CAPABILITY_PREFLIGHT_TTL_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface CapabilitiesCacheUpdate {
  capabilityFeatures: { features: Set<string>; expiresAt: number };
  sessionRestoreTimeoutMs: number | undefined;
  attachmentCapabilities: { chunked: boolean; expiresAt: number } | undefined;
}

export interface CapabilitiesCacheState {
  cachedSessionRestoreTimeoutMs: number | undefined;
  capabilityFeatures?: CapabilitiesCacheUpdate['capabilityFeatures'] & {
    fromSnapshot: boolean;
  };
  capabilitiesRequest?: Promise<DaemonCapabilities>;
  attachmentCapabilities?: { chunked: boolean; expiresAt: number };
  attachmentCapabilitiesRequest?: Promise<boolean>;
  attachmentCapabilitiesGeneration: number;
  capabilitiesGeneration: number;
  restoreBudgetGeneration: number;
  onFeaturesUpdated?: (features: ReadonlySet<string> | undefined) => void;
}

export function createCapabilitiesCacheState(): CapabilitiesCacheState {
  return {
    cachedSessionRestoreTimeoutMs: undefined,
    attachmentCapabilitiesGeneration: 0,
    capabilitiesGeneration: 0,
    restoreBudgetGeneration: 0,
  };
}

export function isSeedableDaemonCapabilities(
  value: unknown,
): value is DaemonCapabilities {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate['v'] === 1 &&
    Array.isArray(candidate['features']) &&
    candidate['features'].every((feature) => typeof feature === 'string')
  );
}

export function extractCapabilitiesCacheUpdate(
  capabilities: DaemonCapabilities,
  now = Date.now(),
): CapabilitiesCacheUpdate {
  const features = Array.isArray(capabilities.features)
    ? capabilities.features
    : undefined;
  const validFeatures =
    features !== undefined &&
    features.every((feature) => typeof feature === 'string');
  const restoreTimeoutMs = capabilities.limits?.sessionRestoreTimeoutMs;
  const expiresAt = now + CAPABILITY_PREFLIGHT_TTL_MS;
  return {
    capabilityFeatures: { features: new Set(features ?? []), expiresAt },
    sessionRestoreTimeoutMs:
      typeof restoreTimeoutMs === 'number' &&
      Number.isInteger(restoreTimeoutMs) &&
      restoreTimeoutMs > 0 &&
      restoreTimeoutMs <= MAX_TIMER_DELAY_MS
        ? restoreTimeoutMs
        : undefined,
    attachmentCapabilities: validFeatures
      ? {
          chunked: features.includes('session_attachment_chunk_upload'),
          expiresAt,
        }
      : undefined,
  };
}

export function applyCapabilitiesCacheUpdate(
  state: CapabilitiesCacheState,
  capabilities: DaemonCapabilities,
  generation: number,
  attachmentGeneration: number,
  source: 'live' | 'snapshot' = 'live',
): void {
  const update = extractCapabilitiesCacheUpdate(capabilities);
  if (generation === state.capabilitiesGeneration) {
    state.capabilityFeatures = {
      ...update.capabilityFeatures,
      fromSnapshot: source === 'snapshot',
    };
    state.onFeaturesUpdated?.(update.capabilityFeatures.features);
  }
  if (generation > state.restoreBudgetGeneration) {
    state.restoreBudgetGeneration = generation;
    state.cachedSessionRestoreTimeoutMs = update.sessionRestoreTimeoutMs;
  }
  if (
    attachmentGeneration === state.attachmentCapabilitiesGeneration &&
    update.attachmentCapabilities
  ) {
    state.attachmentCapabilities =
      source === 'snapshot' && !update.attachmentCapabilities.chunked
        ? undefined
        : update.attachmentCapabilities;
  }
}

export function seedCapabilitiesCache(
  state: CapabilitiesCacheState,
  capabilities: DaemonCapabilities,
  source: 'live' | 'snapshot',
): void {
  if (!isSeedableDaemonCapabilities(capabilities)) return;
  const generation = ++state.capabilitiesGeneration;
  const attachmentGeneration = ++state.attachmentCapabilitiesGeneration;
  state.capabilitiesRequest = undefined;
  state.attachmentCapabilitiesRequest = undefined;
  applyCapabilitiesCacheUpdate(
    state,
    capabilities,
    generation,
    attachmentGeneration,
    source,
  );
}

export function parseAttachmentChunkCapability(body: unknown): {
  chunked: boolean;
  expiresAt: number;
} {
  if (
    !body ||
    typeof body !== 'object' ||
    !('features' in body) ||
    !Array.isArray(body.features) ||
    !body.features.every((feature: unknown) => typeof feature === 'string')
  ) {
    throw new Error('Invalid attachment capabilities response');
  }
  return {
    chunked: body.features.includes('session_attachment_chunk_upload'),
    expiresAt: Date.now() + CAPABILITY_PREFLIGHT_TTL_MS,
  };
}

export function resetCapabilitiesCache(state: CapabilitiesCacheState): void {
  state.restoreBudgetGeneration = ++state.capabilitiesGeneration;
  state.capabilitiesRequest = undefined;
  state.capabilityFeatures = undefined;
  state.onFeaturesUpdated?.(undefined);
  state.attachmentCapabilitiesGeneration += 1;
  state.attachmentCapabilitiesRequest = undefined;
  state.attachmentCapabilities = undefined;
}

export function bindTransportMultiplexCapability(
  state: CapabilitiesCacheState,
  transport: { setMultiplexEnabled?: (enabled: boolean) => void },
): void {
  state.onFeaturesUpdated = (features) =>
    transport.setMultiplexEnabled?.(
      features?.has('session_events_multiplex') === true,
    );
}
