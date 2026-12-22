/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonConnectionState } from './types.js';
import type {
  DaemonEvent,
  DaemonSessionClient,
  DaemonSessionContextStatus,
  DaemonWorkspaceProvidersStatus,
} from '@qwen-code/sdk/daemon';
import {
  applyConfigOptions,
  applySessionConfigContext,
  beginModelStateRead,
  getFullContextOrder,
  getModelStateOrder,
  getPlanExecutionMode,
  isLatestModelStateRead,
  isModelsOnlyContext,
  isStaleModelMismatch,
  mapProviderStatus,
  mapSessionContextModels,
  mapSessionContextReasoning,
  markModelsOnlyContext,
  mergeModelMetadata,
  recordModelStateOrder,
} from './mappers.js';
import {
  getSessionConfigSync,
  type SessionConfigSyncMap,
} from './session-config-sync.js';
import { withActionTimeout } from '../timing.js';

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

export function isFreshMetadataReadCurrent(
  isFreshEmptySession: boolean,
  configCurrent: boolean,
  context: DaemonSessionContextStatus | undefined,
  readOrder: number | undefined,
): boolean {
  return (
    isFreshEmptySession &&
    configCurrent &&
    context !== undefined &&
    readOrder !== undefined &&
    isLatestModelStateRead(readOrder)
  );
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
  nextContext: DaemonSessionContextStatus | undefined;
  recovery: DaemonSessionContextStatus['recovery'];
} {
  const currentModelsState =
    context !== undefined && current.context?.sessionId === context.sessionId
      ? current.context.state.models
      : undefined;
  const currentModelsOrder = getModelStateOrder(currentModelsState);
  const staleMetadataModelState =
    currentModelsState !== undefined &&
    configCurrent &&
    readOrder !== undefined &&
    currentModelsOrder > readOrder;
  const rejectStaleFullContext =
    currentModelsState !== undefined &&
    context !== undefined &&
    configCurrent &&
    readOrder !== undefined &&
    (getFullContextOrder(currentModelsState) > readOrder ||
      (staleMetadataModelState &&
        isStaleModelMismatch(current.currentModel, context)));
  const acceptedMetadataContext =
    configCurrent && context !== undefined && !rejectStaleFullContext
      ? staleMetadataModelState
        ? {
            ...context,
            state: { ...context.state, models: currentModelsState },
          }
        : context
      : undefined;
  if (acceptedMetadataContext && readOrder !== undefined) {
    if (staleMetadataModelState) {
      recordModelStateOrder(currentModelsState, currentModelsOrder, readOrder);
    } else {
      recordModelStateOrder(
        acceptedMetadataContext.state.models,
        readOrder,
        readOrder,
      );
    }
  }
  const recovery =
    recoverySnapshotCurrent && !rejectStaleFullContext
      ? context?.recovery
      : ((current.context?.sessionId === activeSessionId
          ? current.context.recovery
          : undefined) ??
        (context?.recovery
          ? { ...context.recovery, canContinue: false }
          : undefined));
  const nextContext =
    acceptedMetadataContext ??
    current.context ??
    (context?.recovery
      ? {
          v: context.v,
          sessionId: context.sessionId,
          workspaceCwd: context.workspaceCwd,
          state: {},
        }
      : undefined);
  return {
    staleMetadataModelState,
    acceptedMetadataContext,
    nextContext,
    recovery,
  };
}

export function refreshModelContextAfterRewind({
  session,
  sessionRef,
  sessionConfigGeneration,
  getConnection,
  setConnection,
  isOwner,
  getModelMutationGeneration,
}: {
  session: DaemonSessionClient;
  sessionRef: { current: DaemonSessionClient | undefined };
  sessionConfigGeneration: SessionConfigSyncMap;
  getConnection: () => DaemonConnectionState;
  setConnection: (
    updater: (current: DaemonConnectionState) => DaemonConnectionState,
  ) => void;
  isOwner: (current?: DaemonConnectionState) => boolean;
  getModelMutationGeneration: () => number;
}): void {
  if (
    sessionRef.current !== session ||
    getConnection().sessionId !== session.sessionId
  ) {
    return;
  }
  const configState = getSessionConfigSync(sessionConfigGeneration, session);
  const configGeneration = configState.generation;
  const modelReadOrder = beginModelStateRead();
  const modelMutation = getModelMutationGeneration();
  void withActionTimeout(session.context(), 'Refresh model context timed out')
    .then((context) => {
      if (context.sessionId !== session.sessionId) return;
      setConnection((current) =>
        isOwner(current) &&
        getSessionConfigSync(sessionConfigGeneration, session) ===
          configState &&
        configState.generation === configGeneration &&
        configState.pendingWrites === 0 &&
        modelMutation === getModelMutationGeneration() &&
        sessionRef.current === session &&
        current.sessionId === session.sessionId
          ? applySessionConfigContext(
              current,
              context,
              current.models,
              modelReadOrder,
            )
          : current,
      );
    })
    .catch(() => undefined);
}

