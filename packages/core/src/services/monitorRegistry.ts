/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview MonitorRegistry — tracks long-running monitor processes.
 *
 * When the Monitor tool is called, a background process is spawned whose stdout
 * lines are pushed back to the agent as event notifications. This registry
 * manages the lifecycle of each monitor entry: running → completed/failed/cancelled.
 *
 * Follows the same structural pattern as BackgroundTaskRegistry (background-tasks.ts)
 * so the two can be unified into a single registry when #3488 lands.
 */

import * as path from 'node:path';
import { sanitizeFilenameComponent } from '../agents/agent-transcript.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import {
  promptIdContext,
  todoWorkChainContext,
} from '../utils/promptIdContext.js';
import {
  stripDisplayControlChars,
  truncateNotificationLabel,
} from '../utils/terminalSafe.js';
import { escapeXml } from '../utils/xml.js';
import type { TaskBase, TaskRegistration } from '../agents/tasks/types.js';

const debugLogger = createDebugLogger('MONITOR_REGISTRY');

const EVENT_LINE_TRUNCATE = 2000;
export const MAX_CONCURRENT_MONITORS = 16;
export const MAX_RETAINED_TERMINAL_MONITORS = 128;
export const MAX_RECENT_MONITOR_EVENTS = 50;
export const MAX_RECENT_MONITOR_EVENT_LINE_CHARS = 500;
export const MAX_RECENT_MONITOR_EVENTS_BYTES = 8 * 1024;

export interface MonitorRecentEvent {
  at: number;
  line: string;
}

export type MonitorStatus = 'running' | 'completed' | 'failed' | 'cancelled';

/**
 * Resolves a per-monitor reserved output path.
 *
 * Today no writer is attached at this path — monitors deliver their
 * events through the parent's chat record via the notification callback.
 * The path is reserved on every `MonitorTask` so the `TaskBase` contract
 * ("every task has a path it would write to if it produces a primary
 * stream") holds, and so a future per-monitor file writer can land
 * without changing the type signature.
 */
export function getMonitorOutputPath(
  projectDir: string,
  sessionId: string,
  monitorId: string,
): string {
  return path.join(
    projectDir,
    'monitors',
    sanitizeFilenameComponent(sessionId),
    `monitor-${sanitizeFilenameComponent(monitorId)}.log`,
  );
}

/**
 * Monitor kind of `TaskState`. Tracks one long-running monitor process
 * whose stdout lines are pushed to the parent agent as event
 * notifications. `outputFile` is reserved on registration but no writer
 * is attached today — events stream into the parent's chat record.
 */
export interface MonitorTask extends TaskBase {
  /** Turn that registered this monitor. */
  sourceTurnId?: string;
  kind: 'monitor';
  /**
   * @deprecated Read `id` instead; kept as a synonym during the back-compat
   * window. Always equals `id`.
   */
  monitorId: string;
  command: string;
  cwd?: string;
  status: MonitorStatus;
  pid?: number;
  toolUseId?: string;
  ownerAgentId?: string;
  eventCount: number;
  lastEventTime: number;
  maxEvents: number;
  /** 0 means no idle timeout. */
  idleTimeoutMs: number;
  /** What produces the events when it is not a shell command. */
  source?: { type: 'mcp_events'; server: string; event: string };
  idleTimer?: ReturnType<typeof setTimeout>;
  droppedLines: number;
  recentEvents?: MonitorRecentEvent[];
  /** Exit code from the underlying process, when known. */
  exitCode?: number;
  /**
   * Reason for terminal status, when one exists. Mirrors
   * `ShellTask.error`. Populated for:
   *   - `failed` — spawn error (passed to `fail(monitorId, error)`).
   *   - `completed` via auto-stop — currently `'Max events reached'`
   *     from `emitEvent` and `'Idle timeout'` from the idle timer; any
   *     future auto-stop reason should populate this field too so the
   *     detail view stays a complete record of why the monitor stopped.
   * Not populated for `cancelled` (no semantic reason — the user / agent
   * just asked to stop) or for `completed` via natural process exit
   * (the `exitCode` field carries that signal instead).
   * Surfaced in the dialog's `MonitorDetailBody`.
   */
  error?: string;
}

