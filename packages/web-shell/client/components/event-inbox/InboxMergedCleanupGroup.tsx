/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArchiveIcon,
  CheckCheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
} from 'lucide-react';
import {
  useConnection,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { McpAppGeneratedUiOwnerContext } from '../../mcpAppHostContext';
import {
  getSessionIdentity,
  isCurrentSession,
  type SessionCard,
  type SessionIdentity,
} from '../overview/overview-model';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { inboxBatches, mutateInboxSessions } from './event-inbox-actions';
import {
  partitionMergedCleanupItems,
  resolveMergedCleanupExpanded,
  summarizeMergedCleanupGroup,
  type MergedCleanupPartition,
} from './event-inbox-merged-group';
import type { EventInboxItem } from './event-inbox-types';
import { InboxBatchDialog, type InboxPlan } from './InboxBatch';

export interface InboxMergedCleanupGroupProps {
  partition: MergedCleanupPartition;
  busy?: boolean;
  canArchiveItem?: (item: EventInboxItem) => boolean;
  onAckAll: (items: readonly EventInboxItem[]) => void;
  onBatchArchive?: (items: readonly EventInboxItem[]) => void;
  renderItem: (item: EventInboxItem) => ReactNode;
}

export function InboxMergedCleanupGroup({
  partition,
  busy = false,
  canArchiveItem,
  onAckAll,
  onBatchArchive,
  renderItem,
}: InboxMergedCleanupGroupProps) {
  const { t } = useI18n();
  const hasPrimary = partition.primaryItems.length > 0;
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const prevHasPrimaryRef = useRef(hasPrimary);

  useEffect(() => {
    if (prevHasPrimaryRef.current !== hasPrimary) {
      prevHasPrimaryRef.current = hasPrimary;
      setUserExpanded(null);
    }
  }, [hasPrimary]);

  const summary = useMemo(
    () =>
      summarizeMergedCleanupGroup(partition.mergedCleanupItems, canArchiveItem),
    [canArchiveItem, partition.mergedCleanupItems],
  );

  if (summary.totalCount === 0) return null;

  const expanded = resolveMergedCleanupExpanded(partition, userExpanded);

  return (
    <section
      className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-muted/30 p-2"
      data-testid="event-inbox-merged-group"
      data-expanded={expanded ? 'true' : 'false'}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
          onClick={() => setUserExpanded(!expanded)}
          data-testid="event-inbox-merged-group-toggle"
        >
          {expanded ? (
            <ChevronDownIcon
              size={14}
              className="shrink-0"
              aria-hidden="true"
            />
          ) : (
            <ChevronRightIcon
              size={14}
              className="shrink-0"
              aria-hidden="true"
            />
          )}
          <span className="min-w-0 truncate">
            {t('eventInbox.mergedGroup.title', { count: summary.totalCount })}
          </span>
          <Badge variant="secondary" className="shrink-0">
            {expanded
              ? t('eventInbox.mergedGroup.collapse')
              : t('eventInbox.mergedGroup.expand')}
          </Badge>
        </button>

        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
          {summary.ackableItems.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => onAckAll(summary.ackableItems)}
              data-testid="event-inbox-merged-group-ack"
            >
              <CheckCheckIcon size={12} aria-hidden="true" />
              <span>{t('eventInbox.mergedGroup.ackAll')}</span>
            </Button>
          ) : null}
          {onBatchArchive && summary.archivableItems.length > 0 ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => onBatchArchive(summary.archivableItems)}
              data-testid="event-inbox-merged-group-archive"
            >
              <ArchiveIcon size={12} aria-hidden="true" />
              <span>
                {t('eventInbox.mergedGroup.batchCleanup', {
                  count: summary.archivableItems.length,
                })}
              </span>
            </Button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div
          className="flex min-w-0 flex-col gap-1.5"
          data-testid="event-inbox-merged-group-items"
        >
          {partition.mergedCleanupItems.map(renderItem)}
        </div>
      ) : null}
    </section>
  );
}

export interface UseMergedCleanupBatchArchiveOptions {
  busy: boolean;
  cards: readonly SessionCard[];
  primaryCwd?: string;
  canArchiveCard: (card: SessionCard) => boolean;
  onSingleArchive: (item: EventInboxItem) => void;
  onCurrentSessionRemoved?: (
    session: SessionIdentity,
  ) => Promise<boolean | void> | boolean | void;
  setError: (message: string | null) => void;
  refresh: (cwd: string) => void;
  closeTarget: (keys: Set<string>) => void;
}

