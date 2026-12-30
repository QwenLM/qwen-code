/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { DaemonClient } from '@qwen-code/sdk/daemon';
import type {
  DaemonCapabilities,
  DaemonClientOptions,
  DaemonTransport,
} from '@qwen-code/sdk/daemon';
import {
  ServiceUnavailableError,
  type ServiceAvailabilityController,
  type ServiceAvailabilityState,
  type ServiceUnavailableReason,
} from '../utils/service-availability.js';

export type DaemonAvailabilityState = ServiceAvailabilityState;
export type DaemonUnavailableReason = ServiceUnavailableReason;
export type { ServiceUnavailableReason };

export const DEFAULT_PROBE_TIMEOUTS_MS = [6_000, 10_000, 15_000] as const;

export interface DaemonAvailabilityOptions {
  probeTimeoutsMs?: readonly number[];
  /**
   * When `false`, do not attach `window` `online`/`offline` listeners in the
   * constructor; the caller owns registering them via
   * `attachNetworkListeners()` inside a committed lifecycle (e.g. a React
   * `useEffect`) so discarded StrictMode render instances never leak
   * listeners. Defaults to `true`.
   */
  autoAttachNetworkListeners?: boolean;
}

export class DaemonUnavailableError extends ServiceUnavailableError {
  constructor() {
    super('The daemon is unavailable. Automatic refresh is paused.');
    this.name = 'DaemonUnavailableError';
  }
}

export function normalizeCapabilityFeatures(
  raw: unknown,
): string[] | undefined {
  if (Array.isArray(raw)) {
    return raw.every((feature) => typeof feature === 'string')
      ? raw
      : undefined;
  }
  if (typeof raw === 'object' && raw !== null) {
    const entries = Object.entries(raw);
    if (!entries.every(([, enabled]) => typeof enabled === 'boolean')) {
      return undefined;
    }
    return entries
      .filter(([, enabled]) => enabled === true)
      .map(([feature]) => feature);
  }
  return undefined;
}

export function isDaemonUnavailableError(error: unknown): boolean {
  return error instanceof DaemonUnavailableError;
}

const connections = new Map<
  string,
  Set<{ availability: DaemonAvailability }>
>();
const clientConnections = new WeakMap<DaemonClient, DaemonAvailability>();
const keyOf = (baseUrl: string, token?: string) => {
  const resolved =
    typeof window === 'undefined'
      ? baseUrl
      : new URL(baseUrl || '/', window.location.origin).href;
  return JSON.stringify([resolved.replace(/\/+$/, ''), token ?? '']);
};

export function findDaemonAvailability(
  baseUrl: string,
  token?: string,
  client?: DaemonClient,
) {
  const owner = client && clientConnections.get(client);
  if (owner) return owner;
  const entries = connections.get(keyOf(baseUrl, token));
  return entries ? [...entries].at(-1)?.availability : undefined;
}

export function registerDaemonAvailability(
  baseUrl: string,
  token: string | undefined,
  availability: DaemonAvailability,
): () => void {
  const key = keyOf(baseUrl, token);
  const entry = { availability };
  const entries = connections.get(key) ?? new Set<typeof entry>();
  entries.add(entry);
  connections.set(key, entries);
  return () => {
    if (entries.delete(entry) && entries.size === 0) connections.delete(key);
  };
}

// A front proxy or rate limiter may ask for minutes; parking the shell past
// operator patience is worse than re-probing a little early.
const MAX_RETRY_AFTER_MS = 30_000;

function retryAfterMsFrom(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  const requested = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(header) - Date.now();
  if (!Number.isFinite(requested)) return undefined;
  return Math.max(0, Math.min(requested, MAX_RETRY_AFTER_MS));
}

/** One recovery loop for all requests owned by an active daemon connection. */
export class DaemonAvailability implements ServiceAvailabilityController {
  private state: DaemonAvailabilityState = 'available';
  private reason: ServiceUnavailableReason | undefined;
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private probe?: Promise<void>;
  private controller?: AbortController;
  private attempt = 0;
  private generation = 0;
  private disposed = false;
  private capabilitiesEtag?: string;
  private cachedCapabilities?: DaemonCapabilities;
  private pendingFullProbe = false;
  private reprobeImmediate = false;
  private probeSettling = false;
  private recheckRequested = false;
  private readonly probeTimeoutsMs: readonly number[];
  private removeNetworkListeners: () => void = () => {};
  private networkListenersAttached = false;
  // Driven exclusively by browser `offline`/`online` events. Live
  // `navigator.onLine` reports `false` inside loopback-only netns (such as
  // `bwrap --unshare-net`) and LANs without a default route even while
  // 127.0.0.1 is reachable, so it must never gate availability or probes.
  private browserOffline = false;
  recoveredCapabilities?: DaemonCapabilities;

