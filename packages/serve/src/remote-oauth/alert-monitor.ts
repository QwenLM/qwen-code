/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  OAUTH_ALERT_CODES,
  type OAuthAlertCode,
  type OAuthSecurityAlertItem,
  type OAuthSecurityAlertsSnapshot,
} from './types.js';

export const OAUTH_ALERT_LONG_WINDOW_MS = 24 * 60 * 60 * 1000;
export const OAUTH_ALERT_PROBE_WINDOW_MS = 15 * 60 * 1000;
export const OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD = 5;
export const OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD = 20;
export const OAUTH_ALERT_MAX_RETAINED_TIMESTAMPS = 512;

export interface OAuthAlertMonitorOptions {
  knownProviderIds?: ReadonlySet<string>;
  now?: () => number;
  longWindowMs?: number;
  probeWindowMs?: number;
  callbackProbeThreshold?: number;
  authRejectionThreshold?: number;
  maxRetainedTimestamps?: number;
}

interface TimestampEntry {
  at: number;
  providerId?: string;
}

class BoundedEventWindow {
  readonly #entries: TimestampEntry[] = [];
  #capped = false;

  constructor(
    private readonly windowMs: number,
    private readonly maxEntries: number,
  ) {}

  record(now: number, providerId?: string): number {
    this.prune(now);
    if (this.#entries.length >= this.maxEntries) {
      this.#entries.shift();
      this.#capped = true;
    }
    this.#entries.push(
      providerId !== undefined ? { at: now, providerId } : { at: now },
    );
    return this.#entries.length;
  }

  clear(): void {
    this.#entries.length = 0;
    this.#capped = false;
  }

  prune(now: number): void {
    const cutoff = now - this.windowMs;
    let firstValid = 0;
    while (
      firstValid < this.#entries.length &&
      this.#entries[firstValid]!.at < cutoff
    ) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      this.#entries.splice(0, firstValid);
    }
    if (this.#entries.length < this.maxEntries) {
      this.#capped = false;
    }
  }

  snapshot(now: number): {
    count: number;
    capped: boolean;
    lastOccurredAt: number | undefined;
    providers: string[];
  } {
    this.prune(now);
    const count = this.#entries.length;
    if (count === 0) {
      return {
        count: 0,
        capped: false,
        lastOccurredAt: undefined,
        providers: [],
      };
    }
    const providerSet = new Set<string>();
    for (const entry of this.#entries) {
      if (entry.providerId) {
        providerSet.add(entry.providerId);
      }
    }
    return {
      count,
      capped: this.#capped,
      lastOccurredAt: this.#entries[count - 1]!.at,
      providers: Array.from(providerSet).sort(),
    };
  }
}

function formatCount(count: number, capped: boolean): string {
  return capped ? `${count}+` : String(count);
}

function formatProviderSuffix(providers: readonly string[]): string {
  if (providers.length === 0) return '';
  return ` (providers: ${providers.join(', ')})`;
}

/**
 * Bounded, PII-free in-memory anomaly monitor for public remote OAuth
 * deployments. Aggregates high-signal anomalies over sliding windows and
 * exposes them as DaemonStatus issues and OAuth session alert snapshots,
 * while referring operators to the host-side `daemonLog` for full detail.
 */
export class OAuthAlertMonitor {
  readonly #knownProviderIds: ReadonlySet<string> | undefined;
  readonly #now: () => number;
  readonly #callbackProbeThreshold: number;
  readonly #authRejectionThreshold: number;
  readonly #unauthorizedWindow: BoundedEventWindow;
  readonly #callbackProbeWindow: BoundedEventWindow;
  readonly #authRejectionWindow: BoundedEventWindow;
  readonly #providerErrorWindow: BoundedEventWindow;
  readonly #sessionEvictedWindow: BoundedEventWindow;
  #lastAcknowledgedAt: number | null = null;