export function useMergedCleanupBatchArchive(
  options: UseMergedCleanupBatchArchiveOptions,
) {
  const { t } = useI18n();
  const { client } = useWorkspace();
  const connection = useConnection();
  const ui = useContext(McpAppGeneratedUiOwnerContext);
  const [localBusy, setLocalBusy] = useState(false);
  const [plan, setPlan] = useState<InboxPlan>();
  const running = useRef(false);
  const mounted = useRef(false);

  const byKey = useMemo(
    () =>
      new Map(options.cards.map((card) => [getSessionIdentity(card), card])),
    [options.cards],
  );
  const latest = useRef({ options, byKey, connection, client });

  useLayoutEffect(() => {
    setPlan(undefined);
  }, [client, options.primaryCwd]);

  useLayoutEffect(() => {
    mounted.current = true;
    latest.current = { options, byKey, connection, client };
    return () => {
      mounted.current = false;
    };
  });

  const requestBatch = (items: readonly EventInboxItem[]) => {
    if (options.busy || localBusy || plan || items.length === 0) return;
    if (items.length === 1) {
      options.onSingleArchive(items[0]!);
      return;
    }
    const unique = new Map<string, SessionCard>();
    for (const item of items) {
      const card = item.card && byKey.get(getSessionIdentity(item.card));
      if (
        card &&
        card.hasPrMergedPendingCleanup &&
        options.canArchiveCard(card)
      )
        unique.set(getSessionIdentity(card), card);
    }
    const cards = [...unique.values()];
    if (cards.length === 0) return;
    if (cards.length === 1) {
      const match = items.find(
        (item) =>
          item.card &&
          getSessionIdentity(item.card) === getSessionIdentity(cards[0]!),
      );
      if (match) options.onSingleArchive(match);
      return;
    }
    setPlan({ action: 'archive', cards, merged: true });
  };

  const execute = async (job: InboxPlan) => {
    if (running.current) return;
    running.current = true;
    setLocalBusy(true);
    latest.current.options.setError(null);
    const failed = new Map(job.remaining?.failed);
    for (const card of job.cards) failed.delete(getSessionIdentity(card));
    const unavailable = t('sessionsOverview.actionUnavailable');
    const owners = new Set<string>();
    const resolve = (snapshot: SessionCard) => {
      const now = latest.current;
      const key = getSessionIdentity(snapshot);
      const card = now.byKey.get(key);
      if (
        !mounted.current ||
        now.client !== client ||
        now.options.primaryCwd !== options.primaryCwd ||
        !card ||
        !card.hasPrMergedPendingCleanup ||
        !now.options.canArchiveCard(card)
      ) {
        failed.set(key, unavailable);
        return [];
      }
      return [card];
    };
    try {
      const eligible = job.cards.flatMap(resolve);
      const startingConnection = latest.current.connection;
      const removingCurrent = eligible.find((card) =>
        isCurrentSession(
          card,
          startingConnection.sessionId,
          startingConnection.workspaceCwd || options.primaryCwd,
          startingConnection.sessionContext?.kind,
        ),
      );
      if (eligible.length > 0) {
        latest.current.options.closeTarget(
          new Set(eligible.map(getSessionIdentity)),
        );
      }
      for (const batch of inboxBatches(eligible, 'archive')) {
        let group = batch.flatMap(resolve);
        const first = group[0];
        if (!first) continue;
        owners.add(first.workspaceCwd);
        const current = latest.current;
        try {
          const attached = group.find(
            (card) => card.sourceType === 'standalone' && card.isCurrent,
          );
          if (attached && current.connection.clientId) {
            await client.detachSession(
              attached.sessionId,
              current.connection.clientId,
            );
            group = group.flatMap(resolve);
            if (!group.length) continue;
          }
          const errors = await mutateInboxSessions(
            client,
            options.primaryCwd,
            group,
            'archive',
            unavailable,
            ui?.captureSessionDeletion.bind(ui),
          );
          for (const [key, message] of errors) failed.set(key, message);
        } catch (error) {
          for (const card of group) {
            failed.set(
              getSessionIdentity(card),
              error instanceof Error ? error.message : String(error),
            );
          }
        }
      }
      if (!mounted.current || latest.current.client !== client) return;
      const removed =
        removingCurrent && !failed.has(getSessionIdentity(removingCurrent))
          ? removingCurrent
          : undefined;
      if (removed) {
        try {
          if (
            (await latest.current.options.onCurrentSessionRemoved?.({
              sessionId: removed.sessionId,
              workspaceCwd: removed.workspaceCwd,
            })) === false
          ) {
            latest.current.options.setError(t('sidebar.newSessionFailed'));
          }
        } catch {
          latest.current.options.setError(t('sidebar.newSessionFailed'));
        }
      }
    } finally {
      running.current = false;
      if (mounted.current) setLocalBusy(false);
      if (
        mounted.current &&
        latest.current.client === client &&
        latest.current.options.primaryCwd === options.primaryCwd
      ) {
        const original = job.remaining ?? job;
        setPlan(
          failed.size
            ? {
                ...original,
                cards: original.cards.filter((card) =>
                  failed.has(getSessionIdentity(card)),
                ),
                failed,
              }
            : undefined,
        );
        for (const owner of owners) latest.current.options.refresh(owner);
      }
    }
  };

  return {
    busy: localBusy,
    requestBatch,
    dialog: plan ? (
      <InboxBatchDialog
        plan={plan}
        busy={localBusy}
        close={() => setPlan(plan.remaining)}
        confirm={(job) => void execute(job)}
        retry={setPlan}
      />
    ) : null,
  };
}

export interface EventInboxMergedListProps
  extends UseMergedCleanupBatchArchiveOptions {
  items: readonly EventInboxItem[];
  isResolvedTab: boolean;
  onAckAll: (items: readonly EventInboxItem[]) => void;
  renderItem: (item: EventInboxItem) => ReactNode;
}

export function EventInboxMergedList({
  items,
  isResolvedTab,
  onAckAll,
  renderItem,
  ...archiveOptions
}: EventInboxMergedListProps) {
  const partition = useMemo(
    () => partitionMergedCleanupItems(items, { isResolvedTab }),
    [isResolvedTab, items],
  );
  const mergedArchive = useMergedCleanupBatchArchive(archiveOptions);

  return (
    <>
      {partition.primaryItems.map(renderItem)}
      <InboxMergedCleanupGroup
        partition={partition}
        busy={archiveOptions.busy || mergedArchive.busy}
        canArchiveItem={(item) =>
          Boolean(item.card && archiveOptions.canArchiveCard(item.card))
        }
        onAckAll={onAckAll}
        onBatchArchive={mergedArchive.requestBatch}
        renderItem={renderItem}
      />
      {mergedArchive.dialog}
    </>
  );
}
