/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonChannelWorkerGroupSnapshot,
  DaemonChannelWorkerSnapshot,
  DaemonStatusReport,
  DaemonStatusReportIssue,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';

export const IDLE_LONG_HELD_MS = 2 * 60 * 60 * 1000;
export const ACTIVE_LONG_HELD_MS = 6 * 60 * 60 * 1000;
export const HIGH_QUEUE_THRESHOLD = 2;

export const DIAGNOSTICS_SESSION_FILTERS = [
  'all',
  'running',
  'background',
  'evicted',
  'releasable',
  'pending_permissions',
] as const;

export type DiagnosticsSessionFilter =
  (typeof DIAGNOSTICS_SESSION_FILTERS)[number];

export type DiagnosticsSessionRiskKind =
  | 'evicted'
  | 'queued'
  | 'long_held'
  | 'pending_permissions';

export interface DiagnosticsSessionRiskFlag {
  kind: DiagnosticsSessionRiskKind;
  severity: 'error' | 'warning';
  count?: number;
}

export interface DiagnosticsSessionEntry {
  session: DaemonStatusReportSession;
  isRunning: boolean;
  hasEvictions: boolean;
  hasHighQueue: boolean;
  isLongHeld: boolean;
  isCurrent: boolean;
  canCancel: boolean;
  canRelease: boolean;
  riskFlags: DiagnosticsSessionRiskFlag[];
  hasHighRisk: boolean;
}

export type DiagnosticsSessionCounts = Record<DiagnosticsSessionFilter, number>;

export const RECOVERABLE_CHANNEL_ISSUE_CODES = new Set<string>([
  'channel_restore_failed',
  'channel_worker_exited',
  'channel_worker_partial_connect',
]);

export interface ChannelRecoveryTarget {
  key: string;
  workspaceCwd: string;
  channelNames: string[];
  issueCode?: string;
}

function parseIsoMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function classifyDiagnosticsSession(
  session: DaemonStatusReportSession,
  nowMs: number = Date.now(),
  currentSessionId?: string,
): DiagnosticsSessionEntry {
  const isRunning = session.hasActivePrompt || session.pendingPromptCount > 0;
  const evictedCount = session.eventRingEvictedEvents ?? 0;
  const hasEvictions = evictedCount > 0;
  const hasHighQueue = session.pendingPromptCount >= HIGH_QUEUE_THRESHOLD;
  const createdMs = parseIsoMs(session.createdAt);
  const referenceMs = isRunning ? createdMs : (session.lastSeenAt ?? createdMs);
  const isLongHeld =
    referenceMs !== null &&
    nowMs - referenceMs >=
      (isRunning ? ACTIVE_LONG_HELD_MS : IDLE_LONG_HELD_MS);
  const isCurrent =
    currentSessionId !== undefined && session.sessionId === currentSessionId;
  const canCancel = isRunning;
  const canRelease =
    !isRunning && !session.hasRunningBackgroundTasks && !isCurrent;

  const riskFlags: DiagnosticsSessionRiskFlag[] = [];
  if (hasEvictions) {
    riskFlags.push({ kind: 'evicted', severity: 'error', count: evictedCount });
  }
  if (hasHighQueue) {
    riskFlags.push({
      kind: 'queued',
      severity: 'warning',
      count: session.pendingPromptCount,
    });
  }
  if (isLongHeld) {
    riskFlags.push({ kind: 'long_held', severity: 'warning' });
  }
  if (session.pendingPermissionCount > 0) {
    riskFlags.push({
      kind: 'pending_permissions',
      severity: 'warning',
      count: session.pendingPermissionCount,
    });
  }

  return {
    session,
    isRunning,
    hasEvictions,
    hasHighQueue,
    isLongHeld,
    isCurrent,
    canCancel,
    canRelease,
    riskFlags,
    hasHighRisk: riskFlags.length > 0,
  };
}

export function matchesDiagnosticsSessionFilter(
  entry: DiagnosticsSessionEntry,
  filter: DiagnosticsSessionFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'running':
      return entry.isRunning;
    case 'background':
      return entry.session.hasRunningBackgroundTasks === true;
    case 'evicted':
      return entry.hasEvictions;
    case 'releasable':
      return entry.canRelease;
    case 'pending_permissions':
      return entry.session.pendingPermissionCount > 0;
  }
}

