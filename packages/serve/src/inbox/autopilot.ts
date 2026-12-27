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
  /** Optional boot-time snapshot reused by start() so daemon startup avoids extra disk reads. */
  initialConfig?: Partial<InboxAutopilotConfig> | undefined;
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

const AUTOPILOT_BENIGN_SIBLING_KINDS = new Set([
  'pr_merged_cleanup',
  'turn_completed',
  'sub_session_completed',
  'session_idle_resident',
]);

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

function collectAutopilotBlockedTargets(
  events: readonly TriageEvent[],
  tickNow: number,
  settleMs: number,
): Set<string> {
  const blocked = new Set<string>();
  for (const event of events) {
    if (!event.workspaceId || !event.sessionId) continue;
    if (
      !AUTOPILOT_BENIGN_SIBLING_KINDS.has(event.kind) ||
      tickNow - event.occurredAt < settleMs
    ) {
      blocked.add(`${event.workspaceId}\0${event.sessionId}`);
    }
  }
  return blocked;
}

export function createInboxAutopilotTargetValidator(deps: {
  events: () => readonly TriageEvent[];
  trustedWorkspaceIds: () => ReadonlySet<string>;
  inspect: InboxAutopilotInspector;
  now: () => number;
  /** Live effective autopilot config; read once at entry for enabled+settleMs and once post-inspect for enabled. */
  getConfig?: () => Partial<InboxAutopilotConfig> | undefined;
  settleMs?: () => number;
  /** Live effective enabled state; external settings disables fail closed mid-revalidation. */
  isEnabled?: () => boolean;
}): (
  target: {
    workspaceId: string;
    sessionId: string;
    eventId: string;
    eventVersion: string;
  },
  signal?: AbortSignal,
) => Promise<boolean> {
  return async (target, signal) => {
    try {
      if (signal?.aborted) return false;
      if (!deps.trustedWorkspaceIds().has(target.workspaceId)) return false;
      let settleMs: number;
      if (deps.getConfig) {
        const entryConfig = resolveInboxAutopilotConfig(deps.getConfig());
        if (!entryConfig.enabled) return false;
        settleMs = entryConfig.settleMs;
      } else {
        if (deps.isEnabled && deps.isEnabled() !== true) return false;
        settleMs = deps.settleMs
          ? deps.settleMs()
          : INBOX_AUTOPILOT_DEFAULT_SETTLE_MS;
      }
      const checkFreshEvents = () => {
        const events = dedupeInboxEvents(deps.events());
        const blocked = collectAutopilotBlockedTargets(
          events,
          deps.now(),
          settleMs,
        );
        if (blocked.has(`${target.workspaceId}\0${target.sessionId}`)) {
          return undefined;
        }
        const matched = events.find((event) => event.id === target.eventId);
        if (
          !matched ||
          matched.version !== target.eventVersion ||
          matched.kind !== 'pr_merged_cleanup' ||
          matched.workspaceId !== target.workspaceId ||
          matched.sessionId !== target.sessionId
        ) {
          return undefined;
        }
        return matched;
      };
      if (!checkFreshEvents()) return false;
      const evidence = await deps.inspect({
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        signal: signal ?? new AbortController().signal,
      });
      if (!evidence || signal?.aborted) {
        return false;
      }
      const postEnabled = deps.getConfig
        ? resolveInboxAutopilotConfig(deps.getConfig()).enabled
        : deps.isEnabled
          ? deps.isEnabled() === true
          : true;
      if (!postEnabled) {
        return false;
      }
      const postMatched = checkFreshEvents();
      if (!postMatched) return false;
      const clustered = clusterInboxEvents(
        [postMatched],
        new Map([[postMatched.id, evidence]]),
      );
      return clustered.autoCleanEvents.some(
        (event) =>
          event.id === target.eventId && event.version === target.eventVersion,
      );
    } catch {
      return false;
    }
  };
}

