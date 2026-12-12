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
 * carries no session summary, so the view gates its diagnostics reads on the
 * provider surface; the entry itself gates on the transcript read surface.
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
        session={
          host.capabilities ? { capabilities: host.capabilities } : undefined
        }
      />
    ),
  };
}
