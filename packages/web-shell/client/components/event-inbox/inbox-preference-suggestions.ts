/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useSyncExternalStore } from 'react';
import type {
  DaemonInboxAgentPolicy,
  DaemonInboxAgentSettings,
  DaemonInboxDecision,
} from '@qwen-code/sdk/daemon';

export const PREFERENCE_SIGNALS_STORAGE_KEY =
  'qwen-web-shell-inbox-preference-signals-v1';
export const INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT =
  'qwen:inbox-preference-signals-changed';
export const MAX_PREFERENCE_EVENTS = 200;
export const MAX_DISMISSED_PATTERNS = 100;
export const MIN_PREFERENCE_APPROVALS = 3;

const STORAGE_VERSION = 1;
const MAX_ID_LENGTH = 512;
const MAX_PATTERN_KEY_LENGTH = 2_048;
const MAX_POLICY_ID_BASE_LENGTH = 64;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type EligiblePreferenceAction =
  | 'dispatch_playbook'
  | 'create_session'
  | 'dismiss_event';

const ELIGIBLE_ACTIONS = new Set<string>([
  'dispatch_playbook',
  'create_session',
  'dismiss_event',
]);

export interface ApprovalEventRef {
  id: string;
  version: string;
}

export interface ApprovalEventKindSource extends ApprovalEventRef {
  kind: string;
  workspaceId?: string;
}

