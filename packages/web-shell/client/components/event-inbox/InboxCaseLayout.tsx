/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import styles from './InboxCaseLayout.module.css';

export function InboxCaseLayout({
  list,
  detail,
  onBack,
}: {
  list: ReactNode;
  detail?: ReactNode;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const savedScrollTop = useRef(0);
  const hasDetail = detail != null && typeof detail !== 'boolean';
  const wasOpen = useRef(false);

  useLayoutEffect(() => {
    if (hasDetail) {
      backRef.current?.focus();
    } else if (wasOpen.current) {
      const pane = listRef.current;
      if (pane && pane.scrollTop === 0 && savedScrollTop.current > 0) {
        pane.scrollTop = savedScrollTop.current;
      }
      if (pane?.contains(opener.current)) {
        opener.current?.focus({ preventScroll: true });
      }
      if (!pane?.contains(document.activeElement)) {
        pane?.focus({ preventScroll: true });
      }
    }
    wasOpen.current = hasDetail;
  }, [hasDetail]);

  return (
    <div className={styles.layout}>
      <div className={styles.panes}>
        <div
          className={styles.list}
          ref={listRef}
          tabIndex={-1}
          onScroll={(event) => {
            if (!hasDetail)
              savedScrollTop.current = event.currentTarget.scrollTop;
          }}
          onFocusCapture={(event) => {
            opener.current = event.target;
            if (!hasDetail && listRef.current) {
              savedScrollTop.current = listRef.current.scrollTop;
            }
          }}
        >
          {list}
        </div>
        {hasDetail && (
          <div className={styles.detail} data-testid="inbox-case-detail">
            <Button
              ref={backRef}
              type="button"
              variant="ghost"
              onClick={onBack}
            >
              {t('common.back')}
            </Button>
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}
