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
  if (!status.available || !status.branch || !status.config.enabled) {
    return null;
  }
  const failure = status.lastProbe?.failure;
  const isFailing = status.health === 'failing' || status.health === 'fixing';
  const openPr = isFailing
    ? failure
      ? status.openFixPrs.find((pr) => pr.sig12 === failure.sig12)
      : status.openFixPrs[0]
    : status.openFixPrs[0];
  const repoLabel =
    status.owner && status.repo
      ? `${status.owner}/${status.repo}`
      : workspaceCwd;
  if (!isFailing) {
    if (!openPr) return null;
    return {
      workspaceCwd,
      repoLabel,
      branch: status.branch,
      sig12: openPr.sig12,
      tipSha: openPr.baseSha,
      reason: `Open Draft PR #${openPr.number} for ${status.branch}`,
      prNumber: openPr.number,
      prUrl: openPr.url,
      severity: 'p1',
    };
  }
  const reason =
    status.lastProbe?.reason ??
    (openPr
      ? `Open Draft PR #${openPr.number} for ${status.branch}`
      : `Branch ${status.branch} CI is failing`);
  return {
    workspaceCwd,
    repoLabel,
    branch: status.branch,
    sig12: failure?.sig12 ?? openPr?.sig12,
    tipSha: status.lastProbe?.tipSha ?? openPr?.baseSha,
    reason,
    runUrl: failure?.runUrl,
    prNumber: openPr?.number,
    prUrl: openPr?.url,
    severity: openPr ? 'p1' : 'p0',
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
export const CI_GUARD_ALERT_REQUEST_TIMEOUT_MS = 15_000;
const EMPTY_ALERTS: EventInboxCiGuardAlert[] = [];
const EMPTY_CWDS: readonly string[] = [];

export function useCiGuardInboxAlerts(input: {
  enabled: boolean;
  targets: readonly CiGuardAlertTargetWorkspace[];
  baseUrl?: string;
  token?: string;
  restFetch?: typeof globalThis.fetch;
  refreshNonce?: number;
}): {
  alerts: EventInboxCiGuardAlert[];
  loaded: boolean;
  loadedCwds: readonly string[];
  scopeKey: string;
} {
  const { enabled, targets, baseUrl, token, restFetch, refreshNonce } = input;
  const scopeKey = `${baseUrl ?? ''}\0${token ?? ''}\0${enabled ? '1' : '0'}`;
  const targetKey = useMemo(
    () => targets.map((t) => `${t.id ?? ''}:${t.cwd}`).join('|'),
    [targets],
  );
  const [state, setState] = useState<{
    scopeKey: string;
    targetKey: string;
    alerts: EventInboxCiGuardAlert[];
    loaded: boolean;
    loadedCwds: readonly string[];
  }>({
    scopeKey,
    targetKey,
    alerts: EMPTY_ALERTS,
    loaded: false,
    loadedCwds: EMPTY_CWDS,
  });
  const latestTargets = useRef(targets);
  useEffect(() => {
    latestTargets.current = targets;
  }, [targets]);

  useEffect(() => {
    const fetcher =
      restFetch ??
      (typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : undefined);
    if (!enabled || !fetcher) {
      setState({
        scopeKey,
        targetKey,
        alerts: EMPTY_ALERTS,
        loaded: true,
        loadedCwds: EMPTY_CWDS,
      });
      return;
    }
    if (latestTargets.current.length === 0) {
      setState({
        scopeKey,
        targetKey,
        alerts: EMPTY_ALERTS,
        loaded: false,
        loadedCwds: EMPTY_CWDS,
      });
      return;
    }
    const activeCwds = new Set(latestTargets.current.map((t) => t.cwd));
    setState((prev) => {
      const retained =
        prev.scopeKey === scopeKey
          ? prev.alerts.filter((alert) => activeCwds.has(alert.workspaceCwd))
          : EMPTY_ALERTS;
      const retainedLoaded =
        prev.scopeKey === scopeKey
          ? prev.loadedCwds.filter((cwd) => activeCwds.has(cwd))
          : EMPTY_CWDS;
      return {
        scopeKey,
        targetKey,
        alerts: retained.length > 0 ? retained : EMPTY_ALERTS,
        loaded: false,
        loadedCwds: retainedLoaded.length > 0 ? retainedLoaded : EMPTY_CWDS,
      };
    });
    let cancelled = false;
    let inFlight = false;
    const activeControllers = new Set<AbortController>();
    const headers: Record<string, string> = token
      ? { Authorization: `Bearer ${token}` }
      : {};
    const isHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const refresh = async (opts?: { skipIfHidden?: boolean }) => {
      if (cancelled || inFlight) return;
      if (opts?.skipIfHidden && isHidden()) return;
      inFlight = true;
      try {
        const results = await Promise.all(
          latestTargets.current.map(async (target) => {
            const controller = new AbortController();
            activeControllers.add(controller);
            const timeout = setTimeout(
              () => controller.abort(),
              CI_GUARD_ALERT_REQUEST_TIMEOUT_MS,
            );
            try {
              const res = await fetcher(
                buildStatusUrl(baseUrl ?? '', target.id),
                { headers, signal: controller.signal },
              );
              if (!res.ok) {
                return { target, ok: false as const, status: res.status };
              }
              const status = (await res.json()) as DaemonAutofixCiStatus;
              return {
                target,
                ok: true as const,
                alert: mapCiGuardStatusToAlert(target.cwd, status),
              };
            } catch {
              return { target, ok: false as const, status: undefined };
            } finally {
              clearTimeout(timeout);
              activeControllers.delete(controller);
            }
          }),
        );
        if (cancelled) return;
        setState((prev) => {
          const prevForScope = prev.scopeKey === scopeKey ? prev.alerts : [];
          const nextLoadedSet = new Set<string>(
            prev.scopeKey === scopeKey ? prev.loadedCwds : [],
          );
          const alerts: EventInboxCiGuardAlert[] = [];
          for (const result of results) {
            if (result.ok) {
              nextLoadedSet.add(result.target.cwd);
              if (result.alert) alerts.push(result.alert);
              continue;
            }
            const authoritativeRejection =
              result.status !== undefined &&
              result.status >= 400 &&
              result.status < 500 &&
              result.status !== 408 &&
              result.status !== 429;
            if (authoritativeRejection) {
              nextLoadedSet.add(result.target.cwd);
              continue;
            }
            // Keep the last known alert for this workspace on a transient
            // failed poll instead of silently resolving it away.
            for (const stale of prevForScope) {
              if (stale.workspaceCwd === result.target.cwd) {
                alerts.push(stale);
              }
            }
          }
          const nextLoadedCwds = [...nextLoadedSet];
          return {
            scopeKey,
            targetKey,
            alerts: alerts.length > 0 ? alerts : EMPTY_ALERTS,
            loaded: true,
            loadedCwds: nextLoadedCwds.length > 0 ? nextLoadedCwds : EMPTY_CWDS,
          };
        });
      } finally {
        inFlight = false;
      }
    };
    void refresh({ skipIfHidden: true });
    const interval = setInterval(() => {
      void refresh({ skipIfHidden: true });
    }, CI_GUARD_ALERT_REFRESH_MS);
    const onFocus = () => {
      void refresh({ skipIfHidden: true });
    };
    const onVisibility = () => {
      if (!isHidden()) void refresh();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      cancelled = true;
      clearInterval(interval);
      for (const controller of activeControllers) {
        controller.abort();
      }
      activeControllers.clear();
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [baseUrl, enabled, refreshNonce, restFetch, scopeKey, targetKey, token]);

  // Project synchronously for the current render's scope/target props with
  // memoized stable array references so callers never observe a 1-frame stale
  // alerts/loaded pair or trigger effect loops after prop changes.
  return useMemo(() => {
    if (!enabled) {
      return {
        alerts: EMPTY_ALERTS,
        loaded: true,
        loadedCwds: EMPTY_CWDS,
        scopeKey,
      };
    }
    if (targets.length === 0) {
      return {
        alerts: EMPTY_ALERTS,
        loaded: false,
        loadedCwds: EMPTY_CWDS,
        scopeKey,
      };
    }
    if (state.scopeKey !== scopeKey) {
      return {
        alerts: EMPTY_ALERTS,
        loaded: false,
        loadedCwds: EMPTY_CWDS,
        scopeKey,
      };
    }
    if (state.targetKey !== targetKey) {
      const activeCwds = new Set(targets.map((t) => t.cwd));
      const filtered = state.alerts.filter((alert) =>
        activeCwds.has(alert.workspaceCwd),
      );
      const filteredLoaded = state.loadedCwds.filter((cwd) =>
        activeCwds.has(cwd),
      );
      return {
        alerts: filtered.length > 0 ? filtered : EMPTY_ALERTS,
        loaded: false,
        loadedCwds: filteredLoaded.length > 0 ? filteredLoaded : EMPTY_CWDS,
        scopeKey,
      };
    }
    return {
      alerts: state.alerts,
      loaded: state.loaded,
      loadedCwds: state.loadedCwds,
      scopeKey,
    };
  }, [enabled, scopeKey, state, targetKey, targets]);
}
