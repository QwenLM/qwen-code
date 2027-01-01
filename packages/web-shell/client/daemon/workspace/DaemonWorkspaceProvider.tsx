/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ComposerWorkspaceProvider } from '../../hooks/useComposerWorkspace.js';
import type {
  DaemonBrand,
  DaemonCapabilities,
  DaemonClientOptions,
} from '@qwen-code/sdk/daemon';
import { DaemonClient, DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  DaemonAvailability,
  createDaemonClient,
  normalizeCapabilityFeatures,
  registerDaemonAvailability,
} from '../availability.js';
import { DaemonAvailabilityContext } from '../availability-context.js';
import { getSessionCatalogStore } from '../../session-catalog/session-catalog-store.js';
import { createDaemonWorkspaceActions } from './actions.js';
import { setBoundedMapEntry } from '../../utils/bounded-map.js';
import { WorkspaceRuntimeContext } from '../../utils/workspace-context.js';
import {
  ImageProxyContext,
  useMergedImageProxyConfig,
} from '../../components/messages/image-proxy-auth.js';
import type {
  DaemonWorkspaceContextValue,
  DaemonWorkspaceProviderProps,
  DaemonWorkspaceActions,
  DaemonWorkspaceStatus,
} from './types.js';

const DaemonWorkspaceContext = WorkspaceRuntimeContext;

// Module-copy marker for diagnosing "must be used within" failures. When the
// page ends up with two copies of this module (a Vite dev module-graph hiccup,
// a host bundling both web-shell entries), each copy has its own
// DaemonWorkspaceContext, so a consumer resolved to one copy reads no provider
// even though a provider from the other copy is mounted. The registry records
// which module copies rendered a provider — and whether they produced a
// context value — so the strict hook's error can say which case it hit. The
// id carries the module URL so the message points at the offending chunk; the
// esbuild iife build for export documents lowers import.meta to {}, hence the
// guarded fallback. Diagnostic only — the context itself is never shared.
const moduleUrl =
  typeof import.meta.url === 'string' && import.meta.url
    ? import.meta.url
    : 'web-shell/DaemonWorkspaceProvider';
const moduleInstanceId = `${moduleUrl}#${Math.random().toString(36).slice(2, 8)}`;

type ProviderCopyState =
  // Rendered, but never produced a context value (e.g. autoConnect={false}).
  | 'rendered'
  // Produced a context value at least once. Terminal state for the copy: a
  // discarded or unmounted render keeps it, and the guard's wording hedges.
  | 'provided';

const PROVIDER_REGISTRY_KEY = '__qwenWebShellDaemonWorkspaceProviderCopies';
// Hot re-evaluation mints a fresh id per save; cap so a long dev session
// cannot grow the breadcrumb (or the error message) without bound.
const MAX_TRACKED_PROVIDER_COPIES = 8;

function providerCopyRegistry(): Map<string, ProviderCopyState> {
  const scope = globalThis as typeof globalThis & {
    [PROVIDER_REGISTRY_KEY]?: Map<string, ProviderCopyState>;
  };
  return (scope[PROVIDER_REGISTRY_KEY] ??= new Map());
}

function recordProviderCopy(id: string, provided: boolean): void {
  const registry = providerCopyRegistry();
  const next: ProviderCopyState =
    provided || registry.get(id) === 'provided' ? 'provided' : 'rendered';
  // Re-recording moves the entry to the newest position, so the cap evicts
  // stale copies (e.g. from hot re-evaluations whose provider is gone),
  // never a live one — a live provider re-records on every render.
  setBoundedMapEntry(registry, id, next, MAX_TRACKED_PROVIDER_COPIES);
}

/**
 * Delay before the one bounded retry after a retryable brand-fetch failure.
 * Exported so the provider's own tests can drive it on fake timers instead
 * of sleeping through it.
 */
export const BRAND_RETRY_DELAY_MS = 2_000;

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f /* '/' */) end--;
  return end === url.length ? url : url.slice(0, end);
}

function normalizeCapabilitiesBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) return '';
  if (typeof window !== 'undefined') {
    try {
      return stripTrailingSlashes(new URL(trimmed, window.location.href).href);
    } catch {
      // Fall through to standalone URL / raw string handling (e.g. about:blank).
    }
  }
  try {
    return stripTrailingSlashes(new URL(trimmed).href);
  } catch {
    return stripTrailingSlashes(trimmed);
  }
}

