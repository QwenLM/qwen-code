/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';

type Settings = Awaited<ReturnType<DaemonClient['inboxPrSettings']>>;
type Workspaces = readonly { id: string; cwd: string }[];
type Row = { key: number; repo: string; workspace: string; editable: boolean };

const repositoryPattern =
  /^github\.com\/[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[\w.-]{1,100}$/i;

function validRepository(repo: string) {
  return repositoryPattern.test(repo.trim());
}

export function GitHubPrSettings({
  client,
  revision,
  workspaces,
  lockedCwd,
}: {
  client: Pick<DaemonClient, 'inboxPrSettings'>;
  revision?: number;
  workspaces: Workspaces;
  lockedCwd?: string;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<{
    client: typeof client;
    value: Settings;
  }>();
  const [failedClient, setFailedClient] = useState<typeof client | null>(null);
  useEffect(() => {
    let live = true;
    setFailedClient(null);
    if (client.inboxPrSettings)
      void client.inboxPrSettings().then(
        (value) => {
          if (live) setResult({ client, value });
        },
        (error) => {
          if (
            live &&
            (error as { status?: unknown } | undefined)?.status !== 404
          ) {
            setFailedClient(client);
          }
        },
      );
    return () => {
      live = false;
    };
  }, [client, revision]);
  const failed = failedClient === client;
  const error = failed ? (
    <p role="status">{t('eventInbox.prSettings.loadError')}</p>
  ) : null;
  if (result?.client === client) {
    return (
      <>
        {error}
        <ReviewForm
          client={client}
          initial={result.value}
          workspaces={workspaces}
          lockedCwd={lockedCwd}
        />
      </>
    );
  }
  return error;
}

function ReviewForm({
  client,
  initial,
  workspaces,
  lockedCwd,
}: Pick<
  Parameters<typeof GitHubPrSettings>[0],
  'client' | 'workspaces' | 'lockedCwd'
> & { initial: Settings }) {
  const { t } = useI18n();
  const helpId = useId();
  const modelsHelpId = useId();
  const editable = workspaces.filter((w) => !lockedCwd || w.cwd === lockedCwd);
  const canEdit = (id: string) => editable.some((w) => w.id === id);
  const eligible = (id: string) => workspaces.some((w) => w.id === id);
  const nextRowKey = useRef(0);
  const makeRow = (
    repo: string,
    workspace: string,
    isEditable: boolean,
  ): Row => ({
    key: ++nextRowKey.current,
    repo,
    workspace,
    editable: isEditable,
  });
  const rowsFrom = (value: Settings) =>
    Object.entries(value.repositories).map(([repo, workspace]) =>
      makeRow(repo, workspace, !lockedCwd || canEdit(workspace)),
    );
  const reconcileRows = useCallback(
    (value: Settings, previousRows: Row[]) => {
      const remaining = [...previousRows];
      return Object.entries(value.repositories).map(([repo, workspace]) => {
        const matchIndex = remaining.findIndex(
          (row) =>
            row.workspace === workspace &&
            row.repo.trim().toLowerCase() === repo.trim().toLowerCase(),
        );
        const editable =
          !lockedCwd ||
          workspaces.some((w) => w.cwd === lockedCwd && w.id === workspace);
        if (matchIndex >= 0) {
          const [match] = remaining.splice(matchIndex, 1);
          return { ...match, repo, workspace, editable };
        }
        return {
          key: ++nextRowKey.current,
          repo,
          workspace,
          editable,
        };
      });
    },
    [lockedCwd, workspaces],
  );
  const mergeRows = useCallback(
    (previousValue: Settings, incomingValue: Settings, currentRows: Row[]) => {
      const previous = new Map(
        Object.entries(previousValue.repositories).map(([repo, workspace]) => [
          repo.trim().toLowerCase(),
          { repo, workspace },
        ]),
      );
      const incoming = new Map(
        Object.entries(incomingValue.repositories).map(([repo, workspace]) => [
          repo.trim().toLowerCase(),
          { repo, workspace },
        ]),
      );
      const currentKeys = new Set(
        currentRows.map((row) => row.repo.trim().toLowerCase()),
      );
      const editableFor = (workspace: string) =>
        !lockedCwd ||
        workspaces.some((w) => w.cwd === lockedCwd && w.id === workspace);
      const merged: Row[] = [];
      for (const row of currentRows) {
        const key = row.repo.trim().toLowerCase();
        const previousEntry = previous.get(key);
        const incomingEntry = incoming.get(key);
        if (!previousEntry || previousEntry.workspace !== row.workspace) {
          merged.push(row);
          continue;
        }
        if (!incomingEntry) continue;
        if (
          incomingEntry.workspace === row.workspace &&
          incomingEntry.repo === row.repo
        ) {
          merged.push(row);
        } else {
          merged.push({
            ...row,
            repo: incomingEntry.repo,
            workspace: incomingEntry.workspace,
            editable: editableFor(incomingEntry.workspace),
          });
        }
      }
      for (const [key, entry] of incoming) {
        if (previous.has(key) || currentKeys.has(key)) continue;
        merged.push({
          key: ++nextRowKey.current,
          repo: entry.repo,
          workspace: entry.workspace,
          editable: editableFor(entry.workspace),
        });
      }
      return merged;
    },
    [lockedCwd, workspaces],
  );
  const [draft, setDraft] = useState(initial);
  const [rows, setRows] = useState<Row[]>(() => rowsFrom(initial));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const dirty = useRef(false);
  const lastInitial = useRef(initial);
  const baseRef = useRef(initial);
  const focusTargets = useRef(new Map<string, HTMLElement>());
  const pendingFocus = useRef<string | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const wasBusy = useRef(false);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const registerFocus =
    (key: string) => (element: HTMLInputElement | HTMLButtonElement | null) => {
      if (element) focusTargets.current.set(key, element);
      else focusTargets.current.delete(key);
    };
  const registerAdd = (element: HTMLButtonElement | null) => {
    addRef.current = element;
  };

  const allRows = rows.map((row) => [row.repo, row.workspace] as const);
  const repositoryKeys = allRows.map(([name]) => name.trim().toLowerCase());
  const shownRowsFor = (candidateRows: Row[]) => {
    const counts = new Map<string, number>();
    for (const row of candidateRows) {
      const key = row.repo.trim().toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const hiddenPreserved = (row: Row) =>
      !row.editable &&
      eligible(row.workspace) &&
      validRepository(row.repo) &&
      counts.get(row.repo.trim().toLowerCase()) === 1;
    return candidateRows.filter((row) => row.editable || !hiddenPreserved(row));
  };
  const shownRows = shownRowsFor(rows);
  const unavailablePreserved = shownRows.some(
    (row) => !row.editable && !eligible(row.workspace),
  );
  const repositories = Object.fromEntries(
    allRows.map(([, id], index) => [repositoryKeys[index]!, id]),
  );
  const invalidMappings = rows.some((row) =>
    row.editable ? !canEdit(row.workspace) : !eligible(row.workspace),
  );
  const duplicateRepositories =
    Object.keys(repositories).length !== rows.length;
  const invalidRepositories = rows.some((row) => !validRepository(row.repo));
  const invalidLimit =
    !Number.isInteger(draft.maxConcurrentTasks) ||
    draft.maxConcurrentTasks < 1 ||
    draft.maxConcurrentTasks > 16;
  const invalid =
    !editable.length ||
    unavailablePreserved ||
    invalidMappings ||
    duplicateRepositories ||
    invalidRepositories ||
    invalidLimit ||
    !draft.models.length ||
    (draft.enabled &&
      (!rows.length || !draft.models.includes(draft.modelServiceId)));
  const reason = !editable.length
    ? t('eventInbox.prSettings.noWorkspaces')
    : unavailablePreserved
      ? t('eventInbox.prSettings.blocked')
      : invalidMappings
        ? t('eventInbox.prSettings.invalidMappings')
        : duplicateRepositories
          ? t('eventInbox.prSettings.invalidDuplicate')
          : invalidRepositories
            ? t('eventInbox.prSettings.invalidRepository')
            : invalidLimit
              ? t('eventInbox.prSettings.invalidLimit')
              : draft.enabled && !rows.length
                ? t('eventInbox.prSettings.invalidNoRepositories')
                : draft.enabled &&
                    draft.models.length > 0 &&
                    !draft.models.includes(draft.modelServiceId)
                  ? t('eventInbox.prSettings.invalidModel')
                  : '';
  const describedBy =
    [reason ? helpId : '', !draft.models.length ? modelsHelpId : '']
      .filter(Boolean)
      .join(' ') || undefined;

  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    pendingFocus.current = null;
    const target =
      pending === 'add' ? addRef.current : focusTargets.current.get(pending);
    if (target && !(target as HTMLButtonElement).disabled) {
      target.focus();
      return;
    }
    if (addRef.current && !addRef.current.disabled) {
      addRef.current.focus();
      return;
    }
    formRef.current?.focus();
  }, [rows]);

  useEffect(() => {
    const finished = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!finished) return;
    const target = restoreFocus.current;
    restoreFocus.current = null;
    if (
      target?.isConnected &&
      formRef.current?.contains(target) &&
      !(target as HTMLButtonElement).disabled
    ) {
      target.focus();
      return;
    }
    if (formRef.current && !formRef.current.contains(document.activeElement))
      formRef.current.focus();
  }, [busy]);

  useEffect(() => {
    if (lastInitial.current === initial) return;
    lastInitial.current = initial;
    setStatus('');
    const previousValue = baseRef.current;
    baseRef.current = initial;
    if (dirty.current) {
      setDraft((previous) => ({
        ...previous,
        revision: initial.revision,
        models: initial.models,
        enabled:
          previous.enabled === previousValue.enabled
            ? initial.enabled
            : previous.enabled,
        modelServiceId:
          previous.modelServiceId === previousValue.modelServiceId
            ? initial.modelServiceId
            : previous.modelServiceId,
        maxConcurrentTasks:
          previous.maxConcurrentTasks === previousValue.maxConcurrentTasks
            ? initial.maxConcurrentTasks
            : previous.maxConcurrentTasks,
        repositories: initial.repositories,
      }));
      setRows((previous) => mergeRows(previousValue, initial, previous));
      return;
    }
    setDraft(initial);
    setRows((previous) => reconcileRows(initial, previous));
  }, [initial, reconcileRows, mergeRows]);

  function editDraft(next: Settings) {
    dirty.current = true;
    setDraft(next);
    setStatus('');
  }
  function editRows(next: Row[]) {
    dirty.current = true;
    setRows(next);
    setStatus('');
  }
  function addRow() {
    if (!editable.length) return;
    const row = makeRow('', '', true);
    pendingFocus.current = `repo:${row.key}`;
    editRows([...rows, row]);
  }
  function removeRow(row: Row) {
    const index = shownRows.findIndex((candidate) => candidate.key === row.key);
    const remaining = rows.filter((candidate) => candidate.key !== row.key);
    const remainingShown = shownRowsFor(remaining);
    const next = remainingShown[index];
    pendingFocus.current = next ? `remove:${next.key}` : 'add';
    editRows(remaining);
  }

  return (
    <details className="rounded-md border p-2 text-sm">
      <summary className="cursor-pointer">
        {t('eventInbox.prSettings.title')}
      </summary>
      <form
        ref={formRef}
        tabIndex={-1}
        aria-busy={busy}
        onSubmit={async (e) => {
          e.preventDefault();
          if (invalid || busy) return;
          const active = document.activeElement;
          restoreFocus.current = active instanceof HTMLElement ? active : null;
          setBusy(true);
          try {
            const { revision, enabled, modelServiceId, maxConcurrentTasks } =
              draft;
            const value = await client.inboxPrSettings({
              revision,
              enabled,
              modelServiceId,
              maxConcurrentTasks,
              repositories,
            });
            setDraft(value);
            setRows(reconcileRows(value, rows));
            baseRef.current = value;
            dirty.current = false;
            setStatus(t('eventInbox.prSettings.saved'));
          } catch {
            setStatus(t('eventInbox.prSettings.error'));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset className="grid min-w-0 grid-cols-1 gap-2 py-2 [overflow-wrap:anywhere]">
          <label className="flex min-w-0 items-center gap-2">
            <Checkbox
              checked={draft.enabled}
              disabled={busy}
              onCheckedChange={(checked) => {
                editDraft({ ...draft, enabled: checked === true });
              }}
            />
            <span className="min-w-0 break-all">
              {t('eventInbox.prSettings.enable')}
            </span>
          </label>
          <label className="grid min-w-0 gap-1">
            {t('eventInbox.prSettings.model')}
            <select
              aria-label={t('eventInbox.prSettings.model')}
              className="max-w-full min-h-9 rounded-md border bg-background"
              value={draft.modelServiceId}
              disabled={busy}
              onChange={(e) => {
                editDraft({ ...draft, modelServiceId: e.target.value });
              }}
            >
              <option value="">—</option>
              {draft.models.map((id) => (
                <option key={id}>{id}</option>
              ))}
            </select>
          </label>
          {!draft.models.length && (
            <p id={modelsHelpId} className="text-xs text-muted-foreground">
              {t('eventInbox.prSettings.modelsEmpty')}
            </p>
          )}
          <label className="grid min-w-0 gap-1">
            {t('eventInbox.prSettings.limit')}
            <Input
              type="number"
              min={1}
              max={16}
              required
              disabled={busy}
              value={
                Number.isNaN(draft.maxConcurrentTasks)
                  ? ''
                  : draft.maxConcurrentTasks
              }
              onChange={(e) => {
                editDraft({
                  ...draft,
                  maxConcurrentTasks:
                    e.target.value === '' ? Number.NaN : Number(e.target.value),
                });
              }}
            />
          </label>
          {shownRows.map((row, index) => {
            const workspaceUnavailable =
              row.workspace !== '' &&
              !editable.some((w) => w.id === row.workspace);
            return (
              <fieldset key={row.key} className="min-w-0 space-y-1">
                <legend className="text-xs text-muted-foreground">
                  {t('eventInbox.prSettings.mapping', { index: index + 1 })}
                </legend>
                {!row.editable ? (
                  <div className="flex flex-wrap items-center gap-1">
                    <span>
                      {row.repo} — {row.workspace}
                      {!eligible(row.workspace)
                        ? ` · ${t('eventInbox.prSettings.unavailable')}`
                        : ''}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={t('eventInbox.prSettings.removeMapping', {
                        index: index + 1,
                        repo: row.repo,
                      })}
                      ref={registerFocus(`remove:${row.key}`)}
                      disabled={busy}
                      onClick={() => removeRow(row)}
                    >
                      −
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    <Input
                      required
                      disabled={busy}
                      aria-label={t('eventInbox.prSettings.repositoryLabel')}
                      ref={registerFocus(`repo:${row.key}`)}
                      placeholder="github.com/owner/repo"
                      value={row.repo}
                      onChange={(e) =>
                        editRows(
                          rows.map((candidate) =>
                            candidate.key === row.key
                              ? { ...candidate, repo: e.target.value }
                              : candidate,
                          ),
                        )
                      }
                    />
                    <select
                      required
                      aria-label={t('eventInbox.prTasks.workspace')}
                      className="max-w-full rounded-md border bg-background"
                      value={row.workspace}
                      disabled={busy}
                      onChange={(e) =>
                        editRows(
                          rows.map((candidate) =>
                            candidate.key === row.key
                              ? { ...candidate, workspace: e.target.value }
                              : candidate,
                          ),
                        )
                      }
                    >
                      <option value="">—</option>
                      {workspaceUnavailable && (
                        <option value={row.workspace} disabled>
                          {row.workspace} —{' '}
                          {t('eventInbox.prSettings.unavailable')}
                        </option>
                      )}
                      {editable.map((w) => (
                        <option key={w.id} value={w.id}>
                          {w.cwd}
                        </option>
                      ))}
                    </select>
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={t('eventInbox.prSettings.removeMapping', {
                        index: index + 1,
                        repo: row.repo,
                      })}
                      ref={registerFocus(`remove:${row.key}`)}
                      disabled={busy}
                      onClick={() => removeRow(row)}
                    >
                      −
                    </Button>
                  </div>
                )}
              </fieldset>
            );
          })}
          <Button
            type="button"
            variant="outline"
            ref={registerAdd}
            disabled={busy || !editable.length}
            onClick={addRow}
          >
            {t('eventInbox.prSettings.addMapping')}
          </Button>
          {reason && (
            <p id={helpId} className="text-xs text-muted-foreground">
              {reason}
            </p>
          )}
          <Button
            className="h-auto whitespace-normal"
            type="submit"
            disabled={invalid}
            aria-describedby={describedBy}
          >
            {t('eventInbox.prSettings.save')}
          </Button>
        </fieldset>
        <span role="status">{status}</span>
      </form>
    </details>
  );
}
