/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isDaemonTurnError } from '@qwen-code/sdk/daemon';
import { isDefinitelyRejectedPromptAdmission } from '../../utils/promptAdmission';
import { useOptionalDaemonPromptSettled } from '../../daemon/session/DaemonSessionProvider';
import { useHostSessionPrRefreshFactory } from './session-pr-refresh';
import { prRepoKey } from './session-stack';
import type { QueuedPrompt } from '../QueuedPromptDisplay';
import type { QueueCallbacks } from '../../hooks/useQueuedPrompts';
import { GitCompareArrowsIcon } from 'lucide-react';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  useSessionCatalogController,
  useSessionCatalogQuery,
} from '../../session-catalog/session-catalog-hooks';
import type { SessionCatalogQuery } from '../../session-catalog/session-catalog-store';
import { SESSION_LIST_PAGE_SIZE } from '../../constants/sessions';
import { useOptionalWorkspaceRuntime } from '../../utils/workspace-context';
import { extractErrorDetail } from '../../utils/errorDetail';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  buildStackSyncFollowUpPrompt,
  collectStackDownstream,
  pendingRetarget,
  type StackBlockedReason,
  type StackDownstream,
} from './session-stack-lifecycle';
import styles from './SessionStackSyncCard.module.css';

const STACK_POLL_INTERVAL_MS = 30_000;

const STATE_LABEL_KEY: Record<string, string> = {
  'upstream-merged-retarget': 'sidebar.stackSync.retarget',
  'upstream-updated-stale': 'sidebar.stackSync.stale',
  'upstream-blocked': 'sidebar.stackSync.blocked',
};

const STATE_TONE_CLASS: Record<string, string> = {
  'upstream-merged-retarget': styles.toneWarning,
  'upstream-updated-stale': styles.toneWarning,
  'upstream-blocked': styles.toneDanger,
};

const BLOCKED_REASON_KEY: Record<StackBlockedReason, string> = {
  'checks-failing': 'sidebar.sessionPrCiFailed',
  'changes-requested': 'sidebar.sessionPrChangesRequested',
  conflicting: 'sidebar.sessionPrConflict',
  'turn-error': 'sidebar.subSessionStatusError',
  'awaiting-permission': 'sessionsOverview.status.needsApproval',
  'awaiting-user': 'sessionsOverview.status.askUserQuestion',
};

export interface SessionStackSyncCardProps {
  /** The upstream anchor: the session whose header renders the card. */
  session: DaemonSessionSummary;
  compact?: boolean;
  onSendSyncFollowUp: (
    targetSessionId: string,
    prompt: string,
  ) => Promise<void>;
}

/**
 * Reports a downstream session whose stack base moved, and lets a person send
 * it a sync follow-up. Nothing renders without a deterministic signal, and the
 * send only happens after an explicit confirmation.
 */
export const SessionStackSyncCard = memo(function SessionStackSyncCard(
  props: SessionStackSyncCardProps,
) {
  const workspace = useOptionalWorkspaceRuntime();
  if (!workspace) return null;
  return <StackSyncCard {...props} client={workspace.client} />;
});

/**
 * Wraps the app's `/send` command runner into a rejecting promise when the
 * send is refused (toast-only in `runSendCommand`), so the card never claims
 * success for a follow-up that did not leave.
 */
export function useStackSyncFollowUp(
  runSendCommand: (command: {
    ok: true;
    sessionId: string;
    message: string;
  }) => Promise<boolean>,
  t: (key: string) => string,
): (targetSessionId: string, prompt: string) => Promise<void> {
  return useCallback(
    async (targetSessionId: string, prompt: string) => {
      const sent = await runSendCommand({
        ok: true,
        sessionId: targetSessionId,
        message: prompt,
      });
      if (!sent) throw new Error(t('sidebar.stackSync.refused'));
    },
    [runSendCommand, t],
  );
}

function useStackSessions(client: DaemonClient, session: DaemonSessionSummary) {
  // A deliberate flat read of the workspace's active page. It coalesces with the
  // sidebar's page only while the sidebar uses the same flat shape; enabling
  // organization or a source filter changes that key, and the card then owns its
  // own entry and its own request. The daemon clamps `pageSize` to
  // `MAX_SESSION_PAGE_SIZE`, so `+N` counts the downstreams on that page — the
  // same bound the session list shows, not a workspace-wide total.
  const query = useMemo<SessionCatalogQuery>(
    () => ({
      routeKind: 'qualified',
      workspaceCwd: session.workspaceCwd,
      options: {
        pageSize: SESSION_LIST_PAGE_SIZE,
        archiveState: 'active',
      },
    }),
    [session.workspaceCwd],
  );
  const { sessions } = useSessionCatalogQuery(client, query, {
    autoLoad: true,
    pollIntervalMs: STACK_POLL_INTERVAL_MS,
  });
  return sessions;
}