/**
 * @deprecated Renamed to `MonitorTask`. Kept as a one-release type alias
 * for external SDK consumers; will be removed in the release after PR 2
 * lands.
 */
export type MonitorEntry = MonitorTask;

/**
 * Shape callers pass to {@link MonitorRegistry.register}; the registry
 * derives the shared `TaskBase` envelope (`id`, `kind`, `outputOffset`,
 * `notified`) from these. Callers are responsible for computing
 * `outputFile` via {@link getMonitorOutputPath} so the registry stays
 * decoupled from the project/session paths owned by `Config`.
 */
export type MonitorTaskRegistration = TaskRegistration<MonitorTask>;

export interface MonitorNotificationMeta {
  monitorId: string;
  status: MonitorStatus;
  eventCount: number;
  toolUseId?: string;
  ownerAgentId?: string;
  todoWorkChainId?: string;
  sourceTurnId?: string;
}

export type MonitorNotificationCallback = (
  displayText: string,
  modelText: string,
  meta: MonitorNotificationMeta,
) => void;

export type MonitorOwnerLifecycleCallback = () => void;

export type MonitorRegisterCallback = (entry: MonitorTask) => void;

/**
 * Fires on any change to the registry's contents that a snapshot
 * subscriber needs to observe — concretely: `register()` (nothing →
 * running), `settle()` (running → terminal: complete / fail / cancel /
 * emitEvent's auto-stop at maxEvents / idle timeout), and `reset()`
 * (mass clear, fired with no entry).
 *
 * Does NOT fire on `emitEvent` per se — per-event registry mutations
 * (eventCount / droppedLines) are deliberately excluded so the footer
 * pill and AppContainer don't churn under heavy event traffic. The
 * dialog's detail view re-resolves selected monitor entries from the
 * registry directly when it needs live counters.
 *
 * Symmetric with `BackgroundTaskRegistry.setStatusChangeCallback` and
 * `BackgroundShellRegistry.setStatusChangeCallback` so the same UI hook
 * can subscribe to all three registries.
 */
export type MonitorStatusChangeCallback = (entry?: MonitorTask) => void;

interface MonitorCancelOptions {
  notify?: boolean;
}

export class MonitorRegistry {
  private readonly monitors = new Map<string, MonitorTask>();
  private readonly agentNotificationCallbacks = new Map<
    string,
    MonitorNotificationCallback
  >();
  private readonly agentLifecycleCallbacks = new Map<
    string,
    MonitorOwnerLifecycleCallback
  >();
  private notificationCallback?: MonitorNotificationCallback;
  private registerCallback?: MonitorRegisterCallback;
  private statusChangeCallback?: MonitorStatusChangeCallback;

  register(registration: MonitorTaskRegistration): MonitorTask {
    if (this.getRunning().length >= MAX_CONCURRENT_MONITORS) {
      throw new Error(
        `Cannot start monitor: maximum concurrent monitors (${MAX_CONCURRENT_MONITORS}) reached. Stop an existing monitor first.`,
      );
    }
    // Mutate the registration in place to graduate it to a `MonitorTask`.
    // Returning the same reference lets the caller continue using the
    // variable for the post-register mutations (`status`, `droppedLines`,
    // …) the existing monitor.ts flow relies on; the registry stores this
    // exact reference, so external mutations remain observable through
    // `get()` / `getAll()`.
    const entry = registration as MonitorTask;
    entry.id = registration.monitorId;
    entry.kind = 'monitor';
    entry.outputOffset = 0;
    entry.notified = false;
    entry.recentEvents ??= [];
    entry.todoWorkChainId ??= todoWorkChainContext.getStore();
    entry.sourceTurnId ??=
      getInvocationContext()?.promptId ?? promptIdContext.getStore();
    this.monitors.set(entry.monitorId, entry);
    debugLogger.info(`Registered monitor: ${entry.monitorId}`);
    this.resetIdleTimer(entry);

    if (!entry.ownerAgentId && this.registerCallback) {
      try {
        this.registerCallback(entry);
      } catch (error) {
        debugLogger.error('Failed to emit register callback:', error);
      }
    }
    // Mirror BackgroundTaskRegistry / BackgroundShellRegistry: registration
    // is a status transition (nothing → running) so subscribers that only
    // care about "what's in the registry now" can subscribe to a single
    // callback and see new entries the same way they see status changes.
    this.fireStatusChange(entry);
    return entry;
  }

