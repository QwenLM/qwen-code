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
  trustedWorkspaceCwds: ReadonlySet<string> | undefined;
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
  trustedWorkspaceCwds?: ReadonlySet<string>;
  onFeaturesUpdated?: (features: ReadonlySet<string> | undefined) => void;
}

export function normalizeWorkspaceCwd(cwd: string): string {
  const slashes = cwd.replace(/\\/g, '/');
  if (slashes.length <= 1) return slashes;
  if (/^[A-Za-z]:\/$/.test(slashes)) return slashes;
  return slashes.replace(/\/+$/, '');
}

export function createCapabilitiesCacheState(): CapabilitiesCacheState {
  return {
    cachedSessionRestoreTimeoutMs: undefined,
    attachmentCapabilitiesGeneration: 0,
    capabilitiesGeneration: 0,
    restoreBudgetGeneration: 0,
  };
}

export function normalizeCapabilityFeatures(
  raw: unknown,
): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw.every((feature) => typeof feature === 'string')
      ? raw
      : undefined;
  }
  if (typeof raw === 'object' && raw !== null) {
    const entries = Object.entries(raw);
    if (!entries.every(([, enabled]) => typeof enabled === 'boolean')) {
      return undefined;
    }
    return entries
      .filter(([, enabled]) => enabled === true)
      .map(([feature]) => feature);
  }
  return undefined;
}

export function normalizeDaemonCapabilities<T extends { features?: unknown }>(
  raw: T,
): T {
  const normalized = normalizeCapabilityFeatures(raw.features);
  if (!normalized || normalized === raw.features) {
    return raw;
  }
  return { ...raw, features: normalized };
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
    normalizeCapabilityFeatures(candidate['features']) !== undefined
  );
}

export function extractCapabilitiesCacheUpdate(
  capabilities: DaemonCapabilities,
  now = Date.now(),
): CapabilitiesCacheUpdate {
  const features = normalizeCapabilityFeatures(capabilities.features);
  const validFeatures = features !== undefined;
  const restoreTimeoutMs = capabilities.limits?.sessionRestoreTimeoutMs;
  const expiresAt = now + CAPABILITY_PREFLIGHT_TTL_MS;
  const workspaces = Array.isArray(capabilities.workspaces)
    ? capabilities.workspaces
    : undefined;
  const trustedWorkspaceCwds = workspaces
    ? new Set(
        workspaces
          .filter(
            (workspace) =>
              workspace?.trusted === true && typeof workspace.cwd === 'string',
          )
          .map((workspace) => normalizeWorkspaceCwd(workspace.cwd)),
      )
    : undefined;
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
    trustedWorkspaceCwds,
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
    state.trustedWorkspaceCwds = update.trustedWorkspaceCwds;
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
  const features =
    body && typeof body === 'object' && 'features' in body
      ? normalizeCapabilityFeatures((body as { features?: unknown }).features)
      : undefined;
  if (!features) {
    throw new Error('Invalid attachment capabilities response');
  }
  return {
    chunked: features.includes('session_attachment_chunk_upload'),
    expiresAt: Date.now() + CAPABILITY_PREFLIGHT_TTL_MS,
  };
}

export function resetCapabilitiesCache(state: CapabilitiesCacheState): void {
  state.restoreBudgetGeneration = ++state.capabilitiesGeneration;
  state.capabilitiesRequest = undefined;
  state.capabilityFeatures = undefined;
  state.trustedWorkspaceCwds = undefined;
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
