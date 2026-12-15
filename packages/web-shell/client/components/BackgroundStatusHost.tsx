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
  ShellDetailsOpenerProvider,
  type ShellDetailsOpener,
} from '../shellDetailsContext';
import {
  SubagentDetailHostProvider,
  useSubagentDetailHostValue,
} from './artifacts/SubagentOverviewBar';

type SubagentHostArgs = Parameters<typeof useSubagentDetailHostValue>;

export function BackgroundStatusHost({
  agentTasks,
  getMessages,
  messageListRef,
  revealStore,
  setTasksRefresh,
  onOpenShell,
  children,
}: PropsWithChildren<{
  agentTasks: SubagentHostArgs[0];
  getMessages: SubagentHostArgs[2];
  messageListRef: SubagentHostArgs[3];
  revealStore: SubagentHostArgs[4];
  setTasksRefresh: SubagentHostArgs[6];
  onOpenShell?: ShellDetailsOpener;
}>) {
  const connection = useConnection();
  const sessionActions = useActions();
  const subagentHostValue = useSubagentDetailHostValue(
    agentTasks,
    connection.sessionId,
    getMessages,
    messageListRef,
    revealStore,
    sessionActions,
    setTasksRefresh,
  );
  return (
    <ShellDetailsOpenerProvider onOpenShell={onOpenShell}>
      <SubagentDetailHostProvider value={subagentHostValue}>
        {children}
      </SubagentDetailHostProvider>
    </ShellDetailsOpenerProvider>
  );
}
