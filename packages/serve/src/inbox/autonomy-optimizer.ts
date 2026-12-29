/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

export const INBOX_AUTONOMY_LEVELS = [
  'observe',
  'recommend',
  'assisted',
  'autonomous',
] as const;

export type InboxAutonomyLevel = (typeof INBOX_AUTONOMY_LEVELS)[number];
export type InboxAutonomyOutcome =
  | 'success'
  | 'failure'
  | 'dispatched'
  | 'unknown';
export type InboxAutonomyVerification = 'verified' | 'unverified' | 'stale';
export type InboxAutonomyHumanIntervention = 'none' | 'correction' | 'takeover';
export type InboxAutonomyFeedback =
  | 'agree'
  | 'disagree'
  | 'conflict'
  | 'unknown';

export interface InboxAutonomySample {
  readonly id: string;
  readonly routineId: string;
  readonly recordedAt: number;
  readonly outcome: InboxAutonomyOutcome;
  readonly verification: InboxAutonomyVerification;
  readonly verifiedHead?: string;
  readonly currentHead?: string;
  readonly humanIntervention?: InboxAutonomyHumanIntervention;
  readonly feedback?: InboxAutonomyFeedback;
  readonly duplicateDispatches?: number;
  readonly attempts?: number;
  readonly cost?: number;
  readonly rolledBack?: boolean;
}

export interface InboxAutonomySampleWindow {
  readonly startAt: number;
  readonly endAt: number;
}

export interface InboxAutonomyThresholds {
  readonly minSamples: number;
  readonly minVerifiedSuccesses: number;
  readonly minSuccessRate: number;
  readonly recentWindowMs: number;
  readonly maxRecentNegativeSamples: number;
}

export const DEFAULT_INBOX_AUTONOMY_THRESHOLDS: InboxAutonomyThresholds = {
  minSamples: 5,
  minVerifiedSuccesses: 4,
  minSuccessRate: 0.8,
  recentWindowMs: 7 * 24 * 60 * 60 * 1000,
  maxRecentNegativeSamples: 0,
};

export interface InboxAutonomyOptimizerInput {
  readonly routineId: string;
  readonly currentLevel: InboxAutonomyLevel;
  readonly hardCeiling: InboxAutonomyLevel;
  readonly sampleWindow: InboxAutonomySampleWindow;
  readonly samples: readonly InboxAutonomySample[];
  readonly thresholds?: Partial<InboxAutonomyThresholds>;
  readonly now?: number;
}

export type InboxAutonomyReasonCode =
  | 'hard_ceiling'
  | 'rollback'
  | 'failure'
  | 'human_intervention'
  | 'duplicate_dispatch'
  | 'recent_degradation'
  | 'multiple_attempts'
  | 'conflicting_feedback'
  | 'negative_feedback'
  | 'dispatch_not_verified'
  | 'stale_verification'
  | 'missing_sample_id'
  | 'unverified_success'
  | 'invalid_verification'
  | 'insufficient_samples'
  | 'low_success_rate'
  | 'promotion_ready'
  | 'at_hard_ceiling';

export interface InboxAutonomyMetrics {
  readonly sampleCount: number;
  readonly verifiedSuccessCount: number;
  readonly verifiedFailureCount: number;
  readonly verifiedSuccessRate: number;
  readonly unverifiedSuccessCount: number;
  readonly staleVerificationCount: number;
  readonly blankIdSampleCount: number;
  readonly dispatchOnlyCount: number;
  readonly failureCount: number;
  readonly rollbackCount: number;
  readonly humanInterventionCount: number;
  readonly humanTakeoverCount: number;
  readonly conflictCount: number;
  readonly disagreementCount: number;
  readonly duplicateDispatchCount: number;
  readonly retryCount: number;
  readonly totalAttempts: number;
  readonly totalCost: number;
  readonly averageCost: number | null;
  readonly recentSampleCount: number;
  readonly recentVerifiedSuccessRate: number | null;
  readonly recentNegativeCount: number;
}

export interface InboxAutonomyRecommendation {
  readonly routineId: string;
  readonly grantsAuthority: false;
  readonly currentLevel: InboxAutonomyLevel;
  readonly hardCeiling: InboxAutonomyLevel;
  readonly nextLevel: InboxAutonomyLevel;
  readonly change: 'hold' | 'raise' | 'lower';
  readonly rollback: boolean;
  readonly confidence: number;
  readonly reason: InboxAutonomyReasonCode;
  readonly reasonCodes: readonly InboxAutonomyReasonCode[];
  readonly explanation: string;
  readonly metrics: InboxAutonomyMetrics;
  readonly fingerprint: string;
}

export interface InboxAutonomyAuthorityBounds {
  readonly hardCeiling: InboxAutonomyLevel;
  readonly allowedWorkspaces?: readonly string[];
  readonly allowedModelPoolIds?: readonly string[];
  readonly allowedPermissions?: readonly string[];
  readonly maxCostPerRun?: number;
}

export interface InboxAutonomyCandidate {
  readonly candidateId: string;
  readonly routineId: string;
  readonly currentLevel: InboxAutonomyLevel;
  readonly hardCeiling?: InboxAutonomyLevel;
  readonly workspaceId?: string;
  readonly modelPoolId?: string;
  readonly permissions?: readonly string[];
  readonly estimatedCostPerRun?: number;
  readonly samples: readonly InboxAutonomySample[];
}

export interface InboxAutonomyCandidateSelectionInput {
  readonly routineId: string;
  readonly authority: InboxAutonomyAuthorityBounds;
  readonly sampleWindow: InboxAutonomySampleWindow;
  readonly candidates: readonly InboxAutonomyCandidate[];
  readonly thresholds?: Partial<InboxAutonomyThresholds>;
  readonly now?: number;
}

export type InboxAutonomyCandidateRejectionReason =
  | 'invalid_candidate'
  | 'duplicate_candidate_id'
  | 'routine_mismatch'
  | 'workspace_not_authorized'
  | 'model_pool_not_authorized'
  | 'permission_not_authorized'
  | 'budget_exceeded'
  | 'cost_unknown';

export interface InboxAutonomyCandidateEvaluation {
  readonly candidateId: string;
  readonly workspaceId: string | null;
  readonly modelPoolId: string | null;
  readonly effectiveCost: number | null;
  readonly recommendation: InboxAutonomyRecommendation;
}

export interface InboxAutonomyRejectedCandidate {
  readonly candidateId: string;
  readonly reasons: readonly InboxAutonomyCandidateRejectionReason[];
}

export type InboxAutonomySelectionReason =
  | 'no_eligible_candidate'
  | 'single_candidate'
  | 'quality'
  | 'cost_tie_breaker'
  | 'deterministic_tie_breaker';

