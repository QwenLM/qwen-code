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
interface ManagedDeliverablesRecord {
  readonly sessionId?: string;
  readonly deliverables?: ManagedDeliverablesProvider;
  readonly artifactsProvider?: WebShellArtifactsProvider;
  readonly artifacts: readonly WebShellSessionArtifact[];
  readonly error: string | null;
}

const EMPTY_RECORD: ManagedDeliverablesRecord = {
  artifacts: EMPTY_DELIVERABLES,
  error: null,
};

export function useManagedDeliverables({
  sessionId,
  clientId,
  deliverables,
  artifactsProvider,
  version,
}: UseManagedDeliverablesOptions): ManagedDeliverablesState {
  const [record, setRecord] = useState<ManagedDeliverablesRecord>(EMPTY_RECORD);
  const [loading, setLoading] = useState(false);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const hasSource = Boolean(artifactsProvider || deliverables);
  const recordMatchesScope =
    record.sessionId === sessionId &&
    record.deliverables === deliverables &&
    record.artifactsProvider === artifactsProvider;
  const artifacts = recordMatchesScope ? record.artifacts : EMPTY_DELIVERABLES;
  const error = recordMatchesScope ? record.error : null;

  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    if (!sessionId || !hasSource) {
      setRecord({
        sessionId,
        deliverables,
        artifactsProvider,
        artifacts: EMPTY_DELIVERABLES,
        error: null,
      });
      setLoading(false);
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
      setRecord({
        sessionId,
        deliverables,
        artifactsProvider,
        artifacts: [...next],
        error: null,
      });
    } catch (caught) {
      if (controller.signal.aborted || requestIdRef.current !== requestId) {
        return;
      }
      if (isUnsupportedEndpointError(caught)) {
        setRecord({
          sessionId,
          deliverables,
          artifactsProvider,
          artifacts: EMPTY_DELIVERABLES,
          error: null,
        });
      } else {
        const message =
          caught instanceof Error ? caught.message : String(caught);
        setRecord((current) => {
          const sameScope =
            current.sessionId === sessionId &&
            current.deliverables === deliverables &&
            current.artifactsProvider === artifactsProvider;
          return {
            sessionId,
            deliverables,
            artifactsProvider,
            artifacts: sameScope ? current.artifacts : EMPTY_DELIVERABLES,
            error: message,
          };
        });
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
      const targetSessionId = artifact.sessionId ?? sessionId;
      if (!targetSessionId || isArtifactContentReadBlocked(artifact)) {
        throw new Error('Deliverable content is not readable');
      }
      if (artifactsProvider?.readArtifactContent) {
        return artifactsProvider.readArtifactContent(artifact, {
          sessionId: targetSessionId,
          signal,
        });
      }
      if (deliverables) {
        return deliverables.downloadContent(targetSessionId, artifact.id, {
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
      const targetSessionId = artifact.sessionId ?? sessionId;
      if (!targetSessionId || isArtifactContentReadBlocked(artifact)) {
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
