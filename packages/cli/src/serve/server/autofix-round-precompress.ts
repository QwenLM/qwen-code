/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const AUTOFIX_PRECOMPRESS_DEFAULT_RATIO = 0.65;
export const AUTOFIX_PRECOMPRESS_MIN_RATIO = 0.2;
export const AUTOFIX_PRECOMPRESS_MAX_RATIO = 0.95;
export const AUTOFIX_PRECOMPRESS_DEFAULT_COOLDOWN_MS = 300_000;
export const AUTOFIX_PRECOMPRESS_DEFAULT_TIMEOUT_MS = 60_000;
export const AUTOFIX_PRECOMPRESS_DEFAULT_MAX_TRACKED_SESSIONS = 1_000;

export const AUTOFIX_PR_OPERATOR_SETTING_KEYS = [
  'serve.autofixPr',
  'autofixPr',
  'autofixPr.defaultInstructions',
  'autofixPr.auditOnStart',
  'autofixPr.maxPushes',
  'autofixPr.autoCompressBeforeRound',
  'autofixPr.autoCompressContextRatio',
] as const;

const AUTOFIX_PR_OPERATOR_SETTING_KEY_SET = new Set<string>(
  AUTOFIX_PR_OPERATOR_SETTING_KEYS,
);

const MAX_MODEL_ID_LENGTH = 256;
const MAX_FALLBACK_MODELS = 8;
const MAX_INSTRUCTIONS_LENGTH = 2_000;
const MIN_CONCURRENT_ROUNDS = 1;
const MAX_CONCURRENT_ROUNDS = 16;
const MIN_ESCALATE_FAILURES = 1;
const MAX_ESCALATE_FAILURES = 10;
const MIN_REPAIR_COOLDOWN_MS = 5_000;
const MAX_REPAIR_COOLDOWN_MS = 3_600_000;
const MIN_MAX_PUSHES = 1;
const MAX_MAX_PUSHES = 100;
const MIN_AUDIT_CLEAN_ROUNDS = 1;
const MAX_AUDIT_CLEAN_ROUNDS = 5;
const MIN_AUDIT_ROUNDS = 1;
const MAX_AUDIT_ROUNDS = 10;
const MIN_CONCURRENT_AUDITS = 1;
const MAX_CONCURRENT_AUDITS = 8;
const MIN_AUDIT_TIMEOUT_MS = 60_000;
const MAX_AUDIT_TIMEOUT_MS = 3_600_000;
const MIN_TRUSTED_MARKER_CHARS = 4;
const MAX_TRUSTED_MARKER_CHARS = 200;
const MAX_TRUSTED_MARKERS = 32;

const ON_MERGED_VALUES = new Set(['notify_only', 'safe_closeout']);
const AUDIT_EFFORT_VALUES = new Set([
  'default',
  'none',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
]);
const KNOWN_SERVE_KEYS = new Set([
  'centralDriver',
  'maxConcurrentRounds',
  'onMerged',
  'deleteMergedBranch',
  'repair',
  'audit',
]);
const KNOWN_REPAIR_KEYS = new Set([
  'modelServiceId',
  'fallbackModelServiceIds',
  'escalationModelServiceId',
  'escalateAfterConsecutiveFailures',
  'cooldownMs',
]);
const KNOWN_AUDIT_KEYS = new Set([
  'enabled',
  'modelServiceId',
  'fallbackModelServiceIds',
  'reasoningEffort',
  'openEndedCleanRounds',
  'maxAuditRounds',
  'adversarial',
  'maxConcurrentAudits',
  'auditTimeoutMs',
]);
const KNOWN_AUTOFIX_ROUND_KEYS = new Set([
  'defaultInstructions',
  'auditOnStart',
  'maxPushes',
  'autoCompressBeforeRound',
  'autoCompressContextRatio',
  'trustedBotReportMarkers',
]);
const FORBIDDEN_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export interface AutofixRoundPrecompressConfig {
  readonly autoCompressBeforeRound: boolean;
  readonly autoCompressContextRatio: number;
}

export interface AutofixRoundPrecompressInput {
  sessionId: string;
  workspaceCwd: string;
  isIdle: boolean;
  contextUsageRatio?: number | null;
  config?: Partial<AutofixRoundPrecompressConfig>;
  signal?: AbortSignal;
}

