/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type ComponentProps } from 'react';
import { useI18n } from '../../i18n';
import { AddWorkspaceDialog } from '../dialogs/AddWorkspaceDialog';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '../ui/dialog';
import type {
  ManagedAgentProvider,
  ManagedAgentWorkspace,
} from './managed-agent-provider';

type Removed = { workspaceId: string; displayName: string };
type RestoreProps = {
  binding: Pick<
    NonNullable<ManagedAgentProvider['workspaceBinding']>,
    'listRemovedWorkspaces' | 'restoreWorkspace'
  >;
  clientId: string;
  onRestored: (workspace: ManagedAgentWorkspace) => void | Promise<void>;
};

type Handoff =
  | { kind: 'match'; localPath: string; data: Removed[] }
  | { kind: 'lookup-error'; message: string }
  | { kind: 'storage-removed'; removedWorkspaceId?: string };

const formatError = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

const isStorageRemovedError = (err: unknown) =>
  typeof err === 'object' &&
  err !== null &&
  (err as { code?: unknown }).code === 'workspace_storage_removed';

function focusFirstVisibleWorkspaceMenu() {
  for (const el of Array.from(
    document.querySelectorAll<HTMLElement>('[data-managed-workspace-menu]'),
  )) {
    if (el.isConnected && !el.closest('[hidden]')) {
      el.focus();
      if (document.activeElement === el) return;
    }
  }
}

export function ManagedDirectoryImport({
  binding,
  clientId,
  onRestored,
  canRestore,
  onAdd,
  fallbackFocusRef,
  ...props
}: RestoreProps &
  ComponentProps<typeof AddWorkspaceDialog> & {
    canRestore: boolean;
    fallbackFocusRef?: { readonly current: HTMLElement | null };
  }) {
  const [handoff, setHandoff] = useState<Handoff | null>();
  const [formPath, setFormPath] = useState<string>();
  const [formName, setFormName] = useState<string>();
  const [returnFocus] = useState(
    () => document.activeElement as HTMLElement | null,
  );
  const pendingAdd = useRef<
    { path: string; persist: boolean; name?: string } | undefined
  >(undefined);
  const lookup = useRef<AbortController | undefined>(undefined);
  const formRun = useRef<Promise<void> | null>(null);
  const restoring = useRef(false);
  useEffect(
    () => () => {
      lookup.current?.abort();
    },
    [binding, clientId],
  );

  async function runLookup(fromForm: boolean) {
    const add = pendingAdd.current;
    if (!add) return;
    const abort = new AbortController();
    lookup.current?.abort();
    lookup.current = abort;
    const localPath = add.path.replace(/\/+$/, '') || '/';
    let data: Removed[];
    try {
      data = (
        await binding.listRemovedWorkspaces!(
          { localPath },
          { clientId, signal: abort.signal },
        )
      ).data;
    } catch (err) {
      if (fromForm) {
        if (!abort.signal.aborted) {
          // AddWorkspaceDialog closes after a resolved submit; keep this handoff mounted.
          restoring.current = true;
          setHandoff({ kind: 'lookup-error', message: formatError(err) });
        }
        return;
      }
      throw err;
    }
    if (abort.signal.aborted) return;
    if (Array.isArray(data) && data.length) {
      restoring.current = true;
      setHandoff({ kind: 'match', localPath, data });
      return;
    }
    try {
      await onAdd(add.path, add.persist, add.name);
    } catch (err) {
      if (isStorageRemovedError(err)) {
        if (!abort.signal.aborted) {
          const id = (err as { removedWorkspaceId?: unknown })
            .removedWorkspaceId;
          restoring.current = true;
          setHandoff({
            kind: 'storage-removed',
            removedWorkspaceId: typeof id === 'string' ? id : undefined,
          });
        }
        return;
      }
      throw err;
    }
    if (abort.signal.aborted) return;
    if (fromForm) {
      // Normal form submission: AddWorkspaceDialog closes on resolved onAdd.
      restoring.current = false;
      setHandoff(undefined);
    } else {
      // Retry invoked from the lookup-error dialog: clear the handoff and close explicitly.
      restoring.current = false;
      setHandoff(null);
      props.onClose();
    }
  }

  function backToForm() {
    restoring.current = false;
    lookup.current?.abort();
    setHandoff(undefined);
  }

  if (handoff === null) return null;

  if (handoff) {
    return (
      <ManagedWorkspaceRestore
        key={
          handoff.kind === 'match' ? `match:${handoff.localPath}` : handoff.kind
        }
        binding={binding}
        clientId={clientId}
        onRestored={
          handoff.kind === 'storage-removed'
            ? async () => {
                const add = pendingAdd.current;
                if (!add) return;
                try {
                  await onAdd(add.path, add.persist, add.name);
                } catch (err) {
                  restoring.current = true;
                  setHandoff({
                    kind: 'lookup-error',
                    message: formatError(err),
                  });
                  return;
                }
                restoring.current = false;
                setHandoff(null);
                props.onClose();
              }
            : onRestored
        }
        onClose={() => {
          restoring.current = false;
          props.onClose();
        }}
        match={handoff.kind === 'match' ? handoff : undefined}
        lookupError={
          handoff.kind === 'lookup-error' ? handoff.message : undefined
        }
        storageConflict={
          handoff.kind === 'storage-removed'
            ? { workspaceId: handoff.removedWorkspaceId }
            : undefined
        }
        fallbackFocusRef={fallbackFocusRef}
        returnFocusTo={returnFocus}
        onBack={backToForm}
        onRetryLookup={
          handoff.kind === 'lookup-error' ? () => runLookup(false) : undefined
        }
      />
    );
  }
  if (!canRestore) return <AddWorkspaceDialog {...props} onAdd={onAdd} />;
  return (
    <AddWorkspaceDialog
      {...props}
      initialPath={formPath ?? props.initialPath}
      initialDisplayName={formName ?? props.initialDisplayName}
      onClose={() => {
        lookup.current?.abort();
        if (!restoring.current) props.onClose();
      }}
      onAdd={(path, persist, name) => {
        if (formRun.current) return formRun.current;
        pendingAdd.current = { path, persist, name };
        setFormPath(path);
        setFormName(name ?? '');
        const run = runLookup(true).finally(() => {
          if (formRun.current === run) formRun.current = null;
        });
        formRun.current = run;
        return run;
      }}
    />
  );
}

