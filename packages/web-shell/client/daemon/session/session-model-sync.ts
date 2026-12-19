/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonConnectionState } from './types.js';
import type {
  DaemonEvent,
  DaemonSessionContextStatus,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import {
  beginModelStateRead,
  getModelStateOrder,
  mapProviderStatus,
  mapSessionContextModels,
  mergeModelMetadata,
  recordModelStateOrder,
} from './mappers.js';

export function startMetadataModelRead(
  readRecovery: boolean,
): number | undefined {
  return readRecovery ? beginModelStateRead() : undefined;
}

export function maybeRefreshConfigOnModelSwitch(
  event: DaemonEvent,
  replayingEvents: boolean,
  activeWorkspaceScoped: boolean,
  refreshConfig: () => void,
): void {
  if (event.type !== 'model_switched' || replayingEvents) return;
  const data = event.data as unknown;
  if (
    activeWorkspaceScoped &&
    data &&
    typeof data === 'object' &&
    (data as Record<string, unknown>)['subscriptionSignedOut'] === true
  ) {
    return;
  }
  refreshConfig();
}

export function adoptMetadataModelContext(
  current: DaemonConnectionState,
  context: DaemonSessionContextStatus | undefined,
  configCurrent: boolean,
  readOrder: number | undefined,
  recoverySnapshotCurrent: boolean,
  activeSessionId: string,
): {
  staleMetadataModelState: boolean;
  acceptedMetadataContext: DaemonSessionContextStatus | undefined;
  recovery: DaemonSessionContextStatus['recovery'];
} {
  const staleMetadataModelState =
    context !== undefined &&
    configCurrent &&
    readOrder !== undefined &&
    current.context?.sessionId === context.sessionId &&
    getModelStateOrder(current.context.state.models) > readOrder;
  const acceptedMetadataContext =
    configCurrent && context !== undefined && !staleMetadataModelState
      ? context
      : undefined;
  if (acceptedMetadataContext && readOrder !== undefined) {
    recordModelStateOrder(acceptedMetadataContext.state.models, readOrder);
  }
  const recovery =
    recoverySnapshotCurrent && !staleMetadataModelState
      ? context?.recovery
      : ((current.context?.sessionId === activeSessionId
          ? current.context.recovery
          : undefined) ??
        (context?.recovery
          ? { ...context.recovery, canContinue: false }
          : undefined));
  return { staleMetadataModelState, acceptedMetadataContext, recovery };
}

type MappedModels = NonNullable<ReturnType<typeof mapSessionContextModels>>;

export function applyModelRefreshToConnection(
  current: DaemonConnectionState,
  {
    isCurrent,
    sessionId,
    readOnly,
    status,
    providers,
    refreshed,
    models,
    currentModel,
    priorModelMutation,
    modelMutationGeneration,
    modelReadOrder,
  }: {
    isCurrent: (state: DaemonConnectionState) => boolean;
    sessionId: string;
    readOnly: boolean;
    status: DaemonSessionContextStatus;
    providers: DaemonWorkspaceProvidersStatus;
    refreshed: ReturnType<typeof mapSessionContextModels>;
    models: Pick<MappedModels, 'models'>;
    currentModel: string | undefined;
    priorModelMutation: number;
    modelMutationGeneration: number;
    modelReadOrder: number;
  },
): DaemonConnectionState {
  if (!isCurrent(current)) return current;
  if (
    current.context?.sessionId === sessionId &&
    getModelStateOrder(current.context.state.models) >= modelReadOrder
  ) {
    const preserved = mapSessionContextModels(current.context);
    const preservedState = current.context.state.models as
      | Record<string, unknown>
      | undefined;
    const hasPreservedCatalog =
      preserved !== undefined &&
      (preserved.models.length > 0 ||
        Array.isArray(preservedState?.['availableModels']));
    const preservedModels =
      preserved && hasPreservedCatalog
        ? mergeModelMetadata(preserved.models, [
            ...mapProviderStatus(providers).models,
            ...(current.providers
              ? mapProviderStatus(current.providers).models
              : []),
            ...(current.models ?? []),
          ])
        : current.models;
    return {
      ...current,
      providers,
      ...(preserved
        ? {
            models: hasPreservedCatalog ? preservedModels : current.models,
            contextWindow: preserved.contextWindow ?? current.contextWindow,
          }
        : {}),
    };
  }
  const currentContext = current.context;
  const appliesContext =
    priorModelMutation === modelMutationGeneration &&
    (currentContext
      ? readOnly || current.currentModel === refreshed?.currentModel
      : !readOnly && status.sessionId === sessionId);
  if (appliesContext) {
    recordModelStateOrder(status.state.models, modelReadOrder);
  }
  return {
    ...current,
    providers,
    models: models.models,
    ...(appliesContext
      ? {
          context: {
            ...(currentContext ?? status),
            state: {
              ...(currentContext?.state ?? status.state),
              ...(readOnly && currentContext
                ? {
                    _meta: {
                      ...currentContext.state._meta,
                      authType: status.state._meta?.['authType'],
                    },
                  }
                : {}),
              models: status.state.models,
            },
          },
        }
      : {}),
    contextWindow:
      models.models.find((model) => model.id === current.currentModel)
        ?.contextWindow ?? current.contextWindow,
    ...((readOnly ||
      (models.models.length === 0 && !providers.current?.authType)) &&
    priorModelMutation === modelMutationGeneration
      ? {
          currentModel,
          contextWindow:
            models.models.find((model) => model.id === currentModel)
              ?.contextWindow ??
            (current.currentModel === currentModel
              ? current.contextWindow
              : undefined),
          reasoning:
            current.currentModel === currentModel
              ? current.reasoning
              : undefined,
        }
      : {}),
  };
}
