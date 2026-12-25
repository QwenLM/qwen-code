/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import {
  REASONING_EFFORT_RANKS,
  type ReasoningEffort,
} from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type {
  AutofixAuditReasoningEffort,
  AutofixPrAuditConfig,
} from './pr-watch-config.js';
import { AUTOFIX_PR_AUDIT_MAX_FALLBACK_MODELS } from './pr-watch-config.js';

export interface AuditAvailableModel {
  /** Canonical ACP modelServiceId, e.g. `<model>(<provider>)`. */
  readonly modelServiceId: string;
  /** Supported reasoning effort tiers when known from workspace discovery. */
  readonly reasoningEfforts?: readonly ReasoningEffort[];
  /** Explicit false when the model does not support reasoning at all. */
  readonly reasoningSupported?: boolean;
}

export interface AuditAvailableModelsSnapshot {
  readonly currentModelServiceId?: string;
  readonly models: readonly AuditAvailableModel[];
}

export type AuditModelMatchKind =
  | 'workspace_default'
  | 'passthrough'
  | 'exact'
  | 'exact_ci'
  | 'bare_unique'
  | 'bare_first';

export type AuditModelMatchResult =
  | {
      readonly matched: true;
      readonly modelServiceId: string;
      readonly matchKind: AuditModelMatchKind;
      readonly model?: AuditAvailableModel;
      readonly ambiguousCandidates?: readonly string[];
    }
  | {
      readonly matched: false;
      readonly requestedModelServiceId: string;
      readonly reason: 'model_not_registered';
    };

export type AuditModelFailureKind =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'model_not_registered'
  | 'reasoning_effort_unsupported'
  | 'aborted'
  | 'non_retryable';

export interface AuditModelAttemptRecord {
  readonly requestedModelServiceId: string;
  readonly resolvedModelServiceId?: string;
  readonly reasoningEffort?: AutofixAuditReasoningEffort;
  readonly outcome: 'succeeded' | 'skipped' | 'failed';
  readonly failureKind?: AuditModelFailureKind;
  readonly message?: string;
}

export type AuditModelRouterEvent =
  | {
      readonly type: 'model_ambiguous_bare_match';
      readonly requestedModelServiceId: string;
      readonly resolvedModelServiceId: string;
      readonly candidates: readonly string[];
    }
  | {
      readonly type: 'reasoning_effort_adjusted';
      readonly modelServiceId: string;
      readonly requestedEffort: AutofixAuditReasoningEffort;
      readonly effectiveEffort?: AutofixAuditReasoningEffort;
      readonly reason: string;
    }
  | {
      readonly type: 'model_fallback';
      readonly fromModelServiceId: string;
      readonly toModelServiceId?: string;
      readonly failureKind:
        | 'quota_exhausted'
        | 'rate_limited'
        | 'model_not_registered';
      readonly message: string;
    }
  | {
      readonly type: 'model_exhausted';
      readonly failureKind: AuditModelFailureKind;
      readonly attempts: readonly AuditModelAttemptRecord[];
      readonly message: string;
    };

export interface AuditModelInvocationRequest {
  /** Resolved ACP modelServiceId; `undefined` inherits the workspace default. */
  readonly modelServiceId?: string;
  /** Explicit reasoningEffort to apply; `undefined` omits the effort option. */
  readonly reasoningEffort?: AutofixAuditReasoningEffort;
  readonly attemptIndex: number;
  readonly isFallback: boolean;
}

export type AuditModelRouteResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly modelServiceId?: string;
      readonly reasoningEffort?: AutofixAuditReasoningEffort;
      readonly usedFallback: boolean;
      readonly attempts: readonly AuditModelAttemptRecord[];
    }
  | {
      readonly ok: false;
      readonly failureKind: AuditModelFailureKind;
      readonly message: string;
      readonly attempts: readonly AuditModelAttemptRecord[];
    };