export interface InboxAutonomyCandidateSelection {
  readonly routineId: string;
  readonly grantsAuthority: false;
  readonly hardCeiling: InboxAutonomyLevel;
  readonly selected: InboxAutonomyCandidateEvaluation | null;
  readonly selectionReason: InboxAutonomySelectionReason;
  readonly costTieBreakApplied: boolean;
  readonly candidates: readonly InboxAutonomyCandidateEvaluation[];
  readonly rejected: readonly InboxAutonomyRejectedCandidate[];
  readonly fingerprint: string;
}

const LEVEL_INDEX: Record<InboxAutonomyLevel, number> = {
  observe: 0,
  recommend: 1,
  assisted: 2,
  autonomous: 3,
};

const REASON_EXPLANATIONS: Record<InboxAutonomyReasonCode, string> = {
  hard_ceiling: 'The authorized hard ceiling limits the recommended level.',
  rollback: 'A recorded rollback requires lowering or flagging rollback.',
  failure: 'A recorded failure prevents promotion and triggers rollback.',
  human_intervention:
    'Human correction or takeover prevents promotion and triggers rollback.',
  duplicate_dispatch:
    'Duplicate dispatches indicate unreliable execution and trigger rollback.',
  recent_degradation:
    'Recent negative evidence or falling verified success rate blocks promotion.',
  multiple_attempts: 'Repeated retries prevent promotion until runs stabilize.',
  conflicting_feedback:
    'Conflicting feedback or contradictory sample records block promotion.',
  negative_feedback: 'Negative human feedback prevents promotion.',
  dispatch_not_verified:
    'Dispatch alone is not a verified success and cannot justify promotion.',
  stale_verification:
    'Stale or head-mismatched verification cannot justify promotion.',
  missing_sample_id:
    'A sample with a blank identifier cannot be audited for promotion.',
  unverified_success:
    'Unverified success is not sufficient evidence for promotion.',
  invalid_verification:
    'A missing or unrecognized verification status blocks promotion.',
  insufficient_samples:
    'There are not enough distinct verified samples for promotion.',
  low_success_rate: 'Verified success rate is below the promotion threshold.',
  promotion_ready:
    'Verified routine outcomes satisfy the promotion thresholds.',
  at_hard_ceiling:
    'Verified evidence cannot raise the level above its ceiling.',
};

interface NormalizedSample {
  readonly id: string;
  readonly routineId: string;
  readonly recordedAt: number;
  readonly outcome: InboxAutonomyOutcome;
  readonly verification: InboxAutonomyVerification | null;
  readonly verifiedHead: string | null;
  readonly currentHead: string | null;
  readonly headInvalid: boolean;
  readonly humanIntervention: InboxAutonomyHumanIntervention;
  readonly feedback: InboxAutonomyFeedback;
  readonly duplicateDispatches: number;
  readonly attempts: number;
  readonly cost: number | null;
  readonly rolledBack: boolean;
}

const VALID_OUTCOMES = new Set<InboxAutonomyOutcome>([
  'success',
  'failure',
  'dispatched',
  'unknown',
]);
const VALID_FEEDBACK = new Set<InboxAutonomyFeedback>([
  'agree',
  'disagree',
  'conflict',
  'unknown',
]);

const isLevel = (value: unknown): value is InboxAutonomyLevel =>
  typeof value === 'string' && Object.hasOwn(LEVEL_INDEX, value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const cmpNum = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);

const normalizeZero = (value: number) => (Object.is(value, -0) ? 0 : value);

function safeTag(value: unknown): string {
  if (value === null) return 'null';
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    typeof value === 'undefined'
  ) {
    return String(value);
  }
  return typeof value;
}

const saturateAdd = (a: number, b: number) => {
  const sum = a + b;
  return sum > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : sum;
};

const round = (value: number, digits = 4) => {
  if (!Number.isFinite(value)) return value;
  const n = Number(value.toFixed(digits));
  return normalizeZero(n);
};

const trimOrNull = (value: unknown) => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const minLevel = (a: InboxAutonomyLevel, b: InboxAutonomyLevel) =>
  LEVEL_INDEX[a] <= LEVEL_INDEX[b] ? a : b;

const lowerLevel = (level: InboxAutonomyLevel) =>
  INBOX_AUTONOMY_LEVELS[Math.max(0, LEVEL_INDEX[level] - 1)]!;

