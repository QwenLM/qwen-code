/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSessionSummary,
  DaemonSessionTitleSuggestionReason,
  DaemonSessionTitleSuggestionResult,
} from '@qwen-code/sdk/daemon';

export const SESSION_TITLE_SUGGESTION_CAPABILITY = 'session_title_suggestion';

export type SessionTitleSuggestionHandler = (
  signal: AbortSignal,
) => Promise<DaemonSessionTitleSuggestionResult>;

export function isSessionTitleSuggestionSupported(
  capabilities?: Pick<DaemonCapabilities, 'features'> | null,
): boolean {
  return Boolean(
    capabilities?.features?.includes(SESSION_TITLE_SUGGESTION_CAPABILITY),
  );
}

export function describeSessionTitleSuggestionFailure(
  reason: DaemonSessionTitleSuggestionReason | undefined,
  t: (key: string) => string,
): string {
  switch (reason) {
    case 'empty_history':
      return t('sidebar.renameAiSuggestEmpty');
    case 'transcript_too_large':
      return t('sidebar.renameAiSuggestTooLarge');
    default:
      return t('sidebar.renameAiSuggestFailed');
  }
}

export function createSidebarSessionTitleSuggester(
  client: Pick<
    DaemonClient,
    'suggestSessionTitle' | 'suggestStandaloneSessionTitle' | 'workspaceByCwd'
  >,
  capabilities: Pick<DaemonCapabilities, 'features'> | null | undefined,
  session: Pick<DaemonSessionSummary, 'sessionId' | 'sourceType'>,
  workspaceCwd?: string,
  standalone?: boolean,
): SessionTitleSuggestionHandler | undefined {
  if (!isSessionTitleSuggestionSupported(capabilities)) {
    return undefined;
  }
  if (session.sourceType === 'qwen-live') {
    return undefined;
  }
  if (standalone || session.sourceType === 'standalone') {
    return (signal) =>
      client.suggestStandaloneSessionTitle(session.sessionId, { signal });
  }
  const useWorkspaceRoute =
    Boolean(workspaceCwd) &&
    Boolean(capabilities?.features?.includes('workspace_qualified_rest_core'));
  return (signal) =>
    useWorkspaceRoute
      ? client
          .workspaceByCwd(workspaceCwd!)
          .suggestSessionTitle(session.sessionId, { signal })
      : client.suggestSessionTitle(session.sessionId, { signal });
}

export function useSidebarSessionTitleSuggester(
  client: Pick<
    DaemonClient,
    'suggestSessionTitle' | 'suggestStandaloneSessionTitle' | 'workspaceByCwd'
  >,
  capabilities: Pick<DaemonCapabilities, 'features'> | null | undefined,
  getSessionWorkspaceCwd: (session: DaemonSessionSummary) => string | undefined,
) {
  return useCallback(
    (target: DaemonSessionSummary, isStandalone?: boolean) =>
      createSidebarSessionTitleSuggester(
        client,
        capabilities,
        target,
        getSessionWorkspaceCwd(target),
        isStandalone,
      ),
    [client, capabilities, getSessionWorkspaceCwd],
  );
}
