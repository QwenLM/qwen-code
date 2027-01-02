/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonGitHubPullRequestList,
  DaemonGitHubPullRequestResolution,
  DaemonSessionPrInfo,
  SessionMetadataResult,
} from '@qwen-code/sdk/daemon';
import { XIcon } from 'lucide-react';
import type { DaemonSessionActions } from '../../daemon/session/types';
import { useI18n } from '../../i18n';
import {
  BARE_PR_NUMBER_PATTERN,
  canonicalPrUrl,
  canonicalSessionPrBindingUrl,
} from '../../utils/pr-command';
import { SessionPrStateIcon, sessionPrStateLabel } from '../SessionPrStateIcon';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { DialogShell } from './DialogShell';

export const SESSION_PR_UNBIND_FEATURE = 'session_pr_unbind' as const;

export interface BindSessionPrPayload {
  number: number;
  url: string;
  state?: 'open' | 'merged' | 'closed';
}

export interface UnbindSessionPrPayload {
  number: number;
  url?: string;
}

export function runSessionPrMetadataUpdate(params: {
  isCurrentSession: boolean;
  sessionId: string;
  workspaceCwd?: string;
  client: Pick<DaemonClient, 'workspaceByCwd' | 'updateSessionMetadata'>;
  actions: Pick<DaemonSessionActions, 'bindSessionPr' | 'unbindSessionPr'>;
  mutation:
    | { kind: 'bind'; pr: BindSessionPrPayload }
    | { kind: 'unbind'; pr: UnbindSessionPrPayload };
}): Promise<SessionMetadataResult> {
  const {
    isCurrentSession,
    sessionId,
    workspaceCwd,
    client,
    actions,
    mutation,
  } = params;
  if (mutation.kind === 'bind') {
    if (isCurrentSession) return actions.bindSessionPr(mutation.pr);
    return workspaceCwd
      ? client
          .workspaceByCwd(workspaceCwd)
          .updateSessionMetadata(sessionId, { pr: mutation.pr })
      : client.updateSessionMetadata(sessionId, { pr: mutation.pr });
  }
  if (isCurrentSession) return actions.unbindSessionPr(mutation.pr);
  return workspaceCwd
    ? client
        .workspaceByCwd(workspaceCwd)
        .updateSessionMetadata(sessionId, { unbindPr: mutation.pr })
    : client.updateSessionMetadata(sessionId, { unbindPr: mutation.pr });
}

export function useSessionPrBindController<
  TSession extends { sessionId: string; prs?: DaemonSessionPrInfo[] },