type Admission = { promptId: string; completion: Promise<unknown> };
type DispatchResult = void | 'queued' | 'uncertain' | Admission;

export function dispatchRetarget(
  refused: string,
  enqueue: (() => boolean | void) | undefined,
  send: (
    admitted: (admission: { promptId: string }) => void,
  ) => Promise<unknown>,
): Promise<DispatchResult> {
  if (enqueue) {
    return enqueue() === false
      ? Promise.reject(new Error(refused))
      : Promise.resolve('queued');
  }
  // sendPrompt settles at turn end; acknowledge admission instead.
  return new Promise<DispatchResult>((resolve, reject) => {
    const completion = send(({ promptId }) => {
      queueMicrotask(() => resolve({ promptId, completion }));
    });
    void completion.then(
      () => reject(new Error(refused)),
      (error: unknown) => {
        if (isDefinitelyRejectedPromptAdmission(error)) reject(error);
        else resolve('uncertain');
      },
    );
  });
}

type Retarget = NonNullable<ReturnType<typeof pendingRetarget>>;
interface RetargetDispatch {
  queuedPrompts?: readonly QueuedPrompt[];
  onSendSyncFollowUp: (
    id: string,
    prompt: string,
    queueCallbacks?: QueueCallbacks,
  ) => Promise<DispatchResult>;
}

type Request = {
  decision: Retarget;
  phase:
    | 'sending'
    | 'queued'
    | 'running'
    | 'pending'
    | 'failed'
    | 'confirmed'
    | 'uncertain';
  promptId?: string;
  onQueueEvent?: QueuedPrompt['onQueueEvent'];
  queueId?: number;
  accepted?: boolean;
};

export function SessionRetargetBar(
  props: RetargetDispatch & {
    client: DaemonClient;
    session: DaemonSessionSummary;
  },
) {
  return (
    <RetargetBar
      key={JSON.stringify([
        props.session.workspaceCwd,
        props.session.sessionId,
      ])}
      {...props}
    />
  );
}

