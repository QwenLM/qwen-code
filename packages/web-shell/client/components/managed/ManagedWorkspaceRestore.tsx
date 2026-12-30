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
  onRestored: (workspace: ManagedAgentWorkspace) => void;
};

type Handoff =
  | { kind: 'match'; localPath: string; data: Removed[] }
  | { kind: 'lookup-error'; message: string };

const formatError = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

function focusFirstVisibleWorkspaceMenu() {
  Array.from(
    document.querySelectorAll<HTMLElement>('[data-managed-workspace-menu]'),
  )
    .find((el) => el.isConnected && !el.closest('[hidden]'))
    ?.focus();
}

export function ManagedDirectoryImport({
  binding,
  clientId,
  onRestored,
  canRestore,
  onAdd,
  ...props
}: RestoreProps &
  ComponentProps<typeof AddWorkspaceDialog> & { canRestore: boolean }) {
  const [handoff, setHandoff] = useState<Handoff | null>();
  const pendingAdd = useRef<
    { path: string; persist: boolean; name?: string } | undefined
  >(undefined);
  const lookup = useRef<AbortController | undefined>(undefined);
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
    if (data.length) {
      restoring.current = true;
      setHandoff({ kind: 'match', localPath, data });
      return;
    }
    await onAdd(add.path, add.persist, add.name);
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

  async function createAnyway() {
    const add = pendingAdd.current;
    if (!add) return;
    restoring.current = false;
    lookup.current?.abort();
    await onAdd(add.path, add.persist, add.name);
    setHandoff(null);
    props.onClose();
  }

  if (handoff === null) return null;

  if (handoff) {
    return (
      <ManagedWorkspaceRestore
        key={
          handoff.kind === 'match'
            ? `match:${handoff.localPath}`
            : 'lookup-error'
        }
        binding={binding}
        clientId={clientId}
        onRestored={onRestored}
        onClose={() => {
          restoring.current = false;
          props.onClose();
        }}
        match={handoff.kind === 'match' ? handoff : undefined}
        lookupError={
          handoff.kind === 'lookup-error' ? handoff.message : undefined
        }
        onCreateAnyway={createAnyway}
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
      onClose={() => {
        lookup.current?.abort();
        if (!restoring.current) props.onClose();
      }}
      onAdd={(path, persist, name) => {
        pendingAdd.current = { path, persist, name };
        return runLookup(true);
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
  onCreateAnyway,
  onRetryLookup,
}: RestoreProps & {
  onClose: () => void;
  match?: { localPath: string; data: Removed[] };
  lookupError?: string;
  onCreateAnyway?: () => Promise<void>;
  onRetryLookup?: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [items, setItems] = useState(match?.data);
  const [selected, setSelected] = useState(
    match?.data.length === 1 ? match.data[0] : undefined,
  );
  const [pending, setPending] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [retryRevision, setRetryRevision] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    setLoadError(undefined);
    if (!match && !lookupError)
      void binding.listRemovedWorkspaces!(
        {},
        { clientId, signal: abort.signal },
      ).then(
        ({ data }) => {
          if (!abort.signal.aborted) setItems(data);
        },
        (err: unknown) => {
          if (!abort.signal.aborted) setLoadError(formatError(err));
        },
      );
    return () => abort.abort();
  }, [binding, clientId, match, lookupError, retryRevision]);

  async function restore() {
    const abort = lifetime.current;
    if (!selected || pending || !abort || abort.signal.aborted) return;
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
      if (!abort.signal.aborted) onRestored(item);
    } catch (err) {
      setActionError(formatError(err));
      setPending(false);
    }
  }

  const [previouslyFocused] = useState(
    () => document.activeElement as HTMLElement | null,
  );
  useEffect(
    () => () => {
      setTimeout(() => {
        if (previouslyFocused?.isConnected) previouslyFocused.focus();
        else focusFirstVisibleWorkspaceMenu();
      }, 0);
    },
    [previouslyFocused],
  );

  const displayError = actionError ?? loadError ?? lookupError;
  const canRetryLookup = Boolean(lookupError || (!match && loadError));
  const createAnywayButton =
    onCreateAnyway && (match || lookupError) ? (
      <Button
        type="button"
        variant="secondary"
        disabled={pending}
        onClick={() => {
          setPending(true);
          setActionError(undefined);
          void onCreateAnyway().catch((err: unknown) => {
            setActionError(formatError(err));
            setPending(false);
          });
        }}
      >
        {t('managed.workspaceCreateAnyway')}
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
            {selected
              ? t('managed.workspaceRestoreConfirm')
              : t('managed.workspaceRestoreChoose')}
          </DialogDescription>
        </DialogHeader>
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
            {items?.length === 0 && <p>{t('managed.workspaceEmpty')}</p>}
            {items?.map((item) => (
              <Button
                key={item.workspaceId}
                variant="ghost"
                className="h-auto justify-start whitespace-normal text-start"
                onClick={() => setSelected(item)}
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
                  setRetryRevision((value) => value + 1);
                }
              }}
            >
              {t('common.retry')}
            </Button>
          )}
          {createAnywayButton}
          {selected && !lookupError && (
            <Button disabled={pending} onClick={() => void restore()}>
              {t(pending ? 'managed.loading' : 'managed.workspaceRestore')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
