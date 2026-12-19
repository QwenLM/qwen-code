/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonModelConfiguration } from '@qwen-code/sdk/daemon';
import type {
  DaemonSettingDescriptor,
  DaemonWorkspaceProviderStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';

export const SERVE_AUTOFIX_PR_SETTING_KEY = 'serve.autofixPr';
export const AUTOFIX_PR_SETTING_KEY = 'autofixPr';

export const AUTOFIX_PR_CARD_SETTING_KEYS: ReadonlySet<string> = new Set([
  SERVE_AUTOFIX_PR_SETTING_KEY,
  AUTOFIX_PR_SETTING_KEY,
  'autofixPr.defaultInstructions',
  'autofixPr.auditOnStart',
  'autofixPr.maxPushes',
  'autofixPr.autoCompressBeforeRound',
  'autofixPr.autoCompressContextRatio',
]);

export const AUTOFIX_MAX_CONCURRENT_ROUNDS_MIN = 1;
export const AUTOFIX_MAX_CONCURRENT_ROUNDS_MAX = 16;
export const AUTOFIX_MAX_CONCURRENT_ROUNDS_DEFAULT = 2;

export const AUTOFIX_MAX_FALLBACK_MODELS = 8;
export const AUTOFIX_MODEL_ID_MAX_LENGTH = 256;

export const AUTOFIX_ESCALATE_FAILURES_MIN = 1;
export const AUTOFIX_ESCALATE_FAILURES_MAX = 10;
export const AUTOFIX_ESCALATE_FAILURES_DEFAULT = 2;

export const AUTOFIX_MAX_PUSHES_MIN = 1;
export const AUTOFIX_MAX_PUSHES_MAX = 100;
export const AUTOFIX_MAX_PUSHES_DEFAULT = 20;

export const AUTOFIX_PRECOMPRESS_RATIO_MIN = 0.2;
export const AUTOFIX_PRECOMPRESS_RATIO_MAX = 0.95;
export const AUTOFIX_PRECOMPRESS_RATIO_DEFAULT = 0.65;

export const AUTOFIX_INSTRUCTIONS_MAX_CHARS = 2_000;

export const AUTOFIX_ON_MERGED_VALUES = [
  'notify_only',
  'safe_closeout',
] as const;
export type AutofixOnMergedMode = (typeof AUTOFIX_ON_MERGED_VALUES)[number];

export const AUTOFIX_AUDIT_REASONING_EFFORT_VALUES = [
  'default',
  'none',
  'low',
  'medium',
  'high',
  'max',
  'xhigh',
] as const;
export type AutofixAuditReasoningEffort =
  (typeof AUTOFIX_AUDIT_REASONING_EFFORT_VALUES)[number];

export interface AutofixServeRepairDraft {
  modelServiceId: string;
  fallbackModelServiceIds: string[];
  escalationModelServiceId: string;
  escalateAfterConsecutiveFailures: number;
}

export interface AutofixServeAuditDraft {
  enabled: boolean;
  modelServiceId: string;
  fallbackModelServiceIds: string[];
  reasoningEffort: AutofixAuditReasoningEffort;
  adversarial: boolean;
}

export interface AutofixServeSettingsDraft {
  centralDriver: boolean;
  maxConcurrentRounds: number;
  onMerged: AutofixOnMergedMode;
  deleteMergedBranch: boolean;
  repair: AutofixServeRepairDraft;
  audit: AutofixServeAuditDraft;
}

export interface AutofixRoundSettingsDraft {
  defaultInstructions: string;
  auditOnStart: boolean;
  maxPushes: number;
  autoCompressBeforeRound: boolean;
  autoCompressContextRatio: number;
}

export interface AutofixPrSettingsDraft {
  serve: AutofixServeSettingsDraft;
  round: AutofixRoundSettingsDraft;
}

export type AutofixPrFieldErrorKey =
  | 'maxConcurrentRounds'
  | 'repairModelServiceId'
  | 'repairFallbackModelServiceIds'
  | 'repairEscalationModelServiceId'
  | 'repairEscalateAfterConsecutiveFailures'
  | 'auditModelServiceId'
  | 'auditFallbackModelServiceIds'
  | 'defaultInstructions'
  | 'maxPushes'
  | 'autoCompressContextRatio';

export type AutofixPrFieldErrorCode =
  | 'maxConcurrentRoundsRange'
  | 'escalateFailuresRange'
  | 'maxPushesRange'
  | 'autoCompressRatioRange'
  | 'modelIdInvalid'
  | 'fallbacksTooMany'
  | 'instructionsTooLong'
  | 'instructionsInvalid';

export type AutofixPrSettingsValidationErrors = Partial<
  Record<AutofixPrFieldErrorKey, AutofixPrFieldErrorCode>
>;

export interface AutofixPrSettingsSavePlan {
  hasChanges: boolean;
  serveChanged: boolean;
  roundChanged: boolean;
  servePayload?: Record<string, unknown>;
  roundPayload?: Record<string, unknown>;
}

export interface AutofixModelOption {
  value: string;
  label: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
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

function parseIntInRange(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max
  ) {
    return value;
  }
  return fallback;
}

function parseRatioInRange(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const clamped = Math.min(
      AUTOFIX_PRECOMPRESS_RATIO_MAX,
      Math.max(AUTOFIX_PRECOMPRESS_RATIO_MIN, value),
    );
    return Math.round(clamped * 10_000) / 10_000;
  }
  return AUTOFIX_PRECOMPRESS_RATIO_DEFAULT;
}