>(params: {
  isCurrentSession: (session: TSession) => boolean;
  getWorkspaceCwd: (session: TSession) => string | undefined;
  client: Pick<DaemonClient, 'workspaceByCwd' | 'updateSessionMetadata'>;
  actions: Pick<DaemonSessionActions, 'bindSessionPr' | 'unbindSessionPr'>;
  onSuccessRefresh: (workspaceCwd?: string) => void | Promise<void>;
  onErrorRefresh: (workspaceCwd?: string) => void;
  /** Optional guard (e.g. batch operation busy) preventing new mutations. */
  canMutate?: boolean;
  /** Optional wrapper around the async mutation (e.g. panel row `runBusy`). */
  wrapMutation?: (session: TSession, run: () => Promise<void>) => void;
  /** Optional callback when a mutation fails after the dialog was dismissed/reopened. */
  onSupersededError?: (message: string) => void;
  t: (key: string) => string;
}) {
  const {
    isCurrentSession,
    getWorkspaceCwd,
    client,
    actions,
    onSuccessRefresh,
    onErrorRefresh,
    canMutate = true,
    wrapMutation,
    onSupersededError,
    t,
  } = params;
  const [candidate, setCandidate] = useState<TSession | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [unbindingPrNumber, setUnbindingPrNumber] = useState<number | null>(
    null,
  );
  const [error, setError] = useState<string | undefined>();
  const requestRef = useRef(0);

  const open = useCallback((session: TSession) => {
    setError(undefined);
    requestRef.current++;
    setSubmitting(false);
    setUnbindingPrNumber(null);
    setCandidate(session);
  }, []);

  const close = useCallback(() => {
    requestRef.current++;
    setCandidate(null);
    setSubmitting(false);
    setUnbindingPrNumber(null);
    setError(undefined);
  }, []);

  const runMutation = useCallback(
    (
      mutation:
        | { kind: 'bind'; pr: BindSessionPrPayload }
        | { kind: 'unbind'; pr: UnbindSessionPrPayload },
    ) => {
      if (
        !candidate ||
        !canMutate ||
        submitting ||
        unbindingPrNumber !== null
      ) {
        return;
      }
      const target = candidate;
      const request = ++requestRef.current;
      const workspaceCwd = getWorkspaceCwd(target);
      let effectiveMutation = mutation;
      if (mutation.pr.url !== undefined) {
        const canonical = canonicalSessionPrBindingUrl(mutation.pr.url);
        const stored = target.prs?.find(
          (entry) =>
            entry.number === mutation.pr.number &&
            canonicalSessionPrBindingUrl(entry.url) === canonical,
        );
        if (stored && stored.url !== mutation.pr.url) {
          effectiveMutation = {
            ...mutation,
            pr: { ...mutation.pr, url: stored.url },
          } as typeof mutation;
        }
      }
      const execute = async () => {
        if (mutation.kind === 'bind') setSubmitting(true);
        else setUnbindingPrNumber(mutation.pr.number);
        setError(undefined);
        let succeeded = false;
        try {
          const result = await runSessionPrMetadataUpdate({
            isCurrentSession: isCurrentSession(target),
            sessionId: target.sessionId,
            workspaceCwd,
            client,
            actions,
            mutation: effectiveMutation,
          });
          succeeded = true;
          if (requestRef.current === request) {
            if (mutation.kind === 'bind') {
              setCandidate(null);
              setSubmitting(false);
            } else {
              if (Array.isArray(result.prs)) {
                setCandidate((prev) =>
                  prev ? { ...prev, prs: result.prs } : null,
                );
              } else {
                setError(t('sessionsOverview.unbindPrFailed'));
              }
              setUnbindingPrNumber(null);
            }
          }
        } catch (err: unknown) {
          onErrorRefresh(workspaceCwd);
          const base =
            mutation.kind === 'bind'
              ? t('sessionsOverview.bindPrFailed')
              : t('sessionsOverview.unbindPrFailed');
          const message =
            err instanceof Error ? `${base}: ${err.message}` : base;
          if (requestRef.current === request) {
            setError(message);
            setSubmitting(false);
            setUnbindingPrNumber(null);
          } else {
            onSupersededError?.(message);
          }
        }
        if (succeeded) {
          await Promise.resolve()
            .then(() => onSuccessRefresh(workspaceCwd))
            .catch(() => {
              // The mutation already succeeded; refresh failure is best-effort.
            });
        }
      };
      if (wrapMutation) {
        wrapMutation(target, execute);
      } else {
        void execute();
      }
    },
    [
      actions,
      canMutate,
      candidate,
      client,
      getWorkspaceCwd,
      isCurrentSession,
      onErrorRefresh,
      onSuccessRefresh,
      onSupersededError,
      submitting,
      t,
      unbindingPrNumber,
      wrapMutation,
    ],
  );

  const submitBind = useCallback(
    (pr: BindSessionPrPayload) => runMutation({ kind: 'bind', pr }),
    [runMutation],
  );
  const submitUnbind = useCallback(
    (pr: UnbindSessionPrPayload) => runMutation({ kind: 'unbind', pr }),
    [runMutation],
  );

  return useMemo(
    () => ({
      candidate,
      submitting,
      unbindingPrNumber,
      error,
      open,
      close,
      submitBind,
      submitUnbind,
    }),
    [
      candidate,
      close,
      error,
      open,
      submitBind,
      submitUnbind,
      submitting,
      unbindingPrNumber,
    ],
  );
}

