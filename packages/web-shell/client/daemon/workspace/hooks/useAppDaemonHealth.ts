/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import { getDaemonDiskCopy } from '../../../components/dialogs/daemon-disk-copy';
import { resolveMobileMenuAlert } from '../../../components/sidebar/SidebarHealthStrips';
import type { WebShellLanguage } from '../../../i18n-language';
import {
  useDaemonOverloadPause,
  type OverloadRefusal,
} from './useDaemonOverloadPause.js';

export interface UseAppDaemonHealthOptions {
  daemonAvailable: boolean;
  statusPanelOpen: boolean;
  managedMode: boolean;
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
    syncDaemonSummary,
    setStatusDialogPolling,
    mobileMenuAlert,
  };
}