export function applyModelSelectionContext(
  current: DaemonConnectionState,
  context: DaemonSessionContextStatus | undefined,
  modelReadOrder: number,
): DaemonConnectionState {
  const currentModelsState =
    context !== undefined && current.context?.sessionId === context.sessionId
      ? current.context.state.models
      : undefined;
  const currentModelsOrder = getModelStateOrder(currentModelsState);
  const staleModelState =
    currentModelsState !== undefined && currentModelsOrder > modelReadOrder;
  const rejectStaleFullContext =
    currentModelsState !== undefined &&
    context !== undefined &&
    (getFullContextOrder(currentModelsState) > modelReadOrder ||
      (staleModelState && isStaleModelMismatch(current.currentModel, context)));
  const acceptedContext =
    context && !rejectStaleFullContext ? context : undefined;
  if (acceptedContext) {
    if (staleModelState) {
      recordModelStateOrder(
        currentModelsState,
        currentModelsOrder,
        modelReadOrder,
      );
    } else {
      recordModelStateOrder(
        acceptedContext.state.models,
        modelReadOrder,
        modelReadOrder,
      );
    }
  }
  const hasHydratedContext =
    current.context !== undefined && !isModelsOnlyContext(current.context);
  return {
    ...current,
    ...(acceptedContext
      ? applyConfigOptions(current, acceptedContext.state.configOptions ?? [])
      : context
        ? {}
        : { workflowModeStatus: 'unknown' as const }),
    context: acceptedContext
      ? {
          ...acceptedContext,
          state: staleModelState
            ? { ...acceptedContext.state, models: currentModelsState }
            : acceptedContext.state,
          recovery: hasHydratedContext
            ? current.context!.recovery
            : acceptedContext.recovery,
        }
      : current.context,
    reasoning: acceptedContext
      ? mapSessionContextReasoning(acceptedContext)
      : context
        ? current.reasoning
        : undefined,
  };
}

export function applyLoadedSessionContext(
  current: DaemonConnectionState,
  context: DaemonSessionContextStatus,
  modelsAtReadStart: DaemonConnectionState['models'],
  modelReadOrder: number,
  currentMode: string | undefined,
  incomingModel: string | undefined,
): DaemonConnectionState {
  const currentModelsState =
    current.context?.sessionId === context.sessionId
      ? current.context.state.models
      : undefined;
  const currentModelsOrder = getModelStateOrder(currentModelsState);
  const staleModelState =
    currentModelsState !== undefined && currentModelsOrder > modelReadOrder;
  const rejectStaleFullContext =
    currentModelsState !== undefined &&
    (getFullContextOrder(currentModelsState) > modelReadOrder ||
      (staleModelState && isStaleModelMismatch(current.currentModel, context)));
  if (rejectStaleFullContext && current.context) {
    return current;
  }
  if (staleModelState) {
    recordModelStateOrder(
      currentModelsState,
      currentModelsOrder,
      modelReadOrder,
    );
  } else {
    recordModelStateOrder(context.state.models, modelReadOrder, modelReadOrder);
  }
  const hasHydratedContext =
    current.context !== undefined && !isModelsOnlyContext(current.context);
  return {
    ...applyConfigOptions(current, context.state.configOptions ?? []),
    context: {
      ...context,
      state: staleModelState
        ? { ...context.state, models: currentModelsState }
        : context.state,
      recovery: hasHydratedContext
        ? current.context!.recovery
        : context.recovery,
    },
    currentMode: currentMode ?? current.currentMode,
    planExecutionMode:
      currentMode !== undefined
        ? getPlanExecutionMode(context)
        : current.planExecutionMode,
    currentModel:
      !staleModelState && current.models === modelsAtReadStart
        ? (incomingModel ?? current.currentModel)
        : current.currentModel,
    reasoning: mapSessionContextReasoning(context),
  };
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
  const modelMatches =
    current.currentModel === undefined ||
    current.currentModel === refreshed?.currentModel;
  const appliesContext =
    priorModelMutation === modelMutationGeneration &&
    (currentContext
      ? readOnly || current.currentModel === refreshed?.currentModel
      : status.sessionId === sessionId && (readOnly || modelMatches));
  if (appliesContext) {
    const prevFullContextOrder =
      currentContext?.sessionId === sessionId
        ? getFullContextOrder(currentContext.state.models)
        : 0;
    recordModelStateOrder(
      status.state.models,
      modelReadOrder,
      prevFullContextOrder,
    );
  }
  let nextContext: DaemonSessionContextStatus | undefined;
  if (appliesContext) {
    if (currentContext) {
      const merged = {
        ...currentContext,
        state: {
          ...currentContext.state,
          ...(readOnly
            ? {
                _meta: {
                  ...currentContext.state._meta,
                  authType: status.state._meta?.['authType'],
                },
              }
            : {}),
          models: status.state.models,
        },
      };
      // Spreading drops the WeakSet identity; a still-unhydrated placeholder
      // must stay marked so a later full read can restore `recovery`.
      nextContext = isModelsOnlyContext(currentContext)
        ? markModelsOnlyContext(merged)
        : merged;
    } else {
      nextContext = markModelsOnlyContext({
        v: status.v,
        sessionId: status.sessionId,
        workspaceCwd: status.workspaceCwd,
        state: {
          ...(readOnly && status.state._meta?.['authType'] !== undefined
            ? { _meta: { authType: status.state._meta['authType'] } }
            : {}),
          models: status.state.models,
        },
      });
    }
  }
  return {
    ...current,
    providers,
    models: models.models,
    ...(nextContext ? { context: nextContext } : {}),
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
