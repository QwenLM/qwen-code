/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { DaemonInboxCase } from '@qwen-code/sdk/daemon';

export const CASE_WAKE_STORAGE_KEY = 'qwen-web-shell-inbox-case-wakes-v1';
export const INBOX_CASE_WAKES_CHANGED_EVENT = 'qwen:inbox-case-wakes-changed';
export const MAX_CASE_WAKE_ENTRIES = 200;
export const MAX_CUSTOM_WAKE_HORIZON_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_CASE_WAKE_EVENT_VERSIONS = 500;
// Clamp browser setTimeout delays below the 32-bit signed integer ceiling (~24.85d)
// so 30-day reminders never overflow into an immediate 1ms wake.
const MAX_TIMEOUT_MS = 2_147_483_647;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type CaseWakeCondition =
  | { kind: 'until'; until: number }
  | { kind: 'session_idle'; sessionId: string; workspaceId: string }
  | { kind: 'case_updated'; updatedAt: number; eventVersions: string[] };

export interface CaseWakeEntry {
  workspaceId: string;
  caseId: string;
  revision: number;
  createdAt: number;
  condition: CaseWakeCondition;
  eventVersions?: string[];
}

export type CaseWakeMap = Record<string, CaseWakeEntry>;

export type CaseWakeReason =
  | 'state_changed'
  | 'revision_changed'
  | 'event_versions_changed'
  | 'until_reached'
  | 'session_idle'
  | 'session_missing'
  | 'session_unknown'
  | 'case_updated';

export interface CaseWakeEvaluation {
  awake: boolean;
  reason?: CaseWakeReason;
}

export type CaseWakeSessionStatus = 'busy' | 'idle' | 'missing' | 'unknown';

export interface CaseWakeContext {
  now?: number;
  getSessionStatus?: (
    workspaceId: string,
    sessionId: string,
  ) => CaseWakeSessionStatus | undefined;
  isSessionBusy?: (workspaceId: string, sessionId: string) => boolean;
}

export interface SnoozedInboxCase {
  item: DaemonInboxCase;
  entry: CaseWakeEntry;
}

export interface PartitionedInboxCases {
  active: DaemonInboxCase[];
  snoozed: SnoozedInboxCase[];
  resolvedWakes: CaseWakeEntry[];
}

const EMPTY_CASE_WAKE_MAP: CaseWakeMap = Object.freeze({});

let useMemoryWakeMap = false;
let cachedRaw: string | null | undefined = undefined;
let cachedSnapshot: CaseWakeMap = EMPTY_CASE_WAKE_MAP;

export function caseWakeKey(workspaceId: string, id: string): string {
  return JSON.stringify([workspaceId, id]);
}

export function getCaseEventVersions(
  item: Pick<DaemonInboxCase, 'eventRefs'>,
): string[] {
  return (item.eventRefs ?? [])
    .map((ref) => JSON.stringify([ref.id, ref.version]))
    .sort();
}

