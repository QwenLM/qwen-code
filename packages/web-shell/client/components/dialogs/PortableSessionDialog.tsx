/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DownloadIcon } from 'lucide-react';
import type { DaemonSessionBundleSummary } from '@qwen-code/sdk/daemon';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { downloadBlobFile } from '../artifacts/artifactUtils';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Spinner } from '../ui/spinner';
import { DialogShell } from './DialogShell';
import { ImportSessionsDialog } from './ImportSessionsDialog';
import { SessionFileSummary } from './SessionFileSummary';
import type { PortableAction, PortableProps } from './portable-session';

export function PortableSessionDialog({
  action,
  ...props
}: PortableProps & { action: PortableAction }) {
  const { t } = useI18n();
  const method = {
    export: 'exportSessionBundle',
    import: 'importSessions',
  } as const;
  const feature = {
    export: 'workspace_session_bundle_export_v1',
    import: 'workspace_session_import_v1',
  }[action.kind];
  if (
    !props.features?.includes(feature) ||
    !props.workspaces.some(
      (ws) =>
        ws.id === action.workspace.id &&
        ws.workspaceGeneration === action.workspace.workspaceGeneration,
    ) ||
    typeof props.client.workspaceById?.(action.workspace.id)?.[
      method[action.kind]
    ] !== 'function'
  ) {
    return (
      <DialogShell title={t(`portable.${action.kind}`)} onClose={props.onClose}>
        <p role="alert" className="text-sm text-destructive">
          {t('portable.unavailable')}
        </p>
      </DialogShell>
    );
  }
  return action.kind === 'import' ? (
    <ImportSessionsDialog {...props} action={action} />
  ) : (
    <ExportSessionDialog {...props} action={action} />
  );
}

function ExportSessionDialog({
  action,
  client,
  features,
  onClose,
}: PortableProps & { action: Extract<PortableAction, { kind: 'export' }> }) {
  const { t } = useI18n();
  const canInclude = features?.includes(
    'workspace_session_bundle_export_files_v1',
  );
  const [includeArtifacts, setIncludeArtifacts] = useState(false);
  const [downloaded, setDownloaded] = useState<DaemonSessionBundleSummary>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const download = async () => {
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError(undefined);
    try {
      const bundle = await client
        .workspaceById(action.workspace.id)
        .exportSessionBundle(action.sessionId, {
          workspaceGeneration: action.workspace.workspaceGeneration,
          includeArtifacts,
          signal: controller.signal,
        });
      const blob = await new Response(bundle.body).blob();
      if (controller.signal.aborted) return;
      const saved = await downloadBlobFile(
        blob,
        bundle.filename,
        controller.signal,
      );
      if (!saved || controller.signal.aborted) return;
      setDownloaded(bundle.summary);
    } catch (err) {
      if (!controller.signal.aborted) setError(extractErrorDetail(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <DialogShell
      title={t('portable.export')}
      subtitle={
        downloaded
          ? undefined
          : t(canInclude ? 'portable.exportFilesHint' : 'portable.exportHint')
      }
      size="sm"
      onClose={onClose}
      aria-busy={busy}
    >
      <div className="flex flex-col gap-4 text-sm">
        {canInclude && !downloaded && (
          <label className="flex items-center gap-2">
            <Checkbox
              checked={includeArtifacts}
              disabled={busy}
              onCheckedChange={(value) => setIncludeArtifacts(value === true)}
            />
            {t('portable.exportFiles')}
          </label>
        )}
        {downloaded && (
          <div
            role="status"
            className="max-h-[38dvh] space-y-2 overflow-y-auto"
          >
            <p>{t('portable.downloaded')}</p>
            {includeArtifacts && (
              <SessionFileSummary
                artifacts={downloaded.artifacts}
                artifactMode={downloaded.artifactMode}
                mode="export"
              />
            )}
          </div>
        )}
        {includeArtifacts && !canInclude && !downloaded && (
          <p role="alert" className="text-destructive">
            {t('portable.unavailable')}
          </p>
        )}
        {error && (
          <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t(downloaded ? 'common.close' : 'common.cancel')}
          </Button>
          {!downloaded && (
            <Button
              type="button"
              onClick={() => void download()}
              disabled={busy || (includeArtifacts && !canInclude)}
            >
              {busy ? <Spinner /> : <DownloadIcon />}
              {t(busy ? 'common.downloading' : 'portable.download')}
            </Button>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