export interface AutofixRoundPrecompressDeps {
  compactSession: (
    sessionId: string,
    context: { workspaceCwd: string; signal: AbortSignal },
  ) => Promise<void>;
  getConfig?: (
    workspaceCwd: string,
  ) =>
    | Partial<AutofixRoundPrecompressConfig>
    | undefined
    | Promise<Partial<AutofixRoundPrecompressConfig> | undefined>;
  minCooldownMs?: number;
  timeoutMs?: number;
  maxTrackedSessions?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export type AutofixRoundPrecompressSkipReason =
  | 'disabled'
  | 'session_busy'
  | 'below_threshold'
  | 'cooldown'
  | 'in_flight'
  | 'aborted';

export type AutofixRoundPrecompressFailReason = 'timeout' | 'aborted' | 'error';

export type AutofixRoundPrecompressResult =
  | {
      action: 'skipped';
      reason: AutofixRoundPrecompressSkipReason;
      threshold?: number;
      ratioBefore?: number;
      cooldownRemainingMs?: number;
    }
  | {
      action: 'compressed';
      ratioBefore: number;
      threshold: number;
      durationMs: number;
    }
  | {
      action: 'failed';
      reason: AutofixRoundPrecompressFailReason;
      ratioBefore: number;
      threshold: number;
      durationMs: number;
      error?: string;
    };

export interface AutofixRoundPrecompressStats {
  attempts: number;
  compressed: number;
  failed: number;
  timedOut: number;
  skipped: {
    disabled: number;
    sessionBusy: number;
    belowThreshold: number;
    cooldown: number;
    inFlight: number;
    aborted: number;
  };
  trackedCooldowns: number;
  inFlightCount: number;
}

export interface AutofixRoundPrecompressor {
  maybePreCompress: (
    input: AutofixRoundPrecompressInput,
  ) => Promise<AutofixRoundPrecompressResult>;
  resetSessionCooldown: (sessionId: string) => boolean;
  clearCooldowns: () => void;
  getStats: () => AutofixRoundPrecompressStats;
}

export interface MaybePreCompressAutofixSessionOptions
  extends AutofixRoundPrecompressInput,
    AutofixRoundPrecompressDeps {
  cooldownMap?: Map<string, number>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAnyControlChars(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

function hasDisallowedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      return true;
    }
  }
  return false;
}

function checkPlainObjectKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  pathLabel: string,
): string | undefined {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !allowed.has(key)) {
      return `${pathLabel} contains unsupported key "${key}"`;
    }
  }
  return undefined;
}

function validateBoundedInt(
  value: unknown,
  pathLabel: string,
  min: number,
  max: number,
): string | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value)
  ) {
    return `${pathLabel} must be an integer between ${min} and ${max}`;
  }
  if (value < min || value > max) {
    return `${pathLabel} must be between ${min} and ${max}`;
  }
  return undefined;
}

function validateModelServiceId(
  value: unknown,
  pathLabel: string,
  allowEmpty: boolean,
): string | undefined {
  if (typeof value !== 'string') {
    return `${pathLabel} must be a string`;
  }
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) {
    return `${pathLabel} must not be empty`;
  }
  if (trimmed.length > MAX_MODEL_ID_LENGTH) {
    return `${pathLabel} exceeds ${MAX_MODEL_ID_LENGTH}-character limit`;
  }
  if (hasAnyControlChars(value)) {
    return `${pathLabel} must not contain control characters`;
  }
  return undefined;
}

function validateFallbackModelList(
  value: unknown,
  pathLabel: string,
): string | undefined {
  if (!Array.isArray(value)) {
    return `${pathLabel} must be an array of model service IDs`;
  }
  if (value.length > MAX_FALLBACK_MODELS) {
    return `${pathLabel} may contain at most ${MAX_FALLBACK_MODELS} entries`;
  }
  for (let i = 0; i < value.length; i++) {
    const err = validateModelServiceId(value[i], `${pathLabel}[${i}]`, false);
    if (err) return err;
  }
  return undefined;
}

