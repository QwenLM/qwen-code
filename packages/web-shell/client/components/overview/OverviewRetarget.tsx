/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { extractErrorDetail } from '../../utils/errorDetail';
import {
  buildStackRetargetInstruction,
  buildStackSyncFollowUpPrompt,
  pendingRetarget,
  type PendingStackRetarget,
} from '../sidebar/session-stack-lifecycle';
import { isStackSyncDeliveryUncertainError } from '../sidebar/session-pr-stack-context';
import { Button } from '../ui/button';
import { isLiveVoiceCard, type SessionCard } from './overview-model';

type Receipt = 'sending' | 'sent' | 'uncertain' | { failed: string };

class RetargetDiscardError extends Error {}

interface RetargetScope {
  callerId?: string;
  workspaceCwd?: string;
  sessions: readonly DaemonSessionSummary[];
  send?: (id: string, prompt: string) => Promise<void>;
}

interface RetargetContextValue extends RetargetScope {
  receipts: ReadonlyMap<string, Receipt>;
  inFlight: ReadonlySet<string>;
  submit: (row: RetargetRow) => Promise<void>;
  acknowledge: (key: string) => void;
}

const RetargetContext = createContext<RetargetContextValue | null>(null);

function targetLockKey(workspaceCwd: string | undefined, sessionId: string) {
  return `${workspaceCwd ?? ''}\u0000${sessionId}`;
}

