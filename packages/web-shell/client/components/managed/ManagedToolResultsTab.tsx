/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { Button } from '../ui/button';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { ManagedToolResultSummary } from './ManagedToolResultSummary';
import { ManagedArtifactContent } from './ManagedToolResultPanel';
import type {
  ManagedArtifact,
  ManagedToolResult,
  ManagedToolResultReader,
} from './managed-tool-result-types';

/**
 * Panel-tab projection of the Managed tool-results reader. It reuses the
 * dialog's presentational exports (ManagedToolResultSummary,
 * ManagedArtifactContent) and i18n keys; the reader orchestration mirrors the
 * dialog until S6 unifies the two surfaces.
 */
export function ManagedToolResultsTab({
  reader,
  sessionId,
  clientId,
  itemId,
}: {
  reader: ManagedToolResultReader;
  sessionId: string;
  clientId: string;
  itemId?: string;
}) {
  const { t } = useI18n();
  const [result, setResult] = useState<ManagedToolResult>();
  const [artifacts, setArtifacts] = useState<ManagedArtifact[]>([]);
  const [selectedId, setSelectedId] = useState<string>();
  const [nextCursor, setNextCursor] = useState<string>();
  const pageAbort = useRef<AbortController | undefined>(undefined);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const [owner, setOwner] = useState({ reader, sessionId, itemId });
  const ownsContent =
    owner.reader === reader &&
    owner.sessionId === sessionId &&
    owner.itemId === itemId;

  useEffect(() => {
    const abort = new AbortController();
    const options = { clientId, signal: abort.signal };
    setOwner({ reader, sessionId, itemId });
    setLoading(true);
    setError(undefined);
    setResult(undefined);
    setArtifacts([]);
    setSelectedId(undefined);
    setNextCursor(undefined);
    void (async () => {
      if (itemId) {
        const response = await reader.getResult(sessionId, itemId, options);
        if (abort.signal.aborted) return;
        setResult(response.result);
        setArtifacts(response.result.artifacts);
        setSelectedId(response.result.artifacts[0]?.id);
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
    <section
      className="min-w-0 space-y-3"
      aria-label={t('managed.result.outputs')}
    >
      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setRevision((value) => value + 1);
          }}
        >
          {t('managed.result.refresh')}
        </Button>
      </div>
      {(loading || !ownsContent) && <p role="status">{t('managed.loading')}</p>}
      {ownsContent && error !== undefined && <ToolResultError error={error} />}
      {ownsContent && result && <ManagedToolResultSummary result={result} />}
      {ownsContent && result?.preview && (
        <section aria-label={t('managed.result.preview')}>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap">
            {sanitizeControlChars(result.preview.text)}
          </pre>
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
        />
      )}
    </section>
  );
}

// Mirrors the dialog's private ResultError mapping; S6 owns unifying them.
function ToolResultError({ error }: { error: unknown }) {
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