function validateDefaultInstructions(
  value: unknown,
  pathLabel: string,
): string | undefined {
  if (typeof value !== 'string') {
    return `${pathLabel} must be a string`;
  }
  if (value.length > MAX_INSTRUCTIONS_LENGTH) {
    return `${pathLabel} exceeds ${MAX_INSTRUCTIONS_LENGTH}-character limit`;
  }
  if (hasDisallowedMultilineControlChars(value)) {
    return `${pathLabel} must not contain control characters`;
  }
  return undefined;
}

function validateAutoCompressRatio(
  value: unknown,
  pathLabel: string,
): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return `${pathLabel} must be a finite number between ${AUTOFIX_PRECOMPRESS_MIN_RATIO} and ${AUTOFIX_PRECOMPRESS_MAX_RATIO}`;
  }
  if (
    value < AUTOFIX_PRECOMPRESS_MIN_RATIO ||
    value > AUTOFIX_PRECOMPRESS_MAX_RATIO
  ) {
    return `${pathLabel} must be between ${AUTOFIX_PRECOMPRESS_MIN_RATIO} and ${AUTOFIX_PRECOMPRESS_MAX_RATIO}`;
  }
  return undefined;
}

function validateServeAutofixPrObject(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return 'serve.autofixPr must be an object';
  }
  const keyErr = checkPlainObjectKeys(
    value,
    KNOWN_SERVE_KEYS,
    'serve.autofixPr',
  );
  if (keyErr) return keyErr;

  if (
    value['centralDriver'] !== undefined &&
    typeof value['centralDriver'] !== 'boolean'
  ) {
    return 'serve.autofixPr.centralDriver must be a boolean';
  }
  if (value['maxConcurrentRounds'] !== undefined) {
    const err = validateBoundedInt(
      value['maxConcurrentRounds'],
      'serve.autofixPr.maxConcurrentRounds',
      MIN_CONCURRENT_ROUNDS,
      MAX_CONCURRENT_ROUNDS,
    );
    if (err) return err;
  }
  if (
    value['onMerged'] !== undefined &&
    (typeof value['onMerged'] !== 'string' ||
      !ON_MERGED_VALUES.has(value['onMerged']))
  ) {
    return 'serve.autofixPr.onMerged must be one of: notify_only, safe_closeout';
  }
  if (
    value['deleteMergedBranch'] !== undefined &&
    typeof value['deleteMergedBranch'] !== 'boolean'
  ) {
    return 'serve.autofixPr.deleteMergedBranch must be a boolean';
  }

  if (value['repair'] !== undefined) {
    const repair = value['repair'];
    if (!isPlainRecord(repair)) {
      return 'serve.autofixPr.repair must be an object';
    }
    const repairKeyErr = checkPlainObjectKeys(
      repair,
      KNOWN_REPAIR_KEYS,
      'serve.autofixPr.repair',
    );
    if (repairKeyErr) return repairKeyErr;
    if (repair['modelServiceId'] !== undefined) {
      const err = validateModelServiceId(
        repair['modelServiceId'],
        'serve.autofixPr.repair.modelServiceId',
        true,
      );
      if (err) return err;
    }
    if (repair['fallbackModelServiceIds'] !== undefined) {
      const err = validateFallbackModelList(
        repair['fallbackModelServiceIds'],
        'serve.autofixPr.repair.fallbackModelServiceIds',
      );
      if (err) return err;
    }
    if (repair['escalationModelServiceId'] !== undefined) {
      const err = validateModelServiceId(
        repair['escalationModelServiceId'],
        'serve.autofixPr.repair.escalationModelServiceId',
        true,
      );
      if (err) return err;
    }
    if (repair['escalateAfterConsecutiveFailures'] !== undefined) {
      const err = validateBoundedInt(
        repair['escalateAfterConsecutiveFailures'],
        'serve.autofixPr.repair.escalateAfterConsecutiveFailures',
        MIN_ESCALATE_FAILURES,
        MAX_ESCALATE_FAILURES,
      );
      if (err) return err;
    }
    if (repair['cooldownMs'] !== undefined) {
      const err = validateBoundedInt(
        repair['cooldownMs'],
        'serve.autofixPr.repair.cooldownMs',
        MIN_REPAIR_COOLDOWN_MS,
        MAX_REPAIR_COOLDOWN_MS,
      );
      if (err) return err;
    }
  }

  if (value['audit'] !== undefined) {
    const audit = value['audit'];
    if (!isPlainRecord(audit)) {
      return 'serve.autofixPr.audit must be an object';
    }
    const auditKeyErr = checkPlainObjectKeys(
      audit,
      KNOWN_AUDIT_KEYS,
      'serve.autofixPr.audit',
    );
    if (auditKeyErr) return auditKeyErr;
    if (
      audit['enabled'] !== undefined &&
      typeof audit['enabled'] !== 'boolean'
    ) {
      return 'serve.autofixPr.audit.enabled must be a boolean';
    }
    if (audit['modelServiceId'] !== undefined) {
      const err = validateModelServiceId(
        audit['modelServiceId'],
        'serve.autofixPr.audit.modelServiceId',
        true,
      );
      if (err) return err;
    }
    if (audit['fallbackModelServiceIds'] !== undefined) {
      const err = validateFallbackModelList(
        audit['fallbackModelServiceIds'],
        'serve.autofixPr.audit.fallbackModelServiceIds',
      );
      if (err) return err;
    }
    if (
      audit['reasoningEffort'] !== undefined &&
      (typeof audit['reasoningEffort'] !== 'string' ||
        !AUDIT_EFFORT_VALUES.has(audit['reasoningEffort']))
    ) {
      return 'serve.autofixPr.audit.reasoningEffort must be one of: default, none, low, medium, high, max, xhigh';
    }
    if (audit['openEndedCleanRounds'] !== undefined) {
      const err = validateBoundedInt(
        audit['openEndedCleanRounds'],
        'serve.autofixPr.audit.openEndedCleanRounds',
        MIN_AUDIT_CLEAN_ROUNDS,
        MAX_AUDIT_CLEAN_ROUNDS,
      );
      if (err) return err;
    }
    if (audit['maxAuditRounds'] !== undefined) {
      const err = validateBoundedInt(
        audit['maxAuditRounds'],
        'serve.autofixPr.audit.maxAuditRounds',
        MIN_AUDIT_ROUNDS,
        MAX_AUDIT_ROUNDS,
      );
      if (err) return err;
    }
    if (
      audit['adversarial'] !== undefined &&
      typeof audit['adversarial'] !== 'boolean'
    ) {
      return 'serve.autofixPr.audit.adversarial must be a boolean';
    }
    if (audit['maxConcurrentAudits'] !== undefined) {
      const err = validateBoundedInt(
        audit['maxConcurrentAudits'],
        'serve.autofixPr.audit.maxConcurrentAudits',
        MIN_CONCURRENT_AUDITS,
        MAX_CONCURRENT_AUDITS,
      );
      if (err) return err;
    }
    if (audit['auditTimeoutMs'] !== undefined) {
      const err = validateBoundedInt(
        audit['auditTimeoutMs'],
        'serve.autofixPr.audit.auditTimeoutMs',
        MIN_AUDIT_TIMEOUT_MS,
        MAX_AUDIT_TIMEOUT_MS,
      );
      if (err) return err;
    }
  }

  return undefined;
}

