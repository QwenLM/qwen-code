/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, type ComponentType } from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { DownloadIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { savePreview } from './save-preview';
import { extractErrorDetail } from '../../utils/errorDetail';
import { normalizeTextMediaType } from '../../utils/imageIngestion';
import { Button } from '../ui/button';
import { fileName } from './MediaArtifactPreview';
import {
  delimitedPreviewKind,
  getArtifactFreshnessKey,
  getArtifactImageMimeType,
  isDelimitedTableFile,
  isDocxFile,
  isDownloadOnlyWorkspaceArtifact,
  isExcelFile,
  isHtmlArtifact,
  isMarkdownArtifact,
  isPdfArtifact,
  normalizeArtifactMimeType,
} from './artifactUtils';
import {
  isArtifactContentReadBlocked,
  type WebShellArtifactsProvider,
  type WebShellSessionArtifact,
} from './session-artifact-contract';
import styles from './ArtifactPanel.module.css';

export type ProviderArtifactPreviewKind =
  | 'html'
  | 'markdown'
  | 'image'
  | 'delimited'
  | 'source';

export function canReadArtifactViaProvider(
  artifact: DaemonSessionArtifact | undefined,
  artifactsProvider: WebShellArtifactsProvider | undefined,
): boolean {
  if (!artifact || !artifactsProvider?.readArtifactContent) return false;
  const sessionArtifact = artifact as WebShellSessionArtifact;
  if (isArtifactContentReadBlocked(sessionArtifact)) return false;
  return (
    artifact.storage !== 'external_url' &&
    (sessionArtifact.canReadContent === true ||
      sessionArtifact.contentStatus === 'available')
  );
}

export function canOpenArtifactWithoutWorkspace(
  artifact: DaemonSessionArtifact | undefined,
  artifactsProvider: WebShellArtifactsProvider | undefined,
  loading?: boolean,
): boolean {
  if (artifact?.metadata?.['artifactType'] === 'web_preview_snapshot') {
    return true;
  }
  if (!artifactsProvider?.readArtifactContent) return false;
  if (loading || !artifact) return true;
  return (
    canReadArtifactViaProvider(artifact, artifactsProvider) ||
    artifact.storage === 'managed' ||
    artifact.storage === 'external_url' ||
    artifact.storage === 'published'
  );
}

export function inferProviderArtifactMimeType(
  artifact: WebShellSessionArtifact,
  blobType?: string,
): string {
  const explicit = normalizeArtifactMimeType(artifact.mimeType);
  if (explicit && explicit !== 'application/octet-stream') return explicit;
  const fromBlob = normalizeArtifactMimeType(blobType);
  if (fromBlob && fromBlob !== 'application/octet-stream') return fromBlob;
  const artifactType =
    typeof artifact.metadata?.['artifactType'] === 'string'
      ? artifact.metadata['artifactType'].trim().toLowerCase()
      : '';
  switch (artifactType) {
    case 'markdown':
      return 'text/markdown';
    case 'html':
      return 'text/html';
    case 'pdf':
      return 'application/pdf';
    case 'json':
      return 'application/json';
    case 'csv':
      return 'text/csv';
    case 'tsv':
      return 'text/tab-separated-values';
    case 'sql':
    case 'code':
    case 'text':
      return 'text/plain';
    default:
      return explicit || fromBlob || 'application/octet-stream';
  }
}

export function resolveProviderArtifactPreviewKind(
  artifact: WebShellSessionArtifact,
  effectivePath: string,
  mimeType: string,
  imageMimeType: string | undefined,
): ProviderArtifactPreviewKind {
  const artifactType =
    typeof artifact.metadata?.['artifactType'] === 'string'
      ? artifact.metadata['artifactType'].trim().toLowerCase()
      : '';
  const candidate = { ...artifact, workspacePath: effectivePath, mimeType };
  if (isHtmlArtifact(candidate) || artifactType === 'html') return 'html';
  if (isMarkdownArtifact(candidate) || artifactType === 'markdown') {
    return 'markdown';
  }
  if (imageMimeType) return 'image';
  if (
    isDelimitedTableFile(effectivePath, mimeType) ||
    artifactType === 'csv' ||
    artifactType === 'tsv'
  ) {
    return delimitedPreviewKind(effectivePath, mimeType) ?? 'delimited';
  }
  return 'source';
}

export interface ProviderArtifactPreviewComponents {
  WorkspaceFilePreview: ComponentType<{
    workspacePath: string;
    artifactVersion?: string;
    previewContent?: string;
    previewData?: Blob;
    previewSizeBytes?: number;
    previewMimeType?: string;
    previewKind?: ProviderArtifactPreviewKind;
    previewOnly?: boolean;
    downloadName?: string;
  }>;
  TextAttachmentPreview: ComponentType<{
    workspacePath: string;
    data: Blob;
    mimeType?: string;
    previewKind?: ProviderArtifactPreviewKind;
  }>;
  SourceBlobPreview: ComponentType<{
    data: Blob;
    title: string;
    image: boolean;
  }>;
}

export function PdfAttachmentPreview({
  data,
  mimeType,
  title,
}: {
  data: Blob;
  mimeType: string;
  title: string;
}) {
  const { t } = useI18n();
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const objectUrl = URL.createObjectURL(
      data.type === mimeType ? data : new Blob([data], { type: mimeType }),
    );
    setSrc(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [data, mimeType]);
  return src ? (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex justify-end border-b border-border p-1">
        <Button variant="ghost" size="sm" asChild>
          <a
            href={src}
            download={fileName(title)}
            onClick={(event) => void savePreview(event, data)}
            aria-label={t('artifact.downloadFile', {
              name: fileName(title),
            })}
          >
            <DownloadIcon aria-hidden="true" />
            {t('common.download')}
          </a>
        </Button>
      </div>
      {navigator.pdfViewerEnabled === false ? (
        <div className={styles.empty}>{t('attachment.previewUnsupported')}</div>
      ) : (
        <iframe
          className={`${styles.pdfAttachmentPreview} min-h-0 flex-1`}
          src={src}
          title={t('artifact.previewTitle', { path: title })}
        />
      )}
    </div>
  ) : (
    <div className={styles.empty}>{t('attachment.loadingPreview')}</div>
  );
}

export function ProviderArtifactPreview({
  artifact,
  sourceSessionId,
  artifactsProvider,
  previewContent,
  components,
}: {
  artifact: WebShellSessionArtifact;
  sourceSessionId?: string;
  artifactsProvider: WebShellArtifactsProvider;
  previewContent?: string;
  components: ProviderArtifactPreviewComponents;
}) {
  const { t } = useI18n();
  const { WorkspaceFilePreview, TextAttachmentPreview, SourceBlobPreview } =
    components;
  const effectivePath =
    artifact.workspacePath?.trim() || artifact.title?.trim() || artifact.id;
  const displayTitle = artifact.title?.trim() || fileName(effectivePath);
  const freshnessKey = getArtifactFreshnessKey(artifact);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<
    | { status: 'loading' }
    | { status: 'ready'; blob: Blob }
    | { status: 'error'; message: string }
  >({ status: 'loading' });

  const initialMimeType = inferProviderArtifactMimeType(artifact);
  const initialImageMimeType =
    getArtifactImageMimeType({
      workspacePath: effectivePath,
      mimeType: initialMimeType,
    }) ??
    (initialMimeType.startsWith('image/') && initialMimeType !== 'image/svg+xml'
      ? initialMimeType
      : undefined);
  const initialPreviewKind = resolveProviderArtifactPreviewKind(
    artifact,
    effectivePath,
    initialMimeType,
    initialImageMimeType,
  );
  const canUseInlinePreview =
    previewContent !== undefined &&
    !isDocxFile(effectivePath, initialMimeType) &&
    !isExcelFile(effectivePath, initialMimeType) &&
    !isPdfArtifact({
      kind: artifact.kind,
      workspacePath: effectivePath,
      mimeType: initialMimeType,
    }) &&
    !initialImageMimeType &&
    !isDownloadOnlyWorkspaceArtifact({
      kind: artifact.kind,
      workspacePath: effectivePath,
      mimeType: initialMimeType,
    });

  useEffect(() => {
    if (canUseInlinePreview) return undefined;
    const readArtifactContent = artifactsProvider.readArtifactContent;
    if (!readArtifactContent) {
      setState({
        status: 'error',
        message: t('attachment.readFailed'),
      });
      return undefined;
    }
    const controller = new AbortController();
    setState({ status: 'loading' });
    void readArtifactContent
      .call(artifactsProvider, artifact, {
        sessionId: artifact.sessionId ?? sourceSessionId,
        signal: controller.signal,
      })
      .then(
        (blob) => {
          if (!controller.signal.aborted) {
            setState({ status: 'ready', blob });
          }
        },
        (error: unknown) => {
          if (!controller.signal.aborted) {
            setState({
              status: 'error',
              message: extractErrorDetail(error) || t('attachment.readFailed'),
            });
          }
        },
      );
    return () => controller.abort();
  }, [
    artifact,
    artifactsProvider,
    attempt,
    canUseInlinePreview,
    freshnessKey,
    sourceSessionId,
    t,
  ]);

  if (canUseInlinePreview) {
    return (
      <WorkspaceFilePreview
        workspacePath={effectivePath}
        artifactVersion={freshnessKey}
        previewContent={previewContent}
        previewSizeBytes={artifact.sizeBytes}
        previewMimeType={initialMimeType}
        previewKind={initialPreviewKind}
        previewOnly
      />
    );
  }

  if (state.status === 'loading') {
    return (
      <div className={styles.empty} role="status">
        {t('attachment.loadingPreview')}
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className={styles.empty} role="alert">
        <div className={styles.previewError}>{state.message}</div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setAttempt((count) => count + 1)}
        >
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  const { blob } = state;
  const resolvedMimeType = inferProviderArtifactMimeType(artifact, blob.type);
  const resolvedImageMimeType =
    getArtifactImageMimeType({
      workspacePath: effectivePath,
      mimeType: resolvedMimeType,
    }) ??
    (resolvedMimeType.startsWith('image/') &&
    resolvedMimeType !== 'image/svg+xml'
      ? resolvedMimeType
      : undefined);
  const resolvedPreviewKind = resolveProviderArtifactPreviewKind(
    artifact,
    effectivePath,
    resolvedMimeType,
    resolvedImageMimeType,
  );

  if (
    isDownloadOnlyWorkspaceArtifact({
      kind: artifact.kind,
      workspacePath: effectivePath,
      mimeType: resolvedMimeType,
    })
  ) {
    return <SourceBlobPreview data={blob} title={displayTitle} image={false} />;
  }

  if (
    isDocxFile(effectivePath, resolvedMimeType) ||
    isExcelFile(effectivePath, resolvedMimeType)
  ) {
    return (
      <WorkspaceFilePreview
        workspacePath={effectivePath}
        artifactVersion={freshnessKey}
        previewData={blob}
        previewMimeType={resolvedMimeType}
        downloadName={displayTitle}
      />
    );
  }

  if (
    isPdfArtifact({
      kind: artifact.kind,
      workspacePath: effectivePath,
      mimeType: resolvedMimeType,
    })
  ) {
    return (
      <PdfAttachmentPreview
        data={blob}
        mimeType="application/pdf"
        title={displayTitle}
      />
    );
  }

  if (resolvedImageMimeType) {
    return <SourceBlobPreview data={blob} title={displayTitle} image />;
  }

  const artifactTypeMeta =
    typeof artifact.metadata?.['artifactType'] === 'string'
      ? artifact.metadata['artifactType'].trim().toLowerCase()
      : '';
  const isTextLike =
    resolvedPreviewKind === 'html' ||
    resolvedPreviewKind === 'markdown' ||
    resolvedPreviewKind === 'delimited' ||
    Boolean(normalizeTextMediaType(resolvedMimeType, effectivePath)) ||
    ['text', 'code', 'sql', 'json', 'csv', 'tsv'].includes(artifactTypeMeta);

  if (isTextLike) {
    return (
      <TextAttachmentPreview
        workspacePath={effectivePath}
        data={blob}
        mimeType={resolvedMimeType}
        previewKind={resolvedPreviewKind}
      />
    );
  }

  return <SourceBlobPreview data={blob} title={displayTitle} image={false} />;
}
