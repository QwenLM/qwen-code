/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonStatusReport,
  DaemonStatusReportIssue,
  DaemonStatusReportLevel,
} from '@qwen-code/sdk/daemon';

export interface DaemonDiagnosticsExportInput {
  /** Active live summary report (or full fallback when summary is missing). */
  report: DaemonStatusReport;
  /** Optional loaded `detail=full` report for sessions / workspace / auth overview. */
  fullReport?: DaemonStatusReport;
  /** Effective status badge level after combining summary, full, and overload state. */
  effectiveStatus: DaemonStatusReportLevel;
  /** Deduplicated issues currently surfaced to the operator. */
  issues: readonly DaemonStatusReportIssue[];
  /** Optional overload detail/refusal message. */
  overloadHint?: string;
}

const REDACTED = '[REDACTED]';

const SENSITIVE_SUMMARY_KEY_RE =
  /(?:token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|cookie|auth(?:orization)?)/i;

/**
 * Strips credentials, bearer/basic tokens, JWTs, query secrets, URL userinfo,
 * and common provider API keys from free-form diagnostic strings so copied
 * summaries can be shared safely in bug reports.
 */
export function redactDiagnosticText(value: string): string {
  return value
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, `$1${REDACTED}@`)
    .replace(/\b(cookie|set-cookie)\s*:\s*[^\r\n]+/gi, `$1: ${REDACTED}`)
    .replace(
      /\b(authorization|proxy-authorization|x-api-key|x-auth-token)\s*:\s*(?:(bearer|basic|token)\s+)?[^\s,;'"}\]]+/gi,
      (_match, header: string, scheme: string | undefined) =>
        scheme ? `${header}: ${scheme} ${REDACTED}` : `${header}: ${REDACTED}`,
    )
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`)
    .replace(
      /([?&](?:access_token|refresh_token|id_token|api[_-]?key|api_secret|client_secret|client_token|signing_secret|auth_token|session_token|session_id|token|secret|password|passwd|auth|key)=)([^&\s'"#]+)/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /((?:["']?)\b(?:access_token|refresh_token|id_token|api[_-]?key|api_secret|client_secret|client_token|signing_secret|private_key|auth_token|session_token|session_id|qwen_server_token|bearer_token|token|secret|password|passwd|credential)\b(?:["']?)\s*[:=]\s*)(?:(["'])[^"']*\2|[^\s,;'"}\]]+)/gi,
      `$1${REDACTED}`,
    )
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
      REDACTED,
    );
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib.toFixed(1)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${mib.toFixed(1)} MiB`;
  return `${(mib / 1024).toFixed(2)} GiB`;
}

function formatNullableLimit(value: number | null | undefined): string {
  if (value === undefined) return 'n/a';
  return value === null ? 'unlimited' : String(value);
}

function pickFresherMetricsSource(
  report: DaemonStatusReport,
  fullReport?: DaemonStatusReport,
): DaemonStatusReport {
  if (!fullReport) return report;
  const summaryTs = Date.parse(report.generatedAt);
  const fullTs = Date.parse(fullReport.generatedAt);
  if (
    Number.isFinite(fullTs) &&
    (!Number.isFinite(summaryTs) || fullTs > summaryTs)
  ) {
    return fullReport;
  }
  return report;
}

/**
 * Formats a complete, credential-redacted plain-text diagnostics summary from
 * the currently loaded summary and full daemon status reports.
 */