export function resolveApprovalEventKind(
  workspaceId: string,
  refs: readonly ApprovalEventRef[],
  events: readonly ApprovalEventKindSource[] | undefined,
): string | undefined {
  if (refs.length === 0 || !events || events.length === 0) return undefined;
  const kinds = new Set<string>();
  for (const ref of refs) {
    let matched = false;
    for (const event of events) {
      if (
        event.id !== ref.id ||
        event.version !== ref.version ||
        event.workspaceId !== workspaceId
      ) {
        continue;
      }
      const kind = normalizeId(event.kind);
      if (!kind) continue;
      kinds.add(kind);
      matched = true;
    }
    if (!matched) return undefined;
  }
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

export interface PreferenceApprovalInput {
  workspaceId: string;
  caseId: string;
  decisionId: string;
  action: DaemonInboxDecision['action'];
  eventKind: string;
  playbookId?: string;
  prSignal?: string;
  approvedAt?: number;
}

export interface PreferenceApprovalEvent {
  dedupKey: string;
  workspaceId: string;
  caseId: string;
  decisionId: string;
  action: EligiblePreferenceAction;
  eventKind: string;
  playbookId?: string;
  prSignal?: string;
  approvedAt: number;
}

export interface PreferenceDismissedPattern {
  patternKey: string;
  dismissedAt: number;
}

export interface PreferenceStoreState {
  events: readonly PreferenceApprovalEvent[];
  dismissed: readonly PreferenceDismissedPattern[];
}

export interface InboxPreferenceSuggestion {
  patternKey: string;
  workspaceId: string;
  eventKind: string;
  prSignal?: string;
  action: EligiblePreferenceAction;
  playbookId?: string;
  approvalCount: number;
  lastApprovedAt: number;
}

interface StoredPreferencePayload {
  version: typeof STORAGE_VERSION;
  events: PreferenceApprovalEvent[];
  dismissed: PreferenceDismissedPattern[];
}

const EMPTY_PREFERENCE_STORE_STATE: PreferenceStoreState = Object.freeze({
  events: Object.freeze([]),
  dismissed: Object.freeze([]),
});

let cachedRaw: string | null | undefined = undefined;
let cachedSnapshot: PreferenceStoreState = EMPTY_PREFERENCE_STORE_STATE;
let memoryFallback: {
  storageRef: Storage | undefined;
  baseRaw: string | null | undefined;
} | null = null;
let dispatchingInternal = false;
let subscriberCount = 0;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeId(
  value: unknown,
  maxLength = MAX_ID_LENGTH,
): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > maxLength ||
    CONTROL_CHAR_RE.test(trimmed) ||
    FORBIDDEN_KEYS.has(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

function isEligibleAction(value: unknown): value is EligiblePreferenceAction {
  return typeof value === 'string' && ELIGIBLE_ACTIONS.has(value);
}

export function isEligiblePreferenceApproval(
  input: Pick<PreferenceApprovalInput, 'action' | 'playbookId'>,
): boolean {
  if (!isEligibleAction(input.action)) return false;
  return (
    input.action !== 'dispatch_playbook' || !!normalizeId(input.playbookId)
  );
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function buildDedupKey(
  workspaceId: string,
  caseId: string,
  decisionId: string,
): string {
  return JSON.stringify([workspaceId, caseId, decisionId]);
}

function buildPatternKey(
  workspaceId: string,
  eventKind: string,
  prSignal: string | undefined,
  action: EligiblePreferenceAction,
  playbookId: string | undefined,
): string {
  return JSON.stringify([
    workspaceId,
    eventKind,
    prSignal ?? '',
    action,
    playbookId ?? '',
  ]);
}

function normalizeApprovalEvent(
  raw: unknown,
  fallbackNow?: number,
): PreferenceApprovalEvent | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const workspaceId = normalizeId(raw['workspaceId']);
  const caseId = normalizeId(raw['caseId']);
  const decisionId = normalizeId(raw['decisionId']);
  const eventKind = normalizeId(raw['eventKind']);
  const action = raw['action'];
  if (!workspaceId || !caseId || !decisionId || !eventKind) return undefined;
  if (!isEligibleAction(action)) return undefined;

  let playbookId: string | undefined;
  if (action === 'dispatch_playbook') {
    playbookId = normalizeId(raw['playbookId']);
    if (!playbookId) return undefined;
  }

  const prSignal =
    eventKind === 'pr_attention' ? normalizeId(raw['prSignal']) : undefined;

  const rawTimestamp = raw['approvedAt'];
  const approvedAt = isValidTimestamp(rawTimestamp)
    ? rawTimestamp
    : fallbackNow !== undefined && isValidTimestamp(fallbackNow)
      ? fallbackNow
      : undefined;
  if (approvedAt === undefined) return undefined;

  const dedupKey = buildDedupKey(workspaceId, caseId, decisionId);
  return {
    dedupKey,
    workspaceId,
    caseId,
    decisionId,
    action,
    eventKind,
    ...(playbookId !== undefined ? { playbookId } : {}),
    ...(prSignal !== undefined ? { prSignal } : {}),
    approvedAt,
  };
}

function normalizeDismissedPattern(
  raw: unknown,
): PreferenceDismissedPattern | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const patternKey = normalizeId(raw['patternKey'], MAX_PATTERN_KEY_LENGTH);
  const dismissedAt = raw['dismissedAt'];
  if (!patternKey || !isValidTimestamp(dismissedAt)) return undefined;
  return { patternKey, dismissedAt };
}

function cloneEvent(event: PreferenceApprovalEvent): PreferenceApprovalEvent {
  return {
    dedupKey: event.dedupKey,
    workspaceId: event.workspaceId,
    caseId: event.caseId,
    decisionId: event.decisionId,
    action: event.action,
    eventKind: event.eventKind,
    ...(event.playbookId !== undefined ? { playbookId: event.playbookId } : {}),
    ...(event.prSignal !== undefined ? { prSignal: event.prSignal } : {}),
    approvedAt: event.approvedAt,
  };
}

function cloneDismissed(
  entry: PreferenceDismissedPattern,
): PreferenceDismissedPattern {
  return {
    patternKey: entry.patternKey,
    dismissedAt: entry.dismissedAt,
  };
}

function pruneEvents(
  events: readonly PreferenceApprovalEvent[],
): PreferenceApprovalEvent[] {
  const deduped = new Map<
    string,
    { event: PreferenceApprovalEvent; index: number }
  >();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    const existing = deduped.get(event.dedupKey);
    if (
      !existing ||
      event.approvedAt > existing.event.approvedAt ||
      (event.approvedAt === existing.event.approvedAt && index > existing.index)
    ) {
      deduped.set(event.dedupKey, { event: cloneEvent(event), index });
    }
  }
  const ranked = [...deduped.values()];
  if (ranked.length <= MAX_PREFERENCE_EVENTS) {
    ranked.sort(
      (a, b) => a.event.approvedAt - b.event.approvedAt || a.index - b.index,
    );
    return ranked.map((entry) => entry.event);
  }
  ranked.sort(
    (a, b) => b.event.approvedAt - a.event.approvedAt || b.index - a.index,
  );
  const kept = ranked.slice(0, MAX_PREFERENCE_EVENTS);
  kept.sort(
    (a, b) => a.event.approvedAt - b.event.approvedAt || a.index - b.index,
  );
  return kept.map((entry) => entry.event);
}

