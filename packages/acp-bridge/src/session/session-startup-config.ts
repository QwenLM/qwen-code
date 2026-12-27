/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  REASONING_EFFORT_TIERS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import { MAX_CRON_TASK_ROUTING_ID_LENGTH } from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import {
  extractAutomaticMemoryMeta,
  isValidSessionAutomaticMemoryPolicy,
  stripInternalAutomaticMemoryMeta,
} from '@qwen-code/qwen-code-core/memory/automatic-memory-policy.js';
export { extractAutomaticMemoryMeta, stripInternalAutomaticMemoryMeta };
import type { AcpSessionBridge } from '../bridgeTypes.js';
import {
  META_KEYS,
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
} from '@qwen-code/acp-protocol/child/meta-keys.js';

export {
  PERSIST_MODEL_REASONING_PREFERENCE_META_KEY,
  REASONING_SELECTION_PERSISTED_KEY_META_KEY,
  REASONING_SELECTION_PERSISTED_META_KEY,
  REASONING_SELECTION_PERSISTED_SCOPE_META_KEY,
};

export interface SessionStartupConfig {
  modelServiceId: string;
  reasoningEffort?: ReasoningEffort | 'default' | 'none';
}

export interface SessionStartupConfigApplied extends SessionStartupConfig {
  effectiveReasoning?:
    | { state: 'enabled'; effort?: ReasoningEffort }
    | { state: 'disabled' }
    | { state: 'provider-default' };
}

export class SessionStartupConfigError extends Error {
  override readonly name = 'SessionStartupConfigError';

  constructor(
    readonly code: 'invalid_startup_config' | 'startup_config_rejected',
    message: string,
    /**
     * The session the rejected selection was applied to. Present on
     * `startup_config_rejected` so a caller that never supplied an id (or
     * whose id the child did not honor) can still name the orphaned
     * recording for rollback; absent on `invalid_startup_config`, which is
     * raised before any session exists.
     */
    readonly sessionId?: string,
  ) {
    super(message);
  }
}

export function isSessionStartupConfigError(
  error: unknown,
): error is Pick<SessionStartupConfigError, 'code' | 'message' | 'sessionId'> {
  // Split bundles can load distinct constructors for the same error contract.
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    (error.code === 'invalid_startup_config' ||
      error.code === 'startup_config_rejected') &&
    'message' in error &&
    typeof error.message === 'string'
  );
}

function isReasoningSelection(
  value: unknown,
): value is NonNullable<SessionStartupConfig['reasoningEffort']> {
  return (
    typeof value === 'string' &&
    (value === 'default' ||
      value === 'none' ||
      REASONING_EFFORT_TIERS.some((tier) => tier === value))
  );
}

export function parseSessionStartupConfig(
  value: unknown,
  request: { modelServiceId?: unknown; sessionScope?: unknown } = {},
): SessionStartupConfig | undefined {
  if (value === undefined) return undefined;
  const config = value as Partial<SessionStartupConfig> | null;
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some(
      (key) => key !== 'modelServiceId' && key !== 'reasoningEffort',
    ) ||
    typeof config.modelServiceId !== 'string' ||
    !config.modelServiceId.trim() ||
    config.modelServiceId.length > MAX_CRON_TASK_ROUTING_ID_LENGTH ||
    // Control characters survive the trim and length checks and would
    // ride into core's refusal messages; refuse them at the boundary.
    /\p{Cc}/u.test(config.modelServiceId) ||
    (config.reasoningEffort !== undefined &&
      !isReasoningSelection(config.reasoningEffort)) ||
    request.modelServiceId !== undefined ||
    request.sessionScope === 'single'
  ) {
    throw new SessionStartupConfigError(
      'invalid_startup_config',
      'startupConfig requires modelServiceId (1-256 characters) and an optional valid reasoningEffort, without unknown fields, a legacy modelServiceId or single session scope.',
    );
  }
  return {
    modelServiceId: config.modelServiceId.trim(),
    ...(config.reasoningEffort !== undefined
      ? { reasoningEffort: config.reasoningEffort }
      : {}),
  };
}

