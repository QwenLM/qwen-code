import { useEffect, useMemo, useRef, useState } from 'react';
import { DownloadIcon, ExternalLinkIcon, EyeIcon, XIcon } from 'lucide-react';
import { useWebShellCustomization } from '../../customization';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import {
  isArtifactContentReadBlocked,
  isHttpArtifactUrl,
  type WebShellSessionArtifact,
} from '../artifacts/session-artifact-contract';
import {
  artifactDisplayName,
  formatArtifactSize,
  getArtifactImageMimeType,
  getArtifactTypeLabel,
  normalizeArtifactMimeType,
} from '../artifacts/artifactUtils';

const MAX_INLINE_PREVIEW_BYTES = 256 * 1024;

function readBlobAsText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read artifact content'));
    reader.readAsText(blob);
  });
}

function isInlineTextPreviewable(artifact: WebShellSessionArtifact): boolean {
  const mime = normalizeArtifactMimeType(artifact.mimeType);
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'application/typescript'
  ) {
    return true;
  }
  const lowerPath = (artifact.workspacePath ?? artifact.title).toLowerCase();
  return /\.(?:md|markdown|txt|json|yaml|yml|csv|ts|tsx|js|jsx|py|java|go|rs|sql|xml|log|sh)$/i.test(
    lowerPath,
  );
}

function getInlinePreviewMode(
  artifact: WebShellSessionArtifact,
): 'image' | 'text' | null {
  if (
    artifact.canReadContent !== true ||
    isArtifactContentReadBlocked(artifact)
  ) {
    return null;
  }
  if (
    typeof artifact.sizeBytes === 'number' &&
    artifact.sizeBytes > MAX_INLINE_PREVIEW_BYTES
  ) {
    return null;
  }
  if (getArtifactImageMimeType(artifact)) return 'image';
  if (isInlineTextPreviewable(artifact)) return 'text';
  return null;
}

export interface ManagedDeliverablePanelProps {
  artifacts: readonly WebShellSessionArtifact[];
  selectedArtifactId?: string;
  loading?: boolean;
  error?: string | null;
  truncated?: boolean;
  onSelectArtifact: (artifactId: string | undefined) => void;
  onRefresh?: () => Promise<void> | void;
  onDownload?: (
    artifact: WebShellSessionArtifact,
    signal?: AbortSignal,
  ) => Promise<void>;
  onReadContent?: (
    artifact: WebShellSessionArtifact,
    signal?: AbortSignal,
    maxBytes?: number,
  ) => Promise<Blob>;
  onClose: () => void;
}

/**
 * Side panel displaying Managed Agent session deliverable artifacts (both list
 * and detail views). Intentionally separate from `ManagedToolResultPanel` and
 * `ManagedArtifactLibraryPage` which handle raw stdout/stderr tool captures.
 */
