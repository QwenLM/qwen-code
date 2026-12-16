/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';
import styles from './tasks-detail.module.css';

export function CopyValueButton({
  value,
  label,
}: {
  value: string;
  label: string;
}) {
  const { t } = useI18n();
  const [copied, flash] = useCopiedFlash(1500);
  const handleCopy = useCallback(async () => {
    try {
      await writeClipboardText(value);
      flash();
    } catch {
      // Clipboard access can be denied outside a secure context.
    }
  }, [value, flash]);

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      className={styles.copyButton}
      title={t('common.copy')}
      aria-label={`${t('common.copy')} ${label}`}
      onClick={() => void handleCopy()}
    >
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      <span className="sr-only" role="status">
        {copied ? t('copy.toClipboard', { label }) : ''}
      </span>
    </Button>
  );
}
