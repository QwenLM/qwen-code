/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { useI18n } from '../../i18n';
import {
  hasLiveWork,
  sessionBlocksDelete,
} from '../../session-catalog/session-live-work';

export function useSessionDeleteState(
  connection: ReturnType<typeof useConnection>,
  currentSessionRunning: boolean | undefined,
  t: ReturnType<typeof useI18n>['t'],
) {
  const standaloneDeleteReady =
    connection.status === 'connected' &&
    Boolean(connection.clientId) &&
    !connection.error &&
    !connection.loadingTranscript &&
    !connection.catchingUp;
  return useCallback(
    (
      session: DaemonSessionSummary,
      isCurrent: boolean,
      isCurrentStandalone: boolean,
      busy: boolean,
    ) => {
      const notReady = isCurrentStandalone && !standaloneDeleteReady;
      const standaloneRunning =
        isCurrentStandalone && currentSessionRunning === true;
      const blocked =
        sessionBlocksDelete(session, isCurrent) || standaloneRunning;
      return {
        deleteDisabled: busy || notReady || blocked,
        deleteDisabledTitle: notReady
          ? t('sidebar.currentStandaloneNotReady')
          : isCurrent && (standaloneRunning || hasLiveWork(session))
            ? t('sidebar.currentDeleteDisabled')
            : blocked
              ? t('sidebar.deleteRunningDisabled')
              : undefined,
      };
    },
    [currentSessionRunning, standaloneDeleteReady, t],
  );
}