  constructor(
    private baseUrl: string,
    private token?: string,
    private nativeFetch: typeof globalThis.fetch = globalThis.fetch.bind(
      globalThis,
    ),
    options?: DaemonAvailabilityOptions,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.probeTimeoutsMs = options?.probeTimeoutsMs?.length
      ? options.probeTimeoutsMs
      : DEFAULT_PROBE_TIMEOUTS_MS;
    if (options?.autoAttachNetworkListeners !== false) {
      this.attachNetworkListeners();
    }
  }

  /**
   * Attach browser `online`/`offline` listeners and return an idempotent
   * detach cleanup. Safe for React `useEffect` / StrictMode re-mounts.
   */
  attachNetworkListeners = (): (() => void) => {
    if (this.disposed) return () => {};
    if (
      !this.networkListenersAttached &&
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      window.addEventListener('offline', this.handleBrowserOffline);
      window.addEventListener('online', this.handleBrowserOnline);
      this.networkListenersAttached = true;
      this.removeNetworkListeners = () => {
        if (!this.networkListenersAttached) return;
        this.networkListenersAttached = false;
        window.removeEventListener('offline', this.handleBrowserOffline);
        window.removeEventListener('online', this.handleBrowserOnline);
        this.removeNetworkListeners = () => {};
      };
    }
    return () => {
      this.removeNetworkListeners();
    };
  };

  getSnapshot = (): DaemonAvailabilityState => this.state;

  getReason = (): ServiceUnavailableReason | undefined => this.reason;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private handleBrowserOffline = (): void => {
    if (this.disposed) return;
    this.browserOffline = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.reprobeImmediate = false;
    this.pendingFullProbe = false;
    this.recheckRequested = false;
    this.controller?.abort(new DOMException('offline', 'AbortError'));
    this.publish('unavailable', 'offline');
  };

  private handleBrowserOnline = (): void => {
    if (this.disposed) return;
    this.browserOffline = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.attempt = 0;
    if (this.state !== 'available') {
      if (this.probe) {
        this.reprobeImmediate = true;
        this.controller?.abort(new DOMException('online', 'AbortError'));
      } else {
        void this.check(true);
      }
    }
  };

  private publish(
    state: DaemonAvailabilityState,
    reason?: ServiceUnavailableReason,
    notifyWhenUnchanged = false,
  ) {
    if (this.disposed) return;
    const nextReason =
      state === 'available'
        ? undefined
        : (reason ??
          (state === 'auth-required' ? 'auth-required' : 'unreachable'));
    const changed = this.state !== state || this.reason !== nextReason;
    // Successful diagnostics also publish fresh capabilities without an outage.
    if (!changed && !notifyWhenUnchanged) return;
    if (this.state === 'available' && state !== 'available') this.generation++;
    this.state = state;
    this.reason = nextReason;
    for (const listener of this.listeners) listener();
  }

  assertAvailable() {
    if (this.disposed || this.state !== 'available') {
      throw new DaemonUnavailableError();
    }
  }

