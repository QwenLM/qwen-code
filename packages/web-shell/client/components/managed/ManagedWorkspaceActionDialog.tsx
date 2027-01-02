/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { usePreserveImeEscape } from '../../hooks/usePreserveImeEscape';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { Input } from '../ui/input';

export type WorkspaceAction = 'details' | 'rename' | 'remove';

function isValidWorkspaceName(name: string): boolean {
  const trimmed = name.trim();
  const length = Array.from(trimmed).length;
  if (length === 0 || length > 128) return false;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

export function ManagedWorkspaceActionDialog({
  action,
  workspaceId,
  label,
  state,
  cwdRelative,
  rename,
  remove,
  onClose,
  restoreFocus,
}: {
  action: WorkspaceAction;
  workspaceId: string;
  label: string;
  state?: string;
  cwdRelative?: string;
  rename?: (name: string) => Promise<void>;
  remove?: () => Promise<void>;
  onClose: () => void;
  restoreFocus: () => void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(label);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  usePreserveImeEscape(true);
  const [error, setError] = useState<string>();
  const removing = action === 'remove';
  const validName = isValidWorkspaceName(name);
  const disabled =
    pending ||
    (removing ? !remove : !rename || !validName || name.trim() === label);
  const showNameError =
    !removing && action === 'rename' && !validName && name !== label;

  async function submit() {
    if (disabled || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(undefined);
    try {
      if (removing) await remove!();
      else await rename!(name.trim());
      pendingRef.current = false;
      onClose();
    } catch (failure) {
      pendingRef.current = false;
      setError(
        t(
          removing
            ? 'sidebar.removeWorkspaceError'
            : 'sidebar.renameWorkspaceFailed',
        ) + (failure instanceof Error ? `: ${failure.message}` : ''),
      );
      setPending(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onClose();
      }}
    >
      <DialogContent
        showCloseButton={!pending}
        className="overflow-y-auto sm:max-w-md [overflow-wrap:anywhere]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t(
              removing
                ? 'sidebar.removeWorkspaceTitle'
                : action === 'rename'
                  ? 'sidebar.renameWorkspaceTitle'
                  : 'managed.workspaceDetails',
            )}
          </DialogTitle>
          <DialogDescription>
            {label} · <code className="select-text">{workspaceId}</code>
          </DialogDescription>
        </DialogHeader>
        {action === 'details' ? (
          <dl className="grid grid-cols-[auto_1fr] gap-2 text-sm">
            {state && (
              <>
                <dt className="text-muted-foreground">
                  {t('artifact.field.status')}
                </dt>
                <dd>{state}</dd>
              </>
            )}
            {cwdRelative && (
              <>
                <dt className="text-muted-foreground">
                  {t('managed.workspaceWorkingDirectory')}
                </dt>
                <dd className="select-text font-mono">{cwdRelative}</dd>
              </>
            )}
          </dl>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {removing ? (
              <p className="text-sm">{t('managed.workspaceRemoveConfirm')}</p>
            ) : (
              <label className="grid gap-2 text-sm">
                {t('sidebar.workspaceNamePrompt')}
                <Input
                  required
                  disabled={pending}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === 'Enter' &&
                      (event.nativeEvent.isComposing ||
                        event.nativeEvent.keyCode === 229)
                    )
                      event.preventDefault();
                  }}
                />
              </label>
            )}
            {showNameError && (
              <p role="alert" className="text-sm text-destructive">
                {t('managed.newWorkspaceNameInvalid')}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={onClose}
              >
                {t('sidebar.addWorkspaceCancel')}
              </Button>
              <Button
                type="submit"
                variant={removing ? 'destructive' : 'default'}
                disabled={disabled}
                aria-busy={pending}
              >
                {pending
                  ? t('managed.loading')
                  : t(removing ? 'sidebar.removeWorkspace' : 'sidebar.rename')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
