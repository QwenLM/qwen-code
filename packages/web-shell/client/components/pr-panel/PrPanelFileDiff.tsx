/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useMemo } from 'react';
import { AlertCircleIcon, ExternalLinkIcon, RefreshCwIcon } from 'lucide-react';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { parseUnifiedDiff } from '../../utils/unifiedDiff';
import type { PrFileDiffLoadState } from './pr-file-diff-types';
import panelStyles from './PrPanelView.module.css';
import styles from './PrPanelFileDiff.module.css';

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const p = new URL(url).protocol;
    return p === 'https:' || p === 'http:';
  } catch {
    return false;
  }
}

function prFilesFallbackUrl(prUrl: string | undefined): string | undefined {
  if (!isSafeHttpUrl(prUrl)) return undefined;
  try {
    const parsed = new URL(prUrl);
    const basePath = parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = basePath.endsWith('/files')
      ? basePath
      : `${basePath}/files`;
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

export interface PrPanelFileDiffProps {
  filePath: string;
  prUrl?: string;
  state: PrFileDiffLoadState;
  onRetry: () => void;
  onRefreshPr?: () => void;
}

export const PrPanelFileDiff = memo(function PrPanelFileDiff({
  filePath,
  prUrl,
  state,
  onRetry,
  onRefreshPr,
}: PrPanelFileDiffProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const patch = state.kind === 'ready' ? state.file.patch : undefined;

  const parsedLines = useMemo(() => {
    if (!patch) return null;
    // Strip a single trailing newline so `split('\n')` inside
    // `parseUnifiedDiff` does not emit a phantom trailing header row.
    const normalized = patch.endsWith('\n') ? patch.slice(0, -1) : patch;
    if (!normalized) return null;
    return parseUnifiedDiff(normalized).lines;
  }, [patch]);

  const fallbackUrl = useMemo(() => prFilesFallbackUrl(prUrl), [prUrl]);

  if (state.kind === 'loading') {
    return (
      <div
        className={styles.diffContainer}
        data-testid="pr-panel-file-diff-loading"
      >
        <div className={styles.stateBox} role="status">
          <span className={styles.stateRow}>
            <span className={styles.spinner} aria-hidden="true" />
            <span>{t('prPanel.changes.loadingDiff')}</span>
          </span>
        </div>
      </div>
    );
  }

  if (state.kind === 'error') {
    const isHeadMismatch = state.headMismatch === true;
    const messageKey = state.cliUnavailable
      ? 'githubPrs.cliUnavailable'
      : isHeadMismatch
        ? 'prPanel.changes.diffHeadMismatch'
        : state.notFound
          ? 'prPanel.changes.diffNotFound'
          : 'prPanel.changes.diffError';

    return (
      <div
        className={styles.diffContainer}
        data-testid="pr-panel-file-diff-error"
      >
        <div className={styles.stateBox} role="alert">
          <span className={styles.stateRow}>
            <AlertCircleIcon size={14} aria-hidden="true" />
            <span>{t(messageKey)}</span>
          </span>
          {state.detail && <p className={styles.errorDetail}>{state.detail}</p>}
          <button
            type="button"
            className={panelStyles.compactBtn}
            data-testid={
              isHeadMismatch
                ? 'pr-panel-file-diff-refresh'
                : 'pr-panel-file-diff-retry'
            }
            onClick={isHeadMismatch && onRefreshPr ? onRefreshPr : onRetry}
          >
            <RefreshCwIcon size={12} aria-hidden="true" />
            {t(
              isHeadMismatch
                ? 'prPanel.changes.diffRefresh'
                : 'prPanel.changes.diffRetry',
            )}
          </button>
        </div>
      </div>
    );
  }

  const { file } = state;
  const externalUrl = isSafeHttpUrl(file.blobUrl) ? file.blobUrl : fallbackUrl;

  if (!parsedLines || parsedLines.length === 0) {
    const reasonKey =
      file.noPatchReason === 'too_large'
        ? 'prPanel.changes.diffTooLarge'
        : file.noPatchReason === 'renamed_without_changes'
          ? 'prPanel.changes.renamedWithoutChanges'
          : 'prPanel.changes.binaryOrEmpty';

    return (
      <div
        className={styles.diffContainer}
        data-testid="pr-panel-file-diff-empty"
      >
        {file.previousPath && (
          <div className={styles.renameNotice}>
            <span>
              {t('prPanel.changes.renamedFrom', { path: file.previousPath })}
            </span>
          </div>
        )}
        <div className={styles.stateBox}>
          <span>{t(reasonKey)}</span>
          {externalUrl && (
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={panelStyles.inlineLink}
              data-testid="pr-panel-file-diff-github-link"
              onClick={(e) => openExternalLink(e, externalUrl)}
            >
              {t('prPanel.changes.viewOnGitHub')}
              <ExternalLinkIcon size={12} aria-hidden="true" />
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.diffContainer} data-testid="pr-panel-file-diff">
      {file.previousPath && (
        <div
          className={styles.renameNotice}
          data-testid="pr-panel-file-diff-rename"
        >
          <span>
            {t('prPanel.changes.renamedFrom', { path: file.previousPath })}
          </span>
        </div>
      )}
      <div
        className={styles.diffScroll}
        tabIndex={0}
        role="region"
        aria-label={t('prPanel.changes.diffRegionAria', { path: filePath })}
        data-testid="pr-panel-file-diff-scroll"
      >
        <div className={styles.diffLines}>
          {parsedLines.map((line, index) => {
            const lineTone =
              line.type === 'add'
                ? styles.diffLineAdd
                : line.type === 'del'
                  ? styles.diffLineDel
                  : line.type === 'header'
                    ? styles.diffLineHeader
                    : styles.diffLineContext;
            const marker =
              line.type === 'add'
                ? '+'
                : line.type === 'del'
                  ? '-'
                  : line.type === 'header'
                    ? ''
                    : ' ';
            return (
              <div key={index} className={`${styles.diffLine} ${lineTone}`}>
                <span className={styles.diffLineNo}>
                  {line.type === 'header' ? '' : (line.oldLine ?? '')}
                </span>
                <span className={styles.diffLineNo}>
                  {line.type === 'header' ? '' : (line.newLine ?? '')}
                </span>
                <span className={styles.diffMarker}>{marker}</span>
                <span className={styles.diffContent}>{line.content}</span>
              </div>
            );
          })}
        </div>
      </div>
      {file.truncated && (
        <div
          className={styles.footerNotice}
          role="note"
          data-testid="pr-panel-file-diff-truncated"
        >
          <span>{t('prPanel.changes.diffTruncated')}</span>
          {externalUrl && (
            <a
              href={externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={panelStyles.inlineLink}
              data-testid="pr-panel-file-diff-github-link"
              onClick={(e) => openExternalLink(e, externalUrl)}
            >
              {t('prPanel.changes.viewOnGitHub')}
              <ExternalLinkIcon size={12} aria-hidden="true" />
            </a>
          )}
        </div>
      )}
    </div>
  );
});
