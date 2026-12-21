/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import { useSession } from '@qwen-code/web-shell/daemon-react-sdk';

function useSidePaneSessionPresence(sessionId: string): {
  live: boolean;
  archived: boolean;
} {
  const { connection } = useSession();
  return {
    live:
      connection.status === 'connected' && connection.sessionId === sessionId,
    archived:
      connection.sessionArchived === true &&
      connection.status === 'disconnected' &&
      connection.sessionId === undefined,
  };
}

export function SidePaneLiveReporter({
  reportKey,
  sessionId,
  onReport,
}: {
  reportKey: string;
  sessionId: string;
  onReport: (reportKey: string, live: boolean) => void;
}) {
  const { live } = useSidePaneSessionPresence(sessionId);
  useEffect(() => {
    onReport(reportKey, live);
    return () => onReport(reportKey, false);
  }, [live, onReport, reportKey]);
  return null;
}

export function SidePaneArchivedReporter({
  reportKey,
  sessionId,
  onReport,
}: {
  reportKey: string;
  sessionId: string;
  onReport: (reportKey: string, archived: boolean) => void;
}) {
  const { archived } = useSidePaneSessionPresence(sessionId);
  useEffect(() => {
    onReport(reportKey, archived);
    return () => onReport(reportKey, false);
  }, [archived, onReport, reportKey]);
  return null;
}
