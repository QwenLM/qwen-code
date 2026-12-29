/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type {
  DaemonInboxAgentMode,
  DaemonInboxLearningClient,
  DaemonInboxObservation,
  DaemonInboxObservationModelSummary,
  DaemonInboxObservationPage,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { errorStatus } from './inbox-error-status';

const PAGE_LIMIT = 25;
const row = 'flex min-w-0 flex-wrap items-center gap-1.5';
const metricCard =
  'min-w-0 rounded-md border bg-muted/30 px-2.5 py-2 space-y-0.5';

function formatCount(value: number, language: string): string {
  try {
    return value.toLocaleString(language);
  } catch {
    return value.toLocaleString('en');
  }
}

function formatTimestamp(ms: number, language: string): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  try {
    return date.toLocaleString(language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return date.toISOString();
  }
}

function formatIsoTimestamp(ms: number): string | undefined {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function formatModelPair(
  configured: string | undefined,
  response: string | undefined,
  unreported: string,
): string {
  if (configured && response) {
    return configured === response ? configured : `${configured} → ${response}`;
  }
  return configured ?? response ?? unreported;
}

function modelRowKey(entry: DaemonInboxObservationModelSummary): string {
  return `${entry.configuredModel ?? ''}\u0000${entry.responseModel ?? ''}`;
}

export function InboxObservationsPanel({
  learning,
  workspaceId,
  learningEnabled,
  effectiveMode,
  settingsRevision = 0,
  refreshToken = 0,
}: {
  learning: DaemonInboxLearningClient;
  workspaceId?: string;
  learningEnabled: boolean;
  effectiveMode: DaemonInboxAgentMode;
  settingsRevision?: number;
  refreshToken?: number;
}) {
  const { t, language } = useI18n();
  const headingId = useId();
  const fmtCount = (value: number) => formatCount(value, language);
  const label = (key: string) => t(`eventInbox.learning.${key}`);
  const actionLabel = (action: string) => {
    const key = `eventInbox.learning.obsAction_${action}`;
    const translated = t(key);
    return translated === key ? action : translated;
  };
  const signalLabel = (signal: string) => {
    const key = `eventInbox.preference.signal.${signal}`;
    const translated = t(key);
    return translated === key ? signal : translated;
  };

  const active = learningEnabled && effectiveMode !== 'off';
  const [page, setPage] = useState<DaemonInboxObservationPage | null>(null);
  const [status, setStatus] = useState<
    'idle' | 'loading' | 'ready' | 'unsupported' | 'forbidden' | 'error'
  >('idle');
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const controllerRef = useRef<AbortController | null>(null);

  const loadInitial = useCallback(async () => {
    controllerRef.current?.abort();
    if (!active) {
      setPage(null);
      setStatus('idle');
      setLoadingMore(false);
      setLoadMoreFailed(false);
      return;
    }
    if (typeof learning.listInboxObservations !== 'function') {
      setPage(null);
      setStatus('unsupported');
      setLoadingMore(false);
      setLoadMoreFailed(false);
      return;
    }
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setPage(null);
    setStatus('loading');
    setLoadingMore(false);
    setLoadMoreFailed(false);
    try {
      const next = await learning.listInboxObservations(
        {
          ...(workspaceId ? { workspaceId } : {}),
          limit: PAGE_LIMIT,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      setPage(next);
      setStatus('ready');
    } catch (error) {
      if (ctrl.signal.aborted) return;
      const code = errorStatus(error);
      if (code === 404) {
        setStatus('unsupported');
      } else if (code === 403) {
        setStatus('forbidden');
      } else {
        setStatus('error');
      }
    }
  }, [active, learning, workspaceId]);

  useEffect(() => {
    void loadInitial();
    return () => controllerRef.current?.abort();
  }, [loadInitial, settingsRevision, refreshToken]);

  async function handleLoadMore() {
    if (!page?.nextCursor || loadingMore || status !== 'ready') return;
    controllerRef.current?.abort();
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const next = await learning.listInboxObservations(
        {
          ...(workspaceId ? { workspaceId } : {}),
          cursor: page.nextCursor,
          limit: PAGE_LIMIT,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      if (next.summary.totalCount === 0) {
        setPage(next);
        return;
      }
      const seen = new Set(page.items.map((item) => item.id));
      const appended = next.items.filter((item) => !seen.has(item.id));
      const mergedItems = [...page.items, ...appended];
      if (
        next.snapshotId !== page.snapshotId ||
        next.summary.totalCount < page.summary.totalCount ||
        mergedItems.length > next.summary.totalCount
      ) {
        void loadInitial();
        return;
      }
      setPage({ ...next, items: mergedItems });
    } catch (error) {
      if (ctrl.signal.aborted) return;
      const code = errorStatus(error);
      if (code === 404) {
        setPage(null);
        setStatus('unsupported');
      } else if (code === 403) {
        setPage(null);
        setStatus('forbidden');
      } else if (code === 400 || code === 401 || code === 503) {
        // 400 invalidates cursor, 401 drops credentials, and 503 can indicate
        // failed cleanup after revocation: hide cached rows and retry from page 1.
        setPage(null);
        setStatus('error');
      } else {
        setLoadMoreFailed(true);
      }
    } finally {
      if (!ctrl.signal.aborted) setLoadingMore(false);
    }
  }

  function renderUsageLine(obs: DaemonInboxObservation) {
    if (!obs.usage) {
      return (
        <p className="text-[11px] text-muted-foreground">
          {label('obsNoUsage')}
        </p>
      );
    }
    const modelText = formatModelPair(
      obs.usage.configuredModel,
      obs.usage.responseModel,
      label('obsModelUnreported'),
    );
    const tokenParts: string[] = [];
    if (obs.usage.inputTokens !== undefined) {
      tokenParts.push(
        `${label('obsInputTokens')}: ${fmtCount(obs.usage.inputTokens)}`,
      );
    }
    if (obs.usage.outputTokens !== undefined) {
      tokenParts.push(
        `${label('obsOutputTokens')}: ${fmtCount(obs.usage.outputTokens)}`,
      );
    }
    if (obs.usage.cacheReadTokens !== undefined) {
      tokenParts.push(
        `${label('obsCacheRead')}: ${fmtCount(obs.usage.cacheReadTokens)}`,
      );
    }
    if (obs.usage.cacheCreationTokens !== undefined) {
      tokenParts.push(
        `${label('obsCacheCreation')}: ${fmtCount(obs.usage.cacheCreationTokens)}`,
      );
    }
    return (
      <div className={`${row} text-[11px] text-muted-foreground`}>
        <span className="break-all font-mono text-foreground">{modelText}</span>
        {tokenParts.map((part) => (
          <span key={part} className="tabular-nums">
            · {part}
          </span>
        ))}
      </div>
    );
  }

  const summary = page?.summary;
  const actionEntries = summary
    ? Object.entries(summary.byAction).filter(
        (entry): entry is [string, number] => entry[1] !== undefined,
      )
    : [];
  const signalEntries = summary
    ? Object.entries(summary.byPrSignal).filter(
        (entry): entry is [string, number] => entry[1] !== undefined,
      )
    : [];

  return (
    <section
      aria-labelledby={headingId}
      className="min-w-0 max-w-full space-y-2.5 rounded-md border p-3 text-xs [overflow-wrap:anywhere]"
      data-testid="inbox-observations-panel"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="font-semibold">
          {label('obsTitle')}
        </h3>
        {active && status !== 'unsupported' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={status === 'loading' || loadingMore}
            onClick={() => void loadInitial()}
          >
            {label('obsRefresh')}
          </Button>
        )}
      </div>

      {!learningEnabled ? (
        <p
          role="status"
          className="text-muted-foreground"
          data-testid="inbox-observations-disabled"
        >
          {label('obsDisabled')}
        </p>
      ) : effectiveMode === 'off' ? (
        <p
          role="status"
          className="text-muted-foreground"
          data-testid="inbox-observations-mode-off"
        >
          {label('obsModeOff')}
        </p>
      ) : status === 'unsupported' ? (
        <p
          role="status"
          className="text-muted-foreground"
          data-testid="inbox-observations-unsupported"
        >
          {label('obsUnsupported')}
        </p>
      ) : status === 'loading' ? (
        <p
          role="status"
          className="text-muted-foreground"
          data-testid="inbox-observations-loading"
        >
          {label('obsLoading')}
        </p>
      ) : status === 'forbidden' || status === 'error' ? (
        <div
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-destructive"
          data-testid="inbox-observations-error"
        >
          <span role="alert">
            {label(status === 'forbidden' ? 'obsForbidden' : 'obsFailed')}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void loadInitial()}
          >
            {label('obsRetry')}
          </Button>
        </div>
      ) : summary && summary.totalCount === 0 ? (
        <p
          className="text-muted-foreground"
          data-testid="inbox-observations-empty"
        >
          {label(workspaceId ? 'obsEmptyWorkspace' : 'obsEmptyAll')}
        </p>
      ) : summary && page ? (
        <div className="min-w-0 space-y-3">
          {/* Summary KPI cards */}
          <div
            className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2"
            data-testid="inbox-observations-summary"
          >
            <div className={metricCard}>
              <div className="text-[11px] text-muted-foreground">
                {label('obsTotalSuggestions')}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {fmtCount(summary.totalCount)}
              </div>
              <div className="text-[11px] text-muted-foreground tabular-nums">
                {label('obsWithUsage')}: {fmtCount(summary.withUsageCount)}
              </div>
            </div>
            <div className={metricCard}>
              <div className="text-[11px] text-muted-foreground">
                {label('obsInputTokens')}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {fmtCount(summary.tokens.inputTokens)}
              </div>
            </div>
            <div className={metricCard}>
              <div className="text-[11px] text-muted-foreground">
                {label('obsOutputTokens')}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {fmtCount(summary.tokens.outputTokens)}
              </div>
            </div>
            <div className={metricCard}>
              <div className="text-[11px] text-muted-foreground">
                {label('obsCacheRead')} / {label('obsCacheCreation')}
              </div>
              <div className="text-sm font-semibold tabular-nums">
                {fmtCount(summary.tokens.cacheReadTokens)} /{' '}
                {fmtCount(summary.tokens.cacheCreationTokens)}
              </div>
            </div>
          </div>

          <p className="text-[11px] text-muted-foreground">
            {label('obsTokenNote')}
          </p>

          {/* Action & PR signal breakdowns */}
          {(actionEntries.length > 0 || signalEntries.length > 0) && (
            <div className="min-w-0 space-y-2">
              {actionEntries.length > 0 && (
                <div className="min-w-0 space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {label('obsByAction')}
                  </div>
                  <div className={row}>
                    {actionEntries.map(([action, count]) => (
                      <Badge
                        key={action}
                        variant="secondary"
                        className="tabular-nums"
                      >
                        {actionLabel(action)} · {fmtCount(count)}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
              {signalEntries.length > 0 && (
                <div className="min-w-0 space-y-1">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {label('obsBySignal')}
                  </div>
                  <div className={row}>
                    {signalEntries.map(([sig, count]) => (
                      <Badge
                        key={sig}
                        variant="outline"
                        className="tabular-nums"
                      >
                        {signalLabel(sig)} · {fmtCount(count)}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Per-model breakdown */}
          {summary.byModel.length > 0 && (
            <div
              className="min-w-0 space-y-1.5"
              data-testid="inbox-observations-models"
            >
              <h4 className="font-medium text-muted-foreground">
                {label('obsByModel')}
              </h4>
              <ul className="min-w-0 space-y-1.5">
                {summary.byModel.map((entry) => (
                  <li
                    key={modelRowKey(entry)}
                    className="min-w-0 space-y-1 rounded border bg-background p-2 text-[11px]"
                  >
                    <div className={row}>
                      <span className="break-all font-mono font-medium">
                        {formatModelPair(
                          entry.configuredModel,
                          entry.responseModel,
                          label('obsModelUnreported'),
                        )}
                      </span>
                      <Badge variant="outline" className="tabular-nums">
                        {label('obsCalls')}: {fmtCount(entry.callCount)}
                      </Badge>
                    </div>
                    <div className={`${row} text-muted-foreground`}>
                      <span>
                        {label('obsConfiguredModel')}:{' '}
                        <span className="break-all font-mono">
                          {entry.configuredModel ?? label('obsModelUnreported')}
                        </span>
                      </span>
                      <span>·</span>
                      <span>
                        {label('obsResponseModel')}:{' '}
                        <span className="break-all font-mono">
                          {entry.responseModel ?? label('obsModelUnreported')}
                        </span>
                      </span>
                    </div>
                    <div
                      className={`${row} text-muted-foreground tabular-nums`}
                    >
                      <span>
                        {label('obsInputTokens')}: {fmtCount(entry.inputTokens)}
                      </span>
                      <span>·</span>
                      <span>
                        {label('obsOutputTokens')}:{' '}
                        {fmtCount(entry.outputTokens)}
                      </span>
                      <span>·</span>
                      <span>
                        {label('obsCacheRead')}:{' '}
                        {fmtCount(entry.cacheReadTokens)}
                      </span>
                      <span>·</span>
                      <span>
                        {label('obsCacheCreation')}:{' '}
                        {fmtCount(entry.cacheCreationTokens)}
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Recent observation entries */}
          <div
            className="min-w-0 space-y-1.5"
            data-testid="inbox-observations-list"
          >
            <h4 className="font-medium text-muted-foreground tabular-nums">
              {label('obsRecentTitle')} ({fmtCount(page.items.length)} /{' '}
              {fmtCount(summary.totalCount)})
            </h4>
            <ul className="min-w-0 space-y-1.5">
              {page.items.map((obs) => (
                <li
                  key={obs.id}
                  className="min-w-0 space-y-1 rounded border bg-background p-2 text-[11px]"
                  data-testid={`inbox-observation-item-${obs.id}`}
                >
                  <div className={row}>
                    <Badge variant="secondary">{actionLabel(obs.action)}</Badge>
                    {obs.playbookId && (
                      <Badge variant="outline" className="font-mono">
                        {obs.playbookId}
                      </Badge>
                    )}
                    <span className="break-all font-mono">
                      {obs.workspaceId}
                    </span>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      {obs.caseId.slice(0, 8)}#r{obs.caseRevision}
                    </span>
                    <time
                      className="text-muted-foreground tabular-nums"
                      dateTime={formatIsoTimestamp(obs.recordedAt)}
                    >
                      {formatTimestamp(obs.recordedAt, language)}
                    </time>
                  </div>
                  {obs.prSignals.length > 0 && (
                    <div className={row}>
                      {obs.prSignals.map((sig) => (
                        <Badge key={sig} variant="outline">
                          {signalLabel(sig)}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {renderUsageLine(obs)}
                </li>
              ))}
            </ul>

            {loadMoreFailed && (
              <p role="alert" className="text-destructive">
                {label('obsFailed')}
              </p>
            )}

            {page.nextCursor && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
              >
                {loadingMore ? label('obsLoading') : label('obsLoadMore')}
              </Button>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
