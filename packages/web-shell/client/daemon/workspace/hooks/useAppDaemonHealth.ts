/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DaemonStatusReportLevel } from '@qwen-code/sdk/daemon';
import { getDaemonToken } from '../../../config/daemon';
import { createDaemonRestRequest } from '../../rest-request.js';
import { useOptionalDaemonWorkspace } from '../DaemonWorkspaceProvider.js';
import { getDaemonDiskCopy } from '../../../components/dialogs/daemon-disk-copy';
import {
  combineDaemonStatusWithManagedOps,
  deriveManagedLocalOpsIssues,
  fetchManagedLocalOpsStatus,
  managedOpsHealthLevel,
  type ManagedLocalOpsSyncUpdate,
} from '../../../components/managed/managed-local-ops-diagnostics';
import { resolveMobileMenuAlert } from '../../../components/sidebar/SidebarHealthStrips';
import type { WebShellLanguage } from '../../../i18n-language';
import { hasManagedAppMarker } from '../../../utils/managed-app-marker';
import {
  useDaemonOverloadPause,
  type OverloadRefusal,
} from './useDaemonOverloadPause.js';

const MANAGED_LOCAL_OPS_SIDEBAR_POLL_MS = 15_000;

export interface UseAppDaemonHealthOptions {
  daemonAvailable: boolean;
  statusPanelOpen: boolean;
  managedMode: boolean;
  managedLocalOpsEnabled?: boolean;
  mobileDrawerOpen: boolean;
  selectedLanguage: WebShellLanguage;
  overloadRefusal: OverloadRefusal | null;
  onOverloadRefusalExpired: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

/**
 * Coordinates the single App-level lightweight daemon health poll with
 * `DaemonStatusDialog` (suspending only while the dialog's own 5 s poller is
 * running), and derives the overload, disk-space, live-announcement, and
 * mobile-hamburger alert projections consumed by `App.tsx`.
 */
export function useAppDaemonHealth({
  daemonAvailable,
  statusPanelOpen,
  managedMode,
  managedLocalOpsEnabled = hasManagedAppMarker(),
  mobileDrawerOpen,
  selectedLanguage,
  overloadRefusal,
  onOverloadRefusalExpired,
  t,
}: UseAppDaemonHealthOptions) {
  const [statusDialogPolling, setStatusDialogPolling] = useState(true);
  // Reset when leaving the status pane so reopening suspends immediately
  // without a one-render duplicate mount fetch before the dialog's effect runs.
  useEffect(() => {
    if (!statusPanelOpen) setStatusDialogPolling(true);
  }, [statusPanelOpen]);

  const workspace = useOptionalDaemonWorkspace();
  const workspaceBaseUrl = workspace?.baseUrl;
  const workspaceToken = workspace?.token;
  const workspaceClient = workspace?.client;
  const [managedOpsState, setManagedOpsState] =
    useState<ManagedLocalOpsSyncUpdate>({
      status: null,
      error: null,
      hidden: false,
    });
  const managedOpsHiddenRef = useRef(false);
  managedOpsHiddenRef.current = managedOpsState.hidden;

  const syncManagedLocalOps = useCallback(
    (update: ManagedLocalOpsSyncUpdate) => {
      managedOpsHiddenRef.current = update.hidden;
      setManagedOpsState(update);
    },
    [],
  );

  const prevManagedBaseUrlRef = useRef(workspaceBaseUrl);
  const managedOpsPollActive =
    managedLocalOpsEnabled &&
    daemonAvailable &&
    !(statusPanelOpen && statusDialogPolling);

  useEffect(() => {
    if (prevManagedBaseUrlRef.current !== workspaceBaseUrl) {
      prevManagedBaseUrlRef.current = workspaceBaseUrl;
      managedOpsHiddenRef.current = false;
      setManagedOpsState({ status: null, error: null, hidden: false });
    }
    if (!managedLocalOpsEnabled || !daemonAvailable) {
      managedOpsHiddenRef.current = false;
      setManagedOpsState({ status: null, error: null, hidden: false });
      return undefined;
    }
    if (
      !managedOpsPollActive ||
      workspaceBaseUrl === undefined ||
      managedOpsHiddenRef.current
    ) {
      return undefined;
    }

    const requester = createDaemonRestRequest(
      workspaceBaseUrl,
      workspaceToken || getDaemonToken(),
      workspaceClient,
    );
    let cancelled = false;
    let inFlight = false;
    let abortController: AbortController | null = null;
    let timer: number | undefined;

    const pollOnce = async () => {
      if (
        cancelled ||
        inFlight ||
        managedOpsHiddenRef.current ||
        document.hidden
      ) {
        return;
      }
      inFlight = true;
      abortController?.abort();
      const controller = new AbortController();
      abortController = controller;
      try {
        const result = await fetchManagedLocalOpsStatus(
          requester,
          controller.signal,
        );
        if (cancelled || controller.signal.aborted) return;
        if (result.kind === 'not_found') {
          managedOpsHiddenRef.current = true;
          if (timer !== undefined) {
            window.clearInterval(timer);
            timer = undefined;
          }
          setManagedOpsState({ status: null, error: null, hidden: true });
        } else if (result.kind === 'ok') {
          managedOpsHiddenRef.current = false;
          setManagedOpsState({
            status: result.data,
            error: null,
            hidden: false,
          });
        } else {
          managedOpsHiddenRef.current = false;
          setManagedOpsState((prev) => ({
            status: prev.status,
            error: result.message,
            hidden: false,
          }));
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        setManagedOpsState((prev) => ({
          status: prev.status,
          error: message,
          hidden: false,
        }));
      } finally {
        inFlight = false;
      }
    };

    void pollOnce();
    timer = window.setInterval(() => {
      void pollOnce();
    }, MANAGED_LOCAL_OPS_SIDEBAR_POLL_MS);
    const onVisibility = () => {
      if (!document.hidden) void pollOnce();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
      document.removeEventListener('visibilitychange', onVisibility);
      abortController?.abort();
    };
  }, [
    managedLocalOpsEnabled,
    daemonAvailable,
    managedOpsPollActive,
    workspaceBaseUrl,
    workspaceToken,
    workspaceClient,
  ]);

  const {
    paused: overloadPaused,
    pollOverloaded,
    loadAdmission: pollLoadAdmission,
    hostMemory: pollHostMemory,
    diskSpace: pollDiskSpace,
    refusalMessage: overloadRefusalMessage,
    healthStatus: daemonHealthStatus,
    issueCount: daemonIssueCount,
    issues: daemonIssues,
    syncSummary: syncDaemonSummary,
  } = useDaemonOverloadPause({
    enabled: daemonAvailable,
    suspended: statusPanelOpen && statusDialogPolling,
    refusal: overloadRefusal,
    onRefusalExpired: onOverloadRefusalExpired,
  });

  const managedOpsIssues = useMemo(
    () =>
      managedLocalOpsEnabled
        ? deriveManagedLocalOpsIssues(
            managedOpsState.status,
            managedOpsState.error,
            managedOpsState.hidden,
          )
        : [],
    [
      managedLocalOpsEnabled,
      managedOpsState.status,
      managedOpsState.error,
      managedOpsState.hidden,
    ],
  );
  const managedOpsIssuesCount = managedOpsIssues.length;
  const managedOpsLevel = managedLocalOpsEnabled
    ? managedOpsHealthLevel(
        managedOpsState.status,
        managedOpsState.error,
        managedOpsState.hidden,
        managedOpsIssues,
      )
    : undefined;
  const sidebarDaemonHealthStatus: DaemonStatusReportLevel | undefined =
    !daemonAvailable
      ? undefined
      : managedMode
        ? managedOpsLevel
        : daemonHealthStatus
          ? managedLocalOpsEnabled
            ? combineDaemonStatusWithManagedOps(
                daemonHealthStatus,
                managedOpsState.status,
                managedOpsState.error,
                managedOpsState.hidden,
                managedOpsIssues,
              )
            : daemonHealthStatus
          : managedOpsLevel;
  const sidebarDaemonIssueCount = !daemonAvailable
    ? 0
    : managedMode
      ? managedOpsIssuesCount
      : daemonIssueCount + managedOpsIssuesCount;

  const activeLoadAdmission = managedMode ? undefined : pollLoadAdmission;
  const activeHostMemory = managedMode ? undefined : pollHostMemory;
  const activeDiskSpace = managedMode ? undefined : pollDiskSpace;
  const activeResourceHealth = useMemo(
    () =>
      managedMode
        ? undefined
        : {
            loadAdmission: activeLoadAdmission,
            hostMemory: activeHostMemory,
            diskSpace: activeDiskSpace,
          },
    [managedMode, activeLoadAdmission, activeHostMemory, activeDiskSpace],
  );
  const overloadDetail =
    pollOverloaded && pollLoadAdmission
      ? t('sidebar.overloadDetail', {
          ratio: pollLoadAdmission.loadRatio.toFixed(2),
          lag: Math.round(pollLoadAdmission.eventLoopLagP99Ms),
          reason: pollLoadAdmission.reason ?? 'unknown',
        })
      : overloadRefusalMessage;
  const overloadHintSource: 'poll' | 'refusal' | undefined =
    pollOverloaded && pollLoadAdmission
      ? 'poll'
      : overloadRefusalMessage
        ? 'refusal'
        : undefined;

  // Stable onset announcement for poll-driven overload and disk space alerts:
  // omits volatile numbers and stays empty on refusal-only pauses where
  // pushToast already announces via ToastHost (R1-8 / R3-7).
  const diskLiveAnnouncement =
    activeDiskSpace?.enabled && activeDiskSpace.level !== 'ok'
      ? activeDiskSpace.level === 'critical'
        ? getDaemonDiskCopy(selectedLanguage).liveOnsetCritical
        : getDaemonDiskCopy(selectedLanguage).liveOnsetWarning
      : '';
  const overloadLiveAnnouncement = [
    pollOverloaded && !managedMode ? t('sidebar.overloadPaused') : '',
    diskLiveAnnouncement,
  ]
    .filter(Boolean)
    .join(' ');

  const mobileMenuAlert = resolveMobileMenuAlert({
    baseLabel: t('sidebar.toggleMenu'),
    enabled: !managedMode && !mobileDrawerOpen,
    overloadPaused,
    hostMemory: activeHostMemory,
    diskSpace: activeDiskSpace,
    language: selectedLanguage,
  });

  return {
    overloadPaused,
    overloadDetail,
    overloadHintSource,
    overloadLiveAnnouncement,
    activeLoadAdmission,
    activeHostMemory,
    activeDiskSpace,
    activeResourceHealth,
    daemonHealthStatus,
    daemonIssueCount,
    daemonIssues,
    sidebarDaemonHealthStatus,
    sidebarDaemonIssueCount,
    syncDaemonSummary,
    syncManagedLocalOps,
    setStatusDialogPolling,
    mobileMenuAlert,
  };
}
