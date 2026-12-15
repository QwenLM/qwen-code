import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isArtifactContentReadBlocked,
  type WebShellArtifactsProvider,
  type WebShellSessionArtifact,
} from '../artifacts/session-artifact-contract';
import { createProviderArtifactDownloader } from '../artifacts/artifactUtils';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { createManagedDeliverablesArtifactsProvider } from './managed-deliverables-adapter';
import type { ManagedDeliverablesProvider } from './managed-deliverables-types';

const EMPTY_DELIVERABLES: WebShellSessionArtifact[] = [];
const DELIVERABLES_REFRESH_DEBOUNCE_MS = 150;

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
  /** When false (background-mounted keep-alive), pause refreshes and subscriptions. */
  interactive?: boolean;
}

export interface ManagedDeliverablesState {
  artifacts: readonly WebShellSessionArtifact[];
  artifactById: ReadonlyMap<string, WebShellSessionArtifact>;
  loading: boolean;
  error: string | null;
  truncated: boolean;
  refresh: () => Promise<void>;
  readArtifactContent?: (
    artifact: WebShellSessionArtifact,
    signal?: AbortSignal,
  ) => Promise<Blob>;
  downloadArtifact?: (artifact: WebShellSessionArtifact) => Promise<void>;
}

interface ManagedDeliverablesRecord {
  readonly sessionId?: string;
  readonly provider?: WebShellArtifactsProvider;
  readonly artifacts: readonly WebShellSessionArtifact[];
  readonly error: string | null;
  readonly truncated: boolean;
}

const EMPTY_RECORD: ManagedDeliverablesRecord = {
  artifacts: EMPTY_DELIVERABLES,
  error: null,
  truncated: false,
};

/**
 * Loads session-scoped Managed Agent deliverable artifacts and refreshes on
 * `artifact.*` SSE version bumps. Degrades silently to an empty list on older
 * servers returning 404/405/501.
 */
