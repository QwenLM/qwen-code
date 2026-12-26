import { useState, useEffect, type MouseEvent, type ReactNode } from 'react';
import { DownloadIcon } from 'lucide-react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { Button } from '../ui/button';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { handleNativeDownload } from '../../utils/saveBlob.js';
import { LocalFileActions } from './LocalFileActions';
import {
  normalizePath,
  readWorkspaceFileAsBlob,
  MAX_WORKSPACE_FILE_BLOB_BYTES,
} from './artifactUtils';
import type { ArtifactWorkspaceActions } from './useArtifactWorkspaceTarget';
import styles from './ArtifactPanel.module.css';

export function fileName(value: string) {
  const parts = normalizePath(value).split('/').filter(Boolean);
  return parts.at(-1) ?? value;
}

export function canPreviewVideo(artifact: DaemonSessionArtifact) {
  return (
    artifact.kind === 'video' &&
    /\.(mp4|mov)$/i.test(artifact.workspacePath ?? '') &&
    (artifact.status === 'available' || artifact.status === 'changed') &&
    (artifact.sizeBytes ?? 0) <= MAX_WORKSPACE_FILE_BLOB_BYTES
  );
}
export function MediaArtifactPreview({
  videoArtifact,
  fallback,
  workspacePath,
  artifactVersion,
  workspaceActions,
  mimeType,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  mimeType: string;
  fallback?: ReactNode;
  videoArtifact?: DaemonSessionArtifact;
  onLoadError?: (error: string) => void;
}) {
  const [media, setMedia] = useState<{
    src: string;
    blob: Blob;
    isCancelled: () => boolean;
  }>();
  const [downloadError, setDownloadError] = useState<string>();
  const src = media?.src;
  const [error, setError] = useState<string | null>(null);
  const { t } = useI18n();

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | undefined;
    setMedia(undefined);
    setDownloadError(undefined);
    setError(null);
    readWorkspaceFileAsBlob(
      (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
      workspacePath,
      mimeType,
      {
        statFile: (filePath) => workspaceActions.stat(filePath),
        isCancelled: () => cancelled,
      },
    )
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setMedia({ src: objectUrl, blob, isCancelled: () => cancelled });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onLoadError?.(message);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactVersion, mimeType, onLoadError, workspaceActions, workspacePath]);

  const onDownload = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!media) return;
    setDownloadError(undefined);
    handleNativeDownload(
      event,
      (reason) => setDownloadError(extractErrorDetail(reason)),
      media.isCancelled,
      media.blob,
    );
  };

  if (videoArtifact) {
    return (
      <>
        <div className="flex items-start justify-end gap-2">
          {src && !error && (
            <Button
              variant="outline"
              size="sm"
              className="mb-2 text-foreground no-underline"
              asChild
            >
              <a
                download={fileName(workspacePath)}
                href={src}
                onClick={onDownload}
              >
                <DownloadIcon />
                {t('common.download')}
              </a>
            </Button>
          )}
          <LocalFileActions
            path={workspacePath}
            sizeBytes={videoArtifact.sizeBytes}
            actions={workspaceActions}
          />
        </div>
        {downloadError && <p role="alert">{downloadError}</p>}
        {error ? (
          <>
            <p role="alert" className="mb-2 text-sm text-muted-foreground">
              {error === 'decode' ? t('artifact.videoDecodeFailed') : error}
            </p>
            {fallback}
          </>
        ) : (
          <div className={styles.imagePreviewWrap}>
            {src ? (
              <video
                className={styles.imagePreview}
                controls
                playsInline
                preload="metadata"
                src={src}
                aria-label={fileName(workspacePath)}
                onError={() => setError('decode')}
              />
            ) : (
              <div role="status" className={styles.empty}>
                {t('attachment.loadingPreview')}
              </div>
            )}
          </div>
        )}
      </>
    );
  }
  return (
    <div className={styles.imagePreviewWrap}>
      {src ? (
        <>
          <img
            className={styles.imagePreview}
            src={src}
            alt={fileName(workspacePath)}
          />
          <a
            className={styles.imageDownloadButton}
            href={src}
            onClick={onDownload}
            download={fileName(workspacePath)}
            aria-label={t('artifact.downloadFile', {
              name: fileName(workspacePath),
            })}
            title={t('common.download')}
          >
            <DownloadIcon size={16} strokeWidth={1.8} />
          </a>
        </>
      ) : !error ? (
        <div className={styles.empty}>{t('artifact.loadingImage')}</div>
      ) : null}
      {downloadError && <div role="alert">{downloadError}</div>}
      {error && <div className={styles.previewError}>{error}</div>}
    </div>
  );
}
