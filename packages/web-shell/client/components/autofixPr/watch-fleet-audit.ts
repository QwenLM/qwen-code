/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AutofixFleetAuditEntry,
  AutofixFleetAuditTriggerResponse,
  AutofixFleetCollisionGroupSummary,
  PrWatchAuditPhase,
} from '@qwen-code/sdk/daemon';
import {
  canonicalizeAutofixPrKey,
  normalizePrUrlKey,
  parseAutofixPrInput,
  parseAutofixPrKeyParts,
  prKeyToPrUrl,
} from '../../utils/autofixPrWatches';

export type {
  AutofixFleetAuditEntry,
  AutofixFleetAuditTriggerResponse,
  AutofixFleetCollisionGroupSummary,
  PrWatchAuditPhase,
};

export interface AutofixFleetAuditExtensions {
  auditing?: AutofixFleetAuditEntry[];
  auditStates?: Record<string, AutofixFleetAuditEntry>;
  collisionGroups?: AutofixFleetCollisionGroupSummary[];
}

export type AuditBadgeTone =
  | 'info'
  | 'active'
  | 'success'
  | 'warning'
  | 'danger';

export interface AuditBadgeView {
  phase: Exclude<PrWatchAuditPhase, 'idle'>;
  tone: AuditBadgeTone;
  openEndedCleanRounds: number;
  requiredCleanRounds: number;
  totalRounds: number;
  maxAuditRounds: number;
  adversarialPassed: boolean;
  modelEffortLabel: string | null;
  auditSessionId?: string;
  lastVerdict?: AutofixFleetAuditEntry['lastVerdict'];
  findingsSummary?: string;
  workspaceCwd: string;
}

const VALID_AUDIT_PHASES = new Set<string>([
  'idle',
  'queued',
  'open_ended',
  'adversarial',
  'real_verification',
  'findings_dispatched',
  'clean',
  'needs_human',
  'error',
]);