  /**
   * Push a stdout line as an event notification to the agent.
   * Increments eventCount, resets idle timer, auto-stops if maxEvents reached.
   * No-op if the monitor is no longer running.
   */
  emitEvent(monitorId: string, line: string): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    entry.eventCount++;
    const now = Date.now();
    entry.lastEventTime = now;
    this.resetIdleTimer(entry);

    const truncatedLine =
      line.length > EVENT_LINE_TRUNCATE
        ? line.slice(0, EVENT_LINE_TRUNCATE) + '...[truncated]'
        : line;

    const safeRecentLine = stripDisplayControlChars(line);
    const recentChars = Array.from(safeRecentLine);
    const boundedRecentLine =
      recentChars.length > MAX_RECENT_MONITOR_EVENT_LINE_CHARS
        ? `${recentChars.slice(0, MAX_RECENT_MONITOR_EVENT_LINE_CHARS - 1).join('')}…`
        : safeRecentLine;
    entry.recentEvents ??= [];
    entry.recentEvents.push({ at: now, line: boundedRecentLine });
    while (entry.recentEvents.length > MAX_RECENT_MONITOR_EVENTS) {
      entry.recentEvents.shift();
    }
    // Enforce aggregate UTF-8 byte budget alongside the event-count cap while
    // always keeping at least the newest event.
    let totalBytes = 0;
    for (const ev of entry.recentEvents) {
      totalBytes += Buffer.byteLength(ev.line, 'utf8');
    }
    while (
      entry.recentEvents.length > 1 &&
      totalBytes > MAX_RECENT_MONITOR_EVENTS_BYTES
    ) {
      const removed = entry.recentEvents.shift()!;
      totalBytes -= Buffer.byteLength(removed.line, 'utf8');
    }

