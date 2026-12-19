/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractSanitizedEndpointHost,
  parseProviderModelHealthPayload,
  resolveModelRouteKey,
  type ModelRouteHealthBaseline,
  type ModelRouteHealthError,
  type ModelRouteHealthEvent,
  type ModelRouteHealthMetrics,
  type ModelRouteHealthStatus,
  type ProviderModelHealthReport,
} from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import {
  MODEL_FAILURE_REASON_AUTHENTICATION_FAILED,
  MODEL_FAILURE_REASON_PAYMENT_REQUIRED,
  MODEL_FAILURE_REASON_PERMISSION_DENIED,
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
  type ModelFailureReason,
} from '@qwen-code/qwen-code-core/telemetry/constants.js';
import { fetchWithPolicy } from '@qwen-code/qwen-code-core/utils/fetch.js';
import { resolveNetworkTarget } from '@qwen-code/qwen-code-core/utils/network-policy.js';
import {
  computeMedian,
  computePercentileNearestRank,
  DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
  defaultModelRouteHealthBaselinePath,
  ModelRouteHealthBaselineStore,
  round1,
  round3,
} from './model-route-health-store.js';

export {
  DEFAULT_MODEL_HEALTH_BASELINE_WINDOW_MS,
  defaultModelRouteHealthBaselinePath,
  ModelRouteHealthBaselineStore,
};

export const MODEL_ROUTE_HEALTH_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MODEL_HEALTH_WINDOW_MS = 15 * 60 * 1000;
export const DEFAULT_ACTIVE_SESSION_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_PROVIDER_HEALTH_TTL_MS = 5 * 60 * 1000;
export const MAX_PROVIDER_HEALTH_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_HEALTH_URL_CACHE_MS = 30 * 1000;
export const HEALTH_URL_FETCH_TIMEOUT_MS = 3_000;
export const HEALTH_URL_MAX_BYTES = 256 * 1024;
export const MAX_TRACKED_SESSIONS = 4096;
export const MAX_SAMPLES_PER_ROUTE = 60;
export const MAX_TRACKED_ROUTES = 256;
export const MAX_PROVIDER_BATCH_ITEMS = 128;

const SLOW_TTFT_DEGRADED_MS = 6_000;
const SLOW_OUTPUT_DEGRADED_TPS = 12;

const HARD_LOCAL_FAILURE_STATUS_CODES = new Set([401, 402, 403]);
const HARD_LOCAL_FAILURE_REASONS = new Set<ModelFailureReason>([
  MODEL_FAILURE_REASON_AUTHENTICATION_FAILED,
  MODEL_FAILURE_REASON_PERMISSION_DENIED,
  MODEL_FAILURE_REASON_PAYMENT_REQUIRED,
  MODEL_FAILURE_REASON_QUOTA_EXCEEDED,
]);

// Block cloud metadata / link-local / CGNAT / unspecified endpoints from
// on-demand provider healthUrl fetches while allowing public HTTPS and
// loopback/local proxy gateways (e.g. CLIProxy on 127.0.0.1).
const BLOCKED_HEALTH_URL_HOST_PATTERNS = [
  /^169\.254\./,
  /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./,
  /^0\.0\.0\.0$/,
  /^::$/,
  /^fe[89ab][0-9a-f]:/i,
  /^::ffff:(?:169\.254\.|a9fe:)/i,
  /^::ffff:(?:100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.|64(?:4[0-9a-f]|[5-7][0-9a-f]):)/i,
  /^::ffff:(?:0\.0\.0\.0|0:0)$/i,
  /^64:ff9b:/i,
  /^fd00:ec2::254$/i,
  /^metadata(?:\.google\.internal)?$/i,
  /^instance-data$/i,
];

export interface DaemonModelRouteHealth extends ModelRouteHealthMetrics {
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  activeSessions: number;
  lastSuccessAt?: number;
  /** True when top-level status was escalated by a recent local account/route fault despite fresh provider metrics. */
  localFaultOverride?: boolean;
  provider?: ModelRouteHealthMetrics;
  local?: ModelRouteHealthMetrics;
  baseline?: ModelRouteHealthBaseline;
}

export interface DaemonModelHealthResponse {
  v: typeof MODEL_ROUTE_HEALTH_SCHEMA_VERSION;
  generatedAt: number;
  windowMs: number;
  activeSessionWindowMs: number;
  routes: DaemonModelRouteHealth[];
}