const VALID_EFFORTS = new Set<string>(['low', 'medium', 'high', 'max']);
const VALID_VERDICTS = new Set<string>(['clean', 'findings', 'inconclusive']);

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNonNegativeInt(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function normalizeSha(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function canonicalizeAuditPrKey(
  rawKey?: string,
  rawUrl?: string,
): string | null {
  const urlStr = asNonEmptyString(rawUrl);
  if (urlStr) {
    const parsed = parseAutofixPrInput(urlStr);
    if (parsed?.kind === 'url') {
      const normalized = normalizePrUrlKey(parsed.url);
      if (normalized) return normalized.toLowerCase();
    }
  }
  const keyStr = asNonEmptyString(rawKey);
  if (!keyStr) return null;
  const canonicalKey = canonicalizeAutofixPrKey(keyStr);
  if (canonicalKey) return canonicalKey;
  const parsedKeyUrl = parseAutofixPrInput(keyStr);
  if (parsedKeyUrl?.kind === 'url') {
    const normalized = normalizePrUrlKey(parsedKeyUrl.url);
    if (normalized) return normalized.toLowerCase();
  }
  return keyStr.toLowerCase();
}

export function derivePrUrlFromAuditKey(prKey: string): string | undefined {
  return prKeyToPrUrl(prKey);
}

export function derivePrNumberFromAuditKey(prKey: string): number | undefined {
  return parseAutofixPrKeyParts(prKey)?.number;
}

export function parseAutofixFleetAuditEntry(
  raw: unknown,
  fallbackKey?: string,
): AutofixFleetAuditEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawPhase = asNonEmptyString(rec['phase']);
  if (!rawPhase || !VALID_AUDIT_PHASES.has(rawPhase)) return null;
  const phase = rawPhase as PrWatchAuditPhase;

  const rawUrl = asNonEmptyString(rec['prUrl']);
  const parsedUrl = rawUrl ? parseAutofixPrInput(rawUrl) : null;
  const canonicalUrl = parsedUrl?.kind === 'url' ? parsedUrl.url : undefined;
  const prKey = canonicalizeAuditPrKey(
    asNonEmptyString(rec['prKey']) ?? fallbackKey,
    canonicalUrl,
  );
  if (!prKey) return null;

  const sessionId = asNonEmptyString(rec['sessionId']);
  if (!sessionId) return null;

  const workspaceCwd = asNonEmptyString(rec['workspaceCwd']) ?? '';
  const updatedAt = asNonEmptyString(rec['updatedAt']) ?? '';

  const rawPrNumber = asNonNegativeInt(rec['prNumber'], 0);
  const prNumber =
    rawPrNumber > 0
      ? rawPrNumber
      : parsedUrl?.kind === 'url'
        ? parsedUrl.number
        : derivePrNumberFromAuditKey(prKey);

  const rawEffort = asNonEmptyString(rec['reasoningEffort'])?.toLowerCase();
  const reasoningEffort =
    rawEffort && VALID_EFFORTS.has(rawEffort)
      ? (rawEffort as AutofixFleetAuditEntry['reasoningEffort'])
      : undefined;

  const rawVerdict = asNonEmptyString(rec['lastVerdict'])?.toLowerCase();
  const lastVerdict =
    rawVerdict && VALID_VERDICTS.has(rawVerdict)
      ? (rawVerdict as AutofixFleetAuditEntry['lastVerdict'])
      : undefined;

  const rawEnv = rec['realEnv'];
  let realEnv: AutofixFleetAuditEntry['realEnv'];
  if (
    rawEnv &&
    typeof rawEnv === 'object' &&
    'status' in rawEnv &&
    'evidence' in rawEnv
  ) {
    const { status, evidence } = rawEnv;
    if (
      typeof evidence === 'string' &&
      (status === 'passed' ||
        status === 'failed' ||
        status === 'blocked' ||
        status === 'not_applicable' ||
        status === 'inconclusive')
    ) {
      realEnv = { status, evidence: evidence.trim() };
    }
  }
  const targetHeadSha = asNonEmptyString(rec['targetHeadSha']);
  const auditedHeadSha = asNonEmptyString(rec['auditedHeadSha']);
  const auditSessionId = asNonEmptyString(rec['auditSessionId']);
  const modelServiceId = asNonEmptyString(rec['modelServiceId']);
  const lastFindingsSummary = asNonEmptyString(rec['lastFindingsSummary']);

  return {
    prKey,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(canonicalUrl ? { prUrl: canonicalUrl } : {}),
    sessionId,
    workspaceCwd,
    phase,
    ...(typeof rec['strict'] === 'boolean' ? { strict: rec['strict'] } : {}),
    ...(realEnv ? { realEnv } : {}),
    ...(targetHeadSha ? { targetHeadSha } : {}),
    ...(auditedHeadSha ? { auditedHeadSha } : {}),
    openEndedCleanRounds: asNonNegativeInt(rec['openEndedCleanRounds'], 0),
    requiredCleanRounds: asNonNegativeInt(rec['requiredCleanRounds'], 0),
    totalRounds: asNonNegativeInt(rec['totalRounds'], 0),
    maxAuditRounds: asNonNegativeInt(rec['maxAuditRounds'], 0),
    adversarialPassed: rec['adversarialPassed'] === true,
    ...(auditSessionId ? { auditSessionId } : {}),
    ...(modelServiceId ? { modelServiceId } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(lastVerdict ? { lastVerdict } : {}),
    ...(lastFindingsSummary ? { lastFindingsSummary } : {}),
    updatedAt,
  };
}

export function parseAutofixFleetCollisionGroup(
  raw: unknown,
): AutofixFleetCollisionGroupSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const groupKey = asNonEmptyString(rec['groupKey']);
  if (!groupKey) return null;

  const rawPrKeys = Array.isArray(rec['prKeys']) ? rec['prKeys'] : [];
  const prKeys: string[] = [];
  for (const candidate of rawPrKeys) {
    const key = canonicalizeAuditPrKey(asNonEmptyString(candidate));
    if (key && !prKeys.includes(key)) prKeys.push(key);
  }
  if (prKeys.length === 0) return null;

  const rawSharedFiles = Array.isArray(rec['sharedFiles'])
    ? rec['sharedFiles']
    : [];
  const sharedFiles: string[] = [];
  for (const candidate of rawSharedFiles) {
    const file = asNonEmptyString(candidate);
    if (file && !sharedFiles.includes(file)) sharedFiles.push(file);
  }

  const rawActive = rec['activePrKey'];
  const activePrKey =
    rawActive === null || rawActive === undefined
      ? null
      : canonicalizeAuditPrKey(asNonEmptyString(rawActive));

  return {
    groupKey,
    prKeys,
    sharedFiles,
    activePrKey,
  };
}

export function parseAutofixFleetAuditExtensions(
  raw: Record<string, unknown>,
): AutofixFleetAuditExtensions {
  const out: AutofixFleetAuditExtensions = {};

  if (Array.isArray(raw['auditing'])) {
    const auditing: AutofixFleetAuditEntry[] = [];
    for (const item of raw['auditing']) {
      const parsed = parseAutofixFleetAuditEntry(item);
      if (parsed) auditing.push(parsed);
    }
    out.auditing = auditing;
  }

  const rawAuditStates = raw['auditStates'];
  if (
    rawAuditStates &&
    typeof rawAuditStates === 'object' &&
    !Array.isArray(rawAuditStates)
  ) {
    const auditStates: Record<string, AutofixFleetAuditEntry> =
      Object.create(null);
    for (const [key, value] of Object.entries(
      rawAuditStates as Record<string, unknown>,
    )) {
      const parsed = parseAutofixFleetAuditEntry(value, key);
      if (parsed) {
        auditStates[parsed.prKey] = parsed;
      }
    }
    out.auditStates = auditStates;
  }

  if (Array.isArray(raw['collisionGroups'])) {
    const collisionGroups: AutofixFleetCollisionGroupSummary[] = [];
    for (const group of raw['collisionGroups']) {
      const parsed = parseAutofixFleetCollisionGroup(group);
      if (parsed) collisionGroups.push(parsed);
    }
    out.collisionGroups = collisionGroups;
  }

  return out;
}

export function indexAuditEntriesByPrKey(
  snapshot:
    | {
        auditing?: readonly AutofixFleetAuditEntry[];
        auditStates?: Readonly<Record<string, AutofixFleetAuditEntry>>;
      }
    | null
    | undefined,
): ReadonlyMap<string, AutofixFleetAuditEntry> {
  const map = new Map<string, AutofixFleetAuditEntry>();
  if (!snapshot) return map;

  if (snapshot.auditStates) {
    for (const [key, entry] of Object.entries(snapshot.auditStates)) {
      const canonical = canonicalizeAuditPrKey(entry.prKey || key, entry.prUrl);
      if (canonical) {
        map.set(canonical, entry);
      }
    }
  }

  if (snapshot.auditing) {
    for (const entry of snapshot.auditing) {
      const canonical = canonicalizeAuditPrKey(entry.prKey, entry.prUrl);
      if (!canonical) continue;
      const existing = map.get(canonical);
      if (!existing) {
        map.set(canonical, entry);
        continue;
      }
      const existingMs = Date.parse(existing.updatedAt);
      const nextMs = Date.parse(entry.updatedAt);
      if (
        !Number.isFinite(existingMs) ||
        !Number.isFinite(nextMs) ||
        nextMs >= existingMs
      ) {
        map.set(canonical, entry);
      }
    }
  }

  return map;
}

export function indexCollisionGroupsByPrKey(
  snapshot:
    | {
        collisionGroups?: readonly AutofixFleetCollisionGroupSummary[];
      }
    | null
    | undefined,
): ReadonlyMap<string, AutofixFleetCollisionGroupSummary> {
  const map = new Map<string, AutofixFleetCollisionGroupSummary>();
  if (!snapshot?.collisionGroups) return map;
  for (const group of snapshot.collisionGroups) {
    for (const prKey of group.prKeys) {
      const canonical = canonicalizeAuditPrKey(prKey);
      if (canonical && !map.has(canonical)) {
        map.set(canonical, group);
      }
    }
  }
  return map;
}

export function isAuditActivePhase(
  phase: PrWatchAuditPhase | undefined,
): boolean {
  return (
    phase === 'queued' ||
    phase === 'open_ended' ||
    phase === 'adversarial' ||
    phase === 'real_verification'
  );
}

export function isAuditApplicableToHead(
  audit: AutofixFleetAuditEntry | null | undefined,
  currentHeadSha?: string | null,
): boolean {
  if (!audit) return false;
  const head = normalizeSha(currentHeadSha);
  if (!head) return true;
  const referenceSha =
    audit.phase === 'clean'
      ? normalizeSha(audit.auditedHeadSha ?? audit.targetHeadSha)
      : normalizeSha(audit.targetHeadSha ?? audit.auditedHeadSha);
  if (!referenceSha) return audit.phase !== 'clean';
  return referenceSha === head;
}

export function getApplicableAuditEntry(
  audit: AutofixFleetAuditEntry | null | undefined,
  currentHeadSha?: string | null,
): AutofixFleetAuditEntry | null {
  if (!audit) return null;
  return isAuditApplicableToHead(audit, currentHeadSha) ? audit : null;
}

export function isAuditBlockingReadyToMerge(
  audit: AutofixFleetAuditEntry | null | undefined,
  currentHeadSha?: string | null,
  strictWatch = false,
): boolean {
  if (strictWatch || audit?.strict === true) {
    const head = normalizeSha(currentHeadSha);
    return (
      !head ||
      audit?.strict !== true ||
      audit.phase !== 'clean' ||
      normalizeSha(audit.auditedHeadSha) !== head ||
      (audit.targetHeadSha !== undefined &&
        normalizeSha(audit.targetHeadSha) !== head) ||
      (audit.realEnv?.status !== 'passed' &&
        audit.realEnv?.status !== 'not_applicable') ||
      !audit.realEnv.evidence.trim()
    );
  }
  const applicable = getApplicableAuditEntry(audit, currentHeadSha);
  if (!applicable) return false;
  return (
    isAuditActivePhase(applicable.phase) ||
    applicable.phase === 'findings_dispatched' ||
    applicable.phase === 'needs_human'
  );
}

export function formatAuditModelEffortLabel(
  audit:
    | Pick<AutofixFleetAuditEntry, 'modelServiceId' | 'reasoningEffort'>
    | null
    | undefined,
): string | null {
  if (!audit) return null;
  const model = asNonEmptyString(audit.modelServiceId);
  const effort = asNonEmptyString(audit.reasoningEffort);
  if (model && effort) return `${model} · ${effort}`;
  return model ?? effort ?? null;
}

export function resolveAuditBadgeView(
  audit: AutofixFleetAuditEntry | null | undefined,
  currentHeadSha?: string | null,
): AuditBadgeView | null {
  const applicable = getApplicableAuditEntry(audit, currentHeadSha);
  if (!applicable || applicable.phase === 'idle') return null;

  let tone: AuditBadgeTone;
  switch (applicable.phase) {
    case 'queued':
      tone = 'info';
      break;
    case 'open_ended':
    case 'adversarial':
    case 'real_verification':
      tone = 'active';
      break;
    case 'clean':
      tone = 'success';
      break;
    case 'findings_dispatched':
      tone = 'warning';
      break;
    case 'needs_human':
    case 'error':
      tone = 'danger';
      break;
  }

  return {
    phase: applicable.phase,
    tone,
    openEndedCleanRounds: applicable.openEndedCleanRounds,
    requiredCleanRounds: applicable.requiredCleanRounds,
    totalRounds: applicable.totalRounds,
    maxAuditRounds: applicable.maxAuditRounds,
    adversarialPassed: applicable.adversarialPassed,
    modelEffortLabel: formatAuditModelEffortLabel(applicable),
    ...(applicable.auditSessionId
      ? { auditSessionId: applicable.auditSessionId }
      : {}),
    ...(applicable.lastVerdict ? { lastVerdict: applicable.lastVerdict } : {}),
    ...(applicable.lastFindingsSummary
      ? { findingsSummary: applicable.lastFindingsSummary }
      : {}),
    workspaceCwd: applicable.workspaceCwd,
  };
}