function validateAutofixPrObject(value: unknown): string | undefined {
  if (!isPlainRecord(value)) {
    return 'autofixPr must be an object';
  }
  const keyErr = checkPlainObjectKeys(
    value,
    KNOWN_AUTOFIX_ROUND_KEYS,
    'autofixPr',
  );
  if (keyErr) return keyErr;

  if (value['defaultInstructions'] !== undefined) {
    const err = validateDefaultInstructions(
      value['defaultInstructions'],
      'autofixPr.defaultInstructions',
    );
    if (err) return err;
  }
  if (
    value['auditOnStart'] !== undefined &&
    typeof value['auditOnStart'] !== 'boolean'
  ) {
    return 'autofixPr.auditOnStart must be a boolean';
  }
  if (value['maxPushes'] !== undefined) {
    const err = validateBoundedInt(
      value['maxPushes'],
      'autofixPr.maxPushes',
      MIN_MAX_PUSHES,
      MAX_MAX_PUSHES,
    );
    if (err) return err;
  }
  if (
    value['autoCompressBeforeRound'] !== undefined &&
    typeof value['autoCompressBeforeRound'] !== 'boolean'
  ) {
    return 'autofixPr.autoCompressBeforeRound must be a boolean';
  }
  if (value['autoCompressContextRatio'] !== undefined) {
    const err = validateAutoCompressRatio(
      value['autoCompressContextRatio'],
      'autofixPr.autoCompressContextRatio',
    );
    if (err) return err;
  }
  if (value['trustedBotReportMarkers'] !== undefined) {
    const markers = value['trustedBotReportMarkers'];
    if (!Array.isArray(markers)) {
      return 'autofixPr.trustedBotReportMarkers must be an array of strings';
    }
    if (markers.length > MAX_TRUSTED_MARKERS) {
      return `autofixPr.trustedBotReportMarkers may contain at most ${MAX_TRUSTED_MARKERS} entries`;
    }
    for (let i = 0; i < markers.length; i++) {
      const item = markers[i];
      if (typeof item !== 'string') {
        return `autofixPr.trustedBotReportMarkers[${i}] must be a string`;
      }
      const trimmed = item.trim();
      if (
        trimmed.length < MIN_TRUSTED_MARKER_CHARS ||
        trimmed.length > MAX_TRUSTED_MARKER_CHARS ||
        hasAnyControlChars(item)
      ) {
        return `autofixPr.trustedBotReportMarkers[${i}] must be ${MIN_TRUSTED_MARKER_CHARS}..${MAX_TRUSTED_MARKER_CHARS} characters without control characters`;
      }
    }
  }
  return undefined;
}