  waitUntilAvailable(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.disposed) return Promise.reject(new DaemonUnavailableError());
    if (this.state === 'available') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        unsubscribe();
        signal?.removeEventListener('abort', aborted);
      };
      const aborted = () => {
        cleanup();
        reject(signal?.reason);
      };
      const unsubscribe = this.subscribe(() => {
        if (this.state === 'available' || this.disposed) {
          cleanup();
          if (this.disposed) reject(new DaemonUnavailableError());
          else resolve();
        }
      });
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }

  getGeneration(): number {
    return this.generation;
  }

  reportFailure(
    error: unknown,
    signal?: AbortSignal,
    generation = this.generation,
    _source: 'fetch' | 'consumer' = 'consumer',
  ) {
    if (
      this.disposed ||
      generation !== this.generation ||
      isDaemonUnavailableError(error)
    )
      return;
    const failure = (signal?.aborted ? signal.reason : error) as {
      name?: string;
      status?: number;
      message?: string;
    };
    if (
      signal?.aborted &&
      (signal.reason as { name?: string } | undefined)?.name !== 'TimeoutError'
    ) {
      return;
    }
    if (failure?.name === 'DaemonTransportClosedError') {
      if (this.state === 'available') {
        if (this.browserOffline) {
          this.publish('unavailable', 'offline');
        } else {
          this.publish('unavailable', 'unreachable');
          void this.check();
        }
      }
      return;
    }
    const isTransientFailure =
      failure?.name === 'TypeError' ||
      failure?.name === 'TimeoutError' ||
      failure?.name === 'DaemonSseIdleTimeoutError' ||
      failure?.message?.endsWith(': network request failed') ||
      [401, 502, 503, 504].includes(failure?.status ?? 0);
    if (!isTransientFailure || this.state !== 'available') return;
    if (this.browserOffline) {
      this.publish('unavailable', 'offline');
      return;
    }
    // Online transient failures confirm daemon reachability via a single
    // deduplicated probe before tripping the global outage gate, so one slow
    // or flaky request does not tear down active terminal/SSE streams.
    // HTTP 401 always requires the authenticated /capabilities leg.
    void this.runCheck(false, failure?.status === 401);
  }

  wrapFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
    return async (input, init) => {
      const generation = this.generation;
      this.assertAvailable();
      try {
        const response = await fetch(input, init);
        this.reportFailure(
          { status: response.status },
          init?.signal ?? undefined,
          generation,
        );
        return response;
      } catch (error) {
        const request = input instanceof Request ? input : undefined;
        const [path] = (request?.url ?? String(input)).split(/[?#]/, 1);
        // Let the SDK fall back to session SSE. Even a failed cleanup DELETE
        // must not close the gate before that request can run.
        const muxUrl = `${this.baseUrl}/events/multiplex`;
        if (
          error instanceof TypeError &&
          (path === muxUrl || path.startsWith(`${muxUrl}/`))
        ) {
          throw error;
        }
        this.reportFailure(
          error,
          init?.signal ?? undefined,
          generation,
          'fetch',
        );
        throw error;
      }
    };
  }

  wrapTransport(transport: DaemonTransport): DaemonTransport {
    const waitUntilAvailable = this.waitUntilAvailable.bind(this);
    const reportFailure = this.reportFailure.bind(this);
    const getGeneration = this.getGeneration.bind(this);
    const assertAvailable = this.assertAvailable.bind(this);
    return {
      get type() {
        return transport.type;
      },
      get supportsReplay() {
        return transport.supportsReplay;
      },
      get connected() {
        return transport.connected;
      },
      restFetch: this.wrapFetch(transport.restFetch ?? this.nativeFetch),
      fetch: async (url, init, opts) => {
        const generation = this.generation;
        this.assertAvailable();
        try {
          const response = await transport.fetch(url, init, opts);
          this.reportFailure(
            { status: response.status },
            init.signal ?? undefined,
            generation,
          );
          return response;
        } catch (error) {
          this.reportFailure(
            error,
            init.signal ?? undefined,
            generation,
            'fetch',
          );
          throw error;
        }
      },
      async *subscribeEvents(sessionId, opts) {
        await waitUntilAvailable(opts.signal);
        assertAvailable();
        const generation = getGeneration();
        try {
          yield* transport.subscribeEvents(sessionId, opts);
        } catch (error) {
          reportFailure(error, opts.signal, generation);
          throw error;
        }
      },
      ...(transport.setMultiplexEnabled
        ? {
            setMultiplexEnabled: (enabled: boolean) =>
              transport.setMultiplexEnabled?.(enabled),
          }
        : {}),
      dispose: () => transport.dispose(),
    };
  }

  check = (immediate = false): Promise<void> =>
    this.runCheck(immediate, immediate);

  private runCheck(
    immediate: boolean,
    requireCapabilities: boolean,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!immediate && this.browserOffline) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.publish('unavailable', 'offline');
      return Promise.resolve();
    }
    if (this.probe) {
      if (requireCapabilities) this.pendingFullProbe = true;
      if (this.probeSettling) this.recheckRequested = true;
      return this.probe;
    }
    if (
      !immediate &&
      (this.timer !== undefined || this.state === 'auth-required')
    ) {
      return Promise.resolve();
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.probe = Promise.resolve().then(() =>
      this.runProbe(requireCapabilities),
    );
    return this.probe;
  }

  private async runProbe(requireCapabilities: boolean) {
    if (this.disposed) return;
    const generation = this.generation;
    let superseded = false;
    const isCurrent = () => {
      if (this.disposed) return false;
      superseded = generation !== this.generation;
      return !superseded;
    };
    const probeTimeoutMs =
      this.probeTimeoutsMs[
        Math.min(this.attempt, this.probeTimeoutsMs.length - 1)
      ] ?? DEFAULT_PROBE_TIMEOUTS_MS[0];
    const needsCapabilitiesInitial =
      requireCapabilities ||
      this.state !== 'available' ||
      this.recoveredCapabilities === undefined;
    // Each leg gets its own deadline covering BOTH response headers and full
    // body/JSON consumption so a server that sends 200 headers + partial bytes
    // and stalls still times out and can be aborted immediately on `online`.
    const runProbeLeg = async <T>(
      url: string,
      opts:
        | { cache?: RequestCache; headers?: Record<string, string> }
        | undefined,
      consume: (response: Response, signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      const controller = new AbortController();
      this.controller = controller;
      const timeout = setTimeout(
        () => controller.abort(new DOMException('timeout', 'TimeoutError')),
        probeTimeoutMs,
      );
      try {
        const response = await this.nativeFetch(url, {
          headers: {
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
            ...opts?.headers,
          },
          cache: opts?.cache ?? ('no-store' as const),
          signal: controller.signal,
        });
        return await new Promise<T>((resolve, reject) => {
          const onAbort = () => {
            void response.body?.cancel?.().catch(() => {});
            reject(
              controller.signal.reason ??
                new DOMException('Aborted', 'AbortError'),
            );
          };
          if (controller.signal.aborted) {
            onAbort();
            return;
          }
          controller.signal.addEventListener('abort', onAbort, { once: true });
          consume(response, controller.signal).then(
            (value) => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve(value);
            },
            (err) => {
              controller.signal.removeEventListener('abort', onAbort);
              reject(err);
            },
          );
        });
      } finally {
        clearTimeout(timeout);
        if (this.controller === controller) this.controller = undefined;
      }
    };
    let authenticated = true;
    let retryAfterMs: number | undefined;
    try {
      await runProbeLeg(`${this.baseUrl}/health`, undefined, async (health) => {
        authenticated = health.status !== 401 && health.status !== 403;
        if (!health.ok) {
          retryAfterMs = retryAfterMsFrom(health);
          void health.body?.cancel?.().catch(() => {});
          throw new Error('Daemon health check failed');
        }
        if ((await health.json()).status !== 'ok') {
          throw new Error('Daemon health check failed');
        }
      });
      if (!isCurrent()) return;
      const needsCapabilities =
        needsCapabilitiesInitial ||
        this.pendingFullProbe ||
        this.state !== 'available' ||
        this.recoveredCapabilities === undefined;
      this.pendingFullProbe = false;
      if (!needsCapabilities) {
        superseded = this.markRecovered(generation, false);
        return;
      }
      const sentEtag =
        this.capabilitiesEtag && this.cachedCapabilities
          ? this.capabilitiesEtag
          : undefined;
      const sentCachedCapabilities = sentEtag
        ? this.cachedCapabilities
        : undefined;
      const capabilities = await runProbeLeg(
        `${this.baseUrl}/capabilities`,
        {
          cache: 'no-cache',
          headers: sentEtag ? { 'If-None-Match': sentEtag } : undefined,
        },
        async (
          response,
          legSignal,
        ): Promise<DaemonCapabilities | undefined> => {
          authenticated = response.status !== 401 && response.status !== 403;
          if (response.status === 304 && sentCachedCapabilities) {
            if (!isCurrent()) return undefined;
            const refreshedEtag = response.headers?.get?.('etag')?.trim();
            if (refreshedEtag) this.capabilitiesEtag = refreshedEtag;
            return structuredClone(sentCachedCapabilities);
          }
          if (!response.ok) {
            if (isCurrent()) {
              this.capabilitiesEtag = undefined;
              this.cachedCapabilities = undefined;
            }
            retryAfterMs = retryAfterMsFrom(response);
            void response.body?.cancel?.().catch(() => {});
            throw new Error('Daemon capabilities check failed');
          }
          let parsed: unknown;
          try {
            parsed = await response.json();
          } catch (parseError) {
            if (!legSignal.aborted && isCurrent()) {
              this.capabilitiesEtag = undefined;
              this.cachedCapabilities = undefined;
            }
            throw parseError;
          }
          const normalizedFeatures =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed)
              ? normalizeCapabilityFeatures(
                  (parsed as { features?: unknown }).features,
                )
              : undefined;
          if (!normalizedFeatures) {
            if (isCurrent()) {
              this.capabilitiesEtag = undefined;
              this.cachedCapabilities = undefined;
            }
            throw new Error('Invalid daemon capabilities');
          }
          const rawCaps = parsed as DaemonCapabilities;
          const valid: DaemonCapabilities =
            normalizedFeatures === rawCaps.features
              ? rawCaps
              : { ...rawCaps, features: normalizedFeatures };
          if (!isCurrent()) return undefined;
          const etag = response.headers?.get?.('etag')?.trim();
          if (etag) {
            this.capabilitiesEtag = etag;
            this.cachedCapabilities = structuredClone(valid);
          } else {
            this.capabilitiesEtag = undefined;
            this.cachedCapabilities = undefined;
          }
          return valid;
        },
      );
      if (!capabilities || !isCurrent()) return;
      this.recoveredCapabilities = capabilities;
      superseded = this.markRecovered(generation, true);
    } catch {
      if (this.reprobeImmediate) return;
      if (!isCurrent()) return;
      if (!authenticated) {
        this.publish('auth-required', 'auth-required');
      } else if (this.browserOffline) {
        this.publish('unavailable', 'offline');
      } else {
        this.publish('unavailable', 'unreachable');
        const delay =
          retryAfterMs ?? [5_000, 15_000, 30_000][Math.min(this.attempt++, 2)];
        this.timer = setTimeout(() => {
          this.timer = undefined;
          void this.check();
        }, delay);
      }
    } finally {
      this.probe = undefined;
      this.probeSettling = false;
      const reprobeImmediate = this.reprobeImmediate;
      this.reprobeImmediate = false;
      const recheck = this.recheckRequested;
      this.recheckRequested = false;
      const pendingFull = this.pendingFullProbe;
      this.pendingFullProbe = false;
      if (!this.disposed && !this.browserOffline) {
        if (reprobeImmediate) {
          void this.check(true);
        } else if (superseded || recheck) {
          void this.runCheck(false, pendingFull);
        } else if (pendingFull && this.state === 'available') {
          void this.runCheck(false, true);
        }
      }
    }
  }

  private markRecovered(
    generation: number,
    notifyWhenUnchanged: boolean,
  ): boolean {
    this.browserOffline = false;
    this.attempt = 0;
    this.reprobeImmediate = false;
    this.probeSettling = true;
    this.publish('available', undefined, notifyWhenUnchanged);
    return generation !== this.generation;
  }

  dispose() {
    this.disposed = true;
    this.removeNetworkListeners();
    this.browserOffline = false;
    this.state = 'unavailable';
    this.reason = undefined;
    this.capabilitiesEtag = undefined;
    this.cachedCapabilities = undefined;
    this.pendingFullProbe = false;
    this.reprobeImmediate = false;
    this.probeSettling = false;
    this.recheckRequested = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }
}

export function createDaemonClient(
  options: DaemonClientOptions,
  availability = findDaemonAvailability(options.baseUrl, options.token),
): DaemonClient {
  if (!availability) return new DaemonClient(options);
  const client = new DaemonClient({
    ...options,
    fetch: availability.wrapFetch(
      options.fetch ??
        options.transport?.restFetch ??
        globalThis.fetch.bind(globalThis),
    ),
    ...(options.transport
      ? { transport: availability.wrapTransport(options.transport) }
      : {}),
  });
  clientConnections.set(client, availability);
  return client;
}
