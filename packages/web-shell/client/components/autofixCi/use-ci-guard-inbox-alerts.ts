/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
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

export function useCiGuardInboxAlerts(input: {
  enabled: boolean;
  targets: readonly CiGuardAlertTargetWorkspace[];
  baseUrl?: string;
  token?: string;
  restFetch?: typeof globalThis.fetch;
}): EventInboxCiGuardAlert[] {
  const { enabled, targets, baseUrl, token, restFetch } = input;
  const [alerts, setAlerts] = useState<EventInboxCiGuardAlert[]>([]);
  const targetKey = useMemo(
    () => targets.map((t) => `${t.id ?? ''}:${t.cwd}`).join('|'),
    [targets],
  );

  useEffect(() => {
    const fetcher =
      restFetch ??
      (typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined);
    if (!enabled || !fetcher || targets.length === 0) {
      setAlerts([]);
      return;
    }
    let cancelled = false;
    const headers: Record<string, string> = token
      ? { Authorization: `Bearer ${token}` }
      : {};
    void Promise.all(
      targets.map(async (target) => {
        try {
          const res = await fetcher(buildStatusUrl(baseUrl ?? '', target.id), {
            headers,
          });
          if (!res.ok) return null;
          const status = (await res.json()) as DaemonAutofixCiStatus;
          return mapCiGuardStatusToAlert(target.cwd, status);
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (cancelled) return;
      setAlerts(
        results.filter(
          (entry): entry is EventInboxCiGuardAlert => entry !== null,
        ),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [baseUrl, enabled, restFetch, targetKey, targets, token]);

  return alerts;
}
