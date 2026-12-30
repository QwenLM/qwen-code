import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckIcon, DownloadIcon, EyeIcon, RefreshCwIcon } from 'lucide-react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import {
  savedWebPreviewFilename,
  triggerBlobDownload,
} from '../artifacts/artifact-download-utils';
import {
  artifactPreviewDocument,
  isArtifactSnapshotUnavailableError,
  isSessionNotFoundArtifactError,
  loadArtifactPreviewDocument,
  readDaemonHttpErrorInfo,
} from '../artifacts/artifactUtils';
import { Button } from '../ui/button';
import type { ArtifactWorkspaceActions } from '../artifacts/artifact-workspace-target';
import {
  canDownloadLinkedWorkspaceSource,
  downloadVerifiedLinkedWorkspaceSource,
  readBlobText,
  readVerifiedLinkedWorkspaceSource,
} from '../artifacts/turn-output-snapshot-download';
import type {
  WebShellLinkedSourceArtifact,
  WebShellLinkedSourceDisplayState,
} from '../artifacts/session-artifact-contract';

const DOWNLOAD_CONFIRMED_MS = 1500;
const LARGE_SOURCE_PREVIEW_BYTES = 1024 * 1024;

export type SavedWebPreviewSource = WebShellLinkedSourceArtifact;

function initialSourceState(
  linkedSource: SavedWebPreviewSource | undefined,
  workspaceActions: ArtifactWorkspaceActions | undefined,
): WebShellLinkedSourceDisplayState {
  if (!linkedSource) return 'unavailable';
  if (linkedSource.state === 'missing') return 'missing';
  if (
    !canDownloadLinkedWorkspaceSource(
      linkedSource,
      linkedSource.artifact,
      workspaceActions,
    )
  ) {
    return 'unavailable';
  }
  return linkedSource.state;
}