function assertControlParams(
  routineId: unknown,
  levels: ReadonlyArray<[unknown, string]>,
  window: unknown,
  now: unknown,
): {
  routineId: string;
  now: number;
  sampleWindow: InboxAutonomySampleWindow;
} {
  const normalizedRoutineId = trimOrNull(routineId);
  if (normalizedRoutineId === null) {
    throw new RangeError('Invalid routineId: must be a non-empty string');
  }
  for (const [value, label] of levels) {
    if (!isLevel(value)) {
      throw new RangeError(`Invalid ${label}: ${safeTag(value)}`);
    }
  }
  if (
    !isRecord(window) ||
    typeof window['startAt'] !== 'number' ||
    typeof window['endAt'] !== 'number' ||
    !Number.isFinite(window['startAt']) ||
    !Number.isFinite(window['endAt']) ||
    window['startAt'] > window['endAt']
  ) {
    throw new RangeError(
      'Invalid sampleWindow: requires finite startAt <= endAt',
    );
  }
  if (now !== undefined && (typeof now !== 'number' || !Number.isFinite(now))) {
    throw new RangeError('Invalid now: must be a finite timestamp');
  }
  const sampleWindow: InboxAutonomySampleWindow = {
    startAt: normalizeZero(window['startAt']),
    endAt: normalizeZero(window['endAt']),
  };
  return {
    routineId: normalizedRoutineId,
    now: normalizeZero(now === undefined ? sampleWindow.endAt : now),
    sampleWindow,
  };
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? JSON.stringify(normalizeZero(value))
      : 'null';
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => cmpStr(a, b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

const sha256Hex = (value: unknown) =>
  createHash('sha256').update(canonicalJson(value)).digest('hex');

function resolveThresholds(
  input: Partial<InboxAutonomyThresholds> | undefined,
): InboxAutonomyThresholds {
  const d = DEFAULT_INBOX_AUTONOMY_THRESHOLDS;
  const raw = isRecord(input) ? input : undefined;
  const fin = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v);
  return {
    minSamples:
      fin(raw?.['minSamples']) && raw['minSamples'] > 0
        ? Math.max(1, Math.ceil(raw['minSamples']))
        : d.minSamples,
    minVerifiedSuccesses:
      fin(raw?.['minVerifiedSuccesses']) && raw['minVerifiedSuccesses'] > 0
        ? Math.max(1, Math.ceil(raw['minVerifiedSuccesses']))
        : d.minVerifiedSuccesses,
    minSuccessRate:
      fin(raw?.['minSuccessRate']) && raw['minSuccessRate'] > 0
        ? Math.min(1, raw['minSuccessRate'])
        : d.minSuccessRate,
    recentWindowMs:
      fin(raw?.['recentWindowMs']) && raw['recentWindowMs'] >= 0
        ? normalizeZero(raw['recentWindowMs'])
        : d.recentWindowMs,
    maxRecentNegativeSamples:
      fin(raw?.['maxRecentNegativeSamples']) &&
      raw['maxRecentNegativeSamples'] >= 0
        ? normalizeZero(Math.floor(raw['maxRecentNegativeSamples']))
        : d.maxRecentNegativeSamples,
  };
}

function isInvalidSampleCost(cost: unknown): boolean {
  return (
    cost !== undefined &&
    (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0)
  );
}

function normalizeSample(sample: InboxAutonomySample): NormalizedSample {
  const cost =
    typeof sample.cost === 'number' &&
    Number.isFinite(sample.cost) &&
    sample.cost >= 0
      ? normalizeZero(sample.cost)
      : null;
  const outcome: InboxAutonomyOutcome =
    typeof sample.outcome === 'string' &&
    VALID_OUTCOMES.has(sample.outcome as InboxAutonomyOutcome)
      ? sample.outcome
      : 'failure';
  const verification =
    sample.verification === 'verified' ||
    sample.verification === 'unverified' ||
    sample.verification === 'stale'
      ? sample.verification
      : null;
  const verifiedHead = trimOrNull(sample.verifiedHead);
  const currentHead = trimOrNull(sample.currentHead);
  const headInvalid =
    (sample.verifiedHead !== undefined && verifiedHead === null) ||
    (sample.currentHead !== undefined && currentHead === null);
  const humanIntervention: InboxAutonomyHumanIntervention =
    sample.humanIntervention === undefined ||
    sample.humanIntervention === 'none'
      ? 'none'
      : sample.humanIntervention === 'takeover'
        ? 'takeover'
        : 'correction';
  const feedback: InboxAutonomyFeedback =
    typeof sample.feedback === 'string' &&
    VALID_FEEDBACK.has(sample.feedback as InboxAutonomyFeedback)
      ? sample.feedback
      : sample.feedback === undefined
        ? 'unknown'
        : 'conflict';
  let duplicateDispatches = 0;
  if (sample.duplicateDispatches !== undefined) {
    if (typeof sample.duplicateDispatches !== 'number') {
      duplicateDispatches = 1;
    } else if (Number.isNaN(sample.duplicateDispatches)) {
      duplicateDispatches = 1;
    } else if (sample.duplicateDispatches === Number.POSITIVE_INFINITY) {
      duplicateDispatches = 1;
    } else if (sample.duplicateDispatches > 0) {
      duplicateDispatches = Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.ceil(sample.duplicateDispatches),
      );
    }
  }
  let attempts = 1;
  if (sample.attempts !== undefined) {
    if (typeof sample.attempts !== 'number') {
      attempts = 2;
    } else if (Number.isNaN(sample.attempts)) {
      attempts = 2;
    } else if (sample.attempts === Number.POSITIVE_INFINITY) {
      attempts = 2;
    } else if (sample.attempts > 1) {
      attempts = Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(sample.attempts));
    }
  }
  return {
    id: typeof sample.id === 'string' ? sample.id.trim() : '',
    routineId:
      typeof sample.routineId === 'string' ? sample.routineId.trim() : '',
    recordedAt: normalizeZero(sample.recordedAt),
    outcome,
    verification,
    verifiedHead,
    currentHead,
    headInvalid,
    humanIntervention,
    feedback,
    duplicateDispatches,
    attempts,
    cost,
    rolledBack: sample.rolledBack !== undefined && sample.rolledBack !== false,
  };
}

const isStale = (s: NormalizedSample) =>
  s.verification === 'stale' ||
  s.headInvalid ||
  (s.currentHead !== null && s.verifiedHead !== s.currentHead);

const sampleDedupeKey = (s: NormalizedSample) =>
  JSON.stringify([
    s.id,
    s.routineId,
    s.recordedAt,
    s.outcome,
    s.verification,
    s.verifiedHead,
    s.currentHead,
    s.headInvalid,
    s.humanIntervention,
    s.feedback,
    s.duplicateDispatches,
    s.attempts,
    s.cost,
    s.rolledBack,
  ]);

const isCleanVerifiedSuccess = (s: NormalizedSample) =>
  s.id.length > 0 &&
  s.outcome === 'success' &&
  s.verification === 'verified' &&
  !isStale(s) &&
  !s.rolledBack &&
  s.humanIntervention === 'none' &&
  s.duplicateDispatches === 0 &&
  s.feedback !== 'disagree' &&
  s.feedback !== 'conflict';

const isNegative = (s: NormalizedSample) =>
  s.outcome === 'failure' ||
  s.rolledBack ||
  s.humanIntervention !== 'none' ||
  s.feedback === 'disagree' ||
  s.feedback === 'conflict' ||
  s.duplicateDispatches > 0 ||
  s.attempts > 1;

function prepareWindowSamples(
  samples: readonly InboxAutonomySample[],
  routineId: string,
  window: InboxAutonomySampleWindow,
): InboxAutonomySample[] {
  const prepared: InboxAutonomySample[] = [];
  for (const s of samples) {
    if (!isRecord(s)) continue;
    if (trimOrNull(s.routineId) !== routineId) continue;
    const sample = s as unknown as InboxAutonomySample;
    if (
      typeof sample.recordedAt !== 'number' ||
      !Number.isFinite(sample.recordedAt)
    ) {
      prepared.push({
        ...sample,
        recordedAt: window.endAt,
        outcome: 'failure',
      });
      continue;
    }
    if (
      sample.recordedAt >= window.startAt &&
      sample.recordedAt <= window.endAt
    ) {
      prepared.push(sample);
    }
  }
  return prepared;
}

function parseDecimal(value: number): { digits: bigint; scale: number } {
  const normalized = normalizeZero(value);
  if (normalized === 0) return { digits: 0n, scale: 0 };
  const [coeff, expPart] = String(normalized).split('e');
  const exp = expPart ? Number.parseInt(expPart, 10) : 0;
  const dot = coeff!.indexOf('.');
  const fracLen = dot === -1 ? 0 : coeff!.length - dot - 1;
  const digits = BigInt(dot === -1 ? coeff! : coeff!.replace('.', ''));
  return { digits, scale: exp - fracLen };
}