function parseString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseModelId(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function parseFallbackModelList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > AUTOFIX_MODEL_ID_MAX_LENGTH ||
      hasControlChars(trimmed) ||
      seen.has(trimmed)
    ) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= AUTOFIX_MAX_FALLBACK_MODELS) break;
  }
  return out;
}

function readOperatorDescriptorValue(
  settings: readonly DaemonSettingDescriptor[],
  key: string,
): unknown {
  const descriptor = settings.find((item) => item.key === key);
  if (!descriptor) return undefined;
  return descriptor.values.user !== undefined
    ? descriptor.values.user
    : descriptor.values.effective;
}

export function hasAutofixPrSettingsDescriptors(
  settings: readonly DaemonSettingDescriptor[],
): boolean {
  return settings.some((item) => AUTOFIX_PR_CARD_SETTING_KEYS.has(item.key));
}

export function createDefaultAutofixPrSettingsDraft(): AutofixPrSettingsDraft {
  return {
    serve: {
      centralDriver: false,
      maxConcurrentRounds: AUTOFIX_MAX_CONCURRENT_ROUNDS_DEFAULT,
      onMerged: 'notify_only',
      deleteMergedBranch: false,
      repair: {
        modelServiceId: '',
        fallbackModelServiceIds: [],
        escalationModelServiceId: '',
        escalateAfterConsecutiveFailures: AUTOFIX_ESCALATE_FAILURES_DEFAULT,
      },
      audit: {
        enabled: false,
        modelServiceId: '',
        fallbackModelServiceIds: [],
        reasoningEffort: 'max',
        adversarial: true,
      },
    },
    round: {
      defaultInstructions: '',
      auditOnStart: false,
      maxPushes: AUTOFIX_MAX_PUSHES_DEFAULT,
      autoCompressBeforeRound: false,
      autoCompressContextRatio: AUTOFIX_PRECOMPRESS_RATIO_DEFAULT,
    },
  };
}

