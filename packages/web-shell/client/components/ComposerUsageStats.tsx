/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import {
  formatCompact,
  formatOutputSpeedSource,
  formatOutputSpeedTooltip,
  formatSpeed,
  resolvePrimaryOutputSpeed,
  summarizeSessionUsage,
  type SessionUsageStatsSnapshot,
} from './artifacts/tokenUsageTotals';
import styles from './ComposerUsageStats.module.css';

/** Refreshes started closer together than this collapse into one. */
const MIN_REFRESH_GAP_MS = 1_000;
/** Catches subagent and side requests while the session is working. */
const RUNNING_POLL_MS = 5_000;

interface ComposerUsageStatsProps {
  sessionId?: string;
  /** Reads session statistics without raising a user-facing notice. */
  loadStats?: (
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<SessionUsageStatsSnapshot>;
  /**
   * Changes whenever the session may hold new usage, such as the context
   * token count after a model response.
   */
  refreshSignal?: unknown;
  /** The session is working; usage is read on a slow poll meanwhile. */
  running: boolean;
  /** Active model ID in the composer; scopes the headline tok/s reading. */
  currentModel?: string;
  /** False while a keep-alive host hides this view; stops all refreshes/polling. */
  active?: boolean;
  /** Opens the full token usage or diagnostics statistics panel. */
  onOpen?: () => void;
}

/**
 * Integer percent while rounding stays below 100, else the fewest decimals
 * that do; only a full hit reads 100.
 */
export function formatCacheHitPercent(
  cached: number,
  input: number,
): string | undefined {
  if (input <= 0) return undefined;
  if (cached >= input) return '100';
  const percent = (Math.max(0, cached) / input) * 100;
  for (let digits = 0; digits <= 3; digits += 1) {
    const text = percent.toFixed(digits);
    if (Number(text) < 100) return text;
  }
  return '99.999';
}

export { formatSpeed };

/**
 * Reading under the composer: turns, cumulative tokens, cache hit and
 * the active model's recent main-request output speed. It reads the same
 * stats as the token usage panel, with the same definitions, and falls back to
 * the latest active main model or session totals when no active-model samples
 * exist.
 */
export function ComposerUsageStats({
  sessionId,
  loadStats,
  refreshSignal,
  running,
  currentModel,
  active = true,
  onOpen,
}: ComposerUsageStatsProps) {
  const { t } = useI18n();
  const descriptionId = useId();
  const [status, setStatus] = useState<SessionUsageStatsSnapshot | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const loadStatsRef = useRef(loadStats);
  loadStatsRef.current = loadStats;
  const activeRef = useRef(active);
  activeRef.current = active;
  const inFlightRef = useRef<symbol | undefined>(undefined);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const pendingRef = useRef(false);
  const lastStartRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);

