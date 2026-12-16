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
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { Button } from '../ui/button';

export interface RecapCardProps {
  recap: string;
  onDismiss: () => void;
  onRegenerate?: () => void;
  regenerateDisabled?: boolean;
}

interface CopyState {
  status: 'copied' | 'failed';
  token: number;
}

const action = 'pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]';

export function RecapCard({
  recap,
  onDismiss,
  onRegenerate,
  regenerateDisabled = false,
}: RecapCardProps) {
  const { t } = useI18n();
  const statusId = useId();
  const bodyRef = useRef<HTMLSpanElement>(null);
  const recapRef = useRef(recap);
  const copyTokenRef = useRef(0);
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<CopyState | null>(null);
  useLayoutEffect(() => {
    recapRef.current = recap;
    copyTokenRef.current += 1;
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    setExpanded(false);
    setCopyState(null);
  }, [recap]);
  useEffect(() => {
    if (copyState === null) return;
    const { token } = copyState;
    const timer = window.setTimeout(
      () =>
        setCopyState((current) => (current?.token === token ? null : current)),
      2000,
    );
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const copyLabel =
    copyState === null
      ? t('common.copy')
      : copyState.status === 'copied'
        ? t('code.copied')
        : t('trajectory.inspector.copyFailed');
  const copyStatus =
    copyState === null
      ? ''
      : copyState.status === 'copied'
        ? t('code.copied')
        : t('trajectory.inspector.copyFailed');
  const CopyStatusIcon =
    copyState === null
      ? CopyIcon
      : copyState.status === 'copied'
        ? CheckIcon
        : TriangleAlertIcon;
  const scrollExpandedBodyOnKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!expanded) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const body = bodyRef.current;
    if (!body || body.scrollHeight <= body.clientHeight) return;
    const maxScroll = Math.max(body.scrollHeight - body.clientHeight, 0);
    const lineHeight =
      Number.parseFloat(window.getComputedStyle(body).lineHeight) || 20;
    const page = Math.max(body.clientHeight - lineHeight, lineHeight);
    if (event.key === 'Home') {
      event.preventDefault();
      body.scrollTop = 0;
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      body.scrollTop = maxScroll;
      return;
    }
    const delta =
      event.key === 'ArrowDown'
        ? lineHeight
        : event.key === 'ArrowUp'
          ? -lineHeight
          : event.key === 'PageDown'
            ? page
            : event.key === 'PageUp'
              ? -page
              : 0;
    if (delta === 0) return;
    event.preventDefault();
    body.scrollTop = Math.min(Math.max(body.scrollTop + delta, 0), maxScroll);
  };
  return (
    <div className="flex min-w-0 items-center rounded-lg bg-muted/50 text-foreground">
      <span id={statusId} role="status" className="sr-only">
        {t('recap.label')}: {recap}
      </span>
      <span role="status" className="sr-only">
        {copyStatus}
      </span>
      <Button
        type="button"
        variant="ghost"
        aria-expanded={expanded}
        aria-labelledby={statusId}
        title={expanded ? t('common.collapse') : t('common.expand')}
        className="h-auto min-w-0 flex-1 shrink gap-1 px-2 py-1 text-start font-normal whitespace-normal pointer-coarse:min-h-[44px]"
        onClick={() => {
          if (expanded && bodyRef.current) bodyRef.current.scrollTop = 0;
          setExpanded(!expanded);
        }}
        onKeyDown={scrollExpandedBodyOnKey}
      >
        <span
          ref={bodyRef}
          aria-hidden="true"
          className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${expanded ? 'max-h-[max(2rem,min(25dvh,12rem,calc(100dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)_-_14rem)))] overflow-y-auto overscroll-contain whitespace-pre-wrap' : 'line-clamp-2'}`}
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
          const token = ++copyTokenRef.current;
          try {
            await writeClipboardText(recap);
            if (copyTokenRef.current === token && recapRef.current === recap) {
              setCopyState({ status: 'copied', token });
            }
          } catch {
            if (copyTokenRef.current === token && recapRef.current === recap) {
              setCopyState({ status: 'failed', token });
            }
          }
        }}
      >
        <CopyStatusIcon aria-hidden />
      </Button>
      {onRegenerate && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={regenerateDisabled ? `${action} opacity-50` : action}
          aria-label={t('recap.regenerate')}
          aria-disabled={regenerateDisabled || undefined}
          title={t('recap.regenerate')}
          onClick={() => {
            if (!regenerateDisabled) onRegenerate();
          }}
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