function prRepoLabel(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const match = /^\/([\w.-]+\/[\w.-]+)\/pull\/\d+/i.exec(parsed.pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** PR resolver/lister injected by the host (Daemon workspace or Managed client). */
export interface SessionPrBindAdapter {
  /** Direct session-scoped bind by ref (e.g. `#123`), used by Managed worktree sessions. */
  bindReference?: (ref: string) => Promise<void> | void;
  resolvePullRequest?: (
    ref: string,
  ) => Promise<DaemonGitHubPullRequestResolution>;
  listPullRequests?: () => Promise<DaemonGitHubPullRequestList>;
}

export interface BindSessionPrDialogProps {
  managedSessionId?: string;
  workspaceCwd: string;
  busy: boolean;
  /** Daemon-side failure surfaced by the panel; resolution errors are internal. */
  error?: string;
  /** Currently bound PRs for the target session; shown with remove controls when `onUnbind` is supplied. */
  boundPrs?: readonly DaemonSessionPrInfo[];
  /** PR number currently being unbound, if any. */
  unbindingPrNumber?: number | null;
  unbindingPrUrl?: string;
  /** PR resolver/lister. Daemon builds it from `useWorkspace`, Managed from its client. */
  adapter: SessionPrBindAdapter;
  onSubmit: (pr: BindSessionPrPayload) => void;
  onUnbind?: (pr: UnbindSessionPrPayload) => void;
  onClose: () => void;
  modalRestoreFocusRef?: React.RefObject<HTMLElement | null>;
}

// The daemon answers a missing/unauthenticated gh with this code; surface the
// install guidance instead of "paste the URL" (a URL bind would persist a
// state the refresh sweep can never resolve without gh). Mirrors the
// module-private errorCode() in GitHubPrsDialog.tsx.
function daemonErrorCode(error: unknown): unknown {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  return body && typeof body === 'object'
    ? (body as { code?: unknown }).code
    : undefined;
}

function isUnsupportedResolveError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; body?: unknown };
  const body =
    record.body && typeof record.body === 'object'
      ? (record.body as { status?: unknown; code?: unknown })
      : undefined;
  const status =
    typeof record.status === 'number'
      ? record.status
      : typeof body?.status === 'number'
        ? body.status
        : undefined;
  if (status === 404 || status === 405 || status === 501) return true;
  const code = typeof body?.code === 'string' ? body.code : undefined;
  return code === 'not_found' || code === 'unsupported';
}

const checkLabels = new Map([
  ['passing', 'githubPrs.checksPassing'],
  ['failing', 'githubPrs.checksFailing'],
  ['pending', 'githubPrs.checksPending'],
  ['none', 'managed.prPreviewNone'],
]);
const reviewLabels = new Map([
  ['approved', 'githubPrs.reviewApproved'],
  ['changes_requested', 'githubPrs.reviewChanges'],
  ['review_required', 'githubPrs.reviewRequired'],
]);

function ManagedPrSnapshot({
  activity,
}: Pick<DaemonSessionPrInfo, 'activity'>) {
  const { t } = useI18n();
  const unknown = t('prLinks.unknown');
  const checks = checkLabels.get(activity?.checks ?? '');
  const review = reviewLabels.get(activity?.reviewDecision ?? '');
  const threads = activity?.unresolvedReviewThreads;
  const truncated = activity?.unresolvedReviewThreadsTruncated;
  const ci = checks ? t(checks) : `CI: ${unknown}`;
  const decision = review
    ? t(review)
    : `${t('prLinks.role.review')}: ${unknown}`;
  return (
    <span className="basis-full text-xs text-muted-foreground [overflow-wrap:anywhere]">
      {ci} · {decision}
      {(threads != null || truncated) && (
        <>
          {' '}
          · {t('prLinks.threads')}:{' '}
          {threads == null
            ? t('managed.prThreadsIncomplete')
            : `${threads}${truncated ? '+' : ''}`}
        </>
      )}
      {activity?.observedAt && (
        <span className="block">
          {t('managed.prPreviewObservedAt')}: {activity.observedAt}
          {activity.headSha && ` · ${activity.headSha.slice(0, 8)}`}
        </span>
      )}
      {activity?.commentsObservedAt &&
        activity.commentsObservedAt !== activity.observedAt && (
          <span className="block">
            {t('managed.prCommentsObservedAt')}: {activity.commentsObservedAt}
          </span>
        )}
    </span>
  );
}

/**
 * Supplementary PR registration: binds an existing PR the automatic paths
 * missed. A URL binds normalized to its canonical /pull/<N> spelling (the
 * daemon's refresh sweep resolves its state); a bare number or #N prefers the
 * injected resolver (supporting any open/merged/closed PR beyond the 30-item
 * list cap) and falls back to the cached open-PR list when the host has no
 * resolve route. Daemon-free: the resolver/lister is injected by the host.
 */