function normalizeInitialCapabilities(
  value: unknown,
): DaemonCapabilities | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate['v'] !== 1) return undefined;
  if (typeof candidate['mode'] !== 'string' || candidate['mode'].length === 0) {
    return undefined;
  }
  const normalizedFeatures = normalizeCapabilityFeatures(candidate['features']);
  if (!normalizedFeatures) {
    return undefined;
  }
  if (
    !Array.isArray(candidate['modelServices']) ||
    !candidate['modelServices'].every((service) => typeof service === 'string')
  ) {
    return undefined;
  }
  const workspaces = candidate['workspaces'];
  if (workspaces !== undefined) {
    const validWorkspaces =
      Array.isArray(workspaces) &&
      workspaces.length > 0 &&
      workspaces.every((workspace) => {
        if (
          typeof workspace !== 'object' ||
          workspace === null ||
          Array.isArray(workspace)
        ) {
          return false;
        }
        const entry = workspace as Record<string, unknown>;
        return (
          typeof entry['id'] === 'string' &&
          entry['id'].trim().length > 0 &&
          typeof entry['cwd'] === 'string' &&
          entry['cwd'].trim().length > 0 &&
          typeof entry['primary'] === 'boolean' &&
          typeof entry['trusted'] === 'boolean'
        );
      });
    if (!validWorkspaces) return undefined;
  } else if (
    typeof candidate['workspaceCwd'] !== 'string' ||
    candidate['workspaceCwd'].trim().length === 0
  ) {
    return undefined;
  }
  const raw = value as DaemonCapabilities;
  return normalizedFeatures === raw.features
    ? raw
    : { ...raw, features: normalizedFeatures };
}

export type {
  DaemonInitialCapabilities,
  DaemonWorkspaceActions,
  DaemonWorkspaceContextValue,
  DaemonWorkspaceProviderProps,
} from './types.js';

