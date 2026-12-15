/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonSessionShellTaskRuntime } from '@qwen-code/sdk/daemon';
import {
  ArrowDownToLineIcon,
  DownloadIcon,
  PauseIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { triggerBlobDownload } from '../artifacts/artifact-download-utils';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import {
  formatBytes,
  formatClockTime,
  sanitizeLogFilename,
  splitHighlightParts,
} from './task-runtime-format';
import styles from './tasks-detail.module.css';

const AUTO_FOLLOW_BOTTOM_SLOP_PX = 24;

export function ShellOutputViewer({
  taskId,
  running,
  runtime,
  runtimeFailed,
  retrying,
  expandedTailLoaded,
  expandingTail,
  onRetry,
  onLoadMoreTail,
  onFetchDownloadText,
}: {
  taskId: string;
  running: boolean;
  runtime: DaemonSessionShellTaskRuntime | null;
  runtimeFailed: boolean;
  retrying: boolean;
  expandedTailLoaded: boolean;
  expandingTail: boolean;
  onRetry: () => void;
  onLoadMoreTail: () => void;
  onFetchDownloadText: () => Promise<{
    text: string;
    truncated: boolean;
  }>;
}) {
  const { t, language } = useI18n();
  const [filterQuery, setFilterQuery] = useState('');
  const [autoFollow, setAutoFollow] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const preRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    setFilterQuery('');
    setAutoFollow(true);
  }, [taskId]);

  const rawTail = runtime?.outputTail;
  const displayTail = useMemo(
    () =>
      rawTail !== undefined
        ? sanitizeControlChars(rawTail.replace(/\r\n/g, '\n'))
        : undefined,
    [rawTail],
  );
  const lines = useMemo(() => {
    if (displayTail === undefined) return [];
    const split = displayTail.split(/\r?\n/);
    if (split.length > 1 && split[split.length - 1] === '') {
      split.pop();
    }
    return split;
  }, [displayTail]);
  const normalizedQuery = filterQuery.trim().toLowerCase();
  const filteredLines = useMemo(() => {
    if (!normalizedQuery) return lines;
    return lines.filter((line) => line.toLowerCase().includes(normalizedQuery));
  }, [lines, normalizedQuery]);

  useEffect(() => {
    if (!autoFollow || !preRef.current) return;
    preRef.current.scrollTop = preRef.current.scrollHeight;
  }, [autoFollow, displayTail, filteredLines.length]);

  const handleScroll = useCallback(() => {
    const el = preRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > AUTO_FOLLOW_BOTTOM_SLOP_PX) {
      setAutoFollow(false);
    }
  }, []);

  const handleToggleFollow = useCallback(() => {
    setAutoFollow((prev) => {
      const next = !prev;
      if (next && preRef.current) {
        preRef.current.scrollTop = preRef.current.scrollHeight;
      }
      return next;
    });
  }, []);

  const handleDownload = useCallback(async () => {
    if (downloading || !rawTail) return;
    setDownloading(true);
    try {
      const { text, truncated } = await onFetchDownloadText();
      triggerBlobDownload(
        new Blob([text], { type: 'text/plain; charset=utf-8' }),
        sanitizeLogFilename(taskId, { partial: truncated }),
      );
    } finally {
      setDownloading(false);
    }
  }, [downloading, onFetchDownloadText, rawTail, taskId]);

  const hasOutput = Boolean(rawTail);

  return (
    <div className={styles.section}>
      <div className={styles.sectionHeader}>
        <div className={styles.sectionHeaderLeft}>
          <span className={styles.sectionLabel}>
            {t('tasks.detail.output')}
            {runtime?.outputBytes !== undefined && (
              <span className={styles.sectionMeta}>
                {t('tasks.detail.outputSize', {
                  size: formatBytes(runtime.outputBytes),
                })}
                {runtime.outputModifiedAt !== undefined && (
                  <>
                    {' · '}
                    {t('tasks.detail.lastWrite')}{' '}
                    {formatClockTime(runtime.outputModifiedAt, language)}
                  </>
                )}
              </span>
            )}
          </span>
        </div>
        {hasOutput && (
          <div className={styles.toolbarActions}>
            <button
              type="button"
              className={styles.toolbarButton}
              data-active={autoFollow ? 'true' : 'false'}
              aria-pressed={autoFollow}
              onClick={handleToggleFollow}
            >
              {autoFollow ? (
                <ArrowDownToLineIcon size={12} aria-hidden="true" />
              ) : (
                <PauseIcon size={12} aria-hidden="true" />
              )}
              {t(autoFollow ? 'tasks.obs.followOn' : 'tasks.obs.followPaused')}
            </button>
            {runtime?.outputTailTruncated && !expandedTailLoaded && (
              <button
                type="button"
                className={styles.toolbarButton}
                disabled={expandingTail}
                onClick={onLoadMoreTail}
              >
                {t(
                  expandingTail
                    ? 'tasks.obs.loadingMoreTail'
                    : 'tasks.obs.loadMoreTail',
                )}
              </button>
            )}
            <button
              type="button"
              className={styles.toolbarButton}
              disabled={downloading}
              onClick={() => void handleDownload()}
            >
              <DownloadIcon size={12} aria-hidden="true" />
              {t('tasks.obs.downloadLog')}
            </button>
          </div>
        )}
      </div>

      {hasOutput && (
        <div className={styles.viewerToolbar}>
          <label className={styles.filterInputWrap}>
            <SearchIcon size={12} aria-hidden="true" />
            <input
              type="text"
              className={styles.filterInput}
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              placeholder={t('tasks.obs.filterPlaceholder')}
              aria-label={t('tasks.obs.filterPlaceholder')}
            />
            {filterQuery && (
              <button
                type="button"
                className={styles.filterClearBtn}
                aria-label={t('tasks.obs.filterClear')}
                onClick={() => setFilterQuery('')}
              >
                <XIcon size={12} aria-hidden="true" />
              </button>
            )}
          </label>
          {normalizedQuery && (
            <span className={styles.sectionMeta} role="status">
              {t('tasks.obs.filterMatches', {
                matched: filteredLines.length,
                total: lines.length,
              })}
            </span>
          )}
        </div>
      )}

      {hasOutput ? (
        <>
          {normalizedQuery && filteredLines.length === 0 ? (
            <div className={styles.fieldValue}>
              {t('tasks.obs.filterEmpty')}
            </div>
          ) : (
            <pre
              ref={preRef}
              className={styles.outputPre}
              tabIndex={0}
              role="region"
              aria-label={t('tasks.detail.output')}
              onScroll={handleScroll}
            >
              {normalizedQuery
                ? filteredLines.map((line, index) => (
                    <span key={index}>
                      {splitHighlightParts(line, filterQuery).map(
                        (part, partIdx) =>
                          part.match ? (
                            <mark
                              key={partIdx}
                              className={styles.highlightMark}
                            >
                              {part.text}
                            </mark>
                          ) : (
                            part.text
                          ),
                      )}
                      {index < filteredLines.length - 1 ? '\n' : ''}
                    </span>
                  ))
                : displayTail}
            </pre>
          )}
          {runtime?.outputTailTruncated && (
            <div className={styles.outputHint}>
              {t('tasks.detail.outputTruncated')}
            </div>
          )}
        </>
      ) : runtimeFailed || runtime?.outputError ? (
        <div className={styles.fieldValue}>
          {t('tasks.detail.outputUnavailable')}
        </div>
      ) : runtime === null ? (
        <div className={styles.fieldValue}>
          {t('tasks.detail.runtimeUnavailable')}
        </div>
      ) : (
        <div className={styles.fieldValue}>
          {t(running ? 'tasks.detail.outputEmpty' : 'tasks.detail.outputNone')}
        </div>
      )}

      {hasOutput && runtime?.outputError && (
        <div className={styles.outputHint}>
          {t('tasks.detail.outputPartial')}
        </div>
      )}
      {(runtimeFailed || runtime?.outputError) && (
        <div role="status">
          {runtimeFailed && hasOutput && t('tasks.detail.outputRefreshFailed')}
          <Button
            variant="outline"
            size="xs"
            disabled={retrying}
            onClick={onRetry}
          >
            {t(retrying ? 'common.loading' : 'common.retry')}
          </Button>
        </div>
      )}
    </div>
  );
}