export function isAutofixPrOperatorSettingKey(key: string): boolean {
  return AUTOFIX_PR_OPERATOR_SETTING_KEY_SET.has(key);
}

export function isAutofixPrRestrictedKey(key: string): boolean {
  return (
    key === 'serve.autofixPr' ||
    key.startsWith('serve.autofixPr.') ||
    key === 'autofixPr' ||
    key.startsWith('autofixPr.')
  );
}

export function validateAutofixPrSettingValue(
  key: string,
  value: unknown,
): string | undefined {
  switch (key) {
    case 'serve.autofixPr':
      return validateServeAutofixPrObject(value);
    case 'autofixPr':
      return validateAutofixPrObject(value);
    case 'autofixPr.defaultInstructions':
      return validateDefaultInstructions(value, key);
    case 'autofixPr.auditOnStart':
    case 'autofixPr.autoCompressBeforeRound':
      return typeof value === 'boolean'
        ? undefined
        : `${key} must be a boolean`;
    case 'autofixPr.maxPushes':
      return validateBoundedInt(value, key, MIN_MAX_PUSHES, MAX_MAX_PUSHES);
    case 'autofixPr.autoCompressContextRatio':
      return validateAutoCompressRatio(value, key);
    default:
      return undefined;
  }
}

export function clampAutofixPrecompressRatio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return AUTOFIX_PRECOMPRESS_DEFAULT_RATIO;
  }
  return Math.min(
    AUTOFIX_PRECOMPRESS_MAX_RATIO,
    Math.max(AUTOFIX_PRECOMPRESS_MIN_RATIO, value),
  );
}

export function resolveAutofixRoundPrecompressConfig(
  raw?: unknown,
): AutofixRoundPrecompressConfig {
  if (!isPlainRecord(raw)) {
    return {
      autoCompressBeforeRound: false,
      autoCompressContextRatio: AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
    };
  }
  return {
    autoCompressBeforeRound: raw['autoCompressBeforeRound'] === true,
    autoCompressContextRatio: clampAutofixPrecompressRatio(
      raw['autoCompressContextRatio'],
    ),
  };
}

function normalizeNonNegativeMs(
  value: number | undefined,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function normalizePositiveMs(
  value: number | undefined,
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function normalizeMaxTrackedSessions(value: number | undefined): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 1
  ) {
    return AUTOFIX_PRECOMPRESS_DEFAULT_MAX_TRACKED_SESSIONS;
  }
  return value;
}

