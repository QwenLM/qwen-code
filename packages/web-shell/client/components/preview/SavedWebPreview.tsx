import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckIcon, DownloadIcon, RefreshCwIcon } from 'lucide-react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { saveBlob } from '../../utils/saveBlob.js';
import { savedWebPreviewFilename } from '../artifacts/artifact-download-utils';
import {
  artifactPreviewDocument,
  isArtifactSnapshotUnavailableError,
  isSessionNotFoundArtifactError,
} from '../artifacts/artifactUtils';
import { Button } from '../ui/button';

const DOWNLOAD_CONFIRMED_MS = 1500;

export function SavedWebPreview({
  artifact,
  sourceSessionId,
  onSessionNotFound,
}: {
  artifact: DaemonSessionArtifact;
  sourceSessionId?: string;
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
  const [saving, setSaving] = useState(false);
  const [downloadError, setDownloadError] = useState<string>();
  const saveRef = useRef<object | undefined>(undefined);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [result, setResult] = useState<{
    key: string;
    html?: string;
    failed?: 'unavailable' | 'request';
  }>();
  const key = `${sessionId}:${artifact.id}:${attempt}`;
  useEffect(() => {
    setSaving(false);
    setDownloadError(undefined);
    setDownloaded((prev) => (prev ? false : prev));
    if (confirmTimerRef.current !== undefined) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = undefined;
    }
    return () => {
      saveRef.current = undefined;
      if (confirmTimerRef.current !== undefined) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = undefined;
      }
    };
  }, [key]);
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
  async function download(html: string) {
    if (saveRef.current) return;
    const token = {};
    saveRef.current = token;
    const isCancelled = () => saveRef.current !== token;
    clearTimeout(confirmTimerRef.current);
    setDownloaded(false);
    setDownloadError(undefined);
    setSaving(true);
    try {
      await saveBlob(
        new Blob([html], { type: 'text/html; charset=utf-8' }),
        downloadName,
        isCancelled,
        () => {
          if (isCancelled()) return;
          setDownloaded(true);
          confirmTimerRef.current = setTimeout(() => {
            confirmTimerRef.current = undefined;
            setDownloaded(false);
          }, DOWNLOAD_CONFIRMED_MS);
        },
      );
    } catch (error) {
      if (!isCancelled()) {
        setDownloadError(
          t('common.downloadFailed', { message: extractErrorDetail(error) }),
        );
      }
    } finally {
      if (!isCancelled()) {
        saveRef.current = undefined;
        setSaving(false);
      }
    }
  }
  const savedTimeText = new Date(artifact.createdAt).toLocaleString();
  const previewDocument = useMemo(
    () =>
      current?.html === undefined
        ? undefined
        : artifactPreviewDocument(current.html, title),
    [current?.html, title],
  );

  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3"
      data-web-shell-saved-preview
    >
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
                if (current?.html !== undefined) {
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
                disabled={saving}
                onClick={() => void download(current.html!)}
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
      {downloadError && (
        <p role="alert" className="text-sm text-destructive">
          {downloadError}
        </p>
      )}
      {current?.failed ? (
        <p role="alert" className="text-sm text-destructive">
          {t(
            current.failed === 'unavailable'
              ? 'webPreview.savedUnavailable'
              : 'webPreview.savedLoadFailed',
          )}
        </p>
      ) : current?.html !== undefined ? (
        <iframe
          key={frameRevision}
          className="min-h-0 w-full flex-1 rounded-lg border border-border bg-white"
          title={t('webPreview.savedFrame')}
          referrerPolicy="no-referrer"
          sandbox="allow-scripts"
          srcDoc={previewDocument}
        />
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {t('common.loading')}
        </p>
      )}
    </section>
  );
}
