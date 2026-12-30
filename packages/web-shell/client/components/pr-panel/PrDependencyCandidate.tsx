/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { fetchWorkspaceGitHubPrDiscussion } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { prBodyDependencyCandidate } from '../sidebar/pr-body-dependency';
import { PrDependencyContext } from './pr-dependency-context';
import type { PrDiscussionData } from './pr-discussion-types';
import { parseGitHubPrUrl } from './pr-link';
import { canonicalDependencyBindingUrl } from '../../utils/pr-command';

export function PrDependencyCandidate({
  discussion,
  workspaceCwd,
  prUrl,
  prNumber,
  repo,
  onUnmountFocus,
}: {
  discussion: PrDiscussionData;
  workspaceCwd: string;
  prUrl: string;
  prNumber: number;
  repo?: string;
  onUnmountFocus?: () => void;
}) {
  const scope = useContext(PrDependencyContext);
  const target = parseGitHubPrUrl(prUrl);
  const canonicalTarget = target
    ? canonicalDependencyBindingUrl(target.url)
    : undefined;
  const slug = target && `${target.owner}/${target.repo}`;
  const enabled = scope !== null;
  const upstream = useMemo(
    () =>
      enabled &&
      slug &&
      !discussion.bodyTruncated &&
      typeof discussion.body === 'string'
        ? prBodyDependencyCandidate(discussion.body, slug, prNumber)
        : undefined,
    [enabled, slug, discussion.body, discussion.bodyTruncated, prNumber],
  );
  if (
    !scope ||
    !upstream ||
    !target ||
    !canonicalTarget ||
    target.host !== 'github.com' ||
    target.number !== prNumber ||
    (repo &&
      repo.toLowerCase() !== slug?.toLowerCase() &&
      repo.toLowerCase() !== target.repoSlug.toLowerCase()) ||
    scope.session.workspaceCwd !== workspaceCwd ||
    discussion.number !== prNumber ||
    canonicalDependencyBindingUrl(discussion.url) !== canonicalTarget
  )
    return null;
  const bindings = scope.session.prs?.filter(
    (pr) =>
      pr.number === prNumber &&
      canonicalDependencyBindingUrl(pr.url) === canonicalTarget,
  );
  const delivery = bindings?.[0];
  if (
    !delivery ||
    bindings?.length !== 1 ||
    canonicalDependencyBindingUrl(delivery.url) !== canonicalTarget ||
    (delivery.source !== 'create' && delivery.source !== 'worktree') ||
    delivery.role === 'review' ||
    delivery.role === 'verify' ||
    delivery.dependsOnPrs !== undefined
  )
    return null;
  return (
    <ConfirmDependency
      key={JSON.stringify([
        scope.clientId,
        scope.session.sessionId,
        workspaceCwd,
        target.url,
        upstream,
        discussion.headSha,
        discussion.updatedAt,
        delivery.dependsOnPrsUpdatedAt,
      ])}
      discussion={discussion}
      upstream={upstream}
      onUnmountFocus={onUnmountFocus}
    />
  );
}

