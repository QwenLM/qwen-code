/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonAutofixCiStatus } from '@qwen-code/sdk/daemon';
import type { EventInboxCiGuardAlert } from '../event-inbox/event-inbox-types';

export interface CiGuardAlertTargetWorkspace {
  id?: string;
  cwd: string;
}

export function mapCiGuardStatusToAlert(
  workspaceCwd: string,
  status: DaemonAutofixCiStatus,
): EventInboxCiGuardAlert | null {
  if (!status.available || !status.branch) return null;
  const openPr = status.openFixPrs[0];
  const isFailing = status.health === 'failing';
  if (!isFailing && !openPr) return null;
  const repoLabel =
    status.owner && status.repo
      ? `${status.owner}/${status.repo}`
      : workspaceCwd;
  const reason =
    status.lastProbe?.reason ??
    (openPr
      ? `Open Draft PR #${openPr.number} for ${status.branch}`
      : `Branch ${status.branch} CI is failing`);
  return {
    workspaceCwd,
    repoLabel,
    branch: status.branch,
    sig12: status.lastProbe?.failure?.sig12 ?? openPr?.sig12,
    reason,
    runUrl: status.lastProbe?.failure?.runUrl,
    prNumber: openPr?.number,
    prUrl: openPr?.url,
    severity: isFailing && !openPr ? 'p0' : 'p1',
  };
}

function buildStatusUrl(baseUrl: string, workspaceId?: string): string {
  const path = workspaceId
    ? `/workspaces/${encodeURIComponent(workspaceId)}/autofix-ci/status`
    : '/autofix-ci/status';
  const trimmed = baseUrl.replace(/\/+$/, '');
  return trimmed ? `${trimmed}${path}` : path;
}

export const CI_GUARD_ALERT_REFRESH_MS = 30_000;

export function useCiGuardInboxAlerts(input: {
  enabled: boolean;
  targets: readonly CiGuardAlertTargetWorkspace[];
  baseUrl?: string;
  token?: string;
  restFetch?: typeof globalThis.fetch;
}): { alerts: EventInboxCiGuardAlert[]; loaded: boolean } {
  const { enabled, targets, baseUrl, token, restFetch } = input;
  const [state, setState] = useState<{
    alerts: EventInboxCiGuardAlert[];
    loaded: boolean;
  }>({ alerts: [], loaded: false });
  const targetKey = useMemo(
    () => targets.map((t) => `${t.id ?? ''}:${t.cwd}`).join('|'),
    [targets],
  );
  const latestTargets = useRef(targets);
  useEffect(() => {
    latestTargets.current = targets;
  }, [targets]);

  useEffect(() => {
    const fetcher =
      restFetch ??
      (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);
    if (!enabled || !fetcher || latestTargets.current.length === 0) {
      setState({ alerts: [], loaded: true });
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const headers: Record<string, string> = token
      ? { Authorization: `Bearer ${token}` }
      : {};
    const refresh = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const results = await Promise.all(
          latestTargets.current.map(async (target) => {
            try {
              const res = await fetcher(
                buildStatusUrl(baseUrl ?? '', target.id),
                { headers },
              );
              if (!res.ok) return null;
              const status = (await res.json()) as DaemonAutofixCiStatus;
              return mapCiGuardStatusToAlert(target.cwd, status);
            } catch {
              return null;
            }
          }),
        );
        if (cancelled) return;
        setState({
          alerts: results.filter(
            (entry): entry is EventInboxCiGuardAlert => entry !== null,
          ),
          loaded: true,
        });
      } finally {
        inFlight = false;
      }
    };
    void refresh();
    const interval = setInterval(() => {
      void refresh();
    }, CI_GUARD_ALERT_REFRESH_MS);
    const onFocus = () => {
      void refresh();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
    }
    return () => {
      cancelled = true;
      clearInterval(interval);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus);
      }
    };
  }, [baseUrl, enabled, restFetch, targetKey, token]);

  return state;
}
