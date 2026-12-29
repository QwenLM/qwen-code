/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function resolveModelLabelFromModelsState(
  models: unknown,
  modelId: string | undefined,
): string | undefined {
  if (!modelId || !models || typeof models !== 'object') return undefined;
  const available = (
    models as {
      availableModels?: ReadonlyArray<{ modelId?: unknown; name?: unknown }>;
    }
  ).availableModels;
  if (!Array.isArray(available)) return undefined;
  const match = available.find((candidate) => candidate?.modelId === modelId);
  return typeof match?.name === 'string' && match.name.trim()
    ? match.name.trim()
    : undefined;
}

export function resolveReasoningEffortFromConfigOptions(
  configOptions: unknown,
): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  for (const candidate of configOptions) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      (candidate as { id?: unknown }).id === 'reasoning_effort'
    ) {
      const value = (candidate as { currentValue?: unknown }).currentValue;
      return typeof value === 'string' && value.trim()
        ? value.trim()
        : undefined;
    }
  }
  return undefined;
}

/**
 * The models / config options the agent last advertised for a session. These
 * used to live only on `restoreState`, which an ACP load/resume response is the
 * sole source of, so a freshly spawned session had no previous value for the
 * Thinking Effort divider and no labels for `model_switched`.
 */
export interface AdvertisedSessionState {
  advertisedModels?: unknown;
  advertisedConfigOptions?: unknown;
}

export function rememberAdvertisedSessionState(
  entry: AdvertisedSessionState & {
    restoreState?: { configOptions?: unknown } | undefined;
  },
  snapshot: { models?: unknown; configOptions?: unknown } | null | undefined,
): void {
  if (!snapshot) return;
  if (snapshot.models) entry.advertisedModels = snapshot.models;
  if (!snapshot.configOptions) return;
  entry.advertisedConfigOptions = snapshot.configOptions;
  if (entry.restoreState) {
    entry.restoreState.configOptions = snapshot.configOptions;
  }
}

export function resolveAdvertisedReasoningEffort(
  entry: AdvertisedSessionState,
): string | undefined {
  return resolveReasoningEffortFromConfigOptions(entry.advertisedConfigOptions);
}

export function buildModelSwitchedEventData(options: {
  sessionId: string;
  modelId: string;
  previousModelId?: string;
  modelsState?: unknown;
  reconciled?: boolean;
  subscriptionSignedOut?: boolean;
}): Record<string, unknown> {
  const {
    sessionId,
    modelId,
    previousModelId,
    modelsState,
    reconciled,
    subscriptionSignedOut,
  } = options;
  const changed = Boolean(previousModelId && previousModelId !== modelId);
  const modelLabel = resolveModelLabelFromModelsState(modelsState, modelId);
  const previousModelLabel = changed
    ? resolveModelLabelFromModelsState(modelsState, previousModelId)
    : undefined;
  return {
    sessionId,
    modelId,
    ...(changed ? { previousModelId } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(previousModelLabel ? { previousModelLabel } : {}),
    ...(reconciled ? { reconciled: true } : {}),
    ...(subscriptionSignedOut ? { subscriptionSignedOut: true } : {}),
  };
}

export function publishReasoningEffortUpdateEvent(
  events: { publish(event: Record<string, unknown>): void },
  options: {
    sessionId: string;
    activePromptId?: string;
    previousEffort?: string;
    configOptions: unknown;
    responseMeta?: Record<string, unknown>;
    originatorClientId?: string;
  },
): void {
  const event = buildReasoningEffortUpdateEvent(options);
  if (event) events.publish(event);
}

export function publishReasoningEffortUpdateFromResponse(
  entry: {
    events: { publish(event: Record<string, unknown>): void };
    sessionId: string;
    activePromptId?: string;
  },
  response: { configOptions?: unknown; _meta?: unknown },
  options: { previousEffort?: string; originatorClientId?: string } = {},
): void {
  publishReasoningEffortUpdateEvent(entry.events, {
    sessionId: entry.sessionId,
    activePromptId: entry.activePromptId,
    previousEffort: options.previousEffort,
    configOptions: response.configOptions,
    responseMeta: response._meta as Record<string, unknown> | undefined,
    originatorClientId: options.originatorClientId,
  });
}

export function buildReasoningEffortUpdateEvent(options: {
  sessionId: string;
  activePromptId?: string;
  previousEffort?: string;
  configOptions: unknown;
  responseMeta?: Record<string, unknown>;
  originatorClientId?: string;
}):
  | {
      type: 'session_update';
      promptId?: string;
      data: Record<string, unknown>;
      originatorClientId?: string;
    }
  | undefined {
  const nextEffort = resolveReasoningEffortFromConfigOptions(
    options.configOptions,
  );
  if (!nextEffort || nextEffort === options.previousEffort) return undefined;
  return {
    type: 'session_update',
    ...(options.activePromptId ? { promptId: options.activePromptId } : {}),
    data: {
      sessionId: options.sessionId,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: options.configOptions,
        _meta: {
          ...(options.responseMeta ?? {}),
          qwenReasoningEffortChange: {
            ...(options.previousEffort
              ? { previous: options.previousEffort }
              : {}),
            next: nextEffort,
          },
        },
      },
    },
    ...(options.originatorClientId
      ? { originatorClientId: options.originatorClientId }
      : {}),
  };
}
