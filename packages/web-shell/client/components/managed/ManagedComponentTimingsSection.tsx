/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { InfoIcon, RefreshCwIcon, TriangleAlertIcon } from 'lucide-react';
import { UsageSection } from '../artifacts/UsageSection';
import {
  MANAGED_COMPONENT_TIMINGS_IDENTITY_MISMATCH,
  ManagedComponentTimingsIdentityError,
  createManagedComponentTimingsReader,
  validateManagedComponentTimingsSnapshot,
  type ManagedComponentTimingsClientOptions,
} from './managed-component-timings-client';
import { useManagedComponentTimingsText } from './managed-component-timings-messages';
import type {
  ManagedComponentTimingGroup,
  ManagedComponentTimingsReader,
  ManagedComponentTimingsSnapshot,
} from './managed-component-timings-types';
import {
  ManagedTurnTraceList,
  formatComponentTimingMs,
} from './ManagedTurnTraceList';
import styles from './ManagedComponentTimingsSection.module.css';

const DEFAULT_POLL_INTERVAL_MS = 5_000;

export interface ManagedComponentTimingsSectionProps {
  /** Renders and queries only when true (aligned with capabilities.componentTimings === true). */
  enabled: boolean;
  sessionId: string;
  clientId?: string;
  /** Custom reader callback (e.g. wired through provider.diagnostics). */
  reader?: ManagedComponentTimingsReader;
  /** Standalone HTTP client options when no custom reader is supplied. */
  clientOptions?: ManagedComponentTimingsClientOptions;
  /** False while a keep-alive host hides the parent tab; pauses polling. */
  active?: boolean;
  /** Polling interval while expanded and active; set 0 to disable background polling. */
  pollIntervalMs?: number;
  /** Optional clipboard writer override passed to ManagedTurnTraceList. */
  copyText?: (text: string) => Promise<void>;
}

type LoadState =
  | {
      owner: object;
      kind: 'loading';
      snapshot?: ManagedComponentTimingsSnapshot;
    }
  | { owner: object; kind: 'ready'; snapshot: ManagedComponentTimingsSnapshot }
  | { owner: object; kind: 'unavailable' }
  | {
      owner: object;
      kind: 'error';
      message: string | null;
      snapshot?: ManagedComponentTimingsSnapshot;
    };

