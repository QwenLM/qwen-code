/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from 'lucide-react';
import type {
  DaemonContextRequestsCaptureAction,
  DaemonSafeCompressionEvidenceRecord,
  DaemonSafeModelRequestSnapshot,
  DaemonSafeRequestEntry,
  DaemonSessionContextRequestsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatTokenCount } from '../../utils/formatTokenCount';
import { Button } from '../ui/button';
import {
  diffSafeRequests,
  filterRequestDiffItems,
  locateChangedItemIndices,
  type RequestDiffFilter,
  type RequestDiffItem,
} from './contextRequestDiff';
import styles from './ContextRequestInspector.module.css';

export interface ContextRequestInspectorProps {
  sessionId: string;
  getContextRequests?: () => Promise<DaemonSessionContextRequestsStatus>;
  setContextRequestsCapture?: (
    action: DaemonContextRequestsCaptureAction,
  ) => Promise<DaemonSessionContextRequestsStatus>;
}

type InspectorTab = 'sequence' | 'diff' | 'compression';

const EMPTY_REQUESTS: readonly DaemonSafeModelRequestSnapshot[] = [];
const EMPTY_COMPRESSIONS: readonly DaemonSafeCompressionEvidenceRecord[] = [];

function formatShortTime(ts: number): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatSignedDelta(delta: number): string {
  if (delta === 0) return '0';
  const abs = formatTokenCount(Math.abs(delta));
  return delta > 0 ? `+${abs}` : `-${abs}`;
}

function classifyUnavailableError(
  error: unknown,
): 'untrusted' | 'unavailable' | 'error' {
  const rec = error as {
    status?: unknown;
    code?: unknown;
    body?: unknown;
  };
  const body =
    rec?.body && typeof rec.body === 'object' && !Array.isArray(rec.body)
      ? (rec.body as Record<string, unknown>)
      : undefined;
  const code = body?.['code'] ?? rec?.code;
  const errorKind = body?.['errorKind'];
  if (
    rec?.status === 403 ||
    code === 'untrusted_workspace' ||
    errorKind === 'untrusted_workspace'
  ) {
    return 'untrusted';
  }
  if (
    rec?.status === 501 ||
    code === 'not_implemented' ||
    (rec?.status === 404 && code !== 'session_not_found')
  ) {
    return 'unavailable';
  }
  return 'error';
}

function EntryDetail({
  entry,
  t,
}: {
  entry: DaemonSafeRequestEntry;
  t: ReturnType<typeof useI18n>['t'];
}) {
  if (entry.visibility === 'safe_excerpt') {
    return (
      <>
        {entry.excerpt && <p className={styles.excerpt}>{entry.excerpt}</p>}
        <div className={styles.metaRow}>
          {entry.redacted && (
            <span className={styles.badge} data-tone="warn">
              {t('contextRequests.badgeRedacted')}
            </span>
          )}
          {entry.truncated && (
            <span className={styles.badge}>
              {t('contextRequests.badgeTruncated')}
            </span>
          )}
        </div>
      </>
    );
  }

  if (entry.kind === 'tool_declarations') {
    const names = (entry.toolNames ?? []).join(', ');
    return (
      <p className={styles.omittedDetail}>
        {t('contextRequests.toolDeclSummary', {
          count: entry.toolCount ?? entry.toolNames?.length ?? 0,
          names,
        })}
      </p>
    );
  }

  if (entry.kind === 'tool_call') {
    return (
      <p className={styles.omittedDetail}>
        {entry.toolName ? `${entry.toolName} · ` : ''}
        {t('contextRequests.toolCallKeys', {
          keys:
            entry.argKeys && entry.argKeys.length > 0
              ? entry.argKeys.join(', ')
              : '—',
        })}
        {' · '}
        {t('contextRequests.omitted.raw_tool_payload')}
      </p>
    );
  }

  if (entry.kind === 'tool_result') {
    return (
      <p className={styles.omittedDetail}>
        {entry.toolName ? `${entry.toolName} · ` : ''}
        {t('contextRequests.toolResultStatus', {
          status: entry.toolOutcome ?? 'unknown',
        })}
        {' · '}
        {t('contextRequests.omitted.raw_tool_payload')}
      </p>
    );
  }

  if (entry.kind === 'media_attachment') {
    return (
      <p className={styles.omittedDetail}>
        {t('contextRequests.mediaMime', { mime: entry.mimeType ?? 'unknown' })}
        {' · '}
        {t('contextRequests.omitted.binary_media')}
      </p>
    );
  }

  const reasonKey = `contextRequests.omitted.${entry.omittedReason ?? 'internal_instruction'}`;
  return <p className={styles.omittedDetail}>{t(reasonKey)}</p>;
}