function setCooldownBounded(
  map: Map<string, number>,
  sessionId: string,
  timestamp: number,
  maxTrackedSessions: number,
  minCooldownMs: number,
): void {
  map.delete(sessionId);
  if (minCooldownMs <= 0) return;
  if (map.size >= maxTrackedSessions) {
    for (const [key, recordedAt] of map) {
      const elapsed = timestamp - recordedAt;
      if (elapsed < 0 || elapsed >= minCooldownMs) {
        map.delete(key);
      }
    }
  }
  map.set(sessionId, timestamp);
  while (map.size > maxTrackedSessions) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function createInternalPrecompressor(
  deps: AutofixRoundPrecompressDeps,
  cooldownMap: Map<string, number>,
): AutofixRoundPrecompressor {
  const minCooldownMs = normalizeNonNegativeMs(
    deps.minCooldownMs,
    AUTOFIX_PRECOMPRESS_DEFAULT_COOLDOWN_MS,
  );
  const timeoutMs = normalizePositiveMs(
    deps.timeoutMs,
    AUTOFIX_PRECOMPRESS_DEFAULT_TIMEOUT_MS,
  );
  const maxTrackedSessions = normalizeMaxTrackedSessions(
    deps.maxTrackedSessions,
  );
  const now = deps.now ?? Date.now;
  const safeLog = (message: string) => {
    try {
      deps.log?.(message);
    } catch {
      // Logging errors must never break fail-open pre-compression.
    }
  };

  const inFlight = new Set<string>();
  const stats = {
    attempts: 0,
    compressed: 0,
    failed: 0,
    timedOut: 0,
    skipped: {
      disabled: 0,
      sessionBusy: 0,
      belowThreshold: 0,
      cooldown: 0,
      inFlight: 0,
      aborted: 0,
    },
  };

  const maybePreCompress = async (
    input: AutofixRoundPrecompressInput,
  ): Promise<AutofixRoundPrecompressResult> => {
    const normalizedRatio =
      typeof input.contextUsageRatio === 'number' &&
      Number.isFinite(input.contextUsageRatio) &&
      input.contextUsageRatio >= 0
        ? input.contextUsageRatio
        : undefined;

    let rawConfig: Partial<AutofixRoundPrecompressConfig> | undefined =
      input.config;
    if (rawConfig === undefined && deps.getConfig) {
      try {
        rawConfig = await deps.getConfig(input.workspaceCwd);
      } catch (err) {
        stats.attempts += 1;
        stats.failed += 1;
        const message = formatErrorMessage(err);
        safeLog(
          `Autofix round pre-compress config load failed for ${input.sessionId}: ${message}`,
        );
        return {
          action: 'failed',
          reason: 'error',
          ratioBefore: normalizedRatio ?? 0,
          threshold: AUTOFIX_PRECOMPRESS_DEFAULT_RATIO,
          durationMs: 0,
          error: message,
        };
      }
    }

    const config = resolveAutofixRoundPrecompressConfig(rawConfig);
    const threshold = config.autoCompressContextRatio;

    if (!config.autoCompressBeforeRound) {
      stats.skipped.disabled += 1;
      return { action: 'skipped', reason: 'disabled', threshold };
    }

    if (!input.isIdle) {
      stats.skipped.sessionBusy += 1;
      return {
        action: 'skipped',
        reason: 'session_busy',
        threshold,
        ...(normalizedRatio !== undefined
          ? { ratioBefore: normalizedRatio }
          : {}),
      };
    }

    if (normalizedRatio === undefined || normalizedRatio < threshold) {
      stats.skipped.belowThreshold += 1;
      return {
        action: 'skipped',
        reason: 'below_threshold',
        threshold,
        ...(normalizedRatio !== undefined
          ? { ratioBefore: normalizedRatio }
          : {}),
      };
    }

    if (input.signal?.aborted) {
      stats.skipped.aborted += 1;
      return {
        action: 'skipped',
        reason: 'aborted',
        threshold,
        ratioBefore: normalizedRatio,
      };
    }

    if (inFlight.has(input.sessionId)) {
      stats.skipped.inFlight += 1;
      return {
        action: 'skipped',
        reason: 'in_flight',
        threshold,
        ratioBefore: normalizedRatio,
      };
    }

    if (minCooldownMs > 0) {
      const lastAttemptAt = cooldownMap.get(input.sessionId);
      if (lastAttemptAt !== undefined) {
        const elapsed = now() - lastAttemptAt;
        if (elapsed >= 0 && elapsed < minCooldownMs) {
          stats.skipped.cooldown += 1;
          return {
            action: 'skipped',
            reason: 'cooldown',
            threshold,
            ratioBefore: normalizedRatio,
            cooldownRemainingMs: minCooldownMs - elapsed,
          };
        }
        cooldownMap.delete(input.sessionId);
      }
    }

    const startedAt = now();
    stats.attempts += 1;
    inFlight.add(input.sessionId);

    const controller = new AbortController();
    let timedOut = false;
    let externallyAborted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let rejectOnExternalAbort: ((err: Error) => void) | undefined;

    const externalAbortPromise = new Promise<never>((_resolve, reject) => {
      rejectOnExternalAbort = reject;
    });
    // Suppress unhandled rejection if this race branch never wins.
    externalAbortPromise.catch(() => {});

    const onExternalAbort = () => {
      externallyAborted = true;
      const err = new Error('Autofix pre-compression aborted');
      controller.abort(input.signal?.reason ?? err);
      rejectOnExternalAbort?.(err);
    };

    if (input.signal) {
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error(
          `Autofix pre-compression timed out after ${timeoutMs}ms`,
        );
        controller.abort(err);
        reject(err);
      }, timeoutMs);
    });
    timeoutPromise.catch(() => {});

    try {
      const compactPromise = Promise.resolve().then(() =>
        deps.compactSession(input.sessionId, {
          workspaceCwd: input.workspaceCwd,
          signal: controller.signal,
        }),
      );
      // Prevent late rejection from surfacing as an unhandledRejection if
      // timeout or abort wins the race first.
      compactPromise.catch(() => {});

      await Promise.race([
        compactPromise,
        timeoutPromise,
        externalAbortPromise,
      ]);

      const finishedAt = now();
      setCooldownBounded(
        cooldownMap,
        input.sessionId,
        finishedAt,
        maxTrackedSessions,
        minCooldownMs,
      );
      stats.compressed += 1;
      return {
        action: 'compressed',
        ratioBefore: normalizedRatio,
        threshold,
        durationMs: Math.max(0, finishedAt - startedAt),
      };
    } catch (err) {
      const finishedAt = now();
      setCooldownBounded(
        cooldownMap,
        input.sessionId,
        finishedAt,
        maxTrackedSessions,
        minCooldownMs,
      );
      stats.failed += 1;
      if (timedOut) stats.timedOut += 1;
      const reason: AutofixRoundPrecompressFailReason = timedOut
        ? 'timeout'
        : externallyAborted
          ? 'aborted'
          : 'error';
      const message = formatErrorMessage(err);
      safeLog(
        `Autofix round pre-compress ${reason} for ${input.sessionId} (ratio=${normalizedRatio.toFixed(2)}, threshold=${threshold.toFixed(2)}): ${message}`,
      );
      return {
        action: 'failed',
        reason,
        ratioBefore: normalizedRatio,
        threshold,
        durationMs: Math.max(0, finishedAt - startedAt),
        error: message,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onExternalAbort);
      }
      inFlight.delete(input.sessionId);
    }
  };

  return {
    maybePreCompress,
    resetSessionCooldown(sessionId: string): boolean {
      return cooldownMap.delete(sessionId);
    },
    clearCooldowns(): void {
      cooldownMap.clear();
    },
    getStats(): AutofixRoundPrecompressStats {
      return {
        attempts: stats.attempts,
        compressed: stats.compressed,
        failed: stats.failed,
        timedOut: stats.timedOut,
        skipped: { ...stats.skipped },
        trackedCooldowns: cooldownMap.size,
        inFlightCount: inFlight.size,
      };
    },
  };
}

