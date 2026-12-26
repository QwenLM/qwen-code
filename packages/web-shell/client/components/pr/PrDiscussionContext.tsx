/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  DaemonClient,
  DaemonGitHubPullRequestDiscussion,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { resolveSessionPrWorkspaceScope } from '../sidebar/session-pr-refresh';
import { PrDiscussionSheet } from './PrDiscussionSheet';
import {
  extractPrDiscussionErrorMessage,
  isPrDiscussionInvalidCwdError,
  parseInspectableGitHubPr,
} from './pr-discussion-utils';

export interface PrDiscussionContextValue {
  canInspectPr: (
    session: DaemonSessionSummary,
    pr: DaemonSessionPrInfo,
  ) => boolean;
  openPrDiscussion: (
    session: DaemonSessionSummary,
    pr: DaemonSessionPrInfo,
  ) => void;
}

export const PrDiscussionContext =
  createContext<PrDiscussionContextValue | null>(null);

export function usePrDiscussionOptional(): PrDiscussionContextValue | null {
  return useContext(PrDiscussionContext);
}

interface ActivePrDiscussionTarget {
  sessionId: string;
  workspaceCwd: string;
  prNumber: number;
  prUrl: string;
  repo: string;
  /** Passed together only when the session has a live managed worktree path. */
  queryCwd?: string;
  querySessionId?: string;
}

export interface PrDiscussionProviderProps {
  client?: Pick<DaemonClient, 'workspaceByCwd'> | null;
  features?: readonly string[];
  workspaces: readonly DaemonWorkspaceCapability[];
  primaryWorkspaceCwd?: string;
  lockedWorkspaceCwd?: string;
  activeSessionId?: string;
  activeSession?: DaemonSessionSummary;
  canPrefillActiveSession: boolean;
  onPrefillPrompt?: (prompt: string) => void;
  children: ReactNode;
}

