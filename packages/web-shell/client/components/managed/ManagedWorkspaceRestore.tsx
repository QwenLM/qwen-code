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

export function ManagedDirectoryImport({
  binding,
  clientId,
  onRestored,
  canRestore,
  onAdd,
  ...props
}: RestoreProps &
  ComponentProps<typeof AddWorkspaceDialog> & { canRestore: boolean }) {
  const [match, setMatch] = useState<{ localPath: string; data: Removed[] }>();
  const lookup = useRef<AbortController | undefined>(undefined);
  const restoring = useRef(false);
  useEffect(() => () => lookup.current?.abort(), [binding, clientId]);
  if (match)
    return (
      <ManagedWorkspaceRestore
        binding={binding}
        clientId={clientId}
        onRestored={onRestored}
        onClose={props.onClose}
        match={match}
      />
    );
  if (!canRestore) return <AddWorkspaceDialog {...props} onAdd={onAdd} />;
  return (
    <AddWorkspaceDialog
      {...props}
      onClose={() => {
        lookup.current?.abort();
        if (!restoring.current) props.onClose();
      }}
      onAdd={async (path, persist, name) => {
        const abort = new AbortController();
        lookup.current = abort;
        const localPath = path.replace(/\/+$/, '') || '/';
        const { data } = await binding.listRemovedWorkspaces!(
          { localPath },
          { clientId, signal: abort.signal },
        );
        if (abort.signal.aborted) return;
        if (data.length) {
          // AddWorkspaceDialog closes after every resolved submission, including this handoff.
          restoring.current = true;
          setMatch({ localPath, data });
          return;
        }
        await onAdd(path, persist, name);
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
}: RestoreProps & {
  onClose: () => void;
  match?: { localPath: string; data: Removed[] };
}) {
  const { t } = useI18n();
  const [items, setItems] = useState(match?.data);
  const [selected, setSelected] = useState(
    match?.data.length === 1 ? match.data[0] : undefined,
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const lifetime = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    if (!match)
      void binding.listRemovedWorkspaces!(
        {},
        { clientId, signal: abort.signal },
      ).then(
        ({ data }) => {
          if (!abort.signal.aborted) setItems(data);
        },
        (err: unknown) => {
          if (!abort.signal.aborted) setError(String(err));
        },
      );
    return () => abort.abort();
  }, [binding, clientId, match]);
  async function restore() {
    const abort = lifetime.current;
    if (!selected || pending || !abort || abort.signal.aborted) return;
    setPending(true);
    setError(undefined);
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
      setError(String(err));
      setPending(false);
    }
  }
  const [previouslyFocused] = useState(
    () => document.activeElement as HTMLElement | null,
  );
  useEffect(
    () => () => {
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    },
    [previouslyFocused],
  );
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
            {!items && !error && <p role="status">{t('managed.loading')}</p>}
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
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            {t('sidebar.addWorkspaceCancel')}
          </Button>
          {selected && (
            <Button disabled={pending} onClick={() => void restore()}>
              {t(pending ? 'managed.loading' : 'managed.workspaceRestore')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