const EFFORT_STEP_DOWN_LADDER: ReadonlyArray<
  AutofixAuditReasoningEffort | undefined
> = ['max', 'xhigh', 'high', 'medium', 'low', 'default', undefined];

const EFFORT_ONLY_LADDER: readonly ReasoningEffort[] = [
  'max',
  'xhigh',
  'high',
  'medium',
  'low',
];

function hasProviderQualifier(value: string): boolean {
  const trimmed = value.trim();
  const closeIdx = trimmed.lastIndexOf(')');
  const openIdx = trimmed.lastIndexOf('(');
  return (
    openIdx > 0 && closeIdx === trimmed.length - 1 && openIdx + 1 < closeIdx
  );
}

export function extractBaseModelId(value: string): string {
  const trimmed = value.trim();
  if (!hasProviderQualifier(trimmed)) {
    return trimmed;
  }
  return trimmed.slice(0, trimmed.lastIndexOf('('));
}

/**
 * Matches a configured audit model identifier (either exact ACP
 * `modelId(provider)` or a bare model ID) against discovered available models.
 *
 * When a provider qualifier `(provider)` is present, a mismatched provider is
 * treated as `model_not_registered` rather than silently rerouting to another
 * provider.
 */
export function matchAuditModelCandidate(
  requested: string,
  availableModels?: readonly AuditAvailableModel[],
): AuditModelMatchResult {
  const trimmed = requested.trim();
  if (trimmed.length === 0) {
    return {
      matched: true,
      modelServiceId: '',
      matchKind: 'workspace_default',
    };
  }
  if (availableModels === undefined) {
    return {
      matched: true,
      modelServiceId: trimmed,
      matchKind: 'passthrough',
    };
  }

  const exact = availableModels.find((m) => m.modelServiceId === trimmed);
  if (exact) {
    return {
      matched: true,
      modelServiceId: exact.modelServiceId,
      matchKind: 'exact',
      model: exact,
    };
  }

  const lowered = trimmed.toLowerCase();
  const exactCi = availableModels.filter(
    (m) => m.modelServiceId.toLowerCase() === lowered,
  );
  if (exactCi.length === 1) {
    const match = exactCi[0]!;
    return {
      matched: true,
      modelServiceId: match.modelServiceId,
      matchKind: 'exact_ci',
      model: match,
    };
  }

  if (!hasProviderQualifier(trimmed)) {
    const bareExact = availableModels.filter(
      (m) => extractBaseModelId(m.modelServiceId) === trimmed,
    );
    const bareMatches =
      bareExact.length > 0
        ? bareExact
        : availableModels.filter(
            (m) =>
              extractBaseModelId(m.modelServiceId).toLowerCase() === lowered,
          );
    if (bareMatches.length === 1) {
      const match = bareMatches[0]!;
      return {
        matched: true,
        modelServiceId: match.modelServiceId,
        matchKind: 'bare_unique',
        model: match,
      };
    }
    if (bareMatches.length > 1) {
      const match = bareMatches[0]!;
      return {
        matched: true,
        modelServiceId: match.modelServiceId,
        matchKind: 'bare_first',
        model: match,
        ambiguousCandidates: bareMatches.map((m) => m.modelServiceId),
      };
    }
  }

  return {
    matched: false,
    requestedModelServiceId: trimmed,
    reason: 'model_not_registered',
  };
}

