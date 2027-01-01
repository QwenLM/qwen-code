/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionTransferTarget,
  WorkspaceDaemonClient,
} from '@qwen-code/sdk/daemon';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { workspaceBasename } from '../../utils/workspace';
import { randomUUID } from '../../utils/random-uuid';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import { Spinner } from '../ui/spinner';
import type { PendingTransfer } from './session-transfer';

function DestinationSelect({
  label,
  placeholder,
  selection,
  value,
  onChange,
  options,
}: {
  label: string;
  placeholder: string;
  selection?: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ id: string; label: string }>;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Select value={value} disabled={!options.length} onValueChange={onChange}>
        <SelectTrigger
          aria-label={label}
          className="w-full min-w-0 [&_[data-slot=select-value]]:truncate"
        >
          <SelectValue placeholder={placeholder}>
            {value && (
              <span className="block truncate">{selection ?? value}</span>
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectContent
          position="popper"
          className="max-w-[var(--radix-select-trigger-width)] [overflow-wrap:anywhere]"
        >
          {options.map((option) => (
            <SelectItem key={option.id} value={option.id}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function TransferDestination({
  api,
  canListFiles,
  sessionId,
  onMove,
  onClose,
}: {
  api: WorkspaceDaemonClient;
  sessionId: string;
  canListFiles?: boolean;
  onMove: (
    request: PendingTransfer,
    cwd: string,
    titles?: Map<string, string>,
  ) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [links, setLinks] = useState<string[]>();
  const [linkName, setLinkName] = useState('');
  const [target, setTarget] = useState<DaemonSessionTransferTarget>();
  const [workspaceId, setWorkspaceId] = useState('');
  const [includeArtifacts, setIncludeArtifacts] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [titles, setTitles] = useState<Map<string, string>>();

  // Receipts carry IDs only. Titles are optional display hints, never part of
  // the move request or the saved reminder.
  useEffect(() => {
    if (!includeArtifacts || !canListFiles || !api.sessionArtifactLibrary)
      return;
    const controller = new AbortController();
    const { signal } = controller;
    void api
      .sessionArtifactLibrary(sessionId, { signal })
      .then((library) => {
        if (!signal.aborted && library.sessionId === sessionId) {
          setTitles(
            new Map(library.artifacts.map(({ id, title }) => [id, title])),
          );
        }
      })
      .catch(() => {
        // Missing metadata must not prevent a move.
      });
    return () => controller.abort();
  }, [api, sessionId, includeArtifacts, canListFiles]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const discover = async () => {
      setError(undefined);
      try {
        if (!linkName) {
          const names = await api.listSessionTransferLinks(signal);
          if (!signal.aborted) setLinks(names);
        } else {
          const receiver = await api.discoverSessionTransferTarget(
            linkName,
            signal,
          );
          if (!signal.aborted) setTarget(receiver);
        }
      } catch (err) {
        if (!signal.aborted) setError(extractErrorDetail(err));
      }
    };
    void discover();
    return () => controller.abort();
  }, [api, linkName, attempt]);

  const destination = target?.workspaces.find(
    (ws) => ws.workspaceId === workspaceId,
  );
  const loading = !error && (!links || (linkName && !target));
  const empty =
    links?.length === 0
      ? t('portable.noLinks')
      : target?.workspaces.length === 0
        ? t('portable.noTargets')
        : undefined;

  return (
    <>
      <DestinationSelect
        label={t('portable.instance')}
        placeholder={t('portable.selectInstance')}
        options={(links ?? []).map((id) => ({ id, label: id }))}
        value={linkName}
        onChange={(name) => {
          if (name === linkName) return;
          setLinkName(name);
          setTarget(undefined);
          setWorkspaceId('');
        }}
      />
      <DestinationSelect
        label={t('portable.workspace')}
        placeholder={t('portable.selectWorkspace')}
        options={(target?.workspaces ?? []).map((ws) => ({
          id: ws.workspaceId,
          label: ws.workspaceCwd,
        }))}
        value={workspaceId}
        selection={destination && workspaceBasename(destination.workspaceCwd)}
        onChange={setWorkspaceId}
      />
      {loading && (
        <p
          role="status"
          className="flex items-center gap-2 text-muted-foreground"
        >
          <Spinner />
          {t('common.loading')}
        </p>
      )}
      {(empty || error) && (
        <div className="flex items-center justify-between gap-2">
          <p
            role="alert"
            className={error ? 'text-destructive' : 'text-muted-foreground'}
          >
            {error || empty}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              if (!linkName) setLinks(undefined);
              setTarget(undefined);
              setWorkspaceId('');
              setAttempt(attempt + 1);
            }}
          >
            {t('portable.retry')}
          </Button>
        </div>
      )}
      <label className="flex items-center gap-2">
        <Checkbox
          checked={includeArtifacts}
          onCheckedChange={(value) => {
            setTitles(undefined);
            setIncludeArtifacts(value === true);
          }}
        />
        {t('portable.includeFiles')}
      </label>
      <div className="space-y-1 rounded-lg bg-muted px-3 py-2 text-xs">
        {destination && (
          <p className="font-medium">
            {t('portable.moveTo')} <bdi>{linkName}</bdi> ·{' '}
            <bdi>{destination.workspaceCwd}</bdi>
          </p>
        )}
        <p className="text-muted-foreground">
          {t(includeArtifacts ? 'portable.moveFiles' : 'portable.moveHistory')}
        </p>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button
          type="button"
          disabled={!destination}
          onClick={() => {
            if (!destination || !target) return;
            onMove(
              {
                operationId: randomUUID(),
                sessionId,
                linkName,
                receiverId: target.receiverId,
                targetWorkspaceId: destination.workspaceId,
                targetWorkspaceGeneration: destination.workspaceGeneration,
                includeArtifacts,
              },
              destination.workspaceCwd,
              includeArtifacts ? titles : undefined,
            );
          }}
        >
          {t('portable.confirmMove')}
        </Button>
      </div>
    </>
  );
}