export function extractAutofixPrSettingsDraft(
  settings: readonly DaemonSettingDescriptor[],
): AutofixPrSettingsDraft {
  const defaults = createDefaultAutofixPrSettingsDraft();
  const rawServe = readOperatorDescriptorValue(
    settings,
    SERVE_AUTOFIX_PR_SETTING_KEY,
  );
  const serveRec = isPlainRecord(rawServe) ? rawServe : {};
  const repairRec = isPlainRecord(serveRec['repair']) ? serveRec['repair'] : {};
  const auditRec = isPlainRecord(serveRec['audit']) ? serveRec['audit'] : {};

  const onMerged: AutofixOnMergedMode =
    serveRec['onMerged'] === 'safe_closeout' ? 'safe_closeout' : 'notify_only';
  const rawEffort = auditRec['reasoningEffort'];
  const reasoningEffort: AutofixAuditReasoningEffort =
    typeof rawEffort === 'string' &&
    (AUTOFIX_AUDIT_REASONING_EFFORT_VALUES as readonly string[]).includes(
      rawEffort,
    )
      ? (rawEffort as AutofixAuditReasoningEffort)
      : defaults.serve.audit.reasoningEffort;

  const rawRound = readOperatorDescriptorValue(
    settings,
    AUTOFIX_PR_SETTING_KEY,
  );
  const roundRec = isPlainRecord(rawRound) ? rawRound : {};

  const leafDefaultInstructions = readOperatorDescriptorValue(
    settings,
    'autofixPr.defaultInstructions',
  );
  const leafAuditOnStart = readOperatorDescriptorValue(
    settings,
    'autofixPr.auditOnStart',
  );
  const leafMaxPushes = readOperatorDescriptorValue(
    settings,
    'autofixPr.maxPushes',
  );
  const leafAutoCompressBeforeRound = readOperatorDescriptorValue(
    settings,
    'autofixPr.autoCompressBeforeRound',
  );
  const leafAutoCompressRatio = readOperatorDescriptorValue(
    settings,
    'autofixPr.autoCompressContextRatio',
  );

  const defaultInstructionsRaw =
    roundRec['defaultInstructions'] ?? leafDefaultInstructions;
  const auditOnStartRaw = roundRec['auditOnStart'] ?? leafAuditOnStart;
  const maxPushesRaw = roundRec['maxPushes'] ?? leafMaxPushes;
  const autoCompressBeforeRoundRaw =
    roundRec['autoCompressBeforeRound'] ?? leafAutoCompressBeforeRound;
  const autoCompressRatioRaw =
    roundRec['autoCompressContextRatio'] ?? leafAutoCompressRatio;

  return {
    serve: {
      centralDriver: serveRec['centralDriver'] === true,
      maxConcurrentRounds: parseIntInRange(
        serveRec['maxConcurrentRounds'],
        AUTOFIX_MAX_CONCURRENT_ROUNDS_MIN,
        AUTOFIX_MAX_CONCURRENT_ROUNDS_MAX,
        defaults.serve.maxConcurrentRounds,
      ),
      onMerged,
      deleteMergedBranch:
        onMerged === 'safe_closeout' && serveRec['deleteMergedBranch'] === true,
      repair: {
        modelServiceId: parseModelId(repairRec['modelServiceId']),
        fallbackModelServiceIds: parseFallbackModelList(
          repairRec['fallbackModelServiceIds'],
        ),
        escalationModelServiceId: parseModelId(
          repairRec['escalationModelServiceId'],
        ),
        escalateAfterConsecutiveFailures: parseIntInRange(
          repairRec['escalateAfterConsecutiveFailures'],
          AUTOFIX_ESCALATE_FAILURES_MIN,
          AUTOFIX_ESCALATE_FAILURES_MAX,
          defaults.serve.repair.escalateAfterConsecutiveFailures,
        ),
      },
      audit: {
        enabled: auditRec['enabled'] === true,
        modelServiceId: parseModelId(auditRec['modelServiceId']),
        fallbackModelServiceIds: parseFallbackModelList(
          auditRec['fallbackModelServiceIds'],
        ),
        reasoningEffort,
        adversarial:
          typeof auditRec['adversarial'] === 'boolean'
            ? auditRec['adversarial']
            : defaults.serve.audit.adversarial,
      },
    },
    round: {
      defaultInstructions: parseString(defaultInstructionsRaw),
      auditOnStart: auditOnStartRaw === true,
      maxPushes: parseIntInRange(
        maxPushesRaw,
        AUTOFIX_MAX_PUSHES_MIN,
        AUTOFIX_MAX_PUSHES_MAX,
        defaults.round.maxPushes,
      ),
      autoCompressBeforeRound: autoCompressBeforeRoundRaw === true,
      autoCompressContextRatio: parseRatioInRange(autoCompressRatioRaw),
    },
  };
}

export interface FallbackModelParseResult {
  next: string[];
  added: string[];
  truncated: boolean;
  invalid: string[];
}