export function ManagedWorkspaceRestore({
  binding,
  clientId,
  onRestored,
  onClose,
  match,
  lookupError,
  onBack,
  onRetryLookup,
  storageConflict,
  fallbackFocusRef,
  returnFocusTo,
}: RestoreProps & {
  onClose: () => void;
  match?: { localPath: string; data: Removed[] };
  lookupError?: string;
  onBack?: () => void;
  onRetryLookup?: () => Promise<void>;
  storageConflict?: { workspaceId?: string };
  fallbackFocusRef?: { readonly current: HTMLElement | null };
  returnFocusTo?: HTMLElement | null;
}) {
  const { t } = useI18n();
  const [items, setItems] = useState(match?.data);
  const [selected, setSelected] = useState(
    match?.data.length === 1 ? match.data[0] : undefined,
  );
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [retryRevision, setRetryRevision] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const focusRestoreOnSelect = useRef(false);
  const restoreButtonRef = useRef<HTMLButtonElement>(null);
  const hasStorageConflict = storageConflict !== undefined;
  const conflictWorkspaceId = storageConflict?.workspaceId;
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setLoadError(undefined);
    if (hasStorageConflict && !conflictWorkspaceId) {
      setItems([]);
    } else if (!match && !lookupError) {
      void binding.listRemovedWorkspaces!(
        {},
        { clientId, signal: abort.signal },
      ).then(
        ({ data }) => {
          if (abort.signal.aborted) return;
          if (!Array.isArray(data)) {
            setItems([]);
            return;
          }
          if (conflictWorkspaceId) {
            const target = data.find(
              (item) => item.workspaceId === conflictWorkspaceId,
            );
            setItems(target ? [target] : []);
            setSelected(target);
          } else {
            setItems(data);
          }
        },
        (err: unknown) => {
          if (!abort.signal.aborted) setLoadError(formatError(err));
        },
      );
    }
    return () => abort.abort();
  }, [
    binding,
    clientId,
    match,
    lookupError,
    retryRevision,
    hasStorageConflict,
    conflictWorkspaceId,
  ]);

  useEffect(() => {
    if (!focusRestoreOnSelect.current || !selected) return;
    focusRestoreOnSelect.current = false;
    restoreButtonRef.current?.focus();
  }, [selected]);

  async function restore() {
    const abort = lifetime.current;
    if (
      !selected ||
      pending ||
      pendingRef.current ||
      !abort ||
      abort.signal.aborted
    )
      return;
    pendingRef.current = true;
    setPending(true);
    setActionError(undefined);
    try {
      const item = await binding.restoreWorkspace!(
        {
          workspaceId: selected.workspaceId,
          ...(match && { localPath: match.localPath }),
        },
        { clientId, signal: abort.signal },
      );
      if (!abort.signal.aborted) await onRestored(item);
    } catch (err) {
      if (abort.signal.aborted) return;
      setActionError(formatError(err));
      if (!match) {
        setSelected(undefined);
        setRetryRevision((value) => value + 1);
      }
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  const [previouslyFocused] = useState(
    () => returnFocusTo ?? (document.activeElement as HTMLElement | null),
  );
  useEffect(
    () => () => {
      setTimeout(() => {
        // Another dialog (such as the directory form after Back) already owns focus.
        if (document.querySelector('[role="dialog"]')) return;
        if (
          previouslyFocused &&
          previouslyFocused !== document.body &&
          previouslyFocused.isConnected
        ) {
          previouslyFocused.focus();
          if (document.activeElement === previouslyFocused) return;
        }
        const selectorTrigger = document.querySelector<HTMLElement>(
          '[data-web-shell-context-picker-trigger]',
        );
        if (selectorTrigger && selectorTrigger.isConnected) {
          selectorTrigger.focus();
          if (document.activeElement === selectorTrigger) return;
        }
        const fallback = fallbackFocusRef?.current;
        if (fallback && fallback.isConnected) {
          fallback.focus();
          if (document.activeElement === fallback) return;
        }
        focusFirstVisibleWorkspaceMenu();
      }, 0);
    },
    [previouslyFocused, fallbackFocusRef],
  );

  const displayError = loadError ?? actionError ?? lookupError;
  const canRetryLookup = Boolean(lookupError || (!match && loadError));
  const conflictTargetUnavailable = hasStorageConflict && items?.length === 0;
  const backButton = onBack ? (
    <Button type="button" variant="outline" disabled={pending} onClick={onBack}>
      {t('managed.workspaceBackToDirectory')}
    </Button>
  ) : undefined;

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
      >
        <DialogHeader>
          <DialogTitle>
            {t(
              selected
                ? 'managed.workspaceRestore'
                : 'managed.workspaceRemovedList',
            )}
          </DialogTitle>
          <DialogDescription>
            {conflictTargetUnavailable
              ? t('managed.workspaceStorageRestoreUnavailable')
              : selected
                ? t('managed.workspaceRestoreConfirm')
                : t('managed.workspaceRestoreChoose')}
          </DialogDescription>
        </DialogHeader>
        {hasStorageConflict && !conflictTargetUnavailable && (
          <p className="text-sm text-muted-foreground">
            {t('managed.workspaceStorageRemovedHint')}
          </p>
        )}
        {selected ? (
          <div className="text-sm">
            {selected.displayName} · <code>{selected.workspaceId}</code>
            {match && (
              <p className="text-muted-foreground">{match.localPath}</p>
            )}
          </div>
        ) : (
          <div className="grid max-h-[45dvh] gap-1 overflow-y-auto">
            {!items && !displayError && (
              <p role="status">{t('managed.loading')}</p>
            )}
            {!hasStorageConflict && items?.length === 0 && (
              <p>{t('managed.workspaceRemovedEmpty')}</p>
            )}
            {items?.map((item) => (
              <Button
                key={item.workspaceId}
                variant="ghost"
                className="h-auto justify-start whitespace-normal text-start"
                onClick={() => {
                  focusRestoreOnSelect.current = true;
                  setSelected(item);
                  setActionError(undefined);
                }}
              >
                {item.displayName} · {item.workspaceId}
              </Button>
            ))}
          </div>
        )}
        {displayError && (
          <p role="alert" className="text-sm text-destructive">
            {displayError}
          </p>
        )}
        <DialogFooter className="flex-wrap">
          <Button variant="outline" disabled={pending} onClick={onClose}>
            {t('sidebar.addWorkspaceCancel')}
          </Button>
          {canRetryLookup && !pending && (
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => {
                if (lookupError && onRetryLookup) {
                  setPending(true);
                  setActionError(undefined);
                  void onRetryLookup().then(
                    () => setPending(false),
                    (err: unknown) => {
                      setActionError(formatError(err));
                      setPending(false);
                    },
                  );
                } else {
                  setItems(undefined);
                  setLoadError(undefined);
                  setActionError(undefined);
                  setRetryRevision((value) => value + 1);
                }
              }}
            >
              {t('common.retry')}
            </Button>
          )}
          {backButton}
          {selected && !lookupError && (
            <Button
              ref={restoreButtonRef}
              disabled={pending}
              onClick={() => void restore()}
            >
              {t(pending ? 'managed.loading' : 'managed.workspaceRestore')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
