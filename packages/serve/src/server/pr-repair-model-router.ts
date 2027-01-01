/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SESSION_MODEL_PERSIST_DEFAULT_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  classifyAuditModelFailure,
  extractErrorMessage,
  listRuntimeAuditModels,
  matchAuditModelCandidate,
  type AuditAvailableModelsSnapshot,
} from './autofix-audit-model-router.js';
import {
  AUTOFIX_PR_REPAIR_MAX_FALLBACK_MODELS,
  AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH,
  DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
  type AutofixPrRepairConfig,
} from './pr-watch-config.js';

export type RepairModelFailureKind =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'transient_server_error'
  | 'model_not_registered'
  | 'aborted'
  | 'non_retryable';

export type RepairModelFailoverReason =
  | 'quota_exhausted'
  | 'rate_limited'
  | 'transient_server_error'
  | 'model_not_registered';

export type RepairModelCandidateRole =
  | 'explicit'
  | 'escalation'
  | 'primary'
  | 'fallback';

export interface RepairModelAttemptRecord {
  readonly requestedModelServiceId: string;
  readonly resolvedModelServiceId?: string;
  readonly role: RepairModelCandidateRole;
  readonly cooldownBypassed: boolean;
  readonly outcome: 'succeeded' | 'skipped' | 'failed';
  readonly failureKind?: RepairModelFailureKind;
  readonly message?: string;
}

export type RepairModelRouterEvent =
  | {
      readonly type: 'model_selected';
      readonly prKey?: string;
      readonly sessionId: string;
      readonly modelServiceId: string;
      readonly role: RepairModelCandidateRole;
      readonly escalated: boolean;
      readonly usedFallback: boolean;
      readonly cooldownBypassed: boolean;
    }
  | {
      readonly type: 'channel_cooldown';
      readonly modelServiceId: string;
      readonly failureKind: RepairModelFailoverReason;
      readonly expiresAt: number;
      readonly message: string;
    }
  | {
      readonly type: 'model_failover';
      readonly prKey?: string;
      readonly fromModelServiceId: string;
      readonly toModelServiceId?: string;
      readonly failureKind: RepairModelFailoverReason;
      readonly message: string;
    }
  | {
      readonly type: 'pr_escalated';
      readonly prKey: string;
      readonly consecutiveFailures: number;
      readonly escalationModelServiceId: string;
    }
  | {
      readonly type: 'model_exhausted';
      readonly prKey?: string;
      readonly failureKind: RepairModelFailureKind;
      readonly attempts: readonly RepairModelAttemptRecord[];
      readonly message: string;
    };

export type RepairModelApplyResult =
  | {
      readonly applied: true;
      readonly modelServiceId: string;
      readonly role: RepairModelCandidateRole;
      readonly escalated: boolean;
      readonly usedFallback: boolean;
      readonly cooldownBypassed: boolean;
      readonly attempts: readonly RepairModelAttemptRecord[];
    }
  | {
      readonly applied: false;
      readonly reason: 'unconfigured';
      readonly attempts: readonly RepairModelAttemptRecord[];
    }
  | {
      readonly applied: false;
      readonly reason: RepairModelFailureKind | 'invalid_model_service_id';
      readonly message: string;
      readonly attempts: readonly RepairModelAttemptRecord[];
    };

export interface SelectAndApplySessionModelOptions<
  TRuntime = WorkspaceRuntime,
> {
  readonly runtime: TRuntime;
  readonly sessionId: string;
  readonly prKey?: string;
  readonly explicitModelServiceId?: string;
  readonly listAvailableModels?: (
    runtime: TRuntime,
  ) => Promise<AuditAvailableModelsSnapshot | undefined>;
  readonly setSessionModel: (
    runtime: TRuntime,
    sessionId: string,
    modelServiceId: string,
  ) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: RepairModelRouterEvent) => void;
}

export interface PrRepairModelRouterOptions {
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  readonly maxCooldownEntries?: number;
  readonly maxTrackedPrs?: number;
}

const DEFAULT_MAX_COOLDOWN_ENTRIES = 256;
const DEFAULT_MAX_TRACKED_PRS = 2048;
const MAX_CONSECUTIVE_FAILURES = 1000;

const NON_RETRYABLE_SESSION_ERROR_NAMES = new Set<string>([
  'SessionNotFoundError',
  'SessionArchivedError',
  'SessionBusyError',
]);

