/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useState } from 'react';
import type { WebShellLanguage } from '../../i18n-language';

export const DEFAULT_PR_CONFLICT_OPTIMISTIC_TTL_MS = 5 * 60 * 1000;

export interface PrConflictBarSummary {
  readonly conflictingFileCount?: number;
  readonly truncated?: boolean;
  readonly behindCount?: number;
  readonly shallowUnrelatedHistories?: boolean;
}

export interface PrConflictOptimisticTarget {
  readonly sessionId: string;
  readonly prNumber: number;
  readonly headSha?: string;
}

export interface PrConflictOptimisticEntry extends PrConflictOptimisticTarget {
  readonly observedAt: string;
  readonly markedAt: number;
  readonly expiresAt: number;
}

export interface PrConflictOptimisticSnapshot
  extends PrConflictOptimisticTarget {
  readonly observedAt?: string;
  readonly hasConflict: boolean;
}

export type PrConflictOptimisticState = ReadonlyMap<
  string,
  PrConflictOptimisticEntry
>;

interface ConflictBarLocaleCopy {
  readonly files: (count: number, truncated: boolean) => string;
  readonly behind: (count: number) => string;
  readonly shallow: string;
  readonly resolving: string;
}

function formatRussianFiles(count: number, truncated: boolean): string {
  if (truncated) return `${count}+ файлов`;
  const mod100 = count % 100;
  const mod10 = count % 10;
  if (mod100 >= 11 && mod100 <= 14) return `${count} файлов`;
  if (mod10 === 1) return `${count} файл`;
  if (mod10 >= 2 && mod10 <= 4) return `${count} файла`;
  return `${count} файлов`;
}

function formatArabicFiles(count: number, truncated: boolean): string {
  if (truncated) return `${count}+ ملف`;
  if (count === 1) return 'ملف واحد';
  if (count === 2) return 'ملفان';
  if (count <= 10) return `${count} ملفات`;
  return `${count} ملف`;
}

const CONFLICT_BAR_COPY: Record<WebShellLanguage, ConflictBarLocaleCopy> = {
  en: {
    files: (count, truncated) =>
      truncated ? `${count}+ files` : count === 1 ? '1 file' : `${count} files`,
    behind: (count) => `${count} behind`,
    shallow: 'shallow',
    resolving: 'Resolving…',
  },
  'zh-CN': {
    files: (count, truncated) => `${count}${truncated ? '+' : ''} 文件`,
    behind: (count) => `落后 ${count}`,
    shallow: '浅克隆',
    resolving: '处理中…',
  },
  'zh-TW': {
    files: (count, truncated) => `${count}${truncated ? '+' : ''} 檔案`,
    behind: (count) => `落後 ${count}`,
    shallow: '淺複製',
    resolving: '處理中…',
  },
  ru: {
    files: formatRussianFiles,
    behind: (count) => `отстаёт на ${count}`,
    shallow: 'неполный клон',
    resolving: 'Устранение…',
  },
  ar: {
    files: formatArabicFiles,
    behind: (count) => `متأخر ${count}`,
    shallow: 'استنساخ سطحي',
    resolving: 'جارٍ الحل…',
  },
  ja: {
    files: (count, truncated) =>
      truncated ? `${count}+ ファイル` : `${count} ファイル`,
    behind: (count) => `${count} コミット遅れ`,
    shallow: '浅いクローン',
    resolving: '解決中…',
  },
};

function normalizePositiveCount(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
    return undefined;
  }
  return Math.floor(value);
}

