/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import type { TurnModelOverride } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { DAEMON_TURN_MODEL_OVERRIDE_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { RUNTIME_SNAPSHOT_PREFIX } from '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js';
import { classifyRestrictedTurnFailure } from '@qwen-code/acp-protocol/child/turn-model-failure.js';
import type { LoadedSettings } from '../../config/settings.js';
import {
  ACP_ROUTE_ID_PREFIX,
  parseAcpModelOption,
  resolveAcpModelOption,
} from '../../utils/acpModelUtils.js';
import {
  applyReasoningSelection,
  clearReasoningRequestOverrides,
  getGptReasoningOverrideState,
  isReasoningOffBySavedPreference,
  isSystemReasoningPolicyDisabled,
  isSystemReasoningPolicyEnabled,
  REASONING_EFFORT_DEFAULT,
  validateReasoningSelection,
  type ModelReasoningConfiguration,
} from '../model-configuration.js';

export { classifyRestrictedTurnFailure };

const MAX_MODEL_SERVICE_ID_LENGTH = 256;
const INBOX_HTTP_PREFIX = 'inbox-http:';
const EFFORT_SET = new Set<string>(REASONING_EFFORT_TIERS);

export interface TurnModelOverrideDeps {
  config: Config;
  settings?: LoadedSettings;
  getDefaultReasoningConfig: () => ContentGeneratorConfig['reasoning'];
  buildConfigOptions: (
    config: Config,
    defaultReasoning: ContentGeneratorConfig['reasoning'],
  ) => SessionConfigOption[];
  getModelReasoningConfiguration: (
    config: Config,
  ) => ModelReasoningConfiguration | undefined;
  resolveReasoningForModel: (
    config: Config,
    generation: ContentGeneratorConfig,
  ) => Parameters<typeof validateReasoningSelection>[4];
}

function isCallerCausedModelRefusal(error: Error): boolean {
  return (
    /^Model '[\s\S]+' not found for authType '[\s\S]+'$/.test(error.message) ||
    /^(?:Image|Voice|Realtime)-only model '[\s\S]+' cannot be used as the primary model$/.test(
      error.message,
    )
  );
}

function cloneRecord<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') {
    return value;
  }
  return structuredClone(value);
}

export function parseTurnModelOverride(
  raw: unknown,
): TurnModelOverride | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== 'modelServiceId' && key !== 'reasoningEffort') {
      return undefined;
    }
  }
  const rawModelId = obj['modelServiceId'];
  if (
    typeof rawModelId !== 'string' ||
    rawModelId.length === 0 ||
    rawModelId.length > MAX_MODEL_SERVICE_ID_LENGTH * 2 ||
    /\p{Cc}/u.test(rawModelId)
  ) {
    return undefined;
  }
  const modelServiceId = rawModelId.trim();
  if (
    modelServiceId.length === 0 ||
    modelServiceId.length > MAX_MODEL_SERVICE_ID_LENGTH ||
    modelServiceId.startsWith(INBOX_HTTP_PREFIX)
  ) {
    return undefined;
  }
  const rawEffort = obj['reasoningEffort'];
  if (rawEffort === undefined) {
    return { modelServiceId };
  }
  if (typeof rawEffort !== 'string' || !EFFORT_SET.has(rawEffort)) {
    return undefined;
  }
  return {
    modelServiceId,
    reasoningEffort: rawEffort as ReasoningEffort,
  };
}

function throwConfigInvalid(message: string): never {
  throw RequestError.invalidParams(
    { errorKind: 'model_config_invalid' },
    message,
  );
}

function throwContextIncompatible(message: string): never {
  throw RequestError.invalidParams(
    { errorKind: 'model_context_incompatible' },
    message,
  );
}

/**
 * Applies a transient per-turn model and optional reasoningEffort override in
 * memory, executes `run`, and unconditionally restores the session's prior
 * model and reasoning state in `finally`. Never writes settings.json, never
 * appends a `session_model` transcript record, and never broadcasts model
 * updates.
 */