const EXTRA_RATE_LIMIT_CODES = new Set<string>([
  'rate_limit_exceeded',
  'too_many_requests',
  'capacity_exceeded',
]);

const TRANSIENT_SERVER_ERROR_CODES = new Set<string>([
  'server_error',
  'internal_server_error',
  'bad_gateway',
  'service_unavailable',
  'gateway_timeout',
  'overloaded_error',
  'overloaded',
]);

const EXTRA_RATE_LIMIT_PATTERN =
  /capacity[_ ]?(exceeded|exhausted)|concurrency[_ ]?limit|too many concurrent/i;

const TRANSIENT_SERVER_ERROR_PATTERN =
  /\bhttp(?:\s+error)?\s*5\d\d\b|\bstatus(?:\s+code)?\s*[:=]?\s*5\d\d\b|\b5(?:00|02|03|04|20|22|24|29)\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+time-?out|overloaded|error)\b|\binternal\s+server\s+error\b|\bbad\s+gateway\b|\bservice\s+unavailable\b|\bgateway\s+time-?out\b|\boverloaded_error\b|\bserver_error\b|\bupstream\s+(?:error|unavailable|time-?out)\b/i;

function readErrorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (typeof error === 'object' && error !== null) {
    const raw = (error as Record<string, unknown>)['name'];
    if (typeof raw === 'string') return raw;
  }
  return '';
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

