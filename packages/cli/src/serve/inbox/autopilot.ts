/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
  INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
  INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
  INBOX_AUTOPILOT_MAX_INTERVAL_MS,
  INBOX_AUTOPILOT_MAX_MAX_ACTIONS_PER_TICK,
  INBOX_AUTOPILOT_MAX_SETTLE_MS,
  INBOX_AUTOPILOT_MIN_INTERVAL_MS,
  INBOX_AUTOPILOT_MIN_MAX_ACTIONS_PER_TICK,
  INBOX_AUTOPILOT_MIN_SETTLE_MS,
} from '@qwen-code/settings/config/serve-inbox-autopilot-schema.js';
import {
  clusterInboxEvents,
  dedupeInboxEvents,
  type InboxSessionEvidence,
} from './cluster.js';
import {
  InboxExecutionError,
  type InboxActionCandidate,
  type InboxActionExecutor,
  type InboxAuditEntry,
} from './executor.js';
import { computeActionId } from './plan.js';
import type { TriageEvent } from './triage.js';

export interface InboxAutopilotConfig {
  enabled: boolean;
  intervalMs: number;
  settleMs: number;
  maxActionsPerTick: number;
}

export interface InboxAutopilotStatus {
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  settleMs: number;
  maxActionsPerTick: number;
  lastTickAt?: number;
  nextTickAt?: number;
  autoArchivedCount: number;
  lastError?: string;
}

export type InboxAutopilotInspector = (target: {
  workspaceId: string;
  sessionId: string;
  signal: AbortSignal;
}) => Promise<InboxSessionEvidence | undefined>;

export interface InboxAutopilotDeps {
  getConfig: () => Partial<InboxAutopilotConfig> | undefined;
  persistEnabled?: (enabled: boolean) => Promise<void>;
  events: () => readonly TriageEvent[];
  trustedWorkspaceIds: () => ReadonlySet<string>;
  inspect?: InboxAutopilotInspector;
  /** Optional per-tick inspector factory so workspace session caches stay scoped to one tick. */
  createInspector?: (events: readonly TriageEvent[]) => InboxAutopilotInspector;
  executor: InboxActionExecutor;
  isClosing?: () => boolean;
  now?: () => number;
  onLog?: (message: string) => void;
}

export interface InboxAutopilotHandle {
  start(): void;
  stop(): Promise<void>;
  status(): InboxAutopilotStatus;
  setEnabled(enabled: boolean): Promise<InboxAutopilotStatus>;
  runTick(): Promise<InboxAuditEntry[]>;
}

function clampInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

export function resolveInboxAutopilotConfig(
  raw: Partial<InboxAutopilotConfig> | undefined,
): InboxAutopilotConfig {
  return {
    enabled: raw?.enabled === true,
    intervalMs: clampInt(
      raw?.intervalMs,
      INBOX_AUTOPILOT_DEFAULT_INTERVAL_MS,
      INBOX_AUTOPILOT_MIN_INTERVAL_MS,
      INBOX_AUTOPILOT_MAX_INTERVAL_MS,
    ),
    settleMs: clampInt(
      raw?.settleMs,
      INBOX_AUTOPILOT_DEFAULT_SETTLE_MS,
      INBOX_AUTOPILOT_MIN_SETTLE_MS,
      INBOX_AUTOPILOT_MAX_SETTLE_MS,
    ),
    maxActionsPerTick: clampInt(
      raw?.maxActionsPerTick,
      INBOX_AUTOPILOT_DEFAULT_MAX_ACTIONS_PER_TICK,
      INBOX_AUTOPILOT_MIN_MAX_ACTIONS_PER_TICK,
      INBOX_AUTOPILOT_MAX_MAX_ACTIONS_PER_TICK,
    ),
  };
}