  constructor(options: OAuthAlertMonitorOptions = {}) {
    this.#knownProviderIds = options.knownProviderIds;
    this.#now = options.now ?? (() => Date.now());
    const longWindowMs = options.longWindowMs ?? OAUTH_ALERT_LONG_WINDOW_MS;
    const probeWindowMs = options.probeWindowMs ?? OAUTH_ALERT_PROBE_WINDOW_MS;
    const maxRetained =
      options.maxRetainedTimestamps ?? OAUTH_ALERT_MAX_RETAINED_TIMESTAMPS;
    this.#callbackProbeThreshold =
      options.callbackProbeThreshold ?? OAUTH_CALLBACK_PROBE_SPIKE_THRESHOLD;
    this.#authRejectionThreshold =
      options.authRejectionThreshold ?? OAUTH_AUTH_REJECTION_SPIKE_THRESHOLD;

    this.#unauthorizedWindow = new BoundedEventWindow(
      longWindowMs,
      maxRetained,
    );
    this.#callbackProbeWindow = new BoundedEventWindow(
      probeWindowMs,
      maxRetained,
    );
    this.#authRejectionWindow = new BoundedEventWindow(
      probeWindowMs,
      maxRetained,
    );
    this.#providerErrorWindow = new BoundedEventWindow(
      longWindowMs,
      maxRetained,
    );
    this.#sessionEvictedWindow = new BoundedEventWindow(
      longWindowMs,
      maxRetained,
    );
  }

  #filterProviderId(providerId: string | undefined): string | undefined {
    if (!providerId) return undefined;
    if (this.#knownProviderIds && !this.#knownProviderIds.has(providerId)) {
      return undefined;
    }
    return providerId;
  }

  recordUnauthorizedAttempt(providerId?: string): void {
    this.#unauthorizedWindow.record(
      this.#now(),
      this.#filterProviderId(providerId),
    );
  }

  recordCallbackProbe(): void {
    this.#callbackProbeWindow.record(this.#now());
  }

  recordAuthRejection(): number {
    return this.#authRejectionWindow.record(this.#now());
  }

  recordProviderError(providerId?: string): void {
    this.#providerErrorWindow.record(
      this.#now(),
      this.#filterProviderId(providerId),
    );
  }

  recordSessionEvicted(providerId?: string): void {
    this.#sessionEvictedWindow.record(
      this.#now(),
      this.#filterProviderId(providerId),
    );
  }

  acknowledge(code?: OAuthAlertCode): {
    acknowledgedAt: number;
    alerts: OAuthSecurityAlertsSnapshot;
  } {
    const now = this.#now();
    const targets: readonly OAuthAlertCode[] =
      code !== undefined ? [code] : OAUTH_ALERT_CODES;
    for (const target of targets) {
      switch (target) {
        case 'oauth_unauthorized_attempt':
          this.#unauthorizedWindow.clear();
          break;
        case 'oauth_probe_spike':
          this.#callbackProbeWindow.clear();
          this.#authRejectionWindow.clear();
          break;
        case 'oauth_provider_error':
          this.#providerErrorWindow.clear();
          break;
        case 'oauth_session_evicted':
          this.#sessionEvictedWindow.clear();
          break;
        default: {
          const exhaustive: never = target;
          throw new Error(`Unhandled OAuth alert code: ${String(exhaustive)}`);
        }
      }
    }
    this.#lastAcknowledgedAt = now;
    return {
      acknowledgedAt: now,
      alerts: this.getSnapshot(now),
    };
  }

  getSnapshot(now = this.#now()): OAuthSecurityAlertsSnapshot {
    const alerts: OAuthSecurityAlertItem[] = [];

    const unauthorized = this.#unauthorizedWindow.snapshot(now);
    if (unauthorized.count > 0 && unauthorized.lastOccurredAt !== undefined) {
      const countText = formatCount(unauthorized.count, unauthorized.capped);
      alerts.push({
        code: 'oauth_unauthorized_attempt',
        severity: 'warning',
        count: unauthorized.count,
        ...(unauthorized.capped ? { capped: true } : {}),
        lastOccurredAt: unauthorized.lastOccurredAt,
        ...(unauthorized.providers.length > 0
          ? { providers: unauthorized.providers }
          : {}),
        message: `${countText} unauthorized OAuth sign-in attempt(s) blocked${formatProviderSuffix(unauthorized.providers)}. Check the daemon log for details.`,
      });
    }

    const callbackProbes = this.#callbackProbeWindow.snapshot(now);
    const authRejections = this.#authRejectionWindow.snapshot(now);
    const callbackTriggered =
      callbackProbes.count >= this.#callbackProbeThreshold;
    const authTriggered = authRejections.count >= this.#authRejectionThreshold;
    if (callbackTriggered || authTriggered) {
      const parts: string[] = [];
      if (callbackTriggered) {
        parts.push(
          `${formatCount(callbackProbes.count, callbackProbes.capped)} invalid OAuth callback/provider probe(s)`,
        );
      }
      if (authTriggered) {
        parts.push(
          `${formatCount(authRejections.count, authRejections.capped)} rejected primary auth request(s)`,
        );
      }
      const lastOccurredAt = Math.max(
        callbackTriggered ? (callbackProbes.lastOccurredAt ?? 0) : 0,
        authTriggered ? (authRejections.lastOccurredAt ?? 0) : 0,
      );
      const totalCount =
        (callbackTriggered ? callbackProbes.count : 0) +
        (authTriggered ? authRejections.count : 0);
      const anyCapped =
        (callbackTriggered && callbackProbes.capped) ||
        (authTriggered && authRejections.capped);
      alerts.push({
        code: 'oauth_probe_spike',
        severity: 'warning',
        count: totalCount,
        ...(anyCapped ? { capped: true } : {}),
        lastOccurredAt,
        message: `Detected OAuth/auth probe spike in the last 15m (${parts.join(', ')}). Check the daemon log for details.`,
      });
    }

    const providerErrors = this.#providerErrorWindow.snapshot(now);
    if (
      providerErrors.count > 0 &&
      providerErrors.lastOccurredAt !== undefined
    ) {
      const countText = formatCount(
        providerErrors.count,
        providerErrors.capped,
      );
      alerts.push({
        code: 'oauth_provider_error',
        severity: 'warning',
        count: providerErrors.count,
        ...(providerErrors.capped ? { capped: true } : {}),
        lastOccurredAt: providerErrors.lastOccurredAt,
        ...(providerErrors.providers.length > 0
          ? { providers: providerErrors.providers }
          : {}),
        message: `${countText} upstream OAuth provider error(s) occurred${formatProviderSuffix(providerErrors.providers)}. Check the daemon log for details.`,
      });
    }

    const evicted = this.#sessionEvictedWindow.snapshot(now);
    if (evicted.count > 0 && evicted.lastOccurredAt !== undefined) {
      const countText = formatCount(evicted.count, evicted.capped);
      alerts.push({
        code: 'oauth_session_evicted',
        severity: 'warning',
        count: evicted.count,
        ...(evicted.capped ? { capped: true } : {}),
        lastOccurredAt: evicted.lastOccurredAt,
        ...(evicted.providers.length > 0
          ? { providers: evicted.providers }
          : {}),
        message: `${countText} OAuth session anomaly event(s) (capacity eviction or disconnect error)${formatProviderSuffix(evicted.providers)}. Check the daemon log for details.`,
      });
    }

    return {
      alerts,
      acknowledgedAt: this.#lastAcknowledgedAt,
    };
  }

  toDaemonIssues(
    now = this.#now(),
  ): Array<{ code: OAuthAlertCode; severity: 'warning'; message: string }> {
    return this.getSnapshot(now).alerts.map((alert) => ({
      code: alert.code,
      severity: alert.severity,
      message: alert.message,
    }));
  }
}