export function resolveEffectiveReasoningEffort(
  requested: AutofixAuditReasoningEffort,
  model?: AuditAvailableModel,
): {
  readonly effort: AutofixAuditReasoningEffort | undefined;
  readonly adjustedReason?: string;
} {
  if (!model) {
    return { effort: requested };
  }
  if (model.reasoningSupported === false) {
    return {
      effort: undefined,
      adjustedReason: `model "${model.modelServiceId}" does not support reasoning_effort; omitting reasoningEffort`,
    };
  }
  if (requested === 'default' || requested === 'none') {
    return { effort: requested };
  }
  const supported = model.reasoningEfforts;
  if (!supported || supported.length === 0) {
    return { effort: requested };
  }
  if (supported.includes(requested)) {
    return { effort: requested };
  }
  const requestedRank = REASONING_EFFORT_RANKS[requested];
  const lowerOrEqual = EFFORT_ONLY_LADDER.filter(
    (tier) =>
      supported.includes(tier) && REASONING_EFFORT_RANKS[tier] <= requestedRank,
  );
  const chosen = lowerOrEqual[0] ?? supported[supported.length - 1];
  return {
    effort: chosen,
    adjustedReason: `model "${model.modelServiceId}" supports [${supported.join(', ')}]; clamping requested "${requested}" to "${chosen}"`,
  };
}

export function stepDownReasoningEffort(
  current: AutofixAuditReasoningEffort | undefined,
):
  | {
      readonly done: false;
      readonly next: AutofixAuditReasoningEffort | undefined;
    }
  | { readonly done: true } {
  if (current === undefined) {
    return { done: true };
  }
  if (current === 'none') {
    return { done: false, next: undefined };
  }
  const idx = EFFORT_STEP_DOWN_LADDER.indexOf(current);
  if (idx === -1 || idx + 1 >= EFFORT_STEP_DOWN_LADDER.length) {
    return { done: true };
  }
  return { done: false, next: EFFORT_STEP_DOWN_LADDER[idx + 1] };
}

