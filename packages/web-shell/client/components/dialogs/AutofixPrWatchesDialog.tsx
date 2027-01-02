/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlusIcon } from 'lucide-react';
import {
  useWorkspace,
  useWorkspaceActions,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonWorkspaceCapability,
  DaemonSessionPrActivity,
} from '@qwen-code/sdk/daemon';
import { mergePrActivitySnapshots } from '../../utils/prAttention';
import { WatchCompactRow } from '../autofixPr/WatchCompactRow';
import { WatchRefresh } from '../autofixPr/WatchRefresh';
import { WatchDiagnosticsSummary } from '../autofixPr/WatchDiagnosticsSummary';
import { useAutofixPrSelection } from '../autofixPr/use-autofix-pr-selection';
import { usePrWatchDiagnostics } from '../autofixPr/use-pr-watch-diagnostics';
import {
  normalizeWatchDiagnosticKey,
  refreshWatchesWithDiagnostics,
  summarizeWatchDiagnostics,
} from '../autofixPr/watch-diagnostics-model';
import {
  compareWatchFleetTriagePriority,
  type WatchFleetTriageInput,
} from '../autofixPr/watch-fleet-priority';
import { useI18n } from '../../i18n';
import { isTaggedAbortError } from '../../utils/scheduledTaskManualRun';
import {
  autofixPrWatchesKey,
  useAutofixPrWatches,
} from '../../hooks/useAutofixPrWatches';
import {
  buildAutofixPrRestartCommand,
  buildAutofixPrStartCommand,
  indexAutofixPrWatches,
  isRecoverableAutofixWatchHealth,
  type IndexedAutofixPrWatch,
  normalizePrUrlKey,
  parseAutofixPrInput,
  resumeCommand,
  stopCommand,
  watchPhase,
  watchPrUrlKey,
} from '../../utils/autofixPrWatches';
import { workspaceLabelForCwd } from '../../utils/workspace';
import {
  isAutofixWatchStateReady,
  useAutofixPrOptional,
  type AutofixPrBatchStartSummary,
  type AutofixPrDirectStartRequest,
  type AutofixPrStartSessionRequest,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { AutofixPrAuditBadge } from '../autofixPr/AutofixPrAuditBadge';
import {
  AutofixPrFleetBar,
  WatchFleetPrBadges,
} from '../autofixPr/AutofixPrFleetBar';
import { WatchStackConflictNotice } from '../autofixPr/WatchStackConflictNotice';
import {
  deriveWatchStackConflictAdvice,
  indexStackActivity,
  type StackWatchConflictAdvice,
  type StackWatchSession,
} from '../autofixPr/watch-stack-conflict';
import { useWatchFleetBatchMerge } from '../autofixPr/watch-fleet-batch-merge';
import {
  WatchFleetBatchMergeDialog,
  WatchFleetRowMergeButton,
} from '../autofixPr/WatchFleetBatchMergeDialog';
import { useAutofixPrFleet } from '../autofixPr/use-autofix-pr-fleet';
import { useLocallyStartedPrs } from '../autofixPr/use-locally-started-prs';
import {
  usePrWatchCatalogVersion,
  usePrWatchTasks,
} from '../autofixPr/use-pr-watch-tasks';
import {
  buildPrWatchRows,
  watchGroups,
  type Row,
  type WatchGroup as Group,
} from '../autofixPr/pr-watch-rows';
import {
  collectVerifyLifecycleItems,
  partitionVerifyLifecycleItems,
} from '../autofixPr/pr-watch-lifecycle';
import {
  PrWatchesStatusBanners,
  PrWatchVerifyControlItem,
} from '../autofixPr/PrWatchesStatusBanners';
import { watchReliability } from '../autofixPr/watch-reliability-i18n';
import {
  canonicalizeAuditPrKey,
  derivePrNumberFromAuditKey,
  derivePrUrlFromAuditKey,
  indexAuditEntriesByPrKey,
  indexCollisionGroupsByPrKey,
} from '../autofixPr/watch-fleet-audit';
import {
  classifyOpenPrFleet,
  indexFleetItemsByPrKey,
  matchesWatchFleetFilter,
  selectBatchWatchTargets,
  summarizeWatchFleetBuckets,
  type ClassifiedFleetPr,
  type OpenPrFleetInput,
  type WatchFleetFilter,
} from '../autofixPr/watch-fleet-model';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import {
  peekSessionCatalogSummary,
  peekSessionCatalogWorkspaceSessions,
} from '../../session-catalog/session-catalog-store';
import { StartAutofixPrDialog } from './StartAutofixPrDialog';
import {
  WorkspaceToolScopeBanner,
  formatDaemonWorkspaceSummary,
  type ActiveManagedToolContext,
} from '../WorkspaceToolScopeBanner';
import {
  canonicalKey,
  PrLinkGroup,
  usePrGroups,
  type PrGroup,
} from './PrLinkGroup';
import styles from './AutofixPrWatchesDialog.module.css';

interface AutofixPrWatchesDialogProps {
  targetUrl?: string;
  /** Bumped on every deep-link open, so re-opening the URL already targeted
   * still clears the filter/query that would hide its card. */
  targetNonce?: number;
  /** Run a prompt in a session of this Web Shell, as the scheduled-tasks
   * page runs a task: `/autofix-pr stop <n>` in the watch's own session. */
  onRunPrompt: (
    prompt: string,
    sessionId: string,
    workspaceCwd?: string,
  ) => void | Promise<void>;
  /** `workspaceCwd`: the workspace of the session's task, where its
   * session is restored (absent on a single-workspace page). */
  onOpenSession: (sessionId: string, workspaceCwd?: string) => void;
  /** Start `/autofix-pr` (or resume/clean up an unowned watch) in a dedicated
   * session of the target workspace. */
  onStartWatch?: (
    request: AutofixPrStartSessionRequest,
  ) => void | Promise<void>;
  /** Default workspace selected in the "Watch a PR" dialog. */
  defaultWorkspaceCwd?: string;
  /** Primary daemon workspace cwd when `workspaces` is omitted/single. */
  primaryWorkspaceCwd?: string;
  /** Registered workspaces (multi-workspace daemons): every operable one's
   * watches are listed, each under its workspace. */
  workspaces?: DaemonWorkspaceCapability[];
  /** Reads only this workspace's, by its own route. */
  lockedWorkspace?: DaemonWorkspaceCapability;
  /** Present when opened from a Managed session/workspace in combined mode. */
  activeManagedContext?: ActiveManagedToolContext;
  onError: (error: unknown, fallback: string) => void;
}

function latestActivity(links: PrGroup['links']) {
  return mergePrActivitySnapshots(links.map((link) => link.activity));
}

export type { Row };

type VisibleCard = {
  key: string;
  classified?: ClassifiedFleetPr;
  priority: WatchFleetTriageInput;
} & (
  | { kind: 'watch'; group: PrGroup; row: Row }
  | { kind: 'link-only'; group: PrGroup }
  | { kind: 'catalog-only'; classified: ClassifiedFleetPr }
);

function findPrKeyedEntry<T>(
  map: ReadonlyMap<string, T> | undefined,
  prKey: string | null,
): T | undefined {
  if (!map || !prKey) return undefined;
  return map.get(prKey) ?? map.get(canonicalKey(prKey));
}

/**
 * The PR watches page: every `/autofix-pr` watch of the workspaces' clones,
 * as `qwen autofix-pr status` lists them, with the session that runs each
 * one. Stopping one runs the skill in that session.
 */
export function AutofixPrWatchesDialog({
  onRunPrompt,
  onOpenSession,
  onStartWatch,
  defaultWorkspaceCwd,
  primaryWorkspaceCwd,
  workspaces,
  lockedWorkspace,
  activeManagedContext,
  targetUrl,
  targetNonce,
  onError,
}: AutofixPrWatchesDialogProps) {
  const { t, language } = useI18n();
  const [stackAdviceNow, setStackAdviceNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(
      () => setStackAdviceNow(Date.now()),
      60_000,
    );
    return () => window.clearInterval(timer);
  }, []);
  const reliabilityText =
    watchReliability[language ?? 'en'] ?? watchReliability.en;
  const actions = useWorkspaceActions();
  const { client, baseUrl, token } = useWorkspace();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Group | 'all'>('all');
  const [decisionFilter, setDecisionFilter] = useState<WatchFleetFilter>('all');
  const handleDecisionFilterChange = useCallback((next: WatchFleetFilter) => {
    setDecisionFilter(next);
    setFilter('all');
  }, []);
  // The page stays mounted between deep links, so a filter or needle left
  // over from the last visit would hide the very card being navigated to.
  useEffect(() => {
    if (!targetUrl) return;
    setFilter('all');
    setDecisionFilter('all');
    setQuery('');
  }, [targetUrl, targetNonce]);
  const sharedWatches = useAutofixPrOptional();
  const workspaceList = useMemo(() => workspaces ?? [], [workspaces]);
  const isMultiWorkspace = !lockedWorkspace && workspaceList.length > 1;
  // As the scheduled-tasks page reads them: the primary by its unqualified
  // route, the trusted others by theirs, a locked one by its own. The one
  // workspace of a single-project daemon is named too: a session opened from
  // a standalone or Live conversation is restored there, not in that context.
  const operable = useMemo(
    () =>
      lockedWorkspace
        ? [lockedWorkspace]
        : isMultiWorkspace
          ? workspaceList.filter((ws) => ws.primary || ws.trusted)
          : workspaceList.filter((ws) => ws.primary),
    [isMultiWorkspace, lockedWorkspace, workspaceList],
  );
  const workspaceIds = useMemo(
    () =>
      operable.length > 0
        ? operable.map((ws) => (ws.primary ? undefined : ws.id))
        : [undefined],
    [operable],
  );
  const localWatches = useAutofixPrWatches(
    sharedWatches === null,
    workspaceIds,
  );
  const sharedReload = sharedWatches?.reload;
  useEffect(() => {
    if (sharedReload) {
      void sharedReload({ skipIfHidden: true });
    }
  }, [sharedReload]);
  const watches = sharedWatches ?? localWatches;
  const { lists, error, loaded } = watches;
  const diagnostics = usePrWatchDiagnostics(true, watches.lastSyncedAt ?? null);
  const watchDiagnosticsView = useMemo(
    () => summarizeWatchDiagnostics(diagnostics.snapshot),
    [diagnostics.snapshot],
  );
  const watchIndex = useMemo(() => {
    if (sharedWatches) return sharedWatches.watchIndex;
    const cwdByKey = new Map<string, string>();
    workspaceIds.forEach((id, index) => {
      const cwd = operable[index]?.cwd;
      if (cwd) cwdByKey.set(autofixPrWatchesKey(id), cwd);
    });
    return indexAutofixPrWatches(lists, cwdByKey);
  }, [lists, operable, sharedWatches, workspaceIds]);
  const localStarts = useLocallyStartedPrs(watchIndex);
  const locallyStartedPrKeys =
    sharedWatches?.locallyStartedPrKeys ?? localStarts.locallyStartedPrKeys;
  const markLocallyStarted =
    sharedWatches?.markLocallyStarted ?? localStarts.markLocallyStarted;

  const {
    tasks,
    failedKeys: failedTaskKeys,
    pendingKeys: pendingTaskKeys,
    reloadTasks,
  } = usePrWatchTasks(actions, workspaceIds, lists);
  const catalogCwds = useMemo(() => {
    const out: string[] = [];
    for (const ws of operable) {
      if (ws.cwd) out.push(ws.cwd);
    }
    if (defaultWorkspaceCwd) out.push(defaultWorkspaceCwd);
    return out;
  }, [defaultWorkspaceCwd, operable]);
  const catalogVersion = usePrWatchCatalogVersion(client, catalogCwds);

  const rows = useMemo<Row[]>(() => {
    void catalogVersion;
    return buildPrWatchRows({
      client,
      defaultWorkspaceCwd,
      workspaceIds,
      operable,
      lists,
      tasks,
      failedTaskKeys,
      pendingTaskKeys,
    });
  }, [
    catalogVersion,
    client,
    defaultWorkspaceCwd,
    failedTaskKeys,
    lists,
    operable,
    pendingTaskKeys,
    tasks,
    workspaceIds,
  ]);

  const unreadable = useMemo(() => {
    const seenClones = new Set<string>();
    const out: Array<{ pr: number; error: string }> = [];
    for (const id of workspaceIds) {
      const key = autofixPrWatchesKey(id);
      const list = lists.get(key);
      if (!list?.unreadable?.length) continue;
      const cloneId = list.root ?? key;
      if (seenClones.has(cloneId)) continue;
      seenClones.add(cloneId);
      out.push(...list.unreadable);
    }
    return out;
  }, [lists, workspaceIds]);

  const [busyRow, setBusyRow] = useState<{
    key: string;
    kind: 'stop' | 'primary';
  } | null>(null);
  const [showStartDialog, setShowStartDialog] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const rowActionPending = useRef(false);
  const runRowAction = useCallback(
    async (
      key: string,
      kind: 'stop' | 'primary',
      fallbackError: string,
      work: () => void | Promise<void>,
    ) => {
      if (rowActionPending.current) return;
      rowActionPending.current = true;
      setBusyRow({ key, kind });
      try {
        await work();
      } catch (err) {
        // Nothing tagged ever reached the daemon, so a dropped, replaced or
        // refused row action is reported rather than looking like it worked.
        // Only an untagged abort (a cleared session) stays silent.
        const tagged = isTaggedAbortError(err);
        if (
          !tagged &&
          err instanceof DOMException &&
          err.name === 'AbortError'
        ) {
          return;
        }
        onError(err, fallbackError);
      } finally {
        rowActionPending.current = false;
        if (mountedRef.current) setBusyRow(null);
      }
    },
    [onError],
  );

  const stop = useCallback(
    (row: Row) => {
      if (row.owner) {
        void runRowAction(
          row.key,
          'stop',
          t('autofixPrWatches.stopFailed'),
          () =>
            onRunPrompt(
              stopCommand(row.watch),
              row.owner!,
              ...(row.ownerCwd !== undefined ? [row.ownerCwd] : []),
            ),
        );
      } else if (onStartWatch) {
        void runRowAction(
          row.key,
          'stop',
          t('autofixPrWatches.stopFailed'),
          () =>
            onStartWatch({
              prompt: stopCommand(row.watch),
              ...(row.listedWorkspaceCwd
                ? { workspaceCwd: row.listedWorkspaceCwd }
                : {}),
              sessionTitle: t('autofixPr.sessionTitle', {
                number: row.watch.pr,
              }),
            }),
        );
      }
    },
    [onRunPrompt, onStartWatch, runRowAction, t],
  );

  const startableWorkspaces = useMemo(
    () => operable.filter((ws) => ws.trusted !== false),
    [operable],
  );
  const canStartForRow = useCallback(
    (row: Row) => {
      if (!onStartWatch) return false;
      if (sharedWatches) {
        return sharedWatches.canStartInWorkspace(row.listedWorkspaceCwd);
      }
      if (operable.length === 0) return true;
      const ws = operable.find((entry) => entry.cwd === row.listedWorkspaceCwd);
      return ws ? ws.trusted !== false : false;
    },
    [onStartWatch, operable, sharedWatches],
  );

  const openWatchFromDialog = useCallback(
    async (entry: IndexedAutofixPrWatch) => {
      const matchingRow = rows.find(
        (candidate) => candidate.watch === entry.watch,
      );
      if (matchingRow?.owner) {
        onOpenSession(
          matchingRow.owner,
          ...(matchingRow.ownerCwd !== undefined ? [matchingRow.ownerCwd] : []),
        );
        return;
      }
      await sharedWatches?.openWatch(entry);
    },
    [onOpenSession, rows, sharedWatches],
  );

  const reloadLifecycle = useCallback(() => {
    reloadTasks();
    void (sharedReload ?? localWatches.reload)();
  }, [localWatches.reload, reloadTasks, sharedReload]);

  const prLinkWorkspaces = useMemo(
    () => (lockedWorkspace ? [lockedWorkspace] : workspaceList),
    [lockedWorkspace, workspaceList],
  );
  const {
    groups: prGroups,
    targetKey,
    partial,
    loading,
    confirmedCwds,
  } = usePrGroups(
    rows,
    prLinkWorkspaces,
    loaded ? lists : undefined,
    targetUrl,
  );
  const verifyLifecycleItems = useMemo(
    () =>
      collectVerifyLifecycleItems(workspaceIds, operable, tasks, prGroups).map(
        (item) => ({
          ...item,
          ...(item.workspaceCwd
            ? {
                workspaceLabel: workspaceLabelForCwd(
                  item.workspaceCwd,
                  workspaceList,
                ),
              }
            : {}),
        }),
      ),
    [operable, prGroups, tasks, workspaceIds, workspaceList],
  );
  const localFleet = useAutofixPrFleet({
    strictUnavailableMessage: t('watchFleet.option.strictUnavailable'),
    enabled: !sharedWatches?.fleet,
    activeView: true,
    baseUrl,
    token,
    client,
    workspaces: operable,
    fallbackPrimaryCwd: defaultWorkspaceCwd,
    reloadWatches: sharedReload ?? localWatches.reload,
    fallbackStartInSession: async (request) => {
      await onRunPrompt(
        request.prompt,
        request.sessionId,
        ...(request.workspaceCwd !== undefined ? [request.workspaceCwd] : []),
      );
    },
    fallbackStartInNewSession: async (request) => {
      if (onStartWatch) {
        await onStartWatch(request);
      }
    },
  });
  const fleet = sharedWatches?.fleet ?? localFleet;

  const resumeOrRestart = useCallback(
    (row: Row, kind: 'resume' | 'restart') => {
      const rowPrKey = watchPrUrlKey(row.watch);
      if (
        rowPrKey &&
        (fleet.pendingPrKeys.has(rowPrKey) ||
          fleet.admittedPrKeys.has(rowPrKey) ||
          fleet.queuedPrKeys.has(rowPrKey) ||
          locallyStartedPrKeys.has(canonicalKey(rowPrKey)))
      ) {
        return;
      }
      const prompt =
        kind === 'resume'
          ? resumeCommand(row.watch)
          : buildAutofixPrRestartCommand(row.watch);
      const fallbackError =
        kind === 'resume'
          ? t('autofixPrWatches.resumeFailed')
          : t('autofixPrWatches.startFailed');
      if (fleet.preferences.strict) {
        void fleet
          .startWatchNonPreemptive({
            prUrl: row.watch.url,
            prNumber: row.watch.pr,
            sessionId: row.owner ?? undefined,
            workspaceCwd: row.ownerCwd ?? row.listedWorkspaceCwd,
            fallbackPrompt: prompt,
          })
          .then((outcome) => {
            if (outcome.ok && !outcome.alreadyInFlight && rowPrKey) {
              markLocallyStarted(rowPrKey);
            }
          });
      } else if (kind === 'resume' && row.nativeResumeCwd) {
        void runRowAction(row.key, 'primary', fallbackError, () =>
          onRunPrompt(prompt, row.watch.session, row.nativeResumeCwd),
        );
      } else if (row.owner) {
        void runRowAction(row.key, 'primary', fallbackError, async () => {
          await onRunPrompt(
            prompt,
            row.owner!,
            ...(row.ownerCwd !== undefined ? [row.ownerCwd] : []),
          );
          if (rowPrKey) markLocallyStarted(rowPrKey);
        });
      } else if (onStartWatch) {
        void runRowAction(row.key, 'primary', fallbackError, async () => {
          await onStartWatch({
            prompt,
            ...(row.listedWorkspaceCwd
              ? { workspaceCwd: row.listedWorkspaceCwd }
              : {}),
            sessionTitle: t('autofixPr.sessionTitle', { number: row.watch.pr }),
          });
          if (rowPrKey) markLocallyStarted(rowPrKey);
        });
      }
    },
    [
      fleet,
      locallyStartedPrKeys,
      markLocallyStarted,
      onRunPrompt,
      onStartWatch,
      runRowAction,
      t,
    ],
  );

  const fleetIndexes = useMemo(
    () => ({
      fleetItemByKey: indexFleetItemsByPrKey(fleet.snapshot),
      auditByKey: indexAuditEntriesByPrKey(fleet.snapshot),
      collisionByKey: indexCollisionGroupsByPrKey(fleet.snapshot),
    }),
    [fleet.snapshot],
  );
  const { fleetItemByKey, auditByKey, collisionByKey } = fleetIndexes;

  const canStartInCwd = useCallback(
    (cwd?: string, hasSession = false) => {
      if (sharedWatches) {
        return sharedWatches.canStartInWorkspace(cwd);
      }
      if (!onStartWatch && !hasSession) return false;
      if (operable.length === 0) return true;
      const ws = operable.find((entry) => entry.cwd === cwd);
      return ws ? ws.trusted !== false : false;
    },
    [onStartWatch, operable, sharedWatches],
  );

  const watchStateReadyFor = useCallback(
    (cwd?: string) => {
      if (sharedWatches) {
        return isAutofixWatchStateReady(sharedWatches, cwd);
      }
      if (!localWatches.loaded) return false;
      const index = operable.findIndex((entry) => entry.cwd === cwd);
      if (index >= 0) {
        const key = autofixPrWatchesKey(workspaceIds[index]);
        return (
          localWatches.lists.has(key) &&
          !localWatches.failedWorkspaceKeys.has(key)
        );
      }
      return localWatches.error === null;
    },
    [
      localWatches.error,
      localWatches.failedWorkspaceKeys,
      localWatches.lists,
      localWatches.loaded,
      operable,
      sharedWatches,
      workspaceIds,
    ],
  );
  const watchErrorFor = useCallback(
    (cwd?: string) => {
      if (sharedWatches) {
        return sharedWatches.errorForWorkspace
          ? sharedWatches.errorForWorkspace(cwd)
          : sharedWatches.error;
      }
      const index = operable.findIndex((entry) => entry.cwd === cwd);
      if (index >= 0) {
        const key = autofixPrWatchesKey(workspaceIds[index]);
        return localWatches.workspaceErrors.get(key) ?? null;
      }
      return null;
    },
    [localWatches.workspaceErrors, operable, sharedWatches, workspaceIds],
  );

  const {
    classifiedFleet,
    catalogStateByCanonicalKey,
    resolvedActivityByCanonicalKey,
    stackAdviceSessions,
  } = useMemo(() => {
    void catalogVersion;
    const inputs: OpenPrFleetInput[] = [];
    const seenCanonicalKeys = new Set<string>();
    const catalogSessions: Array<{
      session: ReturnType<typeof peekSessionCatalogWorkspaceSessions>[number];
      cwd: string;
    }> = [];
    const catalogStateByCanonicalKey = new Map<string, string>();
    const catalogActivityByCanonicalKey = new Map<
      string,
      DaemonSessionPrActivity
    >();
    const resolvedActivityByCanonicalKey = new Map<
      string,
      DaemonSessionPrActivity
    >();
    const catalogHeadByCanonicalKey = new Map<string, string>();
    const catalogCwds = new Set<string>();
    for (const ws of operable) {
      if (ws.cwd) catalogCwds.add(ws.cwd);
    }
    if (defaultWorkspaceCwd) catalogCwds.add(defaultWorkspaceCwd);
    if (client) {
      for (const cwd of catalogCwds) {
        for (const session of peekSessionCatalogWorkspaceSessions(
          client,
          cwd,
        )) {
          catalogSessions.push({ session, cwd });
          for (const pr of session.prs ?? []) {
            const prKey = normalizePrUrlKey(pr.url);
            if (!prKey) continue;
            const canonicalPrKey = canonicalKey(prKey);
            if (pr.activity) {
              catalogActivityByCanonicalKey.set(
                canonicalPrKey,
                mergePrActivitySnapshots([
                  catalogActivityByCanonicalKey.get(canonicalPrKey),
                  pr.activity,
                ]) ?? pr.activity,
              );
            }
            if (!pr.state) continue;
            catalogStateByCanonicalKey.set(canonicalPrKey, pr.state);
          }
        }
      }
    }

    const lookupCatalogPrState = (
      prUrl: string,
      sessionId?: string,
      cwd?: string,
    ): string | undefined => {
      const prKey = normalizePrUrlKey(prUrl);
      if (!prKey) return undefined;
      const canonical = canonicalKey(prKey);
      const fromWorkspace = catalogStateByCanonicalKey.get(canonical);
      if (fromWorkspace) return fromWorkspace;
      if (client && sessionId && cwd) {
        const summary = peekSessionCatalogSummary(client, sessionId, cwd);
        const match = summary?.prs?.find((pr) => {
          const key = normalizePrUrlKey(pr.url);
          return key !== null && canonicalKey(key) === canonical;
        });
        if (match?.state) return match.state;
      }
      return undefined;
    };

    for (const prGroup of prGroups) {
      const parsed = parseAutofixPrInput(prGroup.url);
      if (!parsed || parsed.kind !== 'url') continue;
      const prKey = normalizePrUrlKey(parsed.url);
      if (!prKey) continue;
      const primaryRow = prGroup.rows[0];
      const fleetLinks = prGroup.links.filter((link) => link.role !== 'review');
      if (!primaryRow && fleetLinks.length === 0) continue;
      const canonicalPrKey = canonicalKey(prKey);
      if (seenCanonicalKeys.has(canonicalPrKey)) continue;
      seenCanonicalKeys.add(canonicalPrKey);

      // PR groups span clones, but a session must stay paired with its cwd.
      const rowCwd = primaryRow?.workspaceCwd ?? primaryRow?.listedWorkspaceCwd;
      const candidates = primaryRow
        ? fleetLinks.filter((link) => link.cwd === rowCwd)
        : fleetLinks;
      const bindingLink =
        candidates.find((link) => link.kind === 'binding') ?? candidates[0];
      const workspaceCwd = rowCwd ?? bindingLink?.cwd ?? defaultWorkspaceCwd;
      const sessionId = primaryRow?.owner ?? bindingLink?.sessionId;
      const prState =
        lookupCatalogPrState(parsed.url, sessionId, workspaceCwd) ?? 'open';
      if (prState === 'merged' || prState === 'closed') {
        catalogStateByCanonicalKey.set(canonicalPrKey, prState);
        continue;
      }

      const activity = mergePrActivitySnapshots([
        ...fleetLinks.map((link) => link.activity),
        primaryRow?.activity,
        catalogActivityByCanonicalKey.get(canonicalPrKey),
      ]);
      if (activity) {
        resolvedActivityByCanonicalKey.set(canonicalPrKey, activity);
      }
      const watchEntry = findPrKeyedEntry(watchIndex, prKey);
      const headSha =
        activity?.headSha ??
        watchEntry?.watch.headSha ??
        primaryRow?.watch.headSha;
      const auditEntry = findPrKeyedEntry(auditByKey, prKey);
      const collisionGroup = findPrKeyedEntry(collisionByKey, prKey);

      inputs.push({
        prNumber: primaryRow?.watch.pr ?? parsed.number,
        prUrl: parsed.url,
        prState,
        ...(primaryRow?.watch.repo ? { repo: primaryRow.watch.repo } : {}),
        ...(primaryRow?.title ? { title: primaryRow.title } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(workspaceCwd ? { workspaceCwd } : {}),
        ...(primaryRow?.listedWorkspaceCwd
          ? { watchListCwd: primaryRow.listedWorkspaceCwd }
          : {}),
        canStart: canStartInCwd(workspaceCwd, sessionId !== undefined),
        ...(headSha ? { headSha } : {}),
        ...(activity ? { activity } : {}),
        ...(watchEntry ? { watchEntry } : {}),
        ...(findPrKeyedEntry(fleetItemByKey, prKey)
          ? { fleetItem: findPrKeyedEntry(fleetItemByKey, prKey) }
          : {}),
        ...(auditEntry ? { auditEntry } : {}),
        ...(collisionGroup ? { collisionGroup } : {}),
        pendingStart:
          fleet.pendingPrKeys.has(prKey) || fleet.admittedPrKeys.has(prKey),
        localQueued: fleet.queuedPrKeys.has(prKey),
      });
    }

    if (client) {
      for (const { session, cwd } of catalogSessions) {
        if (
          session.isArchived ||
          session.worktree?.worktreeRemoved !== undefined
        ) {
          continue;
        }
        for (const pr of session.prs ?? []) {
          if (pr.source === 'review') continue;
          if (pr.state === 'merged' || pr.state === 'closed') continue;
          const parsed = parseAutofixPrInput(pr.url);
          if (!parsed || parsed.kind !== 'url') continue;
          const prKey = normalizePrUrlKey(parsed.url);
          if (!prKey) continue;
          const canonicalPrKey = canonicalKey(prKey);
          const catalogActivity =
            mergePrActivitySnapshots([
              catalogActivityByCanonicalKey.get(canonicalPrKey),
              pr.activity,
            ]) ?? pr.activity;
          if (catalogActivity?.headSha) {
            catalogHeadByCanonicalKey.set(
              canonicalPrKey,
              catalogActivity.headSha,
            );
          }
          if (seenCanonicalKeys.has(canonicalPrKey)) continue;
          seenCanonicalKeys.add(canonicalPrKey);
          if (catalogActivity) {
            resolvedActivityByCanonicalKey.set(canonicalPrKey, catalogActivity);
          }
          const watchEntry = findPrKeyedEntry(watchIndex, prKey);
          const auditEntry = findPrKeyedEntry(auditByKey, prKey);
          const collisionGroup = findPrKeyedEntry(collisionByKey, prKey);
          inputs.push({
            prNumber: pr.number || parsed.number,
            prUrl: parsed.url,
            prState: pr.state ?? 'open',
            ...(session.displayName ? { title: session.displayName } : {}),
            sessionId: session.sessionId,
            workspaceCwd: session.workspaceCwd ?? cwd,
            canStart: canStartInCwd(session.workspaceCwd ?? cwd, true),
            ...(watchEntry?.watch.headSha || catalogActivity?.headSha
              ? {
                  headSha:
                    catalogActivity?.headSha ?? watchEntry?.watch.headSha,
                }
              : {}),
            ...(catalogActivity ? { activity: catalogActivity } : {}),
            ...(watchEntry ? { watchEntry } : {}),
            ...(findPrKeyedEntry(fleetItemByKey, prKey)
              ? { fleetItem: findPrKeyedEntry(fleetItemByKey, prKey) }
              : {}),
            ...(auditEntry ? { auditEntry } : {}),
            ...(collisionGroup ? { collisionGroup } : {}),
            pendingStart:
              fleet.pendingPrKeys.has(prKey) || fleet.admittedPrKeys.has(prKey),
            localQueued: fleet.queuedPrKeys.has(prKey),
          });
        }
      }
    }

    for (const item of fleet.snapshot?.items ?? []) {
      if (!item.prUrl) continue;
      const itemCanonical = canonicalKey(item.prKey);
      if (seenCanonicalKeys.has(itemCanonical)) continue;
      seenCanonicalKeys.add(itemCanonical);
      const watchEntry = findPrKeyedEntry(watchIndex, item.prKey);
      const auditEntry = findPrKeyedEntry(auditByKey, item.prKey);
      const collisionGroup = findPrKeyedEntry(collisionByKey, item.prKey);
      inputs.push({
        prNumber: item.prNumber ?? 0,
        prUrl: item.prUrl,
        prState: 'open',
        ...(item.repo ? { repo: item.repo } : {}),
        ...(item.sessionId ? { sessionId: item.sessionId } : {}),
        ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
        ...(item.workspaceCwd ? { workspaceCwd: item.workspaceCwd } : {}),
        canStart: canStartInCwd(item.workspaceCwd),
        ...(watchEntry?.watch.headSha
          ? { headSha: watchEntry.watch.headSha }
          : {}),
        ...(watchEntry ? { watchEntry } : {}),
        fleetItem: item,
        ...(auditEntry ? { auditEntry } : {}),
        ...(collisionGroup ? { collisionGroup } : {}),
        pendingStart:
          fleet.pendingPrKeys.has(item.prKey) ||
          fleet.admittedPrKeys.has(item.prKey),
        localQueued: fleet.queuedPrKeys.has(item.prKey),
      });
    }

    for (const entry of auditByKey.values()) {
      if (entry.phase === 'idle') continue;
      const entryCanonical = canonicalKey(entry.prKey);
      if (seenCanonicalKeys.has(entryCanonical)) continue;
      const prUrl = entry.prUrl ?? derivePrUrlFromAuditKey(entry.prKey);
      if (!prUrl) continue;
      const workspaceCwd = entry.workspaceCwd || undefined;
      const catalogState = lookupCatalogPrState(
        prUrl,
        entry.sessionId,
        workspaceCwd,
      );
      if (catalogState === 'merged' || catalogState === 'closed') continue;
      const watchEntry = findPrKeyedEntry(watchIndex, entry.prKey);
      if (watchEntry?.phase === 'merged' || watchEntry?.phase === 'closed') {
        continue;
      }
      seenCanonicalKeys.add(entryCanonical);
      const collisionGroup = findPrKeyedEntry(collisionByKey, entry.prKey);
      const entryHeadSha =
        catalogHeadByCanonicalKey.get(entryCanonical) ??
        watchEntry?.watch.headSha;
      inputs.push({
        prNumber:
          entry.prNumber ?? derivePrNumberFromAuditKey(entry.prKey) ?? 0,
        prUrl,
        prState: catalogState ?? 'open',
        sessionId: entry.sessionId,
        ...(workspaceCwd ? { workspaceCwd } : {}),
        canStart: canStartInCwd(workspaceCwd, true),
        ...(entryHeadSha ? { headSha: entryHeadSha } : {}),
        ...(watchEntry ? { watchEntry } : {}),
        auditEntry: entry,
        ...(collisionGroup ? { collisionGroup } : {}),
        pendingStart:
          fleet.pendingPrKeys.has(entry.prKey) ||
          fleet.admittedPrKeys.has(entry.prKey),
        localQueued: fleet.queuedPrKeys.has(entry.prKey),
      });
    }

    const classifiedFleet = classifyOpenPrFleet(
      inputs,
      fleet.preferences.mode === 'auto',
    ).map((item) => {
      if (item.bucket !== 'ready_to_merge') return item;
      const cwds = [item.workspaceCwd, item.watchListCwd].filter(
        (cwd): cwd is string => Boolean(cwd),
      );
      return cwds.length === 0 ||
        cwds.some((cwd) => !confirmedCwds.has(cwd) || !watchStateReadyFor(cwd))
        ? { ...item, prLinksUnconfirmed: true }
        : item;
    });
    const adviceSessions: StackWatchSession[] = catalogSessions.map(
      ({ session, cwd }) => ({
        ...session,
        workspaceCwd: session.workspaceCwd ?? cwd,
      }),
    );

    return {
      classifiedFleet,
      catalogStateByCanonicalKey,
      resolvedActivityByCanonicalKey,
      stackAdviceSessions: adviceSessions,
    };
  }, [
    auditByKey,
    canStartInCwd,
    catalogVersion,
    client,
    collisionByKey,
    confirmedCwds,
    defaultWorkspaceCwd,
    fleet.admittedPrKeys,
    fleet.pendingPrKeys,
    fleet.preferences.mode,
    fleet.queuedPrKeys,
    fleet.snapshot,
    fleetItemByKey,
    operable,
    prGroups,
    watchIndex,
    watchStateReadyFor,
  ]);

  const cloneCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of prGroups) {
      const key = normalizePrUrlKey(group.url);
      if (key) counts.set(canonicalKey(key), group.rows.length);
    }
    return counts;
  }, [prGroups]);
  const stackAdviceByRow = useMemo(() => {
    const activity = indexStackActivity(stackAdviceSessions, prGroups);
    const byKey = new Map<string, StackWatchConflictAdvice>();
    function add(
      key: string,
      prUrl: string,
      sessionId?: string,
      workspaceCwd?: string,
    ) {
      const observations = workspaceCwd && activity.get(workspaceCwd);
      if (!observations || !sessionId) return;
      const advice = deriveWatchStackConflictAdvice({
        target: { prUrl, sessionId, workspaceCwd },
        sessions: stackAdviceSessions,
        activityByCanonicalKey: observations,
        nowMs: stackAdviceNow,
      });
      if (advice) byKey.set(key, advice);
    }
    for (const row of rows) {
      const phase = watchPhase(row.watch);
      if (row.owner && phase !== 'merged' && phase !== 'closed') {
        add(row.key, row.watch.url, row.owner, row.workspaceCwd);
      }
    }
    for (const item of classifiedFleet) {
      const key = canonicalKey(item.prKey);
      if (!cloneCounts.get(key)) {
        add(key, item.prUrl, item.sessionId, item.workspaceCwd);
      }
    }
    return byKey;
  }, [
    classifiedFleet,
    cloneCounts,
    prGroups,
    rows,
    stackAdviceNow,
    stackAdviceSessions,
  ]);
  const classifiedByKey = useMemo(
    () => new Map(classifiedFleet.map((item) => [item.prKey, item])),
    [classifiedFleet],
  );
  const fleetCounts = useMemo(
    () => summarizeWatchFleetBuckets(classifiedFleet),
    [classifiedFleet],
  );
  const hasReadableWatchState = useCallback(
    ({ workspaceCwd: cwd, watchListCwd, prNumber }: ClassifiedFleetPr) => {
      const stateCwd = watchListCwd ?? cwd;
      const stateCwds = new Set(
        [watchListCwd, cwd].filter((value): value is string => Boolean(value)),
      );
      if (stateCwds.size === 0) {
        if (!watchStateReadyFor(undefined)) return false;
      } else if ([...stateCwds].some((value) => !watchStateReadyFor(value))) {
        return false;
      }
      // Older shared contexts only expose aggregate readiness.
      if (
        sharedWatches &&
        !sharedWatches.getWatchListForWorkspace &&
        !lists.size
      )
        return true;
      const ws = operable.find((entry) => entry.cwd === stateCwd);
      const list = sharedWatches?.getWatchListForWorkspace
        ? sharedWatches.getWatchListForWorkspace(stateCwd)
        : stateCwd && !ws && operable.length
          ? undefined
          : lists.get(autofixPrWatchesKey(ws?.primary ? undefined : ws?.id));
      return (
        list?.available && !list.unreadable?.some(({ pr }) => pr === prNumber)
      );
    },
    [lists, operable, sharedWatches, watchStateReadyFor],
  );
  const blockedBatchWatches = useMemo(() => {
    const watches = new Set<Row['watch']>();
    const prKeys = new Set<string>();
    for (const row of rows) {
      if (!row.ownerUnknown && !row.ownerPending) continue;
      watches.add(row.watch);
      const key = watchPrUrlKey(row.watch);
      if (key) prKeys.add(canonicalKey(key));
    }
    return { watches, prKeys };
  }, [rows]);
  const batchTargets = useMemo(
    () =>
      selectBatchWatchTargets(classifiedFleet).filter((item) => {
        // Rows are deduplicated by clone before filtering. The PR-wide watch
        // index and the visible row need not pick the same independent clone.
        if ((cloneCounts.get(canonicalKey(item.prKey)) ?? 0) > 1) return false;
        if (locallyStartedPrKeys.has(canonicalKey(item.prKey))) return false;
        if (
          item.watchEntry &&
          (blockedBatchWatches.watches.has(item.watchEntry.watch) ||
            blockedBatchWatches.prKeys.has(canonicalKey(item.prKey)))
        ) {
          return false;
        }
        return hasReadableWatchState(item);
      }),
    [
      blockedBatchWatches,
      classifiedFleet,
      cloneCounts,
      hasReadableWatchState,
      locallyStartedPrKeys,
    ],
  );

  useEffect(() => {
    if (fleet.snapshot?.paused) setShowStartDialog(false);
  }, [fleet.snapshot?.paused]);

  const startBatch = useCallback(
    (targets: readonly ClassifiedFleetPr[]) => {
      const requests: AutofixPrDirectStartRequest[] = targets.map((item) => {
        const watchEntry = item.watchEntry;
        const fallbackPrompt = watchEntry
          ? watchEntry.phase === 'idle'
            ? resumeCommand(watchEntry.watch)
            : buildAutofixPrRestartCommand(watchEntry.watch)
          : buildAutofixPrStartCommand({
              pr: item.prUrl,
              ...(item.sessionId ? { inPlaceWatch: true } : {}),
            });
        return {
          prUrl: item.prUrl,
          prNumber: item.prNumber,
          ...(item.sessionId ? { sessionId: item.sessionId } : {}),
          ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
          ...(item.workspaceCwd ? { workspaceCwd: item.workspaceCwd } : {}),
          fallbackPrompt,
          sessionTitle: t('autofixPr.sessionTitle', { number: item.prNumber }),
        };
      });
      return fleet.startBatchWatch(requests);
    },
    [fleet, t],
  );

  const fleetBarVisible =
    classifiedFleet.length > 0 ||
    fleet.fleetApiAvailable ||
    fleet.preferences.strict;

  const hasReadyStartableWorkspace =
    startableWorkspaces.length === 0
      ? watchStateReadyFor(defaultWorkspaceCwd)
      : startableWorkspaces.some((ws) => watchStateReadyFor(ws.cwd));
  const allWorkspacesUnavailable =
    loaded &&
    error === null &&
    lists.size > 0 &&
    workspaceIds.every(
      (id) => lists.get(autofixPrWatchesKey(id))?.available === false,
    );
  const allWorkspacesNotGit =
    allWorkspacesUnavailable &&
    workspaceIds.every(
      (id) => lists.get(autofixPrWatchesKey(id))?.reason === 'not-a-repository',
    );
  const unavailableReason: 'not-git' | 'generic' | null =
    allWorkspacesUnavailable
      ? allWorkspacesNotGit
        ? 'not-git'
        : 'generic'
      : null;
  const hasNoContent =
    rows.length === 0 &&
    prGroups.length === 0 &&
    classifiedFleet.length === 0 &&
    verifyLifecycleItems.length === 0 &&
    failedTaskKeys.size === 0;
  const isInitialLoading =
    unavailableReason === null &&
    (!loaded || loading || pendingTaskKeys.size > 0) &&
    error === null &&
    hasNoContent;
  const isEmpty =
    loaded &&
    !loading &&
    !partial &&
    (error === null || hasReadyStartableWorkspace) &&
    hasNoContent &&
    unreadable.length === 0 &&
    pendingTaskKeys.size === 0;
  const needle = query.trim().toLowerCase();
  const effectiveFilter = rows.length > 0 ? filter : 'all';
  const matchesDecision = (
    prUrl: string,
    options: { cwd?: string; keepUnclassified?: boolean } = {},
  ) => {
    if (decisionFilter === 'all') return true;
    const key = normalizePrUrlKey(prUrl);
    const classified = findPrKeyedEntry(classifiedByKey, key);
    if (classified) {
      return matchesWatchFleetFilter(classified.bucket, decisionFilter);
    }
    if (options.keepUnclassified) return true;
    if (!fleetBarVisible) return true;
    if (!watchStateReadyFor(options.cwd ?? defaultWorkspaceCwd)) return true;
    return false;
  };
  const matchesRow = (row: Row) => {
    const { watch, title } = row;
    return (
      `${watch.repo}#${watch.pr} ${title ?? ''}`
        .toLowerCase()
        .includes(needle) &&
      matchesDecision(watch.url, {
        cwd: row.listedWorkspaceCwd ?? row.workspaceCwd,
        keepUnclassified: row.group === 'ended',
      })
    );
  };
  const matches = rows.filter(matchesRow);
  const fleetAuditReported =
    fleet.snapshot?.auditing !== undefined ||
    fleet.snapshot?.auditStates !== undefined;

  const renderAuditBadge = (item: ClassifiedFleetPr | undefined) => {
    if (!item) return null;
    const knownWorkspaces = lockedWorkspace ? [lockedWorkspace] : workspaceList;
    const matchedWorkspace = knownWorkspaces.find(
      (ws) =>
        (item.workspaceId && ws.id === item.workspaceId) ||
        (item.workspaceCwd && ws.cwd === item.workspaceCwd),
    );
    const workspaceId = item.workspaceId ?? matchedWorkspace?.id;
    const workspaceCwd = item.workspaceCwd ?? matchedWorkspace?.cwd;
    const workspaceTrusted =
      knownWorkspaces.length === 0
        ? true
        : Boolean(matchedWorkspace && matchedWorkspace.trusted !== false);
    const auditCwds = new Set(
      [item.watchListCwd, workspaceCwd].filter((value): value is string =>
        Boolean(value),
      ),
    );
    const workspaceReady =
      auditCwds.size === 0
        ? watchStateReadyFor(defaultWorkspaceCwd)
        : [...auditCwds].every((value) => watchStateReadyFor(value));
    const canReaudit = Boolean(
      workspaceReady &&
        fleet.fleetApiAvailable &&
        fleetAuditReported &&
        fleet.auditMutationAvailable &&
        fleet.triggerAudit &&
        workspaceTrusted &&
        item.sessionId &&
        (workspaceId || workspaceCwd),
    );
    const pendingKey =
      canonicalizeAuditPrKey(item.prKey) ?? canonicalKey(item.prKey);
    const reauditing = Boolean(fleet.pendingAuditPrKeys?.has(pendingKey));
    return (
      <AutofixPrAuditBadge
        auditEntry={item.auditEntry}
        strict={
          item.watchEntry?.watch.strict === true ||
          item.watchEntry?.strictInOtherClone
        }
        ready={item.bucket === 'ready_to_merge'}
        collisionGroup={item.collisionGroup}
        currentHeadSha={item.headSha}
        workspaceCwd={workspaceCwd}
        canReaudit={canReaudit}
        reauditing={reauditing}
        onReaudit={
          canReaudit && fleet.triggerAudit && item.sessionId
            ? () => {
                void fleet.triggerAudit!({
                  sessionId: item.sessionId!,
                  prKey: item.prKey,
                  ...(workspaceId ? { workspaceId } : {}),
                  ...(workspaceCwd ? { workspaceCwd } : {}),
                  force: true,
                });
              }
            : undefined
        }
        onOpenAuditSession={(auditSessionId, auditCwd) => {
          const cwd = auditCwd || workspaceCwd;
          onOpenSession(auditSessionId, ...(cwd !== undefined ? [cwd] : []));
        }}
      />
    );
  };

  const sections = watchGroups.map((group) => ({
    group,
    items: matches.filter((row) => row.group === group),
  }));
  const matchingRows = new Set(matches);
  const cards: VisibleCard[] = [];
  for (const group of prGroups) {
    const { key } = group;
    const classified = findPrKeyedEntry(
      classifiedByKey,
      normalizePrUrlKey(group.url),
    );
    if (
      !group.rows.length &&
      effectiveFilter === 'all' &&
      matchesDecision(group.url, { cwd: group.links[0]?.cwd }) &&
      key.toLowerCase().includes(needle)
    ) {
      cards.push({
        kind: 'link-only',
        key,
        group,
        classified,
        priority: classified ?? {
          prState: catalogStateByCanonicalKey.get(key),
          activity:
            resolvedActivityByCanonicalKey.get(key) ??
            latestActivity(group.links),
        },
      });
    }
    for (const row of group.rows) {
      if (
        !matchingRows.has(row) ||
        (effectiveFilter !== 'all' && row.group !== effectiveFilter)
      )
        continue;
      const resolvedActivity =
        resolvedActivityByCanonicalKey.get(key) ?? row.activity;
      const displayRow =
        resolvedActivity && resolvedActivity !== row.activity
          ? { ...row, activity: resolvedActivity }
          : row;
      cards.push({
        kind: 'watch',
        key,
        group,
        row: displayRow,
        classified,
        priority: {
          ...classified,
          prState: catalogStateByCanonicalKey.get(key),
          activity: resolvedActivity ?? classified?.activity,
          watchEntry: {
            phase: watchPhase(row.watch),
            needsHumanCount: row.watch.needsHuman.length,
          },
        },
      });
    }
  }
  if (effectiveFilter === 'all') {
    for (const item of classifiedFleet) {
      const key = canonicalKey(item.prKey);
      if (
        !cloneCounts.has(key) &&
        matchesWatchFleetFilter(item.bucket, decisionFilter) &&
        `${item.prKey} ${item.title ?? ''}`.toLowerCase().includes(needle)
      ) {
        cards.push({
          kind: 'catalog-only',
          key,
          classified: item,
          priority: item,
        });
      }
    }
  }
  cards.sort(
    (a, b) =>
      Number(b.key === targetKey) - Number(a.key === targetKey) ||
      compareWatchFleetTriagePriority(a.priority, b.priority),
  );

  const endedCards: VisibleCard[] = [];
  const visible: VisibleCard[] = [];
  for (const card of cards) {
    if (card.kind === 'watch' && card.row.group === 'ended')
      endedCards.push(card);
    else visible.push(card);
  }
  const targetEnded = endedCards.some((card) => card.key === targetKey);
  const [showEnded, setShowEnded] = useState(false);
  const recordStarted = useCallback(
    (
      summary: AutofixPrBatchStartSummary | null,
      targets: ReadonlyArray<{ prKey?: string; prUrl?: string }>,
    ) => {
      if (!summary) return;
      if (summary.results && summary.results.length > 0) {
        for (const result of summary.results) {
          if (result.status === 'started') {
            markLocallyStarted(result.prKey || result.prUrl);
          }
        }
        return;
      }
      if (
        summary.total <= 0 ||
        summary.total !== targets.length ||
        (summary.cancelled ?? 0) > 0
      )
        return;
      const keyFor = (value?: string) => {
        if (!value) return null;
        const normalized = normalizePrUrlKey(value);
        return canonicalKey(normalized ?? value);
      };
      const failedKeys = new Set(
        summary.failed
          .map((failure) => keyFor(failure.prUrl))
          .filter((key): key is string => key !== null),
      );
      for (const target of targets) {
        const key = keyFor(target.prUrl ?? target.prKey);
        if (key && !failedKeys.has(key)) markLocallyStarted(key);
      }
    },
    [markLocallyStarted],
  );
  const endedOpen = !!needle || effectiveFilter === 'ended' || targetEnded;
  useEffect(() => setShowEnded(endedOpen), [endedOpen, targetNonce]);
  // Independent clones keep their own controls, but batch actions and
  // session bindings belong to a PR, not to each copy of its watch.
  const firstCard = new Map<string, VisibleCard>();
  for (const card of showEnded ? cards : visible) {
    if (!firstCard.has(card.key)) firstCard.set(card.key, card);
  }
  const partitionedVerify = partitionVerifyLifecycleItems(
    verifyLifecycleItems,
    new Set(firstCard.keys()),
    needle,
  );
  const standaloneVerifyControls = partitionedVerify.standalone.map((item) => (
    <PrWatchVerifyControlItem
      key={item.key}
      item={item}
      standalone
      isMultiWorkspace={isMultiWorkspace}
      workspaceList={workspaceList}
      reloadLifecycle={reloadLifecycle}
      onOpenSession={onOpenSession}
      onError={onError}
    />
  ));
  const visiblePrKeys = [...firstCard.values()].flatMap(
    (card) => card.classified?.prKey ?? [],
  );
  const selection = useAutofixPrSelection({
    filterKey: JSON.stringify([
      needle,
      effectiveFilter,
      decisionFilter,
      showEnded,
    ]),
    visiblePrKeys,
    batchTargets,
    startBatch,
  });
  const startSelected = () => {
    if (busyRow !== null) return;
    const targets = selection.selectedTargets;
    void selection
      .startSelected()
      .then((summary) => recordStarted(summary, targets));
  };
  const retryFailed = () => {
    if (busyRow !== null) return;
    const targets = selection.retryTargets;
    void selection
      .retryFailed()
      .then((summary) => recordStarted(summary, targets));
  };
  const batchMerge = useWatchFleetBatchMerge({
    visibleClassified: [...firstCard.values()].flatMap(
      (c) => c.classified ?? [],
    ),
    allClassified: classifiedFleet,
    watchSelectedTargets: selection.selectedTargets,
    decisionFilter,
    disabled:
      !client ||
      fleet.busyAction !== null ||
      busyRow !== null ||
      selection.submitting,
    onRefreshAfterMerge: () => {
      void (watches.refresh ?? watches.reload)();
      void fleet.reloadFleet();
      reloadTasks();
    },
  });
  const cascadeWatchTargets =
    batchMerge.dialogTargets &&
    !batchMerge.disabled &&
    !fleet.snapshot?.paused &&
    (!fleet.preferences.strict ||
      (fleet.directStartAvailable && fleet.snapshot?.strictSupported))
      ? new Map(batchTargets.map((item) => [item.prKey, item]))
      : null;
  const renderCard = (card: VisibleCard) => {
    const { classified, key } = card;
    const first = firstCard.get(key) === card;
    const targeted = key === targetKey;
    const rowKey = card.kind === 'watch' ? card.row.key : key;
    const common = {
      defaultExpanded: targeted,
      auditBadge: first && renderAuditBadge(classified),
      quickAction: first && (
        <WatchFleetRowMergeButton
          item={classified}
          disabled={batchMerge.disabled}
          onMerge={batchMerge.openSingleMerge}
        />
      ),
      selection: first
        ? batchMerge.resolveRowSelection(
            classified,
            selection,
            (pr, repo) => t('watchFleet.selection.selectPr', { pr, repo }),
            fleet.busyAction !== null ||
              busyRow !== null ||
              selection.submitting,
          )
        : undefined,
    };
    const renderKey = targeted ? `${rowKey}:${targetNonce ?? 0}` : rowKey;
    const badges = first && classified && (
      <WatchFleetPrBadges item={classified} />
    );
    const stackAdvice = stackAdviceByRow.get(rowKey);
    const stackAdviceNode = stackAdvice ? (
      <WatchStackConflictNotice advice={stackAdvice} />
    ) : undefined;
    const inlineVerifyControls = first
      ? (partitionedVerify.byCardKey.get(key) ?? []).map((item) => (
          <PrWatchVerifyControlItem
            key={item.key}
            item={item}
            standalone={false}
            isMultiWorkspace={isMultiWorkspace}
            workspaceList={workspaceList}
            reloadLifecycle={reloadLifecycle}
            onOpenSession={onOpenSession}
            onError={onError}
          />
        ))
      : [];
    if (card.kind !== 'watch') {
      const action = sharedWatches &&
        classified &&
        hasReadableWatchState(classified) &&
        !classified.isActivelyWatched &&
        !locallyStartedPrKeys.has(canonicalKey(classified.prKey)) && (
          <AutofixPrActionButton
            prNumber={classified.prNumber}
            prUrl={classified.prUrl}
            prState="open"
            prActivity={classified.activity}
            workspaceCwd={classified.workspaceCwd}
            targetSession={
              classified.sessionId
                ? { sessionId: classified.sessionId }
                : undefined
            }
            onStarted={() => markLocallyStarted(classified.prKey)}
          />
        );
      const resolvedCardActivity =
        resolvedActivityByCanonicalKey.get(key) ?? card.classified?.activity;
      const cardNote =
        stackAdviceNode || inlineVerifyControls.length > 0 ? (
          <>
            {stackAdviceNode}
            {inlineVerifyControls}
          </>
        ) : undefined;
      return card.kind === 'link-only' ? (
        <WatchCompactRow
          key={renderKey}
          kind="link-only"
          group={card.group}
          activity={
            resolvedCardActivity?.observedAt
              ? (resolvedCardActivity as DaemonSessionPrActivity)
              : undefined
          }
          onOpenSession={onOpenSession}
          badges={badges}
          action={action}
          note={cardNote}
          {...common}
        />
      ) : (
        <WatchCompactRow
          key={renderKey}
          kind="catalog-only"
          item={card.classified}
          onOpenSession={
            card.classified.sessionId
              ? () =>
                  onOpenSession(
                    card.classified.sessionId!,
                    ...(card.classified.workspaceCwd !== undefined
                      ? [card.classified.workspaceCwd]
                      : []),
                  )
              : undefined
          }
          action={action}
          note={cardNote}
          {...common}
        />
      );
    }
    const { row, group } = card;
    const phase = watchPhase(row.watch);
    // A live watch checked recently (or actively fixing) runs in an
    // external session; merged/closed/ended/unscheduled watches are no
    // longer running and can be cleaned up or restarted here.
    const elsewhere =
      phase === 'fixing' ||
      (phase !== 'ended' &&
        phase !== 'unscheduled' &&
        phase !== 'merged' &&
        phase !== 'closed' &&
        row.watch.checkedRecently);
    const isStopping = busyRow?.key === row.key && busyRow.kind === 'stop';
    const isPrimaryBusy =
      busyRow?.key === row.key && busyRow.kind === 'primary';
    const rowPrKey = watchPrUrlKey(row.watch);
    const watchDiagnostic = first
      ? (watchDiagnosticsView.byKey.get(normalizeWatchDiagnosticKey(key)) ??
        (rowPrKey
          ? watchDiagnosticsView.byKey.get(
              normalizeWatchDiagnosticKey(rowPrKey),
            )
          : undefined))
      : undefined;
    const rowFleetBusy = Boolean(
      rowPrKey &&
        (fleet.pendingPrKeys.has(rowPrKey) ||
          fleet.admittedPrKeys.has(rowPrKey) ||
          fleet.queuedPrKeys.has(rowPrKey)),
    );
    const rowCanStart = canStartForRow(row);
    const isOwned = row.owner !== null;
    const rowCwds = new Set(
      [row.listedWorkspaceCwd, row.workspaceCwd].filter(
        (value): value is string => Boolean(value),
      ),
    );
    const rowStateReady =
      rowCwds.size === 0
        ? watchStateReadyFor(defaultWorkspaceCwd)
        : [...rowCwds].every((value) => watchStateReadyFor(value));
    const rowLocallyStarted = Boolean(
      rowPrKey && locallyStartedPrKeys.has(canonicalKey(rowPrKey)),
    );
    const health = row.watch.health;
    const recoverable =
      row.group !== 'ended' &&
      (health
        ? isRecoverableAutofixWatchHealth(health)
        : phase === 'idle' || phase === 'abandonedFix');
    const recoveryBlocked =
      fleet.snapshot?.paused === true ||
      classified?.isQueued === true ||
      (classified?.needsHumanCount ?? 0) > 0 ||
      (classified?.fleetState !== undefined &&
        classified.fleetState !== 'idle' &&
        classified.fleetState !== 'failed');
    const resumeCwd =
      row.watch.nativeWorkspaceId !== undefined
        ? row.nativeResumeCwd
        : row.owner?.trim() && row.ownerCwd;
    const canResume = Boolean(
      recoverable &&
        resumeCwd?.trim() &&
        canStartInCwd(resumeCwd, true) &&
        watchStateReadyFor(resumeCwd) &&
        classified !== undefined &&
        (!health || row.watch.watch?.task) &&
        rowPrKey ===
          `${row.watch.host}/${row.watch.repo}#${row.watch.pr}`.toLowerCase() &&
        !row.watch.fix?.fresh &&
        !recoveryBlocked,
    );
    const ownerUnknown = row.ownerUnknown === true;
    const ownerPending = row.ownerPending === true;
    const showManualRecovery =
      recoverable &&
      !canResume &&
      !recoveryBlocked &&
      !ownerUnknown &&
      !ownerPending;
    const canAct =
      rowStateReady &&
      !ownerUnknown &&
      !ownerPending &&
      (isOwned ||
        (!health && !elsewhere && rowCanStart) ||
        ((phase === 'ended' ||
          phase === 'unscheduled' ||
          phase === 'merged' ||
          phase === 'closed' ||
          health === 'completed') &&
          !elsewhere &&
          rowCanStart));
    const primaryAction =
      !canAct || rowLocallyStarted
        ? undefined
        : phase === 'idle' || phase === 'abandonedFix'
          ? canResume
            ? {
                label: t('autofixPrWatches.resume'),
                hint: t('autofixPrWatches.resumeHint', { pr: row.watch.pr }),
                busy: isPrimaryBusy || rowFleetBusy,
                onClick: () => resumeOrRestart(row, 'resume'),
              }
            : undefined
          : phase === 'ended' || phase === 'unscheduled'
            ? !fleet.snapshot?.paused && (!health || row.watch.ended !== null)
              ? {
                  label: t('autofixPrWatches.restart'),
                  hint: t('autofixPrWatches.restartHint', { pr: row.watch.pr }),
                  busy: isPrimaryBusy || rowFleetBusy,
                  onClick: () => resumeOrRestart(row, 'restart'),
                }
              : undefined
            : undefined;
    const isCleanUpPhase =
      row.group === 'ended' ||
      phase === 'merged' ||
      phase === 'closed' ||
      phase === 'ended' ||
      phase === 'unscheduled' ||
      health === 'completed';
    const stopHint = isCleanUpPhase
      ? t(
          isOwned
            ? 'autofixPrWatches.cleanUpHint'
            : 'autofixPrWatches.cleanUpNewSessionHint',
          { pr: row.watch.pr },
        )
      : !isOwned
        ? t('autofixPrWatches.stopNewSessionHint', { pr: row.watch.pr })
        : undefined;
    return (
      <WatchCompactRow
        key={renderKey}
        kind="watch"
        row={row}
        {...common}
        watchDiagnostic={watchDiagnostic}
        workspaceLabel={
          row.workspaceCwd
            ? workspaceLabelForCwd(row.workspaceCwd, workspaceList)
            : undefined
        }
        badges={badges}
        onOpenSession={
          row.owner
            ? () =>
                onOpenSession(
                  row.owner!,
                  ...(row.ownerCwd !== undefined ? [row.ownerCwd] : []),
                )
            : undefined
        }
        primaryAction={primaryAction}
        onStop={canAct ? () => stop(row) : undefined}
        stopLabel={isCleanUpPhase ? t('autofixPrWatches.cleanUp') : undefined}
        stopHint={stopHint}
        stopping={isStopping}
        actionsDisabled={busyRow !== null}
        outsideDaemon={
          !row.owner && !ownerUnknown && !ownerPending && elsewhere
        }
        note={
          <>
            {stackAdviceNode}
            {ownerUnknown && (
              <div
                className={styles.hint}
                data-testid="autofix-pr-owner-unknown"
              >
                {reliabilityText.ownerUnknown}
              </div>
            )}
            {ownerPending && (
              <div
                role="status"
                className={styles.hint}
                data-testid="autofix-pr-owner-pending"
              >
                {reliabilityText.ownerPending}
              </div>
            )}
            {!row.owner &&
              !ownerUnknown &&
              !ownerPending &&
              !health &&
              !recoverable &&
              !elsewhere &&
              !rowCanStart &&
              t('autofixPrWatches.noOwner', { pr: row.watch.pr })}
            {showManualRecovery && (
              <div className={styles.hint}>
                {t('autofixPrWatches.manualRecovery')}
              </div>
            )}
            {first && (group.links.length > 0 || group.channels.size > 0) && (
              <PrLinkGroup group={group} onOpenSession={onOpenSession} />
            )}
            {inlineVerifyControls}
          </>
        }
      />
    );
  };
  const endedSection = endedCards.length > 0 && (
    <details
      key={targetEnded ? `target:${targetNonce}` : 'ended'}
      open={showEnded}
      onToggle={(event) => setShowEnded(event.currentTarget.open)}
    >
      <summary className="cursor-pointer py-3 text-sm font-semibold">
        {t('watchManagement.ended')} ({endedCards.length})
      </summary>
      <div className={styles.list}>{endedCards.map(renderCard)}</div>
    </details>
  );
  const requireExplicitWorkspaceChoice = Boolean(
    activeManagedContext && !lockedWorkspace,
  );
  const daemonScopeSummary = useMemo(
    () =>
      formatDaemonWorkspaceSummary(
        lockedWorkspace ? [lockedWorkspace] : workspaceList,
        primaryWorkspaceCwd ?? defaultWorkspaceCwd,
      ),
    [defaultWorkspaceCwd, lockedWorkspace, primaryWorkspaceCwd, workspaceList],
  );
  const readyStartableWorkspaces = startableWorkspaces.filter((ws) =>
    watchStateReadyFor(ws.cwd),
  );
  const canOpenStartForm =
    startableWorkspaces.length === 0 || readyStartableWorkspaces.length > 0;
  const startFormWorkspaces =
    startableWorkspaces.length === 0
      ? requireExplicitWorkspaceChoice &&
        (primaryWorkspaceCwd ?? defaultWorkspaceCwd)
        ? [
            {
              id: '',
              cwd: (primaryWorkspaceCwd ?? defaultWorkspaceCwd)!,
              primary: true,
              trusted: true,
            },
          ]
        : startableWorkspaces
      : readyStartableWorkspaces;
  const startFormDefaultWorkspaceCwd =
    defaultWorkspaceCwd &&
    startFormWorkspaces.some((ws) => ws.cwd === defaultWorkspaceCwd)
      ? defaultWorkspaceCwd
      : (startFormWorkspaces[0]?.cwd ?? defaultWorkspaceCwd);
  const readyWatchIndex = useMemo(() => {
    if (watchIndex.size === 0) return watchIndex;
    let filtered: Map<string, IndexedAutofixPrWatch> | null = null;
    for (const [key, entry] of watchIndex) {
      if (
        (entry.workspaceCwd && !watchStateReadyFor(entry.workspaceCwd)) ||
        locallyStartedPrKeys.has(canonicalKey(key))
      ) {
        filtered ??= new Map(watchIndex);
        filtered.delete(key);
      }
    }
    return filtered ?? watchIndex;
  }, [locallyStartedPrKeys, watchIndex, watchStateReadyFor]);

  return (
    <div className={styles.page}>
      {activeManagedContext && (
        <WorkspaceToolScopeBanner
          tone="caution"
          serviceLabel={t('workspaceTools.scope.localDaemonOnly')}
          targetLabel={daemonScopeSummary}
          notice={
            activeManagedContext.workspaceLabel
              ? t('autofixPrWatches.scope.managedNotice', {
                  targets:
                    daemonScopeSummary ??
                    t('workspaceTools.service.localDaemon'),
                  workspace: activeManagedContext.workspaceLabel,
                })
              : t('autofixPrWatches.scope.managedSessionNotice', {
                  targets:
                    daemonScopeSummary ??
                    t('workspaceTools.service.localDaemon'),
                })
          }
        />
      )}
      <div className={styles.headerRow}>
        <div className={styles.description}>
          {t('autofixPrWatches.description')}
        </div>
        <WatchRefresh
          loaded={loaded}
          error={error}
          refreshing={watches.refreshing ?? false}
          lastSyncedAt={watches.lastSyncedAt ?? null}
          onRefresh={() => {
            reloadTasks();
            void Promise.resolve(fleet.reloadFleet()).catch(() => undefined);
            return refreshWatchesWithDiagnostics(watches, diagnostics.reload);
          }}
        />
        {onStartWatch &&
          canOpenStartForm &&
          !isEmpty &&
          !allWorkspacesUnavailable && (
            <Button
              type="button"
              size="sm"
              disabled={
                fleet.snapshot?.paused === true || fleet.preferences.strict
              }
              title={
                fleet.preferences.strict
                  ? t('watchFleet.option.strictUnavailable')
                  : undefined
              }
              onClick={() => setShowStartDialog(true)}
              data-testid="autofix-pr-add-watch"
            >
              <PlusIcon className="size-3.5" aria-hidden="true" />
              {t('autofixPrWatches.addWatch')}
            </Button>
          )}
      </div>
      {fleetBarVisible && (
        <AutofixPrFleetBar
          counts={fleetCounts}
          activeFilter={decisionFilter}
          onFilterChange={handleDecisionFilterChange}
          batchTargetCount={selection.selectedCount}
          onWatchAll={startSelected}
          selection={{
            selectedCount: selection.selectedCount,
            selectableCount: selection.selectableCount,
            allSelected: selection.allSelectableSelected,
            partiallySelected: selection.partiallySelected,
            failedCount: selection.retryTargets.length,
            onToggleAll: selection.toggleAll,
            onClearSelection: selection.clearSelection,
            onStartSelected: startSelected,
            onRetryFailed: retryFailed,
          }}
          batchMerge={batchMerge.barAction}
          preferences={fleet.preferences}
          onModeChange={fleet.setMode}
          onAuditOnStartChange={fleet.setAuditOnStart}
          onStrictChange={fleet.setStrict}
          fleetSnapshot={fleet.snapshot}
          fleetApiAvailable={fleet.fleetApiAvailable}
          fleetMutationAvailable={fleet.fleetMutationAvailable}
          directStartAvailable={fleet.directStartAvailable}
          busyAction={fleet.busyAction}
          batchProgress={fleet.batchProgress}
          onPauseAll={() => void fleet.pauseFleet()}
          onResumeAll={() => void fleet.resumeFleet()}
          notice={fleet.lastNotice}
          onDismissNotice={fleet.clearNotice}
        />
      )}
      <WatchDiagnosticsSummary snapshot={diagnostics.snapshot} />
      <PrWatchesStatusBanners
        failedTaskCount={failedTaskKeys.size}
        isInitialLoading={isInitialLoading}
        isEmpty={isEmpty}
        unavailableReason={unavailableReason}
        partial={partial}
        canAddWatch={Boolean(onStartWatch && canOpenStartForm)}
        addWatchDisabled={
          fleet.snapshot?.paused === true || fleet.preferences.strict === true
        }
        addWatchTitle={
          fleet.preferences.strict
            ? t('watchFleet.option.strictUnavailable')
            : undefined
        }
        onAddWatch={() => setShowStartDialog(true)}
      />
      <div className={styles.list}>
        {(rows.length > 0 ||
          prGroups.length > 0 ||
          classifiedFleet.length > 0 ||
          verifyLifecycleItems.length > 0) && (
          <>
            <Input
              type="search"
              aria-label={t('watchManagement.search')}
              placeholder={t('watchManagement.search')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="min-h-9 pointer-coarse:min-h-11"
            />
            {rows.length > 0 &&
              decisionFilter === 'all' &&
              (matches.length > 0 || filter !== 'all') && (
                <div className={`flex flex-wrap gap-2 ${styles.filterRow}`}>
                  {[{ group: 'all' as const, items: matches }, ...sections].map(
                    ({ group, items }) => (
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-8 pointer-coarse:min-h-11"
                        key={group}
                        variant={filter === group ? 'default' : 'outline'}
                        aria-pressed={filter === group}
                        onClick={() => setFilter(group)}
                      >
                        {t(`watchManagement.${group}`)} {items.length}
                      </Button>
                    ),
                  )}
                </div>
              )}
            {!cards.length && !standaloneVerifyControls.length && (
              <div role="status" className={styles.empty}>
                {decisionFilter !== 'all'
                  ? t('watchFleet.empty.filtered')
                  : t('watchManagement.noResults')}
              </div>
            )}
          </>
        )}
        {standaloneVerifyControls}
        {targetEnded && endedSection}
        {visible.map(renderCard)}
        {!targetEnded && endedSection}
        {unreadable.map((entry) => (
          <div key={`unreadable:${entry.pr}`} className={styles.loadError}>
            {t('autofixPrWatches.unreadable', {
              pr: entry.pr,
              error: entry.error,
            })}
          </div>
        ))}
      </div>
      {showStartDialog && onStartWatch && !fleet.snapshot?.paused && (
        <StartAutofixPrDialog
          workspaces={startFormWorkspaces}
          defaultWorkspaceCwd={startFormDefaultWorkspaceCwd}
          requireExplicitWorkspaceChoice={requireExplicitWorkspaceChoice}
          watchIndex={readyWatchIndex}
          onStart={async (request) => {
            const cwd = request.workspaceCwd ?? startFormDefaultWorkspaceCwd;
            if (!watchStateReadyFor(cwd)) {
              throw new Error(
                watchErrorFor(cwd) ?? t('autofixPrWatches.startFailed'),
              );
            }
            const requestKey = request.prUrl
              ? normalizePrUrlKey(request.prUrl)
              : null;
            if (
              requestKey &&
              locallyStartedPrKeys.has(canonicalKey(requestKey))
            ) {
              throw new Error(t('watchFleet.badge.starting'));
            }
            await onStartWatch(request);
            if (requestKey) markLocallyStarted(requestKey);
          }}
          onOpenWatch={openWatchFromDialog}
          onClose={() => setShowStartDialog(false)}
        />
      )}
      <WatchFleetBatchMergeDialog
        targets={batchMerge.dialogTargets}
        client={client}
        liveClassifiedByKey={batchMerge.liveClassifiedByKey}
        onRefresh={batchMerge.refreshAfterMerge}
        isWatchableSibling={(item) =>
          cascadeWatchTargets?.has(item.prKey) ?? false
        }
        onWatchAffectedPrs={(siblings) => {
          const items = siblings
            .map((sibling) => cascadeWatchTargets?.get(sibling.prKey))
            .filter((item): item is ClassifiedFleetPr => Boolean(item));
          if (!items.length) return undefined;
          return startBatch(items).then((sum) => recordStarted(sum, items));
        }}
        onClose={batchMerge.closeDialog}
      />
    </div>
  );
}
