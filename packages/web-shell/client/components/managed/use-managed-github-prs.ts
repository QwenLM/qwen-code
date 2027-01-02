/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useWebShellPortalRoot } from '../../portalRoot';
import { requestToast } from '../ToastHost';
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
  onRefreshPrsAsync?: () => Promise<void>;
}

type SessionPrRequest =
  | { kind: 'bind'; pr: BindSessionPrPayload | { ref: string } }
  | { kind: 'unbind'; pr: UnbindSessionPrPayload }
  | { kind: 'refresh' };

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

  const toastScope = useWebShellPortalRoot();
  const githubPrs = provider.githubPrs;
  const sessionScope = useMemo(
    () => ({ provider, clientId, interactive, githubPrs }),
    [provider, clientId, interactive, githubPrs],
  );
  const [bindPrTarget, setBindPrTarget] =
    useState<ManagedAgentSessionSummary>();
  const [mutation, setMutation] = useState<SessionPrRequest>();
  const [bindPrError, setBindPrError] = useState<string | undefined>();
  const bindPrTriggerRef = useRef<HTMLButtonElement | null>(null);
  // Dismissing a dialog does not cancel its write to the original session.
  const dialogToken = useRef(0);
  const activeScope = useRef<typeof sessionScope | null>(null);
  const requests = useRef(new Map<string, SessionPrRequest[]>());
  const showBind = useCallback((target?: ManagedAgentSessionSummary) => {
    dialogToken.current += 1;
    setBindPrTarget(target);
    setBindPrError(undefined);
    setMutation(undefined);
  }, []);
  useLayoutEffect(() => {
    activeScope.current = sessionScope;
    const pending = requests.current;
    showBind();
    return () => {
      activeScope.current = null;
      pending.clear();
    };
  }, [sessionScope, showBind]);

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

  const runSessionRequest = useCallback(
    async (
      target: ManagedAgentSessionSummary | undefined,
      request: SessionPrRequest,
    ) => {
      if (
        !target ||
        !githubPrs ||
        !interactive ||
        activeScope.current !== sessionScope
      )
        return;
      const { sessionId } = target;
      const pending = requests.current;
      const queue = pending.get(sessionId) ?? [];
      if (queue[0]?.kind === 'refresh') queue.length = 0;
      const token = dialogToken.current;
      const notice = (key: string) =>
        `${t(key)} (${target.title || sessionId})`;
      if (request.kind === 'refresh') {
        if (queue.length) {
          requestToast('info', notice('managed.prRefreshPending'), toastScope);
          return;
        }
      } else {
        setMutation(request);
        setBindPrError(undefined);
      }
      queue.push(request);
      pending.set(sessionId, queue);
      let res;
      let failure: unknown;
      try {
        switch (request.kind) {
          case 'bind': {
            const { pr } = request;
            res = await githubPrs.bindSessionPr(
              'ref' in pr
                ? { sessionId, ref: pr.ref }
                : {
                    sessionId,
                    number: pr.number,
                    url: pr.url,
                    ...(pr.state ? { state: pr.state } : {}),
                  },
              { clientId },
            );
            break;
          }
          case 'unbind': {
            const { number, url } = request.pr;
            res = await githubPrs.unbindSessionPr(
              { sessionId, number, ...(url ? { url } : {}) },
              { clientId },
            );
            break;
          }
          case 'refresh':
            res = await githubPrs.refreshSessionPrs(sessionId, { clientId });
            break;
        }
      } catch (err) {
        failure = err;
      }

      const index = queue.indexOf(request);
      if (pending.get(sessionId) !== queue || index < 0) return;
      const latest = index === queue.length - 1;
      const prs =
        res?.sessionId === sessionId && Array.isArray(res.prs)
          ? res.prs
          : undefined;
      // A failed write cannot supersede a successful edit from an earlier dialog.
      if (prs) queue.splice(0, index + 1);
      else queue.splice(index, 1);
      if (!queue.length) pending.delete(sessionId);
      const ownsDialog = latest && dialogToken.current === token;
      if (request.kind !== 'refresh' && ownsDialog) setMutation(undefined);
      if (prs) {
        applySessionPrs(sessionId, prs);
        if (request.kind === 'bind' && ownsDialog) {
          setBindPrTarget(undefined);
        }
      } else if (request.kind === 'refresh') {
        const code =
          failure && typeof failure === 'object' && 'code' in failure
            ? failure.code
            : undefined;
        const key =
          code === 'workspace_github_unsupported'
            ? 'managed.prRefreshUnsupported'
            : code === 'github_credential_required'
              ? 'managed.prRefreshCredentials'
              : 'managed.prRefreshFailed';
        requestToast('error', notice(key), toastScope);
      } else if (ownsDialog) {
        const message = t(
          request.kind === 'bind'
            ? 'sessionsOverview.bindPrFailed'
            : 'sessionsOverview.unbindPrFailed',
        );
        setBindPrError(
          failure instanceof Error && failure.message
            ? `${message}: ${failure.message}`
            : message,
        );
      }
    },
    [
      applySessionPrs,
      clientId,
      githubPrs,
      interactive,
      sessionScope,
      t,
      toastScope,
    ],
  );

  const sessionActions = useCallback(
    (session: ManagedAgentSessionSummary): ManagedSessionPrActions => {
      if (!interactive || !githubPrs) return {};
      return {
        onBindPr: (trigger = null) => {
          if (activeScope.current !== sessionScope) return;
          bindPrTriggerRef.current = trigger;
          showBind(session);
        },
        onRefreshPrs: session.prs?.length
          ? () => void runSessionRequest(session, { kind: 'refresh' })
          : undefined,
        onRefreshPrsAsync: session.prs?.length
          ? () => runSessionRequest(session, { kind: 'refresh' })
          : undefined,
      };
    },
    [runSessionRequest, interactive, githubPrs, sessionScope, showBind],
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
    bindPrBusy: mutation?.kind === 'bind',
    unbindingPrNumber: mutation?.kind === 'unbind' ? mutation.pr.number : null,
    unbindingPrUrl: mutation?.kind === 'unbind' ? mutation.pr.url : undefined,
    bindPrError,
    sessionActions,
    openWorkspace,
    bind: (pr: BindSessionPrPayload | { ref: string }) =>
      runSessionRequest(bindPrTarget, { kind: 'bind', pr }),
    unbind: (pr: UnbindSessionPrPayload) =>
      runSessionRequest(bindPrTarget, { kind: 'unbind', pr }),
    closeWorkspace: () => setGithubPrsWorkspace(undefined),
    closeBind: () => showBind(),
  };
}

export type ManagedGitHubPrsController = ReturnType<typeof useManagedGitHubPrs>;
