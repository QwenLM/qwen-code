/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { DaemonAutofixPrWatch } from '../../daemon/workspace/types';
import { useI18n } from '../../i18n';
import {
  normalizePrUrlKey,
  resumeCommand,
  stopCommand,
  watchPrUrlKey,
} from '../../utils/autofixPrWatches';
import {
  RestartRecoveryPanel,
  type RestartRecoveryPanelProps,
} from '../RestartRecoveryPanel';
import {
  getAutofixWatchListForWorkspace,
  isAutofixWatchStateReady,
  useAutofixPrOptional,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrWatchSummary } from '../autofixPr/AutofixPrWatchSummary';
import { getSessionIdentity } from '../overview/overview-model';
import type { EventInboxFilter } from './event-inbox-types';

interface Props {
  client: RestartRecoveryPanelProps['client'];
  features: readonly string[];
  filter: EventInboxFilter;
  revision: number;
  sessions: ReadonlyMap<string, DaemonSessionSummary>;
  cwds: string[];
  ready: (cwd: string) => boolean;
}

interface WatchAlert {
  watch: DaemonAutofixPrWatch;
  cwd: string;
  snapshot: number;
  overdue: boolean;
  canAct: boolean;
}

function fresh(snapshot: number) {
  return Math.abs(Date.now() - snapshot) < 120_000;
}

export function inboxWatchAlerts(
  ctx: AutofixPrContextValue,
  { cwds, sessions, ready }: Pick<Props, 'cwds' | 'sessions' | 'ready'>,
) {
  const alerts = new Map<string, Map<string, WatchAlert>>();
  const fleet = ctx.fleet;
  const owners = new Set<string>();
  const ambiguous = new Set<string>();
  const scope = new Set(cwds);
  const mergedKeys = new Set<string>();
  for (const {
    sessionId,
    workspaceCwd,
    prs,
    sourceType,
  } of sessions.values()) {
    if (owners.has(sessionId)) ambiguous.add(sessionId);
    owners.add(sessionId);
    if (
      !prs ||
      sourceType === 'standalone' ||
      !scope.has(workspaceCwd) ||
      !ready(workspaceCwd)
    )
      continue;
    for (const pr of prs) {
      const key = normalizePrUrlKey(pr.url);
      if (key && pr.state === 'merged') mergedKeys.add(key);
    }
  }
  if (cwds.length > 1 && !ctx.getWatchListForWorkspace) return alerts;
  for (const cwd of cwds) {
    const list = getAutofixWatchListForWorkspace(ctx, cwd);
    if (!list?.available) continue;
    const snapshot = Date.parse(list.now ?? '');
    for (const watch of list.watches) {
      if (
        watch.ended ||
        !watch.watch ||
        watch.stopped === 'closed' ||
        (!watch.inPlace && !watch.worktreeExists)
      )
        continue;
      const key = watchPrUrlKey(watch);
      if (
        !key ||
        key !== `${watch.host}/${watch.repo}#${watch.pr}`.toLowerCase() ||
        !Number.isSafeInteger(watch.pr) ||
        watch.pr < 1
      )
        continue;
      const owner = sessions.get(
        getSessionIdentity({ workspaceCwd: cwd, sessionId: watch.session }),
      );
      const catalogReady = ready(cwd);
      const binding = catalogReady
        ? owner?.prs?.find((pr) => normalizePrUrlKey(pr.url) === key)
        : undefined;
      const merged = watch.stopped === 'merged' || mergedKeys.has(key);
      if (!merged && binding?.state === 'closed') continue;
      const lastCheck = Date.parse(watch.lastCheck ?? '');
      const overdue =
        !merged &&
        !fleet?.snapshot?.paused &&
        !watch.fix?.fresh &&
        watch.checkedRecently === false &&
        watch.watch.every > 0 &&
        snapshot - lastCheck > 2 * watch.watch.every * 60_000;
      if (!merged && !overdue && !watch.needsHuman.length) continue;
      const canAct = Boolean(
        !ctx.error &&
          fresh(snapshot) &&
          isAutofixWatchStateReady(ctx, cwd) &&
          ctx.canStartInWorkspace(cwd) &&
          catalogReady &&
          !ambiguous.has(watch.session) &&
          owner &&
          !owner.sourceId?.startsWith('realtime_voice:') &&
          !owner.pendingInteractionCount &&
          owner.workspaceCwd === cwd &&
          owner.sourceType !== 'standalone' &&
          owner.sourceType !== 'qwen-live' &&
          !owner.isArchived &&
          !owner.worktree?.worktreeRemoved &&
          !owner.hasActivePrompt &&
          !owner.pendingPromptCount &&
          !owner.hasRunningBackgroundTasks &&
          !owner.isWaitingForPermission &&
          !owner.isWaitingForUserQuestion &&
          owner.activeWorkState !== 'active' &&
          !watch.fix?.fresh &&
          !fleet?.snapshot?.paused &&
          !fleet?.pendingPrKeys.has(key) &&
          !fleet?.admittedPrKeys.has(key) &&
          !fleet?.queuedPrKeys.has(key),
      );
      const clones = alerts.get(key) ?? new Map<string, WatchAlert>();
      const clone = list.root || cwd;
      if (!clones.has(clone) || canAct)
        clones.set(clone, {
          watch: merged
            ? { ...watch, stopped: 'merged', needsHuman: [] }
            : watch,
          cwd,
          snapshot,
          overdue,
          canAct,
        });
      alerts.set(key, clones);
    }
  }
  return alerts;
}