export interface ConfiguredProviderHealthTarget {
  healthUrl: string;
  authType: string;
  modelId: string;
  baseUrl?: string;
  apiKey?: string;
}

interface LocalRouteBucket {
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  events: ModelRouteHealthEvent[];
  lastEventAt: number;
}

interface StoredProviderEntry {
  routeKey: string;
  authType: string;
  modelId: string;
  endpointHost?: string;
  metrics: ModelRouteHealthMetrics;
  expiresAt: number;
}

interface HealthUrlCacheEntry {
  fetchedAt: number;
  inFlight?: Promise<void>;
}

export interface ModelRouteHealthTrackerOptions {
  windowMs?: number;
  activeSessionWindowMs?: number;
  defaultProviderTtlMs?: number;
  healthUrlCacheMs?: number;
  maxRoutes?: number;
  maxSamplesPerRoute?: number;
  baselineStorePath?: string;
  baselineWindowMs?: number;
  baselinePersistDebounceMs?: number;
  baselineStore?: ModelRouteHealthBaselineStore;
  now?: () => number;
  fetchUrl?: (
    url: string,
    headers: Record<string, string>,
  ) => Promise<unknown | undefined>;
  resolveUrl?: (url: URL) => Promise<unknown>;
}

function isHardLocalFailure(error: ModelRouteHealthError | undefined): boolean {
  if (!error) return false;
  if (
    error.statusCode !== undefined &&
    HARD_LOCAL_FAILURE_STATUS_CODES.has(error.statusCode)
  ) {
    return true;
  }
  if (
    error.failureReason !== undefined &&
    HARD_LOCAL_FAILURE_REASONS.has(error.failureReason)
  ) {
    return true;
  }
  return false;
}

function isAllowedHealthUrl(rawUrl: string): URL | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return undefined;
  }
  if (parsed.username || parsed.password) {
    return undefined;
  }
  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '');
  if (
    BLOCKED_HEALTH_URL_HOST_PATTERNS.some((pattern) => pattern.test(hostname))
  ) {
    return undefined;
  }
  return parsed;
}

function sameOrigin(urlA: string, urlB: string | undefined): boolean {
  if (!urlB) return false;
  try {
    return new URL(urlA).origin === new URL(urlB).origin;
  } catch {
    return false;
  }
}