export async function withSessionTurnModelOverride<T>(
  deps: TurnModelOverrideDeps,
  override: TurnModelOverride,
  run: () => Promise<T>,
): Promise<T> {
  const { config, settings } = deps;
  const rawModelId = override.modelServiceId.trim();
  if (!rawModelId || rawModelId.startsWith(INBOX_HTTP_PREFIX)) {
    throwConfigInvalid('Invalid turn model override modelServiceId');
  }

  const configuredModels = config.getAllConfiguredModels?.() ?? [];
  const resolvedRoute = resolveAcpModelOption(rawModelId, configuredModels);
  if (!resolvedRoute && rawModelId.startsWith(ACP_ROUTE_ID_PREFIX)) {
    throwConfigInvalid(`Unknown or stale model route: "${rawModelId}"`);
  }
  const parsed = resolvedRoute ?? parseAcpModelOption(rawModelId);

  const previousAuthType = config.getAuthType?.();
  const previousModelId =
    config.getActiveRuntimeModelSnapshot?.()?.id ?? config.getModel?.();
  const previousBaseUrl = config.getCurrentModelRegistryBaseUrl?.();
  const selectedAuthType = parsed.authType ?? previousAuthType;
  if (!selectedAuthType) {
    throwConfigInvalid(
      `authType cannot be determined for modelId "${parsed.modelId}"`,
    );
  }

  const enforcedAuthType = settings?.merged.security?.auth?.enforcedType;
  const modelAuthType = parsed.modelId.startsWith(RUNTIME_SNAPSHOT_PREFIX)
    ? parsed.modelId.split('|', 3)[1]
    : selectedAuthType;
  if (enforcedAuthType && enforcedAuthType !== modelAuthType) {
    throwConfigInvalid('Authentication is restricted by policy.');
  }

  const initialGeneration = config.getContentGeneratorConfig?.();
  const previousGenerationState = initialGeneration
    ? {
        reasoning: cloneRecord(initialGeneration.reasoning),
        extra_body: cloneRecord(initialGeneration.extra_body),
        samplingParams: cloneRecord(initialGeneration.samplingParams),
      }
    : undefined;
  const previousRebuildable = config
    .getModelsConfig?.()
    ?.getGenerationConfig?.();
  const previousRebuildableReasoning = cloneRecord(
    previousRebuildable?.reasoning,
  );
  const previousGenReasoningSource =
    config.getContentGeneratorConfigSources?.()?.['reasoning'];
  const previousModelReasoningSource = config
    .getModelsConfig?.()
    ?.getGenerationConfigSources?.()?.['reasoning'];
  const previousReasoningEffort = config.getReasoningEffort?.();

  const targetBaseUrl = resolvedRoute?.baseUrl;
  const sameRoute =
    selectedAuthType === previousAuthType &&
    parsed.modelId === previousModelId &&
    (targetBaseUrl === undefined || targetBaseUrl === previousBaseUrl);

  let switched = false;
  let reasoningMutated = false;

  const restoreState = async () => {
    let restoreError: unknown;
    const recordRestoreError = (error: unknown) => {
      if (restoreError === undefined) restoreError = error;
    };
    let modelRestored = !switched;
    if (switched && previousAuthType && previousModelId) {
      const previousSwitchOptions =
        typeof previousBaseUrl === 'string' && previousBaseUrl.length > 0
          ? { baseUrl: previousBaseUrl }
          : undefined;
      try {
        await config.switchModel(
          previousAuthType,
          previousModelId,
          previousSwitchOptions,
        );
        modelRestored = true;
      } catch (error) {
        recordRestoreError(error);
      }
    }
    if (modelRestored && (switched || reasoningMutated)) {
      try {
        const restoredGeneration = config.getContentGeneratorConfig?.();
        if (restoredGeneration && previousGenerationState) {
          if (previousGenerationState.reasoning === undefined) {
            delete restoredGeneration.reasoning;
          } else {
            restoredGeneration.reasoning = cloneRecord(
              previousGenerationState.reasoning,
            );
          }
          if (previousGenerationState.extra_body === undefined) {
            delete restoredGeneration.extra_body;
          } else {
            restoredGeneration.extra_body = cloneRecord(
              previousGenerationState.extra_body,
            );
          }
          if (previousGenerationState.samplingParams === undefined) {
            delete restoredGeneration.samplingParams;
          } else {
            restoredGeneration.samplingParams = cloneRecord(
              previousGenerationState.samplingParams,
            );
          }
        }
        const restoredRebuildable = config
          .getModelsConfig?.()
          ?.getGenerationConfig?.();
        if (restoredRebuildable) {
          if (previousRebuildableReasoning === undefined) {
            delete restoredRebuildable.reasoning;
          } else {
            restoredRebuildable.reasoning = cloneRecord(
              previousRebuildableReasoning,
            );
          }
        }
        const liveGenSources = config.getContentGeneratorConfigSources?.();
        if (liveGenSources) {
          if (previousGenReasoningSource === undefined) {
            delete liveGenSources['reasoning'];
          } else {
            liveGenSources['reasoning'] = previousGenReasoningSource;
          }
        }
        const liveModelSources = config
          .getModelsConfig?.()
          ?.getGenerationConfigSources?.();
        if (liveModelSources) {
          if (previousModelReasoningSource === undefined) {
            delete liveModelSources['reasoning'];
          } else {
            liveModelSources['reasoning'] = previousModelReasoningSource;
          }
        }
        config.setReasoningEffort?.(previousReasoningEffort);
      } catch (error) {
        recordRestoreError(error);
      }
    }
    if (restoreError !== undefined) {
      const sessionId =
        typeof config.getSessionId === 'function'
          ? config.getSessionId()
          : 'unknown';
      const error = new Error(
        `Failed to restore session model state after turn model override (session ${sessionId})`,
        { cause: restoreError },
      );
      error.name = 'TurnModelOverrideRestoreError';
      throw error;
    }
  };

  try {
    if (!sameRoute) {
      if (selectedAuthType === AuthType.QWEN_SUBSCRIPTION && !resolvedRoute) {
        await config.refreshSubscriptionModels?.();
      }
      const requireCachedCredentials =
        selectedAuthType !== previousAuthType &&
        selectedAuthType === AuthType.QWEN_OAUTH;
      const switchOptions =
        targetBaseUrl !== undefined || requireCachedCredentials
          ? {
              ...(targetBaseUrl !== undefined
                ? { baseUrl: targetBaseUrl }
                : {}),
              ...(requireCachedCredentials
                ? { requireCachedCredentials: true }
                : {}),
            }
          : undefined;
      try {
        await config.switchModel(
          selectedAuthType,
          parsed.modelId,
          switchOptions,
        );
      } catch (error) {
        if (error instanceof Error && isCallerCausedModelRefusal(error)) {
          throwConfigInvalid(error.message);
        }
        throw error;
      }
      switched = true;
    }

    const generation = config.getContentGeneratorConfig?.();
    const defaultReasoning = deps.getDefaultReasoningConfig();
    const modelReasoning = deps.getModelReasoningConfiguration(config);
    const systemReasoningEnabled = isSystemReasoningPolicyEnabled(
      config,
      settings,
    );
    const effectiveDefaultReasoning =
      systemReasoningEnabled && defaultReasoning === false
        ? {}
        : defaultReasoning;

    if (override.reasoningEffort !== undefined) {
      if (!generation) {
        throwContextIncompatible(
          `Reasoning effort "${override.reasoningEffort}" cannot be verified without content generator configuration`,
        );
      }
      if (isSystemReasoningPolicyDisabled(config, settings)) {
        throwContextIncompatible(
          'Reasoning effort cannot be applied while thinking is disabled',
        );
      }
      if (
        generation.reasoning === false &&
        !modelReasoning &&
        !isReasoningOffBySavedPreference(config, settings, defaultReasoning)
      ) {
        throwContextIncompatible(
          'Reasoning effort cannot be applied while thinking is disabled',
        );
      }

      const option = deps
        .buildConfigOptions(config, defaultReasoning)
        .find(
          (
            candidate,
          ): candidate is Extract<SessionConfigOption, { type: 'select' }> =>
            candidate.id === 'reasoning_effort' && candidate.type === 'select',
        );
      let validated: ReturnType<typeof validateReasoningSelection>;
      try {
        validated = validateReasoningSelection(
          override.reasoningEffort,
          option,
          modelReasoning,
          generation,
          deps.resolveReasoningForModel(config, generation),
        );
      } catch (error) {
        throwContextIncompatible(
          error instanceof Error
            ? error.message
            : `Unsupported reasoning effort: ${override.reasoningEffort}`,
        );
      }

      reasoningMutated = true;
      if (
        (validated.raw === undefined || !validated.fixed) &&
        modelReasoning &&
        !modelReasoning.toggleOnly
      ) {
        clearReasoningRequestOverrides(generation, config);
      }
      applyReasoningSelection(
        config,
        validated.fixed ? REASONING_EFFORT_DEFAULT : validated.selected,
        effectiveDefaultReasoning,
        { toggleOnly: modelReasoning?.toggleOnly === true },
      );
      if (!modelReasoning) {
        config.setReasoningEffort?.(
          validated.selected === REASONING_EFFORT_DEFAULT ||
            validated.selected === 'none'
            ? undefined
            : validated.selected,
        );
      }

      const confirmedOption = deps
        .buildConfigOptions(config, effectiveDefaultReasoning)
        .find((candidate) => candidate.id === 'reasoning_effort');
      const confirmedValue = confirmedOption?.currentValue;
      const reasoningOverrideState = getGptReasoningOverrideState(
        generation,
        modelReasoning,
        config,
      );
      const blocked = Boolean(
        reasoningOverrideState?.blocksTierChange &&
          reasoningOverrideState.effort !== validated.selected,
      );
      if (confirmedValue !== validated.selected || blocked) {
        throwContextIncompatible(
          `Reasoning selection was not applied: ${override.reasoningEffort}`,
        );
      }
    } else if (switched || previousReasoningEffort !== undefined) {
      // Prevent the developer's manual effort (e.g. xhigh) from leaking onto a
      // default-effort pool member.
      reasoningMutated = true;
      applyReasoningSelection(
        config,
        REASONING_EFFORT_DEFAULT,
        effectiveDefaultReasoning,
        { toggleOnly: modelReasoning?.toggleOnly === true },
      );
      if (!modelReasoning) {
        config.setReasoningEffort?.(
          effectiveDefaultReasoning &&
            typeof effectiveDefaultReasoning === 'object'
            ? effectiveDefaultReasoning.effort
            : undefined,
        );
      }
    }

    return await run();
  } finally {
    await restoreState();
  }
}