function exceedsPerRunBudget(
  costs: readonly number[],
  maxCostPerRun: number,
): boolean {
  if (costs.length === 0) return true;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = -1;
  for (const c of costs) {
    if (c < minVal) minVal = c;
    if (c > maxVal) maxVal = c;
  }
  if (maxVal <= maxCostPerRun) return false;
  if (minVal > maxCostPerRun) return true;
  const parsedCosts = costs.map(parseDecimal);
  const parsedBudget = parseDecimal(maxCostPerRun);
  let minScale = parsedBudget.scale;
  for (const item of parsedCosts) {
    if (item.scale < minScale) minScale = item.scale;
  }
  let totalScaled = 0n;
  for (const item of parsedCosts) {
    totalScaled += item.digits * 10n ** BigInt(item.scale - minScale);
  }
  const budgetScaled =
    parsedBudget.digits *
    10n ** BigInt(parsedBudget.scale - minScale) *
    BigInt(costs.length);
  return totalScaled > budgetScaled;
}

function compareRatioToDecimal(
  numerator: number,
  denominator: number,
  threshold: number,
): number {
  const parsed = parseDecimal(threshold);
  const scaleFactor = parsed.scale < 0 ? 10n ** BigInt(-parsed.scale) : 1n;
  const thresholdFactor = parsed.scale > 0 ? 10n ** BigInt(parsed.scale) : 1n;
  const left = BigInt(numerator) * scaleFactor;
  const right = BigInt(denominator) * parsed.digits * thresholdFactor;
  return left < right ? -1 : left > right ? 1 : 0;
}

interface ExactCost {
  readonly digits: bigint;
  readonly scale: number;
  readonly divisor: bigint;
}

function exactAverageCost(costs: readonly number[]): ExactCost {
  const parsed = costs.map(parseDecimal);
  let minScale = Number.POSITIVE_INFINITY;
  for (const item of parsed) {
    if (item.scale < minScale) minScale = item.scale;
  }
  let digits = 0n;
  for (const item of parsed) {
    digits += item.digits * 10n ** BigInt(item.scale - minScale);
  }
  return { digits, scale: minScale, divisor: BigInt(costs.length) };
}

const exactDecimalCost = (value: number): ExactCost => ({
  ...parseDecimal(value),
  divisor: 1n,
});

function exactCostToNumber(cost: ExactCost): number {
  if (cost.digits % cost.divisor === 0n) {
    const quotient = cost.digits / cost.divisor;
    const exact = Number(`${quotient}e${cost.scale}`);
    if (Number.isFinite(exact)) return normalizeZero(exact);
  }
  const direct = Number(`${cost.digits}e${cost.scale}`) / Number(cost.divisor);
  if (Number.isFinite(direct)) return normalizeZero(direct);
  if (cost.scale >= 0) {
    const scaled =
      (Number(cost.digits) / Number(cost.divisor)) * 10 ** cost.scale;
    if (Number.isFinite(scaled)) return normalizeZero(scaled);
  }
  return Number.NaN;
}

function compareExactCost(a: ExactCost | null, b: ExactCost | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const commonScale = Math.min(a.scale, b.scale);
  const aScaled = a.digits * 10n ** BigInt(a.scale - commonScale) * b.divisor;
  const bScaled = b.digits * 10n ** BigInt(b.scale - commonScale) * a.divisor;
  return compareBigInt(aScaled, bScaled);
}