    this.emitNotification(entry, truncatedLine);
    this.stopAtMaxEvents(entry);
  }

  /**
   * Sends an interim notification whose text the caller wrote. It counts
   * toward maxEvents like an event, and keeps no event line. Notices about
   * past output can opt out of recording activity.
   */
  emitNotice(
    monitorId: string,
    text: string,
    { recordActivity = true }: { recordActivity?: boolean } = {},
  ): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    entry.eventCount++;
    if (recordActivity) {
      entry.lastEventTime = Date.now();
      this.resetIdleTimer(entry);
    }
    this.emitNotification(entry, undefined, stripDisplayControlChars(text));
    this.stopAtMaxEvents(entry);
  }

  private stopAtMaxEvents(entry: MonitorTask): void {
    // Auto-stop if max events reached. Settle BEFORE aborting so that any
    // synchronous abort listener that flushes buffered output back through
    // `registry.emitEvent()` (see Monitor tool's flushPartialLineBuffers)
    // finds `entry.status !== 'running'` and short-circuits, instead of
    // incrementing `eventCount` past `maxEvents` and emitting a duplicate
    // terminal notification.
    if (entry.eventCount >= entry.maxEvents) {
      debugLogger.info(
        `Monitor ${entry.monitorId} reached max events (${entry.maxEvents}), stopping`,
      );
      // Persist the reason so the dialog's detail view can surface it
      // after the monitor terminates. The chat-history notification is
      // separate from the registry's persistent state, so reopening the
      // Background tasks dialog or running `/tasks` later won't surface
      // it on its own — the persisted `entry.error` is what those
      // surfaces actually read.
      entry.error = 'Max events reached';
      this.settle(entry, 'completed');
      entry.abortController.abort();
      this.emitTerminalNotification(entry, 'Max events reached');
    }
  }

  // No-op if not 'running' — guards against race with concurrent cancellation.
  complete(monitorId: string, exitCode: number | null): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    if (exitCode !== null) entry.exitCode = exitCode;
    this.settle(entry, 'completed');
    debugLogger.info(
      `Monitor completed: ${monitorId} (exit ${exitCode}, ${entry.eventCount} events)`,
    );
    this.emitTerminalNotification(
      entry,
      exitCode !== null ? `Exited with code ${exitCode}` : undefined,
    );
  }

  // No-op if not 'running' — guards against race with concurrent cancellation.
  fail(monitorId: string, error: string): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    entry.error = error;
    this.settle(entry, 'failed');
    debugLogger.info(`Monitor failed: ${monitorId}: ${error}`);
    this.emitTerminalNotification(entry, error);
  }

  /**
   * Cancel a running monitor. No-op if not 'running' — guards against a race
   * with concurrent cancellation.
   *
   * The two branches order `settle()` and `abort()` differently on purpose:
   *
   * - `notify: false` (silent cancel, e.g. owner-agent teardown): settle to
   *   `'cancelled'` *first*, then abort. The status transition is locked in
   *   before any abort-listener can run, so an abort-triggered `fail()` or
   *   `complete()` can't race in and overwrite the terminal status. `notified`
   *   is set first, so a status subscriber sees that no notice follows. The
   *   owner is woken via `dispatchOwnerLifecycleWake()` instead of the
   *   notification channel.
   *
   * - Default (user-visible cancel): abort *first*, then re-check `status`.
   *   This lets a naturally-completing operation settle itself through its
   *   own terminal path (so the user sees `completed`/`failed` rather than
   *   a forced `cancelled` when the abort arrives at the finish line). Only
   *   if `status` is still `'running'` after abort do we force `'cancelled'`
   *   and emit the terminal notification.
   */
  cancel(monitorId: string, options: MonitorCancelOptions = {}): void {
    const entry = this.monitors.get(monitorId);
    if (!entry || entry.status !== 'running') return;

    if (options.notify === false) {
      entry.notified = true;
      this.settle(entry, 'cancelled');
      debugLogger.info(`Monitor cancelled: ${monitorId}`);
      entry.abortController.abort();
      this.dispatchOwnerLifecycleWake(entry);
      return;
    }

    entry.abortController.abort();
    if (entry.status !== 'running') return;
    this.settle(entry, 'cancelled');
    debugLogger.info(`Monitor cancelled: ${monitorId}`);
    this.emitTerminalNotification(entry);
  }

  get(monitorId: string): MonitorTask | undefined {
    return this.monitors.get(monitorId);
  }

  getAll(): MonitorTask[] {
    return Array.from(this.monitors.values());
  }

  getRunning(): MonitorTask[] {
    return Array.from(this.monitors.values()).filter(
      (e) => e.status === 'running',
    );
  }

  hasRunningForOwner(ownerAgentId: string): boolean {
    for (const entry of this.monitors.values()) {
      if (entry.ownerAgentId === ownerAgentId && entry.status === 'running') {
        return true;
      }
    }
    return false;
  }

  setNotificationCallback(cb: MonitorNotificationCallback | undefined): void {
    this.notificationCallback = cb;
  }

  setAgentNotificationCallback(
    agentId: string,
    cb: MonitorNotificationCallback | undefined,
  ): void {
    if (cb) {
      this.agentNotificationCallbacks.set(agentId, cb);
    } else {
      this.agentNotificationCallbacks.delete(agentId);
    }
  }

  setAgentLifecycleCallback(
    agentId: string,
    cb: MonitorOwnerLifecycleCallback | undefined,
  ): void {
    if (cb) {
      this.agentLifecycleCallbacks.set(agentId, cb);
    } else {
      this.agentLifecycleCallbacks.delete(agentId);
    }
  }

  setRegisterCallback(cb: MonitorRegisterCallback | undefined): void {
    this.registerCallback = cb;
  }

  /**
   * Subscribe to status transitions (register + every running → terminal
   * settle). Single-subscriber on purpose — the dialog hook is the only
   * consumer in the codebase, and a list would invite drift in
   * error-handling.
   */
  setStatusChangeCallback(cb: MonitorStatusChangeCallback | undefined): void {
    this.statusChangeCallback = cb;
  }

  clearStatusChangeCallback(cb: MonitorStatusChangeCallback): void {
    if (this.statusChangeCallback === cb) this.statusChangeCallback = undefined;
  }

  abortAll(options: MonitorCancelOptions = {}): void {
    for (const entry of Array.from(this.monitors.values())) {
      this.cancel(entry.monitorId, options);
    }
    debugLogger.info('Aborted all monitors');
  }

  cancelRunningForOwner(
    ownerAgentId: string,
    options: MonitorCancelOptions = {},
  ): void {
    const monitorIds: string[] = [];
    for (const entry of this.monitors.values()) {
      if (entry.ownerAgentId === ownerAgentId && entry.status === 'running') {
        monitorIds.push(entry.monitorId);
      }
    }

    for (const monitorId of monitorIds) {
      this.cancel(monitorId, options);
    }
  }

  reset(): void {
    this.agentNotificationCallbacks.clear();
    this.agentLifecycleCallbacks.clear();
    if (this.monitors.size === 0) return;
    for (const entry of this.monitors.values()) {
      this.clearIdleTimer(entry);
      if (entry.status === 'running') {
        entry.abortController.abort();
      }
    }
    this.monitors.clear();
    // Notify subscribers that the registry's contents changed wholesale
    // — without this, the dialog snapshot in `useBackgroundTaskView`
    // would keep rendering the now-cleared rows until an unrelated
    // register/settle event happens. Mirrors BackgroundShellRegistry /
    // BackgroundTaskRegistry's reset paths.
    this.fireStatusChange();
  }

  // --- Internal helpers ---

  private settle(
    entry: MonitorTask,
    status: 'completed' | 'failed' | 'cancelled',
  ): void {
    entry.status = status;
    entry.endTime = Date.now();
    this.clearIdleTimer(entry);
    this.pruneTerminalEntries();
    this.fireStatusChange(entry);
  }

  private fireStatusChange(entry?: MonitorTask): void {
    if (!this.statusChangeCallback) return;
    try {
      this.statusChangeCallback(entry);
    } catch (error) {
      debugLogger.error('statusChange callback failed:', error);
    }
  }

  private dispatchOwnerLifecycleWake(entry: MonitorTask): void {
    if (!entry.ownerAgentId) return;
    const callback = this.agentLifecycleCallbacks.get(entry.ownerAgentId);
    if (!callback) return;
    try {
      callback();
    } catch (error) {
      debugLogger.error('owner lifecycle callback failed:', error);
    }
  }

  private pruneTerminalEntries(): void {
    const terminalEntries = Array.from(this.monitors.values())
      .filter((entry) => entry.status !== 'running')
      .sort(
        (a, b) =>
          (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime) ||
          a.startTime - b.startTime,
      );

    while (terminalEntries.length > MAX_RETAINED_TERMINAL_MONITORS) {
      const oldest = terminalEntries.shift();
      if (oldest) {
        this.monitors.delete(oldest.monitorId);
      }
    }
  }

  private resetIdleTimer(entry: MonitorTask): void {
    this.clearIdleTimer(entry);
    if (entry.idleTimeoutMs <= 0) return;
    entry.idleTimer = setTimeout(() => {
      if (entry.status === 'running') {
        debugLogger.info(
          `Monitor ${entry.monitorId} idle timeout (${entry.idleTimeoutMs}ms), stopping`,
        );
        entry.abortController.abort();
        if (entry.status !== 'running') return;
        // Same rationale as the max-events branch in `emitEvent`: persist
        // the reason so the dialog detail view can show it after settle.
        entry.error = 'Idle timeout';
        this.settle(entry, 'completed');
        this.emitTerminalNotification(entry, 'Idle timeout');
      }
    }, entry.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: MonitorTask): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  /** Emit a streaming event notification (status=running, includes stdout line). */
  private emitNotification(
    entry: MonitorTask,
    eventLine: string | undefined,
    notice?: string,
  ): void {
    const desc = truncateNotificationLabel(entry.description);
    const safeEventLine = stripDisplayControlChars(eventLine ?? '');
    const displayLine =
      notice ??
      `Monitor "${desc}" event #${entry.eventCount}: ${safeEventLine}`;

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.monitorId)}</task-id>`,
    ];
    if (entry.toolUseId) {
      xmlParts.push(`<tool-use-id>${escapeXml(entry.toolUseId)}</tool-use-id>`);
    }
    xmlParts.push(
      '<kind>monitor</kind>',
      '<status>running</status>',
      `<event-count>${entry.eventCount}</event-count>`,
      `<summary>${notice ? escapeXml(notice) : `Monitor "${escapeXml(desc)}" emitted event #${entry.eventCount}.`}</summary>`,
    );
    if (eventLine !== undefined) {
      xmlParts.push(`<result>${escapeXml(safeEventLine)}</result>`);
    }
    xmlParts.push('</task-notification>');

    const meta: MonitorNotificationMeta = {
      monitorId: entry.monitorId,
      status: 'running',
      eventCount: entry.eventCount,
      toolUseId: entry.toolUseId,
      ownerAgentId: entry.ownerAgentId,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
    };

    this.dispatchNotification(entry, displayLine, xmlParts.join('\n'), meta);
  }

  /** Emit a terminal notification (completed/failed/cancelled). */
  private emitTerminalNotification(entry: MonitorTask, detail?: string): void {
    if (entry.notified) return;
    entry.notified = true;

    const statusText =
      entry.status === 'completed'
        ? 'completed'
        : entry.status === 'failed'
          ? 'failed'
          : 'was cancelled';

    const desc = truncateNotificationLabel(entry.description);
    const droppedSuffix =
      entry.droppedLines > 0
        ? `, ${entry.droppedLines} lines dropped due to throttling`
        : '';
    const displayLine = `Monitor "${desc}" ${statusText}. (${entry.eventCount} events${droppedSuffix})`;

    const xmlParts: string[] = [
      '<task-notification>',
      `<task-id>${escapeXml(entry.monitorId)}</task-id>`,
    ];
    if (entry.toolUseId) {
      xmlParts.push(`<tool-use-id>${escapeXml(entry.toolUseId)}</tool-use-id>`);
    }
    xmlParts.push(
      '<kind>monitor</kind>',
      `<status>${escapeXml(entry.status)}</status>`,
      `<event-count>${entry.eventCount}</event-count>`,
      `<summary>Monitor "${escapeXml(desc)}" ${statusText}. Total events: ${entry.eventCount}.${entry.droppedLines > 0 ? ` ${entry.droppedLines} lines dropped due to throttling.` : ''}</summary>`,
      `<command>${escapeXml(stripDisplayControlChars(entry.command))}</command>`,
    );
    if (detail) {
      xmlParts.push(
        `<result>${escapeXml(stripDisplayControlChars(detail))}</result>`,
      );
    }
    xmlParts.push('</task-notification>');

    const meta: MonitorNotificationMeta = {
      monitorId: entry.monitorId,
      status: entry.status,
      eventCount: entry.eventCount,
      toolUseId: entry.toolUseId,
      ownerAgentId: entry.ownerAgentId,
      todoWorkChainId: entry.todoWorkChainId,
      sourceTurnId: entry.sourceTurnId,
    };

    this.dispatchNotification(entry, displayLine, xmlParts.join('\n'), meta);
  }

  private dispatchNotification(
    entry: MonitorTask,
    displayLine: string,
    modelText: string,
    meta: MonitorNotificationMeta,
  ): void {
    const callback = entry.ownerAgentId
      ? this.agentNotificationCallbacks.get(entry.ownerAgentId)
      : this.notificationCallback;
    if (!callback) {
      if (entry.ownerAgentId) {
        debugLogger.warn(
          `Dropping monitor notification for ${entry.monitorId}: owner agent ${entry.ownerAgentId} has no notification callback`,
        );
      }
      return;
    }

    try {
      callback(displayLine, modelText, meta);
    } catch (error) {
      debugLogger.error('Failed to emit monitor notification:', error);
    }
  }
}