function pruneDismissed(
  dismissed: readonly PreferenceDismissedPattern[],
): PreferenceDismissedPattern[] {
  const deduped = new Map<
    string,
    { entry: PreferenceDismissedPattern; index: number }
  >();
  for (let index = 0; index < dismissed.length; index += 1) {
    const entry = dismissed[index]!;
    const existing = deduped.get(entry.patternKey);
    if (
      !existing ||
      entry.dismissedAt > existing.entry.dismissedAt ||
      (entry.dismissedAt === existing.entry.dismissedAt &&
        index > existing.index)
    ) {
      deduped.set(entry.patternKey, { entry: cloneDismissed(entry), index });
    }
  }
  const ranked = [...deduped.values()];
  if (ranked.length <= MAX_DISMISSED_PATTERNS) {
    ranked.sort(
      (a, b) => a.entry.dismissedAt - b.entry.dismissedAt || a.index - b.index,
    );
    return ranked.map((item) => item.entry);
  }
  ranked.sort(
    (a, b) => b.entry.dismissedAt - a.entry.dismissedAt || b.index - a.index,
  );
  const kept = ranked.slice(0, MAX_DISMISSED_PATTERNS);
  kept.sort(
    (a, b) => a.entry.dismissedAt - b.entry.dismissedAt || a.index - b.index,
  );
  return kept.map((item) => item.entry);
}

function freezeState(
  events: PreferenceApprovalEvent[],
  dismissed: PreferenceDismissedPattern[],
): PreferenceStoreState {
  if (events.length === 0 && dismissed.length === 0) {
    return EMPTY_PREFERENCE_STORE_STATE;
  }
  return Object.freeze({
    events: Object.freeze(events),
    dismissed: Object.freeze(dismissed),
  });
}

function parseStoreState(raw: string | null): PreferenceStoreState {
  if (!raw) return EMPTY_PREFERENCE_STORE_STATE;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_PREFERENCE_STORE_STATE;
  }
  if (!isPlainRecord(parsed) || parsed['version'] !== STORAGE_VERSION) {
    return EMPTY_PREFERENCE_STORE_STATE;
  }

  const events: PreferenceApprovalEvent[] = [];
  if (Array.isArray(parsed['events'])) {
    for (const candidate of parsed['events']) {
      const normalized = normalizeApprovalEvent(candidate);
      if (normalized) events.push(normalized);
    }
  }

  const dismissed: PreferenceDismissedPattern[] = [];
  if (Array.isArray(parsed['dismissed'])) {
    for (const candidate of parsed['dismissed']) {
      const normalized = normalizeDismissedPattern(candidate);
      if (normalized) dismissed.push(normalized);
    }
  }

  return freezeState(pruneEvents(events), pruneDismissed(dismissed));
}

function getLocalStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function readRawFromStorage(storage: Storage | undefined): {
  ok: boolean;
  raw: string | null;
} {
  if (!storage) return { ok: false, raw: null };
  try {
    return {
      ok: true,
      raw: storage.getItem(PREFERENCE_SIGNALS_STORAGE_KEY),
    };
  } catch {
    return { ok: false, raw: null };
  }
}

