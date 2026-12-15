/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, useRef, useMemo } from 'react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronLeftIcon,
} from 'lucide-react';
import type {
  DaemonContextRequestsCaptureAction,
  DaemonSessionContextRequestsStatus,
  DaemonSafeRequestEntry,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { formatTokenCount } from '../../utils/formatTokenCount';
import { Button } from '../ui/button';
import {
  diffSafeRequests,
  filterRequestDiffItems,
  type RequestDiffFilter,
} from './contextRequestDiff';
import styles from './ContextRequestInspector.module.css';

export interface ContextRequestInspectorProps {
  sessionId: string;
  getContextRequests?: (
    id: string,
  ) => Promise<DaemonSessionContextRequestsStatus>;
  setContextRequestsCapture?: (
    action: DaemonContextRequestsCaptureAction,
    id: string,
  ) => Promise<DaemonSessionContextRequestsStatus>;
}

export function ContextRequestInspector(props: ContextRequestInspectorProps) {
  return <SessionInspector key={props.sessionId} {...props} />;
}

function SessionInspector({
  sessionId,
  getContextRequests,
  setContextRequestsCapture,
}: ContextRequestInspectorProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [snapshot, setSnapshot] =
    useState<DaemonSessionContextRequestsStatus>();
  const [error, setError] = useState<'unavailable' | 'untrusted' | 'error'>();
  const available =
    getContextRequests &&
    setContextRequestsCapture &&
    error !== 'unavailable' &&
    snapshot?.available !== false;
  async function update(action?: DaemonContextRequestsCaptureAction) {
    if (busy || !getContextRequests || !setContextRequestsCapture) return;
    setBusy(true);
    setError(undefined);
    setSnapshot(undefined);
    try {
      const result = await (action
        ? setContextRequestsCapture(action, sessionId)
        : getContextRequests(sessionId));
      if (
        result.sessionId !== sessionId ||
        result.captureBoundary !== 'pre_provider_adapter' ||
        result.v !== 1 ||
        result.requests.length > 12 ||
        result.requests.some((r) => r.entries.length > 80)
      ) {
        setError('unavailable');
        return;
      }
      setSnapshot(result);
    } catch (err) {
      const e = err as { status?: number; body?: { code?: string } };
      if (e?.status === 403) setError('untrusted');
      else if (
        e?.status === 501 ||
        (e?.status === 404 && e.body?.code !== 'session_not_found')
      )
        setError('unavailable');
      else setError('error');
    } finally {
      setBusy(false);
    }
  }
  const status =
    !available || error === 'untrusted'
      ? t('contextRequests.statusUnavailable')
      : snapshot?.enabled
        ? t('contextRequests.statusCount', { count: snapshot.requests.length })
        : snapshot
          ? t('contextRequests.statusOff')
          : null;
  return (
    <section
      className={styles.section}
      data-web-shell-context-request-inspector
      aria-label={t('contextRequests.sectionTitle')}
    >
      <button
        type="button"
        className={styles.toggleHeader}
        aria-expanded={open}
        data-testid="context-request-inspector-toggle"
        onClick={() => {
          setOpen(!open);
          if (!open) void update();
        }}
      >
        <span className={styles.toggleTitle}>
          {open ? (
            <ChevronDownIcon size={14} />
          ) : (
            <ChevronRightIcon size={14} />
          )}
          {t('contextRequests.sectionTitle')}
        </span>
        {status && (
          <span className={styles.statusPill} data-active={snapshot?.enabled}>
            {status}
          </span>
        )}
      </button>
      {open && (
        <div className={styles.body}>
          {!available ? (
            <p data-testid="context-requests-unavailable">
              {t('contextRequests.unavailableBody')}
            </p>
          ) : error === 'untrusted' ? (
            <p data-testid="context-requests-untrusted">
              {t('contextRequests.untrustedBody')}
            </p>
          ) : error ? (
            <div className={styles.controlGroup}>
              <p role="alert">{t('contextRequests.loadError')}</p>
              <Button type="button" onClick={() => void update()}>
                {t('contextRequests.refresh')}
              </Button>
            </div>
          ) : busy || !snapshot ? (
            <p role="status" data-testid="context-requests-loading">
              {t('common.loading')}
            </p>
          ) : !snapshot.enabled ? (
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
                  data-testid="context-requests-enable-btn"
                  onClick={() => void update('enable')}
                >
                  {t('contextRequests.enableCapture')}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className={styles.controlGroup}>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="context-requests-refresh-btn"
                  onClick={() => void update()}
                >
                  {t('contextRequests.refresh')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="context-requests-clear-btn"
                  onClick={() => void update('clear')}
                >
                  {t('contextRequests.clearCaptured')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="context-requests-disable-btn"
                  onClick={() => void update('disable')}
                >
                  {t('contextRequests.stopAndClear')}
                </Button>
              </div>
              <p className={styles.boundaryNote}>
                {t('contextRequests.boundaryNote')}{' '}
                {snapshot.truncated && t('contextRequests.truncatedNote')}
              </p>
              <RequestViews {...snapshot} />
            </>
          )}
        </div>
      )}
    </section>
  );
}

function Entry({ entry }: { entry: DaemonSafeRequestEntry }) {
  const { t } = useI18n();
  return (
    <div className={styles.entryHeader}>
      <span className={styles.orderTag}>#{entry.order}</span>
      <span className={styles.kindLabel}>
        {t(`contextRequests.kind.${entry.kind}`)}
        {entry.toolCount !== undefined && ` (${entry.toolCount})`}
      </span>
      <span className={styles.orderTag}>
        ~{formatTokenCount(entry.estimatedTokens)}
      </span>
    </div>
  );
}

function RequestViews({
  requests,
  compressions,
}: DaemonSessionContextRequestsStatus) {
  const { t } = useI18n();
  const [tab, setTab] = useState<'sequence' | 'diff' | 'compression'>(
    'sequence',
  );
  const [target, setTarget] = useState(requests.at(-1)?.seq);
  const [base, setBase] = useState(requests.at(-2)?.seq);
  const [filter, setFilter] = useState<RequestDiffFilter>('changed');
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLOListElement>(null);
  const before = requests.find((r) => r.seq === base);
  const after = requests.find((r) => r.seq === target);
  const diff = useMemo(
    () =>
      tab === 'diff' &&
      before &&
      after &&
      before !== after &&
      !before.entriesTruncated &&
      !after.entriesTruncated
        ? diffSafeRequests(before, after)
        : null,
    [tab, before, after],
  );
  const items = filterRequestDiffItems(diff?.items ?? [], filter);
  const changes = items.flatMap((item, index) =>
    item.change === 'unchanged' ? [] : [index],
  );
  function step(delta: number) {
    const index = (cursor + delta + changes.length) % changes.length;
    setCursor(index);
    list.current?.children[changes[index]]?.scrollIntoView?.({
      block: 'nearest',
    });
  }
  function select(which: 'seq-select' | 'diff-from' | 'diff-to') {
    const from = which === 'diff-from';
    const label = t(
      which === 'seq-select'
        ? 'contextRequests.tabSequence'
        : from
          ? 'contextRequests.diffFrom'
          : 'contextRequests.diffTo',
    );
    return (
      <label className={styles.selectorLabel}>
        {label}
        <select
          className={styles.select}
          data-testid={`context-requests-${which}`}
          value={from ? base : target}
          onChange={(e) => {
            const next = Number(e.target.value);
            if (from) setBase(next);
            else {
              setTarget(next);
              if (next === base) setBase(target);
            }
            setCursor(0);
          }}
        >
          {requests.map((r) => (
            <option
              key={r.seq}
              value={r.seq}
              disabled={from && r.seq === target}
            >
              #{r.seq} · {new Date(r.timestamp).toLocaleTimeString()}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const delta = diff?.summary.promptTokensDelta;
  const truncated =
    tab === 'diff'
      ? [before, after].find((r) => r?.entriesTruncated)
      : after?.entriesTruncated
        ? after
        : undefined;
  return (
    <>
      <div className={styles.tabBar}>
        {(['sequence', 'diff', 'compression'] as const).map((view) => (
          <button
            type="button"
            key={view}
            className={styles.filterBtn}
            aria-pressed={tab === view}
            data-testid={`context-requests-tab-${view}`}
            onClick={() => setTab(view)}
          >
            {t(
              view === 'sequence'
                ? 'contextRequests.tabSequence'
                : view === 'diff'
                  ? 'contextRequests.tabDiff'
                  : 'contextRequests.tabCompression',
            )}
          </button>
        ))}
      </div>
      {tab !== 'compression' && truncated && (
        <p role="status">
          {t('contextRequests.entriesTruncated', {
            shown: truncated.entries.length,
            total: truncated.totalEntryCount,
          })}
        </p>
      )}
      {tab === 'sequence' &&
        (after ? (
          <>
            <div className={styles.selectorRow}>{select('seq-select')}</div>
            <div className={styles.metaRow}>
              {t(`contextRequests.outcome.${after.outcome}`)} ·{' '}
              {t('contextRequests.requestMetaReported', {
                prompt: after.reportedUsage?.promptTokens ?? '—',
              })}
            </div>
            <ol
              className={styles.entryList}
              data-testid="context-requests-entry-list"
            >
              {after.entries.map((entry) => (
                <li
                  className={styles.entryCard}
                  key={entry.order}
                  data-entry-kind={entry.kind}
                >
                  <Entry entry={entry} />
                </li>
              ))}
            </ol>
          </>
        ) : (
          <p data-testid="context-requests-empty">
            {t('contextRequests.emptyAfterEnable')}
          </p>
        ))}
      {tab === 'diff' &&
        (requests.length < 2 ? (
          <p>{t('contextRequests.diffNeedTwo')}</p>
        ) : (
          <>
            <div className={styles.selectorRow}>
              {select('diff-from')}
              {select('diff-to')}
            </div>
            {diff && (
              <>
                <div
                  className={styles.metaRow}
                  data-testid="context-requests-diff-summary"
                >
                  <span>
                    {t('contextRequests.diffAdded', {
                      count: diff.summary.addedCount,
                    })}
                  </span>
                  <span>
                    {t('contextRequests.diffRemoved', {
                      count: diff.summary.removedCount,
                    })}
                  </span>
                  <span>
                    {t('contextRequests.diffModified', {
                      count: diff.summary.modifiedCount,
                    })}
                  </span>
                  <span>
                    {t('contextRequests.diffUnchanged', {
                      count: diff.summary.unchangedCount,
                    })}
                  </span>
                  {delta != null && (
                    <span>
                      {t('contextRequests.diffPromptDelta', {
                        delta: delta > 0 ? `+${delta}` : delta,
                      })}
                    </span>
                  )}
                </div>
                <div className={styles.controlGroup}>
                  {(['all', 'changed', 'added', 'removed'] as const).map(
                    (f) => (
                      <button
                        type="button"
                        key={f}
                        className={styles.filterBtn}
                        aria-pressed={filter === f}
                        data-testid={`context-requests-filter-${f}`}
                        onClick={() => {
                          setFilter(f);
                          setCursor(0);
                        }}
                      >
                        {t(
                          `contextRequests.filter${f[0].toUpperCase()}${f.slice(1)}`,
                        )}
                      </button>
                    ),
                  )}
                </div>
                <div className={styles.controlGroup}>
                  <button
                    type="button"
                    className={styles.locatorBtn}
                    disabled={!changes.length}
                    data-testid="context-requests-locate-prev"
                    aria-label={t('contextRequests.locatePrev')}
                    onClick={() => step(-1)}
                  >
                    <ChevronLeftIcon size={14} />
                  </button>
                  <span
                    aria-live="polite"
                    data-testid="context-requests-locate-pos"
                  >
                    {changes.length ? cursor + 1 : 0}/{changes.length}
                  </span>
                  <button
                    type="button"
                    className={styles.locatorBtn}
                    disabled={!changes.length}
                    data-testid="context-requests-locate-next"
                    aria-label={t('contextRequests.locateNext')}
                    onClick={() => step(1)}
                  >
                    <ChevronRightIcon size={14} />
                  </button>
                </div>
                {!items.length && <p>{t('contextRequests.noDiffMatches')}</p>}
                <ol
                  ref={list}
                  className={styles.entryList}
                  data-testid="context-requests-diff-list"
                >
                  {items.map((item, index) => (
                    <li
                      key={item.key}
                      className={styles.entryCard}
                      data-change={item.change}
                      data-active-diff={changes[cursor] === index}
                    >
                      <span>
                        {t(`contextRequests.changeBadge.${item.change}`)}
                      </span>
                      {item.beforeEntry && <Entry entry={item.beforeEntry} />}
                      {item.afterEntry && item.change !== 'unchanged' && (
                        <Entry entry={item.afterEntry} />
                      )}
                    </li>
                  ))}
                </ol>
              </>
            )}
          </>
        ))}
      {tab === 'compression' && (
        <div
          className={styles.entryList}
          data-testid="context-requests-compression-list"
        >
          {!compressions.length && (
            <p>{t('contextRequests.compressionEmpty')}</p>
          )}
          {[...compressions].reverse().map((event) => (
            <div
              key={event.id}
              className={styles.compressionCard}
              data-evidence-status={event.evidenceStatus}
            >
              <strong>
                {t('contextRequests.compressionSummary', {
                  id: event.id,
                  before: `${event.originalTokenCountIsEstimated ? '~' : ''}${event.originalTokenCount}`,
                  after: `${event.newTokenCountIsEstimated ? '~' : ''}${event.newTokenCount}`,
                })}
              </strong>
              <span>
                {t(
                  `contextRequests.compressionStatus.${event.evidenceStatus}`,
                  {
                    before: event.beforeRequestSeq ?? '?',
                    after: event.afterRequestSeq ?? '?',
                  },
                )}
              </span>
              {event.evidenceStatus === 'ready' && (
                <div className={styles.controlGroup}>
                  <Button
                    type="button"
                    size="sm"
                    data-testid={`context-requests-compare-compression-${event.id}`}
                    onClick={() => {
                      setBase(event.beforeRequestSeq ?? undefined);
                      setTarget(event.afterRequestSeq ?? undefined);
                      setFilter('changed');
                      setCursor(0);
                      setTab('diff');
                    }}
                  >
                    {t('contextRequests.compressionCompareAction')}
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
