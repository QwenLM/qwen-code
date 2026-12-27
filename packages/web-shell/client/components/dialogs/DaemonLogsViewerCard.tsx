/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type {
  DaemonLogEntryLevel,
  DaemonLogLevelFilter,
  DaemonLogsQuery,
  DaemonLogsResponse,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { formatBytes, formatCount } from './daemon-status-format';
import styles from './DaemonLogsViewerCard.module.css';

const DEFAULT_TAIL_LINES = 200;
const MAX_SEARCH_LENGTH = 200;
const SEARCH_DEBOUNCE_MS = 250;

const LEVEL_OPTIONS: ReadonlyArray<DaemonLogLevelFilter | 'ALL'> = [
  'ALL',
  'INFO',
  'WARN',
  'ERROR',
];

export interface DaemonLogsClient {
  getDaemonLogs?: (
    query?: DaemonLogsQuery,
    signal?: AbortSignal,
  ) => Promise<DaemonLogsResponse>;
}

type LogsErrorState =
  | { kind: 'unsupported' }
  | { kind: 'permission_denied' }
  | { kind: 'path_rejected' }
  | { kind: 'generic'; message: string };

function readErrorStatus(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function readErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null) {
    const body = (error as { body?: unknown }).body;
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const code = (body as Record<string, unknown>)['code'];
      if (typeof code === 'string') return code;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

function classifyLogsError(error: unknown): LogsErrorState {
  const status = readErrorStatus(error);
  const code = readErrorCode(error);
  if (status === 404 || code === 'unsupported_operation') {
    return { kind: 'unsupported' };
  }
  if (status === 403 && code === 'log_path_rejected') {
    return { kind: 'path_rejected' };
  }
  if (
    status === 403 ||
    status === 401 ||
    code === 'logs_connection_unsupported'
  ) {
    return { kind: 'permission_denied' };
  }
  return {
    kind: 'generic',
    message: error instanceof Error ? error.message : String(error),
  };
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function entryLevelClass(level: DaemonLogEntryLevel): string {
  switch (level) {
    case 'ERROR':
      return styles.entryLevelError;
    case 'WARN':
      return styles.entryLevelWarn;
    default:
      return styles.entryLevelInfo;
  }
}

export function DaemonLogsViewerCard({
  client,
}: {
  client?: DaemonLogsClient;
}) {
  const { t } = useI18n();
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [level, setLevel] = useState<DaemonLogLevelFilter | 'ALL'>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [committedSearch, setCommittedSearch] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState<DaemonLogsResponse | null>(null);
  const [responseQueryKey, setResponseQueryKey] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<LogsErrorState | null>(null);
  const [copied, flashCopied] = useCopiedFlash();

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const composingRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const prevClientRef = useRef(client);

  const clearDebounce = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    if (prevClientRef.current === client) return;
    prevClientRef.current = client;
    setResponse(null);
    setResponseQueryKey(null);
    setErrorState(null);
  }, [client]);

  useEffect(() => {
    if (!expanded) {
      clearDebounce();
      abortRef.current?.abort();
      abortRef.current = null;
      requestSeqRef.current += 1;
      setLoading(false);
      return;
    }

    const fetchLogs = client?.getDaemonLogs;
    if (typeof fetchLogs !== 'function') {
      abortRef.current?.abort();
      abortRef.current = null;
      setLoading(false);
      setResponse(null);
      setErrorState({ kind: 'unsupported' });
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = (requestSeqRef.current += 1);

    setLoading(true);
    const query: DaemonLogsQuery = {
      tailLines: DEFAULT_TAIL_LINES,
      ...(level !== 'ALL' ? { level } : {}),
      ...(committedSearch.length > 0 ? { search: committedSearch } : {}),
    };
    const queryKey = `${level}\u0000${committedSearch}`;

    void Promise.resolve()
      .then(() => fetchLogs.call(client, query, controller.signal))
      .then((data) => {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return;
        setResponse(data);
        setResponseQueryKey(queryKey);
        setErrorState(null);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          seq !== requestSeqRef.current ||
          isAbortLike(error)
        ) {
          return;
        }
        setErrorState(classifyLogsError(error));
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [expanded, client, level, committedSearch, refreshTick, clearDebounce]);

  useEffect(() => clearDebounce, [clearDebounce]);

  const handleSearchChange = (nextValue: string): void => {
    setSearchInput(nextValue);
    clearDebounce();
    if (composingRef.current) return;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = undefined;
      setCommittedSearch(nextValue);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleCompositionStart = (): void => {
    composingRef.current = true;
    clearDebounce();
  };

  const handleCompositionEnd = (nextValue: string): void => {
    composingRef.current = false;
    handleSearchChange(nextValue);
  };

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (composingRef.current) return;
    clearDebounce();
    if (committedSearch !== searchInput) {
      setCommittedSearch(searchInput);
    } else if (expanded) {
      setRefreshTick((tick) => tick + 1);
    }
  };

  const handleClearSearch = (): void => {
    clearDebounce();
    setSearchInput('');
    setCommittedSearch('');
  };

  const handleRefresh = (): void => {
    clearDebounce();
    if (committedSearch !== searchInput) {
      setCommittedSearch(searchInput);
    }
    setRefreshTick((tick) => tick + 1);
  };

  const entries = !errorState && response?.available ? response.entries : [];
  const hasActiveFilter = level !== 'ALL' || committedSearch.length > 0;
  const currentQueryKey = `${level}\u0000${committedSearch}`;
  const copyStale = loading || responseQueryKey !== currentQueryKey;

  const handleToggleExpanded = (): void => {
    clearDebounce();
    const nextExpanded = !expanded;
    if (nextExpanded && committedSearch !== searchInput) {
      setCommittedSearch(searchInput);
    }
    setExpanded(nextExpanded);
  };

  const handleCopy = (): void => {
    if (entries.length === 0 || copyStale) return;
    const text = entries.map((entry) => entry.raw).join('\n');
    void writeClipboardText(text).then(flashCopied, warnClipboardWriteFailure);
  };

  const renderErrorNotice = (err: LogsErrorState) => {
    switch (err.kind) {
      case 'unsupported':
        return (
          <div
            className={styles.notice}
            data-daemon-logs-state="unsupported"
            role="status"
            aria-live="polite"
          >
            <span>{t('daemon.logsViewer.unsupported')}</span>
          </div>
        );
      case 'permission_denied':
        return (
          <div
            className={styles.notice}
            data-daemon-logs-state="permission-denied"
            role="status"
            aria-live="polite"
          >
            <span>{t('daemon.logsViewer.permissionDenied')}</span>
          </div>
        );
      case 'path_rejected':
        return (
          <div
            className={`${styles.notice} ${styles.noticeError}`}
            data-daemon-logs-state="path-rejected"
            role="status"
            aria-live="polite"
          >
            <span>{t('daemon.logsViewer.pathRejected')}</span>
          </div>
        );
      case 'generic':
        return (
          <div
            className={`${styles.notice} ${styles.noticeError}`}
            data-daemon-logs-state="error"
            role="status"
            aria-live="polite"
          >
            <span>
              {t('daemon.logsViewer.errorGeneric', { error: err.message })}
            </span>
            <button
              type="button"
              className={styles.actionButton}
              onClick={handleRefresh}
            >
              {t('daemon.logsViewer.retry')}
            </button>
          </div>
        );
    }
  };

  return (
    <section className={styles.card} data-daemon-logs-viewer="">
      <div className={styles.header}>
        <h3 className={styles.title}>{t('daemon.logsViewer.title')}</h3>
        <button
          type="button"
          className={styles.toggleButton}
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={handleToggleExpanded}
        >
          {expanded
            ? t('daemon.logsViewer.collapse')
            : t('daemon.logsViewer.expand')}
        </button>
      </div>

      {expanded && (
        <div id={panelId} className={styles.panel}>
          <div className={styles.toolbar}>
            <div
              className={styles.levelChips}
              role="group"
              aria-label={t('daemon.logsViewer.levelGroupLabel')}
            >
              {LEVEL_OPTIONS.map((option) => {
                const active = level === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={active}
                    className={
                      active
                        ? `${styles.levelChip} ${styles.levelChipActive}`
                        : styles.levelChip
                    }
                    onClick={() => setLevel(option)}
                  >
                    {option === 'ALL'
                      ? t('daemon.logsViewer.levelAll')
                      : option}
                  </button>
                );
              })}
            </div>

            <form className={styles.searchForm} onSubmit={handleSearchSubmit}>
              <input
                type="search"
                className={styles.searchInput}
                value={searchInput}
                maxLength={MAX_SEARCH_LENGTH}
                placeholder={t('daemon.logsViewer.searchPlaceholder')}
                aria-label={t('daemon.logsViewer.searchAriaLabel')}
                onChange={(e) => handleSearchChange(e.target.value)}
                onCompositionStart={handleCompositionStart}
                onCompositionEnd={(e) =>
                  handleCompositionEnd(e.currentTarget.value)
                }
              />
              {searchInput.length > 0 && (
                <button
                  type="button"
                  className={styles.clearButton}
                  onClick={handleClearSearch}
                >
                  {t('daemon.logsViewer.clearSearch')}
                </button>
              )}
            </form>

            <div className={styles.actions}>
              <button
                type="button"
                className={styles.actionButton}
                disabled={loading}
                onClick={handleRefresh}
              >
                {loading
                  ? t('daemon.logsViewer.refreshing')
                  : t('daemon.logsViewer.refresh')}
              </button>
              <button
                type="button"
                className={styles.actionButton}
                disabled={entries.length === 0 || copyStale}
                onClick={handleCopy}
              >
                {copied
                  ? t('daemon.logsViewer.copied')
                  : t('daemon.logsViewer.copy')}
              </button>
            </div>
          </div>

          {response?.available && !errorState && (
            <div className={styles.metaBar}>
              <span>
                {t('daemon.logsViewer.metaCount', {
                  returned: formatCount(response.returnedCount),
                  matched: formatCount(response.totalMatched),
                  size: formatBytes(response.fileSizeBytes),
                })}
              </span>
              {response.truncated && (
                <span
                  className={`${styles.metaBadge} ${styles.truncatedBadge}`}
                >
                  {t('daemon.logsViewer.truncatedBadge')}
                </span>
              )}
              <span className={`${styles.metaBadge} ${styles.redactedBadge}`}>
                {t('daemon.logsViewer.redactedNote')}
              </span>
            </div>
          )}

          {errorState ? (
            renderErrorNotice(errorState)
          ) : loading && !response ? (
            <div
              className={styles.notice}
              data-daemon-logs-state="loading"
              role="status"
              aria-live="polite"
            >
              {t('daemon.logsViewer.loading')}
            </div>
          ) : response && !response.available ? (
            <div
              className={styles.notice}
              data-daemon-logs-state={response.reason ?? 'log_unavailable'}
              role="status"
              aria-live="polite"
            >
              {response.reason === 'stderr_only'
                ? t('daemon.logsViewer.stderrOnly')
                : t('daemon.logsViewer.unavailable')}
            </div>
          ) : entries.length === 0 ? (
            <div
              className={styles.notice}
              data-daemon-logs-state="empty"
              role="status"
              aria-live="polite"
            >
              {hasActiveFilter
                ? t('daemon.logsViewer.emptyFiltered')
                : t('daemon.logsViewer.empty')}
            </div>
          ) : (
            <div
              className={styles.logViewport}
              dir="ltr"
              data-daemon-logs-viewport=""
              tabIndex={0}
              role="region"
              aria-label={t('daemon.logsViewer.viewportLabel')}
            >
              <ul className={styles.logList} role="list">
                {entries.map((entry, index) => (
                  <li
                    key={`${entry.timestamp ?? 'raw'}-${index}`}
                    className={styles.logRow}
                  >
                    <span
                      className={`${styles.entryLevel} ${entryLevelClass(entry.level)}`}
                    >
                      {entry.level}
                    </span>
                    {entry.timestamp && (
                      <span className={styles.entryTime}>
                        {entry.timestamp}
                      </span>
                    )}
                    <pre className={styles.entryText}>{entry.message}</pre>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