export function extractTrustedTurnModelOverride(
  privateParentState: unknown,
  meta: Record<string, unknown>,
  restrictedOverride: TurnModelOverride | undefined,
): TurnModelOverride | undefined {
  const supplied = meta[DAEMON_TURN_MODEL_OVERRIDE_META_KEY];
  delete meta[DAEMON_TURN_MODEL_OVERRIDE_META_KEY];
  const trusted =
    privateParentState === 'trusted' && supplied !== undefined
      ? parseTurnModelOverride(supplied)
      : undefined;
  if (
    privateParentState === 'trusted' &&
    supplied !== undefined &&
    trusted === undefined
  ) {
    throwConfigInvalid('Invalid trusted ACP turn model override');
  }
  return restrictedOverride ?? trusted;
}

export interface TurnModelOverrideSessionLike {
  getConfig(): Config;
  getSettings?: () => LoadedSettings;
  getDefaultReasoningConfig(): ContentGeneratorConfig['reasoning'];
  runWithTurnModelOverrideFailFast?: <T>(run: () => Promise<T>) => Promise<T>;
}

export function runWithOptionalTurnModelOverride<T>(
  override: TurnModelOverride | undefined,
  session: TurnModelOverrideSessionLike,
  callbacks: Pick<
    TurnModelOverrideDeps,
    | 'buildConfigOptions'
    | 'getModelReasoningConfiguration'
    | 'resolveReasoningForModel'
  >,
  fn: () => Promise<T>,
): Promise<T> {
  if (!override) return fn();
  return withSessionTurnModelOverride(
    {
      config: session.getConfig(),
      settings: session.getSettings?.(),
      getDefaultReasoningConfig: () => session.getDefaultReasoningConfig(),
      ...callbacks,
    },
    override,
    () =>
      typeof session.runWithTurnModelOverrideFailFast === 'function'
        ? session.runWithTurnModelOverrideFailFast(fn)
        : fn(),
  );
}