  const refresh = useCallback(() => {
    const id = sessionIdRef.current;
    const load = loadStatsRef.current;
    if (!id || !load || !activeRef.current) return;
    // A hidden page reads nothing; becoming visible reads once.
    if (document.visibilityState !== 'visible') return;
    if (inFlightRef.current) {
      pendingRef.current = true;
      return;
    }
    const wait = lastStartRef.current + MIN_REFRESH_GAP_MS - Date.now();
    if (wait > 0) {
      if (timerRef.current === undefined) {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = undefined;
          refresh();
        }, wait);
      }
      return;
    }
    const request = Symbol();
    const abort = new AbortController();
    inFlightRef.current = request;
    abortRef.current = abort;
    lastStartRef.current = Date.now();
    Promise.resolve()
      .then(() => load(id, abort.signal))
      .then((snapshot) => {
        if (
          abort.signal.aborted ||
          inFlightRef.current !== request ||
          sessionIdRef.current !== id ||
          snapshot.sessionId !== id
        )
          return;
        setStatus(snapshot);
      })
      // A background reading keeps its last value; the panel reports errors.
      .catch(() => undefined)
      .finally(() => {
        if (inFlightRef.current !== request) return;
        inFlightRef.current = undefined;
        abortRef.current = undefined;
        if (pendingRef.current && activeRef.current) {
          pendingRef.current = false;
          refresh();
        }
      });
  }, []);

  // Declared before the refresh effect so a new session starts empty and
  // reads at once.
  useEffect(() => {
    setStatus(null);
    lastStartRef.current = 0;
    return () => {
      abortRef.current?.abort();
      abortRef.current = undefined;
      inFlightRef.current = undefined;
      pendingRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, [sessionId]);

  useEffect(() => {
    if (!active) {
      abortRef.current?.abort();
      abortRef.current = undefined;
      inFlightRef.current = undefined;
      pendingRef.current = false;
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      return;
    }
    refresh();
  }, [sessionId, refreshSignal, running, active, refresh]);

  useEffect(() => {
    if (!running || !active) return undefined;
    const interval = window.setInterval(refresh, RUNNING_POLL_MS);
    return () => window.clearInterval(interval);
  }, [running, active, refresh]);

  useEffect(() => {
    if (!active) return undefined;
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [active, refresh]);

  if (!status || status.sessionId !== sessionId) return null;
  const totals = summarizeSessionUsage(status);
  if (totals.total <= 0) return null;

  const speedReading = resolvePrimaryOutputSpeed(status, totals, currentModel);
  const speed = speedReading?.speed;
  const speedText =
    speed !== undefined
      ? t('tokenUsage.tokensPerSecond', { rate: formatSpeed(speed) })
      : undefined;
  const turnsText =
    status.promptCount > 0
      ? t('tokenUsage.bar.turns', { count: status.promptCount })
      : undefined;
  const cacheHitUnknown =
    status.cacheHitUnknown === true ||
    (totals.hasUnknownCacheBucket &&
      (totals.cachedKnownPrompt === 0 ||
        totals.cachedKnownPrompt < totals.prompt));
  const cachePercent = cacheHitUnknown
    ? undefined
    : formatCacheHitPercent(totals.cached, totals.prompt);
  const cacheText =
    cachePercent !== undefined
      ? t('tokenUsage.bar.cacheHit', { percent: cachePercent })
      : undefined;
  const tokenUnit = t('tokenUsage.bar.tokenUnit');
  const tokensText = t('tokenUsage.bar.tokens', {
    count: formatCompact(totals.total),
    unit: tokenUnit,
  });

  const speedLabel =
    formatOutputSpeedTooltip(speedReading, formatSpeed, t) ??
    (speedText &&
      t(
        speedReading?.legacy
          ? 'tokenUsage.bar.speedSessionAvgGeneration'
          : 'tokenUsage.bar.speedSessionAvg',
        { speed: speedText },
      ));
  const reading = [turnsText, tokensText, cacheText, speedText]
    .filter(Boolean)
    .join(' · ');
  const speedSource = formatOutputSpeedSource(speedReading, t);
  const accessibleLabel = [reading, speedSource, t('tokenUsage.open')]
    .filter(Boolean)
    .join('. ');
  const detailVars = {
    total: formatCompact(totals.total),
    input: formatCompact(totals.prompt),
    cached: formatCompact(totals.cached),
    output: formatCompact(totals.output),
  };
  const tokenDetail = t(
    cacheHitUnknown
      ? 'tokenUsage.tokenCompositionNoCache'
      : 'tokenUsage.bar.detailTokens',
    detailVars,
  );
  const description = t(
    cacheHitUnknown
      ? 'tokenUsage.tokenCompositionNoCache'
      : 'tokenUsage.bar.detailBreakdown',
    detailVars,
  );
  const title = [
    [turnsText, cacheText].filter(Boolean).join(' · '),
    tokenDetail,
    speedLabel,
  ]
    .filter(Boolean)
    .join('\n');

  return (
    <div className={styles.bar} data-web-shell-composer-usage>
      <button
        type="button"
        className={styles.reading}
        onClick={onOpen}
        disabled={!onOpen}
        aria-label={accessibleLabel}
        aria-describedby={descriptionId}
        title={title}
      >
        <span className={styles.primary}>
          {[turnsText, tokensText].filter(Boolean).join(' · ')}
        </span>
        <span className={styles.compact} dir="ltr" aria-hidden="true">
          {turnsText && `#${status.promptCount} · `}
          {formatCompact(totals.total)}
          <span className={styles.unit}> {tokenUnit}</span>
        </span>
        {cacheText && <span className={styles.cache}> · {cacheText}</span>}
        {speedText && <span className={styles.speed}> · {speedText}</span>}
      </button>
      <span id={descriptionId} className="sr-only">
        {description}
      </span>
    </div>
  );
}
