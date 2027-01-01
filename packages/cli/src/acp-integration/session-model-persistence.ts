/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Config,
  SessionModelRecordPayload,
  SessionRestoreProjection,
} from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import {
  buildRuntimeSnapshotId,
  stripRuntimeSnapshotPrefix,
} from '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { selectSubscriptionModel } from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import { RequestError } from '@agentclientprotocol/sdk';
import { pickAuthMethodsForAuthRequired } from './authMethods.js';

const debugLogger = createDebugLogger('SESSION_MODEL');
const AUTH_TYPES = new Set<string>(Object.values(AuthType));

function isAuthType(value: string): value is AuthType {
  return AUTH_TYPES.has(value);
}

function registryHonoredBaseUrl(
  config: Config,
  authType: AuthType,
  modelId: string,
  baseUrl: string | undefined,
): string | undefined {
  if (typeof baseUrl !== 'string' || !baseUrl) {
    return undefined;
  }
  return config.getResolvedModelConfig?.(authType, modelId, baseUrl)
    ? baseUrl
    : undefined;
}

export async function recordDaemonSessionModel(
  config: Config,
  payload: SessionModelRecordPayload,
): Promise<void> {
  const recording = config.getChatRecordingService?.();
  if (!recording?.recordSessionModel) return;
  try {
    await recording.recordSessionModel(payload);
  } catch (error) {
    debugLogger.debug('recordSessionModel failed', error);
  }
}

export interface SessionModelTransitionMeta {
  previousModelId?: string;
  previousReasoningEffort?: SessionModelRecordPayload['previousReasoningEffort'];
  nextReasoningEffort?: SessionModelRecordPayload['nextReasoningEffort'];
}

export interface SessionModelSwitchPayloadInput {
  reasoningEffort?: SessionModelRecordPayload['reasoningEffort'];
  modelId: string;
  authType: string;
  baseUrl?: string;
  isRuntime?: boolean;
  previousModelId?: string;
  previousReasoningEffort?: SessionModelRecordPayload['previousReasoningEffort'];
  nextReasoningEffort?: SessionModelRecordPayload['nextReasoningEffort'];
}

export function buildSessionModelSwitchPayload(
  input: SessionModelSwitchPayloadInput,
): SessionModelRecordPayload {
  const cleanPreviousModelId = input.previousModelId
    ? stripRuntimeSnapshotPrefix(input.previousModelId.trim())
    : undefined;
  const cleanModelId = stripRuntimeSnapshotPrefix(input.modelId.trim());
  const effortChanged =
    input.previousReasoningEffort !== undefined &&
    input.nextReasoningEffort !== undefined &&
    input.previousReasoningEffort !== input.nextReasoningEffort;
  return {
    ...(input.reasoningEffort
      ? { reasoningEffort: input.reasoningEffort }
      : {}),
    modelId: input.modelId,
    authType: input.authType,
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.isRuntime ? { isRuntime: true } : {}),
    ...(cleanPreviousModelId && cleanPreviousModelId !== cleanModelId
      ? { previousModelId: cleanPreviousModelId }
      : {}),
    ...(effortChanged
      ? {
          previousReasoningEffort: input.previousReasoningEffort,
          nextReasoningEffort: input.nextReasoningEffort,
        }
      : {}),
  };
}

