/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ListTreeIcon } from 'lucide-react';
import shellStyles from '../components/artifacts/ArtifactPanel.module.css';
import type { ManagedRightPanelContribution } from '../components/managed/ManagedRightPanel';
import { ManagedTrajectoryView } from './ManagedTrajectoryView';

/**
 * The S3 contribution to the shared Managed right panel: one entry, owned
 * here, rendering the same trajectory panel the daemon entry uses. The host
 * carries the session capability declarations (undefined while the summary
 * loads); they are forwarded to the view for server-declared gating, with the
 * provider diagnostics surface as the loading-window fallback. The entry
 * itself gates on the transcript read surface.
 */
export function managedTrajectoryContribution(
  t: (key: string) => string,
): ManagedRightPanelContribution {
  return {
    kind: 'trajectory',
    title: t('trajectory.title'),
    hint: t('trajectory.description'),
    icon: <ListTreeIcon className={shellStyles.tabIconSvg} strokeWidth={1.6} />,
    tabId: () => 'trajectory',
    render: (_tab, host) => (
      <ManagedTrajectoryView
        provider={host.provider}
        sessionId={host.sessionId}
        clientId={host.clientId}
        active={host.active}
        navigation={host.trajectoryNavigation}
        buildTraceUrl={host.buildTraceUrl}
        session={
          host.capabilities ? { capabilities: host.capabilities } : undefined
        }
      />
    ),
  };
}