function readNumericStatus(error: unknown, depth = 0): number | undefined {
  if (depth > 4 || typeof error !== 'object' || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  for (const field of ['status', 'statusCode', 'httpStatus']) {
    const val = record[field];
    if (typeof val === 'number' && Number.isInteger(val)) {
      return val;
    }
  }
  if (record['cause'] !== undefined) {
    return readNumericStatus(record['cause'], depth + 1);
  }
  return undefined;
}

function readErrorCode(error: unknown, depth = 0): string | number | undefined {
  if (depth > 4 || typeof error !== 'object' || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  const code = record['code'];
  if (typeof code === 'string' || typeof code === 'number') {
    return code;
  }
  if (record['cause'] !== undefined) {
    return readErrorCode(record['cause'], depth + 1);
  }
  return undefined;
}

export function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  if (typeof error === 'object' && error !== null) {
    const msg = (error as Record<string, unknown>)['message'];
    if (typeof msg === 'string') return msg;
  }
  return String(error);
}

const REASONING_REJECTION_PATTERN =
  /unknown reasoning effort|reasoning is not supported|reasoning effort cannot be applied|reasoning_effort.*(unsupported|invalid|rejected)|did not confirm its model and reasoning selection/i;

const MODEL_UNREGISTERED_PATTERN =
  /\bunknown model\b|\bno such model\b|\bmodel_not_found\b|\bmodel\b[^.\n]{0,80}\b(not found|not registered|unavailable|does not exist|unsupported|not configured|unknown)\b/i;

const QUOTA_EXHAUSTED_PATTERN =
  /\bhttp\s*403\b|\bstatus(?:\s+code)?\s*[:=]?\s*403\b|\b403\s+forbidden\b|insufficient[_ ]quota|quota[_ ]?(exceeded|exhausted|limit)|exceeded your current quota|billing[_ ]?(hard[_ ]?limit|not[_ ]?active)|out of (credits|quota)|额度/i;

const RATE_LIMITED_PATTERN =
  /\bhttp\s*429\b|\bstatus(?:\s+code)?\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b|rate[_ -]?limit|too many requests|throttl(ed|ing)|requests per minute|\brpm\b|\btpm\b|overloaded/i;

/**
 * Classifies an audit session startup or prompt failure so the model router
 * only falls back on bounded, actionable provider/model failures (HTTP 403
 * quota exhaustion, HTTP 429 rate limiting, unregistered model) and never
 * silently retries across aborts or workspace lifecycle failures.
 */
export function classifyAuditModelFailure(
  error: unknown,
): AuditModelFailureKind {
  const name =
    error instanceof Error
      ? error.name
      : typeof error === 'object' && error !== null
        ? String((error as Record<string, unknown>)['name'] ?? '')
        : '';
  const code = readErrorCode(error);
  const status = readNumericStatus(error);
  const message = extractErrorMessage(error);

  if (
    name === 'AbortError' ||
    name === 'WorkspaceGenerationClosedError' ||
    code === 'workspace_generation_closed' ||
    code === 'ABORT_ERR' ||
    code === 'audit_timeout' ||
    code === 'audit_cancelled'
  ) {
    return 'aborted';
  }

  if (REASONING_REJECTION_PATTERN.test(message)) {
    return 'reasoning_effort_unsupported';
  }

  if (isSessionStartupConfigError(error)) {
    return 'model_not_registered';
  }

  if (code === 'model_not_found' || MODEL_UNREGISTERED_PATTERN.test(message)) {
    return 'model_not_registered';
  }

  if (
    status === 403 ||
    code === 'insufficient_quota' ||
    QUOTA_EXHAUSTED_PATTERN.test(message)
  ) {
    return 'quota_exhausted';
  }

  if (
    status === 429 ||
    code === 'rate_limit_exceeded' ||
    RATE_LIMITED_PATTERN.test(message)
  ) {
    return 'rate_limited';
  }

  return 'non_retryable';
}

interface PlannedCandidate {
  readonly requestedModelServiceId: string;
  readonly isFallback: boolean;
}

function buildRequestedCandidateList(
  config: Pick<
    AutofixPrAuditConfig,
    'modelServiceId' | 'fallbackModelServiceIds'
  >,
  currentModelServiceId?: string,
): PlannedCandidate[] {
  const candidates: PlannedCandidate[] = [];
  const seen = new Set<string>();

  const primaryTrimmed = config.modelServiceId.trim();
  const primaryEffective =
    primaryTrimmed.length > 0
      ? primaryTrimmed
      : (currentModelServiceId?.trim() ?? '');
  candidates.push({
    requestedModelServiceId: primaryEffective,
    isFallback: false,
  });
  if (primaryEffective.length > 0) {
    seen.add(primaryEffective);
  }

  let fallbackCount = 0;
  for (const fallback of config.fallbackModelServiceIds) {
    if (fallbackCount >= AUTOFIX_PR_AUDIT_MAX_FALLBACK_MODELS) break;
    const trimmed = fallback.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    fallbackCount += 1;
    candidates.push({
      requestedModelServiceId: trimmed,
      isFallback: true,
    });
  }

  return candidates;
}

function isFallbackTrigger(
  kind: AuditModelFailureKind,
): kind is 'quota_exhausted' | 'rate_limited' | 'model_not_registered' {
  return (
    kind === 'quota_exhausted' ||
    kind === 'rate_limited' ||
    kind === 'model_not_registered'
  );
}

export interface ExecuteAuditModelRouterOptions {
  readonly config: Pick<
    AutofixPrAuditConfig,
    'modelServiceId' | 'fallbackModelServiceIds' | 'reasoningEffort'
  >;
  readonly availableModelsSnapshot?: AuditAvailableModelsSnapshot;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
  readonly onEvent?: (event: AuditModelRouterEvent) => void;
}

function findNextDistinctCandidateId(
  planned: readonly PlannedCandidate[],
  startIndex: number,
  availableModels: readonly AuditAvailableModel[] | undefined,
  triedResolvedIds: ReadonlySet<string>,
): string | undefined {
  for (let j = startIndex; j < planned.length; j += 1) {
    const req = planned[j]!.requestedModelServiceId;
    const match = matchAuditModelCandidate(req, availableModels);
    if (!match.matched) {
      return req;
    }
    const key =
      match.modelServiceId.length > 0
        ? match.modelServiceId
        : '__workspace_default__';
    if (!triedResolvedIds.has(key)) {
      return match.modelServiceId || req;
    }
  }
  return undefined;
}

/**
 * Executes a read-only audit invocation across the configured primary model
 * and ordered `fallbackModelServiceIds` with explicit `reasoningEffort`.
 *
 * Guarantees:
 * - Finite bounded attempts (at most 1 primary + 8 fallback candidates).
 * - Automatic fallback on HTTP 403 quota exhaustion, HTTP 429 rate limiting,
 *   or unregistered model, emitting explicit warnings and telemetry events.
 * - Graceful `reasoningEffort` clamping/step-down when a model supports a
 *   narrower reasoning tier list, without masking model-not-found errors.
 * - Immediate stop on abort, timeout, or workspace generation closure.
 */
export async function executeWithAuditModelRouter<T>(
  options: ExecuteAuditModelRouterOptions,
  invoke: (request: AuditModelInvocationRequest) => Promise<T>,
): Promise<AuditModelRouteResult<T>> {
  const log = options.log ?? (() => {});
  const onEvent = options.onEvent ?? (() => {});
  const availableModels = options.availableModelsSnapshot?.models;
  const planned = buildRequestedCandidateList(
    options.config,
    options.availableModelsSnapshot?.currentModelServiceId,
  );
  const attempts: AuditModelAttemptRecord[] = [];
  const triedResolvedIds = new Set<string>();
  let attemptIndex = 0;
  let lastFailureKind: AuditModelFailureKind = 'model_not_registered';
  let lastFailureMessage = 'No audit model candidate succeeded.';

  for (let i = 0; i < planned.length; i += 1) {
    if (options.signal?.aborted) {
      return {
        ok: false,
        failureKind: 'aborted',
        message: 'Audit model routing aborted.',
        attempts,
      };
    }

    const candidate = planned[i]!;
    const match = matchAuditModelCandidate(
      candidate.requestedModelServiceId,
      availableModels,
    );

    if (!match.matched) {
      const nextTarget = findNextDistinctCandidateId(
        planned,
        i + 1,
        availableModels,
        triedResolvedIds,
      );
      const msg = `Audit model "${candidate.requestedModelServiceId}" is not registered in available workspace models.`;
      attempts.push({
        requestedModelServiceId: candidate.requestedModelServiceId,
        outcome: 'skipped',
        failureKind: 'model_not_registered',
        message: msg,
      });
      lastFailureKind = 'model_not_registered';
      lastFailureMessage = msg;
      log(
        `Autofix audit router: ${msg}${nextTarget ? ` Falling back to "${nextTarget}".` : ''}`,
      );
      onEvent({
        type: 'model_fallback',
        fromModelServiceId: candidate.requestedModelServiceId,
        ...(nextTarget ? { toModelServiceId: nextTarget } : {}),
        failureKind: 'model_not_registered',
        message: msg,
      });
      continue;
    }

    const resolvedId =
      match.modelServiceId.length > 0 ? match.modelServiceId : undefined;
    const dedupeKey = resolvedId ?? '__workspace_default__';
    if (triedResolvedIds.has(dedupeKey)) {
      continue;
    }
    triedResolvedIds.add(dedupeKey);
    const nextTarget = findNextDistinctCandidateId(
      planned,
      i + 1,
      availableModels,
      triedResolvedIds,
    );

    if (match.matchKind === 'bare_first' && match.ambiguousCandidates) {
      log(
        `Autofix audit router: bare model "${candidate.requestedModelServiceId}" matched multiple routes [${match.ambiguousCandidates.join(', ')}]; selecting "${match.modelServiceId}".`,
      );
      onEvent({
        type: 'model_ambiguous_bare_match',
        requestedModelServiceId: candidate.requestedModelServiceId,
        resolvedModelServiceId: match.modelServiceId,
        candidates: match.ambiguousCandidates,
      });
    }

    const initialEffort = resolveEffectiveReasoningEffort(
      options.config.reasoningEffort,
      match.model,
    );
    if (initialEffort.adjustedReason) {
      log(`Autofix audit router: ${initialEffort.adjustedReason}`);
      onEvent({
        type: 'reasoning_effort_adjusted',
        modelServiceId: resolvedId ?? 'workspace-default',
        requestedEffort: options.config.reasoningEffort,
        ...(initialEffort.effort !== undefined
          ? { effectiveEffort: initialEffort.effort }
          : {}),
        reason: initialEffort.adjustedReason,
      });
    }

    let currentEffort = initialEffort.effort;
    let modelExhaustedEffort = false;

    while (!modelExhaustedEffort) {
      if (options.signal?.aborted) {
        return {
          ok: false,
          failureKind: 'aborted',
          message: 'Audit model routing aborted.',
          attempts,
        };
      }

      try {
        const value = await invoke({
          ...(resolvedId !== undefined ? { modelServiceId: resolvedId } : {}),
          ...(currentEffort !== undefined
            ? { reasoningEffort: currentEffort }
            : {}),
          attemptIndex,
          isFallback: candidate.isFallback,
        });
        attemptIndex += 1;
        attempts.push({
          requestedModelServiceId: candidate.requestedModelServiceId,
          ...(resolvedId !== undefined
            ? { resolvedModelServiceId: resolvedId }
            : {}),
          ...(currentEffort !== undefined
            ? { reasoningEffort: currentEffort }
            : {}),
          outcome: 'succeeded',
        });
        return {
          ok: true,
          value,
          ...(resolvedId !== undefined ? { modelServiceId: resolvedId } : {}),
          ...(currentEffort !== undefined
            ? { reasoningEffort: currentEffort }
            : {}),
          usedFallback: candidate.isFallback,
          attempts,
        };
      } catch (error) {
        attemptIndex += 1;
        const failureKind = classifyAuditModelFailure(error);
        const message = extractErrorMessage(error);
        attempts.push({
          requestedModelServiceId: candidate.requestedModelServiceId,
          ...(resolvedId !== undefined
            ? { resolvedModelServiceId: resolvedId }
            : {}),
          ...(currentEffort !== undefined
            ? { reasoningEffort: currentEffort }
            : {}),
          outcome: 'failed',
          failureKind,
          message,
        });
        lastFailureKind = failureKind;
        lastFailureMessage = message;

        if (failureKind === 'aborted') {
          return {
            ok: false,
            failureKind,
            message,
            attempts,
          };
        }

        if (failureKind === 'reasoning_effort_unsupported') {
          const step = stepDownReasoningEffort(currentEffort);
          if (!step.done) {
            const label = resolvedId ?? 'workspace-default';
            log(
              `Autofix audit router: model "${label}" rejected reasoningEffort "${String(currentEffort)}" (${message}); stepping down to ${step.next ?? 'omitted'}.`,
            );
            onEvent({
              type: 'reasoning_effort_adjusted',
              modelServiceId: label,
              requestedEffort: options.config.reasoningEffort,
              ...(step.next !== undefined
                ? { effectiveEffort: step.next }
                : {}),
              reason: message,
            });
            currentEffort = step.next;
            continue;
          }
          return {
            ok: false,
            failureKind,
            message,
            attempts,
          };
        }

        if (isFallbackTrigger(failureKind)) {
          const fromLabel =
            resolvedId ??
            (candidate.requestedModelServiceId || 'workspace-default');
          log(
            `Autofix audit router: model "${fromLabel}" failed with ${failureKind} (${message}).${nextTarget ? ` Falling back to "${nextTarget}".` : ' No fallback models remaining.'}`,
          );
          onEvent({
            type: 'model_fallback',
            fromModelServiceId: fromLabel,
            ...(nextTarget ? { toModelServiceId: nextTarget } : {}),
            failureKind,
            message,
          });
          modelExhaustedEffort = true;
          break;
        }

        return {
          ok: false,
          failureKind,
          message,
          attempts,
        };
      }
    }
  }

  log(
    `Autofix audit router: all configured audit model candidates exhausted (${lastFailureKind}): ${lastFailureMessage}`,
  );
  onEvent({
    type: 'model_exhausted',
    failureKind: lastFailureKind,
    attempts,
    message: lastFailureMessage,
  });
  return {
    ok: false,
    failureKind: lastFailureKind,
    message: lastFailureMessage,
    attempts,
  };
}

const VALID_DISCOVERY_EFFORT_TIERS = new Set<ReasoningEffort>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

function extractSupportedEffortsFromConfigOptions(
  configOptions: readonly unknown[] | undefined,
): {
  readonly reasoningSupported?: boolean;
  readonly reasoningEfforts?: readonly ReasoningEffort[];
} {
  if (!Array.isArray(configOptions) || configOptions.length === 0) {
    // workspace-providers-status omits configOptions entirely when the model
    // exposes no reasoning_effort control, so absence means unsupported.
    return { reasoningSupported: false };
  }
  const effortOption = configOptions.find(
    (entry): entry is Record<string, unknown> =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as Record<string, unknown>)['id'] === 'reasoning_effort',
  );
  if (!effortOption) {
    return { reasoningSupported: false };
  }
  const rawOptions = effortOption['options'];
  if (!Array.isArray(rawOptions)) {
    return { reasoningSupported: true };
  }
  const efforts: ReasoningEffort[] = [];
  const collect = (items: readonly unknown[]) => {
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec['value'] === 'string') {
        const val = rec['value'] as ReasoningEffort;
        if (VALID_DISCOVERY_EFFORT_TIERS.has(val) && !efforts.includes(val)) {
          efforts.push(val);
        }
      } else if (Array.isArray(rec['options'])) {
        collect(rec['options']);
      }
    }
  };
  collect(rawOptions);
  return {
    reasoningSupported: true,
    ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
  };
}

