/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState, type ReactElement } from 'react';
import { XIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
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
  const { watch } = entry;
  const list = getAutofixWatchListForWorkspace(ctx, cwd);
  const here =
    session?.sessionId === watch.session &&
    !!cwd &&
    cwd === entry.workspaceCwd &&
    list?.available &&
    list.watches.includes(watch);
  const otherDecisions: ReactElement[] = [];
  if (open && entry.needsHumanCount > watch.needsHuman.length) {
    const seen = new Set([entry.listRoot ?? entry.workspaceKey]);
    const prKey = watchPrUrlKey(watch);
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
  const canRun =
    !ctx.error &&
    here &&
    !session?.isArchived &&
    !session?.worktreeRemoved &&
    isAutofixWatchStateReady(ctx, cwd) &&
    ctx.canStartInWorkspace(cwd);
  const act = (work: () => Promise<void>) => {
    setOpen(false);
    run(work);
  };
  const title = t('autofixPr.action.openWatchHint', { number: watch.pr });
  const mobile =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(max-width: 767px), (pointer: coarse)')?.matches;
  const Heading = mobile ? DialogTitle : 'h2';
  const content = (
    <div
      data-testid="watch-details"
      className="min-w-0 space-y-3 [overflow-wrap:anywhere]"
      onClick={(event) => event.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2">
        <Heading className="text-sm font-semibold">
          {watch.repo}#{watch.pr}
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
      {ctx.error && (
        <div role="status">
          {t('autofixPrWatches.loadFailed')}: {ctx.error}
        </div>
      )}
      {otherDecisions}
      <AutofixPrWatchSummary
        watch={watch}
        expanded
        onOpenSession={() => act(() => ctx.openWatch(entry))}
        onStop={
          canRun
            ? () =>
                act(() =>
                  ctx.startInSession({
                    prompt: stopCommand(watch),
                    sessionId: watch.session,
                    workspaceCwd: cwd,
                    failureFallback: t('autofixPrWatches.stopFailed'),
                  }),
                )
            : undefined
        }
        primaryAction={
          canRun && entry.phase === 'abandonedFix'
            ? {
                label: t('autofixPrWatches.resume'),
                onClick: () =>
                  act(() =>
                    ctx.startInSession({
                      prompt: resumeCommand(watch),
                      sessionId: watch.session,
                      workspaceCwd: cwd,
                      failureFallback: t('autofixPrWatches.resumeFailed'),
                    }),
                  ),
              }
            : undefined
        }
      />
      <div className="text-xs text-muted-foreground">
        {[
          session && t(here ? 'watchManagement.here' : 'watchManagement.other'),
          watch.session,
          entry.workspaceCwd,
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
