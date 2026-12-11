/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { Check, ExternalLink, Link2 } from 'lucide-react';
import { getDaemonToken } from '../config/daemon';
import { useI18n } from '../i18n';
import { writeClipboardText } from '../utils/clipboard';
import { buildShareableSplitUrl, buildSplitUrl } from '../utils/splitUrl';
import styles from './SplitShareControls.module.css';

const COPIED_RESET_MS = 2000;

export interface SplitShareControlsProps {
  paneIds: readonly string[];
  onError?: (error: unknown, fallback: string) => void;
}

export function SplitShareControls({
  paneIds,
  onError,
}: SplitShareControlsProps) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disabled = paneIds.length === 0;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopyLink = () => {
    if (disabled) return;
    // Shareable links must never leak the daemon bearer token, even if the
    // current location still carries `?token=` or `#token=`.
    const url = buildShareableSplitUrl(paneIds, window.location.href);
    void writeClipboardText(url).then(
      () => {
        if (!mountedRef.current) return;
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, COPIED_RESET_MS);
      },
      (error: unknown) => {
        if (!mountedRef.current) return;
        onError?.(error, t('splitView.copyLinkFailed'));
      },
    );
  };

  const handleOpenNewTab = () => {
    if (disabled) return;
    // Matches SessionOverviewPanel's controlled local new-tab handoff: passes
    // the token only in the URL fragment with noopener,noreferrer.
    const url = buildSplitUrl(paneIds, window.location.href, getDaemonToken());
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const copyLabel = copied
    ? t('splitView.linkCopied')
    : t('splitView.copyLink');

  return (
    <div className={styles.group}>
      <span
        className="sr-only"
        role="status"
        aria-live="polite"
        data-testid="split-share-status"
      >
        {copied ? t('splitView.linkCopied') : ''}
      </span>
      <button
        type="button"
        className={`${styles.iconButton} ${copied ? styles.copied : ''}`.trim()}
        data-testid="split-copy-link"
        disabled={disabled}
        aria-label={copyLabel}
        title={copyLabel}
        onClick={handleCopyLink}
      >
        {copied ? (
          <Check size={14} strokeWidth={2} aria-hidden="true" />
        ) : (
          <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>
      <button
        type="button"
        className={styles.iconButton}
        data-testid="split-open-new-tab"
        disabled={disabled}
        aria-label={t('splitView.openInNewTab')}
        title={t('splitView.openInNewTab')}
        onClick={handleOpenNewTab}
      >
        <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
    </div>
  );
}
