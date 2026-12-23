/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type {
  BindSessionPrPayload,
  UnbindSessionPrPayload,
} from '../dialogs/BindSessionPrDialogContent';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

export interface ManagedGitHubPrsWorkspace {
  workspaceId: string;
  label: string;
  cwdRelative?: string;
}

export interface ManagedSessionPrActions {
  onBindPr?: () => void;
  onRefreshPrs?: () => void;
}

export interface UseManagedGitHubPrsOptions {
  provider: ManagedAgentProvider;
  interactive: boolean;
  clientId: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  setSessions: Dispatch<SetStateAction<ManagedAgentSessionSummary[]>>;
  setListRevision: Dispatch<SetStateAction<number>>;
}

export function useManagedGitHubPrs({
  provider,
  interactive,
  clientId,
  t,
  setSessions,
  setListRevision,
}: UseManagedGitHubPrsOptions) {
  const [githubPrsWorkspace, setGithubPrsWorkspace] =
    useState<ManagedGitHubPrsWorkspace>();
  const [bindPrTarget, setBindPrTarget] =
    useState<ManagedAgentSessionSummary>();
  const [bindPrBusy, setBindPrBusy] = useState(false);
  const [unbindingPrNumber, setUnbindingPrNumber] = useState<number | null>(
    null,
  );
  const [bindPrError, setBindPrError] = useState<string | undefined>();
  useEffect(() => {
    setGithubPrsWorkspace(undefined);
    setBindPrTarget(undefined);
    setBindPrError(undefined);
  }, [provider]);

  const applySessionPrs = useCallback(
    (
      targetSessionId: string,
      nextPrs: NonNullable<ManagedAgentSessionSummary['prs']>,
    ) => {
      setSessions((rows) =>
        rows.map((row) =>
          row.sessionId === targetSessionId
            ? { ...row, prs: nextPrs.length > 0 ? nextPrs : undefined }
            : row,
        ),
      );
      setBindPrTarget((prev) =>
        prev && prev.sessionId === targetSessionId
          ? { ...prev, prs: nextPrs.length > 0 ? nextPrs : undefined }
          : prev,
      );
      setListRevision((current) => current + 1);
    },
    [setListRevision, setSessions],
  );

  const handleBindSessionPr = useCallback(
    async (pr: BindSessionPrPayload | { ref: string }) => {
      if (!bindPrTarget || !provider.githubPrs) return;
      setBindPrBusy(true);
      setBindPrError(undefined);
      try {
        const res = await provider.githubPrs.bindSessionPr(
          'ref' in pr
            ? { sessionId: bindPrTarget.sessionId, ref: pr.ref }
            : {
                sessionId: bindPrTarget.sessionId,
                number: pr.number,
                url: pr.url,
                ...(pr.state ? { state: pr.state } : {}),
              },
          { clientId },
        );
        applySessionPrs(bindPrTarget.sessionId, res.prs);
        setBindPrTarget(undefined);
      } catch (err) {
        setBindPrError(
          err instanceof Error
            ? `${t('sessionsOverview.bindPrFailed')}: ${err.message}`
            : t('sessionsOverview.bindPrFailed'),
        );
      } finally {
        setBindPrBusy(false);
      }
    },
    [applySessionPrs, bindPrTarget, clientId, provider.githubPrs, t],
  );

  const handleUnbindSessionPr = useCallback(
    async (pr: UnbindSessionPrPayload) => {
      if (!bindPrTarget || !provider.githubPrs) return;
      setUnbindingPrNumber(pr.number);
      setBindPrError(undefined);
      try {
        const res = await provider.githubPrs.unbindSessionPr(
          {
            sessionId: bindPrTarget.sessionId,
            number: pr.number,
            ...(pr.url ? { url: pr.url } : {}),
          },
          { clientId },
        );
        applySessionPrs(bindPrTarget.sessionId, res.prs);
      } catch (err) {
        setBindPrError(
          err instanceof Error
            ? `${t('sessionsOverview.unbindPrFailed')}: ${err.message}`
            : t('sessionsOverview.unbindPrFailed'),
        );
      } finally {
        setUnbindingPrNumber(null);
      }
    },
    [applySessionPrs, bindPrTarget, clientId, provider.githubPrs, t],
  );

  const handleRefreshSessionPrs = useCallback(
    async (target: ManagedAgentSessionSummary) => {
      if (!provider.githubPrs) return;
      try {
        const res = await provider.githubPrs.refreshSessionPrs(
          target.sessionId,
          { clientId },
        );
        applySessionPrs(target.sessionId, res.prs);
      } catch {
        // Non-blocking refresh; keep existing bound PRs visible.
      }
    },
    [applySessionPrs, clientId, provider.githubPrs],
  );

  const sessionActions = useCallback(
    (session: ManagedAgentSessionSummary): ManagedSessionPrActions => {
      if (!interactive || !provider.githubPrs) return {};
      return {
        onBindPr: () => {
          setBindPrError(undefined);
          setBindPrTarget(session);
        },
        onRefreshPrs:
          session.prs && session.prs.length > 0
            ? () => void handleRefreshSessionPrs(session)
            : undefined,
      };
    },
    [handleRefreshSessionPrs, interactive, provider.githubPrs],
  );

  const openWorkspace =
    interactive && provider.githubPrs
      ? (workspaceId: string, label: string, cwdRelative?: string) =>
          setGithubPrsWorkspace({ workspaceId, label, cwdRelative })
      : undefined;

  return {
    githubPrs: provider.githubPrs,
    storageKey: provider.storageKey,
    clientId,
    interactive,
    githubPrsWorkspace,
    bindPrTarget,
    bindPrBusy,
    unbindingPrNumber,
    bindPrError,
    sessionActions,
    openWorkspace,
    bind: handleBindSessionPr,
    unbind: handleUnbindSessionPr,
    closeWorkspace: () => setGithubPrsWorkspace(undefined),
    closeBind: () => {
      setBindPrTarget(undefined);
      setBindPrError(undefined);
    },
  };
}

export type ManagedGitHubPrsController = ReturnType<typeof useManagedGitHubPrs>;