export function ContextRequestInspector({
  sessionId,
  getContextRequests,
  setContextRequestsCapture,
}: ContextRequestInspectorProps) {
  const { t } = useI18n();
  const hasBackend =
    typeof getContextRequests === 'function' &&
    typeof setContextRequestsCapture === 'function';

  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [snapshot, setSnapshot] =
    useState<DaemonSessionContextRequestsStatus | null>(null);
  const [errorKind, setErrorKind] = useState<
    null | 'untrusted' | 'unavailable' | 'error'
  >(null);
  const [tab, setTab] = useState<InspectorTab>('sequence');
  const [selectedSeq, setSelectedSeq] = useState<number | null>(null);
  const [diffFromSeq, setDiffFromSeq] = useState<number | null>(null);
  const [diffToSeq, setDiffToSeq] = useState<number | null>(null);
  const [diffFilter, setDiffFilter] = useState<RequestDiffFilter>('all');
  const [activeChangeCursor, setActiveChangeCursor] = useState(0);

  const generationRef = useRef(0);
  const diffItemRefs = useRef<Map<string, HTMLLIElement>>(new Map());

  // Strict per-session reset: switching sessions drops all prior view state and invalidates in-flight fetches.
  useEffect(() => {
    generationRef.current += 1;
    setExpanded(false);
    setLoading(false);
    setMutating(false);
    setSnapshot(null);
    setErrorKind(null);
    setTab('sequence');
    setSelectedSeq(null);
    setDiffFromSeq(null);
    setDiffToSeq(null);
    setDiffFilter('all');
    setActiveChangeCursor(0);
  }, [sessionId, getContextRequests, setContextRequestsCapture]);

  const syncSelections = useCallback(
    (next: DaemonSessionContextRequestsStatus) => {
      const reqs = next.requests;
      if (reqs.length === 0) {
        setSelectedSeq(null);
        setDiffFromSeq(null);
        setDiffToSeq(null);
        return;
      }
      const seqSet = new Set(reqs.map((r) => r.seq));
      const latest = reqs[reqs.length - 1]!.seq;
      const prev = reqs.length >= 2 ? reqs[reqs.length - 2]!.seq : latest;
      setSelectedSeq((cur) => (cur !== null && seqSet.has(cur) ? cur : latest));
      setDiffToSeq((cur) => (cur !== null && seqSet.has(cur) ? cur : latest));
      setDiffFromSeq((cur) => (cur !== null && seqSet.has(cur) ? cur : prev));
    },
    [],
  );

  const loadSnapshot = useCallback(async () => {
    if (!getContextRequests) return;
    const gen = ++generationRef.current;
    setLoading(true);
    setErrorKind(null);
    try {
      const result = await getContextRequests();
      if (gen !== generationRef.current) return;
      if (result.sessionId.toLowerCase() !== sessionId.toLowerCase()) return;
      setSnapshot(result);
      syncSelections(result);
    } catch (err) {
      if (gen !== generationRef.current) return;
      setErrorKind(classifyUnavailableError(err));
    } finally {
      if (gen === generationRef.current) {
        setLoading(false);
      }
    }
  }, [getContextRequests, sessionId, syncSelections]);

  const handleToggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && hasBackend && snapshot === null && !loading) {
      void loadSnapshot();
    }
  };

  const handleCaptureAction = async (
    action: DaemonContextRequestsCaptureAction,
  ) => {
    if (!setContextRequestsCapture || mutating) return;
    const gen = ++generationRef.current;
    setMutating(true);
    setErrorKind(null);
    try {
      const result = await setContextRequestsCapture(action);
      if (gen !== generationRef.current) return;
      if (result.sessionId.toLowerCase() !== sessionId.toLowerCase()) return;
      setSnapshot(result);
      syncSelections(result);
    } catch (err) {
      if (gen !== generationRef.current) return;
      setErrorKind(classifyUnavailableError(err));
    } finally {
      if (gen === generationRef.current) {
        setMutating(false);
      }
    }
  };

  const requests = snapshot?.requests ?? EMPTY_REQUESTS;
  const compressions = snapshot?.compressions ?? EMPTY_COMPRESSIONS;

  const selectedRequest: DaemonSafeModelRequestSnapshot | undefined =
    useMemo(() => {
      if (requests.length === 0) return undefined;
      return (
        requests.find((r) => r.seq === selectedSeq) ??
        requests[requests.length - 1]
      );
    }, [requests, selectedSeq]);

  const diffResult = useMemo(() => {
    if (requests.length < 2) return null;
    const fromReq =
      requests.find((r) => r.seq === diffFromSeq) ??
      requests[requests.length - 2];
    const toReq =
      requests.find((r) => r.seq === diffToSeq) ??
      requests[requests.length - 1];
    if (!fromReq || !toReq) return null;
    return diffSafeRequests(fromReq, toReq);
  }, [requests, diffFromSeq, diffToSeq]);

  const visibleDiffItems = useMemo(
    () =>
      diffResult ? filterRequestDiffItems(diffResult.items, diffFilter) : [],
    [diffResult, diffFilter],
  );

  const changedIndices = useMemo(
    () => locateChangedItemIndices(visibleDiffItems),
    [visibleDiffItems],
  );

  useEffect(() => {
    setActiveChangeCursor(0);
  }, [diffFromSeq, diffToSeq, diffFilter]);

  const activeDiffKey =
    changedIndices.length > 0
      ? visibleDiffItems[
          changedIndices[activeChangeCursor % changedIndices.length]!
        ]?.key
      : undefined;

  const stepLocator = (delta: 1 | -1) => {
    if (changedIndices.length === 0) return;
    const nextCursor =
      (activeChangeCursor + delta + changedIndices.length) %
      changedIndices.length;
    setActiveChangeCursor(nextCursor);
    const targetItem = visibleDiffItems[changedIndices[nextCursor]!];
    if (targetItem) {
      const el = diffItemRefs.current.get(targetItem.key);
      el?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  };

  const openCompressionDiff = (record: DaemonSafeCompressionEvidenceRecord) => {
    if (
      record.evidenceStatus !== 'ready' ||
      record.beforeRequestSeq === null ||
      record.afterRequestSeq === null
    ) {
      return;
    }
    setDiffFromSeq(record.beforeRequestSeq);
    setDiffToSeq(record.afterRequestSeq);
    setDiffFilter('changed');
    setActiveChangeCursor(0);
    setTab('diff');
  };

  const statusText =
    !hasBackend ||
    errorKind === 'unavailable' ||
    errorKind === 'untrusted' ||
    snapshot?.available === false
      ? t('contextRequests.statusUnavailable')
      : snapshot === null
        ? null
        : snapshot.enabled
          ? t('contextRequests.statusCount', { count: requests.length })
          : t('contextRequests.statusOff');

  return (
    <section
      className={styles.section}
      data-web-shell-context-request-inspector
      aria-label={t('contextRequests.sectionTitle')}
    >
      <button
        type="button"
        className={styles.toggleHeader}
        aria-expanded={expanded}
        onClick={handleToggleExpand}
        data-testid="context-request-inspector-toggle"
      >
        <span className={styles.toggleTitle}>
          {expanded ? (
            <ChevronDownIcon size={14} aria-hidden="true" />
          ) : (
            <ChevronRightIcon size={14} aria-hidden="true" />
          )}
          <span>{t('contextRequests.sectionTitle')}</span>
        </span>
        {statusText !== null && (
          <span
            className={styles.statusPill}
            data-active={snapshot?.enabled ? 'true' : 'false'}
          >
            {statusText}
          </span>
        )}
      </button>

      {expanded && (
        <div className={styles.body}>
          {!hasBackend ||
          errorKind === 'unavailable' ||
          snapshot?.available === false ? (
            <p
              className={styles.notice}
              data-testid="context-requests-unavailable"
            >
              {t('contextRequests.unavailableBody')}
            </p>
          ) : errorKind === 'untrusted' ? (
            <p
              className={styles.notice}
              data-testid="context-requests-untrusted"
            >
              {t('contextRequests.untrustedBody')}
            </p>
          ) : errorKind === 'error' ? (
            <div className={styles.controlRow}>
              <p className={styles.notice} role="alert">
                {t('contextRequests.loadError')}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void loadSnapshot()}
                disabled={loading}
              >
                <RefreshCwIcon size={13} aria-hidden="true" />
                {t('contextRequests.refresh')}
              </Button>
            </div>
          ) : snapshot === null && loading ? (
            <p className={styles.notice} data-testid="context-requests-loading">
              {t('contextUsage.loading')}
            </p>
          ) : !snapshot?.enabled ? (
            <>
              <p
                className={styles.notice}
                data-testid="context-requests-opt-in"
              >
                {t('contextRequests.optInNotice')}
              </p>
              <div className={styles.controlGroup}>
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleCaptureAction('enable')}
                  disabled={mutating || loading}
                  data-testid="context-requests-enable-btn"
                >
                  {t('contextRequests.enableCapture')}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className={styles.controlRow}>
                <span className={styles.boundaryNote}>
                  {t('contextRequests.captureActiveSummary', {
                    count: requests.length,
                    max: snapshot.limits.maxRequests,
                  })}
                  {snapshot.truncated
                    ? ` · ${t('contextRequests.truncatedNote')}`
                    : ''}
                </span>
                <div className={styles.controlGroup}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void loadSnapshot()}
                    disabled={loading || mutating}
                    data-testid="context-requests-refresh-btn"
                  >
                    <RefreshCwIcon size={13} aria-hidden="true" />
                    {t('contextRequests.refresh')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCaptureAction('clear')}
                    disabled={
                      mutating ||
                      (requests.length === 0 && compressions.length === 0)
                    }
                    data-testid="context-requests-clear-btn"
                  >
                    {t('contextRequests.clearCaptured')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void handleCaptureAction('disable')}
                    disabled={mutating}
                    data-testid="context-requests-disable-btn"
                  >
                    {t('contextRequests.stopAndClear')}
                  </Button>
                </div>
              </div>

              <p className={styles.boundaryNote}>
                <ShieldAlertIcon
                  size={12}
                  aria-hidden="true"
                  style={{
                    display: 'inline',
                    verticalAlign: '-2px',
                    marginInlineEnd: 4,
                  }}
                />
                {t('contextRequests.boundaryNote')}
              </p>

              <div className={styles.tabBar} role="tablist">
                <button
                  type="button"
                  role="tab"
                  className={styles.tabBtn}
                  aria-selected={tab === 'sequence'}
                  onClick={() => setTab('sequence')}
                  data-testid="context-requests-tab-sequence"
                >
                  {t('contextRequests.tabSequence')}
                </button>
                <button
                  type="button"
                  role="tab"
                  className={styles.tabBtn}
                  aria-selected={tab === 'diff'}
                  onClick={() => setTab('diff')}
                  data-testid="context-requests-tab-diff"
                >
                  {t('contextRequests.tabDiff')}
                </button>
                <button
                  type="button"
                  role="tab"
                  className={styles.tabBtn}
                  aria-selected={tab === 'compression'}
                  onClick={() => setTab('compression')}
                  data-testid="context-requests-tab-compression"
                >
                  {t('contextRequests.tabCompression')}
                  {compressions.length > 0 ? ` (${compressions.length})` : ''}
                </button>
              </div>

              {tab === 'sequence' &&
                (requests.length === 0 || !selectedRequest ? (
                  <p
                    className={styles.notice}
                    data-testid="context-requests-empty"
                  >
                    {t('contextRequests.emptyAfterEnable')}
                  </p>
                ) : (
                  <>
                    <div className={styles.selectorRow}>
                      <select
                        className={styles.select}
                        aria-label={t('contextRequests.tabSequence')}
                        value={selectedRequest.seq}
                        onChange={(e) => setSelectedSeq(Number(e.target.value))}
                        data-testid="context-requests-seq-select"
                      >
                        {requests.map((r) => (
                          <option key={r.seq} value={r.seq}>
                            {t('contextRequests.requestOption', {
                              seq: r.seq,
                              time: formatShortTime(r.timestamp),
                              tokens:
                                r.reportedUsage?.promptTokens !== undefined
                                  ? formatTokenCount(
                                      r.reportedUsage.promptTokens,
                                    )
                                  : `~${formatTokenCount(r.estimatedTotalTokens)}`,
                            })}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className={styles.metaRow}>
                      <span>
                        {t('contextRequests.requestMetaModel', {
                          model: selectedRequest.model || '—',
                        })}
                      </span>
                      <span className={styles.badge}>
                        {t(
                          `contextRequests.outcome.${selectedRequest.outcome}`,
                        )}
                      </span>
                      {selectedRequest.reportedUsage?.promptTokens !==
                      undefined ? (
                        <span>
                          {t('contextRequests.requestMetaReported', {
                            prompt: formatTokenCount(
                              selectedRequest.reportedUsage.promptTokens,
                            ),
                          })}
                        </span>
                      ) : (
                        <span>
                          {t('contextRequests.requestMetaEstimated', {
                            tokens: formatTokenCount(
                              selectedRequest.estimatedTotalTokens,
                            ),
                          })}
                        </span>
                      )}
                      {selectedRequest.reportedUsage?.cachedTokens !==
                        undefined &&
                        selectedRequest.reportedUsage.cachedTokens > 0 && (
                          <span>
                            {t('contextRequests.requestMetaCached', {
                              cached: formatTokenCount(
                                selectedRequest.reportedUsage.cachedTokens,
                              ),
                            })}
                          </span>
                        )}
                      <span>
                        {t('contextRequests.requestMetaOmitted', {
                          count: selectedRequest.omittedEntryCount,
                        })}
                      </span>
                      {selectedRequest.redactedEntryCount > 0 && (
                        <span>
                          {t('contextRequests.requestMetaRedacted', {
                            count: selectedRequest.redactedEntryCount,
                          })}
                        </span>
                      )}
                    </div>

                    {selectedRequest.entriesTruncated && (
                      <p className={styles.boundaryNote}>
                        {t('contextRequests.entriesTruncated', {
                          shown: selectedRequest.entries.length,
                          total: selectedRequest.totalEntryCount,
                        })}
                      </p>
                    )}

                    <ol
                      className={styles.entryList}
                      data-testid="context-requests-entry-list"
                    >
                      {selectedRequest.entries.map((entry) => (
                        <li
                          key={`${selectedRequest.seq}:${entry.order}`}
                          className={styles.entryCard}
                          data-entry-kind={entry.kind}
                        >
                          <div className={styles.entryHeader}>
                            <div className={styles.entryHeaderLeft}>
                              <span className={styles.orderTag}>
                                #{entry.order}
                              </span>
                              <span className={styles.kindLabel}>
                                {t(`contextRequests.kind.${entry.kind}`)}
                              </span>
                            </div>
                            <span className={styles.orderTag}>
                              ~{formatTokenCount(entry.estimatedTokens)}
                            </span>
                          </div>
                          <EntryDetail entry={entry} t={t} />
                        </li>
                      ))}
                    </ol>
                  </>
                ))}

              {tab === 'diff' &&
                (!diffResult ? (
                  <p className={styles.notice}>
                    {t('contextRequests.diffNeedTwo')}
                  </p>
                ) : (
                  <>
                    <div className={styles.selectorRow}>
                      <label className={styles.selectorLabel}>
                        <span>{t('contextRequests.diffFrom')}</span>
                        <select
                          className={styles.select}
                          value={diffResult.baselineSeq}
                          onChange={(e) =>
                            setDiffFromSeq(Number(e.target.value))
                          }
                          data-testid="context-requests-diff-from"
                        >
                          {requests.map((r) => (
                            <option key={r.seq} value={r.seq}>
                              #{r.seq} · {formatShortTime(r.timestamp)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className={styles.selectorLabel}>
                        <span>{t('contextRequests.diffTo')}</span>
                        <select
                          className={styles.select}
                          value={diffResult.targetSeq}
                          onChange={(e) => setDiffToSeq(Number(e.target.value))}
                          data-testid="context-requests-diff-to"
                        >
                          {requests.map((r) => (
                            <option key={r.seq} value={r.seq}>
                              #{r.seq} · {formatShortTime(r.timestamp)}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div
                      className={styles.metaRow}
                      data-testid="context-requests-diff-summary"
                    >
                      <span className={styles.badge} data-tone="added">
                        {t('contextRequests.diffAdded', {
                          count: diffResult.summary.addedCount,
                        })}
                      </span>
                      <span className={styles.badge} data-tone="removed">
                        {t('contextRequests.diffRemoved', {
                          count: diffResult.summary.removedCount,
                        })}
                      </span>
                      {diffResult.summary.modifiedCount > 0 && (
                        <span className={styles.badge} data-tone="modified">
                          {t('contextRequests.diffModified', {
                            count: diffResult.summary.modifiedCount,
                          })}
                        </span>
                      )}
                      <span className={styles.badge}>
                        {t('contextRequests.diffUnchanged', {
                          count: diffResult.summary.unchangedCount,
                        })}
                      </span>
                      {diffResult.summary.promptTokensDelta !== null ? (
                        <span>
                          {t('contextRequests.diffPromptDelta', {
                            delta: formatSignedDelta(
                              diffResult.summary.promptTokensDelta,
                            ),
                          })}
                        </span>
                      ) : (
                        <span>
                          {t('contextRequests.diffEstimatedDelta', {
                            delta: formatSignedDelta(
                              diffResult.summary.estimatedTokensDelta,
                            ),
                          })}
                        </span>
                      )}
                    </div>

                    <div className={styles.controlRow}>
                      <div className={styles.controlGroup}>
                        {(['all', 'changed', 'added', 'removed'] as const).map(
                          (f) => (
                            <button
                              key={f}
                              type="button"
                              className={styles.filterBtn}
                              aria-pressed={diffFilter === f}
                              onClick={() => setDiffFilter(f)}
                              data-testid={`context-requests-filter-${f}`}
                            >
                              {t(
                                `contextRequests.filter${f[0]!.toUpperCase()}${f.slice(1)}`,
                              )}
                            </button>
                          ),
                        )}
                      </div>

                      <div className={styles.controlGroup}>
                        <button
                          type="button"
                          className={styles.locatorBtn}
                          onClick={() => stepLocator(-1)}
                          disabled={changedIndices.length === 0}
                          aria-label={t('contextRequests.locatePrev')}
                          data-testid="context-requests-locate-prev"
                        >
                          <ChevronLeftIcon size={13} aria-hidden="true" />
                        </button>
                        <span
                          className={styles.locatorPos}
                          data-testid="context-requests-locate-pos"
                        >
                          {t('contextRequests.locatePosition', {
                            current:
                              changedIndices.length > 0
                                ? (activeChangeCursor % changedIndices.length) +
                                  1
                                : 0,
                            total: changedIndices.length,
                          })}
                        </span>
                        <button
                          type="button"
                          className={styles.locatorBtn}
                          onClick={() => stepLocator(1)}
                          disabled={changedIndices.length === 0}
                          aria-label={t('contextRequests.locateNext')}
                          data-testid="context-requests-locate-next"
                        >
                          <ChevronRightIcon size={13} aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    {visibleDiffItems.length === 0 ? (
                      <p className={styles.notice}>
                        {t('contextRequests.noDiffMatches')}
                      </p>
                    ) : (
                      <ol
                        className={styles.entryList}
                        data-testid="context-requests-diff-list"
                      >
                        {visibleDiffItems.map((item: RequestDiffItem) => {
                          const displayEntry =
                            item.afterEntry ?? item.beforeEntry!;
                          const isActive = item.key === activeDiffKey;
                          return (
                            <li
                              key={item.key}
                              ref={(el) => {
                                if (el) diffItemRefs.current.set(item.key, el);
                                else diffItemRefs.current.delete(item.key);
                              }}
                              className={styles.entryCard}
                              data-change={item.change}
                              data-active-diff={isActive ? 'true' : 'false'}
                            >
                              <div className={styles.entryHeader}>
                                <div className={styles.entryHeaderLeft}>
                                  <span
                                    className={styles.badge}
                                    data-tone={
                                      item.change === 'unchanged'
                                        ? undefined
                                        : item.change
                                    }
                                  >
                                    {t(
                                      `contextRequests.changeBadge.${item.change}`,
                                    )}
                                  </span>
                                  <span className={styles.orderTag}>
                                    {item.beforeEntry && item.afterEntry
                                      ? `#${item.beforeEntry.order}→#${item.afterEntry.order}`
                                      : `#${displayEntry.order}`}
                                  </span>
                                  <span className={styles.kindLabel}>
                                    {t(
                                      `contextRequests.kind.${displayEntry.kind}`,
                                    )}
                                  </span>
                                </div>
                                <span className={styles.orderTag}>
                                  ~
                                  {formatTokenCount(
                                    displayEntry.estimatedTokens,
                                  )}
                                </span>
                              </div>
                              <EntryDetail entry={displayEntry} t={t} />
                            </li>
                          );
                        })}
                      </ol>
                    )}
                  </>
                ))}

              {tab === 'compression' &&
                (compressions.length === 0 ? (
                  <p className={styles.notice}>
                    {t('contextRequests.compressionEmpty')}
                  </p>
                ) : (
                  <div
                    className={styles.entryList}
                    data-testid="context-requests-compression-list"
                  >
                    {[...compressions].reverse().map((record) => (
                      <div
                        key={record.id}
                        className={styles.compressionCard}
                        data-evidence-status={record.evidenceStatus}
                      >
                        <div className={styles.entryHeader}>
                          <span className={styles.kindLabel}>
                            {t('contextRequests.compressionSummary', {
                              id: record.id,
                              before: `${record.originalTokenCountIsEstimated ? '~' : ''}${formatTokenCount(record.originalTokenCount)}`,
                              after: `${record.newTokenCountIsEstimated ? '~' : ''}${formatTokenCount(record.newTokenCount)}`,
                            })}
                          </span>
                          {record.triggerReason && (
                            <span className={styles.badge}>
                              {t(
                                `contextRequests.trigger.${record.triggerReason}`,
                              )}
                            </span>
                          )}
                        </div>
                        <p className={styles.omittedDetail}>
                          {t(
                            `contextRequests.compressionStatus.${record.evidenceStatus}`,
                            {
                              before: record.beforeRequestSeq ?? '?',
                              after: record.afterRequestSeq ?? '?',
                            },
                          )}
                        </p>
                        {record.evidenceStatus === 'ready' && (
                          <div className={styles.controlGroup}>
                            <Button
                              type="button"
                              size="sm"
                              onClick={() => openCompressionDiff(record)}
                              data-testid={`context-requests-compare-compression-${record.id}`}
                            >
                              {t('contextRequests.compressionCompareAction')}
                            </Button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ))}
            </>
          )}
        </div>
      )}
    </section>
  );
}