export function BindSessionPrDialog({
  managedSessionId,
  workspaceCwd,
  busy,
  error,
  boundPrs,
  unbindingPrNumber,
  unbindingPrUrl,
  adapter,
  onSubmit,
  onUnbind,
  onClose,
  modalRestoreFocusRef,
}: BindSessionPrDialogProps) {
  const { t } = useI18n();
  const [value, setValue] = useState('');
  const [localError, setLocalError] = useState<string | undefined>();
  const [resolving, setResolving] = useState(false);
  const [prList, setPrList] = useState<DaemonGitHubPullRequestList | null>(
    null,
  );
  const orderedBoundPrs = useMemo(
    () => (boundPrs && boundPrs.length > 0 ? [...boundPrs].reverse() : []),
    [boundPrs],
  );
  const resolveUnsupportedRef = useRef(false);
  // A cancelled dialog must not submit the in-flight resolution: the
  // parent's guard reads a closure-captured target and runs unconditionally,
  // so the liveness check lives here, after every await.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const submit = async () => {
    const input = value.trim().replace(/^#/, '');
    setLocalError(undefined);

    const canonical = canonicalPrUrl(input);
    if (canonical) {
      onSubmit(canonical);
      return;
    }

    if (!BARE_PR_NUMBER_PATTERN.test(input)) {
      setLocalError(t('sessionsOverview.bindPrInvalid'));
      return;
    }
    const number = Number(input);

    // A cwd-less legacy session has no workspace PR routes to resolve
    // against; asking for the URL beats a request no route resolves.
    if (!workspaceCwd) {
      setLocalError(t('sessionsOverview.bindPrListFailed'));
      return;
    }

    if (typeof adapter.bindReference === 'function') {
      setResolving(true);
      try {
        await adapter.bindReference(String(number));
      } catch (err) {
        if (aliveRef.current) {
          setLocalError(
            err instanceof Error
              ? `${t('sessionsOverview.bindPrFailed')}: ${err.message}`
              : t('sessionsOverview.bindPrFailed'),
          );
        }
      } finally {
        if (aliveRef.current) setResolving(false);
      }
      return;
    }

    const canResolve =
      !resolveUnsupportedRef.current &&
      typeof adapter.resolvePullRequest === 'function';

    if (canResolve) {
      setResolving(true);
      try {
        const resolved = await adapter.resolvePullRequest!(String(number));
        if (!aliveRef.current) return;
        if (resolved.status === 'pr') {
          const resolvedCanonical = canonicalPrUrl(resolved.url);
          if (!resolvedCanonical) {
            setLocalError(t('sessionsOverview.bindPrListFailed'));
            return;
          }
          onSubmit({
            number: resolvedCanonical.number,
            url: resolvedCanonical.url,
            state: resolved.state,
          });
          return;
        }
        if (resolved.reason === 'unavailable') {
          setLocalError(t('githubPrs.cliUnavailable'));
          return;
        }
        if (resolved.reason === 'timeout') {
          setLocalError(
            t('workspacePrsS2.bindResolveTimeout', {
              number: String(number),
            }),
          );
          return;
        }
        if (resolved.reason === 'failed') {
          setLocalError(
            t('workspacePrsS2.bindResolveFailed', { number: String(number) }),
          );
          return;
        }
        setLocalError(t('sessionsOverview.bindPrListFailed'));
        return;
      } catch (err) {
        if (!aliveRef.current) return;
        if (isUnsupportedResolveError(err)) {
          resolveUnsupportedRef.current = true;
        } else {
          setLocalError(
            daemonErrorCode(err) === 'github_cli_unavailable'
              ? t('githubPrs.cliUnavailable')
              : t('workspacePrsS2.bindResolveFailed', {
                  number: String(number),
                }),
          );
          return;
        }
      } finally {
        if (aliveRef.current) setResolving(false);
      }
    }

    let list = prList;
    if (!list) {
      if (typeof adapter.listPullRequests !== 'function') {
        setLocalError(t('sessionsOverview.bindPrListFailed'));
        return;
      }
      setResolving(true);
      try {
        list = await adapter.listPullRequests();
        if (!aliveRef.current) return;
        setPrList(list);
      } catch (err) {
        if (aliveRef.current) {
          setLocalError(
            daemonErrorCode(err) === 'github_cli_unavailable'
              ? t('githubPrs.cliUnavailable')
              : t('sessionsOverview.bindPrListFailed'),
          );
        }
        return;
      } finally {
        if (aliveRef.current) setResolving(false);
      }
    } else if (aliveRef.current) {
      setResolving(false);
    }
    if (!aliveRef.current) return;
    if (!list.available) {
      setLocalError(t('sessionsOverview.bindPrUnavailable'));
      return;
    }
    const match = list.pullRequests.find((pr) => pr.number === number);
    if (!match) {
      setLocalError(
        t('sessionsOverview.bindPrNotInList', { number: String(number) }),
      );
      return;
    }
    // The list only carries open/draft PRs; draft records as open.
    onSubmit({ number: match.number, url: match.url, state: 'open' });
  };

  // A fresh local validation message outranks the host's stale daemon
  // error; editing clears the local one so it never describes input the
  // user already replaced.
  const shownError = localError ?? error;
  const isMutating = busy || resolving || unbindingPrNumber != null;
  const disabled = isMutating || !value.trim();

  // Both phases stay dismissible: the aliveRef guard already prevents a
  // closed dialog from submitting, so trapping the user behind a slow list
  // fetch would be strictly worse. aria-busy conveys the in-flight state.
  return (
    <DialogShell
      title={t('sessionsOverview.bindPr')}
      size="sm"
      onClose={onClose}
      modalRestoreFocusRef={modalRestoreFocusRef}
    >
      <form
        className="flex flex-col gap-4"
        aria-busy={isMutating}
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) void submit();
        }}
      >
        {managedSessionId && (
          <div className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            <div>
              {t('managed.workspaceLabel')}:{' '}
              {workspaceCwd || t('prLinks.unknown')}
            </div>
            <div>
              {t('managed.workspaceSessionId')}: {managedSessionId}
            </div>
          </div>
        )}
        <Input
          autoFocus
          aria-label={t('sessionsOverview.bindPr')}
          placeholder={t('sessionsOverview.bindPrPlaceholder')}
          maxLength={2048}
          value={value}
          disabled={isMutating}
          onChange={(event) => {
            setValue(event.target.value);
            if (localError) setLocalError(undefined);
          }}
          onKeyDown={(event) => {
            if (
              event.key === 'Enter' &&
              (event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229)
            ) {
              event.preventDefault();
            }
          }}
        />
        {onUnbind && orderedBoundPrs.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t('sessionsOverview.boundPrsLabel')}
            </span>
            <ul
              className={`flex flex-col gap-1.5 overflow-y-auto ${managedSessionId ? 'max-h-[min(18rem,40vh)]' : 'max-h-40'}`}
            >
              {orderedBoundPrs.map((pr) => {
                const stateLabel = sessionPrStateLabel(
                  t,
                  pr.state,
                  pr.activity?.isDraft === true,
                );
                const repoLabel = prRepoLabel(pr.url);
                const removingThis =
                  unbindingPrNumber === pr.number &&
                  (!unbindingPrUrl || unbindingPrUrl === pr.url);
                const removeLabel = t('sessionsOverview.unbindPrAction', {
                  number: String(pr.number),
                });
                return (
                  <li
                    key={`${pr.number}:${pr.url}`}
                    className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 py-1 pl-2.5 pr-1 text-sm"
                  >
                    <span
                      className={
                        managedSessionId
                          ? 'flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5'
                          : 'flex min-w-0 items-center gap-1.5'
                      }
                      title={pr.url}
                    >
                      <span className="inline-flex shrink-0 items-center [&_svg]:size-3.5">
                        <SessionPrStateIcon
                          state={pr.state}
                          isDraft={pr.activity?.isDraft === true}
                        />
                      </span>
                      <span className="shrink-0 font-mono text-xs font-medium text-foreground">
                        #{pr.number}
                      </span>
                      {stateLabel && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          ({stateLabel})
                        </span>
                      )}
                      {repoLabel && (
                        <span
                          className={
                            managedSessionId
                              ? 'text-xs text-muted-foreground [overflow-wrap:anywhere]'
                              : 'truncate text-xs text-muted-foreground'
                          }
                        >
                          {repoLabel}
                        </span>
                      )}
                      {managedSessionId && (
                        <ManagedPrSnapshot activity={pr.activity} />
                      )}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 text-muted-foreground hover:text-destructive"
                      disabled={isMutating}
                      aria-label={
                        managedSessionId && repoLabel
                          ? `${removeLabel} (${repoLabel})`
                          : removeLabel
                      }
                      aria-busy={removingThis || undefined}
                      onClick={() => {
                        if (localError) setLocalError(undefined);
                        onUnbind({ number: pr.number, url: pr.url });
                      }}
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {shownError && (
          <p role="alert" className="text-sm text-destructive">
            {shownError}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" disabled={disabled}>
            {t('sessionsOverview.bindPrSubmit')}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}
