/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../../i18n';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../ui/alert-dialog';

export function UnsavedIndicatorDot({ indicator }: { indicator: string }) {
  const { t } = useI18n();
  const label = t('settings.modelPreferences.unsavedIndicator');
  return (
    <>
      <span
        data-unsaved-indicator={indicator}
        aria-hidden="true"
        title={label}
        className="size-1.5 shrink-0 rounded-full bg-[var(--warning-color)]"
      />
      <span className="sr-only">{label}</span>
    </>
  );
}

export function useModelDraftLeaveGuard(
  hasDirty: boolean,
  discardAll: () => void,
  saving = false,
): {
  dialogOpen: boolean;
  discardDeferred: boolean;
  guardNavigation: (
    action: () => void,
    onCancel?: () => void,
    onDispose?: () => void,
  ) => void;
  cancelDiscard: () => void;
  confirmDiscard: () => void;
} {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [discardDeferred, setDiscardDeferred] = useState(false);
  const discardDeferredRef = useRef(false);
  const pendingActionsRef = useRef<Array<() => void>>([]);
  const pendingCancelsRef = useRef<Array<() => void>>([]);
  const pendingDisposesRef = useRef<Array<() => void>>([]);
  const hasDirtyRef = useRef(hasDirty);
  hasDirtyRef.current = hasDirty;
  const savingRef = useRef(saving);
  savingRef.current = saving;

  useEffect(
    () => () => {
      const disposes = pendingDisposesRef.current;
      pendingActionsRef.current = [];
      pendingCancelsRef.current = [];
      pendingDisposesRef.current = [];
      discardDeferredRef.current = false;
      for (const dispose of disposes) dispose();
    },
    [],
  );

  useEffect(() => {
    if (!hasDirty) {
      // An external reload can clean the draft while a navigation is queued;
      // there is nothing left to discard, so honor the queued navigation.
      const actions = pendingActionsRef.current;
      pendingActionsRef.current = [];
      pendingCancelsRef.current = [];
      pendingDisposesRef.current = [];
      discardDeferredRef.current = false;
      setDiscardDeferred(false);
      setDialogOpen(false);
      for (const action of actions) action();
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasDirty]);

  useEffect(() => {
    if (saving || !discardDeferred) return;
    discardDeferredRef.current = false;
    setDiscardDeferred(false);
    if (!hasDirtyRef.current) return;
    discardAll();
  }, [discardDeferred, discardAll, saving]);

  const guardNavigation = useCallback(
    (action: () => void, onCancel?: () => void, onDispose?: () => void) => {
      if (!hasDirtyRef.current) {
        action();
        return;
      }
      pendingActionsRef.current.push(action);
      if (onCancel) pendingCancelsRef.current.push(onCancel);
      if (onDispose) pendingDisposesRef.current.push(onDispose);
      if (!discardDeferredRef.current) setDialogOpen(true);
    },
    [],
  );

  const cancelDiscard = useCallback(() => {
    const cancels = pendingCancelsRef.current;
    pendingActionsRef.current = [];
    pendingCancelsRef.current = [];
    pendingDisposesRef.current = [];
    discardDeferredRef.current = false;
    setDialogOpen(false);
    setDiscardDeferred(false);
    for (const cancel of cancels) cancel();
  }, []);

  const confirmDiscard = useCallback(() => {
    if (pendingActionsRef.current.length === 0) return;
    setDialogOpen(false);
    if (savingRef.current) {
      discardDeferredRef.current = true;
      setDiscardDeferred(true);
      return;
    }
    const actions = pendingActionsRef.current;
    pendingActionsRef.current = [];
    pendingCancelsRef.current = [];
    pendingDisposesRef.current = [];
    discardDeferredRef.current = false;
    setDiscardDeferred(false);
    hasDirtyRef.current = false;
    discardAll();
    for (const action of actions) action();
  }, [discardAll]);

  return {
    dialogOpen,
    discardDeferred,
    guardNavigation,
    cancelDiscard,
    confirmDiscard,
  };
}

export function ModelDefaultsDiscardDialog({
  open,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {t('settings.modelPreferences.unsavedDialogTitle')}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {t('settings.modelPreferences.unsavedDialogDescription')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onCancel}>
            {t('settings.modelPreferences.continueEditing')}
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {t('settings.modelPreferences.discardChanges')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
