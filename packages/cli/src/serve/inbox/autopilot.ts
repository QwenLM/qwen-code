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
  let lastObservedConfigEnabled: boolean | undefined;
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
    const resolved = resolveInboxAutopilotConfig(readRawConfig());
    if (
      lastObservedConfigEnabled !== undefined &&
      resolved.enabled !== lastObservedConfigEnabled
    ) {
      enabledOverride = undefined;
    }
    lastObservedConfigEnabled = resolved.enabled;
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

  function scheduleNext(cfg: InboxAutopilotConfig): void {
    clearTimer();
    if (stopped || !started || deps.isClosing?.() || !cfg.enabled) return;
    nextTickAt = now() + cfg.intervalMs;
    timer = setTimeout(() => {
      timer = undefined;
      nextTickAt = undefined;
      void runTick();
    }, cfg.intervalMs);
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
      const blockedTargets = new Set<string>();
      for (const event of events) {
        if (!event.workspaceId || !event.sessionId) continue;
        if (
          !AUTOPILOT_BENIGN_SIBLING_KINDS.has(event.kind) ||
          tickNow - event.occurredAt < cfg.settleMs
        ) {
          blockedTargets.add(`${event.workspaceId}\0${event.sessionId}`);
        }
      }

      const eventsByTarget = new Map<string, TriageEvent[]>();
      for (const event of events) {
        if (event.kind !== 'pr_merged_cleanup') continue;
        if (!event.workspaceId || !event.sessionId) continue;
        if (!trusted.has(event.workspaceId)) continue;
        const targetKey = `${event.workspaceId}\0${event.sessionId}`;
        if (blockedTargets.has(targetKey)) continue;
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
        candidates.push({
          actionId,
          kind: 'archive_session',
          workspaceId,
          sessionId,
          eventId: eligible.id,
          eventVersion: eligible.version,
          source: 'autopilot',
          title: 'Auto-archive merged session',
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
    }
  }

  function runTick(): Promise<InboxAuditEntry[]> {
    if (inFlight) return inFlight;
    if (stopped || !currentConfig().enabled || deps.isClosing?.()) {
      return Promise.resolve([]);
    }
    let settled = false;
    const p = executeTick().finally(() => {
      settled = true;
      if (inFlight === p) inFlight = undefined;
      if (!stopped && started && timer === undefined) {
        const nextCfg = currentConfig();
        if (nextCfg.enabled) {
          scheduleNext(nextCfg);
        }
      }
    });
    if (!settled) {
      inFlight = p;
    }
    return p;
  }

  function status(): InboxAutopilotStatus {
    const cfg = currentConfig();
    if (started && !stopped && !deps.isClosing?.()) {
      if (cfg.enabled && timer === undefined && inFlight === undefined) {
        scheduleNext(cfg);
      } else if (!cfg.enabled && timer !== undefined) {
        clearTimer();
      }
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
      const cfg = currentConfig();
      if (cfg.enabled) {
        scheduleNext(cfg);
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
        bootSnapshotPending = false;
        const fresh = resolveInboxAutopilotConfig(readRawConfig());
        lastObservedConfigEnabled = fresh.enabled;
        enabledOverride = enabled;
        lastError = undefined;
        if (enabled) {
          if (started && !inFlight) {
            scheduleNext({ ...fresh, enabled: true });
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
