import { useEffect, useMemo, useRef, useState } from 'react';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useI18n } from '../../i18n';
import { writeClipboardText } from '../../utils/clipboard';
import { formatArtifactSize } from '../artifacts/artifactUtils';
import { ToolCallDetail } from '../artifacts/tool-call-detail';
import { DataResultCard } from '../messages/DataResultCard';
import { parseDataResult } from '../messages/data-result';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedToolResultSummary } from './ManagedToolResultSummary';
import { approvedDataPreview } from './managed-data-result';
import type {
  ManagedArtifact,
  ManagedArtifactResponse,
  ManagedToolResultResponse,
  ManagedToolResultReader,
} from './managed-tool-result-types';

export const MANAGED_OUTPUT_PAGE_BYTES = 64 * 1024;
const MAX_CACHE_BYTES = 4 * (MANAGED_OUTPUT_PAGE_BYTES + 3);
// The approved excerpt is bounded server-side by the approval flow; the
// transcript-card cap would hide content the account is allowed to read.
const NO_DETAIL_CAP = Number.MAX_SAFE_INTEGER;

export function ManagedToolResultPanel({
  reader,
  sessionId,
  clientId,
  itemId,
  onClose,
}: {
  reader: ManagedToolResultReader;
  sessionId: string;
  clientId: string;
  itemId?: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[calc(90vh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] overflow-y-auto sm:max-w-3xl"
        aria-describedby="managed-output-description"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>{t('managed.result.outputs')}</DialogTitle>
          <DialogDescription id="managed-output-description">
            {t('managed.result.description')}
          </DialogDescription>
        </DialogHeader>
        <ManagedToolResultContent
          reader={reader}
          sessionId={sessionId}
          clientId={clientId}
          itemId={itemId}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
}

export function ManagedToolResultContent({
  reader,
  sessionId,
  clientId,
  itemId,
  onClose,
}: {
  reader: ManagedToolResultReader;
  sessionId: string;
  clientId: string;
  itemId?: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [response, setResponse] = useState<ManagedToolResultResponse>();
  const result = response?.result;
  const [artifacts, setArtifacts] = useState<ManagedArtifact[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [nextCursor, setNextCursor] = useState<string>();
  const pageAbort = useRef<AbortController | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [owner, setOwner] = useState({
    reader,
    sessionId,
    clientId,
    itemId,
    revision,
  });
  const ownsContent =
    owner.reader === reader &&
    owner.sessionId === sessionId &&
    owner.clientId === clientId &&
    owner.revision === revision &&
    owner.itemId === itemId;

  useEffect(() => {
    const abort = new AbortController();
    const options = { clientId, signal: abort.signal };
    setOwner({ reader, sessionId, clientId, itemId, revision });
    setLoading(true);
    setError(undefined);
    setResponse(undefined);
    setArtifacts([]);
    setSelectedId(undefined);
    setNextCursor(undefined);
    void (async () => {
      if (itemId) {
        const detail = await reader.getResult(sessionId, itemId, options);
        if (abort.signal.aborted) return;
        setResponse(detail);
        setArtifacts(detail.result.artifacts);
        setSelectedId(detail.result.artifacts[0]?.id);
      } else {
        const page = await reader.listArtifacts(sessionId, {
          ...options,
          limit: 50,
        });
        if (abort.signal.aborted) return;
        setArtifacts(page.data.map((entry) => entry.artifact));
        setSelectedId(page.data[0]?.artifact.id);
        setNextCursor(
          page.hasMore ? (page.nextCursor ?? undefined) : undefined,
        );
      }
    })()
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) setError(failure);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => {
      abort.abort();
      pageAbort.current?.abort();
    };
  }, [reader, sessionId, clientId, itemId, revision]);

  const loadMore = async () => {
    if (!nextCursor || loading) return;
    const abort = new AbortController();
    pageAbort.current = abort;
    setLoading(true);
    setError(undefined);
    try {
      const page = await reader.listArtifacts(sessionId, {
        clientId,
        signal: abort.signal,
        cursor: nextCursor,
        limit: 50,
      });
      if (abort.signal.aborted) return;
      setArtifacts((current) => [
        ...new Map(
          [...current, ...page.data.map((entry) => entry.artifact)].map(
            (artifact) => [artifact.id, artifact],
          ),
        ).values(),
      ]);
      setNextCursor(page.hasMore ? (page.nextCursor ?? undefined) : undefined);
    } catch (failure) {
      if (!abort.signal.aborted) setError(failure);
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  };

  const selected = ownsContent
    ? artifacts.find((artifact) => artifact.id === selectedId)
    : undefined;
  return (
    <>
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          onClick={() => {
            setRevision((value) => value + 1);
          }}
        >
          {t('managed.result.refresh')}
        </Button>
        {onClose && (
          <Button variant="ghost" onClick={onClose}>
            {t('managed.result.close')}
          </Button>
        )}
      </div>
      {(loading || !ownsContent) && <p role="status">{t('managed.loading')}</p>}
      {ownsContent && error !== undefined && <ResultError error={error} />}
      {ownsContent && result && <ManagedToolResultSummary result={result} />}
      {ownsContent && result?.preview && (
        <section aria-label={t('managed.result.preview')}>
          <ToolCallDetail text={result.preview.text} limit={NO_DETAIL_CAP} />
          {result.preview.truncated && (
            <p>{t('managed.result.previewTruncated')}</p>
          )}
        </section>
      )}
      {ownsContent &&
        !loading &&
        error === undefined &&
        artifacts.length === 0 && <p>{t('managed.result.empty')}</p>}
      {ownsContent && artifacts.length > 0 && (
        <div
          className="flex flex-wrap gap-2"
          role="group"
          aria-label={t('managed.result.outputs')}
        >
          {artifacts.map((artifact) => (
            <Button
              key={artifact.id}
              variant={artifact.id === selectedId ? 'secondary' : 'outline'}
              aria-pressed={artifact.id === selectedId}
              onClick={() => setSelectedId(artifact.id)}
            >
              {artifact.stream_role} · {artifact.byte_length.toLocaleString()} B
            </Button>
          ))}
        </div>
      )}
      {ownsContent && nextCursor && (
        <Button
          variant="outline"
          disabled={loading}
          onClick={() => void loadMore()}
        >
          {t('managed.more')}
        </Button>
      )}
      {selected && (
        <ManagedArtifactContent
          key={`${sessionId}:${selected.id}:${selected.revision}:${revision}`}
          artifact={selected}
          reader={reader}
          clientId={clientId}
          approvedPreview={
            clientId
              ? approvedDataPreview(response, selected, sessionId, itemId)
              : undefined
          }
        />
      )}
    </>
  );
}

interface CachedPage {
  bytes: Uint8Array;
  prefix: Uint8Array;
}

export function ManagedArtifactContent({
  artifact,
  reader,
  clientId,
  approvedPreview,
}: {
  artifact: ManagedArtifact;
  reader: ManagedToolResultReader;
  clientId: string;
  approvedPreview?: string;
}) {
  const { t } = useI18n();
  const [metadata, setMetadata] = useState<ManagedArtifactResponse>();
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<CachedPage>();
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState<unknown>();
  const [downloadError, setDownloadError] = useState<unknown>();
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();
  const [copied, flashCopied] = useCopiedFlash();
  const copyVersion = useRef(0);
  const cache = useRef(new Map<number, CachedPage>());
  const lifetime = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const abort = new AbortController();
    lifetime.current = abort;
    void reader
      .getArtifact(artifact.session_id, artifact.id, {
        clientId,
        signal: abort.signal,
      })
      .then((response) => {
        if (abort.signal.aborted) return;
        if (
          response.artifact.revision !== artifact.revision ||
          response.artifact.sha256 !== artifact.sha256
        ) {
          throw new JavaManagedAgentHttpError(
            412,
            'artifact_revision_changed',
            'Artifact revision changed',
          );
        }
        setMetadata(response);
      })
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) {
          setError(failure);
          setLoading(false);
        }
      });
    const pages = cache.current;
    return () => {
      abort.abort();
      pages.clear();
    };
  }, [reader, artifact, clientId]);

  useEffect(() => {
    if (!metadata) return undefined;
    const abort = new AbortController();
    setPage(undefined);
    setError(undefined);
    if (
      !metadata.access.can_read_content ||
      metadata.artifact.availability !== 'available'
    ) {
      setLoading(false);
      return () => abort.abort();
    }
    setLoading(true);
    void (async () => {
      let loaded = cache.current.get(offset);
      if (!loaded) {
        const options = { clientId, signal: abort.signal };
        const bytes =
          artifact.byte_length === 0
            ? new Uint8Array()
            : await reader.readRange(
                artifact,
                offset,
                MANAGED_OUTPUT_PAGE_BYTES,
                options,
              );
        const previous = cache.current.get(offset - MANAGED_OUTPUT_PAGE_BYTES);
        // A UTF-8 character spans at most 4 bytes, so the previous page's last
        // 3 bytes can be an incomplete character; they prime this page's
        // TextDecoder (whose output for them is discarded — those bytes were
        // already rendered with the previous page) so a character split across
        // the page boundary stays whole.
        const prefix =
          offset === 0
            ? new Uint8Array()
            : previous
              ? previous.bytes.slice(-3)
              : await reader.readRange(artifact, offset - 3, 3, options);
        loaded = { bytes, prefix };
        if (abort.signal.aborted) return;
        cache.current.set(offset, loaded);
        let total = [...cache.current.values()].reduce(
          (sum, entry) =>
            sum + entry.bytes.byteLength + entry.prefix.byteLength,
          0,
        );
        while (total > MAX_CACHE_BYTES) {
          const first = cache.current.entries().next().value;
          if (!first) break;
          total -= first[1].bytes.byteLength + first[1].prefix.byteLength;
          cache.current.delete(first[0]);
        }
      }
      if (!abort.signal.aborted) setPage(loaded);
    })()
      .catch((failure: unknown) => {
        if (!abort.signal.aborted) setError(failure);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [reader, artifact, clientId, metadata, offset]);

  useEffect(() => {
    copyVersion.current++;
    setCopyStatus(undefined);
  }, [artifact, offset]);

  const canRead =
    metadata?.access.can_read_content &&
    metadata.artifact.availability === 'available';
  const maxDownloadBytes = reader.maxDownloadBytes;
  const downloadTooLarge =
    reader.canDownload &&
    maxDownloadBytes !== undefined &&
    artifact.byte_length > maxDownloadBytes;
  const downloadLimitLabel =
    maxDownloadBytes !== undefined
      ? maxDownloadBytes >= 1024 * 1024 &&
        maxDownloadBytes % (1024 * 1024) === 0
        ? `${maxDownloadBytes / (1024 * 1024)} MiB`
        : (formatArtifactSize(maxDownloadBytes) ?? '')
      : '';
  const download = async () => {
    const abort = lifetime.current;
    if (
      !abort ||
      abort.signal.aborted ||
      !canRead ||
      downloading ||
      downloadTooLarge
    )
      return;
    setDownloading(true);
    setDownloadError(undefined);
    try {
      await reader.downloadArtifact(artifact, {
        clientId,
        signal: abort.signal,
      });
    } catch (failure) {
      if (
        !abort.signal.aborted &&
        !(failure instanceof DOMException && failure.name === 'AbortError')
      )
        setDownloadError(failure);
    } finally {
      if (!abort.signal.aborted) setDownloading(false);
    }
  };

  const text = useMemo(() => {
    if (!page) return '';
    const decoder = new TextDecoder();
    decoder.decode(page.prefix, { stream: true });
    return sanitizeControlChars(
      decoder.decode(page.bytes, {
        stream: offset + page.bytes.byteLength < artifact.byte_length,
      }),
    );
  }, [page, offset, artifact.byte_length]);
  const dataResult = useMemo(() => {
    const current = metadata?.artifact;
    if (
      !approvedPreview ||
      !page ||
      offset !== 0 ||
      metadata?.access.can_read_content !== true ||
      current?.availability !== 'available' ||
      current.id !== artifact.id ||
      current.session_id !== artifact.session_id ||
      current.result_id !== artifact.result_id ||
      current.stream_role !== 'stdout' ||
      current.byte_length !== artifact.byte_length ||
      page.bytes.byteLength !== artifact.byte_length
    )
      return undefined;
    // Projection sanitization can remove bytes without marking a preview clipped.
    const bytes = new TextEncoder().encode(approvedPreview);
    if (
      bytes.length !== page.bytes.length ||
      !bytes.every((byte, i) => byte === page.bytes[i])
    )
      return undefined;
    return parseDataResult(approvedPreview);
  }, [approvedPreview, artifact, metadata, offset, page]);
  const copyPage = async () => {
    // Per-invocation token: a newer copy on the same page must invalidate an
    // older in-flight attempt, so its late rejection cannot paint over the
    // newer success (page/artifact changes also bump the token).
    const version = ++copyVersion.current;
    setCopyStatus(undefined);
    try {
      await writeClipboardText(text);
      if (version === copyVersion.current) {
        setCopyStatus('copied');
        flashCopied();
      }
    } catch {
      if (version === copyVersion.current) setCopyStatus('failed');
    }
  };
  return (
    <section className="min-w-0 space-y-3" aria-label={artifact.stream_role}>
      {loading && <p role="status">{t('managed.result.reading')}</p>}
      {error !== undefined && <ResultError error={error} />}
      {metadata && !metadata.access.can_read_content && (
        <p>{t('managed.result.forbidden')}</p>
      )}
      {metadata?.artifact.availability === 'unavailable' && (
        <p>{t('managed.result.unavailable')}</p>
      )}
      {page && (
        <>
          <p className="text-xs text-muted-foreground">
            {t('managed.result.range', {
              start: offset,
              end: offset + page.bytes.byteLength,
              total: artifact.byte_length,
            })}
          </p>
          {dataResult && approvedPreview ? (
            <DataResultCard result={dataResult} original={approvedPreview} />
          ) : (
            <pre
              className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-all rounded border p-3"
              data-managed-output-bytes={page.bytes.byteLength}
            >
              {artifact.byte_length === 0
                ? t('managed.result.emptyStream')
                : text}
            </pre>
          )}
        </>
      )}
      {canRead && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={loading || offset === 0}
            onClick={() =>
              setOffset((value) =>
                Math.max(0, value - MANAGED_OUTPUT_PAGE_BYTES),
              )
            }
          >
            {t('managed.result.previous')}
          </Button>
          <Button
            variant="outline"
            disabled={
              loading ||
              offset + MANAGED_OUTPUT_PAGE_BYTES >= artifact.byte_length
            }
            onClick={() =>
              setOffset((value) => value + MANAGED_OUTPUT_PAGE_BYTES)
            }
          >
            {t('managed.result.next')}
          </Button>
          <Button
            variant="outline"
            disabled={loading || !page || artifact.byte_length === 0}
            aria-label={t('trajectory.detail.copySection', {
              section: artifact.stream_role,
            })}
            title={t('trajectory.detail.copySection', {
              section: artifact.stream_role,
            })}
            onClick={() => void copyPage()}
          >
            {t(
              copied && copyStatus === 'copied'
                ? 'trajectory.inspector.copied'
                : 'common.copy',
            )}
          </Button>
          {!reader.canDownload ? (
            <p className="text-xs text-muted-foreground">
              {t('managed.result.downloadUnsupported')}
            </p>
          ) : downloadTooLarge ? (
            <p className="text-xs text-muted-foreground">
              {t('managed.result.downloadTooLarge', {
                limit: downloadLimitLabel,
              })}
            </p>
          ) : (
            <Button disabled={downloading} onClick={() => void download()}>
              {t(downloading ? 'common.downloading' : 'common.download')}
            </Button>
          )}
        </div>
      )}
      {/* Live regions announce content changes, not populated insertions;
          keep the region mounted so both outcomes are read out, mirroring
          the trajectory inspector. */}
      <p role="status" className="text-xs text-muted-foreground">
        {copyStatus &&
          t(
            copyStatus === 'copied'
              ? 'trajectory.inspector.copied'
              : 'trajectory.inspector.copyFailed',
          )}
      </p>
      {downloadError !== undefined && <ResultError error={downloadError} />}
    </section>
  );
}

function ResultError({ error }: { error: unknown }) {
  const { t } = useI18n();
  const message =
    error instanceof JavaManagedAgentHttpError && error.status === 410
      ? t('managed.result.expired')
      : error instanceof JavaManagedAgentHttpError && error.status === 412
        ? t('managed.result.changed')
        : error instanceof JavaManagedAgentHttpError && error.status === 403
          ? t('managed.result.forbidden')
          : error instanceof Error
            ? error.message
            : String(error);
  return (
    <p role="alert" className="text-destructive">
      {message}
    </p>
  );
}