export function parseModelFallbackInput(
  rawInput: string,
  existing: readonly string[],
): FallbackModelParseResult {
  const next = [...existing];
  const seen = new Set(existing);
  const added: string[] = [];
  const invalid: string[] = [];
  let truncated = false;

  const tokens = rawInput.split(/[,\uFF0C\u3001\r\n]+/);
  for (const token of tokens) {
    const trimmed = token.trim();
    if (trimmed.length === 0) continue;
    if (
      trimmed.length > AUTOFIX_MODEL_ID_MAX_LENGTH ||
      hasControlChars(trimmed)
    ) {
      invalid.push(trimmed);
      continue;
    }
    if (seen.has(trimmed)) continue;
    if (next.length >= AUTOFIX_MAX_FALLBACK_MODELS) {
      truncated = true;
      continue;
    }
    seen.add(trimmed);
    next.push(trimmed);
    added.push(trimmed);
  }

  return { next, added, truncated, invalid };
}

export function moveFallbackModel(
  list: readonly string[],
  index: number,
  direction: 'up' | 'down',
): string[] {
  const target = direction === 'up' ? index - 1 : index + 1;
  if (
    index < 0 ||
    index >= list.length ||
    target < 0 ||
    target >= list.length
  ) {
    return [...list];
  }
  const copy = [...list];
  const item = copy[index]!;
  copy[index] = copy[target]!;
  copy[target] = item;
  return copy;
}

export function removeFallbackModel(
  list: readonly string[],
  index: number,
): string[] {
  if (index < 0 || index >= list.length) return [...list];
  return list.filter((_, i) => i !== index);
}

function isValidOptionalModelId(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length <= AUTOFIX_MODEL_ID_MAX_LENGTH && !hasControlChars(value)
  );
}

function validateFallbacks(
  list: readonly string[],
): AutofixPrFieldErrorCode | undefined {
  if (list.length > AUTOFIX_MAX_FALLBACK_MODELS) {
    return 'fallbacksTooMany';
  }
  for (const item of list) {
    const trimmed = item.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > AUTOFIX_MODEL_ID_MAX_LENGTH ||
      hasControlChars(item)
    ) {
      return 'modelIdInvalid';
    }
  }
  return undefined;
}

export function validateAutofixPrSettingsDraft(
  draft: AutofixPrSettingsDraft,
): AutofixPrSettingsValidationErrors {
  const errors: AutofixPrSettingsValidationErrors = {};

  if (
    !Number.isInteger(draft.serve.maxConcurrentRounds) ||
    draft.serve.maxConcurrentRounds < AUTOFIX_MAX_CONCURRENT_ROUNDS_MIN ||
    draft.serve.maxConcurrentRounds > AUTOFIX_MAX_CONCURRENT_ROUNDS_MAX
  ) {
    errors.maxConcurrentRounds = 'maxConcurrentRoundsRange';
  }

  if (!isValidOptionalModelId(draft.serve.repair.modelServiceId)) {
    errors.repairModelServiceId = 'modelIdInvalid';
  }

  const repairFallbacksErr = validateFallbacks(
    draft.serve.repair.fallbackModelServiceIds,
  );
  if (repairFallbacksErr) {
    errors.repairFallbackModelServiceIds = repairFallbacksErr;
  }

  if (!isValidOptionalModelId(draft.serve.repair.escalationModelServiceId)) {
    errors.repairEscalationModelServiceId = 'modelIdInvalid';
  }

  if (
    !Number.isInteger(draft.serve.repair.escalateAfterConsecutiveFailures) ||
    draft.serve.repair.escalateAfterConsecutiveFailures <
      AUTOFIX_ESCALATE_FAILURES_MIN ||
    draft.serve.repair.escalateAfterConsecutiveFailures >
      AUTOFIX_ESCALATE_FAILURES_MAX
  ) {
    errors.repairEscalateAfterConsecutiveFailures = 'escalateFailuresRange';
  }

  if (!isValidOptionalModelId(draft.serve.audit.modelServiceId)) {
    errors.auditModelServiceId = 'modelIdInvalid';
  }

  const auditFallbacksErr = validateFallbacks(
    draft.serve.audit.fallbackModelServiceIds,
  );
  if (auditFallbacksErr) {
    errors.auditFallbackModelServiceIds = auditFallbacksErr;
  }

  if (draft.round.defaultInstructions.length > AUTOFIX_INSTRUCTIONS_MAX_CHARS) {
    errors.defaultInstructions = 'instructionsTooLong';
  } else if (
    hasDisallowedMultilineControlChars(draft.round.defaultInstructions)
  ) {
    errors.defaultInstructions = 'instructionsInvalid';
  }

  if (
    !Number.isInteger(draft.round.maxPushes) ||
    draft.round.maxPushes < AUTOFIX_MAX_PUSHES_MIN ||
    draft.round.maxPushes > AUTOFIX_MAX_PUSHES_MAX
  ) {
    errors.maxPushes = 'maxPushesRange';
  }

  if (
    !Number.isFinite(draft.round.autoCompressContextRatio) ||
    draft.round.autoCompressContextRatio < AUTOFIX_PRECOMPRESS_RATIO_MIN ||
    draft.round.autoCompressContextRatio > AUTOFIX_PRECOMPRESS_RATIO_MAX
  ) {
    errors.autoCompressContextRatio = 'autoCompressRatioRange';
  }

  return errors;
}

