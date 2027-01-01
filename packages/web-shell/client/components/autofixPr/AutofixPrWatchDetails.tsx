/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, type ReactElement } from 'react';
import { XIcon } from 'lucide-react';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import { useI18n } from '../../i18n';
import {
  canonicalKey,
  isWatchActivePhase,
  watchPhase,
  watchPrUrlKey,
  stopCommand,
  resumeCommand,
  type IndexedAutofixPrWatch,
} from '../../utils/autofixPrWatches';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  type AutofixPrContextValue,
} from './AutofixPrContext';
import type { AutofixPrTargetSession } from './AutofixPrActionButton';
import { AutofixPrWatchSummary } from './AutofixPrWatchSummary';

const MOBILE_WATCH_SHEET_QUERY = '(max-width: 767px), (pointer: coarse)';

export function AutofixPrWatchDetails({
  entry,
  ctx,
  session,
  cwd,
  run,
  children,
}: {
  entry: IndexedAutofixPrWatch;
  ctx: AutofixPrContextValue;
  session?: AutofixPrTargetSession;
  cwd?: string;
  run: (action: () => Promise<void>) => void;
  children: ReactElement;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const mobile = useIsLargeScreen(MOBILE_WATCH_SHEET_QUERY);
  const { watch } = entry;
  const list = getAutofixWatchListForWorkspace(ctx, cwd);
  const prKey = watchPrUrlKey(watch);
  const sessionId = session?.sessionId.trim();
  const sameClone = Boolean(
    cwd &&
      (list?.root && entry.listRoot
        ? list.root === entry.listRoot
        : cwd === entry.workspaceCwd),
  );
  const ownWatch =
    prKey && sessionId && sameClone && list?.available
      ? list.watches.find(
          (candidate) =>
            watchPrUrlKey(candidate) === prKey &&
            candidate.session === sessionId &&
            isWatchActivePhase(watchPhase(candidate)),
        )
      : undefined;
  const here = Boolean(ownWatch && ownWatch.session === watch.session);
  const activeWatch = ownWatch ?? watch;
  const activePhase = ownWatch ? watchPhase(ownWatch) : entry.phase;
  const otherDecisions: ReactElement[] = [];
  if (open && entry.needsHumanCount > activeWatch.needsHuman.length) {
    const seen = new Set([entry.listRoot ?? entry.workspaceKey]);
    for (const [key, source] of ctx.lists) {
      const clone = source.root ?? key;
      if (seen.has(clone)) continue;
      const other = source.watches.find(
        (candidate) => watchPrUrlKey(candidate) === prKey,
      );
      if (!other) continue;
      seen.add(clone);
      if (other.ended || other.stopped || !other.needsHuman.length) continue;
      otherDecisions.push(
        <section key={clone} className="border-b pb-3 text-xs">
          <strong>{clone || other.session}</strong>
          <AutofixPrWatchSummary watch={other} expanded />
        </section>,
      );
    }
  }
  const watchError = ctx.errorForWorkspace
    ? ctx.errorForWorkspace(cwd)
    : ctx.error;
  const locallyStarted = Boolean(
    prKey && ctx.locallyStartedPrKeys?.has(canonicalKey(prKey)),
  );
  const canRun =
    !watchError &&
    !locallyStarted &&
    here &&
    !session?.isArchived &&
    !session?.worktreeRemoved &&
    isAutofixWatchStateReady(ctx, cwd) &&
    ctx.canStartInWorkspace(cwd);
  const act = (work: () => Promise<void>) => {
    setOpen(false);
    run(work);
  };
  const title = t('autofixPr.action.openWatchHint', { number: activeWatch.pr });
  const Heading = mobile ? DialogTitle : 'h2';
  const content = (
    <div
      data-testid="watch-details"
      className="min-w-0 space-y-3 [overflow-wrap:anywhere]"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2">
        <Heading className="text-sm font-semibold">
          {activeWatch.repo}#{activeWatch.pr}
        </Heading>
        <Button
          type="button"
          size="icon-sm"
          className="size-11 shrink-0"
          variant="ghost"
          aria-label={t('common.close')}
          onClick={() => setOpen(false)}
        >
          <XIcon />
        </Button>
      </div>
      {watchError && (
        <div role="status">
          {t('autofixPrWatches.loadFailed')}: {watchError}
        </div>
      )}
      {otherDecisions}
      <AutofixPrWatchSummary
        watch={activeWatch}
        expanded
        onOpenSession={() =>
          act(() => ctx.openWatch(entry).catch(() => undefined))
        }
        onStop={
          canRun
            ? () =>
                act(async () => {
                  await ctx.startInSession({
                    prompt: stopCommand(activeWatch),
                    sessionId: activeWatch.session,
                    workspaceCwd: cwd,
                    failureFallback: t('autofixPrWatches.stopFailed'),
                  });
                })
            : undefined
        }
        primaryAction={
          canRun &&
          activePhase === 'abandonedFix' &&
          ctx.fleet?.snapshot?.paused !== true
            ? {
                label: t('autofixPrWatches.resume'),
                onClick: () =>
                  act(async () => {
                    if (ctx.fleet?.preferences.strict) {
                      const outcome = await ctx.fleet.startWatchNonPreemptive({
                        prUrl: activeWatch.url,
                        prNumber: activeWatch.pr,
                        sessionId: activeWatch.session,
                        workspaceCwd: cwd,
                        fallbackPrompt: resumeCommand(activeWatch),
                      });
                      if (outcome.ok && !outcome.alreadyInFlight && prKey) {
                        ctx.markLocallyStarted?.(prKey);
                      }
                      return;
                    }
                    const started = await ctx.startInSession({
                      prompt: resumeCommand(activeWatch),
                      sessionId: activeWatch.session,
                      workspaceCwd: cwd,
                      failureFallback: t('autofixPrWatches.resumeFailed'),
                      surfaceFailure: true,
                    });
                    if (started === false) return;
                    if (prKey) ctx.markLocallyStarted?.(prKey);
                  }),
              }
            : undefined
        }
      />
      <div className="text-xs text-muted-foreground">
        {[
          session && t(here ? 'watchManagement.here' : 'watchManagement.other'),
          activeWatch.session,
          here ? cwd : entry.workspaceCwd,
        ]
          .filter(Boolean)
          .join(' · ')}
      </div>
    </div>
  );
  if (mobile)
    return (
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>{children}</DialogTrigger>
        <DialogContent
          data-web-shell-dialog
          aria-describedby={undefined}
          showCloseButton={false}
          overlayProps={{
            className: 'z-[var(--web-shell-popover-z-index,1000)]',
          }}
          className="top-auto bottom-[var(--web-shell-visual-viewport-inset-bottom,0px)] z-[var(--web-shell-popover-z-index,1000)] max-w-full translate-y-0 rounded-b-none pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-full"
        >
          {content}
        </DialogContent>
      </Dialog>
    );
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        aria-label={title}
        collisionPadding={8}
        className="max-h-(--radix-popover-content-available-height) w-96 max-w-[95vw] overflow-y-auto p-4"
      >
        {content}
      </PopoverContent>
    </Popover>
  );
}