function evaluateInboxAutonomy(input: InboxAutonomyOptimizerInput): {
  recommendation: InboxAutonomyRecommendation;
  groupCosts: number[];
} {
  if (!isRecord(input) || !Array.isArray(input.samples)) {
    throw new RangeError('Invalid optimizer input: samples must be an array');
  }
  const { routineId, now, sampleWindow } = assertControlParams(
    input.routineId,
    [
      [input.currentLevel, 'currentLevel'],
      [input.hardCeiling, 'hardCeiling'],
    ],
    input.sampleWindow,
    input.now,
  );
  const thresholds = resolveThresholds(input.thresholds);

  const sorted = prepareWindowSamples(input.samples, routineId, sampleWindow)
    .map(normalizeSample)
    .sort(
      (a, b) =>
        cmpNum(a.recordedAt, b.recordedAt) ||
        cmpStr(a.id, b.id) ||
        cmpStr(sampleDedupeKey(a), sampleDedupeKey(b)),
    );

  // Deduplicate exact replay rows and group by sample ID so replays cannot
  // inflate counts while contradictory rows for an ID keep all negative signals.
  const seen = new Set<string>();
  const normalized: NormalizedSample[] = [];
  const groups = new Map<string, NormalizedSample[]>();
  let anonIndex = 0;
  for (const s of sorted) {
    const key = sampleDedupeKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(s);
    const groupKey = s.id.length > 0 ? `id:${s.id}` : `anon:${anonIndex++}`;
    const list = groups.get(groupKey);
    if (list) list.push(s);
    else groups.set(groupKey, [s]);
  }

  const recentStart = now - thresholds.recentWindowMs;
  const counts = {
    verifiedSuccess: 0,
    verifiedFailure: 0,
    unverifiedSuccess: 0,
    stale: 0,
    blankId: 0,
    dispatchOnly: 0,
    failure: 0,
    rollback: 0,
    humanIntervention: 0,
    humanTakeover: 0,
    conflict: 0,
    agree: 0,
    disagreement: 0,
    duplicateDispatch: 0,
    retry: 0,
    totalAttempts: 0,
    costSamples: 0,
    recentSamples: 0,
    recentVerifiedSuccess: 0,
    recentNegative: 0,
    earlierSamples: 0,
    earlierVerifiedSuccess: 0,
  };
  let totalCostRaw = 0;
  let runningMeanCost = 0;
  let sampleCount = 0;
  const groupCosts: number[] = [];

  for (const rows of groups.values()) {
    const blankId = rows[0]!.id.length === 0;
    if (blankId) counts.blankId++;
    else sampleCount++;
    const idConflict = rows.length > 1;
    const cleanSuccess = !idConflict && isCleanVerifiedSuccess(rows[0]!);
    if (idConflict) counts.conflict++;
    if (cleanSuccess) counts.verifiedSuccess++;
    if (
      rows.some(
        (r) =>
          r.outcome === 'failure' &&
          r.verification === 'verified' &&
          !isStale(r),
      )
    ) {
      counts.verifiedFailure++;
    }
    if (rows.some(isStale)) counts.stale++;
    if (
      rows.some(
        (r) =>
          r.outcome === 'success' &&
          !isStale(r) &&
          (r.verification !== 'verified' || r.id.length === 0),
      )
    ) {
      counts.unverifiedSuccess++;
    }
    if (rows.some((r) => r.outcome === 'dispatched')) counts.dispatchOnly++;
    if (rows.some((r) => r.outcome === 'failure')) counts.failure++;
    if (rows.some((r) => r.rolledBack)) counts.rollback++;
    if (rows.some((r) => r.humanIntervention !== 'none')) {
      counts.humanIntervention++;
    }
    if (rows.some((r) => r.humanIntervention === 'takeover')) {
      counts.humanTakeover++;
    }
    if (rows.some((r) => r.feedback === 'conflict')) counts.conflict++;
    if (rows.some((r) => r.feedback === 'agree')) counts.agree++;
    if (rows.some((r) => r.feedback === 'disagree')) counts.disagreement++;

    let dupDispatches = 0;
    let attempts = 1;
    let maxGroupCost: number | null = null;
    for (const r of rows) {
      if (r.duplicateDispatches > dupDispatches) {
        dupDispatches = r.duplicateDispatches;
      }
      if (r.attempts > attempts) attempts = r.attempts;
      if (r.cost !== null && (maxGroupCost === null || r.cost > maxGroupCost)) {
        maxGroupCost = r.cost;
      }
    }
    counts.duplicateDispatch = saturateAdd(
      counts.duplicateDispatch,
      dupDispatches,
    );
    counts.retry = saturateAdd(counts.retry, Math.max(0, attempts - 1));
    counts.totalAttempts = saturateAdd(counts.totalAttempts, attempts);

    if (!blankId && maxGroupCost !== null) {
      groupCosts.push(maxGroupCost);
      totalCostRaw += maxGroupCost;
      counts.costSamples++;
      runningMeanCost += (maxGroupCost - runningMeanCost) / counts.costSamples;
    }

    if (!blankId) {
      if (rows.some((r) => r.recordedAt >= recentStart)) {
        counts.recentSamples++;
        if (cleanSuccess) counts.recentVerifiedSuccess++;
        if (idConflict || rows.some(isNegative)) counts.recentNegative++;
      } else {
        counts.earlierSamples++;
        if (cleanSuccess) counts.earlierVerifiedSuccess++;
      }
    }
  }

  const conflictCount =
    counts.conflict + (counts.agree > 0 && counts.disagreement > 0 ? 1 : 0);
  const verifiedSuccessRate =
    sampleCount === 0 ? 0 : counts.verifiedSuccess / sampleCount;
  const recentVerifiedSuccessRate =
    counts.recentSamples === 0
      ? null
      : counts.recentVerifiedSuccess / counts.recentSamples;

  const rawAverageCost =
    counts.costSamples === 0
      ? null
      : Number.isFinite(totalCostRaw)
        ? totalCostRaw / counts.costSamples
        : runningMeanCost;
  const safeTotalCost = Number.isFinite(totalCostRaw)
    ? round(totalCostRaw, 6)
    : Number.MAX_VALUE;

  const metrics: InboxAutonomyMetrics = {
    sampleCount,
    verifiedSuccessCount: counts.verifiedSuccess,
    verifiedFailureCount: counts.verifiedFailure,
    verifiedSuccessRate,
    unverifiedSuccessCount: counts.unverifiedSuccess,
    staleVerificationCount: counts.stale,
    blankIdSampleCount: counts.blankId,
    dispatchOnlyCount: counts.dispatchOnly,
    failureCount: counts.failure,
    rollbackCount: counts.rollback,
    humanInterventionCount: counts.humanIntervention,
    humanTakeoverCount: counts.humanTakeover,
    conflictCount,
    disagreementCount: counts.disagreement,
    duplicateDispatchCount: counts.duplicateDispatch,
    retryCount: counts.retry,
    totalAttempts: counts.totalAttempts,
    totalCost: safeTotalCost,
    averageCost: rawAverageCost === null ? null : round(rawAverageCost, 6),
    recentSampleCount: counts.recentSamples,
    recentVerifiedSuccessRate,
    recentNegativeCount: counts.recentNegative,
  };

  const meetsMinSuccessRate =
    sampleCount > 0 &&
    compareRatioToDecimal(
      counts.verifiedSuccess,
      sampleCount,
      thresholds.minSuccessRate,
    ) >= 0;
  const hasRateDegradation =
    counts.earlierSamples > 0 &&
    counts.earlierVerifiedSuccess > 0 &&
    counts.recentSamples > 0 &&
    compareRatioToDecimal(
      counts.recentVerifiedSuccess,
      counts.recentSamples,
      thresholds.minSuccessRate,
    ) < 0 &&
    BigInt(counts.recentVerifiedSuccess) * BigInt(counts.earlierSamples) <
      BigInt(counts.earlierVerifiedSuccess) * BigInt(counts.recentSamples);
  const hasRecentDegradation =
    counts.recentNegative > thresholds.maxRecentNegativeSamples ||
    hasRateDegradation;
  const hasRollbackTrigger =
    counts.failure > 0 ||
    counts.rollback > 0 ||
    counts.humanIntervention > 0 ||
    counts.duplicateDispatch > 0;
  const hasEnoughSamples =
    sampleCount >= thresholds.minSamples &&
    counts.verifiedSuccess >= thresholds.minVerifiedSuccesses;
  const invalidVerification = normalized.some((s) => s.verification === null);
  const promotionEligible =
    hasEnoughSamples &&
    meetsMinSuccessRate &&
    !invalidVerification &&
    counts.unverifiedSuccess === 0 &&
    counts.stale === 0 &&
    counts.blankId === 0 &&
    counts.dispatchOnly === 0 &&
    conflictCount === 0 &&
    counts.disagreement === 0 &&
    counts.retry === 0 &&
    !hasRecentDegradation &&
    !hasRollbackTrigger;

  const currentIndex = LEVEL_INDEX[input.currentLevel];
  const ceilingIndex = LEVEL_INDEX[input.hardCeiling];
  const clampedCurrent = minLevel(input.currentLevel, input.hardCeiling);
  const nextLevel = hasRollbackTrigger
    ? lowerLevel(clampedCurrent)
    : promotionEligible && currentIndex < ceilingIndex
      ? INBOX_AUTONOMY_LEVELS[currentIndex + 1]!
      : clampedCurrent;
  const nextIndex = LEVEL_INDEX[nextLevel];

  const reasonCodes: InboxAutonomyReasonCode[] = [];
  if (currentIndex > ceilingIndex) reasonCodes.push('hard_ceiling');
  if (counts.rollback > 0) reasonCodes.push('rollback');
  if (counts.failure > 0) reasonCodes.push('failure');
  if (counts.humanIntervention > 0) reasonCodes.push('human_intervention');
  if (counts.duplicateDispatch > 0) reasonCodes.push('duplicate_dispatch');
  if (hasRecentDegradation) reasonCodes.push('recent_degradation');
  if (counts.retry > 0) reasonCodes.push('multiple_attempts');
  if (conflictCount > 0) reasonCodes.push('conflicting_feedback');
  if (counts.disagreement > 0) reasonCodes.push('negative_feedback');
  if (counts.dispatchOnly > 0) reasonCodes.push('dispatch_not_verified');
  if (counts.stale > 0) reasonCodes.push('stale_verification');
  if (counts.blankId > 0) reasonCodes.push('missing_sample_id');
  if (counts.unverifiedSuccess > 0) reasonCodes.push('unverified_success');
  if (invalidVerification) reasonCodes.push('invalid_verification');
  if (!hasEnoughSamples) reasonCodes.push('insufficient_samples');
  if (hasEnoughSamples && !meetsMinSuccessRate) {
    reasonCodes.push('low_success_rate');
  }
  if (promotionEligible && currentIndex < ceilingIndex) {
    reasonCodes.push('promotion_ready');
  }
  if (promotionEligible && currentIndex === ceilingIndex) {
    reasonCodes.push('at_hard_ceiling');
  }

  const confidence =
    sampleCount === 0
      ? 0
      : round(
          sampleCount >= thresholds.minSamples
            ? counts.verifiedSuccess / sampleCount
            : counts.verifiedSuccess / thresholds.minSamples,
        );
  const change =
    nextIndex > currentIndex
      ? 'raise'
      : nextIndex < currentIndex
        ? 'lower'
        : 'hold';
  const rollback = change === 'lower' || hasRollbackTrigger;
  const fingerprint = sha256Hex({
    version: 3,
    routineId,
    currentLevel: input.currentLevel,
    hardCeiling: input.hardCeiling,
    sampleWindow,
    now,
    thresholds,
    samples: normalized,
    recommendation: {
      grantsAuthority: false,
      nextLevel,
      change,
      rollback,
      confidence,
      reasonCodes,
      metrics,
    },
  });

  return {
    recommendation: {
      routineId,
      grantsAuthority: false,
      currentLevel: input.currentLevel,
      hardCeiling: input.hardCeiling,
      nextLevel,
      change,
      rollback,
      confidence,
      reason: reasonCodes[0]!,
      reasonCodes,
      explanation: reasonCodes
        .map((code) => REASON_EXPLANATIONS[code])
        .join(' '),
      metrics,
      fingerprint,
    },
    groupCosts,
  };
}