export function createInboxAutopilot(
  deps: InboxAutopilotDeps,
): InboxAutopilotHandle {
  const now = deps.now ?? Date.now;
  let stopped = false;
  let started = false;
  let bootSnapshotPending = Object.prototype.hasOwnProperty.call(
    deps,
    'initialConfig',
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextTickAt: number | undefined;
  let lastTickAt: number | undefined;
  let lastError: string | undefined;
  let inFlight: Promise<InboxAuditEntry[]> | undefined;
  let inFlightController: AbortController | undefined;
  let toggleChain: Promise<void> = Promise.resolve();
  const failureBackoff = new Map<
    string,
    { failures: number; retryAfter: number }
  >();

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

  function readRawConfig(): Partial<InboxAutopilotConfig> | undefined {
    if (bootSnapshotPending) {
      bootSnapshotPending = false;
      return deps.initialConfig;
    }
    try {
      return deps.getConfig();
    } catch {
      return undefined;
    }
  }

  function currentConfig(): InboxAutopilotConfig {
    return resolveInboxAutopilotConfig(readRawConfig());
  }

  function pruneInvalidBackoffs(presentTargets: ReadonlySet<string>): void {
    for (const key of failureBackoff.keys()) {
      if (!presentTargets.has(key)) {
        failureBackoff.delete(key);
      }
    }
  }

  function recordTickOutcomes(
    candidates: readonly InboxActionCandidate[],
    results: readonly InboxAuditEntry[],
    tickNow: number,
    cfg: InboxAutopilotConfig,
  ): void {
    const byActionId = new Map(
      candidates.map((candidate) => [candidate.actionId, candidate]),
    );
    for (const result of results) {
      const candidate = byActionId.get(result.actionId);
      if (!candidate) continue;
      const key = `${candidate.workspaceId}\0${candidate.sessionId}`;
      if (result.status === 'failed') {
        const failures = Math.min(
          (failureBackoff.get(key)?.failures ?? 0) + 1,
          10,
        );
        failureBackoff.set(key, {
          failures,
          retryAfter: tickNow + cfg.intervalMs * (failures + 1),
        });
        if (failureBackoff.size > 500) {
          const oldest = failureBackoff.keys().next().value;
          if (oldest !== undefined) failureBackoff.delete(oldest);
        }
      } else {
        failureBackoff.delete(key);
      }
    }
  }

  function clearTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    nextTickAt = undefined;
  }

  function scheduleNext(cfg: InboxAutopilotConfig): void {
    clearTimer();
    if (stopped || !started || deps.isClosing?.()) return;
    nextTickAt = now() + cfg.intervalMs;
    timer = setTimeout(() => {
      timer = undefined;
      nextTickAt = undefined;
      if (stopped || !started || deps.isClosing?.()) return;
      void runTick();
    }, cfg.intervalMs);
    timer.unref?.();
  }

  async function executeTick(
    cfg: InboxAutopilotConfig,
  ): Promise<InboxAuditEntry[]> {
    if (stopped || !cfg.enabled || deps.isClosing?.()) return [];
    const controller = new AbortController();
    inFlightController = controller;
    const tickNow = now();
    lastError = undefined;
    try {
      const trusted = deps.trustedWorkspaceIds();
      const events = dedupeInboxEvents(deps.events());
      const blockedTargets = collectAutopilotBlockedTargets(
        events,
        tickNow,
        cfg.settleMs,
      );

      const presentTargets = new Set<string>();
      for (const event of events) {
        if (event.kind !== 'pr_merged_cleanup') continue;
        if (!event.workspaceId || !event.sessionId) continue;
        if (!trusted.has(event.workspaceId)) continue;
        presentTargets.add(`${event.workspaceId}\0${event.sessionId}`);
      }
      pruneInvalidBackoffs(presentTargets);

      const eventsByTarget = new Map<string, TriageEvent[]>();
      for (const event of events) {
        if (event.kind !== 'pr_merged_cleanup') continue;
        if (!event.workspaceId || !event.sessionId) continue;
        if (!trusted.has(event.workspaceId)) continue;
        const targetKey = `${event.workspaceId}\0${event.sessionId}`;
        if (blockedTargets.has(targetKey)) continue;
        const backoff = failureBackoff.get(targetKey);
        if (backoff && tickNow < backoff.retryAfter) continue;
        if (
          deps.executor.isAutopilotSuppressed({
            workspaceId: event.workspaceId,
            sessionId: event.sessionId,
            eventId: event.id,
            eventVersion: event.version,
          })
        ) {
          continue;
        }
        const bucket = eventsByTarget.get(targetKey);
        if (bucket) bucket.push(event);
        else eventsByTarget.set(targetKey, [event]);
      }
      if (eventsByTarget.size === 0) {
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

      const candidates: InboxActionCandidate[] = [];
      for (const targetEvents of eventsByTarget.values()) {
        if (controller.signal.aborted || stopped || deps.isClosing?.()) {
          return [];
        }
        const first = targetEvents[0]!;
        const workspaceId = first.workspaceId!;
        const sessionId = first.sessionId!;
        let ev: InboxSessionEvidence | undefined;
        try {
          ev = await inspect({
            workspaceId,
            sessionId,
            signal: controller.signal,
          });
        } catch {
          if (controller.signal.aborted) return [];
          ev = undefined;
        }
        if (controller.signal.aborted || stopped || deps.isClosing?.()) {
          return [];
        }
        if (!ev) continue;

        const evidenceByEventId = new Map<string, InboxSessionEvidence>();
        for (const event of targetEvents) {
          evidenceByEventId.set(event.id, ev);
        }
        const clustered = clusterInboxEvents(targetEvents, evidenceByEventId);
        const eligible = clustered.autoCleanEvents.find(
          (event) =>
            event.workspaceId === workspaceId &&
            event.sessionId === sessionId &&
            trusted.has(workspaceId) &&
            !deps.executor.isAutopilotSuppressed({
              workspaceId,
              sessionId,
              eventId: event.id,
              eventVersion: event.version,
            }),
        );
        if (!eligible) continue;

        const actionId = `auto:${computeActionId({
          kind: 'archive_session',
          workspaceId,
          sessionId,
          eventId: eligible.id,
          eventVersion: eligible.version,
        })}`;
        const prRef = /#(\d+)/.exec(eligible.summary ?? '')?.[1];
        candidates.push({
          actionId,
          kind: 'archive_session',
          workspaceId,
          sessionId,
          eventId: eligible.id,
          eventVersion: eligible.version,
          source: 'autopilot',
          title: prRef
            ? `Auto-archive merged session (#${prRef})`
            : 'Auto-archive merged session',
          reason:
            'Merged pull request with idle session and no active worktree',
          issuedAt: now(),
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
        signal: controller.signal,
      });
      recordTickOutcomes(candidates, results, now(), cfg);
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
    }
  }

  function runTick(): Promise<InboxAuditEntry[]> {
    if (inFlight) return inFlight;
    if (stopped || deps.isClosing?.()) {
      return Promise.resolve([]);
    }
    const cfg = currentConfig();
    if (!cfg.enabled) {
      if (started && timer === undefined) {
        scheduleNext(cfg);
      }
      return Promise.resolve([]);
    }
    let settled = false;
    const p = executeTick(cfg).finally(() => {
      settled = true;
      if (inFlight === p) inFlight = undefined;
      if (!stopped && started && timer === undefined) {
        scheduleNext(currentConfig());
      }
    });
    if (!settled) {
      inFlight = p;
    }
    return p;
  }

  function status(): InboxAutopilotStatus {
    const cfg = currentConfig();
    if (
      started &&
      !stopped &&
      !deps.isClosing?.() &&
      timer === undefined &&
      inFlight === undefined
    ) {
      scheduleNext(cfg);
    }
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
      scheduleNext(currentConfig());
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
        bootSnapshotPending = false;
        let raw: Partial<InboxAutopilotConfig> | undefined;
        let readable = true;
        try {
          raw = deps.getConfig();
        } catch {
          readable = false;
        }
        const fresh = resolveInboxAutopilotConfig(raw);
        if (!readable || fresh.enabled !== enabled) {
          throw new InboxExecutionError(
            enabled
              ? 'Inbox autopilot preference was saved, but it is currently restricted by higher-priority settings and did not take effect'
              : 'Inbox autopilot disable preference was saved, but higher-priority settings still enforce it and it did not take effect',
            409,
          );
        }
        lastError = undefined;
        if (!enabled) {
          inFlightController?.abort();
        }
        if (started && timer === undefined && inFlight === undefined) {
          scheduleNext(fresh);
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