function syncPreferenceStoreCache(): PreferenceStoreState {
  if (typeof window === 'undefined') return cachedSnapshot;
  const storage = getLocalStorage();
  const read = readRawFromStorage(storage);

  if (memoryFallback) {
    if (!read.ok) return cachedSnapshot;
    if (
      memoryFallback.storageRef === storage &&
      read.raw === memoryFallback.baseRaw
    ) {
      return cachedSnapshot;
    }
    memoryFallback = null;
    cachedRaw = undefined;
  }

  if (!read.ok) return cachedSnapshot;
  if (read.raw === cachedRaw) return cachedSnapshot;

  cachedRaw = read.raw;
  cachedSnapshot = parseStoreState(read.raw);
  return cachedSnapshot;
}

function getPreferenceStoreSnapshot(): PreferenceStoreState {
  if (
    typeof window === 'undefined' ||
    memoryFallback !== null ||
    cachedRaw !== undefined
  ) {
    return cachedSnapshot;
  }
  return syncPreferenceStoreCache();
}

function getServerPreferenceStoreSnapshot(): PreferenceStoreState {
  return EMPTY_PREFERENCE_STORE_STATE;
}

function writePreferenceStoreState(
  events: PreferenceApprovalEvent[],
  dismissed: PreferenceDismissedPattern[],
): void {
  const prunedEvents = pruneEvents(events);
  const prunedDismissed = pruneDismissed(dismissed);
  const nextSnapshot = freezeState(prunedEvents, prunedDismissed);
  cachedSnapshot = nextSnapshot;

  if (typeof window === 'undefined') return;

  const isEmpty = prunedEvents.length === 0 && prunedDismissed.length === 0;
  const storage = getLocalStorage();
  let persisted = false;

  if (storage) {
    try {
      if (isEmpty) {
        storage.removeItem(PREFERENCE_SIGNALS_STORAGE_KEY);
        cachedRaw = null;
      } else {
        const payload: StoredPreferencePayload = {
          version: STORAGE_VERSION,
          events: prunedEvents,
          dismissed: prunedDismissed,
        };
        const serialized = JSON.stringify(payload);
        storage.setItem(PREFERENCE_SIGNALS_STORAGE_KEY, serialized);
        cachedRaw = serialized;
      }
      memoryFallback = null;
      persisted = true;
    } catch {
      persisted = false;
    }
  }

  if (!persisted) {
    const base = readRawFromStorage(storage);
    memoryFallback = {
      storageRef: storage,
      baseRaw: base.ok ? base.raw : undefined,
    };
    cachedRaw = undefined;
  }

  dispatchingInternal = true;
  try {
    window.dispatchEvent(new Event(INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT));
  } finally {
    dispatchingInternal = false;
  }
}

export function recordPreferenceApproval(
  input: PreferenceApprovalInput,
): boolean {
  const normalized = normalizeApprovalEvent(input, Date.now());
  if (!normalized) return false;

  const current = syncPreferenceStoreCache();
  if (current.events.some((event) => event.dedupKey === normalized.dedupKey)) {
    return false;
  }

  const nextEvents = [...current.events.map(cloneEvent), normalized];
  const nextDismissed = current.dismissed.map(cloneDismissed);
  writePreferenceStoreState(nextEvents, nextDismissed);
  return true;
}

export function dismissPreferenceSuggestion(
  patternKey: string,
  now = Date.now(),
): boolean {
  const normalizedKey = normalizeId(patternKey, MAX_PATTERN_KEY_LENGTH);
  if (!normalizedKey) return false;
  const dismissedAt = isValidTimestamp(now) ? now : Date.now();

  const current = syncPreferenceStoreCache();
  const nextEvents = current.events.map(cloneEvent);
  const nextDismissed = current.dismissed
    .filter((entry) => entry.patternKey !== normalizedKey)
    .map(cloneDismissed);
  nextDismissed.push({ patternKey: normalizedKey, dismissedAt });
  writePreferenceStoreState(nextEvents, nextDismissed);
  return true;
}

export function clearDismissedPreferenceSuggestions(): void {
  const current = syncPreferenceStoreCache();
  if (current.dismissed.length === 0) return;
  const nextEvents = current.events.map(cloneEvent);
  writePreferenceStoreState(nextEvents, []);
}