export function optimizeInboxAutonomy(
  input: InboxAutonomyOptimizerInput,
): InboxAutonomyRecommendation {
  return evaluateInboxAutonomy(input).recommendation;
}

function compareBigInt(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareExactRate(
  ma: InboxAutonomyMetrics,
  mb: InboxAutonomyMetrics,
): number {
  if (ma.sampleCount === 0 && mb.sampleCount === 0) return 0;
  if (ma.sampleCount === 0) return mb.verifiedSuccessCount > 0 ? 1 : 0;
  if (mb.sampleCount === 0) return ma.verifiedSuccessCount > 0 ? -1 : 0;
  return compareBigInt(
    BigInt(mb.verifiedSuccessCount) * BigInt(ma.sampleCount),
    BigInt(ma.verifiedSuccessCount) * BigInt(mb.sampleCount),
  );
}

function compareExactConfidence(
  ma: InboxAutonomyMetrics,
  mb: InboxAutonomyMetrics,
  minSamples: number,
): number {
  const minSamplesBig = BigInt(minSamples);
  const aNum = ma.sampleCount === 0 ? 0n : BigInt(ma.verifiedSuccessCount);
  const aDen =
    ma.sampleCount === 0
      ? 1n
      : ma.sampleCount >= minSamples
        ? BigInt(ma.sampleCount)
        : minSamplesBig;
  const bNum = mb.sampleCount === 0 ? 0n : BigInt(mb.verifiedSuccessCount);
  const bDen =
    mb.sampleCount === 0
      ? 1n
      : mb.sampleCount >= minSamples
        ? BigInt(mb.sampleCount)
        : minSamplesBig;
  return compareBigInt(bNum * aDen, aNum * bDen);
}

function compareCandidateQuality(
  a: InboxAutonomyCandidateEvaluation,
  b: InboxAutonomyCandidateEvaluation,
  minSamples: number,
): number {
  const ra = a.recommendation;
  const rb = b.recommendation;
  const ma = ra.metrics;
  const mb = rb.metrics;
  const severe = (m: InboxAutonomyMetrics) =>
    BigInt(m.failureCount) +
    BigInt(m.rollbackCount) +
    BigInt(m.humanInterventionCount) +
    BigInt(m.duplicateDispatchCount);
  const unverified = (m: InboxAutonomyMetrics) =>
    BigInt(m.unverifiedSuccessCount) +
    BigInt(m.staleVerificationCount) +
    BigInt(m.dispatchOnlyCount);
  const flag = (
    r: InboxAutonomyRecommendation,
    code: InboxAutonomyReasonCode,
  ) => (r.reasonCodes.includes(code) ? 1 : 0);

  return (
    Number(ra.rollback) - Number(rb.rollback) ||
    compareBigInt(severe(ma), severe(mb)) ||
    cmpNum(ma.blankIdSampleCount, mb.blankIdSampleCount) ||
    flag(ra, 'invalid_verification') - flag(rb, 'invalid_verification') ||
    flag(ra, 'recent_degradation') - flag(rb, 'recent_degradation') ||
    cmpNum(ma.recentNegativeCount, mb.recentNegativeCount) ||
    flag(ra, 'insufficient_samples') - flag(rb, 'insufficient_samples') ||
    flag(ra, 'low_success_rate') - flag(rb, 'low_success_rate') ||
    compareExactRate(ma, mb) ||
    cmpNum(ma.conflictCount, mb.conflictCount) ||
    cmpNum(ma.disagreementCount, mb.disagreementCount) ||
    compareBigInt(unverified(ma), unverified(mb)) ||
    cmpNum(ma.retryCount, mb.retryCount) ||
    compareExactConfidence(ma, mb, minSamples) ||
    LEVEL_INDEX[rb.nextLevel] - LEVEL_INDEX[ra.nextLevel]
  );
}

function parseAllowlist(
  values: unknown,
  label: string,
): { list: readonly string[]; set: ReadonlySet<string> } | undefined {
  if (values === undefined) return undefined;
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string')) {
    throw new RangeError(`Invalid ${label}: must be an array of strings`);
  }
  const normalized = [
    ...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0)),
  ].sort(cmpStr);
  return { list: normalized, set: new Set(normalized) };
}

function normalizedStringKey(
  value: unknown,
): string | null | { invalid: string } {
  if (value === undefined) return null;
  if (typeof value === 'string') return trimOrNull(value);
  return { invalid: typeof value };
}