export function OverviewRetargetProvider({
  children,
  callerId,
  workspaceCwd,
  sessions,
  send,
}: RetargetScope & { children: ReactNode }) {
  const claimed = useRef(new Set<string>());
  const inFlightTargets = useRef(new Set<string>());
  const sendQueue = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef<RetargetScope | null>(null);
  useLayoutEffect(() => {
    latest.current = { callerId, workspaceCwd, sessions, send };
    return () => {
      latest.current = null;
    };
  }, [callerId, workspaceCwd, sessions, send]);
  const [receipts, setReceipts] = useState(new Map<string, Receipt>());
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const submit = useCallback(
    async (row: RetargetRow) => {
      const { key, id } = row;
      const targetKey = targetLockKey(workspaceCwd, id);
      if (
        !send ||
        claimed.current.has(key) ||
        inFlightTargets.current.has(targetKey)
      ) {
        return;
      }
      claimed.current.add(key);
      inFlightTargets.current.add(targetKey);
      setInFlight((prev) => new Set(prev).add(targetKey));
      setReceipts((prev) => new Map(prev).set(key, 'sending'));
      const task = sendQueue.current.then(async () => {
        try {
          const current = latest.current;
          if (
            !current?.send ||
            current.callerId !== callerId ||
            current.workspaceCwd !== workspaceCwd
          ) {
            throw new RetargetDiscardError('Retarget unavailable');
          }
          let decision: RetargetRow | undefined = row;
          if (current.sessions !== sessions) {
            const target = current.sessions.find(
              (session) =>
                session.sessionId === id &&
                session.workspaceCwd === workspaceCwd,
            );
            decision = target && retargetRow(target, current);
          }
          if (
            decision?.key !== key ||
            decision?.payloadKey !== row.payloadKey
          ) {
            throw new RetargetDiscardError('Retarget changed');
          }
          await current.send(id, decision.instruction);
          setReceipts((prev) => new Map(prev).set(key, 'sent'));
        } catch (error) {
          if (isStackSyncDeliveryUncertainError(error)) {
            setReceipts((prev) => new Map(prev).set(key, 'uncertain'));
            return;
          }
          claimed.current.delete(key);
          setReceipts((prev) => {
            const next = new Map(prev);
            if (error instanceof RetargetDiscardError) next.delete(key);
            else next.set(key, { failed: extractErrorDetail(error) });
            return next;
          });
        } finally {
          inFlightTargets.current.delete(targetKey);
          setInFlight((prev) => {
            if (!prev.has(targetKey)) return prev;
            const next = new Set(prev);
            next.delete(targetKey);
            return next;
          });
        }
      });
      sendQueue.current = task.catch(() => {});
      await task;
    },
    [callerId, workspaceCwd, sessions, send],
  );
  const acknowledge = useCallback((key: string) => {
    setReceipts((previous) => {
      if (previous.get(key) !== 'uncertain') return previous;
      claimed.current.delete(key);
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
  }, []);
  const value = useMemo<RetargetContextValue>(
    () => ({
      callerId,
      workspaceCwd,
      sessions,
      send,
      receipts,
      inFlight,
      submit,
      acknowledge,
    }),
    [
      callerId,
      workspaceCwd,
      sessions,
      send,
      receipts,
      inFlight,
      submit,
      acknowledge,
    ],
  );
  return (
    <RetargetContext.Provider value={value}>
      {children}
    </RetargetContext.Provider>
  );
}

interface RetargetRow {
  id: string;
  name: string;
  pending: PendingStackRetarget;
  key: string;
  payloadKey: string;
  instruction: string;
}

function retargetRow(
  target: DaemonSessionSummary,
  { callerId, workspaceCwd, sessions }: RetargetScope,
): RetargetRow | undefined {
  const id = target.sessionId;
  if (
    !callerId ||
    !workspaceCwd ||
    !id ||
    id === callerId ||
    target.workspaceCwd !== workspaceCwd ||
    target.sourceType === 'standalone' ||
    isLiveVoiceCard(target) ||
    target.isArchived ||
    target.archivedAt ||
    target.worktree?.worktreeRemoved
  ) {
    return;
  }
  const pending = pendingRetarget(sessions, target);
  if (!pending) return;
  const prompt = buildStackSyncFollowUpPrompt(pending.lifecycle, target);
  if (!prompt) return;
  return {
    id,
    name: target.displayName?.trim() || id,
    pending,
    key: JSON.stringify([
      workspaceCwd,
      callerId,
      id,
      pending.repo,
      pending.targetPr.number,
      pending.upstreamPr.number,
      pending.from,
      pending.to,
    ]),
    payloadKey: JSON.stringify([
      pending.targetPr.activity?.headSha,
      pending.lifecycle.upstreamHeadSha,
    ]),
    instruction: buildStackRetargetInstruction(pending, prompt),
  };
}

interface RetargetFocus {
  id: string;
  dialog: HTMLElement | null;
}

export function OverviewRetarget({
  members,
  visibleCards,
  anchorId,
}: {
  members: readonly DaemonSessionSummary[];
  visibleCards: readonly (SessionCard | undefined)[];
  anchorId: string;
}) {
  const scope = useContext(RetargetContext);
  const restoreFocus = useRef<RetargetFocus | null>(null);
  // A replacement action gets first chance to restore focus. If the target
  // disappeared altogether, keep keyboard navigation inside the popover.
  useLayoutEffect(() => {
    const dialog = restoreFocus.current?.dialog;
    if (dialog && isFocusUnclaimed(dialog.getRootNode())) dialog.focus();
    restoreFocus.current = null;
  });
  const { workspaceCwd, callerId, sessions } = scope ?? {};
  const enabled = Boolean(scope?.send);
  const rows = useMemo(() => {
    if (!enabled || !callerId || !workspaceCwd || !sessions) return [];
    const visible = visibleCards.some(
      (card) =>
        card?.sessionId === anchorId &&
        card.workspaceCwd === workspaceCwd &&
        card.sourceType !== 'standalone' &&
        !isLiveVoiceCard(card),
    );
    if (!visible) return [];
    return members.flatMap(
      (target) =>
        retargetRow(target, { workspaceCwd, callerId, sessions }) ?? [],
    );
  }, [
    enabled,
    members,
    visibleCards,
    anchorId,
    workspaceCwd,
    callerId,
    sessions,
  ]);
  if (!scope) return null;
  return rows.map((row) => (
    <RetargetAction
      key={row.key}
      row={row}
      restoreFocus={restoreFocus}
      receipt={scope.receipts.get(row.key)}
      busy={scope.inFlight.has(targetLockKey(workspaceCwd, row.id))}
      onConfirm={() => void scope.submit(row)}
      onAcknowledge={() => scope.acknowledge(row.key)}
    />
  ));
}

function RetargetAction({
  row: { id, pending, name },
  restoreFocus,
  receipt,
  busy,
  onConfirm,
  onAcknowledge,
}: {
  row: RetargetRow;
  restoreFocus: { current: RetargetFocus | null };
  receipt?: Receipt;
  busy: boolean;
  onConfirm: () => void;
  onAcknowledge: () => void;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const focusAfterRender = useRef<'cancel' | 'trigger' | null>(null);
  const mountedRef = useRef(false);
  const actionRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const { repo, targetPr, upstreamPr, from, to } = pending;
  const sending = busy || receipt === 'sending';

  useLayoutEffect(() => {
    const action = actionRef.current;
    return () => {
      if (action?.contains(getShadowAwareActiveElement(action))) {
        restoreFocus.current = {
          id,
          dialog: action.closest('[data-web-shell-overview-stack-details]'),
        };
      }
    };
  }, [id, restoreFocus]);

  useLayoutEffect(() => {
    const target = focusAfterRender.current;
    focusAfterRender.current = null;
    if (target === 'cancel') cancelRef.current?.focus();
    else if (target === 'trigger') triggerRef.current?.focus();
    else {
      const active =
        getShadowAwareActiveElement(actionRef.current) ??
        document.activeElement;
      const lostFocus = !active || active === document.body;
      const shouldFocus = lostFocus
        ? !restoreFocus.current || restoreFocus.current.id === id
        : !mountedRef.current &&
          !active.closest('[data-web-shell-overview-stack-details]');
      const failed = receipt === 'uncertain' || typeof receipt === 'object';
      if (shouldFocus) {
        if (sending || receipt === 'sent') statusRef.current?.focus();
        else if (failed) alertRef.current?.focus();
        else if (lostFocus) triggerRef.current?.focus();
      }
    }
    mountedRef.current = true;
  }, [confirming, id, receipt, restoreFocus, sending]);

  return (
    <div
      ref={actionRef}
      className="flex min-w-0 flex-col items-start gap-2 border-t border-border p-2 text-xs wrap-anywhere"
    >
      {receipt !== undefined && typeof receipt === 'object' && !busy && (
        <p
          role="alert"
          tabIndex={-1}
          ref={alertRef}
          className="text-destructive"
        >
          {t('sidebar.stackSync.failed', { error: receipt.failed })}
        </p>
      )}
      {receipt === 'uncertain' && !sending ? (
        <>
          <p
            role="alert"
            tabIndex={-1}
            ref={alertRef}
            className="text-destructive"
          >
            {t('sidebar.stackSync.deliveryUncertain')}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="pointer-coarse:min-h-11"
            data-testid="overview-retarget-acknowledge"
            onClick={() => {
              focusAfterRender.current = 'trigger';
              setConfirming(false);
              onAcknowledge();
            }}
          >
            {t('sidebar.stackSync.close')}
          </Button>
        </>
      ) : receipt === 'sent' || sending ? (
        <p role="status" tabIndex={-1} ref={statusRef}>
          #{targetPr.number} ·{' '}
          {t(
            receipt === 'sent' && !sending
              ? 'sidebar.stackSync.sent'
              : 'sidebar.stackSync.sending',
          )}
        </p>
      ) : confirming ? (
        <>
          <p>{t('sidebar.stackSync.target', { name })}</p>
          <p className="font-mono" dir="ltr">
            {repo}#{targetPr.number} · {from} → {to}
          </p>
          <p className="text-muted-foreground">
            {t('sidebar.stackSync.summaryMerged', {
              number: upstreamPr.number,
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="pointer-coarse:min-h-11"
              data-testid="overview-retarget-confirm"
              onClick={() => {
                setConfirming(false);
                onConfirm();
              }}
            >
              {t('sidebar.stackSync.confirm')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="pointer-coarse:min-h-11"
              ref={cancelRef}
              data-testid="overview-retarget-cancel"
              onClick={() => {
                focusAfterRender.current = 'trigger';
                setConfirming(false);
              }}
            >
              {t('sidebar.stackSync.cancel')}
            </Button>
          </div>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-auto max-w-full py-2 whitespace-normal wrap-anywhere pointer-coarse:min-h-11"
          ref={triggerRef}
          data-testid="overview-retarget-trigger"
          onClick={() => {
            focusAfterRender.current = 'cancel';
            setConfirming(true);
          }}
        >
          #{targetPr.number} ·{' '}
          {t('sidebar.stackSync.retargetTo', { branch: to })}
        </Button>
      )}
    </div>
  );
}