export function InboxRecovery(props: Props) {
  const { client, features, filter, revision, cwds } = props;
  const ctx = useAutofixPrOptional();
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const previousRevision = useRef(revision);
  const scopeKey = `${filter}\0${cwds.join('\0')}`;
  useEffect(() => {
    setError(undefined);
  }, [scopeKey]);
  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    setError(undefined);
    if (cwds.length) void ctx?.reload();
  }, [revision, ctx, cwds.length]);
  if (!cwds.length) return null;
  const watches = filter === 'all' || filter === 'pr';
  const alerts = ctx && watches ? inboxWatchAlerts(ctx, props) : null;
  const unavailable = !ctx && features.includes('autofix_pr_watches');
  const run = async (entry: WatchAlert, resume: boolean) => {
    if (!ctx || busy || !entry.canAct) return;
    const { watch, cwd, snapshot } = entry;
    const prompt = resume ? resumeCommand(watch) : stopCommand(watch);
    if (!window.confirm(`${watch.repo}#${watch.pr} · ${cwd}\n${prompt}`))
      return;
    if (!fresh(snapshot)) {
      setError(t('eventInbox.watchReadOnly'));
      return;
    }
    setBusy(true);
    setError(undefined);
    const failureFallback = t(
      resume ? 'autofixPrWatches.resumeFailed' : 'autofixPrWatches.stopFailed',
    );
    try {
      const started = await ctx.startInSession({
        sessionId: watch.session,
        workspaceCwd: cwd,
        prompt,
        failureFallback,
        surfaceFailure: true,
      });
      if (started === false) return;
      await ctx.reload();
    } catch {
      setError(failureFallback);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {(filter === 'all' || filter === 'ops') &&
        features.includes('restart_recovery') && (
          <RestartRecoveryPanel
            key={JSON.stringify([revision, cwds])}
            client={client}
            available
            inbox
            workspaceCwds={cwds}
            dismissSupported={features.includes('restart_recovery_dismiss')}
          />
        )}
      {watches && (unavailable || ctx?.error || error) && (
        <p data-inbox-recovery role="alert">
          {error ?? t('autofixPrWatches.loadFailed')}
        </p>
      )}
      {alerts &&
        Array.from(alerts, ([key, clones]) => {
          const entries = [...clones.values()];
          const { watch } = entries[0]!;
          const count = entries.reduce(
            (sum, item) => sum + item.watch.needsHuman.length,
            0,
          );
          return (
            <details
              key={key}
              data-inbox-recovery
              className="shrink-0 rounded-lg border border-border px-3 py-2 text-sm [overflow-wrap:anywhere]"
            >
              <summary className="cursor-pointer">
                {watch.repo}#{watch.pr} ·{' '}
                {count
                  ? t('autofixPrWatches.needsHuman', { count })
                  : entries.some((item) => item.overdue)
                    ? t('eventInbox.watchOverdue')
                    : t('autofixPrWatches.phase.merged')}
              </summary>
              {entries.map((entry) => (
                <div key={entry.cwd} className="mt-2 text-xs">
                  {entry.cwd}
                  <AutofixPrWatchSummary
                    watch={entry.watch}
                    expanded
                    actionsDisabled={busy || !entry.canAct}
                    primaryAction={
                      entry.overdue
                        ? {
                            label: t('autofixPrWatches.resume'),
                            onClick: () => void run(entry, true),
                          }
                        : undefined
                    }
                    onStop={() => void run(entry, false)}
                    stopLabel={
                      entry.watch.stopped
                        ? t('autofixPrWatches.cleanUp')
                        : undefined
                    }
                  />
                  {!entry.canAct && <p>{t('eventInbox.watchReadOnly')}</p>}
                </div>
              ))}
            </details>
          );
        })}
    </>
  );
}