export function formatDaemonDiagnosticsSummary({
  report,
  fullReport,
  effectiveStatus,
  issues,
  overloadHint,
}: DaemonDiagnosticsExportInput): string {
  const { daemon, runtime, security, limits } = report;
  const fullDaemon = fullReport?.daemon;
  const lines: string[] = [
    'Qwen Code Daemon Diagnostics',
    `Generated at: ${report.generatedAt}`,
  ];

  if (fullReport && fullReport.generatedAt !== report.generatedAt) {
    lines.push(`Full report at: ${fullReport.generatedAt}`);
  }

  const rawStatusNote =
    report.status !== effectiveStatus ||
    (fullReport && fullReport.status !== effectiveStatus)
      ? ` (summary=${report.status}${fullReport ? `, full=${fullReport.status}` : ''})`
      : '';
  lines.push(
    `Status: ${effectiveStatus}${rawStatusNote}`,
    `Version: ${daemon.qwenCodeVersion ?? 'unknown'}`,
    `PID: ${daemon.pid} | Mode: ${daemon.mode} | Uptime: ${formatDurationMs(daemon.uptimeMs)}`,
    `Workspace: ${redactDiagnosticText(daemon.workspaceCwd)}`,
  );

  if (daemon.daemonId || daemon.runId) {
    const ids = [
      daemon.daemonId ? `daemonId=${daemon.daemonId}` : null,
      daemon.runId ? `runId=${daemon.runId}` : null,
    ]
      .filter(Boolean)
      .join(', ');
    lines.push(`Identity: ${ids}`);
  }

  const logMode = fullDaemon?.logMode ?? daemon.logMode;
  const logHealth = fullDaemon?.logHealth ?? daemon.logHealth;
  if (logMode || logHealth) {
    const logParts = [
      logMode ? `mode=${logMode}` : null,
      logHealth ? `health=${logHealth}` : null,
      fullDaemon?.logDroppedRecords !== undefined
        ? `droppedRecords=${fullDaemon.logDroppedRecords}`
        : null,
      fullDaemon?.logIssues && fullDaemon.logIssues.length > 0
        ? `issues=${fullDaemon.logIssues.join(',')}`
        : null,
    ].filter(Boolean);
    lines.push(`Logging: ${logParts.join(', ')}`);
  }

  // Issues
  lines.push('', `Issues (${issues.length}):`);
  if (issues.length === 0) {
    lines.push('  none');
  } else {
    for (const issue of issues) {
      const section = issue.section ? ` (${issue.section})` : '';
      lines.push(
        `  - [${issue.severity}] ${issue.code}${section}: ${redactDiagnosticText(issue.message)}`,
      );
    }
  }

  // Runtime
  lines.push('', 'Runtime:');
  lines.push(
    `  Sessions: active=${runtime.sessions.active}, pendingPermissions=${runtime.permissions.pending} (policy=${runtime.permissions.policy})`,
  );
  if (runtime.activity) {
    const idle =
      runtime.activity.idleSinceMs !== null
        ? formatDurationMs(runtime.activity.idleSinceMs)
        : 'none';
    lines.push(
      `  Activity: activePrompts=${runtime.activity.activePrompts}, pendingPrompts=${runtime.activity.pendingPrompts ?? 0}, queuedPrompts=${runtime.activity.queuedPrompts ?? 0}, idle=${idle}`,
    );
  }
  lines.push(
    `  ACP channel: ${runtime.channel.live ? 'live' : 'down'}${runtime.loading ? ' (runtime starting)' : ''}`,
  );
  if (runtime.error) {
    lines.push(`  Runtime error: ${redactDiagnosticText(runtime.error)}`);
  }
  if (runtime.channelWorker) {
    const cw = runtime.channelWorker;
    const cwParts = [
      `state=${cw.state}`,
      `enabled=${cw.enabled ? 'yes' : 'no'}`,
      cw.channels.length > 0 ? `channels=${cw.channels.join(',')}` : null,
      cw.restartCount !== undefined ? `restarts=${cw.restartCount}` : null,
      cw.error ? `error=${redactDiagnosticText(cw.error)}` : null,
    ].filter(Boolean);
    lines.push(`  Channel worker: ${cwParts.join(', ')}`);
  }
  if (runtime.channelWorkers && runtime.channelWorkers.length > 0) {
    lines.push(
      `  Workspace channel workers: ${runtime.channelWorkers.length} group(s)`,
    );
  }
  if (runtime.nativeScanner) {
    const ns = runtime.nativeScanner;
    const nsParts = [
      `available=${ns.available ? 'yes' : 'no'}`,
      `disabled=${ns.disabled ? 'yes' : 'no'}`,
      `shipped=${ns.sessionScanShipped ? 'yes' : 'no'}`,
      ns.retired ? `retired=${ns.retiredReason ?? 'yes'}` : null,
    ].filter(Boolean);
    lines.push(`  Native scanner: ${nsParts.join(', ')}`);
  }

  // Load admission
  lines.push('', 'Load admission:');
  const metricsSource = pickFresherMetricsSource(report, fullReport);
  const la = metricsSource.runtime.loadAdmission ?? runtime.loadAdmission;
  if (la) {
    const state = !la.enabled
      ? 'disabled'
      : la.overloaded
        ? 'overloaded'
        : 'ok';
    lines.push(
      `  State: ${state} | reason=${la.reason ?? 'none'} | loadRatio=${la.loadRatio.toFixed(2)} | eventLoopLagP99Ms=${Math.round(la.eventLoopLagP99Ms)} ms`,
    );
    if (la.sampledAtMs > 0) {
      lines.push(`  Sampled at: ${new Date(la.sampledAtMs).toISOString()}`);
    }
    if (la.thresholds) {
      const th = la.thresholds;
      lines.push(
        `  Thresholds: loadEnter=${th.loadRatioEnter}, loadExit=${th.loadRatioExit}, lagEnter=${th.eventLoopLagEnterMs} ms, lagExit=${th.eventLoopLagExitMs} ms, sustain=${th.sustainSamples}x${Math.round(th.sampleIntervalMs / 1000)}s`,
      );
    }
  } else {
    lines.push('  not reported');
  }
  if (overloadHint) {
    lines.push(`  Hint: ${redactDiagnosticText(overloadHint)}`);
  }

  // Memory
  lines.push('', 'Memory:');
  lines.push(
    `  Process: rss=${formatBytes(runtime.process.rss)}, heapUsed=${formatBytes(runtime.process.heapUsed)}, heapTotal=${formatBytes(runtime.process.heapTotal)}${runtime.process.external !== undefined ? `, external=${formatBytes(runtime.process.external)}` : ''}`,
  );
  if (runtime.memory) {
    const mem = runtime.memory;
    const memParts = [
      `registeredWorkspaces=${mem.registeredWorkspaces}`,
      `activeAcpChildren=${mem.activeAcpChildren}`,
      mem.pressure
        ? `pressure=${mem.pressure.level} (mode=${mem.pressure.mode}, source=${mem.pressure.source}, ratio=${mem.pressure.ratio.toFixed(2)})`
        : null,
    ].filter(Boolean);
    lines.push(`  Runtime memory: ${memParts.join(', ')}`);
    if (mem.children) {
      lines.push(
        `  Children RSS: ${formatBytes(mem.children.rssBytes)} (sampled=${mem.children.sampled}/${mem.activeAcpChildren})`,
      );
    }
  }
  if (limits.memory) {
    lines.push(
      `  Budget: effective=${limits.memory.effectiveBudgetMb} MB, configured=${limits.memory.configuredBudgetMb} MB (${limits.memory.budgetSource}), available=${limits.memory.availableMemoryMb} MB (${limits.memory.availableMemorySource}), enforced=${limits.memory.enforced ? 'yes' : 'no'}`,
    );
  }

  const diskSpace = metricsSource.runtime.diskSpace ?? runtime.diskSpace;
  if (diskSpace) {
    lines.push('', 'Disk space:');
    if (!diskSpace.enabled) {
      lines.push('  disabled');
    } else {
      lines.push(
        `  Level: ${diskSpace.level} | mounts=${diskSpace.mounts.length}`,
      );
      for (const mount of diskSpace.mounts.slice(0, 6)) {
        const freeText =
          mount.freeBytes !== null && mount.totalBytes !== null
            ? `${formatBytes(mount.freeBytes)} / ${formatBytes(mount.totalBytes)}`
            : 'n/a';
        lines.push(
          `  - ${redactDiagnosticText(mount.probePath)} [${mount.level}]: free=${freeText}${mount.reason ? ` (${mount.reason})` : ''}`,
        );
      }
    }
  }

  // Transport & rate limits
  lines.push('', 'Transport:');
  const acp = runtime.transport.acp;
  lines.push(
    `  REST SSE active: ${runtime.transport.restSseActive}${runtime.transport.streamOccupancy ? ` | Stream occupancy: ${runtime.transport.streamOccupancy.total}/${formatNullableLimit(limits.maxSseConnections)}` : ''}`,
  );
  lines.push(
    `  ACP: enabled=${acp.enabled ? 'yes' : 'no'}, connections=${acp.connections}, sessionStreams=${acp.sessionStreams}, sseStreams=${acp.sseStreams}, wsStreams=${acp.wsStreams}, pendingClientRequests=${acp.pendingClientRequests}`,
  );
  const rejected = Object.entries(runtime.rateLimit.rejectedSinceStart)
    .map(([tier, count]) => `${tier}=${count}`)
    .join(', ');
  lines.push(
    `  Rate limit: enabled=${runtime.rateLimit.enabled ? 'yes' : 'no'}${rejected ? ` (rejected: ${rejected})` : ''}`,
  );

  // Slow routes
  const slowRoutes =
    metricsSource.runtime.metrics?.slowRoutes ??
    runtime.metrics?.slowRoutes ??
    fullReport?.runtime.metrics?.slowRoutes;
  lines.push('', 'Slow routes (recent 60s):');
  if (slowRoutes === undefined) {
    lines.push('  not reported');
  } else if (slowRoutes.length === 0) {
    lines.push('  none (>= 250 ms)');
  } else {
    for (const entry of slowRoutes.slice(0, 10)) {
      lines.push(
        `  - ${redactDiagnosticText(entry.route)} | count=${entry.count} slow=${entry.slowCount} max=${Math.round(entry.maxMs)}ms avg=${Math.round(entry.avgMs)}ms`,
      );
    }
  }

  // Security & limits overview (booleans/counts only — never emits credentials)
  lines.push('', 'Security & limits:');
  lines.push(
    `  Security: tokenConfigured=${security.tokenConfigured ? 'yes' : 'no'}, requireAuth=${security.requireAuth ? 'yes' : 'no'}, loopbackBind=${security.loopbackBind ? 'yes' : 'no'}, allowOriginMode=${security.allowOriginMode}, sessionShellCommand=${security.sessionShellCommandEnabled ? 'yes' : 'no'}`,
  );
  lines.push(
    `  Limits: maxSessions=${formatNullableLimit(limits.maxSessions)}, maxTotalSessions=${formatNullableLimit(limits.maxTotalSessions)}, maxConnections=${formatNullableLimit(limits.listenerMaxConnections)}, maxSseConnections=${formatNullableLimit(limits.maxSseConnections)}, promptDeadlineMs=${formatNullableLimit(limits.promptDeadlineMs)}, sessionIdleTimeoutMs=${limits.sessionIdleTimeoutMs}`,
  );

  // Full diagnostics overview
  lines.push('', 'Full diagnostics:');
  if (!fullReport?.full) {
    lines.push('  not loaded');
  } else {
    const full = fullReport.full;
    lines.push(
      `  Sessions (${full.sessions.length}), ACP connections (${full.acpConnections.length}), Auth pendingDeviceFlows=${full.auth.pendingDeviceFlowCount}`,
    );
    for (const session of full.sessions.slice(0, 10)) {
      const name = session.displayName
        ? ` "${redactDiagnosticText(session.displayName)}"`
        : '';
      lines.push(
        `  - ${session.sessionId}${name}: activePrompt=${session.hasActivePrompt ? 'yes' : 'no'}, clients=${session.clientCount}, pendingPrompts=${session.pendingPromptCount}, pendingPermissions=${session.pendingPermissionCount}${session.currentModelId ? `, model=${session.currentModelId}` : ''}`,
      );
    }
    if (full.sessions.length > 10) {
      lines.push(`  ... and ${full.sessions.length - 10} more session(s)`);
    }
    const sections = Object.entries(full.workspace);
    if (sections.length > 0) {
      lines.push('  Workspace sections:');
      for (const [name, section] of sections) {
        const summaryPairs = section.summary
          ? Object.entries(section.summary)
              .filter(
                ([k, v]) =>
                  typeof v === 'boolean' ||
                  typeof v === 'number' ||
                  !SENSITIVE_SUMMARY_KEY_RE.test(k),
              )
              .map(([k, v]) =>
                typeof v === 'string'
                  ? `${k}=${redactDiagnosticText(v)}`
                  : `${k}=${String(v)}`,
              )
          : [];
        const detail = [
          `${section.status} (${Math.round(section.durationMs)}ms)`,
          summaryPairs.length > 0 ? summaryPairs.join(', ') : null,
          section.error
            ? `error=${redactDiagnosticText(section.error.message)}`
            : null,
        ]
          .filter(Boolean)
          .join(' — ');
        lines.push(`    - ${name}: ${detail}`);
      }
    }
  }

  return lines.join('\n');
}