export async function recordDaemonSessionModelFromConfig(
  config: Config,
  reasoningEffort?: SessionModelRecordPayload['reasoningEffort'],
  transition?: SessionModelTransitionMeta,
): Promise<void> {
  const modelId = config.getModel()?.trim();
  const authType = config.getAuthType();
  if (!modelId || !authType) return;
  const snapshot = config.getActiveRuntimeModelSnapshot?.();
  // `null` is the implicit-registry sentinel; do not coerce it to the resolved
  // default endpoint or restore can pick an explicit same-id route.
  const registryBaseUrl = snapshot
    ? undefined
    : config.getCurrentModelRegistryBaseUrl?.();
  await recordDaemonSessionModel(config, {
    modelId,
    authType,
    ...(typeof registryBaseUrl === 'string'
      ? { baseUrl: registryBaseUrl }
      : {}),
    ...(snapshot ? { isRuntime: true } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(transition?.previousModelId &&
    stripRuntimeSnapshotPrefix(transition.previousModelId.trim()) !==
      stripRuntimeSnapshotPrefix(modelId)
      ? { previousModelId: transition.previousModelId }
      : {}),
    ...(transition?.previousReasoningEffort !== undefined
      ? { previousReasoningEffort: transition.previousReasoningEffort }
      : {}),
    ...(transition?.nextReasoningEffort !== undefined
      ? { nextReasoningEffort: transition.nextReasoningEffort }
      : {}),
  });
}

function hasMatchingRuntimeSnapshot(
  config: Config,
  authType: string,
  modelId: string,
): boolean {
  const snapshot = config.getActiveRuntimeModelSnapshot?.();
  return snapshot?.authType === authType && snapshot.modelId === modelId;
}

function liveAuthType(config: Config): string | undefined {
  return (
    config.getAuthType() ?? config.getModelsConfig?.()?.getCurrentAuthType?.()
  );
}

function runtimeSnapshotIdentity(
  snapshot: { id?: string; authType?: string; modelId?: string } | undefined,
): string | undefined {
  if (!snapshot) return undefined;
  if (typeof snapshot.id === 'string' && snapshot.id) {
    return snapshot.id;
  }
  if (snapshot.authType && snapshot.modelId) {
    return buildRuntimeSnapshotId(snapshot.authType, snapshot.modelId);
  }
  return undefined;
}

function recordedRouteMatches(
  recorded: SessionModelRecordPayload | undefined,
  currentRegistryBaseUrl: string | null | undefined,
): boolean {
  if (!recorded || recorded.isRuntime) return true;
  const targetBaseUrl = recorded.baseUrl;
  if (targetBaseUrl === undefined) {
    return (
      currentRegistryBaseUrl === null || currentRegistryBaseUrl === undefined
    );
  }
  if (targetBaseUrl === '') {
    return (
      currentRegistryBaseUrl === null ||
      currentRegistryBaseUrl === undefined ||
      currentRegistryBaseUrl === ''
    );
  }
  return currentRegistryBaseUrl === targetBaseUrl;
}

export async function applyRestoredSessionModel(
  config: Config,
  projection: SessionRestoreProjection | undefined,
): Promise<void> {
  const recorded = projection?.runtime.recording.sessionModel;
  const fallbackModel = projection?.runtime.recording.lastAssistantModel;
  const recordedAuth = recorded?.authType?.trim();
  const authType = (
    recordedAuth && isAuthType(recordedAuth)
      ? recordedAuth
      : liveAuthType(config)
  )?.trim();
  const modelId = recorded?.modelId || fallbackModel;
  if (!modelId?.trim() || !authType || !isAuthType(authType)) return;

  const currentModel = stripRuntimeSnapshotPrefix(config.getModel() ?? '');
  const currentAuth = liveAuthType(config);
  const targetModel = stripRuntimeSnapshotPrefix(modelId.trim());
  const targetBaseUrl = recorded?.isRuntime
    ? undefined
    : registryHonoredBaseUrl(config, authType, targetModel, recorded?.baseUrl);
  const recordedRoute = recorded
    ? {
        ...recorded,
        ...(targetBaseUrl
          ? { baseUrl: targetBaseUrl }
          : { baseUrl: undefined }),
      }
    : undefined;
  const currentRegistryBaseUrl = config.getCurrentModelRegistryBaseUrl?.();
  const baseUrlMatches = recordedRouteMatches(
    recordedRoute,
    currentRegistryBaseUrl,
  );
  const currentRuntimeMatches = hasMatchingRuntimeSnapshot(
    config,
    authType,
    targetModel,
  );
  // Same id/auth/route is not a no-op when the record is implicit registry
  // but Config currently holds a same-id runtime snapshot.
  if (
    currentModel === targetModel &&
    currentAuth === authType &&
    baseUrlMatches &&
    !(recorded && !recorded.isRuntime && currentRuntimeMatches)
  ) {
    return;
  }

  const useRuntimeSnapshot =
    Boolean(recorded?.isRuntime) &&
    hasMatchingRuntimeSnapshot(config, authType, targetModel);
  const switchModelId = useRuntimeSnapshot
    ? buildRuntimeSnapshotId(authType, targetModel)
    : targetModel;
  const requireCachedCredentials =
    authType === AuthType.QWEN_OAUTH && currentAuth !== authType;
  const switchOptions =
    targetBaseUrl || requireCachedCredentials
      ? {
          ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : {}),
          ...(requireCachedCredentials
            ? { requireCachedCredentials: true }
            : {}),
        }
      : undefined;
  try {
    await config.switchModel(authType, switchModelId, switchOptions);
  } catch (error) {
    debugLogger.warn(
      `restore session model failed (${targetModel}/${authType}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export function getSessionModelRouteIdentity(config: Config): string {
  return (
    config.getModelPreferenceKey?.({ includeInactive: true }) ??
    [
      config.getAuthType?.(),
      config.getModel(),
      config.getCurrentModelRegistryBaseUrl?.() ?? '',
    ].join('|')
  );
}

export function restoredSessionModelMatches(
  config: Config,
  recorded: SessionModelRecordPayload | undefined,
): boolean {
  if (!recorded) return false;
  const authType = recorded.authType?.trim();
  const targetModel = stripRuntimeSnapshotPrefix(
    recorded.modelId?.trim() ?? '',
  );
  if (!authType || !isAuthType(authType) || !targetModel) return false;
  const currentModel = stripRuntimeSnapshotPrefix(config.getModel() ?? '');
  if (currentModel !== targetModel || liveAuthType(config) !== authType) {
    return false;
  }
  const targetBaseUrl = recorded.isRuntime
    ? undefined
    : registryHonoredBaseUrl(config, authType, targetModel, recorded.baseUrl);
  if (
    !recorded.isRuntime &&
    typeof recorded.baseUrl === 'string' &&
    recorded.baseUrl.length > 0 &&
    targetBaseUrl !== recorded.baseUrl
  ) {
    return false;
  }
  const baseUrlMatches = recordedRouteMatches(
    {
      ...recorded,
      ...(targetBaseUrl ? { baseUrl: targetBaseUrl } : { baseUrl: undefined }),
    },
    config.getCurrentModelRegistryBaseUrl?.(),
  );
  const runtimeMatches = hasMatchingRuntimeSnapshot(
    config,
    authType,
    targetModel,
  );
  return baseUrlMatches && (recorded.isRuntime || !runtimeMatches);
}

export async function restoreSessionModelThenAuthenticate(
  config: Config,
  projection: SessionRestoreProjection | undefined,
  authenticate: () => Promise<void>,
  subscriptionFallbackModel?: string,
  enforcedType?: AuthType | string,
  terminal = false,
): Promise<void> {
  const originalAuth = liveAuthType(config);
  const originalModel = config.getModel();
  const originalBaseUrl = config.getCurrentModelRegistryBaseUrl?.();
  const originalRuntimeSnapshot = config.getActiveRuntimeModelSnapshot?.();
  await applyRestoredSessionModel(config, projection);
  try {
    await authenticate();
  } catch (error) {
    if (
      liveAuthType(config) === originalAuth &&
      config.getModel() === originalModel &&
      (config.getCurrentModelRegistryBaseUrl?.() ?? undefined) ===
        (originalBaseUrl ?? undefined) &&
      runtimeSnapshotIdentity(config.getActiveRuntimeModelSnapshot?.()) ===
        runtimeSnapshotIdentity(originalRuntimeSnapshot)
    ) {
      throw error;
    }
    debugLogger.warn(
      'restored session model made authentication fail; retrying with settings model',
    );
    if (!originalAuth || !originalModel) {
      throw error;
    }
    let rollbackModelId =
      originalRuntimeSnapshot?.authType === originalAuth &&
      originalRuntimeSnapshot.modelId ===
        stripRuntimeSnapshotPrefix(originalModel)
        ? buildRuntimeSnapshotId(
            originalAuth,
            stripRuntimeSnapshotPrefix(originalModel),
          )
        : originalModel;
    if (
      originalAuth === AuthType.QWEN_SUBSCRIPTION &&
      subscriptionFallbackModel
    ) {
      try {
        const models = config
          .getAvailableModelsForAuthType(AuthType.QWEN_SUBSCRIPTION)
          .filter(
            (model) =>
              model.subscriptionChatModel !== false &&
              !model.imageOnly &&
              !model.voiceOnly &&
              !model.fastOnly &&
              !model.visionOnly,
          )
          .map((model) => model.id);
        rollbackModelId = selectSubscriptionModel(
          models,
          models.includes(originalModel)
            ? originalModel
            : subscriptionFallbackModel,
        );
      } catch (cause) {
        const authError = RequestError.authRequired(
          {
            authMethods: pickAuthMethodsForAuthRequired(
              originalAuth,
              enforcedType,
              terminal,
            ),
          },
          'Authentication failed: ' + (cause as Error).message,
        );
        authError.cause = cause;
        throw authError;
      }
    }
    try {
      await config.switchModel(
        originalAuth as AuthType,
        rollbackModelId,
        typeof originalBaseUrl === 'string'
          ? { baseUrl: originalBaseUrl }
          : undefined,
      );
    } catch {
      throw error;
    }
    await authenticate();
  }
}
