import { useCallback, useEffect, useRef, useState } from 'react';
import { extractErrorDetail } from '../../utils/errorDetail';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context.js';
import type { ArtifactWorkspaceActions } from './artifact-workspace-target.js';
import {
  isArtifactContentReadBlocked,
  type WebShellSessionArtifact,
} from './session-artifact-contract';
import {
  savedWebPreviewFilename,
  triggerBlobDownload,
} from './artifact-download-utils';
import {
  downloadWorkspaceFile,
  isArtifactSnapshotUnavailableError,
  isWebPreviewSnapshotArtifact,
} from './artifactUtils';

function canDownloadWorkspaceArtifact(
  artifact: WebShellSessionArtifact,
): artifact is WebShellSessionArtifact & { workspacePath: string } {
  if (isArtifactContentReadBlocked(artifact)) {
    return false;
  }
  return (
    artifact.storage === 'workspace' &&
    (artifact.status === 'available' || artifact.status === 'changed') &&
    Boolean(artifact.workspacePath)
  );
}

export function useArtifactCardDownload({
  artifact,
  sourceSessionId,
  workspaceCwd,
  workspaceActions,
  onDownloadArtifact,
  t,
  onError,
}: {
  artifact: WebShellSessionArtifact;
  sourceSessionId: string | undefined;
  workspaceCwd: string | undefined;
  workspaceActions: ArtifactWorkspaceActions | undefined;
  onDownloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const workspace = useOptionalWorkspaceRuntime();
  const [downloading, setDownloading] = useState(false);
  const downloadingRef = useRef(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const ownerRef = useRef<object | undefined>(undefined);

  const linkedSource = artifact.linkedSource;
  const downloadTarget = linkedSource ? linkedSource.artifact : artifact;

  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    mountedRef.current = true;
    if (downloadingRef.current) {
      downloadingRef.current = false;
      setDownloading(false);
    }
    return () => {
      mountedRef.current = false;
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
      }
      abortRef.current?.abort();
      abortRef.current = undefined;
    };
  }, [artifact.id, downloadTarget?.id, sourceSessionId]);

  const workspaceClient = workspace?.client;
  const snapshotWorkspaceAllowed =
    !workspaceCwd || !workspace?.capabilities || Boolean(workspaceActions);
  const canReadSnapshot =
    snapshotWorkspaceAllowed &&
    Boolean(sourceSessionId) &&
    Boolean(workspaceClient) &&
    typeof workspaceClient?.readSessionArtifactContent === 'function';
  const canCustomDownload =
    Boolean(onDownloadArtifact) &&
    downloadTarget !== undefined &&
    downloadTarget.canReadContent === true &&
    !isArtifactContentReadBlocked(downloadTarget) &&
    linkedSource?.state !== 'missing';
  const canWorkspaceDownload =
    downloadTarget !== undefined &&
    canDownloadWorkspaceArtifact(downloadTarget) &&
    Boolean(workspaceActions) &&
    linkedSource?.state !== 'missing';
  const snapshotDownloadable =
    !linkedSource &&
    !isArtifactContentReadBlocked(artifact) &&
    artifact.storage === 'published' &&
    artifact.status === 'available' &&
    isWebPreviewSnapshotArtifact(artifact) &&
    canReadSnapshot;

  const downloadable =
    canCustomDownload || canWorkspaceDownload || snapshotDownloadable;

  const handleDownload = useCallback(async () => {
    if (downloadingRef.current || !downloadable) return;
    if (
      downloadTarget &&
      (canCustomDownload ||
        (workspaceActions && canDownloadWorkspaceArtifact(downloadTarget)))
    ) {
      downloadingRef.current = true;
      setDownloading(true);
      try {
        if (canCustomDownload && onDownloadArtifact) {
          await onDownloadArtifact(downloadTarget);
        } else if (
          workspaceActions &&
          canDownloadWorkspaceArtifact(downloadTarget)
        ) {
          await downloadWorkspaceFile(
            workspaceActions,
            downloadTarget.workspacePath,
            downloadTarget.mimeType,
            () => !mountedRef.current,
          );
        }
      } catch (error) {
        if (!mountedRef.current) return;
        const message = t('common.downloadFailed', {
          message: extractErrorDetail(error),
        });
        if (onError) {
          onError(new Error(message, { cause: error }), message);
        } else {
          console.error(message, error);
        }
      } finally {
        downloadingRef.current = false;
        if (mountedRef.current) {
          setDownloading(false);
        }
      }
      return;
    }
    if (
      snapshotDownloadable &&
      sourceSessionId &&
      workspaceClient?.readSessionArtifactContent
    ) {
      const owner = ownerRef.current;
      if (!owner) return;
      const isCancelled = () => ownerRef.current !== owner;
      const controller = new AbortController();
      abortRef.current = controller;
      downloadingRef.current = true;
      setDownloading(true);
      try {
        const html = await workspaceClient.readSessionArtifactContent(
          sourceSessionId,
          artifact.id,
          { signal: controller.signal },
        );
        if (isCancelled() || controller.signal.aborted) return;
        triggerBlobDownload(
          new Blob([html], { type: 'text/html; charset=utf-8' }),
          savedWebPreviewFilename(artifact.title),
        );
      } catch (error) {
        if (
          isCancelled() ||
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError')
        ) {
          return;
        }
        const message = isArtifactSnapshotUnavailableError(error)
          ? t('webPreview.savedUnavailable')
          : t('common.downloadFailed', {
              message: extractErrorDetail(error),
            });
        if (onError) {
          onError(new Error(message, { cause: error }), message);
        } else {
          console.error(message, error);
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = undefined;
        }
        if (!isCancelled()) {
          downloadingRef.current = false;
          if (mountedRef.current) {
            setDownloading(false);
          }
        }
      }
    }
  }, [
    artifact,
    canCustomDownload,
    downloadTarget,
    downloadable,
    onDownloadArtifact,
    onError,
    snapshotDownloadable,
    sourceSessionId,
    t,
    workspaceActions,
    workspaceClient,
  ]);

  return { downloadable, downloading, handleDownload };
}
