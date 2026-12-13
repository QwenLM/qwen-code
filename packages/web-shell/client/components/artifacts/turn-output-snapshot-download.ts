import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { extractErrorDetail } from '../../utils/errorDetail';
import type { ArtifactWorkspaceTarget } from './artifact-workspace-target';
import {
  isArtifactSnapshotUnavailableError,
  isWebPreviewSnapshotArtifact,
  savedWebPreviewFilename,
  triggerBlobDownload,
} from './artifactUtils';

export type SnapshotContentReader = (
  sessionId: string,
  artifactId: string,
  signal?: AbortSignal,
) => Promise<string>;

export function useTurnOutputSnapshotReader(
  workspace:
    | {
        client?: {
          readSessionArtifactContent?: (
            sessionId: string,
            artifactId: string,
            options?: { signal?: AbortSignal },
          ) => Promise<string>;
        };
        capabilities?: unknown;
      }
    | undefined,
  workspaceCwd: string | undefined,
  workspaceTarget: ArtifactWorkspaceTarget | undefined,
): SnapshotContentReader | undefined {
  const workspaceClient = workspace?.client;
  const snapshotWorkspaceAllowed =
    !workspaceCwd || !workspace?.capabilities || Boolean(workspaceTarget);
  return useMemo(
    () =>
      snapshotWorkspaceAllowed &&
      workspaceClient &&
      typeof workspaceClient.readSessionArtifactContent === 'function'
        ? (sessionId: string, artifactId: string, signal?: AbortSignal) =>
            workspaceClient.readSessionArtifactContent!(sessionId, artifactId, {
              signal,
            })
        : undefined,
    [snapshotWorkspaceAllowed, workspaceClient],
  );
}

export function useArtifactSnapshotDownload({
  artifact,
  sourceSessionId,
  readSnapshotContent,
  t,
  onError,
}: {
  artifact: DaemonSessionArtifact;
  sourceSessionId: string | undefined;
  readSnapshotContent: SnapshotContentReader | undefined;
  t: (key: string, vars?: Record<string, string | number>) => string;
  onError?: (error: unknown, fallback: string) => void;
}): (() => Promise<void>) | undefined {
  const abortRef = useRef<AbortController | undefined>(undefined);
  const ownerRef = useRef<object | undefined>(undefined);

  useEffect(() => {
    const owner = {};
    ownerRef.current = owner;
    return () => {
      if (ownerRef.current === owner) {
        ownerRef.current = undefined;
      }
      abortRef.current?.abort();
      abortRef.current = undefined;
    };
  }, [artifact.id, sourceSessionId]);

  const enabled =
    artifact.storage === 'published' &&
    artifact.status === 'available' &&
    isWebPreviewSnapshotArtifact(artifact) &&
    Boolean(sourceSessionId && readSnapshotContent);

  const run = useCallback(async () => {
    const owner = ownerRef.current;
    if (!owner || !sourceSessionId || !readSnapshotContent) return;
    const isCancelled = () => ownerRef.current !== owner;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const html = await readSnapshotContent(
        sourceSessionId,
        artifact.id,
        controller.signal,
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
    }
  }, [
    artifact.id,
    artifact.title,
    onError,
    readSnapshotContent,
    sourceSessionId,
    t,
  ]);

  return enabled ? run : undefined;
}