function RetargetBar({
  client,
  session,
  queuedPrompts,
  onSendSyncFollowUp,
}: RetargetDispatch & { client: DaemonClient; session: DaemonSessionSummary }) {
  const sessions = useStackSessions(client, session);
  const { t } = useI18n();
  const pending = useMemo(
    () => pendingRetarget(sessions, session),
    [sessions, session],
  );
  const [request, setRequest] = useState<Request>();
  const [verification, setVerification] = useState<
    'checking' | 'unconfirmed'
  >();
  const checking = verification === 'checking';
  const workspace = useOptionalWorkspaceRuntime();
  const { refreshWorkspace } = useSessionCatalogController(client);
  const capabilities = workspace?.capabilities;
  const getRefresh = useHostSessionPrRefreshFactory({
    client,
    refreshWorkspace,
    workspaceCapabilities: capabilities,
    workspaces: capabilities?.workspaces,
    features: capabilities?.features,
  });
  const refresh = getRefresh(session);
  const queued = request?.onQueueEvent
    ? queuedPrompts?.find((item) => item.onQueueEvent === request.onQueueEvent)
    : undefined;
  const promptId =
    queued?.serverPromptId ?? queued?.midTurnMessageId ?? request?.promptId;
  useOptionalDaemonPromptSettled((event) => {
    if (
      !promptId ||
      event.sessionId !== session.sessionId ||
      event.promptId !== promptId
    )
      return;
    setRequest((current) =>
      current &&
      (current.phase === 'running' ||
        current.phase === 'queued' ||
        current.phase === 'pending') &&
      current.decision === request?.decision &&
      current.onQueueEvent === request?.onQueueEvent
        ? {
            ...current,
            phase: event.outcome === 'completed' ? 'pending' : 'failed',
          }
        : current,
    );
  });
  useEffect(() => {
    if (request?.phase !== 'queued') return;
    const running = !!promptId && queued?.serverState === 'running';
    if (
      queued &&
      request.queueId === queued.id &&
      request.promptId === promptId &&
      !running
    )
      return;
    setRequest((current) => {
      if (current !== request) return current;
      if (queued) {
        return {
          ...current,
          queueId: queued.id,
          promptId,
          phase: running ? 'running' : 'queued',
        };
      }
      if (current.accepted) return { ...current, phase: 'pending' };
      return current.queueId === undefined ? current : undefined;
    });
  }, [request, queued, promptId]);

  const decision = request?.decision ?? pending;
  if (!decision) return null;
  const { upstreamPr, targetPr, from, to, lifecycle, repo } = decision;
  const sameAction =
    pending?.repo === repo &&
    pending.targetPr.number === targetPr.number &&
    pending.upstreamPr.number === upstreamPr.number &&
    pending.from === from &&
    pending.to === to;
  const send = async (id: string, instruction: string) => {
    const onQueueEvent: NonNullable<QueuedPrompt['onQueueEvent']> = (
      event,
      promptId,
    ) =>
      setRequest((current) =>
        current?.onQueueEvent === onQueueEvent &&
        (current.phase === 'sending' || current.phase === 'queued')
          ? {
              ...current,
              promptId,
              phase: event === 'started' ? 'running' : 'failed',
            }
          : current,
      );
    const admitted = () =>
      setRequest((current) =>
        current?.onQueueEvent === onQueueEvent &&
        (current.phase === 'sending' || current.phase === 'queued')
          ? { ...current, accepted: true }
          : current,
      );
    setVerification(undefined);
    setRequest({ decision, phase: 'sending', onQueueEvent });
    try {
      const result = await onSendSyncFollowUp(id, instruction, {
        onAdmitted: admitted,
        onQueueEvent,
      });
      if (result === 'queued') {
        setRequest((current) =>
          current?.phase === 'sending'
            ? { ...current, phase: 'queued' }
            : current,
        );
      } else if (result && result !== 'uncertain') {
        setRequest({ decision, phase: 'running', promptId: result.promptId });
        const settle = (failed: boolean) =>
          setRequest((current) =>
            current?.phase === 'running' && current.promptId === result.promptId
              ? { ...current, phase: failed ? 'failed' : 'pending' }
              : current,
          );
        void result.completion.then(
          (value) =>
            settle(
              !!value &&
                typeof value === 'object' &&
                'stopReason' in value &&
                (value.stopReason === 'cancelled' ||
                  value.stopReason === 'error'),
            ),
          (error) => settle(isDaemonTurnError(error)),
        );
      } else {
        setRequest({
          decision,
          phase: result === 'uncertain' ? 'uncertain' : 'pending',
        });
      }
      return result;
    } catch (error) {
      setRequest(undefined);
      throw error;
    }
  };
  const check = async () => {
    if (!refresh || checking) return;
    setVerification('checking');
    const pr = await refresh(targetPr).catch(() => undefined);
    if (
      pr?.number === targetPr.number &&
      prRepoKey(pr) === repo &&
      pr.baseRefName === to
    ) {
      setRequest({ decision, phase: 'confirmed' });
      setVerification(undefined);
    } else {
      setVerification('unconfirmed');
    }
  };
  const phase = request?.phase;
  const labels = {
    queued: 'queue.midTurnQueued',
    running:
      session.isWaitingForPermission || session.isWaitingForUserQuestion
        ? 'sidebar.stackSync.waiting'
        : 'sidebar.stackSync.running',
    pending: 'sidebar.stackSync.sent',
    failed: 'sidebar.stackSync.stopped',
    uncertain: 'sidebar.stackSync.uncertain',
    confirmed: 'sidebar.stackSync.confirmed',
  };
  return (
    <div
      data-testid="session-retarget-bar"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-muted/50 px-3 py-1 text-xs text-foreground"
    >
      <span>
        {t('sidebar.stackSync.retarget')} <bdi>#{upstreamPr.number}</bdi>
      </span>
      <bdi
        dir="ltr"
        className="min-w-0 truncate font-mono text-muted-foreground"
        title={phase ? `${from} → ${to}` : from}
      >
        #{targetPr.number} {phase ? `→ ${to}` : `· ${from}`}
      </bdi>
      {phase && phase !== 'sending' ? (
        <>
          <span role="status">
            {t(labels[phase])}
            {checking
              ? ` · ${t('common.loading')}`
              : (phase === 'pending' ||
                  (verification === 'unconfirmed' && phase !== 'uncertain')) &&
                ` · ${t('sidebar.stackSync.pending')}`}
          </span>
          {refresh && phase !== 'queued' && phase !== 'confirmed' && (
            <Button
              size="sm"
              variant="outline"
              disabled={checking}
              onClick={() => void check()}
            >
              {t('sidebar.stackSync.check')}
            </Button>
          )}
          {phase === 'failed' && sameAction && (
            <Button
              size="sm"
              disabled={checking}
              onClick={() => setRequest(undefined)}
            >
              {t('sidebar.stackSync.retry')}
            </Button>
          )}
          {!sameAction &&
            !checking &&
            (phase === 'confirmed' ||
              (pending && phase !== 'queued' && phase !== 'running')) && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setRequest(undefined)}
              >
                {t('sidebar.stackSync.close')}
              </Button>
            )}
        </>
      ) : (
        <StackSyncPanel
          key={JSON.stringify([
            session.workspaceCwd,
            session.sessionId,
            repo,
            upstreamPr.number,
            targetPr.number,
            from,
            to,
            targetPr.activity?.headSha,
            lifecycle.upstreamHeadSha,
          ])}
          downstream={{ target: session, lifecycle }}
          retarget={decision}
          queuedPrompts={queuedPrompts}
          extraCount={0}
          onSendSyncFollowUp={send}
        />
      )}
    </div>
  );
}