function rejectInvalidSelection(error: unknown, sessionId: string): never {
  if (
    error === null ||
    typeof error !== 'object' ||
    !('code' in error) ||
    !('message' in error) ||
    typeof error.message !== 'string'
  ) {
    throw error;
  }
  // Only a deterministic parameter rejection is a definite, client-caused
  // refusal: the child maps its own caller-caused setter refusals (an
  // unknown or media-only primary model, an unsupported effort) to
  // invalidParams. Internal errors (-32603) also carry auth, credential,
  // timeout and transport failures — uncertain outcomes that stay unmapped.
  if (error.code === -32602) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      error.message,
      sessionId,
    );
  }
  throw error;
}

export type ReasoningSelectionPersistedKey =
  | 'model.preferences'
  | 'model.reasoningEffort';

export interface ApplySessionStartupConfigOptions {
  persistReasoningPreference?: boolean;
  onReasoningPersisted?: (
    scope?: 'user' | 'workspace',
    settingsKey?: ReasoningSelectionPersistedKey,
  ) => void;
}

export async function applySessionStartupConfig(
  bridge: Pick<AcpSessionBridge, 'setSessionConfigOption'>,
  sessionId: string,
  config: SessionStartupConfig,
  options?: ApplySessionStartupConfigOptions,
): Promise<SessionStartupConfigApplied> {
  const model = await bridge
    .setSessionConfigOption(sessionId, {
      sessionId,
      configId: 'model',
      value: config.modelServiceId,
    })
    .catch((error: unknown) => rejectInvalidSelection(error, sessionId));
  const modelServiceId = model.configOptions?.find(
    (option) => option.id === 'model',
  )?.currentValue;
  if (typeof modelServiceId !== 'string' || !modelServiceId) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'The session did not confirm its model selection.',
      sessionId,
    );
  }
  if (config.reasoningEffort === undefined) return { modelServiceId };
  const result = await bridge
    .setSessionConfigOption(sessionId, {
      sessionId,
      configId: 'reasoning_effort',
      value: config.reasoningEffort,
      ...(options?.persistReasoningPreference === true
        ? { _meta: { [PERSIST_MODEL_REASONING_PREFERENCE_META_KEY]: true } }
        : {}),
    })
    .catch((error: unknown) => rejectInvalidSelection(error, sessionId));
  const reasoning = result.configOptions?.find(
    (option) => option.id === 'reasoning_effort',
  );
  const currentModel = result.configOptions?.find(
    (option) => option.id === 'model',
  )?.currentValue;
  const selection = reasoning?.currentValue;
  if (
    currentModel !== modelServiceId ||
    !isReasoningSelection(selection) ||
    (config.reasoningEffort !== 'default' &&
      selection !== config.reasoningEffort)
  ) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'The session did not confirm its model and reasoning selection.',
      sessionId,
    );
  }
  if (
    options?.persistReasoningPreference === true &&
    result._meta?.[REASONING_SELECTION_PERSISTED_META_KEY] === true
  ) {
    const rawScope =
      result._meta?.[REASONING_SELECTION_PERSISTED_SCOPE_META_KEY];
    const scope =
      rawScope === 'workspace' || rawScope === 'user' ? rawScope : undefined;
    const settingsKey =
      result._meta?.[REASONING_SELECTION_PERSISTED_KEY_META_KEY] ===
      'model.reasoningEffort'
        ? 'model.reasoningEffort'
        : 'model.preferences';
    options.onReasoningPersisted?.(scope, settingsKey);
  }
  const meta = reasoning?._meta?.[META_KEYS.reasoning];
  const toggleOnly =
    meta !== null &&
    typeof meta === 'object' &&
    'toggleOnly' in meta &&
    meta.toggleOnly === true;
  return {
    modelServiceId,
    reasoningEffort: config.reasoningEffort,
    effectiveReasoning:
      selection === 'none'
        ? { state: 'disabled' }
        : selection === 'default'
          ? toggleOnly
            ? { state: 'enabled' }
            : { state: 'provider-default' }
          : { state: 'enabled', effort: selection },
  };
}