function canonicalCandidateKey(
  candidate: Record<string, unknown>,
  routineId: string,
  authorityCeiling: InboxAutonomyLevel,
  sampleWindow: InboxAutonomySampleWindow,
): { key: string; candidateId: string } {
  const candidateId = trimOrNull(candidate['candidateId']) ?? '';
  const routineIdKey = normalizedStringKey(candidate['routineId']);
  const rawPerms = candidate['permissions'];
  let permissionsKey: unknown = null;
  if (rawPerms !== undefined) {
    if (
      Array.isArray(rawPerms) &&
      rawPerms.every((p) => typeof p === 'string' && p.trim().length > 0)
    ) {
      const normalized = [
        ...new Set((rawPerms as string[]).map((p) => p.trim())),
      ].sort(cmpStr);
      permissionsKey = normalized.length > 0 ? normalized : null;
    } else if (Array.isArray(rawPerms)) {
      permissionsKey = {
        invalid: rawPerms.map((p) =>
          typeof p === 'string' ? `str:${p}` : `type:${typeof p}`,
        ),
      };
    } else {
      permissionsKey = { invalidType: typeof rawPerms };
    }
  }
  const rawHardCeiling = candidate['hardCeiling'];
  const hardCeilingKey =
    rawHardCeiling === undefined
      ? authorityCeiling
      : isLevel(rawHardCeiling)
        ? minLevel(authorityCeiling, rawHardCeiling)
        : { invalid: typeof rawHardCeiling };
  const rawEstimated = candidate['estimatedCostPerRun'];
  const estimatedCostKey =
    rawEstimated === undefined
      ? null
      : typeof rawEstimated === 'number' &&
          Number.isFinite(rawEstimated) &&
          rawEstimated >= 0
        ? normalizeZero(rawEstimated)
        : { invalid: typeof rawEstimated, tag: safeTag(rawEstimated) };
  const rawSamples = candidate['samples'];
  let samplesKey: unknown;
  if (!Array.isArray(rawSamples)) {
    samplesKey = { invalidType: typeof rawSamples };
  } else {
    const prepared = prepareWindowSamples(
      rawSamples as readonly InboxAutonomySample[],
      routineId,
      sampleWindow,
    );
    const entries = prepared.map((s) =>
      canonicalJson({
        sample: normalizeSample(s),
        invalidCost: isInvalidSampleCost(s.cost)
          ? `${typeof s.cost}:${safeTag(s.cost)}`
          : null,
      }),
    );
    samplesKey = [...new Set(entries)].sort(cmpStr);
  }
  const key = canonicalJson({
    candidateId,
    candidateIdValid: typeof candidate['candidateId'] === 'string',
    routineId: routineIdKey,
    currentLevel:
      typeof candidate['currentLevel'] === 'string'
        ? candidate['currentLevel']
        : { invalid: typeof candidate['currentLevel'] },
    hardCeiling: hardCeilingKey,
    workspaceId: normalizedStringKey(candidate['workspaceId']),
    modelPoolId: normalizedStringKey(candidate['modelPoolId']),
    permissions: permissionsKey,
    estimatedCostPerRun: estimatedCostKey,
    samples: samplesKey,
  });
  return { key, candidateId };
}