export function computeDiagnosticsSessionCounts(
  entries: readonly DiagnosticsSessionEntry[],
): DiagnosticsSessionCounts {
  const counts: DiagnosticsSessionCounts = {
    all: entries.length,
    running: 0,
    background: 0,
    evicted: 0,
    releasable: 0,
    pending_permissions: 0,
  };
  for (const entry of entries) {
    if (entry.isRunning) counts.running += 1;
    if (entry.session.hasRunningBackgroundTasks) counts.background += 1;
    if (entry.hasEvictions) counts.evicted += 1;
    if (entry.canRelease) counts.releasable += 1;
    if (entry.session.pendingPermissionCount > 0) {
      counts.pending_permissions += 1;
    }
  }
  return counts;
}

function uniqueNames(names: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const trimmed = raw?.trim();
    // `all` is the startup-selection sentinel, never a restartable channel
    // instance name — the daemon rejects it as invalid_channel_instance_name.
    if (!trimmed || trimmed === 'all' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function resolveRestartTargetChannels(
  worker: Pick<
    DaemonChannelWorkerSnapshot,
    'state' | 'channels' | 'requestedChannels' | 'startupFailures'
  >,
): string[] {
  const failureNames = (worker.startupFailures ?? []).map((f) => f.channel);
  const connected = new Set(worker.channels ?? []);
  const missingRequested = (worker.requestedChannels ?? []).filter(
    (name) => !connected.has(name),
  );
  if (worker.state === 'exited' || worker.state === 'failed') {
    return uniqueNames([
      ...(worker.requestedChannels ?? []),
      ...failureNames,
      ...(worker.channels ?? []),
    ]);
  }
  if (missingRequested.length > 0 || failureNames.length > 0) {
    return uniqueNames([...missingRequested, ...failureNames]);
  }
  return uniqueNames([
    ...(worker.requestedChannels ?? []),
    ...(worker.channels ?? []),
  ]);
}

export function isChannelWorkerUnhealthy(
  worker: Pick<
    DaemonChannelWorkerSnapshot,
    | 'enabled'
    | 'state'
    | 'channels'
    | 'requestedChannels'
    | 'error'
    | 'startupFailures'
  >,
): boolean {
  if (!worker.enabled && !worker.startupFailures?.length) return false;
  if (worker.state === 'exited' || worker.state === 'failed') return true;
  if (worker.error) return true;
  if ((worker.startupFailures?.length ?? 0) > 0) return true;
  if (worker.requestedChannels && worker.requestedChannels.length > 0) {
    const connected = new Set(worker.channels ?? []);
    if (worker.requestedChannels.some((ch) => !connected.has(ch))) return true;
  }
  return false;
}

export function resolveWorkerRecoveryTarget(
  worker: DaemonChannelWorkerGroupSnapshot,
): ChannelRecoveryTarget | null {
  const cwd = worker.workspaceCwd?.trim();
  if (!cwd) return null;
  const channelNames = resolveRestartTargetChannels(worker);
  if (channelNames.length === 0 && !isChannelWorkerUnhealthy(worker)) {
    return null;
  }
  return {
    key: `worker:${cwd}`,
    workspaceCwd: cwd,
    channelNames,
  };
}

function splitRestoreFailureEntries(raw: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ';' && depth === 0) {
      entries.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  entries.push(raw.slice(start).trim());
  return entries;
}

function parseRestoreFailedIssue(message: string): {
  workspaceCwd: string;
  channelNames: string[];
} | null {
  const prefix = 'serve.channels for workspace ';
  const marker = ' were not restored: ';
  const trimmed = message.trim();
  if (!trimmed.startsWith(prefix)) return null;
  const markerIdx = trimmed.indexOf(marker, prefix.length);
  if (markerIdx < 0) return null;
  const workspaceCwd = trimmed.slice(prefix.length, markerIdx).trim();
  if (!workspaceCwd) return null;
  const names: string[] = [];
  for (const part of splitRestoreFailureEntries(
    trimmed.slice(markerIdx + marker.length),
  )) {
    if (!part || /^and \d+ more\.?$/i.test(part)) continue;
    const spacedParen = part.indexOf(' (');
    const parenIdx = spacedParen >= 0 ? spacedParen : part.indexOf('(');
    const channel = (parenIdx >= 0 ? part.slice(0, parenIdx) : part).trim();
    if (channel) names.push(channel);
  }
  return { workspaceCwd, channelNames: uniqueNames(names) };
}

function parsePartialConnectFailedChannels(message: string): string[] {
  const match = /Failed:\s*(.+?)\.?$/.exec(message.trim());
  if (!match?.[1]) return [];
  return uniqueNames(match[1].split(','));
}

function matchWorkspaceInMessage(
  message: string,
  candidates: readonly string[],
): string | null {
  const sorted = uniqueNames(candidates).sort((a, b) => b.length - a.length);
  for (const cwd of sorted) {
    const needle = `for workspace ${cwd}`;
    const idx = message.indexOf(needle);
    if (idx < 0) continue;
    const after = message[idx + needle.length];
    if (
      after === undefined ||
      after === ' ' ||
      after === '.' ||
      after === ':'
    ) {
      return cwd;
    }
  }
  return null;
}

/**
 * Resolves the owning workspace and target channel(s) for a recoverable
 * channel status issue. In multi-workspace reports (`runtime.channelWorkers`
 * present), an unresolvable workspace returns `null` and NEVER falls back to
 * the primary workspace.
 */
export function resolveRecoverableChannelIssue(
  issue: DaemonStatusReportIssue,
  report: DaemonStatusReport,
): ChannelRecoveryTarget | null {
  if (!RECOVERABLE_CHANNEL_ISSUE_CODES.has(issue.code)) return null;
  const workers = report.runtime.channelWorkers;
  const isMultiWorkspace = Array.isArray(workers) && workers.length > 0;

  if (issue.code === 'channel_restore_failed') {
    const parsed = parseRestoreFailedIssue(issue.message);
    if (!parsed) return null;
    const matchingWorker = workers?.find(
      (w) => w.workspaceCwd === parsed.workspaceCwd,
    );
    const channelNames =
      parsed.channelNames.length > 0
        ? parsed.channelNames
        : matchingWorker
          ? resolveRestartTargetChannels(matchingWorker)
          : [];
    return {
      key: `issue:${issue.code}:${parsed.workspaceCwd}`,
      workspaceCwd: parsed.workspaceCwd,
      channelNames,
      issueCode: issue.code,
    };
  }

  const knownCwds = [
    ...(workers?.map((w) => w.workspaceCwd) ?? []),
    ...(report.workspaces?.map((w) => w.cwd) ?? []),
    report.daemon.workspaceCwd,
  ];
  const matchedCwd = matchWorkspaceInMessage(issue.message, knownCwds);

  if (matchedCwd) {
    const worker = workers?.find((w) => w.workspaceCwd === matchedCwd);
    const fromWorker = worker ? resolveRestartTargetChannels(worker) : [];
    const fromMessage =
      issue.code === 'channel_worker_partial_connect'
        ? parsePartialConnectFailedChannels(issue.message)
        : [];
    return {
      key: `issue:${issue.code}:${matchedCwd}`,
      workspaceCwd: matchedCwd,
      channelNames:
        fromMessage.length > 0
          ? fromMessage
          : fromWorker.length > 0
            ? fromWorker
            : !isMultiWorkspace
              ? resolveRestartTargetChannels(report.runtime.channelWorker)
              : [],
      issueCode: issue.code,
    };
  }

  // Multi-workspace reports without an identifiable workspace must fail closed
  // rather than misrouting to the primary workspace.
  if (isMultiWorkspace) {
    if (
      workers.length === 1 &&
      !issue.message.includes('for workspace ') &&
      workers[0]?.workspaceCwd.trim()
    ) {
      const only = workers[0]!;
      const fromMessage =
        issue.code === 'channel_worker_partial_connect'
          ? parsePartialConnectFailedChannels(issue.message)
          : [];
      const fromWorker = resolveRestartTargetChannels(only);
      return {
        key: `issue:${issue.code}:${only.workspaceCwd}`,
        workspaceCwd: only.workspaceCwd,
        channelNames: fromMessage.length > 0 ? fromMessage : fromWorker,
        issueCode: issue.code,
      };
    }
    return null;
  }

  const singleCwd = report.daemon.workspaceCwd?.trim();
  if (!singleCwd) return null;
  const fromMessage =
    issue.code === 'channel_worker_partial_connect'
      ? parsePartialConnectFailedChannels(issue.message)
      : [];
  const fromWorker = resolveRestartTargetChannels(report.runtime.channelWorker);
  return {
    key: `issue:${issue.code}:${singleCwd}`,
    workspaceCwd: singleCwd,
    channelNames: fromMessage.length > 0 ? fromMessage : fromWorker,
    issueCode: issue.code,
  };
}