function readNormalizedErrorCode(
  error: unknown,
  depth = 0,
): string | undefined {
  if (depth > 4 || typeof error !== 'object' || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  const code = record['code'];
  if (typeof code === 'string' && code.trim().length > 0) {
    return code.trim().toLowerCase();
  }
  if (record['cause'] !== undefined) {
    return readNormalizedErrorCode(record['cause'], depth + 1);
  }
  return undefined;
}

function extractCombinedErrorMessage(error: unknown, depth = 0): string {
  const own = extractErrorMessage(error);
  if (depth >= 4 || typeof error !== 'object' || error === null) {
    return own;
  }
  const cause = (error as Record<string, unknown>)['cause'];
  if (cause === undefined) return own;
  const nested = extractCombinedErrorMessage(cause, depth + 1);
  return nested && nested !== own ? `${own}: ${nested}` : own;
}

export function classifyRepairModelFailure(
  error: unknown,
): RepairModelFailureKind {
  if (NON_RETRYABLE_SESSION_ERROR_NAMES.has(readErrorName(error))) {
    return 'non_retryable';
  }

  const auditKind = classifyAuditModelFailure(error);
  if (auditKind === 'aborted') {
    return 'aborted';
  }

  const status = readNumericStatus(error);
  if (status !== undefined && status >= 500 && status <= 599) {
    return 'transient_server_error';
  }

  if (
    auditKind === 'quota_exhausted' ||
    auditKind === 'rate_limited' ||
    auditKind === 'model_not_registered'
  ) {
    return auditKind;
  }

  const code = readNormalizedErrorCode(error);
  if (code !== undefined) {
    if (EXTRA_RATE_LIMIT_CODES.has(code)) {
      return 'rate_limited';
    }
    if (TRANSIENT_SERVER_ERROR_CODES.has(code)) {
      return 'transient_server_error';
    }
  }

  const message = extractCombinedErrorMessage(error);
  if (EXTRA_RATE_LIMIT_PATTERN.test(message)) {
    return 'rate_limited';
  }
  if (TRANSIENT_SERVER_ERROR_PATTERN.test(message)) {
    return 'transient_server_error';
  }

  return 'non_retryable';
}

export function isRepairFailoverEligible(
  kind: RepairModelFailureKind,
): kind is RepairModelFailoverReason {
  return (
    kind === 'quota_exhausted' ||
    kind === 'rate_limited' ||
    kind === 'transient_server_error' ||
    kind === 'model_not_registered'
  );
}

/**
 * Switches the model on a single live session without persisting it as the
 * workspace or user default model (`persistDefault: false`).
 */
export async function applySessionModelTransient(
  runtime: WorkspaceRuntime,
  sessionId: string,
  modelId: string,
  options?: { readonly clientId?: string },
): Promise<void> {
  await runtime.bridge.setSessionModel(
    sessionId,
    {
      sessionId,
      modelId,
      _meta: {
        [SESSION_MODEL_PERSIST_DEFAULT_META_KEY]: false,
      },
    },
    options?.clientId !== undefined
      ? { clientId: options.clientId }
      : undefined,
  );
}

export { listRuntimeAuditModels as listRuntimeRepairModels };

function normalizeChannelKey(modelServiceId: string): string {
  return modelServiceId.trim().toLowerCase();
}

function normalizePrKey(prKey: string): string {
  return prKey.trim().toLowerCase();
}

function hasControlChars(value: string): boolean {
  return /\p{Cc}/u.test(value);
}

function rememberBounded<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

interface PlannedPoolCandidate {
  readonly requested: string;
  readonly role: Exclude<RepairModelCandidateRole, 'explicit'>;
}

interface ResolvedPoolCandidate extends PlannedPoolCandidate {
  readonly resolvedId: string;
  readonly originalIndex: number;
}

async function safeListAvailableModels<TRuntime>(
  listAvailableModels:
    | ((runtime: TRuntime) => Promise<AuditAvailableModelsSnapshot | undefined>)
    | undefined,
  runtime: TRuntime,
): Promise<AuditAvailableModelsSnapshot | undefined> {
  if (!listAvailableModels) return undefined;
  try {
    return await listAvailableModels(runtime);
  } catch {
    return undefined;
  }
}

/**
 * Stateful PR repair model router with multi-channel failover, bounded
 * channel cooldowns (fail-open when every candidate is cooling), and automatic
 * per-PR escalation after consecutive failed repair rounds.
 */
export class PrRepairModelRouter {
  private readonly config: AutofixPrRepairConfig;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly maxCooldownEntries: number;
  private readonly maxTrackedPrs: number;
  private readonly cooldowns = new Map<
    string,
    { readonly displayId: string; readonly expiresAt: number }
  >();
  private readonly consecutiveFailuresByPr = new Map<string, number>();

  constructor(
    config: AutofixPrRepairConfig = DEFAULT_AUTOFIX_PR_REPAIR_CONFIG,
    options: PrRepairModelRouterOptions = {},
  ) {
    this.config = config;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
    this.maxCooldownEntries = Math.max(
      1,
      Math.floor(options.maxCooldownEntries ?? DEFAULT_MAX_COOLDOWN_ENTRIES),
    );
    this.maxTrackedPrs = Math.max(
      1,
      Math.floor(options.maxTrackedPrs ?? DEFAULT_MAX_TRACKED_PRS),
    );
  }

  isConfigured(): boolean {
    return (
      this.config.modelServiceId.trim().length > 0 ||
      this.config.fallbackModelServiceIds.some((id) => id.trim().length > 0) ||
      this.config.escalationModelServiceId.trim().length > 0
    );
  }

  hasCandidatesFor(prKey?: string): boolean {
    return this.buildPlannedPoolCandidates(prKey).length > 0;
  }

  recordPrOutcome(prKey: string, outcome: 'succeeded' | 'failed'): number {
    const key = normalizePrKey(prKey);
    if (!key) return 0;
    if (outcome === 'succeeded') {
      this.consecutiveFailuresByPr.delete(key);
      return 0;
    }
    const next = Math.min(
      (this.consecutiveFailuresByPr.get(key) ?? 0) + 1,
      MAX_CONSECUTIVE_FAILURES,
    );
    rememberBounded(
      this.consecutiveFailuresByPr,
      key,
      next,
      this.maxTrackedPrs,
    );
    return next;
  }

  getConsecutiveFailures(prKey: string): number {
    const key = normalizePrKey(prKey);
    return key ? (this.consecutiveFailuresByPr.get(key) ?? 0) : 0;
  }

  isEscalated(prKey: string): boolean {
    if (this.config.escalationModelServiceId.trim().length === 0) {
      return false;
    }
    return (
      this.getConsecutiveFailures(prKey) >=
      this.config.escalateAfterConsecutiveFailures
    );
  }

  markChannelCooldown(modelServiceId: string): number {
    const key = normalizeChannelKey(modelServiceId);
    const current = this.now();
    const expiresAt = current + this.config.cooldownMs;
    if (!key) return expiresAt;
    this.pruneExpiredCooldowns(current);
    rememberBounded(
      this.cooldowns,
      key,
      { displayId: modelServiceId.trim(), expiresAt },
      this.maxCooldownEntries,
    );
    return expiresAt;
  }

  clearChannelCooldown(modelServiceId: string): void {
    const key = normalizeChannelKey(modelServiceId);
    if (key) {
      this.cooldowns.delete(key);
    }
  }

  getCooldownExpiresAt(modelServiceId: string): number | undefined {
    const key = normalizeChannelKey(modelServiceId);
    if (!key) return undefined;
    const entry = this.cooldowns.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.cooldowns.delete(key);
      return undefined;
    }
    return entry.expiresAt;
  }

  isChannelInCooldown(modelServiceId: string): boolean {
    return this.getCooldownExpiresAt(modelServiceId) !== undefined;
  }

  private pruneExpiredCooldowns(current: number): void {
    for (const [key, entry] of this.cooldowns) {
      if (entry.expiresAt <= current) {
        this.cooldowns.delete(key);
      }
    }
  }

  private buildPlannedPoolCandidates(prKey?: string): PlannedPoolCandidate[] {
    const planned: PlannedPoolCandidate[] = [];
    const seen = new Set<string>();

    const escalation = this.config.escalationModelServiceId.trim();
    if (prKey && escalation.length > 0 && this.isEscalated(prKey)) {
      const key = normalizeChannelKey(escalation);
      seen.add(key);
      planned.push({ requested: escalation, role: 'escalation' });
    }

    const primary = this.config.modelServiceId.trim();
    if (primary.length > 0) {
      const key = normalizeChannelKey(primary);
      if (!seen.has(key)) {
        seen.add(key);
        planned.push({ requested: primary, role: 'primary' });
      }
    }

    let fallbackCount = 0;
    for (const rawFallback of this.config.fallbackModelServiceIds) {
      if (fallbackCount >= AUTOFIX_PR_REPAIR_MAX_FALLBACK_MODELS) break;
      const trimmed = rawFallback.trim();
      if (!trimmed) continue;
      const key = normalizeChannelKey(trimmed);
      if (seen.has(key)) continue;
      seen.add(key);
      fallbackCount += 1;
      planned.push({ requested: trimmed, role: 'fallback' });
    }

    return planned;
  }

  async selectAndApplySessionModel<TRuntime = WorkspaceRuntime>(
    options: SelectAndApplySessionModelOptions<TRuntime>,
  ): Promise<RepairModelApplyResult> {
    const onEvent = options.onEvent ?? (() => {});
    const attempts: RepairModelAttemptRecord[] = [];

    if (options.signal?.aborted) {
      return {
        applied: false,
        reason: 'aborted',
        message: 'Repair model routing aborted.',
        attempts,
      };
    }

    if (options.explicitModelServiceId !== undefined) {
      return this.applyExplicitModel(options, attempts, onEvent);
    }

    const planned = this.buildPlannedPoolCandidates(options.prKey);
    if (planned.length === 0) {
      return {
        applied: false,
        reason: 'unconfigured',
        attempts,
      };
    }

    const escalated =
      options.prKey !== undefined &&
      planned[0]?.role === 'escalation' &&
      this.isEscalated(options.prKey);
    if (escalated && options.prKey) {
      const consecutiveFailures = this.getConsecutiveFailures(options.prKey);
      this.log(
        `PR repair model router: escalating ${options.prKey} after ${consecutiveFailures} consecutive failure(s) to "${planned[0]!.requested}".`,
      );
      onEvent({
        type: 'pr_escalated',
        prKey: options.prKey,
        consecutiveFailures,
        escalationModelServiceId: planned[0]!.requested,
      });
    }

    const snapshot = await safeListAvailableModels(
      options.listAvailableModels,
      options.runtime,
    );
    if (options.signal?.aborted) {
      return {
        applied: false,
        reason: 'aborted',
        message: 'Repair model routing aborted.',
        attempts,
      };
    }

    const availableModels = snapshot?.models;
    const resolvedCandidates: ResolvedPoolCandidate[] = [];
    const seenResolved = new Set<string>();
    let lastFailureKind: RepairModelFailureKind = 'model_not_registered';
    let lastFailureMessage = 'No repair model candidate succeeded.';

    for (const candidate of planned) {
      const match = matchAuditModelCandidate(
        candidate.requested,
        availableModels,
      );
      if (!match.matched) {
        const message = `Repair model "${candidate.requested}" is not registered in available workspace models.`;
        attempts.push({
          requestedModelServiceId: candidate.requested,
          role: candidate.role,
          cooldownBypassed: false,
          outcome: 'skipped',
          failureKind: 'model_not_registered',
          message,
        });
        lastFailureKind = 'model_not_registered';
        lastFailureMessage = message;
        continue;
      }
      const resolvedId = match.modelServiceId;
      const dedupeKey = normalizeChannelKey(resolvedId);
      if (seenResolved.has(dedupeKey)) continue;
      seenResolved.add(dedupeKey);
      resolvedCandidates.push({
        requested: candidate.requested,
        resolvedId,
        role: candidate.role,
        originalIndex: resolvedCandidates.length,
      });
    }

    if (resolvedCandidates.length === 0) {
      this.log(
        `PR repair model router: all configured repair model candidates unavailable (${lastFailureKind}): ${lastFailureMessage}`,
      );
      onEvent({
        type: 'model_exhausted',
        ...(options.prKey ? { prKey: options.prKey } : {}),
        failureKind: lastFailureKind,
        attempts,
        message: lastFailureMessage,
      });
      return {
        applied: false,
        reason: lastFailureKind,
        message: lastFailureMessage,
        attempts,
      };
    }

    const ready: ResolvedPoolCandidate[] = [];
    const cooling: Array<{
      readonly candidate: ResolvedPoolCandidate;
      readonly expiresAt: number;
    }> = [];

    for (const candidate of resolvedCandidates) {
      const expiresAt = this.getCooldownExpiresAt(candidate.resolvedId);
      if (expiresAt === undefined) {
        ready.push(candidate);
      } else {
        cooling.push({ candidate, expiresAt });
      }
    }
    cooling.sort(
      (a, b) =>
        a.expiresAt - b.expiresAt ||
        a.candidate.originalIndex - b.candidate.originalIndex,
    );

    const queue: Array<ResolvedPoolCandidate & { cooldownBypassed: boolean }> =
      [
        ...ready.map((candidate) => ({
          ...candidate,
          cooldownBypassed: false,
        })),
        ...cooling.map(({ candidate }) => ({
          ...candidate,
          cooldownBypassed: true,
        })),
      ];

    for (let i = 0; i < queue.length; i += 1) {
      if (options.signal?.aborted) {
        return {
          applied: false,
          reason: 'aborted',
          message: 'Repair model routing aborted.',
          attempts,
        };
      }

      const candidate = queue[i]!;
      try {
        await options.setSessionModel(
          options.runtime,
          options.sessionId,
          candidate.resolvedId,
        );
        if (candidate.cooldownBypassed) {
          this.clearChannelCooldown(candidate.resolvedId);
        }
        attempts.push({
          requestedModelServiceId: candidate.requested,
          resolvedModelServiceId: candidate.resolvedId,
          role: candidate.role,
          cooldownBypassed: candidate.cooldownBypassed,
          outcome: 'succeeded',
        });
        const usedFallback =
          i > 0 ||
          (candidate.role === 'fallback' &&
            this.config.modelServiceId.trim().length > 0) ||
          (escalated && candidate.role !== 'escalation');
        const appliedEscalation = candidate.role === 'escalation';
        onEvent({
          type: 'model_selected',
          ...(options.prKey ? { prKey: options.prKey } : {}),
          sessionId: options.sessionId,
          modelServiceId: candidate.resolvedId,
          role: candidate.role,
          escalated: appliedEscalation,
          usedFallback,
          cooldownBypassed: candidate.cooldownBypassed,
        });
        return {
          applied: true,
          modelServiceId: candidate.resolvedId,
          role: candidate.role,
          escalated: appliedEscalation,
          usedFallback,
          cooldownBypassed: candidate.cooldownBypassed,
          attempts,
        };
      } catch (error) {
        const failureKind = classifyRepairModelFailure(error);
        const message = extractErrorMessage(error);
        attempts.push({
          requestedModelServiceId: candidate.requested,
          resolvedModelServiceId: candidate.resolvedId,
          role: candidate.role,
          cooldownBypassed: candidate.cooldownBypassed,
          outcome: 'failed',
          failureKind,
          message,
        });
        lastFailureKind = failureKind;
        lastFailureMessage = message;

        if (!isRepairFailoverEligible(failureKind)) {
          return {
            applied: false,
            reason: failureKind,
            message,
            attempts,
          };
        }

        const expiresAt = this.markChannelCooldown(candidate.resolvedId);
        onEvent({
          type: 'channel_cooldown',
          modelServiceId: candidate.resolvedId,
          failureKind,
          expiresAt,
          message,
        });
        const nextTarget = queue[i + 1]?.resolvedId;
        this.log(
          `PR repair model router: channel "${candidate.resolvedId}" failed with ${failureKind} (${message}).${nextTarget ? ` Failing over to "${nextTarget}".` : ' No repair model candidates remaining.'}`,
        );
        onEvent({
          type: 'model_failover',
          ...(options.prKey ? { prKey: options.prKey } : {}),
          fromModelServiceId: candidate.resolvedId,
          ...(nextTarget ? { toModelServiceId: nextTarget } : {}),
          failureKind,
          message,
        });
      }
    }

    this.log(
      `PR repair model router: all repair model candidates exhausted (${lastFailureKind}): ${lastFailureMessage}`,
    );
    onEvent({
      type: 'model_exhausted',
      ...(options.prKey ? { prKey: options.prKey } : {}),
      failureKind: lastFailureKind,
      attempts,
      message: lastFailureMessage,
    });
    return {
      applied: false,
      reason: lastFailureKind,
      message: lastFailureMessage,
      attempts,
    };
  }

  private async applyExplicitModel<TRuntime>(
    options: SelectAndApplySessionModelOptions<TRuntime>,
    attempts: RepairModelAttemptRecord[],
    onEvent: (event: RepairModelRouterEvent) => void,
  ): Promise<RepairModelApplyResult> {
    const raw = options.explicitModelServiceId ?? '';
    if (
      raw.length > AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH * 2 ||
      hasControlChars(raw)
    ) {
      return {
        applied: false,
        reason: 'invalid_model_service_id',
        message: `modelServiceId must be 1-${AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH} characters without control characters.`,
        attempts,
      };
    }
    const trimmed = raw.trim();
    if (
      trimmed.length === 0 ||
      trimmed.length > AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH
    ) {
      return {
        applied: false,
        reason: 'invalid_model_service_id',
        message: `modelServiceId must be 1-${AUTOFIX_PR_REPAIR_MAX_MODEL_ID_LENGTH} characters without control characters.`,
        attempts,
      };
    }

    const snapshot = await safeListAvailableModels(
      options.listAvailableModels,
      options.runtime,
    );
    if (options.signal?.aborted) {
      return {
        applied: false,
        reason: 'aborted',
        message: 'Repair model routing aborted.',
        attempts,
      };
    }

    const match = matchAuditModelCandidate(trimmed, snapshot?.models);
    if (!match.matched) {
      const message = `Model "${trimmed}" is not registered in available workspace models.`;
      attempts.push({
        requestedModelServiceId: trimmed,
        role: 'explicit',
        cooldownBypassed: false,
        outcome: 'skipped',
        failureKind: 'model_not_registered',
        message,
      });
      return {
        applied: false,
        reason: 'model_not_registered',
        message,
        attempts,
      };
    }

    const resolvedId = match.modelServiceId;
    try {
      await options.setSessionModel(
        options.runtime,
        options.sessionId,
        resolvedId,
      );
      attempts.push({
        requestedModelServiceId: trimmed,
        resolvedModelServiceId: resolvedId,
        role: 'explicit',
        cooldownBypassed: false,
        outcome: 'succeeded',
      });
      onEvent({
        type: 'model_selected',
        ...(options.prKey ? { prKey: options.prKey } : {}),
        sessionId: options.sessionId,
        modelServiceId: resolvedId,
        role: 'explicit',
        escalated: false,
        usedFallback: false,
        cooldownBypassed: false,
      });
      return {
        applied: true,
        modelServiceId: resolvedId,
        role: 'explicit',
        escalated: false,
        usedFallback: false,
        cooldownBypassed: false,
        attempts,
      };
    } catch (error) {
      const failureKind = classifyRepairModelFailure(error);
      const message = extractErrorMessage(error);
      attempts.push({
        requestedModelServiceId: trimmed,
        resolvedModelServiceId: resolvedId,
        role: 'explicit',
        cooldownBypassed: false,
        outcome: 'failed',
        failureKind,
        message,
      });
      if (isRepairFailoverEligible(failureKind)) {
        const expiresAt = this.markChannelCooldown(resolvedId);
        onEvent({
          type: 'channel_cooldown',
          modelServiceId: resolvedId,
          failureKind,
          expiresAt,
          message,
        });
      }
      return {
        applied: false,
        reason: failureKind,
        message,
        attempts,
      };
    }
  }
}