export function selectInboxAutonomyCandidate(
  input: InboxAutonomyCandidateSelectionInput,
): InboxAutonomyCandidateSelection {
  if (
    !isRecord(input) ||
    !isRecord(input.authority) ||
    !Array.isArray(input.candidates)
  ) {
    throw new RangeError(
      'Invalid candidate selection input: requires authority and candidates array',
    );
  }
  const { routineId, now, sampleWindow } = assertControlParams(
    input.routineId,
    [[input.authority.hardCeiling, 'authority.hardCeiling']],
    input.sampleWindow,
    input.now,
  );
  const rawMaxCost = input.authority.maxCostPerRun;
  if (
    rawMaxCost !== undefined &&
    (typeof rawMaxCost !== 'number' ||
      !Number.isFinite(rawMaxCost) ||
      rawMaxCost < 0)
  ) {
    throw new RangeError(
      'Invalid authority.maxCostPerRun: must be a non-negative finite number',
    );
  }
  const maxCostPerRun =
    rawMaxCost === undefined ? undefined : normalizeZero(rawMaxCost);
  const thresholds = resolveThresholds(input.thresholds);
  const allowedWorkspaces = parseAllowlist(
    input.authority.allowedWorkspaces,
    'authority.allowedWorkspaces',
  );
  const allowedModelPools = parseAllowlist(
    input.authority.allowedModelPoolIds,
    'authority.allowedModelPoolIds',
  );
  const allowedPermissions = parseAllowlist(
    input.authority.allowedPermissions,
    'authority.allowedPermissions',
  );

  const uniqueCandidates: Array<Record<string, unknown>> = [];
  const seenPayloads = new Set<string>();
  const idVariants = new Map<string, Set<string>>();
  const rejectedMap = new Map<
    string,
    { candidateId: string; reasons: Set<InboxAutonomyCandidateRejectionReason> }
  >();
  let invalidIdx = 0;
  const reject = (
    candidateId: string,
    reasons: readonly InboxAutonomyCandidateRejectionReason[],
  ) => {
    const key =
      candidateId.length > 0 ? `id:${candidateId}` : `invalid:${invalidIdx++}`;
    const entry = rejectedMap.get(key) ?? {
      candidateId,
      reasons: new Set<InboxAutonomyCandidateRejectionReason>(),
    };
    for (const r of reasons) entry.reasons.add(r);
    rejectedMap.set(key, entry);
  };

  for (const c of input.candidates) {
    if (!isRecord(c)) {
      reject('', ['invalid_candidate']);
      continue;
    }
    const { key, candidateId } = canonicalCandidateKey(
      c,
      routineId,
      input.authority.hardCeiling,
      sampleWindow,
    );
    if (seenPayloads.has(key)) continue;
    seenPayloads.add(key);
    uniqueCandidates.push(c);
    if (candidateId.length > 0) {
      const variants = idVariants.get(candidateId) ?? new Set<string>();
      variants.add(key);
      idVariants.set(candidateId, variants);
    }
  }

  const ranked: Array<{
    evaluation: InboxAutonomyCandidateEvaluation;
    exactCost: ExactCost | null;
  }> = [];

  for (const rawCandidate of uniqueCandidates) {
    const c = rawCandidate as unknown as InboxAutonomyCandidate;
    const candidateId = trimOrNull(c.candidateId) ?? '';
    const reasons: InboxAutonomyCandidateRejectionReason[] = [];
    const hasSamplesArray = Array.isArray(c.samples);
    const windowSamples = hasSamplesArray
      ? prepareWindowSamples(c.samples, routineId, sampleWindow)
      : [];
    const hasInvalidCostSample = windowSamples.some((s) =>
      isInvalidSampleCost(s.cost),
    );
    const rawPerms = c.permissions;
    const hasValidPerms =
      rawPerms === undefined ||
      (Array.isArray(rawPerms) &&
        rawPerms.every((p) => typeof p === 'string' && p.trim().length > 0));
    const hasInvalidWorkspaceType =
      c.workspaceId !== undefined && typeof c.workspaceId !== 'string';
    const hasInvalidModelPoolType =
      c.modelPoolId !== undefined && typeof c.modelPoolId !== 'string';
    if (
      candidateId.length === 0 ||
      !isLevel(c.currentLevel) ||
      (c.hardCeiling !== undefined && !isLevel(c.hardCeiling)) ||
      (c.estimatedCostPerRun !== undefined &&
        (typeof c.estimatedCostPerRun !== 'number' ||
          !Number.isFinite(c.estimatedCostPerRun) ||
          c.estimatedCostPerRun < 0)) ||
      !hasSamplesArray ||
      !hasValidPerms ||
      hasInvalidWorkspaceType ||
      hasInvalidModelPoolType ||
      hasInvalidCostSample
    ) {
      reasons.push('invalid_candidate');
    }
    if (
      candidateId.length > 0 &&
      (idVariants.get(candidateId)?.size ?? 0) > 1
    ) {
      reasons.push('duplicate_candidate_id');
    }
    if (trimOrNull(c.routineId) !== routineId) reasons.push('routine_mismatch');
    const workspaceId = trimOrNull(c.workspaceId);
    if (
      allowedWorkspaces !== undefined &&
      (workspaceId === null || !allowedWorkspaces.set.has(workspaceId))
    ) {
      reasons.push('workspace_not_authorized');
    }
    const modelPoolId = trimOrNull(c.modelPoolId);
    if (
      allowedModelPools !== undefined &&
      (modelPoolId === null || !allowedModelPools.set.has(modelPoolId))
    ) {
      reasons.push('model_pool_not_authorized');
    }
    if (
      allowedPermissions !== undefined &&
      Array.isArray(rawPerms) &&
      rawPerms.some(
        (p) =>
          typeof p !== 'string' ||
          p.trim().length === 0 ||
          !allowedPermissions.set.has(p.trim()),
      )
    ) {
      reasons.push('permission_not_authorized');
    }
    if (reasons.length > 0) {
      reject(candidateId, reasons);
      continue;
    }

    const { recommendation, groupCosts } = evaluateInboxAutonomy({
      routineId,
      currentLevel: c.currentLevel,
      hardCeiling: minLevel(
        input.authority.hardCeiling,
        c.hardCeiling ?? input.authority.hardCeiling,
      ),
      sampleWindow,
      samples: c.samples,
      thresholds,
      now,
    });
    const observedExact =
      groupCosts.length > 0 ? exactAverageCost(groupCosts) : null;
    const rawEstimated = c.estimatedCostPerRun;
    const exactCost =
      observedExact ??
      (rawEstimated !== undefined ? exactDecimalCost(rawEstimated) : null);
    const observedNumber =
      observedExact !== null ? exactCostToNumber(observedExact) : null;
    const effectiveCost =
      observedExact !== null
        ? Number.isFinite(observedNumber)
          ? observedNumber
          : recommendation.metrics.averageCost
        : rawEstimated !== undefined
          ? normalizeZero(rawEstimated)
          : null;

    if (maxCostPerRun !== undefined) {
      if (
        (rawEstimated !== undefined && rawEstimated > maxCostPerRun) ||
        windowSamples.some(
          (s) =>
            s.cost !== undefined &&
            s.cost > maxCostPerRun &&
            trimOrNull(s.id) === null,
        ) ||
        (groupCosts.length > 0 &&
          exceedsPerRunBudget(groupCosts, maxCostPerRun))
      ) {
        reject(candidateId, ['budget_exceeded']);
        continue;
      }
      if (effectiveCost === null) {
        reject(candidateId, ['cost_unknown']);
        continue;
      }
    }

    ranked.push({
      evaluation: {
        candidateId,
        workspaceId,
        modelPoolId,
        effectiveCost,
        recommendation,
      },
      exactCost,
    });
  }

  ranked.sort(
    (a, b) =>
      compareCandidateQuality(
        a.evaluation,
        b.evaluation,
        thresholds.minSamples,
      ) ||
      compareExactCost(a.exactCost, b.exactCost) ||
      cmpStr(a.evaluation.candidateId, b.evaluation.candidateId),
  );
  const eligible = ranked.map((entry) => entry.evaluation);

  const rejected: InboxAutonomyRejectedCandidate[] = [...rejectedMap.values()]
    .map((e) => ({
      candidateId: e.candidateId,
      reasons: [...e.reasons].sort(cmpStr),
    }))
    .sort(
      (a, b) =>
        cmpStr(a.candidateId, b.candidateId) ||
        cmpStr(canonicalJson(a.reasons), canonicalJson(b.reasons)),
    );

  const selected = eligible[0] ?? null;
  let selectionReason: InboxAutonomySelectionReason = 'no_eligible_candidate';
  let costTieBreakApplied = false;
  if (eligible.length === 1) {
    selectionReason = 'single_candidate';
  } else if (eligible.length >= 2) {
    const [winner, runnerUp] = [ranked[0]!, ranked[1]!];
    if (
      compareCandidateQuality(
        winner.evaluation,
        runnerUp.evaluation,
        thresholds.minSamples,
      ) !== 0
    ) {
      selectionReason = 'quality';
    } else if (compareExactCost(winner.exactCost, runnerUp.exactCost) < 0) {
      selectionReason = 'cost_tie_breaker';
      costTieBreakApplied = true;
    } else {
      selectionReason = 'deterministic_tie_breaker';
    }
  }

  const fingerprint = sha256Hex({
    version: 3,
    routineId,
    authority: {
      hardCeiling: input.authority.hardCeiling,
      allowedWorkspaces: allowedWorkspaces?.list,
      allowedModelPoolIds: allowedModelPools?.list,
      allowedPermissions: allowedPermissions?.list,
      maxCostPerRun: maxCostPerRun ?? null,
    },
    sampleWindow,
    now,
    thresholds,
    selectedCandidateId: selected?.candidateId ?? null,
    selectionReason,
    costTieBreakApplied,
    candidates: eligible.map((e) => ({
      candidateId: e.candidateId,
      workspaceId: e.workspaceId,
      modelPoolId: e.modelPoolId,
      effectiveCost: e.effectiveCost,
      recommendationFingerprint: e.recommendation.fingerprint,
    })),
    rejected,
  });

  return {
    routineId,
    grantsAuthority: false,
    hardCeiling: input.authority.hardCeiling,
    selected,
    selectionReason,
    costTieBreakApplied,
    candidates: eligible,
    rejected,
    fingerprint,
  };
}
