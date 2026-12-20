/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PropsWithChildren } from 'react';
import {
  useActions,
  useConnection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  SessionShellDetailsProvider,
  type UseShellDetailsValueOptions,
} from '../shellDetailsContext';
import {
  MonitorDetailsProvider,
  type OpenMonitorDetails,
} from '../monitorDetailsContext';

export function SessionDetailsHost({
  tasks,
  monitorDetailsSupported,
  onOpenMonitor,
  onOpenShell,
  children,
}: PropsWithChildren<{
  tasks: UseShellDetailsValueOptions['tasks'];
  monitorDetailsSupported: boolean;
  onOpenMonitor: OpenMonitorDetails;
  onOpenShell?: UseShellDetailsValueOptions['onOpenShell'];
}>) {
  const connection = useConnection();
  const sessionActions = useActions();
  return (
    <SessionShellDetailsProvider
      tasks={tasks}
      sessionId={connection.sessionId}
      sessionActions={sessionActions}
      onOpenShell={onOpenShell}
    >
      {monitorDetailsSupported ? (
        <MonitorDetailsProvider onOpen={onOpenMonitor}>
          {children}
        </MonitorDetailsProvider>
      ) : (
        children
      )}
    </SessionShellDetailsProvider>
  );
}