function ConfirmDependency({
  discussion,
  upstream,
  onUnmountFocus,
}: {
  discussion: PrDiscussionData;
  upstream: number;
  onUnmountFocus?: () => void;
}) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  const { clientId, session, sendPrompt } = useContext(PrDependencyContext)!;
  const [step, setStep] = useState<
    'offer' | 'confirm' | 'checking' | 'sent' | 'failed'
  >('offer');
  const pending = useRef<AbortController | null>(null);
  const previousStep = useRef(step);
  const offerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLSpanElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const focusInside = useRef(false);
  const focusFallback = useRef(onUnmountFocus);
  focusFallback.current = onUnmountFocus;
  useLayoutEffect(
    () => () => pending.current?.abort(),
    [client, discussion.body],
  );
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const handleFocus = () => {
      focusInside.current = true;
    };
    const handleBlur = (event: FocusEvent) => {
      if (!row.contains(event.relatedTarget as Node | null))
        focusInside.current = false;
    };
    row.addEventListener('focusin', handleFocus);
    row.addEventListener('focusout', handleBlur);
    return () => {
      row.removeEventListener('focusin', handleFocus);
      row.removeEventListener('focusout', handleBlur);
      if (focusInside.current || row.contains(document.activeElement)) {
        focusInside.current = false;
        focusFallback.current?.();
      }
    };
  }, []);
  useLayoutEffect(() => {
    if (step === 'confirm') confirmRef.current?.focus();
    else if (
      step === 'offer' &&
      (previousStep.current === 'confirm' ||
        previousStep.current === 'checking' ||
        previousStep.current === 'failed')
    )
      offerRef.current?.focus();
    else if (step === 'checking' || step === 'sent' || step === 'failed')
      statusRef.current?.focus();
    previousStep.current = step;
  }, [step]);
  const target = parseGitHubPrUrl(discussion.url)!;
  const parent = `https://${target.repoSlug}/pull/${upstream}`;
  const cwd = session.workspaceCwd!;
  function cancel() {
    pending.current?.abort();
    pending.current = null;
    setStep('offer');
  }
  async function confirm() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setStep('checking');
    const startedAt = Date.now();
    try {
      const [child, base] = await Promise.all(
        [target.number, upstream].map((number) =>
          fetchWorkspaceGitHubPrDiscussion(client, cwd, number, {
            repo: target.repoSlug,
            refresh: true,
            signal,
          }),
        ),
      );
      signal.throwIfAborted();
      const current = child.discussion;
      const isFresh = () =>
        Math.abs(Date.now() - startedAt) <= 60_000 &&
        [child, base].every(
          (response) =>
            response.workspaceCwd === cwd &&
            Number.isFinite(response.fetchedAt) &&
            response.fetchedAt > 0,
        );
      if (
        !isFresh() ||
        current.number !== target.number ||
        current.url !== discussion.url ||
        current.bodyTruncated ||
        current.body !== discussion.body ||
        current.headSha !== discussion.headSha ||
        current.id !== discussion.id ||
        base.discussion.number !== upstream ||
        base.discussion.url.toLowerCase() !== parent.toLowerCase()
      ) {
        pending.current = null;
        setStep('failed');
        return;
      }
      await sendPrompt(`/pr depends ${target.url} ${parent} --if-empty`, {
        suppressInputHistory: true,
        beforeDispatch: (id) => {
          signal.throwIfAborted();
          if (id !== clientId || !isFresh())
            throw new Error(t('prPanel.dependency.refresh'));
        },
      });
      setStep('sent');
    } catch {
      if (pending.current === controller) pending.current = null;
      if (signal.aborted) return;
      setStep('failed');
    }
  }
  return (
    <div
      ref={rowRef}
      className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm"
      role="group"
    >
      <span className="break-all" dir="auto">
        {t('prPanel.dependency.candidate', {
          delivery: `${target.owner}/${target.repo}#${target.number}`,
          upstream,
        })}
      </span>
      {step === 'offer' && (
        <Button
          ref={offerRef}
          type="button"
          variant="outline"
          onClick={() => setStep('confirm')}
        >
          {t('prPanel.dependency.bind')}
        </Button>
      )}
      {step === 'confirm' && (
        <>
          <Button type="button" variant="outline" onClick={cancel}>
            {t('common.cancel')}
          </Button>
          <Button ref={confirmRef} type="button" onClick={() => void confirm()}>
            {t('prPanel.dependency.confirm')}
          </Button>
        </>
      )}
      {step === 'checking' && (
        <Button type="button" variant="outline" onClick={cancel}>
          {t('common.cancel')}
        </Button>
      )}
      {step === 'failed' && (
        <Button
          type="button"
          variant="outline"
          onClick={() => setStep('offer')}
        >
          {t('prPanel.discussion.retry')}
        </Button>
      )}
      <span ref={statusRef} role="status" tabIndex={-1}>
        {step === 'failed'
          ? t('prPanel.dependency.refresh')
          : step === 'sent'
            ? t('prPanel.dependency.sent')
            : step === 'checking'
              ? '…'
              : null}
      </span>
    </div>
  );
}
