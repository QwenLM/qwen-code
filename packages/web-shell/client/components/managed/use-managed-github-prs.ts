/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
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
  preview?: boolean;
}

export interface ManagedSessionPrActions {
  onBindPr?: (trigger?: HTMLButtonElement | null) => void;
  onRefreshPrs?: () => void;
}

export interface UseManagedGitHubPrsOptions {
  provider: ManagedAgentProvider;
  workspaceId?: string;
  interactive: boolean;
  clientId: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
  setSessions: Dispatch<SetStateAction<ManagedAgentSessionSummary[]>>;
  setListRevision: Dispatch<SetStateAction<number>>;
  applyOpenSessionPrs?: (
    sessionId: string,
    prs: NonNullable<ManagedAgentSessionSummary['prs']>,
  ) => void;
}

export function useManagedGitHubPrs({
  provider,
  workspaceId: selectedWorkspaceId,
  interactive,
  clientId,
  t,
  setSessions,
  setListRevision,
  applyOpenSessionPrs,
}: UseManagedGitHubPrsOptions) {
  const api = provider.githubPrs?.preview;
  const scope = useMemo(
    () => ({ provider, clientId, selectedWorkspaceId, interactive, api }),
    [provider, clientId, selectedWorkspaceId, interactive, api],
  );
  const [githubPrsWorkspace, setGithubPrsWorkspace] = useState<
    ManagedGitHubPrsWorkspace & {
      scope: typeof scope;
      previewTrigger?: React.RefObject<HTMLElement | null>;
      githubPrListCache?: boolean;
      githubPrPreviewCache?: boolean;
    }
  >();
  useEffect(() => setGithubPrsWorkspace(undefined), [scope]);
  const [bindPrTarget, setBindPrTarget] =
    useState<ManagedAgentSessionSummary>();
  const [bindPrBusy, setBindPrBusy] = useState(false);
  const [unbindingPrNumber, setUnbindingPrNumber] = useState<number | null>(
    null,
  );
  const [bindPrError, setBindPrError] = useState<string | undefined>();
  const bindPrTriggerRef = useRef<HTMLButtonElement | null>(null);
  const requestToken = useRef(0);
  useEffect(() => {
    requestToken.current += 1;
    setBindPrTarget(undefined);
    setBindPrError(undefined);
    setBindPrBusy(false);
    setUnbindingPrNumber(null);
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
      applyOpenSessionPrs?.(targetSessionId, nextPrs);
      setListRevision((current) => current + 1);
    },
    [applyOpenSessionPrs, setListRevision, setSessions],
  );

  const handleBindSessionPr = useCallback(
    async (pr: BindSessionPrPayload | { ref: string }) => {
      if (!bindPrTarget || !provider.githubPrs) return;
      const target = bindPrTarget;
      const token = requestToken.current + 1;
      requestToken.current = token;
      setBindPrBusy(true);
      setBindPrError(undefined);
      try {
        const res = await provider.githubPrs.bindSessionPr(
          'ref' in pr
            ? { sessionId: target.sessionId, ref: pr.ref }
            : {
                sessionId: target.sessionId,
                number: pr.number,
                url: pr.url,
                ...(pr.state ? { state: pr.state } : {}),
              },
          { clientId },
        );
        applySessionPrs(target.sessionId, res.prs);
        if (requestToken.current === token) {
          setBindPrTarget(undefined);
        }
      } catch (err) {
        if (requestToken.current === token) {
          setBindPrError(
            err instanceof Error
              ? `${t('sessionsOverview.bindPrFailed')}: ${err.message}`
              : t('sessionsOverview.bindPrFailed'),
          );
        }
      } finally {
        if (requestToken.current === token) {
          setBindPrBusy(false);
        }
      }
    },
    [applySessionPrs, bindPrTarget, clientId, provider.githubPrs, t],
  );

  const handleUnbindSessionPr = useCallback(
    async (pr: UnbindSessionPrPayload) => {
      if (!bindPrTarget || !provider.githubPrs) return;
      const target = bindPrTarget;
      const token = requestToken.current + 1;
      requestToken.current = token;
      setUnbindingPrNumber(pr.number);
      setBindPrError(undefined);
      try {
        const res = await provider.githubPrs.unbindSessionPr(
          {
            sessionId: target.sessionId,
            number: pr.number,
            ...(pr.url ? { url: pr.url } : {}),
          },
          { clientId },
        );
        applySessionPrs(target.sessionId, res.prs);
      } catch (err) {
        if (requestToken.current === token) {
          setBindPrError(
            err instanceof Error
              ? `${t('sessionsOverview.unbindPrFailed')}: ${err.message}`
              : t('sessionsOverview.unbindPrFailed'),
          );
        }
      } finally {
        if (requestToken.current === token) {
          setUnbindingPrNumber(null);
        }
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
        onBindPr: (trigger = null) => {
          bindPrTriggerRef.current = trigger;
          requestToken.current += 1;
          setBindPrError(undefined);
          setBindPrBusy(false);
          setUnbindingPrNumber(null);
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

  const invalidatePreview = useCallback(() => {
    setGithubPrsWorkspace((current) =>
      current?.preview || current?.githubPrListCache ? undefined : current,
    );
  }, []);
  const openWorkspace =
    interactive && provider.githubPrs
      ? (
          workspaceId: string,
          label: string,
          cwdRelative?: string,
          previewTrigger?: HTMLButtonElement,
          githubPrListCache?: boolean,
          githubPrPreviewCache?: boolean,
        ) => {
          setGithubPrsWorkspace({
            githubPrListCache,
            githubPrPreviewCache,
            previewTrigger: previewTrigger
              ? { current: previewTrigger }
              : githubPrsWorkspace?.previewTrigger,
            workspaceId,
            label,
            cwdRelative,
            preview: !!previewTrigger,
            scope,
          });
        }
      : undefined;

  return {
    githubPrs: provider.githubPrs,
    storageKey: provider.storageKey,
    clientId,
    interactive,
    githubPrsWorkspace:
      githubPrsWorkspace?.scope === scope ? githubPrsWorkspace : undefined,
    invalidatePreview,
    bindPrTriggerRef,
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
      requestToken.current += 1;
      setBindPrTarget(undefined);
      setBindPrError(undefined);
      setBindPrBusy(false);
      setUnbindingPrNumber(null);
    },
  };
}

export type ManagedGitHubPrsController = ReturnType<typeof useManagedGitHubPrs>;
