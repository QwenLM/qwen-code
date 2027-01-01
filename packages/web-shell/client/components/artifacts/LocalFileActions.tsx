/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import {
  Check,
  ChevronDown,
  ExternalLink,
  FolderOpen,
  Save,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '../ui/dropdown-menu';
import type { ArtifactWorkspaceActions } from './artifact-workspace-target';
import {
  MAX_WORKSPACE_FILE_BLOB_BYTES,
  downloadWorkspaceFile,
  readWorkspaceFileAsBlob,
  workspaceFileName,
} from './artifactUtils';

type FileAction = NonNullable<ArtifactWorkspaceActions['localFileAction']>;
type Applications = NonNullable<
  Awaited<ReturnType<FileAction>>['applications']
>;

async function saveAs(path: string, actions: ArtifactWorkspaceActions) {
  const picker = (
    window as Window & {
      showSaveFilePicker?: (options: {
        suggestedName: string;
      }) => Promise<FileSystemFileHandle>;
    }
  ).showSaveFilePicker;
  if (!picker) return downloadWorkspaceFile(actions, path);
  const destination = await picker.call(window, {
    suggestedName: workspaceFileName(path) ?? path,
  });
  const blob = await readWorkspaceFileAsBlob(
    (file, opts) => actions.readFileBytes(file, opts),
    path,
    'application/octet-stream',
    { statFile: (file) => actions.stat(file) },
  );
  const writable = await destination.createWritable();
  await blob.stream().pipeTo(writable);
}

export function LocalFileActions({
  path,
  sizeBytes,
  actions,
}: {
  path: string;
  sizeBytes?: number;
  actions: ArtifactWorkspaceActions;
}) {
  const { t } = useI18n();
  const [apps, setApps] = useState<Applications>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const action =
    /\.(mp4|m4v|mov|webm|mkv|avi|mp3|m4a|wav|aac|flac|ogg|opus|png|jpe?g|gif|webp|bmp|tiff?|avif|heic|pdf|docx?|xlsx?|pptx?)$/i.test(
      path,
    )
      ? actions.localFileAction
      : undefined;

  useEffect(() => {
    if (!action) return;
    let cancelled = false;
    setApps(undefined);
    void action({ path, action: 'applications' }).then(
      (result) => {
        if (!cancelled) setApps(result.applications ?? []);
      },
      () => {
        if (!cancelled) setApps([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [action, path]);

  if (!action) return null;
  const preferred = apps?.find((app) => app.isDefault);
  async function run(work: () => Promise<unknown>) {
    setError(undefined);
    setBusy(true);
    try {
      await work();
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-2 flex flex-wrap items-center justify-end gap-y-1">
      {error && (
        <span
          role="alert"
          className="mr-auto break-all text-xs text-destructive"
        >
          {error}
        </span>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-r-none"
        disabled={busy}
        title={preferred?.name ?? t('artifact.openWith')}
        onClick={() => void run(() => action({ path, action: 'open' }))}
      >
        {preferred?.icon ? (
          <img
            className="size-4"
            alt=""
            src={`data:image/png;base64,${preferred.icon}`}
          />
        ) : (
          <ExternalLink />
        )}
        {t('common.open')}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="rounded-l-none border-l-0"
            disabled={busy}
            aria-label={t('artifact.openWith')}
          >
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-max min-w-44 max-w-[min(18rem,85vw)]"
        >
          {!apps && (
            <DropdownMenuItem disabled>{t('common.loading')}</DropdownMenuItem>
          )}
          {apps?.map((app) => (
            <DropdownMenuItem
              key={app.id}
              onSelect={() =>
                void run(() =>
                  action({ path, action: 'open', applicationId: app.id }),
                )
              }
            >
              {app.icon && (
                <img
                  className="size-4"
                  alt=""
                  src={`data:image/png;base64,${app.icon}`}
                />
              )}
              <span className="truncate">{app.name}</span>
              {app.isDefault && <Check className="ml-auto" />}
            </DropdownMenuItem>
          ))}
          {apps?.length !== 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem
            onSelect={() => void run(() => action({ path, action: 'reveal' }))}
          >
            <FolderOpen />
            {t('artifact.openFolder')}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={
              sizeBytes !== undefined &&
              sizeBytes > MAX_WORKSPACE_FILE_BLOB_BYTES
            }
            onSelect={() => void run(() => saveAs(path, actions))}
          >
            <Save />
            {t('artifact.saveAs')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