export function ManagedDeliverablePanel({
  artifacts,
  selectedArtifactId,
  loading = false,
  error,
  truncated = false,
  onSelectArtifact,
  onRefresh,
  onDownload,
  onReadContent,
  onClose,
}: ManagedDeliverablePanelProps) {
  const { t } = useI18n();
  const { artifact: artifactCustomization } = useWebShellCustomization();
  const resolveMeta = artifactCustomization?.resolveMeta;
  const onHostArtifactClick = artifactCustomization?.onClick;
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<{
    readonly artifactId: string;
    readonly message: string;
  } | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      downloadAbortRef.current?.abort();
      downloadAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    setDownloadError(null);
  }, [selectedArtifactId]);

  const selected = selectedArtifactId
    ? artifacts.find((item) => item.id === selectedArtifactId)
    : undefined;

  const { deliverables, references } = useMemo(() => {
    const prod: WebShellSessionArtifact[] = [];
    const refs: WebShellSessionArtifact[] = [];
    for (const item of artifacts) {
      if (item.role === 'reference') {
        refs.push(item);
      } else {
        prod.push(item);
      }
    }
    return { deliverables: prod, references: refs };
  }, [artifacts]);
  const hasRoleGrouping = references.length > 0;

  const resolveTitle = (item: WebShellSessionArtifact) =>
    resolveMeta?.(item, {
      turnId: item.turnId,
      sourceSessionId: item.sessionId,
    })?.title?.trim() || artifactDisplayName(item);

  const handleDownload = async (artifact: WebShellSessionArtifact) => {
    if (!onDownload || downloadingId === artifact.id) return;
    downloadAbortRef.current?.abort();
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadingId(artifact.id);
    setDownloadError(null);
    try {
      await onDownload(artifact, controller.signal);
    } catch (caught) {
      if (!controller.signal.aborted && mountedRef.current) {
        setDownloadError({
          artifactId: artifact.id,
          message: caught instanceof Error ? caught.message : String(caught),
        });
      }
    } finally {
      if (downloadAbortRef.current === controller) {
        downloadAbortRef.current = null;
        if (mountedRef.current) {
          setDownloadingId(null);
        }
      }
    }
  };

  const renderListItems = (
    items: readonly WebShellSessionArtifact[],
    testId?: string,
  ) => (
    <ul className="space-y-1.5" data-testid={testId}>
      {items.map((artifact) => {
        const hookContext = {
          turnId: artifact.turnId,
          sourceSessionId: artifact.sessionId,
        };
        const meta = resolveMeta?.(artifact, hookContext);
        const clickable = meta?.clickable !== false;
        return (
          <li key={artifact.id}>
            <button
              type="button"
              disabled={!clickable}
              className="flex w-full flex-col items-start gap-1 rounded-md border px-2.5 py-2 text-left hover:bg-accent disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
              onClick={() => {
                if (!clickable) return;
                if (onHostArtifactClick?.(artifact, hookContext) === true) {
                  return;
                }
                onSelectArtifact(artifact.id);
              }}
            >
              <span className="w-full truncate font-medium">
                {meta?.title?.trim() || artifactDisplayName(artifact)}
              </span>
              <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span>{meta?.badge || getArtifactTypeLabel(artifact)}</span>
                {meta?.subtitle && <span>{meta.subtitle}</span>}
                {artifact.revision !== undefined && (
                  <span>v{artifact.revision}</span>
                )}
                {formatArtifactSize(artifact.sizeBytes) && (
                  <span>{formatArtifactSize(artifact.sizeBytes)}</span>
                )}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );

  return (
    <aside
      className="flex min-h-0 w-full flex-col overflow-hidden border-s bg-background text-foreground"
      aria-label={t('environment.artifacts')}
      data-testid="managed-deliverable-panel"
    >
      <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {selected && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t('common.back')}
              onClick={() => onSelectArtifact(undefined)}
            >
              ←
            </Button>
          )}
          <h2 className="truncate text-sm font-medium">
            {selected
              ? resolveTitle(selected)
              : `${t('environment.artifacts')} (${artifacts.length})`}
          </h2>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t('common.close')}
          onClick={onClose}
        >
          <XIcon className="size-4" />
        </Button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-3 text-sm">
        {error && (
          <div className="flex items-center justify-between gap-2">
            <p className="min-w-0 text-xs text-destructive" role="alert">
              {error}
            </p>
            {onRefresh && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => void onRefresh()}
              >
                {t('common.retry')}
              </Button>
            )}
          </div>
        )}
        {downloadError &&
          (!selected || downloadError.artifactId === selected.id) && (
            <p className="text-xs text-destructive" role="alert">
              {downloadError.message}
            </p>
          )}

        {selected ? (
          <DeliverableDetail
            key={`${selected.id}:${selected.revision ?? 0}`}
            artifact={selected}
            downloading={downloadingId === selected.id}
            onDownload={
              onDownload ? () => void handleDownload(selected) : undefined
            }
            onReadContent={onReadContent}
          />
        ) : loading && artifacts.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('common.loading')}</p>
        ) : artifacts.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {t('environment.artifactsEmpty')}
          </p>
        ) : hasRoleGrouping ? (
          <div className="space-y-3" data-testid="managed-deliverable-list">
            {deliverables.length > 0 && (
              <section
                className="space-y-1.5"
                data-testid="managed-deliverables-group"
              >
                <h3 className="text-xs font-medium text-muted-foreground">
                  {t('managed.deliverables.groupDeliverables', {
                    count: deliverables.length,
                  })}
                </h3>
                {renderListItems(deliverables)}
              </section>
            )}
            <section
              className="space-y-1.5"
              data-testid="managed-references-group"
            >
              <h3 className="text-xs font-medium text-muted-foreground">
                {t('managed.deliverables.groupReferences', {
                  count: references.length,
                })}
              </h3>
              {renderListItems(references)}
            </section>
          </div>
        ) : (
          renderListItems(artifacts, 'managed-deliverable-list')
        )}
        {!selected && truncated && (
          <p
            className="rounded-md border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
            data-testid="managed-deliverable-truncated-notice"
          >
            {t('managed.deliverables.truncatedNotice', {
              count: artifacts.length,
            })}
          </p>
        )}
      </div>
    </aside>
  );
}

