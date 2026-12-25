/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';
import { Undo2Icon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import { Button } from '../ui/button';
import styles from './EventInboxPanel.module.css';
import {
  hasOpenOverlayOverPanel,
  isEditableOrModalFocus,
} from './inbox-keyboard-guards';

export const INBOX_UNDO_TOAST_DURATION_MS = 5_000;

export interface InboxUndoToastEntry {
  id: number;
  message: string;
  onUndo: () => void;
  expiresAt: number;
}

export interface InboxUndoToastProps {
  entry: InboxUndoToastEntry | null;
  enabled?: boolean;
  onDismiss: (id: number) => void;
}

function isUndoBlockedByTarget(
  target: EventTarget | null,
  portalRoot: HTMLElement | null,
): boolean {
  return isEditableOrModalFocus(target) || hasOpenOverlayOverPanel(portalRoot);
}

export function InboxUndoToast({
  entry,
  enabled = true,
  onDismiss,
}: InboxUndoToastProps) {
  const { t } = useI18n();
  const portalRoot = useWebShellPortalRoot();
  const consumedIdRef = useRef<number | null>(null);

  const runUndo = useCallback(() => {
    if (!entry) return;
    if (consumedIdRef.current === entry.id) return;
    if (entry.expiresAt <= Date.now()) {
      onDismiss(entry.id);
      return;
    }
    consumedIdRef.current = entry.id;
    onDismiss(entry.id);
    entry.onUndo();
  }, [entry, onDismiss]);

  useEffect(() => {
    if (!entry) return;
    const remaining = entry.expiresAt - Date.now();
    if (remaining <= 0) {
      onDismiss(entry.id);
      return;
    }
    const timer = window.setTimeout(() => onDismiss(entry.id), remaining);
    return () => window.clearTimeout(timer);
  }, [entry, onDismiss]);

  useEffect(() => {
    if (!entry || !enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.altKey || event.shiftKey) {
        return;
      }
      const key = event.key.toLowerCase();
      const isLatinLetter = key.length === 1 && key >= 'a' && key <= 'z';
      const isZ = isLatinLetter ? key === 'z' : event.code === 'KeyZ';
      if (!isZ) return;
      const target = event.composedPath()[0] ?? event.target;
      if (isUndoBlockedByTarget(target, portalRoot)) return;
      event.preventDefault();
      event.stopPropagation();
      runUndo();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, entry, portalRoot, runUndo]);

  if (!entry || !enabled || entry.expiresAt <= Date.now()) return null;

  return (
    <div className={styles.undoToastRegion}>
      <div
        className={styles.undoToast}
        role="status"
        aria-live="polite"
        data-testid="event-inbox-undo-toast"
      >
        <span className={styles.undoToastMessage}>{entry.message}</span>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          title={t('eventInbox.undoToast.undoHint')}
          data-testid="event-inbox-undo"
          onClick={runUndo}
        >
          <Undo2Icon size={12} aria-hidden="true" />
          <span>{t('eventInbox.undo')}</span>
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t('eventInbox.undoToast.dismiss')}
          title={t('eventInbox.undoToast.dismiss')}
          data-testid="event-inbox-undo-dismiss"
          onClick={() => onDismiss(entry.id)}
        >
          <XIcon size={12} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
