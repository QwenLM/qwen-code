/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { DatabaseIcon, GaugeIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { setBoundedMapEntry } from '../utils/bounded-map';
import {
  formatCompact,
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
  /**
   * False while this view is not live (hidden by a keep-alive host, or the
   * session connection is reconnecting); cached readings still paint but all
   * refreshes/polling stop.
   */
  active?: boolean;
  /** Opens the full token usage or diagnostics statistics panel. */
  onOpen?: () => void;
}

type LoadStats = NonNullable<ComposerUsageStatsProps['loadStats']>;

const MAX_CACHED_SESSIONS = 16;
/**
 * Last reading per loader and session. A remount or a switch back paints it
 * immediately while the fresh stats are read, so the bar never collapses
 * during a refresh; new data replaces it only once it arrives.
 */
interface CachedReading {
  reading: SessionUsageStatsSnapshot;
  model: string | undefined;
}

const lastReadings = new WeakMap<LoadStats, Map<string, CachedReading>>();

function readCachedEntry(
  loadStats: LoadStats | undefined,
  sessionId: string | undefined,
): CachedReading | undefined {
  if (!loadStats || !sessionId) return undefined;
  const entry = lastReadings.get(loadStats)?.get(sessionId);
  return entry?.reading.sessionId === sessionId ? entry : undefined;
}

function cacheReading(
  loadStats: LoadStats | undefined,
  reading: SessionUsageStatsSnapshot,
  model: string | undefined,
): void {
  if (!loadStats) return;
  let bySession = lastReadings.get(loadStats);
  if (!bySession) {
    bySession = new Map();
    lastReadings.set(loadStats, bySession);
  }
  // A missing model (for example before the connection reports it) must not
  // erase a model already known for this session.
  const knownModel = model ?? bySession.get(reading.sessionId)?.model;
  setBoundedMapEntry(
    bySession,
    reading.sessionId,
    { reading, model: knownModel },
    MAX_CACHED_SESSIONS,
  );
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
 * Reading under the composer: turns and the active model's recent main-request
 * output speed, then session token totals and cache hit. It reads the same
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
  const [status, setStatus] = useState<SessionUsageStatsSnapshot | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const loadStatsRef = useRef(loadStats);
  loadStatsRef.current = loadStats;
  // A same-workspace session switch keeps the outgoing composer model until
  // the target session's config lands, so a model that did not change with
  // the session is not attributed to the new session.
  const ownershipRef = useRef({
    sessionId,
    propModel: currentModel,
    model: currentModel,
  });
  const ownership = ownershipRef.current;
  if (ownership.sessionId !== sessionId) {
    const changedWithSession = ownership.propModel !== currentModel;
    ownership.sessionId = sessionId;
    ownership.propModel = currentModel;
    ownership.model = changedWithSession ? currentModel : undefined;
  } else if (ownership.propModel !== currentModel) {
    ownership.propModel = currentModel;
    ownership.model = currentModel;
  }
  const ownedModel = ownership.model;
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

  // Declared before the refresh effect so a new session reads at once; the
  // previous session's live snapshot must not be read as this one's.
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

  const live = status?.sessionId === sessionId ? status : undefined;
  const cachedEntry = readCachedEntry(loadStats, sessionId);
  // One displayed entry: the live snapshot uses the model owned by this
  // session, or the recorded one until the composer reports it, and a cached
  // snapshot keeps the model it was recorded with, never the outgoing one.
  const displayedEntry: CachedReading | undefined = live
    ? { reading: live, model: ownedModel ?? cachedEntry?.model }
    : cachedEntry;

  // Single cache write path: both a fresh snapshot and a composer model
  // change keep the cached entry in step with the live render.
  useEffect(() => {
    if (!live) return;
    cacheReading(loadStats, live, ownedModel ?? cachedEntry?.model);
  }, [live, ownedModel, cachedEntry?.model, loadStats]);

  const displayed = displayedEntry?.reading;
  if (!displayed || displayed.sessionId !== sessionId) return null;
  const totals = summarizeSessionUsage(displayed);
  if (totals.total <= 0) return null;

  const speedReading = resolvePrimaryOutputSpeed(
    displayed,
    totals,
    displayedEntry?.model,
  );
  const speed = speedReading?.speed;
  const speedText =
    speed !== undefined
      ? t('tokenUsage.tokensPerSecond', { rate: formatSpeed(speed) })
      : undefined;
  const turnsText =
    displayed.promptCount > 0
      ? t('tokenUsage.bar.turns', { count: displayed.promptCount })
      : undefined;
  const cacheHitUnknown =
    displayed.cacheHitUnknown === true ||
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
  const tokensText = t('tokenUsage.bar.tokens', {
    count: formatCompact(totals.total),
  });

  const activity = [turnsText, speedText].filter(
    (part): part is string => !!part,
  );
  const usage = [tokensText, cacheText].filter(
    (part): part is string => !!part,
  );
  const reading = [...activity, ...usage].join(' · ');
  const speedTooltip = formatOutputSpeedTooltip(speedReading, formatSpeed, t);
  const tokenDetail = cacheHitUnknown
    ? undefined
    : t('tokenUsage.bar.detailTokens', {
        total: formatCompact(totals.total),
        input: formatCompact(totals.prompt),
        cached: formatCompact(totals.cached),
        output: formatCompact(totals.output),
      });
  const titleParts = [speedTooltip, tokenDetail].filter(
    (part): part is string => Boolean(part),
  );
  const title = titleParts.length > 0 ? titleParts.join('\n') : undefined;

  return (
    <div className={styles.bar} data-web-shell-composer-usage>
      <button
        type="button"
        className={styles.reading}
        onClick={onOpen}
        disabled={!onOpen}
        aria-label={
          speedTooltip
            ? `${reading}. ${speedTooltip}. ${t('tokenUsage.open')}`
            : `${reading}. ${t('tokenUsage.open')}`
        }
        title={title}
      >
        {activity.length > 0 && (
          <span className={styles.group} data-stat="activity">
            <GaugeIcon
              className={styles.icon}
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <Segments parts={activity} />
          </span>
        )}
        {activity.length > 0 && <span aria-hidden="true"> · </span>}
        <span className={styles.group} data-stat="usage">
          <DatabaseIcon
            className={styles.icon}
            strokeWidth={1.5}
            aria-hidden="true"
          />
          <Segments parts={usage} />
        </span>
      </button>
    </div>
  );
}

function Segments({ parts }: { parts: string[] }) {
  return (
    <span className={styles.text}>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 && (
            <span className={styles.separator} aria-hidden="true">
              ·
            </span>
          )}
          {part}
        </span>
      ))}
    </span>
  );
}