function DeliverableDetail({
  artifact,
  downloading,
  onDownload,
  onReadContent,
}: {
  artifact: WebShellSessionArtifact;
  downloading: boolean;
  onDownload?: () => void;
  onReadContent?: (
    artifact: WebShellSessionArtifact,
    signal?: AbortSignal,
    maxBytes?: number,
  ) => Promise<Blob>;
}) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const { artifact: artifactCustomization } = useWebShellCustomization();
  const resolveMeta = artifactCustomization?.resolveMeta;
  const onHostArtifactClick = artifactCustomization?.onClick;
  const resolvedMeta = resolveMeta?.(artifact, {
    turnId: artifact.turnId,
    sourceSessionId: artifact.sessionId,
  });
  const safeExternalUrl = isHttpArtifactUrl(artifact.url)
    ? artifact.url!.trim()
    : undefined;
  const canDownload =
    Boolean(onDownload) &&
    artifact.canReadContent === true &&
    !isArtifactContentReadBlocked(artifact);
  const previewMode = onReadContent ? getInlinePreviewMode(artifact) : null;
  const size = formatArtifactSize(artifact.sizeBytes);

  const [previewState, setPreviewState] = useState<
    | { kind: 'idle' }
    | { kind: 'loading' }
    | { kind: 'text'; text: string }
    | { kind: 'image'; url: string }
    | { kind: 'error'; message: string }
  >({ kind: 'idle' });
  const abortRef = useRef<AbortController | null>(null);
  const imageUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
    };
  }, []);

  const previewLoaded =
    previewState.kind === 'text' || previewState.kind === 'image';

  const handlePreview = async () => {
    if (
      !onReadContent ||
      !previewMode ||
      previewState.kind === 'loading' ||
      previewLoaded
    ) {
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setPreviewState({ kind: 'loading' });
    try {
      const blob = await onReadContent(
        artifact,
        controller.signal,
        MAX_INLINE_PREVIEW_BYTES,
      );
      if (controller.signal.aborted) return;
      if (
        typeof blob.size === 'number' &&
        blob.size > MAX_INLINE_PREVIEW_BYTES
      ) {
        setPreviewState({
          kind: 'error',
          message: t('managed.deliverables.previewTooLarge'),
        });
        return;
      }
      if (previewMode === 'image') {
        if (imageUrlRef.current) {
          URL.revokeObjectURL(imageUrlRef.current);
        }
        const objectUrl = URL.createObjectURL(blob);
        imageUrlRef.current = objectUrl;
        setPreviewState({ kind: 'image', url: objectUrl });
      } else {
        const text = await readBlobAsText(blob);
        if (controller.signal.aborted) return;
        setPreviewState({ kind: 'text', text });
      }
    } catch (caught) {
      if (controller.signal.aborted) return;
      setPreviewState({
        kind: 'error',
        message:
          caught instanceof Error && caught.name === 'DeliverableSizeLimitError'
            ? t('managed.deliverables.previewTooLarge')
            : caught instanceof Error
              ? caught.message
              : String(caught),
      });
    }
  };

  return (
    <div className="space-y-3" data-testid="managed-deliverable-detail">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="secondary">{artifact.storage}</Badge>
        <Badge variant="outline">{getArtifactTypeLabel(artifact)}</Badge>
        {artifact.role === 'reference' && (
          <Badge variant="outline">{t('turnOutputs.artifactReference')}</Badge>
        )}
        {artifact.revision !== undefined && (
          <Badge variant="outline">v{artifact.revision}</Badge>
        )}
        {artifact.contentStatus && artifact.contentStatus !== 'available' && (
          <Badge variant="outline">
            {artifact.contentStatus === 'oversized'
              ? t('turnOutputs.artifactOversized')
              : artifact.contentStatus === 'unavailable'
                ? t('turnOutputs.artifactContentUnavailable')
                : artifact.contentStatus}
          </Badge>
        )}
      </div>

      {artifact.description && (
        <p className="text-xs text-muted-foreground">{artifact.description}</p>
      )}

      <div className="flex flex-wrap gap-2">
        {previewMode && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={previewState.kind === 'loading' || previewLoaded}
            onClick={() => void handlePreview()}
          >
            <EyeIcon className="me-1.5 size-3.5" />
            {t('turnOutputs.preview')}
          </Button>
        )}
        {canDownload && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={downloading}
            onClick={onDownload}
          >
            <DownloadIcon className="me-1.5 size-3.5" />
            {t(downloading ? 'common.downloading' : 'common.download')}
          </Button>
        )}
        {safeExternalUrl && resolvedMeta?.clickable !== false && (
          <a
            href={safeExternalUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => {
              if (
                onHostArtifactClick?.(artifact, {
                  turnId: artifact.turnId,
                  sourceSessionId: artifact.sessionId,
                }) === true
              ) {
                event.preventDefault();
                return;
              }
              openExternalLink(event, safeExternalUrl);
            }}
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-input bg-background px-3 text-xs font-medium hover:bg-accent"
          >
            <ExternalLinkIcon className="size-3.5" />
            {t('common.open')}
          </a>
        )}
      </div>

      {previewState.kind === 'text' && (
        <pre
          className="max-h-72 overflow-auto rounded-md border bg-muted/30 p-2.5 font-mono text-xs whitespace-pre-wrap break-words"
          data-testid="managed-deliverable-preview-text"
        >
          {previewState.text}
        </pre>
      )}
      {previewState.kind === 'image' && (
        <img
          src={previewState.url}
          alt={resolvedMeta?.title?.trim() || artifactDisplayName(artifact)}
          className="max-h-72 w-full rounded-md border object-contain"
          data-testid="managed-deliverable-preview-image"
        />
      )}
      {previewState.kind === 'error' && (
        <p className="text-xs text-destructive" role="alert">
          {previewState.message}
        </p>
      )}

      {!canDownload &&
        !safeExternalUrl &&
        (artifact.storage === 'managed' ||
          artifact.contentStatus === 'oversized' ||
          artifact.contentStatus === 'unavailable') && (
          <p
            className="rounded-md border bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
            data-testid="managed-deliverable-content-notice"
          >
            {artifact.contentStatus === 'oversized'
              ? t('managed.deliverables.noticeOversized')
              : artifact.contentStatus === 'unavailable'
                ? t('managed.deliverables.noticeUnavailable')
                : t('managed.deliverables.noticeManaged')}
          </p>
        )}

      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs">
        <dt className="text-muted-foreground">
          {t('managed.deliverables.field.id')}
        </dt>
        <dd className="break-all font-mono">{artifact.id}</dd>
        {artifact.workspacePath && (
          <>
            <dt className="text-muted-foreground">
              {t('managed.deliverables.field.path')}
            </dt>
            <dd className="break-all font-mono">{artifact.workspacePath}</dd>
          </>
        )}
        {artifact.managedId && (
          <>
            <dt className="text-muted-foreground">
              {t('managed.deliverables.field.managedId')}
            </dt>
            <dd className="break-all font-mono">{artifact.managedId}</dd>
          </>
        )}
        {size && (
          <>
            <dt className="text-muted-foreground">
              {t('artifact.field.size')}
            </dt>
            <dd>{size}</dd>
          </>
        )}
        {artifact.turnId && (
          <>
            <dt className="text-muted-foreground">
              {t('artifact.field.turn')}
            </dt>
            <dd className="break-all font-mono">{artifact.turnId}</dd>
          </>
        )}
        {artifact.toolName && (
          <>
            <dt className="text-muted-foreground">
              {t('artifact.field.tool')}
            </dt>
            <dd className="font-mono">{artifact.toolName}</dd>
          </>
        )}
      </dl>

      {artifact.turnAttributions && artifact.turnAttributions.length > 0 && (
        <div className="space-y-1.5">
          <h3 className="text-xs font-medium text-muted-foreground">
            {t('managed.deliverables.turnHistory')}
          </h3>
          <ul className="space-y-1 text-xs">
            {artifact.turnAttributions.map((entry) => (
              <li
                key={`${entry.turnId}:${entry.revision}:${entry.action}`}
                className="flex items-center justify-between gap-2 rounded border px-2 py-1"
              >
                <span className="truncate font-mono">{entry.turnId}</span>
                <span className="shrink-0 text-muted-foreground">
                  {entry.action} · v{entry.revision}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
