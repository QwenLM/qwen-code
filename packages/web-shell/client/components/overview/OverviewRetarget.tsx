/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  isDelivery,
  prBindingIdentity,
  prRepoKey,
} from '../sidebar/session-stack';
import {
  buildStackSyncFollowUpPrompt,
  pendingRetarget,
} from '../sidebar/session-stack-lifecycle';
import { Button } from '../ui/button';
import { isLiveVoiceCard, type SessionCard } from './overview-model';

type Receipt = 'sending' | 'sent' | 'failed';

interface RetargetScope {
  callerId?: string;
  workspaceCwd?: string;
  sessions: readonly DaemonSessionSummary[];
  send?: (id: string, prompt: string) => Promise<void>;
}

const RetargetContext = createContext<
  | (RetargetScope & {
      receipts: ReadonlyMap<string, Receipt>;
      inFlight: ReadonlySet<string>;
      submit: (key: string, id: string, prompt: string) => Promise<void>;
    })
  | null
>(null);

function targetLockKey(workspaceCwd: string | undefined, sessionId: string) {
  return `${workspaceCwd ?? ''}\u0000${sessionId}`;
}

export function OverviewRetargetProvider({
  children,
  ...scope
}: RetargetScope & { children: ReactNode }) {
  const claimed = useRef(new Set<string>());
  const inFlightTargets = useRef(new Set<string>());
  const [receipts, setReceipts] = useState(new Map<string, Receipt>());
  const [inFlight, setInFlight] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  async function submit(key: string, id: string, prompt: string) {
    const targetKey = targetLockKey(scope.workspaceCwd, id);
    if (
      !scope.send ||
      claimed.current.has(key) ||
      inFlightTargets.current.has(targetKey)
    ) {
      return;
    }
    claimed.current.add(key);
    inFlightTargets.current.add(targetKey);
    setInFlight((prev) => new Set(prev).add(targetKey));
    setReceipts((prev) => new Map(prev).set(key, 'sending'));
    try {
      await scope.send(id, prompt);
      setReceipts((prev) => new Map(prev).set(key, 'sent'));
    } catch {
      claimed.current.delete(key);
      setReceipts((prev) => new Map(prev).set(key, 'failed'));
    } finally {
      inFlightTargets.current.delete(targetKey);
      setInFlight((prev) => {
        if (!prev.has(targetKey)) return prev;
        const next = new Set(prev);
        next.delete(targetKey);
        return next;
      });
    }
  }
  return (
    <RetargetContext.Provider value={{ ...scope, receipts, inFlight, submit }}>
      {children}
    </RetargetContext.Provider>
  );
}

function shortBranchName(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('origin/')
    ? trimmed.slice('origin/'.length)
    : trimmed;
}

function deliveryPrIdentity(
  pr: NonNullable<DaemonSessionSummary['prs']>[number],
): string {
  return prBindingIdentity(pr)?.url ?? `${pr.number}\u0000${pr.url}`;
}

function hasAmbiguousInferredUpstream(
  sessions: readonly DaemonSessionSummary[],
  target: DaemonSessionSummary,
  from: string,
  repo: string,
): boolean {
  const hasExplicitPrDeclaration = target.prs?.some(
    (pr) =>
      isDelivery(pr) &&
      (pr.dependsOnPrs !== undefined || pr.dependsOnPrsUpdatedAt !== undefined),
  );
  if (hasExplicitPrDeclaration) return false;
  const targetBase = shortBranchName(from);
  const matchedSessions = new Set<string>();
  const matchedPrs = new Set<string>();
  for (const session of sessions) {
    if (
      session.sessionId === target.sessionId ||
      session.workspaceCwd !== target.workspaceCwd
    ) {
      continue;
    }
    let matched = false;
    for (const pr of session.prs ?? []) {
      if (!isDelivery(pr) || prRepoKey(pr) !== repo) continue;
      const head = pr.headRefName?.trim();
      if (!head || shortBranchName(head) !== targetBase) continue;
      matched = true;
      matchedPrs.add(deliveryPrIdentity(pr));
    }
    if (matched) matchedSessions.add(session.sessionId);
  }
  return matchedSessions.size > 1 || matchedPrs.size > 1;
}

