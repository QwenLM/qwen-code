/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizePrUrlKey } from '../../utils/autofixPrWatches';
import type {
  AutofixPrBatchStartItemResult,
  AutofixPrBatchStartSummary,
} from './AutofixPrContext';

export interface AutofixPrSelectionTarget {
  prKey?: string;
  prUrl?: string;
  prNumber?: number;
}

export interface UseAutofixPrSelectionOptions<
  T extends AutofixPrSelectionTarget = AutofixPrSelectionTarget,
> {
  /** Canonical PR keys visible under the current filter/query. */
  visiblePrKeys: Iterable<string>;
  /** Stable filter controls when queue admission itself can hide rows. */
  filterKey?: string;
  /**
   * Eligible batch-start targets. Selection is always intersected with
   * `visiblePrKeys`, so hidden or ineligible targets cannot be selected or
   * dispatched.
   */
  batchTargets: ReadonlyArray<T>;
  /** Dispatch callback, normally mapping targets to `fleet.startBatchWatch`. */
  startBatch?: (
    targets: ReadonlyArray<T>,
  ) => Promise<AutofixPrBatchStartSummary>;
}

export interface AutofixPrSelectionBatchState {
  attemptedKeys: ReadonlySet<string>;
  failedKeys: ReadonlySet<string>;
  results: ReadonlyArray<AutofixPrBatchStartItemResult>;
  summary: AutofixPrBatchStartSummary;
}

export interface AutofixPrSelectionState<
  T extends AutofixPrSelectionTarget = AutofixPrSelectionTarget,
> {
  selectedKeys: ReadonlySet<string>;
  selectedTargets: ReadonlyArray<T>;
  selectableCount: number;
  selectedCount: number;
  allSelectableSelected: boolean;
  partiallySelected: boolean;
  isSelectable: (
    target: string | AutofixPrSelectionTarget | null | undefined,
  ) => boolean;
  isSelected: (
    target: string | AutofixPrSelectionTarget | null | undefined,
  ) => boolean;
  toggle: (
    target: string | AutofixPrSelectionTarget | null | undefined,
  ) => void;
  toggleAll: () => void;
  clearSelection: () => void;
  lastBatch: AutofixPrSelectionBatchState | null;
  retryTargets: ReadonlyArray<T>;
  submitting: boolean;
  startSelected: () => Promise<AutofixPrBatchStartSummary | null>;
  retryFailed: () => Promise<AutofixPrBatchStartSummary | null>;
}

export function canonicalAutofixPrSelectionKey(
  value: string | null | undefined,
): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalizedUrl = normalizePrUrlKey(trimmed);
  if (normalizedUrl) return normalizedUrl;
  const hash = trimmed.lastIndexOf('#');
  if (hash <= 0 || hash === trimmed.length - 1) return null;
  const prPart = trimmed.slice(hash + 1);
  if (!/^\d+$/.test(prPart)) return null;
  const repoPath = trimmed.slice(0, hash).trim().toLowerCase();
  const parts = repoPath.split('/');
  if (parts.length < 2 || parts.some((part) => !part)) return null;
  return `${repoPath}#${Number(prPart)}`;
}

export function autofixPrSelectionTargetKey(
  target: string | AutofixPrSelectionTarget | null | undefined,
): string | null {
  if (typeof target === 'string') return canonicalAutofixPrSelectionKey(target);
  if (!target || typeof target !== 'object') return null;
  return (
    canonicalAutofixPrSelectionKey(target.prKey) ??
    canonicalAutofixPrSelectionKey(target.prUrl)
  );
}

function collectFailedKeys(
  summary: AutofixPrBatchStartSummary,
  attemptedKeys: ReadonlySet<string>,
): Set<string> {
  const failed = new Set<string>();
  const add = (rawKey: string | undefined, rawUrl: string | undefined) => {
    const key =
      canonicalAutofixPrSelectionKey(rawKey) ??
      canonicalAutofixPrSelectionKey(rawUrl);
    if (key && attemptedKeys.has(key)) failed.add(key);
  };
  for (const failure of summary.failed) {
    add(undefined, failure.prUrl);
  }
  for (const result of summary.results ?? []) {
    if (result.status === 'failed') add(result.prKey, result.prUrl);
  }
  return failed;
}

