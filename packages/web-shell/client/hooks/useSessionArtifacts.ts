import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useActions,
  useConnection,
  useDaemonSessionOwnerGuard,
  useWorkspaceEventSignals,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  WebShellArtifactsProvider,
  WebShellSessionArtifact,
} from '../components/artifacts/session-artifact-contract';
import { useWebShellCustomization } from '../customization';
import { setBoundedMapEntry } from '../utils/bounded-map';

const SESSION_ARTIFACTS_FEATURE = 'session_artifacts';
const MAX_CACHED_SESSIONS = 20;

function cacheArtifacts<Owner>(
  cache: Map<
    string,
    { artifacts: WebShellSessionArtifact[]; hydratedOwner?: Owner }
  >,
  sessionKey: string,
  artifacts: WebShellSessionArtifact[],
  hydratedOwner?: Owner,
): void {
  setBoundedMapEntry(
    cache,
    sessionKey,
    { artifacts, hydratedOwner },
    MAX_CACHED_SESSIONS,
  );
}

// A stable empty array for sessions whose artifact list cannot load (e.g. a
// subagent session without an artifacts endpoint). Returning a fresh literal
// here would change `artifacts` identity every render and re-run every
// consumer effect that depends on it, which cascades into an update loop.
const EMPTY_ARTIFACTS: WebShellSessionArtifact[] = [];

export interface UseSessionArtifactsOptions {
  /** Overrides daemon `actions.loadArtifacts()` when supplied. */
  artifactsProvider?: WebShellArtifactsProvider;
  /** Explicit session id override when using an injected `artifactsProvider`. */
  sessionId?: string;
}

export interface SessionArtifactsState {
  artifacts: WebShellSessionArtifact[];
  artifactById: ReadonlyMap<string, WebShellSessionArtifact>;
  loading: boolean;
  error: string | null;
  hydrated: boolean;
  refresh: () => Promise<void>;
  markSourceUnavailable?: (source: WebShellSessionArtifact) => void;
  /**
   * Click-time artifact count from the session-list summary, valid only
   * while no authoritative data exists for the current session (no cache
   * entry, no keyed restored snapshot). Undefined once the load-embedded
   * snapshot or a gated fetch lands, so a stale hint cannot outlive the load.
   */
  artifactCountHint?: number;
}