export interface TurnModelFailFastGuard {
  readonly signal: AbortSignal;
  readonly error: RequestError | undefined;
  observeEvent(event: {
    type?: unknown;
    value?: unknown;
    text?: unknown;
    functionCall?: unknown;
    retryInfo?: { statusCode?: number; message?: string };
  }): boolean;
}

export function createTurnModelFailFastGuard(
  active: boolean,
  parentSignal: AbortSignal,
): TurnModelFailFastGuard {
  if (!active) {
    return {
      signal: parentSignal,
      error: undefined,
      observeEvent: () => false,
    };
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([parentSignal, controller.signal]);
  let producedOutput = false;
  let failFastError: RequestError | undefined;
  return {
    signal,
    get error() {
      return failFastError;
    },
    observeEvent(event) {
      const type = event.type;
      if (
        (type === LlmEventType.Content && Boolean(event.value)) ||
        (type === LlmEventType.Thought && Boolean(event.text)) ||
        type === LlmEventType.ToolCallPreparation ||
        (type === LlmEventType.ToolCallRequest && Boolean(event.functionCall))
      ) {
        producedOutput = true;
        return false;
      }
      if (
        type === LlmEventType.Retry &&
        !producedOutput &&
        !failFastError &&
        event.retryInfo
      ) {
        const retryMessage = event.retryInfo.message ?? 'Model request failed';
        const failureCode = classifyRestrictedTurnFailure({
          status: event.retryInfo.statusCode,
          message: retryMessage,
        });
        if (failureCode !== undefined) {
          failFastError = new RequestError(
            event.retryInfo.statusCode ?? -32603,
            retryMessage,
            { errorKind: failureCode },
          );
          controller.abort();
          return true;
        }
      }
      return false;
    },
  };
}