function hasUniqueDeliveryOwner(
  sessions: readonly DaemonSessionSummary[],
  target: DaemonSessionSummary,
  targetPr: NonNullable<DaemonSessionSummary['prs']>[number],
): boolean {
  const targetIdentity = deliveryPrIdentity(targetPr);
  const owners = new Set<string>();
  for (const session of sessions) {
    if (session.workspaceCwd !== target.workspaceCwd) continue;
    if (
      (session.prs ?? []).some(
        (pr) => isDelivery(pr) && deliveryPrIdentity(pr) === targetIdentity,
      )
    ) {
      owners.add(session.sessionId);
    }
  }
  return owners.size === 1 && owners.has(target.sessionId);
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
  if (!scope?.send || !scope.callerId || !scope.workspaceCwd) return null;
  const { workspaceCwd, callerId, sessions, receipts, inFlight, submit } =
    scope;
  const visible = new Set<string>();
  for (const card of visibleCards) {
    if (
      card?.workspaceCwd === workspaceCwd &&
      card.sourceType !== 'standalone' &&
      !isLiveVoiceCard(card)
    ) {
      visible.add(card.sessionId);
    }
  }
  if (!visible.has(anchorId)) return null;
  return members.map((target) => {
    const id = target.sessionId;
    if (
      !id ||
      id === callerId ||
      !visible.has(id) ||
      target.workspaceCwd !== workspaceCwd ||
      target.archivedAt ||
      target.worktree?.worktreeRemoved
    )
      return null;
    const pending = pendingRetarget(sessions, target);
    if (!pending || !visible.has(pending.lifecycle.upstream.sessionId))
      return null;
    const { repo, lifecycle, targetPr, upstreamPr, from, to } = pending;
    if (hasAmbiguousInferredUpstream(sessions, target, from, repo)) return null;
    if (!hasUniqueDeliveryOwner(sessions, target, targetPr)) return null;
    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target);
    if (!prompt) return null;
    const key = JSON.stringify([
      workspaceCwd,
      callerId,
      id,
      repo,
      targetPr.number,
      upstreamPr.number,
      from,
      to,
      targetPr.activity?.headSha,
      lifecycle.upstreamHeadSha,
    ]);
    const instruction = `First verify ${repo} PR #${targetPr.number} is open on this checkout, still targets ${from}, and #${upstreamPr.number} merged into ${to}. Stop on mismatch or uncertainty. Preserve only this PR's changes even after a squash merge. Check downstream dependencies. Do not merge or delete branches. Verify the final remote base, diff and CI.\n\n${prompt}`;
    return (
      <RetargetAction
        key={key}
        pending={pending}
        name={target.displayName?.trim() || id}
        receipt={receipts.get(key)}
        busy={inFlight.has(targetLockKey(workspaceCwd, id))}
        onConfirm={() => void submit(key, id, instruction)}
      />
    );
  });
}

function RetargetAction({
  pending,
  name,
  receipt,
  busy,
  onConfirm,
}: {
  pending: NonNullable<ReturnType<typeof pendingRetarget>>;
  name: string;
  receipt?: Receipt;
  busy: boolean;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const focusAfterRender = useRef<'cancel' | 'trigger' | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const { repo, targetPr, upstreamPr, from, to } = pending;
  const sending = busy || receipt === 'sending';

  useLayoutEffect(() => {
    if (receipt === 'failed' && !busy) {
      alertRef.current?.focus();
      return;
    }
    if (sending || receipt === 'sent') {
      statusRef.current?.focus();
      return;
    }
    const target = focusAfterRender.current;
    focusAfterRender.current = null;
    if (target === 'cancel') cancelRef.current?.focus();
    else if (target === 'trigger') triggerRef.current?.focus();
  }, [busy, confirming, receipt, sending]);

  return (
    <div className="flex min-w-0 flex-col items-start gap-2 border-t border-border p-2 text-xs wrap-anywhere">
      {receipt === 'failed' && !busy && (
        <p
          role="alert"
          tabIndex={-1}
          ref={alertRef}
          className="text-destructive"
        >
          {t('sidebar.stackSync.failed', {
            error: t('sidebar.stackSync.refused'),
          })}
        </p>
      )}
      {receipt === 'sent' || sending ? (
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
              onClick={onConfirm}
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