function StackSyncCard({
  session,
  compact,
  onSendSyncFollowUp,
  client,
}: SessionStackSyncCardProps & { client: DaemonClient }) {
  const sessions = useStackSessions(client, session);
  const items = useMemo(
    () => collectStackDownstream(sessions, session),
    [sessions, session],
  );
  // A confirmed sync rebases the checkout but does not rewrite the recorded
  // creation base, so the same downstream keeps its verdict and stays first in
  // the queue. Advancing past the decisions already sent is what makes the
  // other members reachable; the stale verdict itself is left untouched.
  const keyOf = (item: StackDownstream) =>
    `${item.target.sessionId}:${item.lifecycle.state}:${item.lifecycle.upstreamHeadSha ?? ''}`;
  const [sentKeys, setSentKeys] = useState<readonly string[]>([]);
  const pending = items.filter((item) => !sentKeys.includes(keyOf(item)));
  // Once every member is sent, stay on the last one sent: its panel key is
  // unchanged, so the result survives and the confirm button stays gone.
  // Falling back to the first item would remount a fresh panel for a target
  // already synced and offer to dispatch the same instruction again.
  const lastSentKey = sentKeys[sentKeys.length - 1];
  const primary =
    pending[0] ?? items.find((item) => keyOf(item) === lastSentKey);
  if (!primary) return null;
  const { lifecycle } = primary;
  // A new target, verdict, or upstream head is a new decision. Remounting
  // drops the previous confirmation and result instead of letting a stale
  // "sent" hide the confirm button, or an in-flight send report onto a
  // different session.
  return (
    <StackSyncPanel
      key={`${primary.target.sessionId}:${lifecycle.state}:${lifecycle.upstreamHeadSha ?? ''}`}
      downstream={primary}
      extraCount={pending.filter((item) => item !== primary).length}
      compact={compact}
      onSendSyncFollowUp={onSendSyncFollowUp}
      onSent={() =>
        setSentKeys((prev) => {
          const key = keyOf(primary);
          return prev.includes(key) ? prev : [...prev, key];
        })
      }
    />
  );
}