export function validateStartupPlanMode(req: {
  planMode?: unknown;
  approvalMode?: string;
  sessionScope?: string;
}): void {
  if (req.planMode === undefined) return;
  if (typeof req.planMode !== 'boolean') {
    throw new Error(
      '`planMode` must be a boolean with a non-plan approvalMode',
    );
  }
  if (!req.planMode) return;
  if (!req.approvalMode || req.approvalMode === 'plan') {
    throw new Error(
      '`planMode` must be a boolean with a non-plan approvalMode',
    );
  }
  if (req.sessionScope === 'single') {
    throw new Error('`planMode` cannot be combined with sessionScope "single"');
  }
}

export function validateStartupAutomaticMemory(req: {
  automaticMemory?: unknown;
  sessionScope?: string;
}): void {
  if (req.automaticMemory === undefined) return;
  if (!isValidSessionAutomaticMemoryPolicy(req.automaticMemory)) {
    throw new Error(
      '`automaticMemory` must be "default" or "off" when provided',
    );
  }
  if (req.automaticMemory === 'off' && req.sessionScope === 'single') {
    throw new Error(
      '`automaticMemory` "off" cannot be combined with sessionScope "single"',
    );
  }
}

export async function confirmStartupAutomaticMemory(
  requested: 'default' | 'off' | undefined,
  entry: {
    sessionId: string;
    automaticMemory?: 'on' | 'off';
    automaticMemoryOptOut?: boolean;
  },
  closeUnconfirmed: () => Promise<void>,
  onTeardownFailed?: () => void,
): Promise<void> {
  if (requested !== 'off') return;
  if (entry.automaticMemory !== 'off') {
    try {
      await closeUnconfirmed();
    } catch {
      onTeardownFailed?.();
    }
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'Agent did not confirm automaticMemory "off".',
      entry.sessionId,
    );
  }
  entry.automaticMemoryOptOut = true;
}

export function resolveStartupScope(
  req: {
    sessionId?: string;
    planMode?: unknown;
    automaticMemory?: unknown;
    sessionScope?: string;
    approvalMode?: string;
  },
  startupConfig: SessionStartupConfig | undefined,
  defaultScope: 'single' | 'thread',
): 'single' | 'thread' {
  validateStartupPlanMode(req);
  validateStartupAutomaticMemory(req);
  return req.sessionId !== undefined ||
    startupConfig !== undefined ||
    req.planMode === true ||
    req.automaticMemory === 'off'
    ? 'thread'
    : ((req.sessionScope as 'single' | 'thread' | undefined) ?? defaultScope);
}

export function parseStartupOptions(
  req: {
    sessionId?: string;
    planMode?: unknown;
    automaticMemory?: unknown;
    sessionScope?: string;
    approvalMode?: string;
    startupConfig?: unknown;
    modelServiceId?: unknown;
  },
  defaultScope: 'single' | 'thread',
): {
  startupConfig: SessionStartupConfig | undefined;
  effectiveScope: 'single' | 'thread';
} {
  const startupConfig = parseSessionStartupConfig(req.startupConfig, req);
  const effectiveScope = resolveStartupScope(req, startupConfig, defaultScope);
  return { startupConfig, effectiveScope };
}

/**
 * Attests both halves of the create-time plan contract: the child entered plan
 * AND kept the requested execution policy. Throws `startup_config_rejected`
 * carrying the session id so the create route rolls the persisted recording
 * back — a plain Error would leave a 409-conflicting or listed phantom session.
 */
export function assertStartupPlanModeApplied(
  planMode: boolean | undefined,
  approvalMode: string | undefined,
  applied: { mode: string; planExecutionMode?: string },
  session: { sessionId: string },
): void {
  if (planMode !== true) return;
  if (applied.mode !== 'plan') {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'Agent did not confirm Plan mode.',
      session.sessionId,
    );
  }
  if (applied.planExecutionMode !== approvalMode) {
    throw new SessionStartupConfigError(
      'startup_config_rejected',
      'Agent did not confirm the requested Plan execution mode.',
      session.sessionId,
    );
  }
}

export function modelIdFromConfigOptionResponse(response: {
  configOptions?: unknown;
}): string | undefined {
  const options = response.configOptions as
    | Array<{ id?: string; currentValue?: unknown }>
    | undefined;
  const current = options?.find(
    (option) => option.id === 'model',
  )?.currentValue;
  return typeof current === 'string' && current.length > 0
    ? current
    : undefined;
}