export function createInboxAutopilot(
  deps: InboxAutopilotDeps,
): InboxAutopilotHandle {
  const now = deps.now ?? Date.now;
  let stopped = false;
  let started = false;
  let lastObservedConfigEnabled = resolveInboxAutopilotConfig(
    deps.getConfig(),
  ).enabled;
  let enabledOverride: boolean | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextTickAt: number | undefined;
  let lastTickAt: number | undefined;
  let lastError: string | undefined;
  let inFlight: Promise<InboxAuditEntry[]> | undefined;
  let inFlightController: AbortController | undefined;
  let toggleChain: Promise<void> = Promise.resolve();

  function countActiveAutoArchives(): number {
    return deps.executor
      .listAudit()
      .filter(
        (entry) =>
          entry.source === 'autopilot' &&
          entry.kind === 'archive_session' &&
          entry.status === 'succeeded',
      ).length;
  }

  function currentConfig(): InboxAutopilotConfig {
    const resolved = resolveInboxAutopilotConfig(deps.getConfig());
    if (resolved.enabled !== lastObservedConfigEnabled) {
      lastObservedConfigEnabled = resolved.enabled;
      enabledOverride = undefined;
    }
    return enabledOverride !== undefined
      ? { ...resolved, enabled: enabledOverride }
      : resolved;
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    nextTickAt = undefined;
  }

  function scheduleNext(intervalMs: number): void {
    clearTimer();
    if (stopped || !started || deps.isClosing?.()) return;
    const cfg = currentConfig();
    if (!cfg.enabled) return;
    nextTickAt = now() + intervalMs;
    timer = setTimeout(() => {
      timer = undefined;
      nextTickAt = undefined;
      void runTick();
    }, intervalMs);
    timer.unref?.();
  }

  async function executeTick(): Promise<InboxAuditEntry[]> {
    const cfg = currentConfig();
    if (stopped || !cfg.enabled || deps.isClosing?.()) return [];
    const controller = new AbortController();
    inFlightController = controller;
    const tickNow = now();
    lastError = undefined;
    try {
      const trusted = deps.trustedWorkspaceIds();
      const events = dedupeInboxEvents(deps.events());
      const prefiltered = events.filter((event) => {
        if (event.kind !== 'pr_merged_cleanup') return false;
        if (!event.workspaceId || !event.sessionId) return false;
        if (!trusted.has(event.workspaceId)) return false;
        if (tickNow - event.occurredAt < cfg.settleMs) return false;
        if (
          deps.executor.isAutopilotSuppressed({
            workspaceId: event.workspaceId,
            sessionId: event.sessionId,
            eventId: event.id,
            eventVersion: event.version,
          })
        ) {
          return false;
        }
        return true;
      });
      if (prefiltered.length === 0) {
        lastTickAt = now();
        return [];
      }

      const inspect = deps.createInspector
        ? deps.createInspector(events)
        : deps.inspect;
      if (!inspect) {
        lastTickAt = now();
        return [];
      }
      const evidenceByTarget = new Map<
        string,
        InboxSessionEvidence | undefined
      >();
      const evidenceByEventId = new Map<string, InboxSessionEvidence>();
      for (const event of prefiltered) {
        if (controller.signal.aborted || stopped || deps.isClosing?.()) {
          return [];
        }
        const workspaceId = event.workspaceId!;
        const sessionId = event.sessionId!;
        const targetKey = `${workspaceId}\0${sessionId}`;
        if (!evidenceByTarget.has(targetKey)) {
          try {
            const ev = await inspect({
              workspaceId,
              sessionId,
              signal: controller.signal,
            });
            evidenceByTarget.set(targetKey, ev);
          } catch {
            if (controller.signal.aborted) return [];
            evidenceByTarget.set(targetKey, undefined);
          }
        }
        const ev = evidenceByTarget.get(targetKey);
        if (ev) evidenceByEventId.set(event.id, ev);
      }

      if (controller.signal.aborted || stopped || deps.isClosing?.()) {
        return [];
      }

      const clustered = clusterInboxEvents(prefiltered, evidenceByEventId);
      const seenTargets = new Set<string>();
      const candidates: InboxActionCandidate[] = [];
      const issuedAt = now();
      for (const event of clustered.autoCleanEvents) {
        if (!event.workspaceId || !event.sessionId) continue;
        if (!trusted.has(event.workspaceId)) continue;
        const targetKey = `${event.workspaceId}\0${event.sessionId}`;
        if (seenTargets.has(targetKey)) continue;
        seenTargets.add(targetKey);
        const actionId = computeActionId({
          kind: 'archive_session',
          workspaceId: event.workspaceId,
          sessionId: event.sessionId,
          eventId: event.id,
          eventVersion: event.version,
        });
        candidates.push({
          actionId,
          kind: 'archive_session',
          workspaceId: event.workspaceId,
          sessionId: event.sessionId,
          eventId: event.id,
          eventVersion: event.version,
          source: 'autopilot',
          title: 'Auto-archive merged session',
          reason:
            'Merged pull request with idle session and no active worktree',
          issuedAt,
        });
        if (candidates.length >= cfg.maxActionsPerTick) break;
      }

      if (candidates.length === 0) {
        lastTickAt = now();
        return [];
      }

      if (controller.signal.aborted || stopped || deps.isClosing?.()) {
        return [];
      }

      deps.executor.registerCandidates(candidates);
      const results = await deps.executor.execute({
        actionIds: candidates.map((c) => c.actionId),
        confirmed: true,
      });
      const succeeded = results.filter((r) => r.status === 'succeeded').length;
      if (succeeded > 0) {
        deps.onLog?.(
          `Event Inbox Autopilot auto-archived ${succeeded} merged session(s)`,
        );
      }
      lastTickAt = now();
      return results;
    } catch (err) {
      if (!controller.signal.aborted) {
        lastError = 'Autopilot tick failed';
        lastTickAt = now();
        const reason =
          err instanceof Error && err.name ? err.name : 'UnknownError';
        deps.onLog?.(`Event Inbox Autopilot tick failed (${reason})`);
      }
      return [];
    } finally {
      if (inFlightController === controller) {
        inFlightController = undefined;
      }
      if (!stopped && started && currentConfig().enabled) {
        scheduleNext(currentConfig().intervalMs);
      }
    }
  }

  function runTick(): Promise<InboxAuditEntry[]> {
    if (inFlight) return inFlight;
    if (stopped || !currentConfig().enabled || deps.isClosing?.()) {
      return Promise.resolve([]);
    }
    const p = executeTick().finally(() => {
      if (inFlight === p) inFlight = undefined;
    });
    inFlight = p;
    return p;
  }

  function status(): InboxAutopilotStatus {
    const cfg = currentConfig();
    return {
      enabled: cfg.enabled,
      running: inFlight !== undefined,
      intervalMs: cfg.intervalMs,
      settleMs: cfg.settleMs,
      maxActionsPerTick: cfg.maxActionsPerTick,
      ...(lastTickAt !== undefined ? { lastTickAt } : {}),
      ...(nextTickAt !== undefined ? { nextTickAt } : {}),
      autoArchivedCount: countActiveAutoArchives(),
      ...(lastError !== undefined ? { lastError } : {}),
    };
  }

  return {
    start() {
      if (stopped || started) return;
      started = true;
      const cfg = currentConfig();
      if (cfg.enabled) {
        scheduleNext(cfg.intervalMs);
      }
    },

    async stop(): Promise<void> {
      stopped = true;
      clearTimer();
      inFlightController?.abort();
      if (inFlight) {
        await inFlight.catch(() => undefined);
      }
    },

    status,

    async setEnabled(enabled: boolean): Promise<InboxAutopilotStatus> {
      const result = toggleChain.then(async () => {
        if (stopped) {
          throw new InboxExecutionError('Inbox autopilot is stopped', 503);
        }
        if (!deps.persistEnabled) {
          throw new InboxExecutionError(
            'Inbox autopilot persistence is unavailable',
            503,
          );
        }
        await deps.persistEnabled(enabled);
        lastObservedConfigEnabled = resolveInboxAutopilotConfig(
          deps.getConfig(),
        ).enabled;
        enabledOverride = enabled;
        lastError = undefined;
        if (enabled) {
          if (started && !inFlight) {
            scheduleNext(currentConfig().intervalMs);
          }
        } else {
          clearTimer();
          inFlightController?.abort();
        }
        return status();
      });
      toggleChain = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },

    runTick,
  };
}
