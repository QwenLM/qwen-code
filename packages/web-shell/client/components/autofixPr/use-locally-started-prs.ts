/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { IndexedAutofixPrWatch } from '../../utils/autofixPrWatches';
import { canonicalKey } from '../dialogs/PrLinkGroup';

const LOCALLY_STARTED_TTL_MS = 60_000;

export interface AutofixPrLocalStarts {
  locallyStartedPrKeys: ReadonlySet<string>;
  markLocallyStarted: (
    rawKey?: string | null,
    lookupKey?: string | null,
  ) => void;
}

interface LocalStartEntry {
  lookupKey: string;
  baseline: string | null;
}

/**
 * Remembers PRs whose start was accepted before the next watch snapshot
 * arrives, so the same PR cannot be dispatched twice in that gap. Keys are
 * canonical PR keys; entries expire after a bounded TTL.
 */
export function useLocallyStartedPrs(
  watchIndex: ReadonlyMap<string, IndexedAutofixPrWatch>,
): AutofixPrLocalStarts {
  const watchIndexRef = useRef(watchIndex);
  watchIndexRef.current = watchIndex;
  const timersRef = useRef(new Map<string, number>());
  const [entries, setEntries] = useState<ReadonlyMap<string, LocalStartEntry>>(
    () => new Map(),
  );

  const markLocallyStarted = useCallback(
    (rawKey?: string | null, lookupKey?: string | null) => {
      if (!rawKey) return;
      const key = canonicalKey(rawKey);
      const lookup = canonicalKey(lookupKey ?? rawKey);
      let existingPhase: string | null = null;
      for (const [indexedKey, entry] of watchIndexRef.current) {
        if (canonicalKey(indexedKey) === lookup) {
          existingPhase = entry.phase;
          break;
        }
      }
      setEntries((prev) => {
        if (prev.has(key)) return prev;
        const next = new Map(prev);
        next.set(key, { lookupKey: lookup, baseline: existingPhase });
        return next;
      });
      const oldTimer = timersRef.current.get(key);
      if (oldTimer !== undefined) window.clearTimeout(oldTimer);
      const timer = window.setTimeout(() => {
        timersRef.current.delete(key);
        setEntries((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }, LOCALLY_STARTED_TTL_MS);
      timersRef.current.set(key, timer);
    },
    [],
  );

  useEffect(() => {
    setEntries((prev) => {
      if (prev.size === 0) return prev;
      const current = new Map(
        Array.from(watchIndex.entries(), ([key, entry]) => [
          canonicalKey(key),
          entry.phase,
        ]),
      );
      let changed = false;
      const next = new Map(prev);
      for (const [key, entry] of prev) {
        const phase = current.get(entry.lookupKey);
        const arrived =
          phase !== undefined &&
          (entry.baseline === null || phase !== entry.baseline);
        if (!arrived) continue;
        next.delete(key);
        changed = true;
        const timer = timersRef.current.get(key);
        if (timer !== undefined) {
          window.clearTimeout(timer);
          timersRef.current.delete(key);
        }
      }
      return changed ? next : prev;
    });
  }, [watchIndex]);

  useEffect(
    () => () => {
      for (const timer of timersRef.current.values()) {
        window.clearTimeout(timer);
      }
      timersRef.current.clear();
    },
    [],
  );

  return {
    locallyStartedPrKeys: useMemo(() => new Set(entries.keys()), [entries]),
    markLocallyStarted,
  };
}