const EMPTY_KEYS: ReadonlySet<string> = new Set();

export function useAutofixPrSelection<
  T extends AutofixPrSelectionTarget = AutofixPrSelectionTarget,
>({
  visiblePrKeys,
  filterKey,
  batchTargets,
  startBatch,
}: UseAutofixPrSelectionOptions<T>): AutofixPrSelectionState<T> {
  const visibleKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const raw of visiblePrKeys) {
      const key = canonicalAutofixPrSelectionKey(raw);
      if (key) keys.add(key);
    }
    return keys;
  }, [visiblePrKeys]);

  const selectableTargets = useMemo(() => {
    const seen = new Set<string>();
    const targets: T[] = [];
    for (const target of batchTargets) {
      const key = autofixPrSelectionTargetKey(target);
      if (!key || !visibleKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      targets.push(target);
    }
    return targets;
  }, [batchTargets, visibleKeys]);

  const selectableKeySet = useMemo(() => {
    const keys = new Set<string>();
    for (const target of selectableTargets) {
      const key = autofixPrSelectionTargetKey(target);
      if (key) keys.add(key);
    }
    return keys;
  }, [selectableTargets]);

  const [selectedState, setSelectedState] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const [submission, setSubmission] = useState<{
    keys: ReadonlySet<string>;
    filterKey: string | undefined;
  } | null>(null);
  const submitting = submission !== null;

  useEffect(() => {
    // Admission moves unwatched rows to queued. Preserve intent across that
    // filter mismatch, never across a user filter change that hides the row.
    const sameFilter =
      filterKey !== undefined && filterKey === submission?.filterKey;
    setSelectedState((prev) => {
      const next = new Set<string>();
      for (const key of prev) {
        if (
          selectableKeySet.has(key) ||
          (submission?.keys.has(key) && (visibleKeys.has(key) || sameFilter))
        ) {
          next.add(key);
        }
      }
      return next.size === prev.size ? prev : next;
    });
  }, [filterKey, selectableKeySet, submission, visibleKeys]);

  const selectedKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const key of selectedState) {
      if (selectableKeySet.has(key)) keys.add(key);
    }
    return keys;
  }, [selectableKeySet, selectedState]);

  const selectedTargets = useMemo(
    () =>
      selectableTargets.filter((target) => {
        const key = autofixPrSelectionTargetKey(target);
        return key !== null && selectedKeys.has(key);
      }),
    [selectableTargets, selectedKeys],
  );

  const isSelectable = useCallback(
    (target: string | AutofixPrSelectionTarget | null | undefined) => {
      const key = autofixPrSelectionTargetKey(target);
      return key !== null && selectableKeySet.has(key);
    },
    [selectableKeySet],
  );

  const isSelected = useCallback(
    (target: string | AutofixPrSelectionTarget | null | undefined) => {
      const key = autofixPrSelectionTargetKey(target);
      return key !== null && selectedKeys.has(key);
    },
    [selectedKeys],
  );

  const toggle = useCallback(
    (target: string | AutofixPrSelectionTarget | null | undefined) => {
      const key = autofixPrSelectionTargetKey(target);
      if (!key || !selectableKeySet.has(key)) return;
      setSelectedState((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    },
    [selectableKeySet],
  );

  const toggleAll = useCallback(() => {
    setSelectedState((prev) => {
      const effective = new Set<string>();
      for (const key of prev) {
        if (selectableKeySet.has(key)) effective.add(key);
      }
      if (
        selectableKeySet.size > 0 &&
        effective.size === selectableKeySet.size
      ) {
        return new Set();
      }
      return new Set(selectableKeySet);
    });
  }, [selectableKeySet]);

  const clearSelection = useCallback(() => {
    setSelectedState((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);

  const [lastBatch, setLastBatch] =
    useState<AutofixPrSelectionBatchState | null>(null);
  const submittingRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const runBatch = useCallback(
    async (
      targets: ReadonlyArray<T>,
      mode: 'start' | 'retry',
    ): Promise<AutofixPrBatchStartSummary | null> => {
      if (!startBatch || targets.length === 0 || submittingRef.current) {
        return null;
      }
      const attemptedKeys = new Set<string>();
      for (const target of targets) {
        const key = autofixPrSelectionTargetKey(target);
        if (key) attemptedKeys.add(key);
      }
      if (attemptedKeys.size === 0) return null;
      submittingRef.current = true;
      if (aliveRef.current) setSubmission({ keys: attemptedKeys, filterKey });
      try {
        const summary = await startBatch(targets);
        const newFailed = collectFailedKeys(summary, attemptedKeys);
        const startedKeys = new Set<string>();
        const results = summary.results ?? [];
        if (results.length > 0) {
          for (const result of results) {
            if (result.status !== 'started') continue;
            const key =
              canonicalAutofixPrSelectionKey(result.prKey) ??
              canonicalAutofixPrSelectionKey(result.prUrl);
            if (key && attemptedKeys.has(key)) startedKeys.add(key);
          }
        } else if (summary.total > 0 && summary.total === attemptedKeys.size) {
          for (const key of attemptedKeys) {
            if (!newFailed.has(key)) startedKeys.add(key);
          }
        }
        if (aliveRef.current && startedKeys.size > 0) {
          setSelectedState((prev) => {
            let changed = false;
            const next = new Set(prev);
            for (const key of startedKeys) {
              if (next.delete(key)) changed = true;
            }
            return changed ? next : prev;
          });
        }
        if (aliveRef.current && summary.total > 0) {
          setLastBatch((prev) => {
            const failedKeys = new Set<string>();
            if (mode === 'retry' && prev) {
              for (const key of prev.failedKeys) {
                if (!attemptedKeys.has(key)) failedKeys.add(key);
              }
            }
            for (const key of newFailed) failedKeys.add(key);
            return {
              attemptedKeys,
              failedKeys,
              results: summary.results ?? [],
              summary,
            };
          });
        }
        return summary;
      } finally {
        submittingRef.current = false;
        if (aliveRef.current) setSubmission(null);
      }
    },
    [filterKey, startBatch],
  );

  const startSelected = useCallback(async () => {
    const targets = selectedTargets;
    if (targets.length === 0) return null;
    return runBatch(targets, 'start');
  }, [runBatch, selectedTargets]);

  const failedKeys = lastBatch?.failedKeys ?? EMPTY_KEYS;
  const retryTargets = useMemo(
    () =>
      selectableTargets.filter((target) => {
        const key = autofixPrSelectionTargetKey(target);
        return key !== null && failedKeys.has(key) && selectedKeys.has(key);
      }),
    [failedKeys, selectableTargets, selectedKeys],
  );

  const retryFailed = useCallback(async () => {
    const targets = retryTargets;
    if (targets.length === 0) return null;
    return runBatch(targets, 'retry');
  }, [retryTargets, runBatch]);

  return useMemo<AutofixPrSelectionState<T>>(
    () => ({
      selectedKeys,
      selectedTargets,
      selectableCount: selectableTargets.length,
      selectedCount: selectedTargets.length,
      allSelectableSelected:
        selectableTargets.length > 0 &&
        selectedTargets.length === selectableTargets.length,
      partiallySelected:
        selectedTargets.length > 0 &&
        selectedTargets.length < selectableTargets.length,
      isSelectable,
      isSelected,
      toggle,
      toggleAll,
      clearSelection,
      lastBatch,
      retryTargets,
      submitting,
      startSelected,
      retryFailed,
    }),
    [
      clearSelection,
      isSelectable,
      isSelected,
      lastBatch,
      retryFailed,
      retryTargets,
      selectableTargets.length,
      selectedKeys,
      selectedTargets,
      startSelected,
      submitting,
      toggle,
      toggleAll,
    ],
  );
}
