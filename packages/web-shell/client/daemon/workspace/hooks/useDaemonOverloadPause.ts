/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import {
  DAEMON_HEALTH_POLL_INTERVAL_MS,
  useDaemonHealthSummary,
  type DaemonHealthSyncUpdate,
} from './useDaemonHealthSummary.js';

export interface OverloadRefusal {
  message: string;
  expiresAt: number;
}

export type { DaemonHealthSyncUpdate };

export const OVERLOAD_REFUSAL_TTL_MS = 15_000;
export const OVERLOAD_POLL_INTERVAL_MS = DAEMON_HEALTH_POLL_INTERVAL_MS;

/**
 * Combines the two load-admission pause sources: the shared proactive health
 * poll (`runtime.loadAdmission.overloaded`) and an unexpired `system_overloaded`
 * refusal hint, while also exposing the daemon's health status and issue count
 * from that same poll so the sidebar indicator never starts a second poller.
 *
 * Best-effort by design: without an ancestor workspace provider (embedded
 * pickers, provider-less renders) the poll simply never runs instead of
 * throwing, and the reactive refusal hint still works.
 */
export function useDaemonOverloadPause(options: {
  enabled: boolean;
  suspended?: boolean;
  refusal: OverloadRefusal | null;
  onRefusalExpired: () => void;
}) {
  const { enabled, suspended = false, refusal, onRefusalExpired } = options;
  const {
    status: healthStatus,
    issueCount,
    issues,
    loadAdmission,
    hostMemory,
    diskSpace,
    pollOverloaded,
    syncSummary,
  } = useDaemonHealthSummary({ enabled, suspended });

  useEffect(() => {
    if (!refusal) return;
    const timer = setTimeout(
      onRefusalExpired,
      Math.max(0, refusal.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [refusal, onRefusalExpired]);

  const reactiveActive = refusal !== null && Date.now() < refusal.expiresAt;
  return {
    paused: pollOverloaded || reactiveActive,
    pollOverloaded,
    loadAdmission,
    hostMemory,
    diskSpace,
    refusalMessage: refusal?.message,
    healthStatus,
    issueCount,
    issues,
    syncSummary,
  };
}