function isIdentityMismatch(error: unknown): boolean {
  return (
    error instanceof ManagedComponentTimingsIdentityError ||
    (error instanceof Error &&
      error.message === MANAGED_COMPONENT_TIMINGS_IDENTITY_MISMATCH)
  );
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function formatTimestamp(ts: number | null): string {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return '—';
  return new Date(ts).toLocaleTimeString();
}

function outcomeTone(outcome: string): 'ok' | 'running' | 'error' | 'neutral' {
  const normalized = outcome.trim().toLowerCase();
  if (
    normalized === 'ok' ||
    normalized === 'success' ||
    normalized === 'completed'
  ) {
    return 'ok';
  }
  if (
    normalized === 'error' ||
    normalized === 'failed' ||
    normalized === 'timeout'
  ) {
    return 'error';
  }
  return 'neutral';
}

function sortGroupsByDuration(
  groups: readonly ManagedComponentTimingGroup[],
): ManagedComponentTimingGroup[] {
  return [...groups].sort((left, right) => right.totalMs - left.totalMs);
}

function ComponentTimingsContent({
  sessionId,
  clientId,
  reader,
  active,
  pollIntervalMs,
  copyText,
  onSnapshot,
}: {
  sessionId: string;
  clientId?: string;
  reader?: ManagedComponentTimingsReader;
  active: boolean;
  pollIntervalMs: number;
  copyText?: (text: string) => Promise<void>;
  onSnapshot: (snapshot: ManagedComponentTimingsSnapshot | null) => void;
}) {
  const { t, groupLabel, phaseLabel } = useManagedComponentTimingsText();
  const owner = useMemo(
    () => ({ sessionId, clientId, reader }),
    [sessionId, clientId, reader],
  );
  const [state, setState] = useState<LoadState>();
  const [refreshTick, setRefreshTick] = useState(0);

  const current = state?.owner === owner ? state : undefined;

  useEffect(() => {
    if (!reader) {
      setState({ owner, kind: 'unavailable' });
      onSnapshot(null);
      return;
    }

    const abort = new AbortController();
    let inFlight = false;
    let pollingPaused = false;

    const load = async (manual = false) => {
      if (abort.signal.aborted || inFlight || (!manual && pollingPaused)) {
        return;
      }
      if (manual) pollingPaused = false;
      inFlight = true;
      setState((previous) => ({
        owner,
        kind: 'loading',
        snapshot:
          previous?.owner === owner &&
          (previous.kind === 'ready' ||
            previous.kind === 'loading' ||
            previous.kind === 'error')
            ? previous.snapshot
            : undefined,
      }));
      try {
        const raw = await reader(sessionId, {
          clientId,
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        const validated = validateManagedComponentTimingsSnapshot(
          raw,
          sessionId,
        );
        setState({ owner, kind: 'ready', snapshot: validated });
        onSnapshot(validated);
      } catch (error) {
        if (abort.signal.aborted || isAbortError(error)) return;
        if (isIdentityMismatch(error)) {
          pollingPaused = true;
          setState({ owner, kind: 'unavailable' });
          onSnapshot(null);
          return;
        }
        pollingPaused = true;
        setState((previous) => ({
          owner,
          kind: 'error',
          message:
            error instanceof Error && error.message ? error.message : null,
          snapshot:
            previous?.owner === owner &&
            (previous.kind === 'ready' ||
              previous.kind === 'loading' ||
              previous.kind === 'error')
              ? previous.snapshot
              : undefined,
        }));
      } finally {
        inFlight = false;
      }
    };

    if (!active) {
      return () => {
        abort.abort();
      };
    }

    void load(true);
    const intervalId =
      pollIntervalMs > 0
        ? window.setInterval(() => {
            if (document.visibilityState === 'visible') {
              void load(false);
            }
          }, pollIntervalMs)
        : undefined;

    return () => {
      abort.abort();
      if (intervalId !== undefined) {
        window.clearInterval(intervalId);
      }
    };
  }, [
    owner,
    reader,
    sessionId,
    clientId,
    active,
    pollIntervalMs,
    refreshTick,
    onSnapshot,
  ]);

  const handleRefresh = useCallback(() => {
    setRefreshTick((tick) => tick + 1);
  }, []);

  const isLoading = !current || current.kind === 'loading';
  const snapshot =
    current?.kind === 'ready' ||
    current?.kind === 'loading' ||
    current?.kind === 'error'
      ? current.snapshot
      : undefined;
  const errorMessage =
    current?.kind === 'error' ? (current.message ?? t('loadFailed')) : null;

  if (current?.kind === 'unavailable') {
    return (
      <div className={styles.body} data-testid="component-timings-unavailable">
        <p className={styles.statusMessage}>{t('unavailable')}</p>
      </div>
    );
  }

  if (errorMessage !== null && !snapshot) {
    return (
      <div className={styles.body}>
        <div className={styles.errorBox} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={styles.retryButton}
            onClick={handleRefresh}
          >
            {t('retry')}
          </button>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className={styles.body}>
        <p className={styles.statusMessage} role="status">
          {t('loading')}
        </p>
      </div>
    );
  }

  const orderedGroups = sortGroupsByDuration(snapshot.groups);

  return (
    <div
      className={styles.body}
      data-testid="component-timings-body"
      aria-busy={isLoading}
    >
      {errorMessage !== null && (
        <div className={styles.errorBox} role="alert">
          <span>{errorMessage}</span>
          <button
            type="button"
            className={styles.retryButton}
            onClick={handleRefresh}
          >
            {t('retry')}
          </button>
        </div>
      )}
      <div className={styles.toolbar}>
        <div className={styles.metaRow}>
          <span className={styles.scopeTag}>{t('scopeBadge')}</span>
          {snapshot.capturedSince !== null && (
            <span>
              {t('capturedSince')}: {formatTimestamp(snapshot.capturedSince)}
            </span>
          )}
          {snapshot.updatedAt !== null && (
            <span>
              {t('updatedAt')}: {formatTimestamp(snapshot.updatedAt)}
            </span>
          )}
        </div>
        <button
          type="button"
          className={styles.refreshButton}
          disabled={isLoading}
          onClick={handleRefresh}
        >
          <RefreshCwIcon size={12} aria-hidden="true" />
          <span>{t('refresh')}</span>
        </button>
      </div>

      <p className={styles.notice} data-testid="component-timings-scope-notice">
        <InfoIcon size={14} className={styles.noticeIcon} aria-hidden="true" />
        <span>{t('overlapAndScopeNotice')}</span>
      </p>

      {snapshot.truncated && (
        <p
          role="status"
          className={`${styles.notice} ${styles.warningNotice}`}
          data-testid="component-timings-truncated"
        >
          <TriangleAlertIcon
            size={14}
            className={styles.noticeIcon}
            aria-hidden="true"
          />
          <span>{t('truncatedNotice')}</span>
        </p>
      )}

      {snapshot.availability === 'disabled' ? (
        <p className={styles.statusMessage}>{t('disabled')}</p>
      ) : snapshot.availability === 'not_recorded' ? (
        <p className={styles.statusMessage}>{t('notRecorded')}</p>
      ) : (
        <>
          <section className={styles.block} aria-label={t('groupsHeading')}>
            <h4 className={styles.blockHeading}>{t('groupsHeading')}</h4>
            {orderedGroups.length === 0 ? (
              <p className={styles.statusMessage}>{t('emptyGroups')}</p>
            ) : (
              <div className={styles.tableScroll}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">{t('colGroup')}</th>
                      <th scope="col" className={styles.numCell}>
                        {t('colCount')}
                      </th>
                      <th scope="col" className={styles.numCell}>
                        {t('colTotal')}
                      </th>
                      <th scope="col" className={styles.numCell}>
                        {t('colAvg')}
                      </th>
                      <th scope="col" className={styles.numCell}>
                        {t('colMax')}
                      </th>
                      <th scope="col" className={styles.numCell}>
                        {t('colErrors')}
                      </th>
                      <th scope="col">{t('colPhases')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {orderedGroups.map((group) => {
                      const avgMs =
                        group.count > 0 ? group.totalMs / group.count : 0;
                      const orderedPhases = [...group.phases].sort(
                        (a, b) => b.totalMs - a.totalMs,
                      );
                      return (
                        <tr
                          key={group.id}
                          data-testid={`component-timing-group-${group.id}`}
                        >
                          <td className={styles.groupName} title={group.id}>
                            {groupLabel(group.id)}
                          </td>
                          <td className={styles.numCell}>
                            {group.count.toLocaleString('en-US')}
                          </td>
                          <td className={styles.numCell}>
                            {formatComponentTimingMs(group.totalMs)}
                          </td>
                          <td className={styles.numCell}>
                            {formatComponentTimingMs(avgMs)}
                          </td>
                          <td className={styles.numCell}>
                            {formatComponentTimingMs(group.maxMs)}
                          </td>
                          <td
                            className={`${styles.numCell} ${group.errorCount > 0 ? styles.errorCount : ''}`}
                          >
                            {group.errorCount.toLocaleString('en-US')}
                          </td>
                          <td>
                            {orderedPhases.length > 0 ? (
                              <div className={styles.phaseList}>
                                {orderedPhases.map((phase) => (
                                  <span
                                    key={phase.key}
                                    className={styles.phaseChip}
                                    title={`${phase.key}: ${phase.count} · max ${formatComponentTimingMs(phase.maxMs)}`}
                                  >
                                    {phaseLabel(phase.key)}{' '}
                                    {formatComponentTimingMs(phase.totalMs)}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className={styles.mono}>—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className={styles.block} aria-label={t('slowCallsHeading')}>
            <h4 className={styles.blockHeading}>{t('slowCallsHeading')}</h4>
            {snapshot.slowCalls.length === 0 ? (
              <p className={styles.statusMessage}>{t('emptySlowCalls')}</p>
            ) : (
              <div className={styles.tableScroll}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th scope="col">{t('colSpan')}</th>
                      <th scope="col">{t('colGroup')}</th>
                      <th scope="col">{t('colRoute')}</th>
                      <th scope="col" className={styles.numCell}>
                        {t('colDuration')}
                      </th>
                      <th scope="col">{t('colOutcome')}</th>
                      <th scope="col">{t('colPhases')}</th>
                      <th scope="col">{t('colStartedAt')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {snapshot.slowCalls.map((call, index) => {
                      const phaseEntries = Object.entries(call.phasesMs).sort(
                        (a, b) => b[1] - a[1],
                      );
                      return (
                        <tr
                          key={`${call.spanName}:${call.startedAt}:${index}`}
                          data-testid={`component-slow-call-${index}`}
                        >
                          <td
                            className={`${styles.mono} ${styles.spanCell}`}
                            title={call.spanName}
                          >
                            {call.spanName}
                          </td>
                          <td>{groupLabel(call.groupId)}</td>
                          <td
                            className={`${styles.mono} ${styles.routeCell}`}
                            title={call.route ?? undefined}
                          >
                            {call.route ?? '—'}
                          </td>
                          <td className={styles.numCell}>
                            {formatComponentTimingMs(call.durationMs)}
                          </td>
                          <td>
                            <span
                              className={styles.outcomeBadge}
                              data-tone={outcomeTone(call.outcome)}
                            >
                              {call.outcome}
                            </span>
                          </td>
                          <td>
                            {phaseEntries.length > 0 ? (
                              <div className={styles.phaseList}>
                                {phaseEntries.map(([phaseKey, phaseMs]) => (
                                  <span
                                    key={phaseKey}
                                    className={styles.phaseChip}
                                    title={phaseKey}
                                  >
                                    {phaseLabel(phaseKey)}{' '}
                                    {formatComponentTimingMs(phaseMs)}
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <span className={styles.mono}>—</span>
                            )}
                          </td>
                          <td className={styles.mono}>
                            {formatTimestamp(
                              call.startedAt > 0 ? call.startedAt : null,
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <ManagedTurnTraceList
            turns={snapshot.recentTurns}
            copyText={copyText}
          />
        </>
      )}
    </div>
  );
}

function EnabledManagedComponentTimingsSection({
  sessionId,
  clientId,
  reader,
  clientOptions,
  active = true,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  copyText,
}: Omit<ManagedComponentTimingsSectionProps, 'enabled'>) {
  const { t } = useManagedComponentTimingsText();
  const [latestSnapshot, setLatestSnapshot] =
    useState<ManagedComponentTimingsSnapshot | null>(null);

  const clientBaseUrl = clientOptions?.baseUrl;
  const clientGetHeaders = clientOptions?.getHeaders;
  const clientCredentials = clientOptions?.credentials;
  const clientFetch = clientOptions?.fetch;

  const resolvedReader = useMemo<
    ManagedComponentTimingsReader | undefined
  >(() => {
    if (reader) return reader;
    if (clientBaseUrl !== undefined) {
      return createManagedComponentTimingsReader({
        baseUrl: clientBaseUrl,
        getHeaders: clientGetHeaders,
        credentials: clientCredentials,
        fetch: clientFetch,
      });
    }
    return undefined;
  }, [reader, clientBaseUrl, clientGetHeaders, clientCredentials, clientFetch]);

  const handleSnapshot = useCallback(
    (snapshot: ManagedComponentTimingsSnapshot | null) => {
      setLatestSnapshot(snapshot);
    },
    [],
  );

  const activeSummarySnapshot =
    latestSnapshot?.sessionId === sessionId ? latestSnapshot : null;

  const summary = useMemo(() => {
    if (!activeSummarySnapshot) return t('expandSummary');
    if (activeSummarySnapshot.availability === 'disabled') {
      return t('disabled');
    }
    if (activeSummarySnapshot.availability === 'not_recorded') {
      return t('notRecorded');
    }
    const totalCalls = activeSummarySnapshot.groups.reduce(
      (sum, group) => sum + group.count,
      0,
    );
    const totalErrors = activeSummarySnapshot.groups.reduce(
      (sum, group) => sum + group.errorCount,
      0,
    );
    const base = `${totalCalls.toLocaleString('en-US')} ${t('callsUnit')}`;
    return totalErrors > 0
      ? `${base} · ${totalErrors.toLocaleString('en-US')} ${t('errorsUnit')}`
      : base;
  }, [activeSummarySnapshot, t]);

  return (
    <UsageSection
      id="component-timings"
      title={t('sectionTitle')}
      summary={summary}
      defaultOpen={false}
      lazy
    >
      {(open) =>
        open ? (
          <ComponentTimingsContent
            sessionId={sessionId}
            clientId={clientId}
            reader={resolvedReader}
            active={active}
            pollIntervalMs={pollIntervalMs}
            copyText={copyText}
            onSnapshot={handleSnapshot}
          />
        ) : null
      }
    </UsageSection>
  );
}

/**
 * Collapsible, lazy-loaded Dogfooding section for Managed Agent cross-component
 * timings and turn traces. Renders nothing and issues zero network requests
 * unless `enabled === true` and the user opens the section.
 */
export function ManagedComponentTimingsSection(
  props: ManagedComponentTimingsSectionProps,
) {
  if (!props.enabled) return null;
  return <EnabledManagedComponentTimingsSection {...props} />;
}
