/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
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
    case 'no_model':
      return t('sidebar.renameAiSuggestNoModel');
    case 'rate_limited':
      return t('sidebar.renameAiSuggestRateLimited');
    case 'auth_error':
      return t('sidebar.renameAiSuggestAuthError');
    case 'network_error':
      return t('sidebar.renameAiSuggestNetworkError');
    case 'timeout':
      return t('sidebar.renameAiSuggestTimeout');
    case 'invalid_response':
      return t('sidebar.renameAiSuggestInvalidResponse');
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
): SessionTitleSuggestionHandler | undefined {
  if (!isSessionTitleSuggestionSupported(capabilities)) {
    return undefined;
  }
  if (session.sourceType === 'qwen-live') {
    return undefined;
  }
  if (session.sourceType === 'standalone') {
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
    (target: DaemonSessionSummary) =>
      createSidebarSessionTitleSuggester(
        client,
        capabilities,
        target,
        getSessionWorkspaceCwd(target),
      ),
    [client, capabilities, getSessionWorkspaceCwd],
  );
}

export interface UseSessionTitleSuggestionOptions {
  onSuggestTitle?: SessionTitleSuggestionHandler;
  inputRef: RefObject<HTMLInputElement | null>;
  disabled?: boolean;
  t: (key: string) => string;
  onStart?: () => void;
  onAccept: (title: string) => void;
  onError?: (err: unknown, fallbackMessage: string) => void;
}

/**
 * Shared state machine for on-demand AI title generation inside inline and
 * dialog rename surfaces: manages abort/rAF lifecycles, preserves input focus
 * across button disable, trims/caps drafts, and ignores stale late responses.
 */
export function useSessionTitleSuggestion({
  onSuggestTitle,
  inputRef,
  disabled = false,
  t,
  onStart,
  onAccept,
  onError,
}: UseSessionTitleSuggestionOptions) {
  const [suggesting, setSuggesting] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const rafRef = useRef<number | null>(null);

  const cancelPendingFocus = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const cancelSuggest = useCallback(() => {
    cancelPendingFocus();
    const active = abortRef.current;
    if (active) {
      abortRef.current = null;
      active.abort();
    }
    setSuggesting(false);
  }, [cancelPendingFocus]);

  useEffect(
    () => () => {
      cancelPendingFocus();
      abortRef.current?.abort();
      abortRef.current = null;
    },
    [cancelPendingFocus],
  );

  const handleSuggest = async () => {
    if (!onSuggestTitle || suggesting || disabled) return;
    cancelPendingFocus();
    // Keep focus inside the input so disabling the button cannot drop focus
    // to document.body (which would also trigger blur-to-cancel on inline forms).
    inputRef.current?.focus();
    onStart?.();
    const controller = new AbortController();
    abortRef.current = controller;
    setSuggesting(true);
    try {
      const result = await onSuggestTitle(controller.signal);
      if (controller.signal.aborted || abortRef.current !== controller) return;
      abortRef.current = null;
      setSuggesting(false);
      const suggested = result.title?.trim() ?? '';
      if (suggested) {
        onAccept(suggested.slice(0, 256));
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          inputRef.current?.focus();
          inputRef.current?.select();
        });
      } else if (result.reason !== 'aborted') {
        onError?.(
          null,
          describeSessionTitleSuggestionFailure(result.reason, t),
        );
      }
    } catch (err) {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      abortRef.current = null;
      setSuggesting(false);
      onError?.(err, t('sidebar.renameAiSuggestFailed'));
    }
  };

  return {
    suggesting,
    cancelSuggest,
    handleSuggest,
    suggestLabel: suggesting
      ? t('sidebar.renameAiSuggesting')
      : t('sidebar.renameAiSuggest'),
  };
}