/**
 * Discovers available ACP models and their reasoning capabilities from a
 * workspace runtime. Returns `undefined` when discovery is unavailable or cold
 * so the model router passes the configured selector through to `startupConfig`.
 */
export async function listRuntimeAuditModels(
  runtime: WorkspaceRuntime,
): Promise<AuditAvailableModelsSnapshot | undefined> {
  if (!runtime.workspaceService?.getWorkspaceProvidersStatus) {
    return undefined;
  }
  try {
    const status = await runtime.workspaceService.getWorkspaceProvidersStatus({
      route: 'autofix-post-fix-audit',
      workspaceCwd: runtime.workspaceCwd,
    });
    const models: AuditAvailableModel[] = [];
    const seen = new Set<string>();
    for (const provider of status.providers ?? []) {
      for (const model of provider.models ?? []) {
        if (!model.modelId || seen.has(model.modelId)) continue;
        seen.add(model.modelId);
        const reasoningInfo = extractSupportedEffortsFromConfigOptions(
          model.configOptions,
        );
        models.push({
          modelServiceId: model.modelId,
          ...(reasoningInfo.reasoningEfforts
            ? { reasoningEfforts: reasoningInfo.reasoningEfforts }
            : {}),
          ...(reasoningInfo.reasoningSupported !== undefined
            ? { reasoningSupported: reasoningInfo.reasoningSupported }
            : {}),
        });
      }
    }
    if (models.length === 0) {
      return undefined;
    }
    return {
      ...(status.current?.modelId
        ? { currentModelServiceId: status.current.modelId }
        : {}),
      models,
    };
  } catch {
    return undefined;
  }
}
