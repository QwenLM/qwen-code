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

export function isSafeRelativeWorkspacePath(value: string): boolean {
  if (
    !value ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  return !value
    .split('/')
    .some((segment) => segment === '' || segment === '.' || segment === '..');
}

export function canDownloadLinkedWorkspaceSource(
  linkedSource: NonNullable<WebShellSessionArtifact['linkedSource']>,
  sourceArtifact: WebShellSessionArtifact | undefined,
  workspaceActions: ArtifactWorkspaceActions | undefined,
): boolean {
  return Boolean(
    workspaceActions &&
      linkedSource.state !== 'missing' &&
      isSafeRelativeWorkspacePath(linkedSource.workspacePath) &&
      (!sourceArtifact || !isArtifactContentReadBlocked(sourceArtifact)),
  );
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return await new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsArrayBuffer(blob);
  });
}

export async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new TextDecoder().decode(await readBlobBytes(blob));
}

export async function readVerifiedLinkedWorkspaceSource({
  linkedSource,
  workspacePath,
  workspaceActions,
  mimeType,
  verifyHash,
  isCancelled,
}: {
  linkedSource: NonNullable<WebShellSessionArtifact['linkedSource']>;
  workspacePath: string;
  workspaceActions: ArtifactWorkspaceActions;
  mimeType?: string;
  verifyHash: boolean;
  isCancelled?: () => boolean;
}): Promise<{ blob: Blob; changed: boolean }> {
  if (!isSafeRelativeWorkspacePath(workspacePath)) {
    throw new Error('Invalid workspace source path');
  }
  const blob = await readWorkspaceFileAsBlob(
    (file, opts) => workspaceActions.readFileBytes(file, opts),
    workspacePath,
    mimeType ?? 'text/html',
    { statFile: (file) => workspaceActions.stat(file), isCancelled },
  );
  if (isCancelled?.()) return { blob, changed: false };
  if (verifyHash) {
    const bytes = await readBlobBytes(blob);
    if (isCancelled?.()) return { blob, changed: false };
    if (bytesToHex(sha256(bytes)) !== linkedSource.sourceSha256) {
      return { blob, changed: true };
    }
  }
  return { blob, changed: false };
}

export async function downloadVerifiedLinkedWorkspaceSource(
  options: Parameters<typeof readVerifiedLinkedWorkspaceSource>[0],
): Promise<'downloaded' | 'changed' | 'cancelled'> {
  const result = await readVerifiedLinkedWorkspaceSource(options);
  if (options.isCancelled?.()) return 'cancelled';
  if (result.changed) return 'changed';
  triggerBlobDownload(
    result.blob,
    workspaceFileName(options.workspacePath) ?? options.workspacePath,
  );
  return 'downloaded';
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
    linkedSource?.sourceArtifactId,
    linkedSource?.sourceRevision,
    linkedSource?.sourceSha256,
    linkedSource?.state,
    linkedSource?.workspacePath,
    sourceSessionId,
    workspaceActions,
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
    !linkedSource &&
    Boolean(onDownloadArtifact) &&
    downloadTarget !== undefined &&
    downloadTarget.canReadContent === true &&
    !isArtifactContentReadBlocked(downloadTarget);
  const canLinkedWorkspaceDownload =
    linkedSource !== undefined &&
    canDownloadLinkedWorkspaceSource(
      linkedSource,
      linkedSource.artifact,
      workspaceActions,
    );
  const canWorkspaceDownload =
    !linkedSource &&
    downloadTarget !== undefined &&
    canDownloadWorkspaceArtifact(downloadTarget) &&
    Boolean(workspaceActions);
  const snapshotDownloadable =
    !linkedSource &&
    !isArtifactContentReadBlocked(artifact) &&
    artifact.storage === 'published' &&
    artifact.status === 'available' &&
    isWebPreviewSnapshotArtifact(artifact) &&
    canReadSnapshot;

  const downloadable =
    sourceState !== 'unavailable' &&
    (canCustomDownload ||
      canLinkedWorkspaceDownload ||
      canWorkspaceDownload ||
      snapshotDownloadable);

  const handleDownload = useCallback(async () => {
    const owner = ownerRef.current;
    if (!owner || downloadingRef.current || !downloadable) return;
    const isCancelled = () => ownerRef.current !== owner;
    if (
      linkedSource
        ? canLinkedWorkspaceDownload && workspaceActions
        : downloadTarget &&
          (canCustomDownload || (canWorkspaceDownload && workspaceActions))
    ) {
      downloadingRef.current = true;
      setDownloading(true);
      try {
        if (linkedSource && workspaceActions) {
          const result = await downloadVerifiedLinkedWorkspaceSource({
            linkedSource,
            workspacePath: linkedSource.workspacePath,
            workspaceActions,
            mimeType: downloadTarget?.mimeType,
            verifyHash: sourceState === 'current',
            isCancelled,
          });
          if (!isCancelled() && result === 'changed') {
            setObservedState('changed');
          }
        } else if (canCustomDownload && onDownloadArtifact && downloadTarget) {
          await onDownloadArtifact(downloadTarget);
        } else if (canWorkspaceDownload && workspaceActions && downloadTarget) {
          await downloadWorkspaceFile(
            workspaceActions,
            downloadTarget.workspacePath,
            downloadTarget.mimeType,
            isCancelled,
          );
        }
      } catch (error) {
        if (isCancelled()) return;
        if (linkedSource) {
          const { status } = readDaemonHttpErrorInfo(error);
          if (status === 403 || status === 404) setObservedState('unavailable');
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
    canLinkedWorkspaceDownload,
    canWorkspaceDownload,
    downloadTarget,
    downloadable,
    linkedSource,
    sourceState,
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
