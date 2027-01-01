/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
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
      submit: (key: string, id: string, prompt: string) => Promise<void>;
    })
  | null
>(null);

export function OverviewRetargetProvider({
  children,
  ...scope
}: RetargetScope & { children: ReactNode }) {
  const claimed = useRef(new Set<string>());
  const [receipts, setReceipts] = useState(new Map<string, Receipt>());
  async function submit(key: string, id: string, prompt: string) {
    if (!scope.send || claimed.current.has(key)) return;
    claimed.current.add(key);
    setReceipts((prev) => new Map(prev).set(key, 'sending'));
    try {
      await scope.send(id, prompt);
      setReceipts((prev) => new Map(prev).set(key, 'sent'));
    } catch {
      claimed.current.delete(key);
      setReceipts((prev) => new Map(prev).set(key, 'failed'));
    }
  }
  return (
    <RetargetContext.Provider value={{ ...scope, receipts, submit }}>
      {children}
    </RetargetContext.Provider>
  );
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
  const { workspaceCwd, callerId, sessions, receipts, submit } = scope;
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
    const prompt = buildStackSyncFollowUpPrompt(lifecycle, target);
    if (!prompt) return null;
    const key = JSON.stringify([
      workspaceCwd,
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
        key={`${callerId}:${key}`}
        pending={pending}
        name={target.displayName?.trim() || id}
        receipt={receipts.get(key)}
        onConfirm={() => void submit(key, id, instruction)}
      />
    );
  });
}

function focusAction(button: HTMLElement | null) {
  button?.focus();
}

function RetargetAction({
  pending,
  name,
  receipt,
  onConfirm,
}: {
  pending: NonNullable<ReturnType<typeof pendingRetarget>>;
  name: string;
  receipt?: Receipt;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState<boolean>();
  const { repo, targetPr, upstreamPr, from, to } = pending;
  return (
    <div className="flex min-w-0 flex-col items-start gap-2 border-t border-border p-2 text-xs wrap-anywhere">
      {receipt === 'failed' && (
        <p role="alert" className="text-destructive">
          {t('sidebar.stackSync.failed', {
            error: t('sidebar.stackSync.refused'),
          })}
        </p>
      )}
      {receipt === 'sent' || receipt === 'sending' ? (
        <p
          role="status"
          tabIndex={-1}
          ref={confirming ? focusAction : undefined}
        >
          #{targetPr.number} ·{' '}
          {t(
            receipt === 'sent'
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
              ref={focusAction}
              data-testid="overview-retarget-cancel"
              onClick={() => setConfirming(false)}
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
          ref={confirming === false ? focusAction : undefined}
          data-testid="overview-retarget-trigger"
          onClick={() => setConfirming(true)}
        >
          #{targetPr.number} ·{' '}
          {t('sidebar.stackSync.retargetTo', { branch: to })}
        </Button>
      )}
    </div>
  );
}