export function formatPrConflictBarSummary(
  summary: PrConflictBarSummary | undefined,
  language: WebShellLanguage,
): string | undefined {
  if (!summary) return undefined;
  const copy = CONFLICT_BAR_COPY[language];
  const parts: string[] = [];

  const fileCount = normalizePositiveCount(summary.conflictingFileCount);
  if (fileCount !== undefined) {
    parts.push(copy.files(fileCount, summary.truncated === true));
  }

  const behindCount = normalizePositiveCount(summary.behindCount);
  if (behindCount !== undefined) {
    parts.push(copy.behind(behindCount));
  }

  if (summary.shallowUnrelatedHistories === true) {
    parts.push(copy.shallow);
  }

  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function prConflictResolvingLabel(language: WebShellLanguage): string {
  return CONFLICT_BAR_COPY[language].resolving;
}

export function prConflictOptimisticKey(
  sessionId: string,
  prNumber: number,
): string {
  return JSON.stringify([sessionId, prNumber]);
}

export function createPrConflictOptimisticState(): PrConflictOptimisticState {
  return new Map();
}

function hasObservedAtAdvanced(
  previous: string,
  current: string | undefined,
): boolean {
  const next = current?.trim() ?? '';
  if (!next) return false;
  const prev = previous.trim();
  if (next === prev) return false;
  const nextMs = Date.parse(next);
  const prevMs = Date.parse(prev);
  if (Number.isFinite(nextMs) && Number.isFinite(prevMs)) {
    return nextMs > prevMs;
  }
  return !prev && Number.isFinite(nextMs);
}

function isValidTarget(target: PrConflictOptimisticTarget): boolean {
  return (
    target.sessionId.trim().length > 0 &&
    Number.isInteger(target.prNumber) &&
    target.prNumber > 0
  );
}

export function markPrConflictResolving(
  state: PrConflictOptimisticState,
  target: PrConflictOptimisticTarget & { readonly observedAt: string },
  options?: { readonly now?: number; readonly ttlMs?: number },
): PrConflictOptimisticState {
  if (!isValidTarget(target)) return state;
  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_PR_CONFLICT_OPTIMISTIC_TTL_MS;
  if (!Number.isFinite(now) || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return state;
  }

  const next = new Map<string, PrConflictOptimisticEntry>();
  for (const [key, entry] of state) {
    if (now < entry.expiresAt) next.set(key, entry);
  }
  const key = prConflictOptimisticKey(target.sessionId, target.prNumber);
  next.set(key, {
    sessionId: target.sessionId,
    prNumber: target.prNumber,
    headSha: target.headSha,
    observedAt: target.observedAt.trim(),
    markedAt: now,
    expiresAt: now + ttlMs,
  });
  return next;
}

export function clearPrConflictResolving(
  state: PrConflictOptimisticState,
  target: PrConflictOptimisticTarget,
): PrConflictOptimisticState {
  const key = prConflictOptimisticKey(target.sessionId, target.prNumber);
  if (!state.has(key)) return state;
  const next = new Map(state);
  next.delete(key);
  return next;
}

export function reconcilePrConflictOptimisticState(
  state: PrConflictOptimisticState,
  snapshot?: PrConflictOptimisticSnapshot,
  now = Date.now(),
): PrConflictOptimisticState {
  if (state.size === 0) return state;
  const targetKey = snapshot
    ? prConflictOptimisticKey(snapshot.sessionId, snapshot.prNumber)
    : undefined;
  let changed = false;
  const next = new Map<string, PrConflictOptimisticEntry>();

  for (const [key, entry] of state) {
    if (now >= entry.expiresAt) {
      changed = true;
      continue;
    }
    if (
      snapshot &&
      key === targetKey &&
      !isPrConflictResolving(state, snapshot, now)
    ) {
      changed = true;
      continue;
    }
    next.set(key, entry);
  }

  return changed ? next : state;
}

export function isPrConflictResolving(
  state: PrConflictOptimisticState,
  snapshot: PrConflictOptimisticSnapshot,
  now = Date.now(),
): boolean {
  const entry = state.get(
    prConflictOptimisticKey(snapshot.sessionId, snapshot.prNumber),
  );
  if (!entry) return false;
  if (now >= entry.expiresAt) return false;
  if (!snapshot.hasConflict || entry.headSha !== snapshot.headSha) return false;
  if (hasObservedAtAdvanced(entry.observedAt, snapshot.observedAt)) {
    return false;
  }
  return true;
}

export function nextPrConflictOptimisticExpiry(
  state: PrConflictOptimisticState,
): number | undefined {
  let earliest = Infinity;
  for (const entry of state.values()) {
    if (entry.expiresAt < earliest) earliest = entry.expiresAt;
  }
  return Number.isFinite(earliest) ? earliest : undefined;
}

export interface UsePrConflictOptimisticStateOptions {
  readonly snapshot?: PrConflictOptimisticSnapshot;
  readonly ttlMs?: number;
}

export interface UsePrConflictOptimisticStateResult {
  readonly state: PrConflictOptimisticState;
  readonly resolving: boolean;
  readonly isResolving: (snapshot: PrConflictOptimisticSnapshot) => boolean;
  readonly markResolving: (
    target: PrConflictOptimisticTarget & { readonly observedAt: string },
  ) => void;
  readonly clearResolving: (target: PrConflictOptimisticTarget) => void;
}

export function usePrConflictOptimisticState(
  options?: UsePrConflictOptimisticStateOptions,
): UsePrConflictOptimisticStateResult {
  const ttlMs = options?.ttlMs ?? DEFAULT_PR_CONFLICT_OPTIMISTIC_TTL_MS;
  const snapshot = options?.snapshot;
  const snapshotSessionId = snapshot?.sessionId;
  const snapshotPrNumber = snapshot?.prNumber;
  const snapshotHeadSha = snapshot?.headSha;
  const snapshotObservedAt = snapshot?.observedAt;
  const snapshotHasConflict = snapshot?.hasConflict;

  const [state, setState] = useState<PrConflictOptimisticState>(() =>
    createPrConflictOptimisticState(),
  );

  useEffect(() => {
    if (
      snapshotSessionId === undefined ||
      snapshotPrNumber === undefined ||
      snapshotHasConflict === undefined
    ) {
      return;
    }
    setState((previous) =>
      reconcilePrConflictOptimisticState(
        previous,
        {
          sessionId: snapshotSessionId,
          prNumber: snapshotPrNumber,
          headSha: snapshotHeadSha,
          observedAt: snapshotObservedAt,
          hasConflict: snapshotHasConflict,
        },
        Date.now(),
      ),
    );
  }, [
    snapshotSessionId,
    snapshotPrNumber,
    snapshotHeadSha,
    snapshotObservedAt,
    snapshotHasConflict,
  ]);

  const nextExpiry = nextPrConflictOptimisticExpiry(state);
  useEffect(() => {
    if (nextExpiry === undefined) return;
    const delayMs = Math.max(0, nextExpiry - Date.now());
    const timer = setTimeout(() => {
      setState((previous) =>
        reconcilePrConflictOptimisticState(
          previous,
          undefined,
          Math.max(Date.now(), nextExpiry),
        ),
      );
    }, delayMs);
    return () => clearTimeout(timer);
  }, [nextExpiry]);

  const markResolving = useCallback(
    (target: PrConflictOptimisticTarget & { readonly observedAt: string }) => {
      setState((previous) =>
        markPrConflictResolving(previous, target, {
          now: Date.now(),
          ttlMs,
        }),
      );
    },
    [ttlMs],
  );

  const clearResolving = useCallback((target: PrConflictOptimisticTarget) => {
    setState((previous) => clearPrConflictResolving(previous, target));
  }, []);

  const isResolving = useCallback(
    (candidate: PrConflictOptimisticSnapshot) =>
      isPrConflictResolving(state, candidate, Date.now()),
    [state],
  );

  const resolving = snapshot
    ? isPrConflictResolving(state, snapshot, Date.now())
    : false;

  return {
    state,
    resolving,
    isResolving,
    markResolving,
    clearResolving,
  };
}
