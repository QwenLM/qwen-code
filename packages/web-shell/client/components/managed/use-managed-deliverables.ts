import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isArtifactContentReadBlocked,
  type WebShellArtifactsProvider,
  type WebShellSessionArtifact,
} from '../artifacts/session-artifact-contract';
import {
  artifactDisplayName,
  downloadBlobFile,
} from '../artifacts/artifactUtils';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { listManagedDeliverables } from './managed-deliverables-adapter';
import type { ManagedDeliverablesProvider } from './managed-deliverables-types';

const EMPTY_DELIVERABLES: WebShellSessionArtifact[] = [];

function isUnsupportedEndpointError(error: unknown): boolean {
  return (
    error instanceof JavaManagedAgentHttpError &&
    (error.status === 404 || error.status === 405 || error.status === 501)
  );
}

export interface UseManagedDeliverablesOptions {
  sessionId?: string;
  clientId: string;
  deliverables?: ManagedDeliverablesProvider;
  /** Optional host-injected provider taking precedence over `deliverables`. */
  artifactsProvider?: WebShellArtifactsProvider;
  /** Monotonic version incremented on `artifact.*` SSE events or resyncs. */
  version: number;
}

export interface ManagedDeliverablesState {
  artifacts: readonly WebShellSessionArtifact[];
  artifactById: ReadonlyMap<string, WebShellSessionArtifact>;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  readArtifactContent: (
    artifact: WebShellSessionArtifact,
    signal?: AbortSignal,
  ) => Promise<Blob>;
  downloadArtifact: (artifact: WebShellSessionArtifact) => Promise<void>;
}

/**
 * Loads and keeps session-scoped Managed Agent deliverable artifacts in sync
 * with `artifact.created|updated|removed` SSE events. Completely separate from
 * raw tool stdout/stderr captures (`provider.toolResults`).
 *
 * Gracefully degrades to an empty list when connected to an older server that
 * does not expose `/api/agent/web-shell/v1/deliverables/query` (404/405/501).
 */
export function useManagedDeliverables({
  sessionId,
  clientId,
  deliverables,
  artifactsProvider,
  version,
}: UseManagedDeliverablesOptions): ManagedDeliverablesState {
  const [artifacts, setArtifacts] =
    useState<readonly WebShellSessionArtifact[]>(EMPTY_DELIVERABLES);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const hasSource = Boolean(artifactsProvider || deliverables);

  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    if (!sessionId || !hasSource) {
      setArtifacts(EMPTY_DELIVERABLES);
      setLoading(false);
      setError(null);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const next = artifactsProvider
        ? (
            await artifactsProvider.listArtifacts({
              sessionId,
              signal: controller.signal,
            })
          ).artifacts
        : await listManagedDeliverables(deliverables!, sessionId, {
            clientId,
            signal: controller.signal,
          });
      if (controller.signal.aborted || requestIdRef.current !== requestId) {
        return;
      }
      setArtifacts([...next]);
      setError(null);
    } catch (caught) {
      if (controller.signal.aborted || requestIdRef.current !== requestId) {
        return;
      }
      if (isUnsupportedEndpointError(caught)) {
        setArtifacts(EMPTY_DELIVERABLES);
        setError(null);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      if (requestIdRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [artifactsProvider, clientId, deliverables, hasSource, sessionId]);

  useEffect(() => {
    void refresh();
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [refresh, version]);

  useEffect(() => {
    if (!artifactsProvider?.subscribe || !sessionId) return;
    return artifactsProvider.subscribe(sessionId, () => {
      void refresh();
    });
  }, [artifactsProvider, refresh, sessionId]);

  const readArtifactContent = useCallback(
    async (
      artifact: WebShellSessionArtifact,
      signal?: AbortSignal,
    ): Promise<Blob> => {
      if (!sessionId || isArtifactContentReadBlocked(artifact)) {
        throw new Error('Deliverable content is not readable');
      }
      if (artifactsProvider?.readArtifactContent) {
        return artifactsProvider.readArtifactContent(artifact, {
          sessionId,
          signal,
        });
      }
      if (deliverables) {
        return deliverables.downloadContent(sessionId, artifact.id, {
          revision: artifact.revision,
          signal,
        });
      }
      throw new Error('No deliverable content reader is configured');
    },
    [artifactsProvider, deliverables, sessionId],
  );

  const downloadArtifact = useCallback(
    async (artifact: WebShellSessionArtifact) => {
      if (!sessionId || isArtifactContentReadBlocked(artifact)) {
        return;
      }
      const blob = await readArtifactContent(artifact);
      downloadBlobFile(blob, artifactDisplayName(artifact));
    },
    [readArtifactContent, sessionId],
  );

  const artifactById = useMemo(
    () => new Map(artifacts.map((artifact) => [artifact.id, artifact])),
    [artifacts],
  );

  return {
    artifacts,
    artifactById,
    loading,
    error,
    refresh,
    readArtifactContent,
    downloadArtifact,
  };
}