function isPatternCoveredByEnabledPolicy(
  policies: readonly DaemonInboxAgentPolicy[],
  pattern: {
    workspaceId: string;
    eventKind: string;
    prSignal?: string;
    action: EligiblePreferenceAction;
    playbookId?: string;
  },
): boolean {
  for (const policy of policies) {
    if (!policy.enabled || policy.mode === 'off') continue;
    if (!policy.workspaceIds.includes(pattern.workspaceId)) continue;
    if (!policy.eventKinds.includes(pattern.eventKind)) continue;
    if (
      pattern.eventKind === 'pr_attention' &&
      policy.prSignals &&
      policy.prSignals.length > 0 &&
      (!pattern.prSignal || !policy.prSignals.includes(pattern.prSignal))
    ) {
      continue;
    }
    if (!policy.allowedActions.includes(pattern.action)) continue;
    if (
      pattern.action === 'dispatch_playbook' &&
      (!pattern.playbookId ||
        !policy.allowedPlaybooks.includes(pattern.playbookId))
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function derivePreferenceSuggestions(
  settings: DaemonInboxAgentSettings | undefined,
  state?: PreferenceStoreState,
): InboxPreferenceSuggestion[] {
  if (
    !settings ||
    !Array.isArray(settings.workspaceIds) ||
    settings.workspaceIds.length === 0
  ) {
    return [];
  }

  const policies = Array.isArray(settings.policies) ? settings.policies : [];
  const source = state ?? syncPreferenceStoreCache();
  const authorizedWorkspaces = new Set(settings.workspaceIds);
  const dismissedKeys = new Set<string>();
  for (const entry of source.dismissed) {
    const normalized = normalizeDismissedPattern(entry);
    if (normalized) dismissedKeys.add(normalized.patternKey);
  }

  const seenDedupKeys = new Set<string>();
  const aggregates = new Map<string, InboxPreferenceSuggestion>();

  for (const rawEvent of source.events) {
    const event = normalizeApprovalEvent(rawEvent);
    if (!event) continue;
    if (seenDedupKeys.has(event.dedupKey)) continue;
    seenDedupKeys.add(event.dedupKey);
    if (!authorizedWorkspaces.has(event.workspaceId)) continue;

    const patternKey = buildPatternKey(
      event.workspaceId,
      event.eventKind,
      event.prSignal,
      event.action,
      event.playbookId,
    );
    if (dismissedKeys.has(patternKey)) continue;

    const existing = aggregates.get(patternKey);
    if (existing) {
      existing.approvalCount += 1;
      if (event.approvedAt > existing.lastApprovedAt) {
        existing.lastApprovedAt = event.approvedAt;
      }
    } else {
      aggregates.set(patternKey, {
        patternKey,
        workspaceId: event.workspaceId,
        eventKind: event.eventKind,
        ...(event.prSignal !== undefined ? { prSignal: event.prSignal } : {}),
        action: event.action,
        ...(event.playbookId !== undefined
          ? { playbookId: event.playbookId }
          : {}),
        approvalCount: 1,
        lastApprovedAt: event.approvedAt,
      });
    }
  }

  const suggestions: InboxPreferenceSuggestion[] = [];
  for (const candidate of aggregates.values()) {
    if (candidate.approvalCount < MIN_PREFERENCE_APPROVALS) continue;
    if (isPatternCoveredByEnabledPolicy(policies, candidate)) continue;
    suggestions.push(candidate);
  }

  suggestions.sort((a, b) => {
    if (b.approvalCount !== a.approvalCount) {
      return b.approvalCount - a.approvalCount;
    }
    if (b.lastApprovedAt !== a.lastApprovedAt) {
      return b.lastApprovedAt - a.lastApprovedAt;
    }
    return a.patternKey < b.patternKey
      ? -1
      : a.patternKey > b.patternKey
        ? 1
        : 0;
  });

  return suggestions;
}

function slugSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function buildUniquePolicyId(
  fields: {
    workspaceId: string;
    eventKind: string;
    prSignal?: string;
    action: EligiblePreferenceAction;
    playbookId?: string;
  },
  existingPolicyIds: readonly string[],
): string {
  const existing = new Set(existingPolicyIds.map((id) => id.trim()));
  const parts = [
    'pref',
    slugSegment(fields.workspaceId),
    slugSegment(fields.eventKind),
    fields.eventKind === 'pr_attention' && fields.prSignal
      ? slugSegment(fields.prSignal)
      : '',
    slugSegment(fields.action),
    fields.action === 'dispatch_playbook' && fields.playbookId
      ? slugSegment(fields.playbookId)
      : '',
  ].filter(Boolean);

  let base = parts
    .join('-')
    .slice(0, MAX_POLICY_ID_BASE_LENGTH)
    .replace(/-+$/, '');
  if (!base || base === 'pref') {
    base = 'pref-draft';
  }
  if (!existing.has(base)) return base;

  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

export function buildDraftPolicyFromSuggestion(
  suggestion: InboxPreferenceSuggestion,
  existingPolicyIds: readonly string[],
): DaemonInboxAgentPolicy {
  const workspaceId = normalizeId(suggestion.workspaceId);
  const eventKind = normalizeId(suggestion.eventKind);
  if (!workspaceId || !eventKind) {
    throw new Error('Preference suggestion requires workspaceId and eventKind');
  }
  if (!isEligibleAction(suggestion.action)) {
    throw new Error(
      `Unsupported preference suggestion action: ${String(suggestion.action)}`,
    );
  }

  let playbookId: string | undefined;
  if (suggestion.action === 'dispatch_playbook') {
    playbookId = normalizeId(suggestion.playbookId);
    if (!playbookId) {
      throw new Error(
        'dispatch_playbook preference suggestion requires playbookId',
      );
    }
  }

  const prSignal =
    eventKind === 'pr_attention' ? normalizeId(suggestion.prSignal) : undefined;

  const target = playbookId ?? suggestion.action;
  const eventSummary = prSignal ? `${eventKind} (${prSignal})` : eventKind;

  return {
    id: buildUniquePolicyId(
      {
        workspaceId,
        eventKind,
        prSignal,
        action: suggestion.action,
        playbookId,
      },
      existingPolicyIds,
    ),
    name: `Assist: ${eventSummary} -> ${target}`,
    enabled: false,
    workspaceIds: [workspaceId],
    eventKinds: [eventKind],
    ...(prSignal !== undefined ? { prSignals: [prSignal] } : {}),
    instructions: '',
    mode: 'assist',
    allowedActions: [suggestion.action],
    allowedPlaybooks: playbookId !== undefined ? [playbookId] : [],
  };
}

function subscribePreferenceStore(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  if (subscriberCount === 0 && memoryFallback === null) {
    const prev = cachedSnapshot;
    cachedRaw = undefined;
    if (syncPreferenceStoreCache() !== prev) listener();
  }
  subscriberCount += 1;

  const onChange = () => {
    if (!dispatchingInternal && memoryFallback === null) {
      cachedRaw = undefined;
      syncPreferenceStoreCache();
    }
    listener();
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== PREFERENCE_SIGNALS_STORAGE_KEY) {
      return;
    }
    memoryFallback = null;
    cachedRaw = undefined;
    syncPreferenceStoreCache();
    listener();
  };

  window.addEventListener(INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    subscriberCount = Math.max(0, subscriberCount - 1);
    window.removeEventListener(
      INBOX_PREFERENCE_SIGNALS_CHANGED_EVENT,
      onChange,
    );
    window.removeEventListener('storage', onStorage);
  };
}

function subscribeNoop(): () => void {
  return () => {};
}

export function usePreferenceStoreState(enabled = true): PreferenceStoreState {
  return useSyncExternalStore(
    enabled ? subscribePreferenceStore : subscribeNoop,
    enabled ? getPreferenceStoreSnapshot : getServerPreferenceStoreSnapshot,
    getServerPreferenceStoreSnapshot,
  );
}
