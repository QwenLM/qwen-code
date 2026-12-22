/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef } from 'react';
import { Undo2Icon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useWebShellPortalRoot } from '../../portalRoot';
import { hasOpenModalSurface, isEditableTarget } from '../../utils/dom';
import { Button } from '../ui/button';
import styles from './EventInboxPanel.module.css';

export const INBOX_UNDO_TOAST_DURATION_MS = 5_000;

const OPEN_FLOATING_OVERLAY_SELECTOR =
  '[data-slot="popover-content"][data-state="open"], ' +
  '[data-slot="dropdown-menu-content"][data-state="open"], ' +
  '[data-slot="select-content"][data-state="open"]';

export interface InboxUndoToastEntry {
  id: number;
  message: string;
  onUndo: () => void;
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
  if (isEditableTarget(target)) return true;
  if (
    target instanceof HTMLElement &&
    target.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .xterm',
    )
  ) {
    return true;
  }
  if (hasOpenModalSurface(portalRoot)) return true;
  return (
    document.querySelector(OPEN_FLOATING_OVERLAY_SELECTOR) !== null ||
    (portalRoot?.querySelector(OPEN_FLOATING_OVERLAY_SELECTOR) ?? null) !== null
  );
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
    consumedIdRef.current = entry.id;
    onDismiss(entry.id);
    entry.onUndo();
  }, [entry, onDismiss]);

  useEffect(() => {
    if (!entry) return;
    const timer = window.setTimeout(
      () => onDismiss(entry.id),
      INBOX_UNDO_TOAST_DURATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [entry, onDismiss]);

  useEffect(() => {
    if (!entry || !enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.altKey || event.shiftKey) {
        return;
      }
      const isZ = event.key.toLowerCase() === 'z' || event.code === 'KeyZ';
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

  if (!entry || !enabled) return null;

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