export function createAutofixRoundPrecompressor(
  deps: AutofixRoundPrecompressDeps,
): AutofixRoundPrecompressor {
  return createInternalPrecompressor(deps, new Map<string, number>());
}

export async function maybePreCompressAutofixSession(
  options: MaybePreCompressAutofixSessionOptions,
): Promise<AutofixRoundPrecompressResult> {
  const precompressor = createInternalPrecompressor(
    options,
    options.cooldownMap ?? new Map<string, number>(),
  );
  return precompressor.maybePreCompress(options);
}

export interface CentralDriverPrecompressRuntime {
  bridge: {
    getSessionSummary?: (sessionId: string) =>
      | {
          hasActivePrompt?: boolean;
          pendingPromptCount?: number;
        }
      | undefined;
    getSessionContextUsageStatus?: (sessionId: string) => Promise<
      | {
          usage?: {
            totalTokens?: number;
            contextWindowSize?: number;
          };
        }
      | undefined
    >;
  };
  generationGuard?: { assertOpen: () => void };
}

export interface CentralDriverPrecompressHookDeps {
  readUserAutofixPrConfig: (workspaceCwd: string) => unknown | Promise<unknown>;
  admitCompressPrompt: (input: {
    runtime: CentralDriverPrecompressRuntime;
    sessionId: string;
    prKey: string;
    signal: AbortSignal;
  }) => Promise<void>;
  log?: (message: string) => void;
  minCooldownMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export function createCentralDriverPrecompressHook(
  deps: CentralDriverPrecompressHookDeps,
): (input: {
  runtime: CentralDriverPrecompressRuntime;
  sessionId: string;
  workspaceCwd: string;
  prKey: string;
}) => Promise<AutofixRoundPrecompressResult> {
  const activeContextBySession = new Map<
    string,
    { runtime: CentralDriverPrecompressRuntime; prKey: string }
  >();
  const precompressor = createAutofixRoundPrecompressor({
    compactSession: async (sessionId, { signal }) => {
      const ctx = activeContextBySession.get(sessionId);
      if (!ctx) return;
      ctx.runtime.generationGuard?.assertOpen();
      await deps.admitCompressPrompt({
        runtime: ctx.runtime,
        sessionId,
        prKey: ctx.prKey,
        signal,
      });
    },
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.minCooldownMs !== undefined
      ? { minCooldownMs: deps.minCooldownMs }
      : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });

  return async ({ runtime, sessionId, workspaceCwd, prKey }) => {
    let rawConfig: unknown;
    try {
      rawConfig = await deps.readUserAutofixPrConfig(workspaceCwd);
    } catch {
      return { action: 'skipped', reason: 'disabled' };
    }
    const config = resolveAutofixRoundPrecompressConfig(rawConfig);
    if (!config.autoCompressBeforeRound) {
      return { action: 'skipped', reason: 'disabled' };
    }
    let summary:
      | { hasActivePrompt?: boolean; pendingPromptCount?: number }
      | undefined;
    if (typeof runtime.bridge.getSessionSummary === 'function') {
      try {
        summary = runtime.bridge.getSessionSummary(sessionId);
      } catch {
        summary = undefined;
      }
    }
    const isIdle =
      summary !== undefined &&
      !summary.hasActivePrompt &&
      (summary.pendingPromptCount ?? 0) === 0;
    if (!isIdle) {
      return { action: 'skipped', reason: 'session_busy' };
    }
    let contextUsageRatio: number | undefined;
    if (typeof runtime.bridge.getSessionContextUsageStatus === 'function') {
      try {
        const status =
          await runtime.bridge.getSessionContextUsageStatus(sessionId);
        const total = status?.usage?.totalTokens;
        const windowSize = status?.usage?.contextWindowSize;
        if (
          typeof total === 'number' &&
          Number.isFinite(total) &&
          typeof windowSize === 'number' &&
          Number.isFinite(windowSize) &&
          windowSize > 0
        ) {
          contextUsageRatio = total / windowSize;
        }
      } catch {
        contextUsageRatio = undefined;
      }
    }
    const context = { runtime, prKey };
    const ownsContext = !activeContextBySession.has(sessionId);
    if (ownsContext) {
      activeContextBySession.set(sessionId, context);
    }
    try {
      return await precompressor.maybePreCompress({
        sessionId,
        workspaceCwd,
        isIdle,
        contextUsageRatio,
        config,
      });
    } finally {
      if (ownsContext && activeContextBySession.get(sessionId) === context) {
        activeContextBySession.delete(sessionId);
      }
    }
  };
}