export function DaemonWorkspaceProvider({
  clientType,
  baseUrl,
  token,
  workspaceCwd,
  autoConnect = true,
  initialCapabilities,
  sessionAdapter,
  transport,
  fetch,
  children,
}: DaemonWorkspaceProviderProps) {
  // Render-phase so the breadcrumb exists before any child can throw, and
  // recorded even when no client is built (autoConnect={false}).
  recordProviderCopy(moduleInstanceId, false);
  const hasSessionAdapter = sessionAdapter !== undefined;
  const sessionAdapterRef = useRef(sessionAdapter);
  sessionAdapterRef.current = sessionAdapter;
  const initialClientType = useRef(clientType);
  const initialCapabilitiesRef = useRef(initialCapabilities);
  initialCapabilitiesRef.current = initialCapabilities;
  const consumedBaseUrlsRef = useRef(new Set<string>());
  const effectiveRestFetch = fetch ?? transport?.restFetch;
  const availability = useMemo(
    () =>
      autoConnect && !hasSessionAdapter
        ? new DaemonAvailability(baseUrl, token, effectiveRestFetch, {
            autoAttachNetworkListeners: false,
          })
        : undefined,
    [baseUrl, token, effectiveRestFetch, autoConnect, hasSessionAdapter],
  );
  const { client, seededCapabilities, normalizedBaseUrl } = useMemo(() => {
    if (!autoConnect) {
      return {
        client: undefined,
        seededCapabilities: undefined,
        normalizedBaseUrl: '',
      };
    }
    const nextNormalizedBaseUrl = normalizeCapabilitiesBaseUrl(baseUrl);
    const seed = initialCapabilitiesRef.current;
    const normalizedSeedBaseUrl =
      typeof seed?.baseUrl === 'string'
        ? normalizeCapabilitiesBaseUrl(seed.baseUrl)
        : '';
    const matchedSeed =
      seed &&
      nextNormalizedBaseUrl.length > 0 &&
      normalizedSeedBaseUrl === nextNormalizedBaseUrl &&
      !consumedBaseUrlsRef.current.has(nextNormalizedBaseUrl)
        ? normalizeInitialCapabilities(seed.data)
        : undefined;
    const options: DaemonClientOptions = {
      clientType: initialClientType.current ?? 'unknown',
      baseUrl,
      token,
      ...(fetch ? { fetch } : {}),
      transport,
      ...(matchedSeed ? { initialCapabilities: matchedSeed } : {}),
    };
    const nextClient =
      hasSessionAdapter && sessionAdapterRef.current
        ? sessionAdapterRef.current.createClient(options, DaemonClient)
        : availability
          ? createDaemonClient(options, availability)
          : undefined;
    return {
      client: nextClient,
      seededCapabilities: nextClient ? matchedSeed : undefined,
      normalizedBaseUrl: nextNormalizedBaseUrl,
    };
  }, [
    autoConnect,
    baseUrl,
    token,
    fetch,
    transport,
    availability,
    hasSessionAdapter,
  ]);
  const pendingDisposeRef = useRef(new Set<DaemonClient>());
  const clientRef = useRef<DaemonClient | undefined>(client);
  clientRef.current = client;
  const capabilitiesClientRef = useRef<DaemonClient | undefined>(undefined);
  const capabilitiesPromiseRef = useRef<
    Promise<DaemonCapabilities> | undefined
  >(undefined);
  const capabilitiesGenerationRef = useRef(0);
  const explicitRefreshInFlightRef = useRef(0);
  const lastCapabilitiesSyncedAtRef = useRef(0);
  const resolvedCwdRef = useRef<string | undefined>(workspaceCwd);

  const [capabilitiesSnapshot, setCapabilitiesSnapshot] = useState<
    | {
        client: DaemonClient;
        capabilities: DaemonCapabilities;
      }
    | undefined
  >(() =>
    client && seededCapabilities
      ? { client, capabilities: seededCapabilities }
      : undefined,
  );
  const capabilities =
    capabilitiesSnapshot?.client === client
      ? capabilitiesSnapshot?.capabilities
      : undefined;
  const [brand, setBrand] = useState<DaemonBrand | undefined>(undefined);
  const [brandSettled, setBrandSettled] = useState(false);
  const [status, setStatus] = useState<DaemonWorkspaceStatus>(() =>
    client && seededCapabilities
      ? 'connected'
      : autoConnect
        ? 'connecting'
        : 'idle',
  );
  const statusRef = useRef(status);
  statusRef.current = status;
  const [error, setError] = useState<Error | undefined>(undefined);

  const [connectionClient, setConnectionClient] = useState<
    DaemonClient | undefined
  >(client);
  if (connectionClient !== client) {
    setConnectionClient(client);
    setError(undefined);
    if (client && seededCapabilities) {
      setCapabilitiesSnapshot({ client, capabilities: seededCapabilities });
      setStatus('connected');
    } else {
      setCapabilitiesSnapshot(undefined);
      setStatus(client ? 'connecting' : 'idle');
    }
  }

  // Reset the brand in the RENDER that observes a new client, not in the
  // passive effect: children's effects run before this provider's, so an
  // effect-first reset publishes one committed frame carrying the previous
  // client's white-label on the new connection. Same-client refreshes
  // keep the last resolved brand until the new response arrives.
  const [brandClient, setBrandClient] = useState<DaemonClient | undefined>(
    client,
  );
  if (brandClient !== client) {
    setBrandClient(client);
    setBrand(undefined);
    setBrandSettled(false);
  }
  const getCapabilities = useCallback(() => {
    if (!client) {
      return Promise.reject(new Error('Daemon workspace client unavailable'));
    }
    if (capabilitiesClientRef.current !== client) {
      capabilitiesClientRef.current = client;
      capabilitiesPromiseRef.current = seededCapabilities
        ? Promise.resolve(seededCapabilities)
        : undefined;
      capabilitiesGenerationRef.current++;
      lastCapabilitiesSyncedAtRef.current = 0;
    }
    if (!capabilitiesPromiseRef.current) {
      const promise = client.capabilities().catch((error: unknown) => {
        if (capabilitiesPromiseRef.current === promise) {
          capabilitiesPromiseRef.current = undefined;
        }
        throw error;
      });
      capabilitiesPromiseRef.current = promise;
    }
    return capabilitiesPromiseRef.current;
  }, [client, seededCapabilities]);

  // Force a fresh capabilities fetch and update state. `getCapabilities`
  // memoizes its first in-flight promise and only updates state from the
  // mount effect, so callers that mutate capabilities at runtime
  // (e.g. registering a workspace) would otherwise see no change until a
  // full reload. This bypasses the cache, replaces the cached promise so
  // later `getCapabilities` callers see the new value too, and pushes the
  // result into state.
  const refreshCapabilities = useCallback(() => {
    if (!client) {
      return Promise.reject(new Error('Daemon workspace client unavailable'));
    }
    if (capabilitiesClientRef.current !== client) {
      capabilitiesClientRef.current = client;
      capabilitiesGenerationRef.current++;
    }
    const generation = ++capabilitiesGenerationRef.current;
    explicitRefreshInFlightRef.current++;
    const settleExplicitRefresh = () => {
      if (explicitRefreshInFlightRef.current > 0) {
        explicitRefreshInFlightRef.current--;
      }
    };
    // Superseded callers must observe the accepted successor, not the stale
    // payload they happened to receive from their own HTTP request.
    const followAcceptedSuccessor = (): Promise<DaemonCapabilities> => {
      const successor = capabilitiesPromiseRef.current;
      if (
        capabilitiesClientRef.current === client &&
        successor &&
        capabilitiesGenerationRef.current !== generation
      ) {
        return successor;
      }
      return Promise.reject(
        new Error('Capabilities refresh was superseded by a client change'),
      );
    };
    const acceptedPromise = client.capabilities().then(
      (caps) => {
        settleExplicitRefresh();
        if (
          capabilitiesClientRef.current !== client ||
          capabilitiesGenerationRef.current !== generation
        ) {
          return followAcceptedSuccessor();
        }
        lastCapabilitiesSyncedAtRef.current = Date.now();
        setCapabilitiesSnapshot({ client, capabilities: caps });
        setStatus('connected');
        setError(undefined);
        return caps;
      },
      (error: unknown) => {
        settleExplicitRefresh();
        if (
          capabilitiesClientRef.current !== client ||
          capabilitiesGenerationRef.current !== generation
        ) {
          return followAcceptedSuccessor();
        }
        setError(error instanceof Error ? error : new Error(String(error)));
        setStatus('error');
        throw error;
      },
    );
    capabilitiesPromiseRef.current = acceptedPromise;
    return acceptedPromise;
  }, [client]);

  useEffect(() => {
    if (!client) return undefined;

    // Cancel any pending deferred disposal from a previous cleanup (handles
    // React StrictMode double-invocation: the first cleanup schedules a
    // disposal microtask, but the synchronous second mount cancels it).
    const pending = pendingDisposeRef.current;
    pending.delete(client);

    let disposed = false;
    const disposeClient = () => {
      disposed = true;
      // Defer disposal by one microtask. In StrictMode the synchronous
      // re-mount cancels disposal before the microtask fires, preserving
      // the memoized client. On real unmount or client replacement no
      // cancellation occurs and disposal proceeds.
      pending.add(client);
      queueMicrotask(() => {
        if (pending.delete(client)) {
          client.dispose();
          availability?.dispose();
        }
      });
    };

    if (normalizedBaseUrl.length > 0) {
      consumedBaseUrlsRef.current.add(normalizedBaseUrl);
    }

    if (seededCapabilities) {
      if (capabilitiesClientRef.current !== client) {
        capabilitiesClientRef.current = client;
        capabilitiesPromiseRef.current = Promise.resolve(seededCapabilities);
        capabilitiesGenerationRef.current++;
      }
      lastCapabilitiesSyncedAtRef.current = Date.now();
      return disposeClient;
    }

    setStatus('connecting');
    setError(undefined);
    setCapabilitiesSnapshot(undefined);

    const initialPromise = getCapabilities();
    const initialGeneration = capabilitiesGenerationRef.current;
    void initialPromise
      .then((caps) => {
        // A user-triggered refresh may supersede the mount request before it
        // resolves; only the still-current promise may initialize state.
        if (
          !disposed &&
          capabilitiesClientRef.current === client &&
          capabilitiesPromiseRef.current === initialPromise
        ) {
          lastCapabilitiesSyncedAtRef.current = Date.now();
          setCapabilitiesSnapshot({ client, capabilities: caps });
          setStatus('connected');
        }
      })
      .catch((err: unknown) => {
        // Rejection clears the promise cache before this handler runs.
        if (
          !disposed &&
          capabilitiesClientRef.current === client &&
          capabilitiesGenerationRef.current === initialGeneration
        ) {
          setError(err instanceof Error ? err : new Error(String(err)));
          setStatus('error');
        }
      });

    return disposeClient;
  }, [
    client,
    normalizedBaseUrl,
    seededCapabilities,
    getCapabilities,
    availability,
  ]);

  // Brand is fetched beside capabilities but deliberately stays out of the
  // connection status machine. An older daemon without `GET /brand`, a logo the
  // daemon rejected, or a daemon still starting must leave the client's built-in
  // brand in place rather than put the shell into an error state. The deferred
  // call covers one more case: `@qwen-code/sdk` is a peer dependency, so a host
  // on an older SDK has no `brand()` method, and calling it directly would throw
  // a synchronous TypeError out of this effect — white-screening the shell over
  // a cosmetic feature. Deferring turns that throw into a rejection the catch
  // below swallows like any other.
  //
  // `brandSettled` is per-client: it flips true once this client's fetch
  // reaches a definitive outcome, and resets to false when the client changes.
  // Consumers must not fire on the in-flight undefined (that would reset
  // cached branding mid-load), but they must learn about the
  // settled-with-no-brand outcome: it is the only way to clear branding
  // cached from an earlier daemon.
  //
  // Connection recovery and successful brand edits can both re-issue the
  // initial request. The generation counter ensures all entry points
  // share one staleness rule — a superseded client's late answer, or a
  // superseded fetch's, can neither write a brand nor settle the current one.
  const brandGenerationRef = useRef(0);
  const brandInFlightRef = useRef(false);
  const brandRetryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const fetchBrand = useCallback(
    (brandClient: DaemonClient, isRetry = false) => {
      const generation = ++brandGenerationRef.current;
      brandInFlightRef.current = true;
      void Promise.resolve()
        .then(() => brandClient.brand())
        .then((resolved) => {
          if (brandGenerationRef.current === generation) {
            setBrand(resolved);
            setBrandSettled(true);
          }
        })
        .catch((error: unknown) => {
          // Silent by design; see the comment above. Settle only on the one
          // definitive "no brand here" answer: a 404 means this daemon has no
          // route and never will. Everything else — a 503 while the deferred
          // runtime is still starting, a 429 from the rate limiter, a
          // transport failure, an old SDK with no `brand()` — is unknown, not
          // absent: settling would report an authoritative empty brand and
          // clear cached chrome over a retryable blip.
          if (brandGenerationRef.current !== generation) return;
          if (error instanceof DaemonHttpError && error.status === 404) {
            setBrand(undefined);
            setBrandSettled(true);
            return;
          }
          // One bounded retry, so a retryable blip cannot leave in-app chrome
          // and cached tab chrome disagreeing for the page's lifetime. A
          // repeat failure stays unsettled (unknown, still not absent) and is
          // attributed on the console — the daemon's stderr cannot cover a
          // request that never arrived.
          if (isRetry) {
            console.warn(
              '[web-shell] brand could not be fetched after a retry; keeping the current brand',
            );
            return;
          }
          brandRetryTimerRef.current = setTimeout(() => {
            brandRetryTimerRef.current = undefined;
            const current = clientRef.current;
            if (
              current !== undefined &&
              brandGenerationRef.current === generation
            ) {
              fetchBrand(current, true);
            }
          }, BRAND_RETRY_DELAY_MS);
        })
        .finally(() => {
          if (brandGenerationRef.current === generation) {
            brandInFlightRef.current = false;
          }
        });
    },
    [],
  );
  // Invalidates any in-flight fetch or pending retry without touching state —
  // stable so the effect cleanup can call it without capturing a ref's
  // `.current`.
  const invalidateBrandFetch = useCallback(() => {
    brandGenerationRef.current++;
    brandInFlightRef.current = false;
    if (brandRetryTimerRef.current !== undefined) {
      clearTimeout(brandRetryTimerRef.current);
      brandRetryTimerRef.current = undefined;
    }
  }, []);
  useEffect(() => {
    if (!client) return undefined;
    fetchBrand(client);
    return () => invalidateBrandFetch();
  }, [client, fetchBrand, invalidateBrandFetch]);
  // Retry entry point for the recovery path. Gated to the genuinely-missing
  // state: re-running on an already-resolved brand would blank the shell's
  // chrome mid-session for no reason, re-running on a settled-with-no-brand
  // one would turn a definitive answer back into "loading", and re-running
  // while a fetch is in flight would just supersede it.
  const refreshBrand = useCallback(() => {
    if (clientRef.current === undefined) return;
    if (brand !== undefined || brandSettled || brandInFlightRef.current) {
      return;
    }
    fetchBrand(clientRef.current);
  }, [brand, brandSettled, fetchBrand]);

  const refreshBrandRef = useRef(refreshBrand);
  refreshBrandRef.current = refreshBrand;
  useEffect(() => {
    if (!client || !availability) return;
    const unregister = registerDaemonAvailability(baseUrl, token, availability);
    const detachNetworkListeners = availability.attachNetworkListeners();
    let wasAvailable = availability.getSnapshot() === 'available';
    const update = () => {
      const ready = availability.getSnapshot() === 'available';
      const recovered = ready && !wasAvailable;
      wasAvailable = ready;
      getSessionCatalogStore(client).setPaused(!ready);
      if (!ready) return;
      const caps = availability.recoveredCapabilities;
      // A diagnostic probe on a healthy connection republishes `available`
      // with whatever payload it read; adopting it would let that older
      // snapshot overwrite a newer refreshCapabilities result. Only a probe
      // that repairs the connection may replace the cached capabilities.
      if (caps && (recovered || statusRef.current !== 'connected')) {
        client.seedCapabilities?.(caps, 'live');
        capabilitiesClientRef.current = client;
        capabilitiesGenerationRef.current++;
        capabilitiesPromiseRef.current = Promise.resolve(caps);
        lastCapabilitiesSyncedAtRef.current = Date.now();
        setCapabilitiesSnapshot({ client, capabilities: caps });
        setStatus('connected');
        setError(undefined);
        if (recovered) refreshBrandRef.current();
      }
    };
    const unsubscribe = availability.subscribe(update);
    update();
    let effectDisposed = false;
    let hiddenObserved = document.visibilityState === 'hidden';
    let foregroundSyncInFlight = false;
    let lastForegroundAttemptAt = 0;
    const CAPABILITIES_FOREGROUND_REFRESH_MIN_INTERVAL_MS = 30_000;
    const foreground = () => {
      if (document.visibilityState === 'hidden') {
        hiddenObserved = true;
        return;
      }
      if (document.visibilityState !== 'visible') return;
      const snapshot = availability.getSnapshot();
      if (snapshot === 'unavailable' || snapshot === 'auth-required') {
        hiddenObserved = false;
        if (availability.getReason?.() !== 'offline') {
          void availability.check(true);
        }
        return;
      }
      const now = Date.now();
      const lastActivity = Math.max(
        lastCapabilitiesSyncedAtRef.current,
        lastForegroundAttemptAt,
      );
      if (
        !hiddenObserved ||
        foregroundSyncInFlight ||
        explicitRefreshInFlightRef.current > 0 ||
        statusRef.current !== 'connected' ||
        now - lastActivity < CAPABILITIES_FOREGROUND_REFRESH_MIN_INTERVAL_MS
      ) {
        return;
      }
      hiddenObserved = false;
      foregroundSyncInFlight = true;
      lastForegroundAttemptAt = now;
      const generation = capabilitiesGenerationRef.current;
      void client
        .capabilities()
        .then(
          (caps) => {
            if (
              effectDisposed ||
              capabilitiesClientRef.current !== client ||
              capabilitiesGenerationRef.current !== generation
            ) {
              return;
            }
            capabilitiesPromiseRef.current = Promise.resolve(caps);
            lastCapabilitiesSyncedAtRef.current = Date.now();
            setCapabilitiesSnapshot({ client, capabilities: caps });
          },
          () => {
            // Passive wake-up check must not flip a healthy workspace to error;
            // real outages are already reported by availability's transport wrap.
          },
        )
        .finally(() => {
          foregroundSyncInFlight = false;
        });
    };
    document.addEventListener('visibilitychange', foreground);
    return () => {
      effectDisposed = true;
      detachNetworkListeners();
      unsubscribe();
      queueMicrotask(unregister);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [client, baseUrl, token, availability]);

  resolvedCwdRef.current = capabilities?.workspaceCwd ?? workspaceCwd;

  const workspaceActions = useMemo<DaemonWorkspaceActions>(
    () =>
      createDaemonWorkspaceActions({
        getClient: () => clientRef.current,
        getWorkspaceCwd: () => resolvedCwdRef.current,
        onSettingSaved: (source, key) => {
          if (source !== clientRef.current || !key.startsWith('ui.brand.'))
            return;
          invalidateBrandFetch();
          fetchBrand(source);
        },
        baseUrl,
        token,
        restFetch: effectiveRestFetch,
      }),
    [baseUrl, token, effectiveRestFetch, fetchBrand, invalidateBrandFetch],
  );

  const contextValue = useMemo<DaemonWorkspaceContextValue | undefined>(() => {
    if (!client) return undefined;
    recordProviderCopy(moduleInstanceId, true);
    return {
      client,
      token,
      baseUrl,
      restFetch: effectiveRestFetch,
      workspaceCwd: capabilities?.workspaceCwd ?? workspaceCwd,
      status,
      error,
      capabilities,
      brand,
      brandSettled,
      getCapabilities,
      refreshCapabilities,
      refreshBrand,
      actions: workspaceActions,
    };
  }, [
    client,
    token,
    baseUrl,
    effectiveRestFetch,
    workspaceCwd,
    status,
    error,
    capabilities,
    brand,
    brandSettled,
    getCapabilities,
    refreshCapabilities,
    refreshBrand,
    workspaceActions,
  ]);

  const imageProxyConfig = useMergedImageProxyConfig(
    baseUrl,
    token,
    effectiveRestFetch,
  );

  return (
    <DaemonAvailabilityContext.Provider
      value={client ? availability : undefined}
    >
      <DaemonWorkspaceContext.Provider value={contextValue}>
        <ImageProxyContext.Provider value={imageProxyConfig}>
          <ComposerWorkspaceProvider value={contextValue}>
            {children}
          </ComposerWorkspaceProvider>
        </ImageProxyContext.Provider>
      </DaemonWorkspaceContext.Provider>
    </DaemonAvailabilityContext.Provider>
  );
}

export function useDaemonWorkspace(): DaemonWorkspaceContextValue {
  const context = useContext(DaemonWorkspaceContext);
  if (!context) {
    const registry = providerCopyRegistry();
    const ownState = registry.get(moduleInstanceId);
    const foreignIds = [...registry.keys()].filter(
      (id) => id !== moduleInstanceId,
    );
    const detail =
      foreignIds.length > 0
        ? `a DaemonWorkspaceProvider rendered from module copy ` +
          `${foreignIds.join(', ')}, but this hook resolved module copy ` +
          `${moduleInstanceId} — the page holds duplicate copies of the ` +
          `DaemonWorkspaceProvider module`
        : ownState === 'provided'
          ? 'a DaemonWorkspaceProvider from this module copy has rendered, ' +
            'so this consumer is outside its live subtree, that provider ' +
            'has unmounted, or it currently has no active client ' +
            '(autoConnect is false)'
          : ownState === 'rendered'
            ? 'a DaemonWorkspaceProvider from this module copy has rendered ' +
              'without an active client (e.g. autoConnect is false), or ' +
              'has since unmounted, so it provides no workspace context'
            : 'no DaemonWorkspaceProvider has rendered in this page';
    throw new Error(
      `useDaemonWorkspace must be used within DaemonWorkspaceProvider ` +
        `(${detail})`,
    );
  }
  return context;
}

export function useDaemonWorkspaceActions(): DaemonWorkspaceActions {
  const context = useDaemonWorkspace();
  return context.actions;
}

/**
 * Returns the workspace context if available, or undefined if no ancestor
 * `DaemonWorkspaceProvider` exists. Useful for optional integration.
 */
export function useOptionalDaemonWorkspace():
  | DaemonWorkspaceContextValue
  | undefined {
  return useContext(DaemonWorkspaceContext);
}
