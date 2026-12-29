/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  RequestError,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk';
import type {
  RestrictedTurnFailureCode,
  TurnModelOverride,
} from '@qwen-code/acp-protocol/child/families/turn-control.js';
import { DAEMON_TURN_MODEL_OVERRIDE_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import type { Config, ContentGeneratorConfig } from '@qwen-code/qwen-code-core';
import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { RUNTIME_SNAPSHOT_PREFIX } from '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js';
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

const debugLogger = createDebugLogger('TURN_MODEL_OVERRIDE');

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
    try {
      if (switched && previousAuthType && previousModelId) {
        const previousSwitchOptions =
          typeof previousBaseUrl === 'string' && previousBaseUrl.length > 0
            ? { baseUrl: previousBaseUrl }
            : undefined;
        await config.switchModel(
          previousAuthType,
          previousModelId,
          previousSwitchOptions,
        );
      }
      if (switched || reasoningMutated) {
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
      }
    } catch (restoreError) {
      debugLogger.warn(
        'Failed to restore session model after turn model override',
        restoreError,
      );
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
      const blocked = Boolean(
        getGptReasoningOverrideState(generation, modelReasoning, config)
          ?.blocksTierChange,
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

function readNumericStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const obj = error as Record<string, unknown>;
  for (const key of ['status', 'statusCode']) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isInteger(val)) return val;
  }
  const response = obj['response'];
  if (response && typeof response === 'object') {
    const status = (response as Record<string, unknown>)['status'];
    if (typeof status === 'number' && Number.isInteger(status)) return status;
  }
  if (obj['cause']) return readNumericStatus(obj['cause']);
  return undefined;
}

function readErrorKindOrCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const obj = error as Record<string, unknown>;
  const data = obj['data'];
  if (data && typeof data === 'object') {
    const dataObj = data as Record<string, unknown>;
    if (typeof dataObj['errorKind'] === 'string') return dataObj['errorKind'];
    if (typeof dataObj['code'] === 'string') return dataObj['code'];
  }
  if (typeof obj['code'] === 'string') return obj['code'];
  if (obj['cause']) return readErrorKindOrCode(obj['cause']);
  return undefined;
}

function collectErrorText(error: unknown, depth = 0): string {
  if (depth > 3 || error === undefined || error === null) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) {
    const causeText = collectErrorText(error.cause, depth + 1);
    return causeText ? `${error.message} ${causeText}` : error.message;
  }
  if (typeof error === 'object') {
    const obj = error as Record<string, unknown>;
    const msg = typeof obj['message'] === 'string' ? obj['message'] : '';
    const causeText = collectErrorText(obj['cause'], depth + 1);
    return causeText ? `${msg} ${causeText}` : msg;
  }
  return '';
}

const QUOTA_RE =
  /insufficient[_ ]quota|quota[_ ]?(exceeded|exhausted|limit)|allocationquota|exceeded your current quota|billing[_ ]?(hard[_ ]?limit|not[_ ]?active)|out of (credits|quota)|credit balance|token[_ ]?plan.*quota|额度/i;
const RATE_LIMIT_RE =
  /\bhttp\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b|rate[_ -]?limit|too many requests|throttl(ed|ing)|requests per minute|\brpm\b|\btpm\b|concurrency limit/i;
const CONFIG_INVALID_RE =
  /model_not_found|\bunknown model\b|\bno such model\b|unknown or stale model route|invalid[_ ]api[_ ]key|authentication[_ ]?(failed|error)|unauthorized|not authorized|authType cannot be determined|\bnot registered\b|\bnot configured\b|restricted by policy/i;
const CONTEXT_INCOMPATIBLE_RE =
  /reasoning effort cannot be applied|reasoning is not supported|reasoning selection was not applied|unknown reasoning effort|unsupported reasoning effort|context[_ ]length[_ ]exceeded|maximum context length/i;
const SERVICE_UNAVAILABLE_RE =
  /\bhttp\s*(500|502|503|504|529)\b|\bstatus(?:\s+code)?\s*[:=]?\s*(500|502|503|504|529)\b|service[_ ]?unavailable|overloaded|temporarily unavailable|bad gateway|gateway timeout|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN/i;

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

export function classifyRestrictedTurnFailure(
  error: unknown,
): RestrictedTurnFailureCode | undefined {
  const code = readErrorKindOrCode(error)?.toLowerCase();
  const status = readNumericStatus(error);
  const text = collectErrorText(error);

  if (code === 'model_context_incompatible') return 'context_incompatible';
  if (code === 'model_config_invalid' || code === 'auth_type_enforced') {
    return 'config_invalid';
  }
  if (
    status === 402 ||
    code === 'insufficient_quota' ||
    code === 'quota_exceeded' ||
    code === 'billing_hard_limit_reached' ||
    code === 'throttling.allocationquota' ||
    QUOTA_RE.test(text)
  ) {
    return 'quota';
  }
  if (
    status === 401 ||
    status === 403 ||
    code === 'model_not_found' ||
    code === 'invalid_api_key' ||
    code === 'authentication_error' ||
    code === 'permission_error' ||
    CONFIG_INVALID_RE.test(text)
  ) {
    return 'config_invalid';
  }
  if (CONTEXT_INCOMPATIBLE_RE.test(text)) {
    return 'context_incompatible';
  }
  if (
    status === 429 ||
    code === 'rate_limit_exceeded' ||
    code === 'too_many_requests' ||
    RATE_LIMIT_RE.test(text)
  ) {
    return 'rate_limit';
  }
  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    code === 'service_unavailable' ||
    code === 'overloaded' ||
    code === 'econnrefused' ||
    code === 'econnreset' ||
    code === 'etimedout' ||
    code === 'enotfound' ||
    code === 'eai_again' ||
    SERVICE_UNAVAILABLE_RE.test(text)
  ) {
    return 'service_unavailable';
  }
  return undefined;
}