export function PrDiscussionProvider({
  client: clientProp,
  features: featuresProp,
  workspaces,
  primaryWorkspaceCwd: primaryWorkspaceCwdProp,
  lockedWorkspaceCwd,
  activeSessionId,
  activeSession,
  canPrefillActiveSession,
  onPrefillPrompt,
  children,
}: PrDiscussionProviderProps) {
  const runtimeCtx = useOptionalWorkspaceRuntime();
  const client = clientProp !== undefined ? clientProp : runtimeCtx?.client;
  const features =
    featuresProp !== undefined
      ? featuresProp
      : runtimeCtx?.capabilities?.features;
  const primaryWorkspaceCwd =
    primaryWorkspaceCwdProp !== undefined
      ? primaryWorkspaceCwdProp
      : runtimeCtx?.capabilities?.workspaceCwd;

  const supported = Boolean(
    client && features?.includes('workspace_github_pr_discussion_summary'),
  );

  const [target, setTarget] = useState<ActivePrDiscussionTarget | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean>(true);
  const [discussion, setDiscussion] =
    useState<DaemonGitHubPullRequestDiscussion | null>(null);

  const requestIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const hasDiscussionRef = useRef(false);
  hasDiscussionRef.current = discussion !== null;

  const cancelInFlight = useCallback(() => {
    requestIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => () => cancelInFlight(), [cancelInFlight]);

  const loadDiscussion = useCallback(
    (nextTarget: ActivePrDiscussionTarget, refresh: boolean) => {
      if (!client) return;
      const run = (t: ActivePrDiscussionTarget, isRefresh: boolean) => {
        cancelInFlight();
        const requestId = ++requestIdRef.current;
        const controller = new AbortController();
        abortRef.current = controller;

        // When retrying after an initial load failure (no discussion loaded yet),
        // show the loading skeleton rather than clearing error into a blank body.
        if (isRefresh && hasDiscussionRef.current) {
          setRefreshing(true);
        } else {
          setLoading(true);
          setRefreshing(false);
          setDiscussion(null);
          setAvailable(true);
        }
        setError(null);

        void client
          .workspaceByCwd(t.workspaceCwd)
          .getGitHubPullRequestDiscussionSummary(t.prNumber, {
            ...(t.queryCwd && t.querySessionId
              ? {
                  cwd: t.queryCwd,
                  sessionId: t.querySessionId,
                }
              : {}),
            repo: t.repo,
            ...(isRefresh ? { refresh: true } : {}),
            signal: controller.signal,
          })
          .then((res) => {
            if (requestIdRef.current !== requestId) return;
            abortRef.current = null;
            setLoading(false);
            setRefreshing(false);
            setAvailable(res.available);
            setDiscussion(res.available ? (res.discussion ?? null) : null);
          })
          .catch((err: unknown) => {
            if (
              requestIdRef.current !== requestId ||
              controller.signal.aborted
            ) {
              return;
            }
            abortRef.current = null;
            // A disk-listed session's worktree need not be registered in this
            // process's bridge; the route then rejects the pair with 400
            // invalid_cwd. Retry once without it so cold sessions still load,
            // and keep the stripped target so Refresh does not resend it.
            if (
              isPrDiscussionInvalidCwdError(err) &&
              t.queryCwd &&
              t.querySessionId
            ) {
              const stripped: ActivePrDiscussionTarget = {
                ...t,
                queryCwd: undefined,
                querySessionId: undefined,
              };
              setTarget(stripped);
              run(stripped, isRefresh);
              return;
            }
            setLoading(false);
            setRefreshing(false);
            setError(extractPrDiscussionErrorMessage(err));
          });
      };
      run(nextTarget, refresh);
    },
    [cancelInFlight, client],
  );

  const resolveScope = useCallback(
    (session: DaemonSessionSummary) =>
      resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: session.workspaceCwd,
        workspaces,
        primaryWorkspaceCwd,
        lockedWorkspaceCwd,
      }),
    [workspaces, primaryWorkspaceCwd, lockedWorkspaceCwd],
  );

  const canInspectPr = useCallback(
    (session: DaemonSessionSummary, pr: DaemonSessionPrInfo): boolean => {
      if (!supported) return false;
      if (parseInspectableGitHubPr(pr) === null) return false;
      const scope = resolveScope(session);
      return (
        Boolean(scope.cwd.trim()) &&
        (scope.kind === 'primary' ||
          scope.kind === 'locked' ||
          scope.kind === 'restricted')
      );
    },
    [supported, resolveScope],
  );

  const openPrDiscussion = useCallback(
    (session: DaemonSessionSummary, pr: DaemonSessionPrInfo) => {
      if (!supported) return;
      const parsed = parseInspectableGitHubPr(pr);
      if (!parsed) return;
      const scope = resolveScope(session);
      if (
        !scope.cwd.trim() ||
        (scope.kind !== 'primary' &&
          scope.kind !== 'locked' &&
          scope.kind !== 'restricted')
      ) {
        return;
      }
      const liveWorktreePath =
        !session.isArchived &&
        session.worktree?.worktreeRemoved === undefined &&
        typeof session.worktree?.path === 'string' &&
        session.worktree.path.trim()
          ? session.worktree.path.trim()
          : undefined;
      const nextTarget: ActivePrDiscussionTarget = {
        sessionId: session.sessionId,
        workspaceCwd: scope.cwd,
        prNumber: parsed.number,
        prUrl: parsed.url,
        repo: parsed.repo,
        ...(liveWorktreePath
          ? { queryCwd: liveWorktreePath, querySessionId: session.sessionId }
          : {}),
      };
      hasDiscussionRef.current = false;
      setTarget(nextTarget);
      setOpen(true);
      loadDiscussion(nextTarget, false);
    },
    [supported, resolveScope, loadDiscussion],
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen);
      if (!nextOpen) {
        cancelInFlight();
        setLoading(false);
        setRefreshing(false);
      }
    },
    [cancelInFlight],
  );

  const handleRefresh = useCallback(() => {
    if (!target) return;
    loadDiscussion(target, true);
  }, [target, loadDiscussion]);

  const effectivePrefill = useMemo(() => {
    if (
      !target ||
      !onPrefillPrompt ||
      !canPrefillActiveSession ||
      !activeSessionId ||
      target.sessionId !== activeSessionId ||
      (activeSession?.workspaceCwd &&
        activeSession.workspaceCwd !== target.workspaceCwd) ||
      activeSession?.isArchived ||
      activeSession?.worktree?.worktreeRemoved !== undefined
    ) {
      return undefined;
    }
    return (prompt: string) => {
      handleOpenChange(false);
      onPrefillPrompt(prompt);
    };
  }, [
    target,
    onPrefillPrompt,
    canPrefillActiveSession,
    activeSessionId,
    activeSession,
    handleOpenChange,
  ]);

  const contextValue = useMemo<PrDiscussionContextValue | null>(
    () => (supported ? { canInspectPr, openPrDiscussion } : null),
    [supported, canInspectPr, openPrDiscussion],
  );

  return (
    <PrDiscussionContext.Provider value={contextValue}>
      {children}
      {target ? (
        <PrDiscussionSheet
          open={open}
          onOpenChange={handleOpenChange}
          prNumber={target.prNumber}
          prUrl={target.prUrl}
          loading={loading}
          refreshing={refreshing}
          error={error}
          available={available}
          discussion={discussion}
          onRefresh={handleRefresh}
          onPrefillPrompt={effectivePrefill}
        />
      ) : null}
    </PrDiscussionContext.Provider>
  );
}
