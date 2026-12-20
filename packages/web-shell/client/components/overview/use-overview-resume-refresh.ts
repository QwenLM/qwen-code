/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';

export const OVERVIEW_RESUME_HIDDEN_MS = 30_000;
export const OVERVIEW_RESUME_MIN_INTERVAL_MS = 15_000;

export interface UseOverviewResumeRefreshOptions {
  enabled: boolean;
  onResume: () => void | boolean;
  hiddenThresholdMs?: number;
  minIntervalMs?: number;
}

export function useOverviewResumeRefresh({
  enabled,
  onResume,
  hiddenThresholdMs = OVERVIEW_RESUME_HIDDEN_MS,
  minIntervalMs = OVERVIEW_RESUME_MIN_INTERVAL_MS,
}: UseOverviewResumeRefreshOptions): void {
  const onResumeRef = useRef(onResume);
  useEffect(() => {
    onResumeRef.current = onResume;
  }, [onResume]);

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return undefined;
    let hiddenAt: number | null = null;
    let lastResumeAt: number | null = null;
    let pendingOnline = false;

    const maybeResume = (): boolean => {
      const now = Date.now();
      if (lastResumeAt !== null && now - lastResumeAt < minIntervalMs) {
        return false;
      }
      const started = onResumeRef.current();
      if (started === false) return false;
      lastResumeAt = now;
      return true;
    };

    const consumePendingOnline = () => {
      if (!pendingOnline) return;
      pendingOnline = false;
      maybeResume();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (hiddenAt === null) hiddenAt = Date.now();
        return;
      }
      if (hiddenAt === null) {
        consumePendingOnline();
        return;
      }
      const elapsed = Date.now() - hiddenAt;
      hiddenAt = null;
      const hadPendingOnline = pendingOnline;
      pendingOnline = false;
      if (elapsed < hiddenThresholdMs && !hadPendingOnline) return;
      maybeResume();
    };

    const handlePageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      pendingOnline = false;
      maybeResume();
    };

    const handleOnline = () => {
      if (document.hidden) {
        pendingOnline = true;
        return;
      }
      pendingOnline = false;
      maybeResume();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleOnline);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleOnline);
    };
  }, [enabled, hiddenThresholdMs, minIntervalMs]);
}
