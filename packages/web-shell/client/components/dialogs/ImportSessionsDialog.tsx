/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  DaemonHttpError,
  type DaemonSessionBundleSummary,
  type DaemonSessionImportResult,
} from '@qwen-code/sdk/daemon';
import { FileUpIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { randomUUID } from '../../utils/random-uuid';
import { workspaceLabel } from '../../utils/workspace';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { DialogShell } from './DialogShell';
import { SessionFileSummary } from './SessionFileSummary';
import { Checkbox } from '../ui/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';
import {
  pendingImports,
  updateImports,
  type PortableAction,
  type PortableProps,
} from './portable-session';

interface ImportRow {
  operationId: string;
  file?: File;
  summary?: DaemonSessionBundleSummary;
  regenerate?: boolean;
  includeArtifacts?: boolean;
  canChooseFiles?: boolean;
  invalid?: string;
  result?: DaemonSessionImportResult;
  error?: string;
}

function hasFiles(row: ImportRow) {
  return row.summary?.artifacts.some((a) => a.status === 'included') ?? false;
}

function canUpload(row: ImportRow) {
  return Boolean(
    row.file && !row.invalid && (!row.result || row.result.status === 'failed'),
  );
}

async function inspect(
  file: File,
  operationId = randomUUID(),
): Promise<ImportRow> {
  if (/\.jsonl$/i.test(file.name)) return { operationId, file };
  try {
    const { previewSessionBundle } = await import('@qwen-code/sdk/daemon');
    return { operationId, file, summary: await previewSessionBundle(file) };
  } catch (error) {
    return { operationId, file, invalid: extractErrorDetail(error) };
  }
}

export function ImportSessionsDialog({
  action,
  client,
  features,
  baseUrl,
  workspaces,
  onClose,
  onRefresh,
  onOpenSession,
}: PortableProps & { action: Extract<PortableAction, { kind: 'import' }> }) {
  const { t } = useI18n();
  const [target, setTarget] = useState(action.workspace);
  const [regenerate, setRegenerate] = useState(false);
  const [includeArtifacts, setIncludeArtifacts] = useState(false);
  const canInclude = features?.includes('workspace_session_import_files_v1');
  const [rows, setRows] = useState<ImportRow[]>(
    () => action.pending ?? pendingImports(baseUrl, action.workspace.id),
  );
  const [submitted, setSubmitted] = useState(rows.length > 0);
  const [busy, setBusy] = useState(false);
  const [lookupIds, setLookupIds] = useState(() =>
    rows.length ? rows.map((row) => row.operationId) : undefined,
  );
  const upload = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => upload.current?.abort(), []);
  const input = useRef<HTMLInputElement>(null);
  const current = workspaces.some(
    (ws) =>
      ws.id === target.id &&
      ws.workspaceGeneration === target.workspaceGeneration,
  );
  const eligible = rows.filter(canUpload);
  const wantsFiles = (row: ImportRow) =>
    hasFiles(row) && (row.includeArtifacts ?? includeArtifacts);
  const filesUnavailable = !canInclude && eligible.some(wantsFiles);
  const unresolved = rows.filter(
    (row) =>
      !row.invalid &&
      ((!row.file && !row.result) || row.result?.status === 'pending'),
  );
  const checking = Boolean(lookupIds?.length);

  useEffect(() => {
    if (!lookupIds || !current) return;
    const controller = new AbortController();
    const api = client.workspaceById(target.id);
    let timer: ReturnType<typeof setTimeout>;
    async function lookup(ids: string[]) {
      const pending: string[] = [];
      for (const operationId of ids) {
        if (controller.signal.aborted) return;
        let value: Partial<ImportRow>;
        try {
          const result = await api.getSessionImport(
            operationId,
            controller.signal,
          );
          if (controller.signal.aborted) return;
          if (result.status === 'pending' && !result.error)
            pending.push(operationId);
          if (result.status === 'succeeded') onRefresh(target.cwd);
          value = { result, error: undefined };
        } catch (error) {
          if (controller.signal.aborted) return;
          value = {
            error: extractErrorDetail(error),
            ...(error instanceof DaemonHttpError &&
            error.status === 404 &&
            (error.body as { code?: unknown } | null)?.code ===
              'operation_not_found'
              ? {
                  result: { operationId, status: 'failed' as const },
                  canChooseFiles: true,
                }
              : {}),
          };
        }
        setRows((previous) =>
          previous.map((row) =>
            row.operationId === operationId ? { ...row, ...value } : row,
          ),
        );
      }
      if (pending.length) timer = setTimeout(() => void lookup(pending), 1500);
      else setLookupIds(undefined);
    }
    void lookup(lookupIds);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [lookupIds, client, target, current, onRefresh]);

  const addFiles = async (files: File[]) => {
    if (busy || submitted || !files.length) return;
    setBusy(true);
    const added: ImportRow[] = [];
    for (const file of files) added.push(await inspect(file));
    setRows((previous) => [...previous, ...added]);
    setBusy(false);
  };

  const reselect = async (row: ImportRow, file: File) => {
    setBusy(true);
    // A rejected bundle has a receipt bound to the original bytes.
    const replace = row.result?.error?.code === 'invalid_session_bundle';
    const canChooseFiles =
      replace || (row.canChooseFiles ?? Boolean(row.invalid));
    const selected = await inspect(
      file,
      replace ? randomUUID() : row.operationId,
    );
    if (replace)
      updateImports(baseUrl, target.id, { finished: [row.operationId] });
    setRows((previous) =>
      previous.map((item) =>
        item === row
          ? {
              ...selected,
              regenerate: item.regenerate,
              includeArtifacts: canChooseFiles ? false : item.includeArtifacts,
              canChooseFiles,
            }
          : item,
      ),
    );
    setBusy(false);
  };

  const submit = async (batch: ImportRow[]) => {
    const controller = new AbortController();
    upload.current = controller;
    setBusy(true);
    setSubmitted(true);
    const api = client.workspaceById(target.id);
    for (const row of batch) {
      const { file, operationId } = row;
      if (!file) continue;
      const options = {
        operationId,
        regenerate: row.regenerate ?? regenerate,
        includeArtifacts: wantsFiles(row),
      };
      updateImports(baseUrl, target.id, options);
      let result: DaemonSessionImportResult | undefined;
      let error: string | undefined;
      try {
        [result] = await api.importSessions([{ file, operationId }], {
          signal: controller.signal,
          workspaceGeneration: target.workspaceGeneration,
          idPolicy: options.regenerate ? 'regenerate' : 'preserve',
          includeArtifacts: options.includeArtifacts,
        });
      } catch (err) {
        // The SDK returns a pending receipt for an unconfirmed upload.
        result = { operationId, status: 'failed' };
        error = extractErrorDetail(err);
      }
      if (controller.signal.aborted) return;
      setRows((previous) =>
        previous.map((row) =>
          row.operationId === operationId
            ? { ...row, ...options, canChooseFiles: false, result, error }
            : row,
        ),
      );
      if (result?.status === 'succeeded') onRefresh(target.cwd);
    }
    setBusy(false);
  };
  const close = () => {
    if (submitted && !busy && !checking) {
      const finished = rows
        .filter(
          (row) =>
            row.result?.status === 'succeeded' ||
            row.result?.status === 'failed',
        )
        .map((row) => row.operationId);
      updateImports(baseUrl, target.id, { finished });
    }
    onClose();
  };
  return (
    <DialogShell
      title={t('portable.import')}
      subtitle={submitted ? undefined : t('portable.importHint')}
      onClose={close}
      aria-busy={busy || checking}
    >
      <div className="flex min-h-0 flex-col gap-3 text-sm">
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">
            {t('portable.workspace')}
          </span>
          <Select
            value={current ? target.id : ''}
            disabled={busy || submitted}
            onValueChange={(id) => {
              const workspace = workspaces.find((ws) => ws.id === id);
              if (!workspace) return;
              setTarget(workspace);
              const saved = pendingImports(baseUrl, workspace.id);
              if (saved.length) {
                setIncludeArtifacts(false);
                setRows(saved);
                setSubmitted(true);
                setLookupIds(saved.map((row) => row.operationId));
              }
            }}
          >
            <SelectTrigger
              aria-label={t('portable.workspace')}
              title={target.cwd}
              className="w-full min-w-0 [&_[data-slot=select-value]]:truncate"
            >
              <SelectValue placeholder={t('portable.workspace')} />
            </SelectTrigger>
            <SelectContent
              position="popper"
              className="max-w-[var(--radix-select-trigger-width)] [overflow-wrap:anywhere]"
            >
              {workspaces.map((ws) => (
                <SelectItem key={ws.id} value={ws.id}>
                  {workspaceLabel(ws)} · {ws.cwd}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {(!current || filesUnavailable) && (
          <p role="alert" className="text-destructive">
            {t('portable.unavailable')}
          </p>
        )}
        {!submitted && (
          <>
            <input
              ref={input}
              type="file"
              hidden
              multiple
              accept=".zip,.jsonl"
              onChange={(event) => {
                void addFiles(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = '';
              }}
            />
            <Button
              variant="outline"
              type="button"
              className="h-auto max-w-full border-dashed py-4 whitespace-normal"
              disabled={busy}
              onClick={() => input.current?.click()}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                void addFiles(Array.from(event.dataTransfer.files));
              }}
            >
              <FileUpIcon />
              <span>{t('portable.choose')}</span>
            </Button>
            <div className="flex flex-wrap gap-x-5 gap-y-3">
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={regenerate}
                  onCheckedChange={(value) => setRegenerate(value === true)}
                  disabled={busy}
                />
                {t('portable.regenerate')}
              </label>
              {canInclude && (
                <label className="flex items-center gap-2 has-disabled:text-muted-foreground">
                  <Checkbox
                    checked={includeArtifacts}
                    onCheckedChange={(value) =>
                      setIncludeArtifacts(value === true)
                    }
                    disabled={busy || !eligible.some(hasFiles)}
                  />
                  {t('portable.importFiles')}
                </label>
              )}
            </div>
          </>
        )}
        <ul
          aria-live="polite"
          className="max-h-[38dvh] min-h-16 overflow-y-auto divide-y divide-border empty:hidden"
        >
          {rows.map((row) => {
            const { result } = row;
            const openable =
              current &&
              result?.status === 'succeeded' &&
              result.workspaceId === target.id &&
              result.workspaceCwd === target.cwd &&
              result.sessionId;
            const failure = row.invalid || row.error || result?.error?.message;
            const rejected =
              result?.status === 'failed' &&
              result.error?.code === 'invalid_session_bundle';
            return (
              <li
                key={row.operationId}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <div className="min-w-0 flex-1 basis-52 space-y-1 [overflow-wrap:anywhere]">
                  <p className="font-medium">
                    {row.file?.name ?? result?.sessionId ?? row.operationId}
                  </p>
                  {failure ? (
                    <p className="text-xs text-destructive">{failure}</p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {result || (submitted && (busy || !row.file))
                        ? t(`portable.${result?.status ?? 'pending'}`)
                        : row.summary?.title}
                    </p>
                  )}
                  {row.regenerate && result?.status === 'failed' && (
                    <p className="text-xs text-muted-foreground">
                      {t('portable.regenerate')}
                    </p>
                  )}
                  {!result && row.summary && (
                    <SessionFileSummary
                      artifacts={row.summary.artifacts}
                      artifactMode={row.summary.artifactMode}
                      mode="preview"
                    />
                  )}
                  {!result &&
                    canInclude &&
                    row.canChooseFiles &&
                    hasFiles(row) && (
                      <label className="flex items-center gap-2">
                        <Checkbox
                          checked={row.includeArtifacts === true}
                          disabled={busy || checking}
                          onCheckedChange={(value) =>
                            setRows((previous) =>
                              previous.map((item) =>
                                item.operationId === row.operationId
                                  ? {
                                      ...item,
                                      includeArtifacts: value === true,
                                    }
                                  : item,
                              ),
                            )
                          }
                        />
                        {t('portable.importFiles')}
                      </label>
                    )}
                  {!result &&
                    row.file &&
                    !row.invalid &&
                    (!row.summary || hasFiles(row)) && (
                      <p className="text-xs text-muted-foreground">
                        {wantsFiles(row)
                          ? t(
                              (row.regenerate ?? regenerate)
                                ? 'portable.copyPath'
                                : 'portable.originalPaths',
                            )
                          : t('portable.historyOnly')}
                      </p>
                    )}
                  {result?.status === 'succeeded' &&
                    !!result.artifacts?.length && (
                      <SessionFileSummary
                        artifacts={result.artifacts}
                        mode="import"
                      />
                    )}
                </div>
                {!submitted && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`${t('portable.remove')} ${row.file?.name}`}
                    disabled={busy}
                    onClick={() => {
                      const next = rows.filter((item) => item !== row);
                      setRows(next);
                      if (!next.some(hasFiles)) setIncludeArtifacts(false);
                    }}
                  >
                    <XIcon />
                  </Button>
                )}
                {openable && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      close();
                      onOpenSession(openable, target.cwd);
                    }}
                  >
                    {t('portable.open')}
                  </Button>
                )}
                {submitted && !busy && !rejected && canUpload(row) && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={
                      checking || !current || (!canInclude && wantsFiles(row))
                    }
                    aria-label={`${t('portable.retry')} ${row.file?.name}`}
                    onClick={() => void submit([row])}
                  >
                    {t('portable.retry')}
                  </Button>
                )}
                {submitted &&
                  (row.invalid ||
                    rejected ||
                    (!row.file && result?.status === 'failed')) && (
                    <label className="flex w-full min-w-0 flex-wrap items-center gap-2 text-xs">
                      {t(
                        row.invalid || rejected
                          ? 'portable.replace'
                          : 'portable.reselect',
                      )}
                      <input
                        type="file"
                        accept=".zip,.jsonl"
                        disabled={busy || checking || !current}
                        className="min-w-0 max-w-full file:me-2 file:cursor-pointer file:rounded-md file:bg-muted file:px-2 file:py-1"
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0];
                          if (file) void reselect(row, file);
                          event.currentTarget.value = '';
                        }}
                      />
                    </label>
                  )}
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap justify-end gap-2">
          {(busy || checking) && <Spinner className="my-auto" />}
          <Button type="button" variant="outline" onClick={close}>
            {t(submitted ? 'common.close' : 'common.cancel')}
          </Button>
          {unresolved.length > 0 && (
            <Button
              type="button"
              disabled={!current || busy || checking}
              onClick={() =>
                setLookupIds(unresolved.map((row) => row.operationId))
              }
            >
              {t('portable.check')}
            </Button>
          )}
          {!submitted && (
            <Button
              type="button"
              disabled={
                !current ||
                busy ||
                checking ||
                !eligible.length ||
                filesUnavailable
              }
              onClick={() => void submit(eligible)}
            >
              {t('portable.import')}
            </Button>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
