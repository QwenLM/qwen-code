/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

function resolveModelLabelFromModelsState(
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

function resolveReasoningEffortFromConfigOptions(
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
  initialSelection?: boolean;
  reconciled?: boolean;
  subscriptionSignedOut?: boolean;
}): Record<string, unknown> {
  const {
    sessionId,
    modelId,
    previousModelId,
    modelsState,
    initialSelection,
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
    ...(initialSelection && !reconciled && !subscriptionSignedOut
      ? { initialSelection: true }
      : {}),
    ...(reconciled ? { reconciled: true } : {}),
    ...(subscriptionSignedOut ? { subscriptionSignedOut: true } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function withEffortInitialSelection(
  data: unknown,
  beforeFirstPrompt: boolean,
): unknown {
  if (!isRecord(data)) return data;
  // Transcript pages can carry a flat update instead of a session notification.
  const update = isRecord(data['update']) ? data['update'] : data;
  if (update['sessionUpdate'] !== 'config_option_update') return data;
  const meta = update['_meta'];
  if (!isRecord(meta)) return data;

  const initial =
    beforeFirstPrompt && Boolean(meta['qwenReasoningEffortChange']);
  if (!initial && !('qwenInitialSelection' in meta)) return data;
  const nextMeta = { ...meta };
  if (initial) {
    nextMeta['qwenInitialSelection'] = true;
  } else {
    delete nextMeta['qwenInitialSelection'];
  }
  const next = { ...update, _meta: nextMeta };
  return update === data ? next : { ...data, update: next };
}

export function publishReasoningEffortUpdateFromResponse(
  entry: {
    events: { publish(event: Record<string, unknown>): void };
    sessionId: string;
    hasAdmittedPrompt: boolean;
    activePromptId?: string;
  },
  response: { configOptions?: unknown; _meta?: unknown },
  options: { previousEffort?: string; originatorClientId?: string } = {},
): void {
  const nextEffort = resolveReasoningEffortFromConfigOptions(
    response.configOptions,
  );
  if (!nextEffort || nextEffort === options.previousEffort) return;
  const update = {
    sessionUpdate: 'config_option_update',
    configOptions: response.configOptions,
    _meta: {
      ...(isRecord(response._meta) ? response._meta : {}),
      qwenReasoningEffortChange: {
        ...(options.previousEffort ? { previous: options.previousEffort } : {}),
        next: nextEffort,
      },
    },
  };
  entry.events.publish({
    type: 'session_update',
    ...(entry.activePromptId ? { promptId: entry.activePromptId } : {}),
    data: withEffortInitialSelection(
      { sessionId: entry.sessionId, update },
      !entry.hasAdmittedPrompt,
    ),
    ...(options.originatorClientId
      ? { originatorClientId: options.originatorClientId }
      : {}),
  });
}
