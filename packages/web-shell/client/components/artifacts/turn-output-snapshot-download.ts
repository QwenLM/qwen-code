import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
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
  readDaemonHttpErrorInfo,
  readWorkspaceFileAsBlob,
  workspaceFileName,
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
  onArtifactUnavailable,
  t,
  onError,
}: {
  artifact: WebShellSessionArtifact;
  sourceSessionId: string | undefined;
  workspaceCwd: string | undefined;
  workspaceActions: ArtifactWorkspaceActions | undefined;
  onDownloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
  onArtifactUnavailable?: (source: WebShellSessionArtifact) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onError?: (error: unknown, fallback: string) => void;
}) {
  const workspace = useOptionalWorkspaceRuntime();
  const [downloading, setDownloading] = useState(false);
  const downloadingRef = useRef(false);
  const abortRef = useRef<AbortController | undefined>(undefined);
  const ownerRef = useRef<object | undefined>(undefined);

  const linkedSource = artifact.linkedSource;
  const hasLinkedSource = Boolean(linkedSource);
  const previouslyLinkedRef = useRef(false);
  const downloadTarget = linkedSource ? linkedSource.artifact : artifact;
  const [observedState, setObservedState] = useState<
    'changed' | 'unavailable'
  >();
  const sourceState =
    !linkedSource || linkedSource.state === 'missing'
      ? linkedSource?.state
      : (observedState ?? linkedSource.state);

  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    if (hasLinkedSource || previouslyLinkedRef.current) {
      setObservedState(undefined);
    }
    previouslyLinkedRef.current = hasLinkedSource;
    if (downloadingRef.current) {
      downloadingRef.current = false;
      setDownloading(false);
    }
    return () => {
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
      }
      abortRef.current?.abort();
      abortRef.current = undefined;
    };
  }, [
    artifact.id,
    downloadTarget?.id,
    hasLinkedSource,
    linkedSource?.artifact?.updatedAt,
    sourceSessionId,
  ]);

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
    sourceState !== 'unavailable' &&
    (canCustomDownload || canWorkspaceDownload || snapshotDownloadable);

  const handleDownload = useCallback(async () => {
    const owner = ownerRef.current;
    if (!owner || downloadingRef.current || !downloadable) return;
    const isCancelled = () => ownerRef.current !== owner;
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
          const path = downloadTarget.workspacePath;
          if (linkedSource && sourceState === 'current') {
            const blob = await readWorkspaceFileAsBlob(
              (file, opts) => workspaceActions.readFileBytes(file, opts),
              path,
              downloadTarget.mimeType ?? 'text/html',
              { statFile: (file) => workspaceActions.stat(file), isCancelled },
            );
            // Verify the very bytes we are about to save. A changed file
            // needs an explicit click on "Download current source".
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (isCancelled()) return;
            if (bytesToHex(sha256(bytes)) !== linkedSource.sourceSha256) {
              setObservedState('changed');
              return;
            }
            triggerBlobDownload(blob, workspaceFileName(path) ?? path);
          } else {
            await downloadWorkspaceFile(
              workspaceActions,
              path,
              downloadTarget.mimeType,
              isCancelled,
            );
          }
        }
      } catch (error) {
        if (isCancelled()) return;
        const { status } = readDaemonHttpErrorInfo(error);
        if (status === 403 || status === 404) {
          if (!canCustomDownload && onArtifactUnavailable) {
            onArtifactUnavailable(downloadTarget);
          } else if (linkedSource) {
            setObservedState('unavailable');
          }
        }
        const message = t('common.downloadFailed', {
          message: extractErrorDetail(error),
        });
        if (onError) {
          onError(new Error(message, { cause: error }), message);
        } else {
          console.error(message, error);
        }
      } finally {
        if (!isCancelled()) {
          downloadingRef.current = false;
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
          setDownloading(false);
        }
      }
    }
  }, [
    artifact,
    canCustomDownload,
    downloadTarget,
    downloadable,
    linkedSource,
    sourceState,
    onArtifactUnavailable,
    onDownloadArtifact,
    onError,
    snapshotDownloadable,
    sourceSessionId,
    t,
    workspaceActions,
    workspaceClient,
  ]);

  return { downloadable, downloading, handleDownload, sourceState };
}