async function defaultFetchHealthUrl(
  url: string,
  headers: Record<string, string>,
): Promise<unknown | undefined> {
  const result = await fetchWithPolicy(url, {
    networkPolicy: 'allow-private',
    timeoutMs: HEALTH_URL_FETCH_TIMEOUT_MS,
    maxBytes: HEALTH_URL_MAX_BYTES,
    maxRedirects: 2,
    retryTransient: false,
    headers,
  });
  if (
    result.kind !== 'response' ||
    result.status < 200 ||
    result.status >= 300
  ) {
    return undefined;
  }
  try {
    return JSON.parse(result.body.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function deriveProviderStatus(
  report: ProviderModelHealthReport,
): ModelRouteHealthStatus {
  if (report.status !== undefined && report.status !== 'unknown') {
    return report.status;
  }
  const effectiveErrorRate =
    report.errorRate ??
    (report.requests !== undefined &&
    report.requests >= 3 &&
    report.errors !== undefined
      ? report.errors / report.requests
      : undefined);
  if (
    (report.consecutiveErrors ?? 0) >= 2 ||
    (effectiveErrorRate !== undefined && effectiveErrorRate >= 0.5) ||
    isHardLocalFailure(report.lastError)
  ) {
    return 'unhealthy';
  }
  if (
    (effectiveErrorRate !== undefined && effectiveErrorRate > 0.05) ||
    (report.errors ?? 0) >= 1 ||
    report.lastError !== undefined ||
    (report.ttftP50Ms !== undefined &&
      report.ttftP50Ms >= SLOW_TTFT_DEGRADED_MS) ||
    (report.outputTokensPerSec !== undefined &&
      report.outputTokensPerSec < SLOW_OUTPUT_DEGRADED_TPS)
  ) {
    return 'degraded';
  }
  if (
    report.outputTokensPerSec !== undefined ||
    report.generationTokensPerSec !== undefined ||
    report.ttftP50Ms !== undefined ||
    report.ttftP95Ms !== undefined ||
    report.errorRate !== undefined ||
    report.retryRate !== undefined ||
    report.cacheReadRate !== undefined ||
    (report.requests ?? 0) > 0
  ) {
    return 'healthy';
  }
  return 'unknown';
}

export class ModelRouteHealthTracker {
  private readonly windowMs: number;
  private readonly activeSessionWindowMs: number;
  private readonly defaultProviderTtlMs: number;
  private readonly healthUrlCacheMs: number;
  private readonly maxRoutes: number;
  private readonly maxSamplesPerRoute: number;
  private readonly now: () => number;
  private readonly fetchUrl: (
    url: string,
    headers: Record<string, string>,
  ) => Promise<unknown | undefined>;
  private readonly resolveUrl: (url: URL) => Promise<unknown>;

  private readonly localBuckets = new Map<string, LocalRouteBucket>();
  private readonly providerEntries = new Map<string, StoredProviderEntry>();
  private readonly sessionLastRoute = new Map<
    string,
    { routeKey: string; at: number }
  >();
  private readonly healthUrlCache = new Map<string, HealthUrlCacheEntry>();
  private readonly baselineStore: ModelRouteHealthBaselineStore;

  constructor(options: ModelRouteHealthTrackerOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_MODEL_HEALTH_WINDOW_MS;
    this.activeSessionWindowMs =
      options.activeSessionWindowMs ?? DEFAULT_ACTIVE_SESSION_WINDOW_MS;
    this.defaultProviderTtlMs =
      options.defaultProviderTtlMs ?? DEFAULT_PROVIDER_HEALTH_TTL_MS;
    this.healthUrlCacheMs =
      options.healthUrlCacheMs ?? DEFAULT_HEALTH_URL_CACHE_MS;
    this.maxRoutes = options.maxRoutes ?? MAX_TRACKED_ROUTES;
    this.maxSamplesPerRoute =
      options.maxSamplesPerRoute ?? MAX_SAMPLES_PER_ROUTE;
    this.now = options.now ?? (() => Date.now());
    this.fetchUrl = options.fetchUrl ?? defaultFetchHealthUrl;
    this.resolveUrl =
      options.resolveUrl ??
      ((url) =>
        resolveNetworkTarget(
          url,
          'allow-private',
          AbortSignal.timeout(HEALTH_URL_FETCH_TIMEOUT_MS),
        ));
    this.baselineStore =
      options.baselineStore ??
      new ModelRouteHealthBaselineStore({
        ...(options.baselineStorePath
          ? { filePath: options.baselineStorePath }
          : {}),
        ...(options.baselineWindowMs !== undefined
          ? { windowMs: options.baselineWindowMs }
          : {}),
        ...(options.baselinePersistDebounceMs !== undefined
          ? { debounceMs: options.baselinePersistDebounceMs }
          : {}),
        maxRoutes: this.maxRoutes,
        now: this.now,
      });
  }

  flushBaseline(): Promise<void> {
    return this.baselineStore.flush();
  }

  dispose(): void {
    this.baselineStore.dispose();
  }

  recordLocalEvent(event: ModelRouteHealthEvent): void {
    const timestamp = Number.isFinite(event.timestamp)
      ? event.timestamp
      : this.now();
    this.baselineStore.recordEvent(event, timestamp);
    const bucket = this.localBuckets.get(event.routeKey);
    if (bucket) {
      bucket.events.push({ ...event, timestamp });
      if (bucket.events.length > this.maxSamplesPerRoute) {
        bucket.events.splice(0, bucket.events.length - this.maxSamplesPerRoute);
      }
      bucket.lastEventAt = Math.max(bucket.lastEventAt, timestamp);
      if (event.endpointHost) {
        bucket.endpointHost = event.endpointHost;
      }
    } else {
      this.evictOldestLocalIfNeeded();
      this.localBuckets.set(event.routeKey, {
        routeKey: event.routeKey,
        authType: event.authType,
        modelId: event.modelId,
        ...(event.endpointHost ? { endpointHost: event.endpointHost } : {}),
        events: [{ ...event, timestamp }],
        lastEventAt: timestamp,
      });
    }

    if (event.sessionId) {
      const prev = this.sessionLastRoute.get(event.sessionId);
      if (!prev || timestamp >= prev.at) {
        this.sessionLastRoute.set(event.sessionId, {
          routeKey: event.routeKey,
          at: timestamp,
        });
      }
      if (this.sessionLastRoute.size > MAX_TRACKED_SESSIONS) {
        const cutoff = timestamp - this.activeSessionWindowMs;
        for (const [sessionId, entry] of this.sessionLastRoute.entries()) {
          if (entry.at < cutoff) {
            this.sessionLastRoute.delete(sessionId);
          }
        }
      }
    }
  }

  ingestProviderReport(
    report: ProviderModelHealthReport,
    nowMs?: number,
  ): boolean {
    const currentNow = nowMs ?? this.now();
    const authType = report.authType ?? 'unknown';
    const modelId = report.modelId ?? '';
    const routeKey =
      report.routeKey ??
      (modelId ? resolveModelRouteKey(authType, modelId, report.baseUrl) : '');
    if (!routeKey) return false;

    const ttlMs = Math.min(
      MAX_PROVIDER_HEALTH_TTL_MS,
      Math.max(
        1_000,
        report.ttlMs !== undefined && Number.isFinite(report.ttlMs)
          ? report.ttlMs
          : this.defaultProviderTtlMs,
      ),
    );
    const updatedAt = report.updatedAt ?? currentNow;
    const expiresAt = currentNow + ttlMs;
    const endpointHost =
      report.endpointHost ?? extractSanitizedEndpointHost(report.baseUrl);

    const derivedProviderRetryRate =
      report.retryRate !== undefined
        ? round3(Math.min(1, Math.max(0, report.retryRate)))
        : report.retries !== undefined &&
            report.requests !== undefined &&
            report.requests > 0
          ? round3(Math.min(1, report.retries / report.requests))
          : undefined;
    const metrics: ModelRouteHealthMetrics = {
      source: 'provider',
      status: deriveProviderStatus(report),
      ...(report.outputTokensPerSec !== undefined
        ? { outputTokensPerSec: round1(report.outputTokensPerSec) }
        : {}),
      ...(report.generationTokensPerSec !== undefined
        ? { generationTokensPerSec: round1(report.generationTokensPerSec) }
        : {}),
      ...(report.ttftP50Ms !== undefined
        ? { ttftP50Ms: Math.round(report.ttftP50Ms) }
        : {}),
      ...(report.ttftP95Ms !== undefined
        ? { ttftP95Ms: Math.round(report.ttftP95Ms) }
        : {}),
      ...(report.errorRate !== undefined
        ? { errorRate: round3(Math.min(1, Math.max(0, report.errorRate))) }
        : {}),
      ...(derivedProviderRetryRate !== undefined
        ? { retryRate: derivedProviderRetryRate }
        : {}),
      ...(report.cacheReadRate !== undefined
        ? {
            cacheReadRate: round3(
              Math.min(1, Math.max(0, report.cacheReadRate)),
            ),
          }
        : {}),
      ...(report.requests !== undefined ? { requests: report.requests } : {}),
      ...(report.errors !== undefined ? { errors: report.errors } : {}),
      ...(report.retries !== undefined ? { retries: report.retries } : {}),
      ...(report.consecutiveErrors !== undefined
        ? { consecutiveErrors: report.consecutiveErrors }
        : {}),
      ...(report.sampleCount !== undefined
        ? { sampleCount: report.sampleCount }
        : {}),
      ...(report.lastError ? { lastError: report.lastError } : {}),
      updatedAt,
      ...(report.note ? { note: report.note } : {}),
    };

    if (
      !this.providerEntries.has(routeKey) &&
      this.providerEntries.size >= this.maxRoutes
    ) {
      this.evictOldestProvider(currentNow);
    }
    this.providerEntries.set(routeKey, {
      routeKey,
      authType,
      modelId: modelId || routeKey,
      ...(endpointHost ? { endpointHost } : {}),
      metrics,
      expiresAt,
    });
    return true;
  }

  ingestProviderReports(
    reports: readonly ProviderModelHealthReport[],
    nowMs?: number,
  ): number {
    const currentNow = nowMs ?? this.now();
    let accepted = 0;
    for (const report of reports.slice(0, MAX_PROVIDER_BATCH_ITEMS)) {
      if (this.ingestProviderReport(report, currentNow)) {
        accepted += 1;
      }
    }
    return accepted;
  }

  async refreshConfiguredProviderHealthUrls(
    targets: readonly ConfiguredProviderHealthTarget[],
    options?: { force?: boolean },
  ): Promise<void> {
    if (targets.length === 0) return;

    const groupedByUrl = new Map<string, ConfiguredProviderHealthTarget[]>();
    for (const target of targets) {
      const parsed = isAllowedHealthUrl(target.healthUrl);
      if (!parsed) continue;
      const key = parsed.toString();
      const group = groupedByUrl.get(key);
      if (group) {
        group.push(target);
      } else {
        groupedByUrl.set(key, [target]);
      }
    }

    for (const [url, entry] of this.healthUrlCache.entries()) {
      if (!groupedByUrl.has(url) && !entry.inFlight) {
        this.healthUrlCache.delete(url);
      }
    }

    const currentNow = this.now();
    const tasks: Array<Promise<void>> = [];

    for (const [url, urlTargets] of groupedByUrl.entries()) {
      const cached = this.healthUrlCache.get(url);
      if (cached?.inFlight) {
        tasks.push(cached.inFlight);
        continue;
      }
      if (
        !options?.force &&
        cached &&
        currentNow - cached.fetchedAt < this.healthUrlCacheMs
      ) {
        continue;
      }

      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      // Only attach a model's API key when healthUrl shares the exact same
      // origin as that model's configured baseUrl so credentials never leak
      // across hosts.
      const sameOriginKey = urlTargets.find(
        (t) => t.apiKey && sameOrigin(url, t.baseUrl),
      )?.apiKey;
      if (sameOriginKey) {
        headers['Authorization'] = `Bearer ${sameOriginKey}`;
      }

      const run = (async () => {
        try {
          await this.resolveUrl(new URL(url));
          const payload = await this.fetchUrl(url, headers);
          if (payload === undefined) return;
          const fetchTime = this.now();
          const defaultTarget =
            urlTargets.length === 1 ? urlTargets[0] : undefined;
          const reports = parseProviderModelHealthPayload(payload, {
            ...(defaultTarget
              ? {
                  authType: defaultTarget.authType,
                  modelId: defaultTarget.modelId,
                  baseUrl: defaultTarget.baseUrl,
                }
              : {}),
            now: fetchTime,
            maxItems: MAX_PROVIDER_BATCH_ITEMS,
          });
          // Match reports without explicit routeKey/baseUrl back to the
          // configured targets that share this healthUrl so same-ID routes
          // land on the exact routeKey expected by the picker.
          for (const report of reports) {
            if (report.routeKey) {
              this.ingestProviderReport(report, fetchTime);
              continue;
            }
            const matchingTargets = urlTargets.filter(
              (t) =>
                report.modelId === t.modelId &&
                (!report.authType || report.authType === t.authType) &&
                (!report.baseUrl || report.baseUrl === t.baseUrl),
            );
            if (matchingTargets.length > 0) {
              for (const match of matchingTargets) {
                const baseUrl = report.baseUrl ?? match.baseUrl;
                this.ingestProviderReport(
                  {
                    ...report,
                    authType: match.authType,
                    modelId: match.modelId,
                    ...(baseUrl ? { baseUrl } : {}),
                    routeKey: resolveModelRouteKey(
                      match.authType,
                      match.modelId,
                      baseUrl,
                    ),
                  },
                  fetchTime,
                );
              }
            } else {
              this.ingestProviderReport(report, fetchTime);
            }
          }
        } catch {
          // Unreachable provider healthUrl must never break /daemon/model-health.
        } finally {
          this.healthUrlCache.set(url, { fetchedAt: this.now() });
        }
      })();

      this.healthUrlCache.set(url, {
        fetchedAt: cached?.fetchedAt ?? 0,
        inFlight: run,
      });
      tasks.push(run);
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  snapshot(options?: { now?: number }): DaemonModelHealthResponse {
    const currentNow = options?.now ?? this.now();
    this.prune(currentNow);

    const activeSessionsByRoute = new Map<string, number>();
    const activeCutoff = currentNow - this.activeSessionWindowMs;
    for (const [sessionId, entry] of this.sessionLastRoute.entries()) {
      if (entry.at < activeCutoff) {
        this.sessionLastRoute.delete(sessionId);
        continue;
      }
      activeSessionsByRoute.set(
        entry.routeKey,
        (activeSessionsByRoute.get(entry.routeKey) ?? 0) + 1,
      );
    }

    // Count local buckets per (authType, modelId) so an unhashed provider push
    // (without baseUrl/routeKey) can upgrade a single unambiguous local route
    // without ever cross-contaminating same-ID multi-endpoint routes.
    const localCountByAuthModel = new Map<string, number>();
    for (const bucket of this.localBuckets.values()) {
      const pairKey = `${bucket.authType}\0${bucket.modelId}`;
      localCountByAuthModel.set(
        pairKey,
        (localCountByAuthModel.get(pairKey) ?? 0) + 1,
      );
    }

    const consumedUnhashedProviderKeys = new Set<string>();
    const allRouteKeys = new Set<string>([
      ...this.localBuckets.keys(),
      ...this.providerEntries.keys(),
      ...this.baselineStore.keys(),
    ]);

    const routes: DaemonModelRouteHealth[] = [];
    for (const routeKey of allRouteKeys) {
      const localBucket = this.localBuckets.get(routeKey);
      const localSummary = localBucket
        ? this.summarizeLocalBucket(localBucket, currentNow)
        : undefined;
      const baselineRecord = this.baselineStore.getRouteRecord(routeKey);
      const baselineSummary = this.baselineStore.summarizeRoute(
        routeKey,
        currentNow,
      );
      let providerEntry = this.providerEntries.get(routeKey);
      if (
        (!providerEntry || providerEntry.expiresAt <= currentNow) &&
        localBucket
      ) {
        const pairKey = `${localBucket.authType}\0${localBucket.modelId}`;
        if ((localCountByAuthModel.get(pairKey) ?? 0) === 1) {
          const unhashedKey = resolveModelRouteKey(
            localBucket.authType,
            localBucket.modelId,
            undefined,
          );
          if (unhashedKey !== routeKey) {
            const candidate = this.providerEntries.get(unhashedKey);
            const hostCompatible =
              !candidate?.endpointHost ||
              !localBucket.endpointHost ||
              candidate.endpointHost === localBucket.endpointHost;
            if (
              candidate &&
              candidate.expiresAt > currentNow &&
              hostCompatible
            ) {
              providerEntry = candidate;
              consumedUnhashedProviderKeys.add(unhashedKey);
            }
          }
        }
      }
      const activeProvider =
        providerEntry && providerEntry.expiresAt > currentNow
          ? providerEntry
          : undefined;
      // A provider entry with status 'unknown' and no actionable metrics must
      // not shadow useful local observations; fall back to local top-level.
      const effectiveProvider =
        activeProvider &&
        (activeProvider.metrics.status !== 'unknown' || !localSummary)
          ? activeProvider
          : undefined;

      if (!localSummary && !activeProvider && !baselineSummary) {
        continue;
      }

      const authType =
        localBucket?.authType ??
        effectiveProvider?.authType ??
        baselineRecord?.authType ??
        'unknown';
      const modelId =
        localBucket?.modelId ??
        effectiveProvider?.modelId ??
        baselineRecord?.modelId ??
        routeKey;
      const endpointHost =
        localBucket?.endpointHost ??
        activeProvider?.endpointHost ??
        baselineRecord?.endpointHost;
      const activeSessions = activeSessionsByRoute.get(routeKey) ?? 0;

      if (effectiveProvider) {
        const recentLocalHardFault = this.hasRecentLocalHardFault(
          localSummary,
          currentNow,
        );
        const topStatus: ModelRouteHealthStatus = recentLocalHardFault
          ? 'unhealthy'
          : effectiveProvider.metrics.status;
        const topLastError = recentLocalHardFault
          ? localSummary?.metrics.lastError
          : effectiveProvider.metrics.lastError;
        routes.push({
          ...effectiveProvider.metrics,
          status: topStatus,
          ...(topLastError ? { lastError: topLastError } : {}),
          routeKey,
          authType,
          modelId,
          ...(endpointHost ? { endpointHost } : {}),
          activeSessions,
          ...(localSummary?.lastSuccessAt !== undefined
            ? { lastSuccessAt: localSummary.lastSuccessAt }
            : {}),
          ...(recentLocalHardFault ? { localFaultOverride: true } : {}),
          provider: effectiveProvider.metrics,
          ...(localSummary ? { local: localSummary.metrics } : {}),
          ...(baselineSummary ? { baseline: baselineSummary } : {}),
        });
      } else if (localSummary) {
        routes.push({
          ...localSummary.metrics,
          routeKey,
          authType,
          modelId,
          ...(endpointHost ? { endpointHost } : {}),
          activeSessions,
          ...(localSummary.lastSuccessAt !== undefined
            ? { lastSuccessAt: localSummary.lastSuccessAt }
            : {}),
          ...(activeProvider ? { provider: activeProvider.metrics } : {}),
          local: localSummary.metrics,
          ...(baselineSummary ? { baseline: baselineSummary } : {}),
        });
      } else if (baselineSummary) {
        routes.push({
          source: 'local',
          status: 'unknown',
          updatedAt: baselineSummary.updatedAt,
          routeKey,
          authType,
          modelId,
          ...(endpointHost ? { endpointHost } : {}),
          activeSessions,
          ...(activeProvider ? { provider: activeProvider.metrics } : {}),
          baseline: baselineSummary,
        });
      }
    }

    const dedupedRoutes =
      consumedUnhashedProviderKeys.size > 0
        ? routes.filter((r) => !consumedUnhashedProviderKeys.has(r.routeKey))
        : routes;

    dedupedRoutes.sort((a, b) => a.routeKey.localeCompare(b.routeKey));

    return {
      v: MODEL_ROUTE_HEALTH_SCHEMA_VERSION,
      generatedAt: currentNow,
      windowMs: this.windowMs,
      activeSessionWindowMs: this.activeSessionWindowMs,
      routes: dedupedRoutes,
    };
  }

  private hasRecentLocalHardFault(
    localSummary:
      | { metrics: ModelRouteHealthMetrics; lastSuccessAt?: number }
      | undefined,
    currentNow: number,
  ): boolean {
    if (!localSummary) return false;
    const { metrics, lastSuccessAt } = localSummary;
    const lastError = metrics.lastError;
    if (!lastError) return false;
    if (currentNow - lastError.at > this.activeSessionWindowMs) return false;
    if (lastSuccessAt !== undefined && lastSuccessAt >= lastError.at) {
      return false;
    }
    return (
      isHardLocalFailure(lastError) || (metrics.consecutiveErrors ?? 0) >= 2
    );
  }

  private summarizeLocalBucket(
    bucket: LocalRouteBucket,
    currentNow: number,
  ): { metrics: ModelRouteHealthMetrics; lastSuccessAt?: number } | undefined {
    const cutoff = currentNow - this.windowMs;
    const recent = bucket.events.filter((e) => e.timestamp >= cutoff);
    if (recent.length === 0) return undefined;

    let successes = 0;
    let errors = 0;
    let retries = 0;
    let lastSuccessAt: number | undefined;
    let lastError: ModelRouteHealthError | undefined;

    let effectiveTokens = 0;
    let effectiveDurationMs = 0;
    let genTokens = 0;
    let genDurationMs = 0;
    let promptTokens = 0;
    let cachedTokens = 0;
    let cacheObserved = false;
    let sampleCount = 0;
    const ttfts: number[] = [];

    for (const event of recent) {
      if (event.isRetry) retries += 1;
      if (event.kind === 'success') {
        successes += 1;
        if (lastSuccessAt === undefined || event.timestamp > lastSuccessAt) {
          lastSuccessAt = event.timestamp;
        }
        if (event.ttftMs !== undefined && event.ttftMs >= 0) {
          ttfts.push(event.ttftMs);
        }
        const tokens = event.outputTokens ?? 0;
        if (tokens > 0) {
          if (
            event.ttftMs !== undefined &&
            event.generationMs !== undefined &&
            event.ttftMs + event.generationMs > 0
          ) {
            effectiveTokens += tokens;
            effectiveDurationMs += event.ttftMs + event.generationMs;
            sampleCount += 1;
            if (event.generationMs > 0) {
              genTokens += tokens;
              genDurationMs += event.generationMs;
            }
          } else if (event.durationMs > 0) {
            effectiveTokens += tokens;
            effectiveDurationMs += event.durationMs;
            sampleCount += 1;
          }
        }
        if (
          event.promptTokens !== undefined &&
          Number.isFinite(event.promptTokens) &&
          event.promptTokens > 0
        ) {
          const prompt = Math.floor(event.promptTokens);
          promptTokens += prompt;
          if (
            event.cachedTokens !== undefined &&
            Number.isFinite(event.cachedTokens) &&
            event.cachedTokens >= 0
          ) {
            cachedTokens += Math.min(Math.floor(event.cachedTokens), prompt);
            cacheObserved = true;
          }
        }
      } else {
        errors += 1;
        if (!lastError || event.timestamp >= lastError.at) {
          lastError = {
            at: event.timestamp,
            ...(event.statusCode !== undefined
              ? { statusCode: event.statusCode }
              : {}),
            ...(event.failureReason !== undefined
              ? { failureReason: event.failureReason }
              : {}),
            ...(event.errorType ? { errorType: event.errorType } : {}),
          };
        }
      }
    }

    let consecutiveErrors = 0;
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (recent[i]!.kind === 'error') {
        consecutiveErrors += 1;
      } else {
        break;
      }
    }

    const requests = successes + errors;
    const errorRate = requests > 0 ? round3(errors / requests) : 0;
    const retryRate =
      requests > 0 ? round3(Math.min(1, retries / requests)) : 0;
    const cacheReadRate =
      cacheObserved && promptTokens > 0
        ? round3(Math.min(cachedTokens, promptTokens) / promptTokens)
        : undefined;
    const outputTokensPerSec =
      effectiveTokens > 0 && effectiveDurationMs > 0
        ? round1(effectiveTokens / (effectiveDurationMs / 1000))
        : undefined;
    const generationTokensPerSec =
      genTokens > 0 && genDurationMs > 0
        ? round1(genTokens / (genDurationMs / 1000))
        : undefined;
    const ttftP50Ms = computeMedian(ttfts);
    const ttftP95Ms = computePercentileNearestRank(ttfts, 0.95);

    const latestHardFailureNewerThanSuccess =
      lastError !== undefined &&
      isHardLocalFailure(lastError) &&
      (lastSuccessAt === undefined || lastError.at > lastSuccessAt);

    let status: ModelRouteHealthStatus;
    if (requests === 0) {
      status = 'unknown';
    } else if (
      consecutiveErrors >= 2 ||
      latestHardFailureNewerThanSuccess ||
      (requests >= 3 && errorRate >= 0.5)
    ) {
      status = 'unhealthy';
    } else if (
      errors >= 1 ||
      (ttftP50Ms !== undefined && ttftP50Ms >= SLOW_TTFT_DEGRADED_MS) ||
      (outputTokensPerSec !== undefined &&
        outputTokensPerSec < SLOW_OUTPUT_DEGRADED_TPS)
    ) {
      status = 'degraded';
    } else {
      status = 'healthy';
    }

    const updatedAt = recent[recent.length - 1]!.timestamp;

    return {
      metrics: {
        source: 'local',
        status,
        ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
        ...(generationTokensPerSec !== undefined
          ? { generationTokensPerSec }
          : {}),
        ...(ttftP50Ms !== undefined ? { ttftP50Ms } : {}),
        ...(ttftP95Ms !== undefined ? { ttftP95Ms } : {}),
        errorRate,
        retryRate,
        ...(cacheReadRate !== undefined ? { cacheReadRate } : {}),
        requests,
        errors,
        retries,
        consecutiveErrors,
        sampleCount,
        ...(lastError ? { lastError } : {}),
        updatedAt,
      },
      lastSuccessAt,
    };
  }

  private prune(currentNow: number): void {
    const cutoff = currentNow - this.windowMs;
    for (const [key, bucket] of this.localBuckets.entries()) {
      bucket.events = bucket.events.filter((e) => e.timestamp >= cutoff);
      if (bucket.events.length === 0) {
        this.localBuckets.delete(key);
      }
    }
    for (const [key, entry] of this.providerEntries.entries()) {
      if (entry.expiresAt <= currentNow) {
        this.providerEntries.delete(key);
      }
    }
    this.baselineStore.prune(currentNow);
  }

  private evictOldestLocalIfNeeded(): void {
    if (this.localBuckets.size < this.maxRoutes) return;
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [key, bucket] of this.localBuckets.entries()) {
      if (bucket.lastEventAt < oldestAt) {
        oldestAt = bucket.lastEventAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      this.localBuckets.delete(oldestKey);
    }
  }

  private evictOldestProvider(currentNow: number): void {
    for (const [key, entry] of this.providerEntries.entries()) {
      if (entry.expiresAt <= currentNow) {
        this.providerEntries.delete(key);
      }
    }
    if (this.providerEntries.size < this.maxRoutes) return;
    let oldestKey: string | undefined;
    let oldestUpdated = Infinity;
    for (const [key, entry] of this.providerEntries.entries()) {
      if (entry.metrics.updatedAt < oldestUpdated) {
        oldestUpdated = entry.metrics.updatedAt;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) {
      this.providerEntries.delete(oldestKey);
    }
  }
}