export function useSessionArtifacts(
  options?: UseSessionArtifactsOptions,
): SessionArtifactsState {
  const actions = useActions();
  const connection = useConnection();
  const customization = useWebShellCustomization();
  const artifactsProvider =
    options?.artifactsProvider ?? customization.artifactsProvider;
  const ownerGuard = useDaemonSessionOwnerGuard();
  const ownerRef = useRef(ownerGuard.capture());
  if (!artifactsProvider && !ownerRef.current?.isCurrent()) {
    ownerRef.current = ownerGuard.capture();
  }
  const owner = ownerRef.current;
  const workspaceEventSignals = useWorkspaceEventSignals();
  const artifactsVersion = workspaceEventSignals?.artifactsVersion;
  const isConnected = connection.status === 'connected';
  const catchingUp = connection.catchingUp === true;
  const supportsArtifacts =
    Boolean(artifactsProvider) ||
    (connection.capabilities?.features?.includes(SESSION_ARTIFACTS_FEATURE) ??
      false);
  const sessionId = options?.sessionId ?? connection.sessionId;
  const isFreshEmptySession =
    !artifactsProvider &&
    connection.freshEmptySession === true &&
    sessionId !== undefined &&
    connection.sessionId === sessionId;
  const sessionKey = sessionId
    ? `${connection.workspaceCwd ?? ''}\0${sessionId}`
    : undefined;
  const [, setArtifacts] = useState<WebShellSessionArtifact[]>([]);
  const [providerError, setProviderError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const providerIdentityRef = useRef(artifactsProvider);
  const artifactsBySessionRef = useRef(
    new Map<
      string,
      { artifacts: WebShellSessionArtifact[]; hydratedOwner?: typeof owner }
    >(),
  );
  if (providerIdentityRef.current !== artifactsProvider) {
    providerIdentityRef.current = artifactsProvider;
    artifactsBySessionRef.current.clear();
  }
  const previousArtifactsVersionRef = useRef(artifactsVersion);

  const restoredSnapshot =
    !artifactsProvider && connection.restoredArtifactsSessionId === sessionId
      ? connection.restoredArtifacts
      : undefined;
  // Read by the refresh failure path: a failed gated fetch must not cache an
  // empty placeholder over a snapshot the client already holds for this session.
  const restoredSnapshotRef = useRef(restoredSnapshot);
  restoredSnapshotRef.current = restoredSnapshot;
  // Track whether this (sessionKey, owner) entered SSE catch-up or received an
  // artifact SSE signal; when neither happened, the authoritative snapshot
  // embedded in POST /session/:id/load avoids a duplicate initial GET.
  const artifactSyncStateRef = useRef<{
    sessionKey: string | undefined;
    owner: typeof owner;
    needsLiveFetch: boolean;
  }>({
    sessionKey,
    owner,
    needsLiveFetch: catchingUp,
  });
  if (
    artifactSyncStateRef.current.sessionKey !== sessionKey ||
    artifactSyncStateRef.current.owner !== owner
  ) {
    artifactSyncStateRef.current = {
      sessionKey,
      owner,
      needsLiveFetch: catchingUp,
    };
  } else if (catchingUp) {
    artifactSyncStateRef.current.needsLiveFetch = true;
  }

  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    if (!sessionKey || !sessionId) {
      setProviderError(null);
      setArtifacts([]);
      return;
    }
    if (artifactsProvider) {
      const controller = new AbortController();
      abortControllerRef.current = controller;
      try {
        const result = await artifactsProvider.listArtifacts({
          sessionId,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (requestIdRef.current === requestId) {
          cacheArtifacts(
            artifactsBySessionRef.current,
            sessionKey,
            [...result.artifacts],
            owner,
          );
          setProviderError(null);
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (requestIdRef.current === requestId) {
          setProviderError(
            error instanceof Error ? error.message : String(error),
          );
          if (!artifactsBySessionRef.current.has(sessionKey)) {
            cacheArtifacts(artifactsBySessionRef.current, sessionKey, []);
          }
        }
      } finally {
        if (requestIdRef.current === requestId) {
          setArtifacts(
            artifactsBySessionRef.current.get(sessionKey)?.artifacts ??
              EMPTY_ARTIFACTS,
          );
        }
      }
      return;
    }
    if (!isConnected || catchingUp || !supportsArtifacts) {
      return;
    }
    try {
      const result = await actions.loadArtifacts();
      if (!owner.isCurrent()) return;
      if (requestIdRef.current === requestId) {
        if (
          artifactSyncStateRef.current.sessionKey === sessionKey &&
          artifactSyncStateRef.current.owner === owner
        ) {
          artifactSyncStateRef.current.needsLiveFetch = false;
        }
        cacheArtifacts(
          artifactsBySessionRef.current,
          sessionKey,
          result.artifacts,
          owner,
        );
      }
    } catch {
      // The artifacts panel treats a failed refresh as an empty error state —
      // but only when there is no load-embedded snapshot to keep showing. A
      // cached [] would shadow the snapshot for the rest of the hook's life,
      // since ?? does not fall through on a defined empty array.
      if (
        requestIdRef.current === requestId &&
        owner.isCurrent() &&
        !artifactsBySessionRef.current.has(sessionKey) &&
        restoredSnapshotRef.current === undefined
      ) {
        cacheArtifacts(artifactsBySessionRef.current, sessionKey, []);
      }
    } finally {
      if (requestIdRef.current === requestId) {
        setArtifacts(
          artifactsBySessionRef.current.get(sessionKey)?.artifacts ??
            EMPTY_ARTIFACTS,
        );
      }
    }
  }, [
    actions,
    artifactsProvider,
    catchingUp,
    isConnected,
    owner,
    sessionId,
    sessionKey,
    supportsArtifacts,
  ]);

  useEffect(() => {
    if (isFreshEmptySession && sessionKey && isConnected && !catchingUp) {
      cacheArtifacts(
        artifactsBySessionRef.current,
        sessionKey,
        EMPTY_ARTIFACTS,
        owner,
      );
      setProviderError(null);
      setArtifacts(EMPTY_ARTIFACTS);
      return;
    }
    if (
      !artifactsProvider &&
      sessionKey &&
      isConnected &&
      !catchingUp &&
      supportsArtifacts &&
      restoredSnapshot !== undefined &&
      !artifactSyncStateRef.current.needsLiveFetch
    ) {
      if (
        artifactsBySessionRef.current.get(sessionKey)?.hydratedOwner !== owner
      ) {
        const seeded =
          restoredSnapshot.length > 0 ? restoredSnapshot : EMPTY_ARTIFACTS;
        cacheArtifacts(
          artifactsBySessionRef.current,
          sessionKey,
          seeded,
          owner,
        );
        setProviderError(null);
        setArtifacts(seeded);
      }
      return;
    }
    void refresh();
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [
    artifactsProvider,
    catchingUp,
    isConnected,
    isFreshEmptySession,
    owner,
    refresh,
    restoredSnapshot,
    sessionKey,
    supportsArtifacts,
  ]);

  useEffect(() => {
    if (!artifactsProvider?.subscribe || !sessionId) return;
    return artifactsProvider.subscribe(sessionId, () => {
      void refresh();
    });
  }, [artifactsProvider, refresh, sessionId]);

  useEffect(() => {
    const previous = previousArtifactsVersionRef.current;
    previousArtifactsVersionRef.current = artifactsVersion;
    if (
      !artifactsProvider &&
      previous !== undefined &&
      artifactsVersion !== undefined &&
      artifactsVersion !== previous
    ) {
      artifactSyncStateRef.current.needsLiveFetch = true;
      void refresh();
    }
  }, [artifactsProvider, artifactsVersion, refresh]);

  const markSourceUnavailable = useCallback(
    (source: WebShellSessionArtifact) => {
      if (!sessionKey || !owner.isCurrent()) return;
      const entry = artifactsBySessionRef.current.get(sessionKey);
      // A late download must not invalidate a refreshed file with the same ID.
      if (entry?.hydratedOwner !== owner || !entry.artifacts.includes(source)) {
        return;
      }
      const next = entry.artifacts.map((item) =>
        item === source ? { ...item, canReadContent: false } : item,
      );
      cacheArtifacts(artifactsBySessionRef.current, sessionKey, next, owner);
      setArtifacts(next);
    },
    [owner, sessionKey],
  );

  const visibleArtifacts =
    sessionKey && supportsArtifacts
      ? (artifactsBySessionRef.current.get(sessionKey)?.artifacts ??
        restoredSnapshot ??
        EMPTY_ARTIFACTS)
      : EMPTY_ARTIFACTS;
  const artifactById = useMemo(
    () => new Map(visibleArtifacts.map((artifact) => [artifact.id, artifact])),
    [visibleArtifacts],
  );
  const hydrated = Boolean(
    sessionKey &&
      artifactsBySessionRef.current.get(sessionKey)?.hydratedOwner === owner,
  );
  // The hint bridges the click→load window only. Any authoritative data for
  // this session — a cache entry (even an empty list from a successful fetch)
  // or the keyed restored snapshot — retires it; the session keying keeps the
  // optimistic switch from leaking the previous session's count.
  const artifactCountHint =
    !artifactsProvider &&
    sessionKey &&
    supportsArtifacts &&
    connection.artifactCountHintSessionId === sessionId &&
    connection.artifactCountHint !== undefined &&
    connection.artifactCountHint > 0 &&
    !artifactsBySessionRef.current.has(sessionKey) &&
    restoredSnapshot === undefined
      ? connection.artifactCountHint
      : undefined;
  return {
    artifacts: visibleArtifacts,
    artifactById,
    loading:
      Boolean(
        sessionId &&
          (artifactsProvider
            ? true
            : isConnected && !connection.catchingUp && supportsArtifacts),
      ) &&
      Boolean(sessionKey && !artifactsBySessionRef.current.has(sessionKey)) &&
      // The embedded snapshot already supplies a list; showing a skeleton over
      // it between catch-up and the gated fetch would flicker the early entry.
      restoredSnapshot === undefined,
    error: artifactsProvider ? providerError : null,
    hydrated,
    refresh,
    markSourceUnavailable:
      hydrated && !artifactsProvider ? markSourceUnavailable : undefined,
    artifactCountHint,
  };
}