export function computeTomorrowMorning(now = Date.now()): number {
  const date = new Date(now);
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

export function isValidCustomWakeTime(
  until: number,
  now = Date.now(),
): boolean {
  return (
    Number.isFinite(until) &&
    Number.isFinite(now) &&
    until > now &&
    until <= now + MAX_CUSTOM_WAKE_HORIZON_MS
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_CASE_WAKE_EVENT_VERSIONS &&
    value.every((entry) => typeof entry === 'string')
  );
}

function normalizeCondition(value: unknown): CaseWakeCondition | undefined {
  if (!isPlainRecord(value) || typeof value['kind'] !== 'string') {
    return undefined;
  }
  switch (value['kind']) {
    case 'until': {
      const until = value['until'];
      if (typeof until !== 'number' || !Number.isFinite(until)) {
        return undefined;
      }
      return { kind: 'until', until };
    }
    case 'session_idle': {
      const sessionId = value['sessionId'];
      const workspaceId = value['workspaceId'];
      if (
        typeof sessionId !== 'string' ||
        sessionId.trim().length === 0 ||
        typeof workspaceId !== 'string' ||
        workspaceId.trim().length === 0
      ) {
        return undefined;
      }
      return { kind: 'session_idle', sessionId, workspaceId };
    }
    case 'case_updated': {
      const updatedAt = value['updatedAt'];
      const eventVersions = value['eventVersions'];
      if (
        typeof updatedAt !== 'number' ||
        !Number.isFinite(updatedAt) ||
        !isStringArray(eventVersions)
      ) {
        return undefined;
      }
      return {
        kind: 'case_updated',
        updatedAt,
        eventVersions: [...eventVersions],
      };
    }
    default:
      return undefined;
  }
}

function cloneCondition(condition: CaseWakeCondition): CaseWakeCondition {
  if (condition.kind === 'case_updated') {
    return {
      kind: 'case_updated',
      updatedAt: condition.updatedAt,
      eventVersions: [...condition.eventVersions],
    };
  }
  return { ...condition };
}

function cloneEntry(entry: CaseWakeEntry): CaseWakeEntry {
  return {
    workspaceId: entry.workspaceId,
    caseId: entry.caseId,
    revision: entry.revision,
    createdAt: entry.createdAt,
    condition: cloneCondition(entry.condition),
    ...(entry.eventVersions !== undefined
      ? { eventVersions: [...entry.eventVersions] }
      : {}),
  };
}

function cloneWakeMap(map: Readonly<CaseWakeMap>): CaseWakeMap {
  const result: CaseWakeMap = {};
  for (const [key, entry] of Object.entries(map)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    Object.defineProperty(result, key, {
      value: cloneEntry(entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function normalizeEntry(
  expectedKey: string,
  value: unknown,
): CaseWakeEntry | undefined {
  if (!isPlainRecord(value)) return undefined;
  const workspaceId = value['workspaceId'];
  const caseId = value['caseId'];
  const revision = value['revision'];
  const createdAt = value['createdAt'];
  if (
    typeof workspaceId !== 'string' ||
    workspaceId.trim().length === 0 ||
    typeof caseId !== 'string' ||
    caseId.trim().length === 0 ||
    caseWakeKey(workspaceId, caseId) !== expectedKey ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt)
  ) {
    return undefined;
  }
  const condition = normalizeCondition(value['condition']);
  if (!condition) return undefined;
  if (
    condition.kind === 'session_idle' &&
    condition.workspaceId !== workspaceId
  ) {
    return undefined;
  }
  const rawEventVersions = value['eventVersions'];
  if (rawEventVersions !== undefined && !isStringArray(rawEventVersions)) {
    return undefined;
  }
  return {
    workspaceId,
    caseId,
    revision,
    createdAt,
    condition,
    ...(rawEventVersions !== undefined
      ? { eventVersions: [...rawEventVersions] }
      : {}),
  };
}

function pruneCaseWakeMap(map: CaseWakeMap): CaseWakeMap {
  const entries = Object.entries(map);
  if (entries.length <= MAX_CASE_WAKE_ENTRIES) return map;
  const indexed = entries.map((pair, index) => ({ pair, index }));
  indexed.sort(
    (left, right) =>
      right.pair[1].createdAt - left.pair[1].createdAt ||
      right.index - left.index,
  );
  const pruned: CaseWakeMap = {};
  for (const {
    pair: [key, entry],
  } of indexed.slice(0, MAX_CASE_WAKE_ENTRIES)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    Object.defineProperty(pruned, key, {
      value: entry,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return pruned;
}

function parseCaseWakeMap(raw: string | null): CaseWakeMap {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainRecord(parsed)) return {};
  const result: CaseWakeMap = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    const entry = normalizeEntry(key, value);
    if (!entry) continue;
    Object.defineProperty(result, key, {
      value: entry,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return pruneCaseWakeMap(result);
}

function readRawFromStorage():
  | { ok: true; raw: string | null }
  | { ok: false } {
  if (typeof window === 'undefined') return { ok: false };
  try {
    return {
      ok: true,
      raw: window.localStorage.getItem(CASE_WAKE_STORAGE_KEY),
    };
  } catch {
    return { ok: false };
  }
}

function syncCaseWakeCache(): CaseWakeMap {
  if (typeof window === 'undefined' || useMemoryWakeMap) {
    return cachedSnapshot;
  }
  const storageResult = readRawFromStorage();
  if (!storageResult.ok) {
    return cachedSnapshot;
  }
  if (storageResult.raw === cachedRaw) {
    return cachedSnapshot;
  }
  const parsed = parseCaseWakeMap(storageResult.raw);
  cachedRaw = storageResult.raw;
  cachedSnapshot =
    Object.keys(parsed).length === 0 ? EMPTY_CASE_WAKE_MAP : parsed;
  return cachedSnapshot;
}

function getCaseWakeMapSnapshot(): CaseWakeMap {
  if (
    typeof window === 'undefined' ||
    useMemoryWakeMap ||
    cachedRaw !== undefined
  ) {
    return cachedSnapshot;
  }
  return syncCaseWakeCache();
}

function getServerCaseWakeMapSnapshot(): CaseWakeMap {
  return EMPTY_CASE_WAKE_MAP;
}

function writeCaseWakeMap(map: CaseWakeMap): void {
  const pruned = pruneCaseWakeMap(map);
  cachedSnapshot =
    Object.keys(pruned).length === 0 ? EMPTY_CASE_WAKE_MAP : pruned;
  if (typeof window === 'undefined') return;
  const isEmpty = Object.keys(pruned).length === 0;
  try {
    if (isEmpty) {
      window.localStorage.removeItem(CASE_WAKE_STORAGE_KEY);
      cachedRaw = null;
    } else {
      const serialized = JSON.stringify(pruned);
      window.localStorage.setItem(CASE_WAKE_STORAGE_KEY, serialized);
      cachedRaw = serialized;
    }
    useMemoryWakeMap = false;
  } catch {
    useMemoryWakeMap = true;
    cachedRaw = undefined;
  }
  window.dispatchEvent(new Event(INBOX_CASE_WAKES_CHANGED_EVENT));
}

export function readCaseWakeMap(): CaseWakeMap {
  return cloneWakeMap(syncCaseWakeCache());
}

export function setCaseWake(
  item: Pick<
    DaemonInboxCase,
    'workspaceId' | 'id' | 'revision' | 'eventRefs'
  > & {
    state?: DaemonInboxCase['state'];
  },
  condition: CaseWakeCondition,
  now = Date.now(),
): CaseWakeEntry | undefined {
  if (item.state !== undefined && item.state !== 'awaiting_user') {
    return undefined;
  }
  if (
    !item.workspaceId ||
    item.workspaceId.trim().length === 0 ||
    !item.id ||
    item.id.trim().length === 0 ||
    !Number.isSafeInteger(item.revision) ||
    item.revision < 0 ||
    !Number.isFinite(now)
  ) {
    return undefined;
  }
  const normalizedCondition = normalizeCondition(condition);
  if (!normalizedCondition) return undefined;
  if (
    normalizedCondition.kind === 'session_idle' &&
    normalizedCondition.workspaceId !== item.workspaceId
  ) {
    return undefined;
  }
  const key = caseWakeKey(item.workspaceId, item.id);
  const entry: CaseWakeEntry = {
    workspaceId: item.workspaceId,
    caseId: item.id,
    revision: item.revision,
    createdAt: now,
    condition: normalizedCondition,
    eventVersions: getCaseEventVersions(item),
  };
  const next = readCaseWakeMap();
  delete next[key];
  Object.defineProperty(next, key, {
    value: entry,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  writeCaseWakeMap(next);
  return cloneEntry(entry);
}

export function clearCaseWake(workspaceId: string, id: string): void;
export function clearCaseWake(key: string): void;
export function clearCaseWake(workspaceIdOrKey: string, id?: string): void {
  const key =
    id === undefined ? workspaceIdOrKey : caseWakeKey(workspaceIdOrKey, id);
  if (!key || FORBIDDEN_KEYS.has(key)) return;
  const next = readCaseWakeMap();
  if (!Object.hasOwn(next, key)) return;
  delete next[key];
  writeCaseWakeMap(next);
}

function sameEventVersions(
  currentSorted: readonly string[],
  recorded: readonly string[],
): boolean {
  if (currentSorted.length !== recorded.length) return false;
  const recordedSorted = [...recorded].sort();
  for (let i = 0; i < currentSorted.length; i += 1) {
    if (currentSorted[i] !== recordedSorted[i]) return false;
  }
  return true;
}

export function isCaseAtLeastAsNew(
  candidate: DaemonInboxCase,
  current: DaemonInboxCase,
): boolean {
  if (
    candidate.workspaceId !== current.workspaceId ||
    candidate.id !== current.id
  ) {
    return false;
  }
  if (candidate.revision !== current.revision) {
    return candidate.revision > current.revision;
  }
  if (candidate.updatedAt !== current.updatedAt) {
    return candidate.updatedAt > current.updatedAt;
  }
  const candidateVersions = getCaseEventVersions(candidate).join('\u0000');
  const currentVersions = getCaseEventVersions(current).join('\u0000');
  if (candidateVersions === currentVersions) return true;
  return (
    candidateVersions.localeCompare(currentVersions, undefined, {
      numeric: true,
    }) > 0
  );
}

function evaluateSessionIdleWake(
  workspaceId: string,
  sessionId: string,
  context: CaseWakeContext,
): CaseWakeEvaluation {
  if (context.getSessionStatus) {
    const status = context.getSessionStatus(workspaceId, sessionId);
    if (status === 'busy') return { awake: false };
    if (status === 'idle') return { awake: true, reason: 'session_idle' };
    if (status === 'missing') {
      return { awake: true, reason: 'session_missing' };
    }
    return { awake: true, reason: 'session_unknown' };
  }
  if (context.isSessionBusy) {
    return context.isSessionBusy(workspaceId, sessionId)
      ? { awake: false }
      : { awake: true, reason: 'session_idle' };
  }
  return { awake: true, reason: 'session_unknown' };
}

function evaluateIndependentWake(
  entry: CaseWakeEntry,
  context: CaseWakeContext,
  now: number,
): CaseWakeEvaluation {
  switch (entry.condition.kind) {
    case 'until':
      return !Number.isFinite(entry.condition.until) ||
        entry.condition.until <= now
        ? { awake: true, reason: 'until_reached' }
        : { awake: false };
    case 'session_idle':
      return evaluateSessionIdleWake(
        entry.condition.workspaceId,
        entry.condition.sessionId,
        context,
      );
    default:
      return { awake: false };
  }
}

function evaluateCaseWakeUnsafe(
  item: DaemonInboxCase,
  entry: CaseWakeEntry,
  context: CaseWakeContext,
  now: number,
): CaseWakeEvaluation {
  if (item.state !== 'awaiting_user') {
    return { awake: true, reason: 'state_changed' };
  }
  const currentVersions = getCaseEventVersions(item);
  if (entry.condition.kind === 'case_updated') {
    if (!Number.isFinite(entry.condition.updatedAt)) {
      return { awake: true, reason: 'case_updated' };
    }
    if (item.updatedAt < entry.condition.updatedAt) {
      return { awake: false };
    }
    if (item.updatedAt > entry.condition.updatedAt) {
      return { awake: true, reason: 'case_updated' };
    }
    if (
      entry.eventVersions !== undefined &&
      !sameEventVersions(currentVersions, entry.eventVersions)
    ) {
      return { awake: true, reason: 'event_versions_changed' };
    }
    if (!sameEventVersions(currentVersions, entry.condition.eventVersions)) {
      return { awake: true, reason: 'event_versions_changed' };
    }
    return { awake: false };
  }
  if (
    entry.eventVersions !== undefined &&
    !sameEventVersions(currentVersions, entry.eventVersions)
  ) {
    return { awake: true, reason: 'event_versions_changed' };
  }

  switch (entry.condition.kind) {
    case 'until': {
      if (
        !Number.isFinite(entry.condition.until) ||
        entry.condition.until <= now
      ) {
        return { awake: true, reason: 'until_reached' };
      }
      return { awake: false };
    }
    case 'session_idle': {
      if (
        !item.sessionId ||
        item.sessionId !== entry.condition.sessionId ||
        item.workspaceId !== entry.condition.workspaceId
      ) {
        return { awake: true, reason: 'session_missing' };
      }
      return evaluateSessionIdleWake(
        entry.condition.workspaceId,
        entry.condition.sessionId,
        context,
      );
    }
    default:
      return { awake: true, reason: 'state_changed' };
  }
}

export function evaluateCaseWake(
  item: DaemonInboxCase,
  entry: CaseWakeEntry,
  context: CaseWakeContext = {},
): CaseWakeEvaluation {
  if (entry.workspaceId !== item.workspaceId || entry.caseId !== item.id) {
    return { awake: true, reason: 'revision_changed' };
  }
  const now =
    typeof context.now === 'number' && Number.isFinite(context.now)
      ? context.now
      : Date.now();
  if (item.revision < entry.revision) {
    return evaluateIndependentWake(entry, context, now);
  }
  if (item.revision > entry.revision) {
    return { awake: true, reason: 'revision_changed' };
  }
  return evaluateCaseWakeUnsafe(item, entry, context, now);
}

function latestCaseRevisions(
  items: readonly DaemonInboxCase[],
): DaemonInboxCase[] {
  const latest = new Map<string, DaemonInboxCase>();
  for (const item of items) {
    const identity = JSON.stringify([item.workspaceId, item.id]);
    const previous = latest.get(identity);
    if (!previous || isCaseAtLeastAsNew(item, previous)) {
      latest.set(identity, item);
    }
  }
  return [...latest.values()];
}

function sameWakeCondition(
  left: CaseWakeCondition,
  right: CaseWakeCondition,
): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'until':
      return left.until === (right as typeof left).until;
    case 'session_idle':
      return (
        left.sessionId === (right as typeof left).sessionId &&
        left.workspaceId === (right as typeof left).workspaceId
      );
    case 'case_updated': {
      const other = right as typeof left;
      return (
        left.updatedAt === other.updatedAt &&
        sameEventVersions([...left.eventVersions].sort(), other.eventVersions)
      );
    }
    default:
      return false;
  }
}

function sameWakeEntry(left: CaseWakeEntry, right: CaseWakeEntry): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.caseId === right.caseId &&
    left.revision === right.revision &&
    left.createdAt === right.createdAt &&
    sameWakeCondition(left.condition, right.condition) &&
    (left.eventVersions === undefined && right.eventVersions === undefined
      ? true
      : left.eventVersions !== undefined &&
        right.eventVersions !== undefined &&
        sameEventVersions([...left.eventVersions].sort(), right.eventVersions))
  );
}

export function hasCaseWakeEntries(): boolean {
  return Object.keys(syncCaseWakeCache()).length > 0;
}

export function hasPendingCaseWakes(
  items: readonly Pick<DaemonInboxCase, 'workspaceId' | 'id'>[],
): boolean {
  if (items.length === 0) return false;
  const map = syncCaseWakeCache();
  return items.some((item) =>
    Object.hasOwn(map, caseWakeKey(item.workspaceId, item.id)),
  );
}

export function clearResolvedCaseWakes(
  entries: readonly CaseWakeEntry[],
): void {
  if (entries.length === 0) return;
  const map = readCaseWakeMap();
  let changed = false;
  for (const entry of entries) {
    const key = caseWakeKey(entry.workspaceId, entry.caseId);
    const current = Object.hasOwn(map, key) ? map[key] : undefined;
    if (!current || !sameWakeEntry(current, entry)) continue;
    delete map[key];
    changed = true;
  }
  if (changed) writeCaseWakeMap(map);
}

export function partitionSnoozedCases(
  items: readonly DaemonInboxCase[],
  wakeMap: Readonly<CaseWakeMap>,
  context: CaseWakeContext = {},
): PartitionedInboxCases {
  const active: DaemonInboxCase[] = [];
  const snoozed: SnoozedInboxCase[] = [];
  const resolvedWakes: CaseWakeEntry[] = [];
  for (const item of latestCaseRevisions(items)) {
    const key = caseWakeKey(item.workspaceId, item.id);
    const entry = Object.hasOwn(wakeMap, key) ? wakeMap[key] : undefined;
    if (!entry) {
      active.push(item);
      continue;
    }
    const evaluation = evaluateCaseWake(item, entry, context);
    if (evaluation.awake) {
      active.push(item);
      if (evaluation.reason !== 'session_unknown') {
        resolvedWakes.push(entry);
      }
    } else {
      snoozed.push({ item, entry });
    }
  }
  return { active, snoozed, resolvedWakes };
}

let caseWakeSubscriberCount = 0;

function subscribeCaseWakeMap(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  if (caseWakeSubscriberCount === 0 && !useMemoryWakeMap) {
    const prev = cachedSnapshot;
    cachedRaw = undefined;
    if (syncCaseWakeCache() !== prev) listener();
  }
  caseWakeSubscriberCount += 1;
  const onChange = () => {
    if (!useMemoryWakeMap) cachedRaw = undefined;
    listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== CASE_WAKE_STORAGE_KEY) return;
    useMemoryWakeMap = false;
    cachedRaw = undefined;
    listener();
  };
  window.addEventListener(INBOX_CASE_WAKES_CHANGED_EVENT, onChange);
  window.addEventListener('storage', onStorage);
  return () => {
    caseWakeSubscriberCount = Math.max(0, caseWakeSubscriberCount - 1);
    window.removeEventListener(INBOX_CASE_WAKES_CHANGED_EVENT, onChange);
    window.removeEventListener('storage', onStorage);
  };
}

function subscribeNoop(): () => void {
  return () => {};
}

export function useCaseWakeMap(enabled = true): CaseWakeMap {
  const rawMap = useSyncExternalStore(
    enabled ? subscribeCaseWakeMap : subscribeNoop,
    enabled ? getCaseWakeMapSnapshot : getServerCaseWakeMapSnapshot,
    getServerCaseWakeMapSnapshot,
  );
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const now = Date.now();
    let soonest = Number.POSITIVE_INFINITY;
    for (const entry of Object.values(rawMap)) {
      if (
        entry.condition.kind === 'until' &&
        Number.isFinite(entry.condition.until) &&
        entry.condition.until > now &&
        entry.condition.until < soonest
      ) {
        soonest = entry.condition.until;
      }
    }
    if (!Number.isFinite(soonest)) return;
    const delay = Math.min(Math.max(0, soonest - now), MAX_TIMEOUT_MS);
    const timer = window.setTimeout(() => {
      setTick((value) => value + 1);
    }, delay);
    return () => {
      window.clearTimeout(timer);
    };
  }, [enabled, rawMap, tick]);

  return useMemo(() => (tick === 0 ? rawMap : { ...rawMap }), [rawMap, tick]);
}