function StackSyncPanel({
  downstream,
  extraCount,
  compact,
  onSendSyncFollowUp,
  onSent,
  retarget,
  queuedPrompts,
}: RetargetDispatch & {
  retarget?: ReturnType<typeof pendingRetarget>;
  downstream: StackDownstream;
  extraCount: number;
  compact?: boolean;
  onSent?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const sendingRef = useRef(false);
  const { lifecycle, target } = downstream;
  const prompt = useMemo(
    () => buildStackSyncFollowUpPrompt(lifecycle, target),
    [lifecycle, target],
  );
  const stateLabel = t(STATE_LABEL_KEY[lifecycle.state]);
  const dependencyOnly = lifecycle.dependencyOnly === true;
  const targetName = target.displayName?.trim() || target.sessionId.slice(0, 8);
  // The count belongs in the accessible name and the tooltip, not only in the
  // ellipsized text: a narrow header truncates the visible label first, and
  // `compact` renders no text at all.
  const countSuffix = extraCount > 0 ? ` +${extraCount}` : '';
  const panelHeading = dependencyOnly
    ? stateLabel
    : t('sidebar.stackSync.action');
  const instruction = retarget
    ? `First verify ${retarget.repo} PR #${retarget.targetPr.number} is open on this checkout, still targets ${retarget.from}, and #${retarget.upstreamPr.number} merged into ${retarget.to}. Stop on mismatch or uncertainty. Preserve only this PR's changes even after a squash merge. Check downstream dependencies. Do not merge or delete branches. Verify the final remote base, diff and CI.\n\n${prompt}`
    : prompt;
  const queued = queuedPrompts?.some((item) => item.text === instruction);
  const receipt = sent
    ? t('sidebar.stackSync.sent')
    : queued
      ? t('queue.midTurnQueued')
      : undefined;
  const retargetLabel =
    retarget &&
    (receipt ?? t('sidebar.stackSync.retargetTo', { branch: retarget.to }));
  const triggerLabel =
    retargetLabel ??
    (dependencyOnly
      ? `${stateLabel}${countSuffix}`
      : `${t('sidebar.stackSync.action')} · ${stateLabel}${countSuffix}`);

  const confirm = async () => {
    if (sendingRef.current || !instruction || receipt) return;
    sendingRef.current = true;
    setSending(true);
    setError(undefined);
    try {
      const result = await onSendSyncFollowUp(target.sessionId, instruction);
      if (result === 'queued') return;
      setSent(true);
      onSent?.();
    } catch (sendError) {
      setError(extractErrorDetail(sendError));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={[
            compact ? styles.compactTrigger : styles.trigger,
            STATE_TONE_CLASS[lifecycle.state],
          ]
            .filter(Boolean)
            .join(' ')}
          data-testid={
            retarget ? 'session-retarget-trigger' : 'session-stack-sync-trigger'
          }
          data-stack-state={lifecycle.state}
          aria-label={triggerLabel}
          title={triggerLabel}
        >
          <GitCompareArrowsIcon aria-hidden="true" />
          {compact ? null : (
            <>
              <span className={styles.triggerLabel}>
                {retargetLabel ?? stateLabel}
              </span>
              {extraCount > 0 ? (
                <span className={styles.triggerCount}>+{extraCount}</span>
              ) : null}
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={12}
        className={styles.panel}
        aria-label={panelHeading}
        data-testid="session-stack-sync-panel"
      >
        <div className={styles.heading}>{panelHeading}</div>
        <p
          className={
            retarget ? styles.line : [styles.line, styles.target].join(' ')
          }
          title={retarget ? undefined : targetName}
        >
          {retarget ? (
            <bdi dir="ltr">
              #{retarget.targetPr.number} · {retarget.from} → {retarget.to}
            </bdi>
          ) : (
            t('sidebar.stackSync.target', { name: targetName })
          )}
        </p>
        <p className={styles.line} data-testid="session-stack-sync-summary">
          {lifecycle.state === 'upstream-merged-retarget'
            ? t('sidebar.stackSync.summaryMerged', {
                number: lifecycle.upstreamPr?.number ?? 0,
              })
            : lifecycle.state === 'upstream-updated-stale'
              ? t('sidebar.stackSync.summaryStale', {
                  sha: lifecycle.upstreamHeadSha?.slice(0, 8) ?? '',
                })
              : dependencyOnly
                ? t('sidebar.stackSync.summaryDependencyBlocked')
                : t('sidebar.stackSync.summaryBlocked')}
        </p>
        {lifecycle.blockedReasons.length > 0 ? (
          <ul className={styles.reasons}>
            {lifecycle.blockedReasons.map((reason) => (
              <li key={reason}>{t(BLOCKED_REASON_KEY[reason])}</li>
            ))}
          </ul>
        ) : null}
        {receipt ? (
          <p className={styles.sent} role="status">
            {receipt}
          </p>
        ) : null}
        {error ? (
          <p className={styles.error} role="alert">
            {t('sidebar.stackSync.failed', { error })}
          </p>
        ) : null}
        <div className={styles.actions}>
          {prompt && !receipt ? (
            <Button
              size="sm"
              disabled={sending}
              data-testid="session-stack-sync-confirm"
              onClick={() => void confirm()}
            >
              {sending
                ? t('sidebar.stackSync.sending')
                : t('sidebar.stackSync.confirm')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            data-testid="session-stack-sync-cancel"
            onClick={() => setOpen(false)}
          >
            {receipt || !prompt
              ? t('sidebar.stackSync.close')
              : t('sidebar.stackSync.cancel')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
