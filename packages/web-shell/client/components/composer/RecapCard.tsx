/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';

export interface RecapCardProps {
  recap: string;
  onDismiss: () => void;
  onRegenerate?: () => void;
}

const action = 'pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]';

export function RecapCard({ recap, onDismiss, onRegenerate }: RecapCardProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const copyLabel =
    copied === null
      ? t('common.copy')
      : copied
        ? t('code.copied')
        : t('trajectory.inspector.copyFailed');
  const CopyStatus =
    copied === null ? CopyIcon : copied ? CheckIcon : TriangleAlertIcon;
  return (
    <div className="flex min-w-0 items-center rounded-lg bg-muted/50 text-foreground">
      <Button
        type="button"
        variant="ghost"
        aria-expanded={expanded}
        title={expanded ? t('common.collapse') : t('common.expand')}
        className="h-auto min-w-0 flex-1 shrink gap-1 px-2 py-1 text-start font-normal whitespace-normal pointer-coarse:min-h-[44px]"
        onClick={() => setExpanded(!expanded)}
      >
        <span
          key={String(expanded)}
          role="status"
          className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${expanded ? 'max-h-[min(25dvh,12rem)] overflow-y-auto overscroll-contain whitespace-pre-wrap' : 'line-clamp-2'}`}
        >
          <strong>{t('recap.label')}:</strong> {recap}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={expanded ? 'rotate-180' : undefined}
        />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={action}
        aria-label={copyLabel}
        title={copyLabel}
        onClick={async () => {
          try {
            await writeClipboardText(recap);
            setCopied(true);
          } catch {
            setCopied(false);
          }
        }}
      >
        <CopyStatus aria-hidden />
      </Button>
      {onRegenerate && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={action}
          aria-label={t('recap.regenerate')}
          title={t('recap.regenerate')}
          onClick={onRegenerate}
        >
          <RefreshCwIcon aria-hidden />
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={action}
        aria-label={t('recap.dismiss')}
        title={t('recap.dismiss')}
        onClick={onDismiss}
      >
        <XIcon aria-hidden />
      </Button>
    </div>
  );
}
