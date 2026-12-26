/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
        className="size-1.5 shrink-0 rounded-full bg-amber-500"
      />
      <span className="sr-only">{label}</span>
    </>
  );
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