export function SavedWebPreview({
  artifact,
  sourceSessionId,
  linkedSource,
  workspaceActions,
  onSessionNotFound,
}: {
  artifact: DaemonSessionArtifact;
  sourceSessionId?: string;
  linkedSource?: SavedWebPreviewSource;
  workspaceActions?: ArtifactWorkspaceActions;
  onSessionNotFound?: () => void;
}) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const connection = useConnection();
  const sessionId = sourceSessionId ?? connection.sessionId;
  const clientId =
    sessionId === connection.sessionId ? connection.clientId : undefined;
  const onSessionNotFoundRef = useRef(onSessionNotFound);
  onSessionNotFoundRef.current = onSessionNotFound;
  const [attempt, setAttempt] = useState(0);
  const [frameRevision, setFrameRevision] = useState(0);
  const [downloaded, setDownloaded] = useState(false);
  const computedInitialSourceState = initialSourceState(
    linkedSource,
    workspaceActions,
  );
  const [sourceState, setSourceState] =
    useState<WebShellLinkedSourceDisplayState>(computedInitialSourceState);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string>();
  const [sourcePreviewText, setSourcePreviewText] = useState<string>();
  const [sourcePreviewLarge, setSourcePreviewLarge] = useState(false);
  const [sourcePreviewDocument, setSourcePreviewDocument] = useState<string>();
  const [previewMode, setPreviewMode] = useState<'saved' | 'source'>('saved');
  const sourceRequestRef = useRef(0);
  const sourceAbortRef = useRef<AbortController | undefined>(undefined);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [result, setResult] = useState<{
    key: string;
    html?: string;
    failed?: 'unavailable' | 'request';
  }>();
  const key = `${sessionId}:${artifact.id}:${attempt}`;
  const sourceKey = `${artifact.id}:${linkedSource ? 'linked' : 'none'}:${linkedSource?.sourceArtifactId ?? ''}:${linkedSource?.workspacePath ?? ''}:${linkedSource?.sourceRevision ?? ''}:${linkedSource?.sourceSha256 ?? ''}:${linkedSource?.state ?? ''}:${linkedSource?.artifact?.updatedAt ?? ''}:${computedInitialSourceState}`;
  useEffect(() => {
    setDownloaded((prev) => (prev ? false : prev));
    if (confirmTimerRef.current !== undefined) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = undefined;
    }
    return () => {
      if (confirmTimerRef.current !== undefined) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = undefined;
      }
    };
  }, [key]);
  useEffect(() => {
    sourceRequestRef.current += 1;
    sourceAbortRef.current?.abort();
    sourceAbortRef.current = undefined;
    setSourceState(computedInitialSourceState);
    setSourceError(undefined);
    setSourcePreviewText(undefined);
    setSourcePreviewLarge(false);
    setSourcePreviewDocument(undefined);
    setPreviewMode('saved');
    setSourceBusy(false);
    return () => {
      sourceRequestRef.current += 1;
      sourceAbortRef.current?.abort();
      sourceAbortRef.current = undefined;
    };
  }, [computedInitialSourceState, sourceKey, workspaceActions]);
  useEffect(() => {
    const controller = new AbortController();
    if (!sessionId) {
      setResult({ key, failed: 'request' });
      return;
    }
    void client
      .readSessionArtifactContent(sessionId, artifact.id, {
        clientId,
        signal: controller.signal,
      })
      .then(
        (html) => {
          if (!controller.signal.aborted) setResult({ key, html });
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (
            isSessionNotFoundArtifactError(error) &&
            onSessionNotFoundRef.current
          ) {
            onSessionNotFoundRef.current();
            return;
          }
          setResult({
            key,
            failed: isArtifactSnapshotUnavailableError(error)
              ? 'unavailable'
              : 'request',
          });
        },
      );
    return () => controller.abort();
  }, [artifact.id, client, clientId, key, sessionId]);
  const current = result?.key === key ? result : undefined;
  const title = t('webPreview.savedFrame');
  const downloadName = savedWebPreviewFilename(artifact.title);
  const savedTimeText = new Date(artifact.createdAt).toLocaleString();
  const previewDocument = useMemo(
    () =>
      current?.html === undefined
        ? undefined
        : artifactPreviewDocument(current.html, title),
    [current?.html, title],
  );
  const sourcePath = linkedSource?.workspacePath;
  const sourceActionsAvailable = Boolean(
    linkedSource &&
      sourceState !== 'missing' &&
      sourceState !== 'unavailable' &&
      canDownloadLinkedWorkspaceSource(
        linkedSource,
        linkedSource.artifact,
        workspaceActions,
      ),
  );
  const sourceViewOpen = Boolean(
    previewMode === 'source' &&
      sourceActionsAvailable &&
      (sourcePreviewDocument !== undefined || sourcePreviewLarge),
  );
  const showingCurrentSource = Boolean(sourceViewOpen && sourcePreviewDocument);
  const sourceMimeType = linkedSource?.artifact?.mimeType ?? 'text/html';
  const sourceLabel =
    sourceState === 'current'
      ? t('turnOutputs.sourceCurrent')
      : sourceState === 'changed'
        ? t('turnOutputs.sourceChanged')
        : sourceState === 'missing'
          ? t('turnOutputs.sourceMissing')
          : t('turnOutputs.sourceUnavailable');
  const observeSource = async (download: boolean) => {
    if (
      !linkedSource ||
      !workspaceActions ||
      !sourcePath ||
      !sourceActionsAvailable ||
      sourceBusy
    ) {
      return;
    }
    const requestId = ++sourceRequestRef.current;
    sourceAbortRef.current?.abort();
    const controller = new AbortController();
    sourceAbortRef.current = controller;
    const isCurrentRequest = () =>
      sourceRequestRef.current === requestId && !controller.signal.aborted;
    setSourceBusy(true);
    setSourceError(undefined);
    try {
      if (download) {
        const result = await downloadVerifiedLinkedWorkspaceSource({
          linkedSource,
          workspacePath: sourcePath,
          workspaceActions,
          mimeType: sourceMimeType,
          verifyHash: sourceState === 'current',
          isCancelled: () => !isCurrentRequest(),
        });
        if (!isCurrentRequest()) return;
        if (result === 'changed') setSourceState('changed');
      } else {
        const result = await readVerifiedLinkedWorkspaceSource({
          linkedSource,
          workspacePath: sourcePath,
          workspaceActions,
          mimeType: sourceMimeType,
          verifyHash: sourceState === 'current',
          isCancelled: () => !isCurrentRequest(),
        });
        if (!isCurrentRequest()) return;
        if (result.changed) setSourceState('changed');
        const text = await readBlobText(result.blob);
        if (!isCurrentRequest()) return;
        const large = result.blob.size > LARGE_SOURCE_PREVIEW_BYTES;
        setSourcePreviewText(text);
        setSourcePreviewLarge(large);
        if (large) {
          setSourcePreviewDocument(undefined);
        } else {
          const document = await loadArtifactPreviewDocument(
            text,
            sourcePath,
            controller.signal,
          );
          if (!isCurrentRequest()) return;
          setSourcePreviewDocument(document);
        }
        setPreviewMode('source');
      }
    } catch (error) {
      if (!isCurrentRequest()) return;
      const { status } = readDaemonHttpErrorInfo(error);
      if (status === 403 || status === 404) {
        setSourceState('unavailable');
        setPreviewMode('saved');
        setSourcePreviewText(undefined);
        setSourcePreviewLarge(false);
        setSourcePreviewDocument(undefined);
      }
      setSourceError(extractErrorDetail(error));
    } finally {
      if (isCurrentRequest()) {
        setSourceBusy(false);
        if (sourceAbortRef.current === controller) {
          sourceAbortRef.current = undefined;
        }
      }
    }
  };
  const renderLargeSourcePreview = async () => {
    if (
      !linkedSource ||
      !workspaceActions ||
      !sourcePath ||
      !sourcePreviewText ||
      sourceBusy
    ) {
      return;
    }
    const requestId = ++sourceRequestRef.current;
    sourceAbortRef.current?.abort();
    const controller = new AbortController();
    sourceAbortRef.current = controller;
    const isCurrentRequest = () =>
      sourceRequestRef.current === requestId && !controller.signal.aborted;
    setSourceBusy(true);
    setSourceError(undefined);
    try {
      const document = await loadArtifactPreviewDocument(
        sourcePreviewText,
        sourcePath,
        controller.signal,
      );
      if (!isCurrentRequest()) return;
      setSourcePreviewDocument(document);
    } catch (error) {
      if (!isCurrentRequest()) return;
      setSourceError(extractErrorDetail(error));
    } finally {
      if (isCurrentRequest()) {
        setSourceBusy(false);
        if (sourceAbortRef.current === controller) {
          sourceAbortRef.current = undefined;
        }
      }
    }
  };

  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3"
      data-web-shell-saved-preview
    >
      {linkedSource && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm"
          data-source-state={sourceState}
        >
          <div className="min-w-[min(100%,12rem)] flex-1">
            <div className="font-medium">{sourceLabel}</div>
            <div
              className="truncate font-mono text-xs text-muted-foreground"
              title={sourcePath}
            >
              {sourcePath}
            </div>
            {sourceError && (
              <div role="alert" className="mt-1 text-xs text-destructive">
                {sourceError}
              </div>
            )}
          </div>
          {sourceActionsAvailable && (
            <div className="flex max-w-full flex-wrap items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                className="[@media(any-pointer:coarse)]:h-8"
                disabled={sourceBusy}
                onClick={() =>
                  sourceViewOpen
                    ? setPreviewMode('saved')
                    : void observeSource(false)
                }
              >
                <EyeIcon aria-hidden="true" />
                {t(
                  sourceViewOpen
                    ? 'turnOutputs.previewSavedSnapshot'
                    : 'turnOutputs.previewCurrentSource',
                )}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="[@media(any-pointer:coarse)]:h-8"
                disabled={sourceBusy}
                onClick={() => void observeSource(true)}
              >
                <DownloadIcon aria-hidden="true" />
                {t('turnOutputs.downloadCurrentSource')}
              </Button>
            </div>
          )}
        </div>
      )}
      <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        <p
          className="min-w-0 truncate"
          title={`${t('webPreview.saved')} · ${savedTimeText}`}
        >
          {t('webPreview.saved')} ·{' '}
          <time dateTime={artifact.createdAt}>{savedTimeText}</time>
        </p>
        {current?.failed !== 'unavailable' && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="[@media(any-pointer:coarse)]:h-8"
              onClick={() => {
                if (current?.failed) {
                  setAttempt((value) => value + 1);
                } else if (
                  showingCurrentSource ||
                  current?.html !== undefined
                ) {
                  setFrameRevision((value) => value + 1);
                } else {
                  setAttempt((value) => value + 1);
                }
              }}
            >
              <RefreshCwIcon aria-hidden="true" />
              {t(current?.failed ? 'common.retry' : 'webPreview.refresh')}
            </Button>
            {current?.html !== undefined && (
              <Button
                variant="outline"
                size="sm"
                className="[@media(any-pointer:coarse)]:h-8"
                data-downloaded={downloaded ? 'true' : undefined}
                aria-label={t('artifact.downloadFile', { name: downloadName })}
                onClick={() => {
                  triggerBlobDownload(
                    new Blob([current.html!], {
                      type: 'text/html; charset=utf-8',
                    }),
                    downloadName,
                  );
                  setDownloaded(true);
                  if (confirmTimerRef.current !== undefined) {
                    clearTimeout(confirmTimerRef.current);
                  }
                  confirmTimerRef.current = setTimeout(() => {
                    confirmTimerRef.current = undefined;
                    setDownloaded(false);
                  }, DOWNLOAD_CONFIRMED_MS);
                }}
              >
                {downloaded ? (
                  <CheckIcon aria-hidden="true" />
                ) : (
                  <DownloadIcon aria-hidden="true" />
                )}
                {t('common.download')}
              </Button>
            )}
          </div>
        )}
      </div>
      {sourceViewOpen && !showingCurrentSource ? (
        <div className="flex min-h-0 flex-1 flex-col items-start gap-2 rounded-lg border border-border p-3 text-sm">
          <p className="text-muted-foreground">
            {t('turnOutputs.largeSourcePrompt')}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="[@media(any-pointer:coarse)]:h-8"
            disabled={sourceBusy}
            onClick={() => void renderLargeSourcePreview()}
          >
            {t('artifact.renderFullPreview')}
          </Button>
        </div>
      ) : showingCurrentSource || current?.html !== undefined ? (
        <iframe
          key={frameRevision}
          className="min-h-0 w-full flex-1 rounded-lg border border-border bg-white"
          title={
            showingCurrentSource
              ? t('turnOutputs.previewCurrentSource')
              : t('webPreview.savedFrame')
          }
          referrerPolicy="no-referrer"
          sandbox="allow-scripts"
          srcDoc={
            showingCurrentSource ? sourcePreviewDocument : previewDocument
          }
        />
      ) : current?.failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t(
            current.failed === 'unavailable'
              ? 'webPreview.savedUnavailable'
              : 'webPreview.savedLoadFailed',
          )}
        </p>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {t('common.loading')}
        </p>
      )}
    </section>
  );
}