function stringArraysEqual(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isServeDraftEqual(
  a: AutofixServeSettingsDraft,
  b: AutofixServeSettingsDraft,
): boolean {
  return (
    a.centralDriver === b.centralDriver &&
    a.maxConcurrentRounds === b.maxConcurrentRounds &&
    a.onMerged === b.onMerged &&
    a.deleteMergedBranch === b.deleteMergedBranch &&
    a.repair.modelServiceId.trim() === b.repair.modelServiceId.trim() &&
    stringArraysEqual(
      a.repair.fallbackModelServiceIds,
      b.repair.fallbackModelServiceIds,
    ) &&
    a.repair.escalationModelServiceId.trim() ===
      b.repair.escalationModelServiceId.trim() &&
    a.repair.escalateAfterConsecutiveFailures ===
      b.repair.escalateAfterConsecutiveFailures &&
    a.audit.enabled === b.audit.enabled &&
    a.audit.modelServiceId.trim() === b.audit.modelServiceId.trim() &&
    stringArraysEqual(
      a.audit.fallbackModelServiceIds,
      b.audit.fallbackModelServiceIds,
    ) &&
    a.audit.reasoningEffort === b.audit.reasoningEffort &&
    a.audit.adversarial === b.audit.adversarial
  );
}

function isRoundDraftEqual(
  a: AutofixRoundSettingsDraft,
  b: AutofixRoundSettingsDraft,
): boolean {
  return (
    a.defaultInstructions === b.defaultInstructions &&
    a.auditOnStart === b.auditOnStart &&
    a.maxPushes === b.maxPushes &&
    a.autoCompressBeforeRound === b.autoCompressBeforeRound &&
    Math.abs(a.autoCompressContextRatio - b.autoCompressContextRatio) < 1e-9
  );
}

export function buildServeAutofixPrPayload(
  draft: AutofixServeSettingsDraft,
  existingRaw?: unknown,
): Record<string, unknown> {
  const existingRec = isPlainRecord(existingRaw) ? existingRaw : {};
  const existingRepair = isPlainRecord(existingRec['repair'])
    ? existingRec['repair']
    : {};
  const preservedRepairExtras: Record<string, unknown> = {};
  if (existingRepair['cooldownMs'] !== undefined) {
    preservedRepairExtras['cooldownMs'] = existingRepair['cooldownMs'];
  }
  const existingAudit = isPlainRecord(existingRec['audit'])
    ? existingRec['audit']
    : {};
  const preservedAuditExtras: Record<string, unknown> = {};
  for (const key of [
    'openEndedCleanRounds',
    'maxAuditRounds',
    'maxConcurrentAudits',
    'auditTimeoutMs',
  ]) {
    if (existingAudit[key] !== undefined) {
      preservedAuditExtras[key] = existingAudit[key];
    }
  }

  return {
    centralDriver: draft.centralDriver,
    maxConcurrentRounds: draft.maxConcurrentRounds,
    onMerged: draft.onMerged,
    deleteMergedBranch:
      draft.onMerged === 'safe_closeout' ? draft.deleteMergedBranch : false,
    repair: {
      ...preservedRepairExtras,
      modelServiceId: draft.repair.modelServiceId.trim(),
      fallbackModelServiceIds: draft.repair.fallbackModelServiceIds.map((id) =>
        id.trim(),
      ),
      escalationModelServiceId: draft.repair.escalationModelServiceId.trim(),
      escalateAfterConsecutiveFailures:
        draft.repair.escalateAfterConsecutiveFailures,
    },
    audit: {
      ...preservedAuditExtras,
      enabled: draft.audit.enabled,
      modelServiceId: draft.audit.modelServiceId.trim(),
      fallbackModelServiceIds: draft.audit.fallbackModelServiceIds.map((id) =>
        id.trim(),
      ),
      reasoningEffort: draft.audit.reasoningEffort,
      adversarial: draft.audit.adversarial,
    },
  };
}

export function buildRoundAutofixPrPayload(
  draft: AutofixRoundSettingsDraft,
  existingRaw?: unknown,
): Record<string, unknown> {
  const existingRec = isPlainRecord(existingRaw) ? existingRaw : {};
  return {
    ...(existingRec['trustedBotReportMarkers'] !== undefined
      ? { trustedBotReportMarkers: existingRec['trustedBotReportMarkers'] }
      : {}),
    defaultInstructions: draft.defaultInstructions,
    auditOnStart: draft.auditOnStart,
    maxPushes: draft.maxPushes,
    autoCompressBeforeRound: draft.autoCompressBeforeRound,
    autoCompressContextRatio:
      Math.round(draft.autoCompressContextRatio * 10_000) / 10_000,
  };
}

export function diffAutofixPrSettingsDraft(
  initial: AutofixPrSettingsDraft,
  current: AutofixPrSettingsDraft,
  existingSettings?: readonly DaemonSettingDescriptor[],
): AutofixPrSettingsSavePlan {
  const serveChanged = !isServeDraftEqual(initial.serve, current.serve);
  const roundChanged = !isRoundDraftEqual(initial.round, current.round);
  if (!serveChanged && !roundChanged) {
    return { hasChanges: false, serveChanged: false, roundChanged: false };
  }
  const existingServeRaw = existingSettings
    ? readOperatorDescriptorValue(
        existingSettings,
        SERVE_AUTOFIX_PR_SETTING_KEY,
      )
    : undefined;
  const existingRoundRaw = existingSettings
    ? readOperatorDescriptorValue(existingSettings, AUTOFIX_PR_SETTING_KEY)
    : undefined;
  return {
    hasChanges: true,
    serveChanged,
    roundChanged,
    ...(serveChanged
      ? {
          servePayload: buildServeAutofixPrPayload(
            current.serve,
            existingServeRaw,
          ),
        }
      : {}),
    ...(roundChanged
      ? {
          roundPayload: buildRoundAutofixPrPayload(
            current.round,
            existingRoundRaw,
          ),
        }
      : {}),
  };
}

export function extractConfiguredModelSuggestions(input?: {
  providers?: readonly DaemonWorkspaceProviderStatus[];
  configurations?: readonly DaemonModelConfiguration[];
}): AutofixModelOption[] {
  if (!input) return [];
  const seen = new Set<string>();
  const options: AutofixModelOption[] = [];

  const pushOption = (modelId: string, provider: string, label?: string) => {
    const trimmedModel = modelId.trim();
    const trimmedProvider = provider.trim();
    if (!trimmedModel || trimmedModel.startsWith('qwen-route:')) return;
    const canonical =
      trimmedModel.includes('(') || !trimmedProvider
        ? trimmedModel
        : `${trimmedModel}(${trimmedProvider})`;
    if (
      canonical.length > AUTOFIX_MODEL_ID_MAX_LENGTH ||
      hasControlChars(canonical) ||
      seen.has(canonical)
    ) {
      return;
    }
    seen.add(canonical);
    options.push({
      value: canonical,
      label:
        label && label !== canonical ? `${label} — ${canonical}` : canonical,
    });
  };

  for (const provider of input.providers ?? []) {
    for (const model of provider.models) {
      const base = model.baseModelId || model.modelId;
      pushOption(base, provider.authType, model.name);
    }
  }

  for (const config of input.configurations ?? []) {
    pushOption(config.modelId, config.authType, config.name);
  }

  return options;
}