export function useManagedDeliverables({
  sessionId,
  clientId,
  deliverables,
  artifactsProvider,
  version,
  interactive = true,
}: UseManagedDeliverablesOptions): ManagedDeliverablesState {
  const activeProvider = useMemo(
    () =>
      artifactsProvider ??
      (deliverables
        ? createManagedDeliverablesArtifactsProvider(deliverables, clientId)
        : undefined),
    [artifactsProvider, clientId, deliverables],
  );
  const [record, setRecord] = useState<ManagedDeliverablesRecord>(EMPTY_RECORD);
  const [loading, setLoading] = useState(false);
  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const versionRef = useRef(version);
  versionRef.current = version;
  const activeScopeRef = useRef<{
    sessionId?: string;
    provider?: WebShellArtifactsProvider;
    interactive: boolean;
    version: number;
  } | null>(null);
  const completedVersionRef = useRef<{
    sessionId?: string;
    provider?: WebShellArtifactsProvider;
    version: number;
  } | null>(null);

  const clearDebounceTimer = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const recordMatchesScope =
    record.sessionId === sessionId && record.provider === activeProvider;
  const artifacts = recordMatchesScope ? record.artifacts : EMPTY_DELIVERABLES;
  const error = recordMatchesScope ? record.error : null;
  const truncated = recordMatchesScope ? record.truncated : false;

  const refresh = useCallback(async () => {
    clearDebounceTimer();
    const requestId = ++requestIdRef.current;
    const requestedVersion = versionRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    if (!sessionId || !activeProvider) {
      completedVersionRef.current = {
        sessionId,
        provider: activeProvider,
        version: requestedVersion,
      };
      setRecord({
        sessionId,
        provider: activeProvider,
        artifacts: EMPTY_DELIVERABLES,
        error: null,
        truncated: false,
      });
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const result = await activeProvider.listArtifacts({
        sessionId,
        signal: controller.signal,
      });
      if (controller.signal.aborted || requestIdRef.current !== requestId) {
        return;
      }
      completedVersionRef.current = {
        sessionId,
        provider: activeProvider,
        version: requestedVersion,
      };
      setRecord({
        sessionId,
        provider: activeProvider,
        artifacts: [...result.artifacts],
        error: null,
        truncated: result.truncated === true,
      });
    } catch (caught) {
      if (controller.signal.aborted || requestIdRef.current !== requestId) {
        return;
      }
      completedVersionRef.current = {
        sessionId,
        provider: activeProvider,
        version: requestedVersion,
      };
      if (isUnsupportedEndpointError(caught)) {
        setRecord({
          sessionId,
          provider: activeProvider,
          artifacts: EMPTY_DELIVERABLES,
          error: null,
          truncated: false,
        });
      } else {
        const message =
          caught instanceof Error ? caught.message : String(caught);
        setRecord((current) => {
          const sameScope =
            current.sessionId === sessionId &&
            current.provider === activeProvider;
          return {
            sessionId,
            provider: activeProvider,
            artifacts: sameScope ? current.artifacts : EMPTY_DELIVERABLES,
            error: message,
            truncated: sameScope ? current.truncated : false,
          };
        });
      }
    } finally {
      if (requestIdRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [activeProvider, clearDebounceTimer, sessionId]);

  const scheduleRefresh = useCallback(() => {
    clearDebounceTimer();
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void refresh();
    }, DELIVERABLES_REFRESH_DEBOUNCE_MS);
  }, [clearDebounceTimer, refresh]);

  useEffect(() => {
    if (!interactive) {
      activeScopeRef.current = {
        sessionId,
        provider: activeProvider,
        interactive: false,
        version,
      };
      setLoading(false);
      return () => {
        clearDebounceTimer();
        abortRef.current?.abort();
        abortRef.current = null;
      };
    }
    if (!sessionId || !activeProvider) {
      activeScopeRef.current = {
        sessionId,
        provider: activeProvider,
        interactive: true,
        version,
      };
      void refresh();
      return () => {
        clearDebounceTimer();
        abortRef.current?.abort();
        abortRef.current = null;
      };
    }
    const prev = activeScopeRef.current;
    const isVersionBumpOnly =
      prev !== null &&
      prev.interactive &&
      prev.sessionId === sessionId &&
      prev.provider === activeProvider &&
      prev.version !== version;
    activeScopeRef.current = {
      sessionId,
      provider: activeProvider,
      interactive: true,
      version,
    };
    if (isVersionBumpOnly) {
      scheduleRefresh();
    } else {
      const alreadyUpToDate =
        completedVersionRef.current !== null &&
        completedVersionRef.current.sessionId === sessionId &&
        completedVersionRef.current.provider === activeProvider &&
        completedVersionRef.current.version === version &&
        !activeProvider.subscribe;
      if (!alreadyUpToDate) {
        void refresh();
      }
    }
    return () => {
      clearDebounceTimer();
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [
    activeProvider,
    clearDebounceTimer,
    interactive,
    refresh,
    scheduleRefresh,
    sessionId,
    version,
  ]);

  useEffect(() => {
    if (!interactive || !activeProvider?.subscribe || !sessionId) return;
    return activeProvider.subscribe(sessionId, () => {
      scheduleRefresh();
    });
  }, [activeProvider, interactive, scheduleRefresh, sessionId]);

  const readArtifactContent = useMemo(() => {
    const reader = activeProvider?.readArtifactContent;
    if (!reader) return undefined;
    return async (
      artifact: WebShellSessionArtifact,
      signal?: AbortSignal,
    ): Promise<Blob> => {
      const targetSessionId = artifact.sessionId ?? sessionId;
      if (!targetSessionId || isArtifactContentReadBlocked(artifact)) {
        throw new Error('Deliverable content is not readable');
      }
      return reader.call(activeProvider, artifact, {
        sessionId: targetSessionId,
        signal,
      });
    };
  }, [activeProvider, sessionId]);

  const downloadArtifact = useMemo(
    () => createProviderArtifactDownloader(activeProvider, sessionId),
    [activeProvider, sessionId],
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
    truncated,
    refresh,
    readArtifactContent,
    downloadArtifact,
  };
}
