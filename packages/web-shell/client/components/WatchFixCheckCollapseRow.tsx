/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  memo,
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useI18n } from '../i18n';
import { formatDuration } from './messages/StatsMessage';
import turnCollapseStyles from './TurnCollapseRow.module.css';
import {
  applyWatchFixCheckCollapse,
  buildWatchFixExcludedTurnIds,
  expandWatchFixCheckOverride,
  findCollapsedWatchFixCheckGroupId,
  toggleWatchFixCheckOverride,
  type WatchFixCheckCollapseDisplayItem,
  type WatchFixCheckCollapseSummary,
  type WatchFixCollapseCompatibleItem,
} from './watch-fix-check-collapse';
import {
  applyWatchFixRoundProgress,
  findCollapsedWatchFixRoundTurnId,
  type WatchFixRoundDisplayItem,
} from './watch-fix-round-progress';
import { WatchFixRoundCard } from './WatchFixRoundCard';

export type { WatchFixCheckCollapseDisplayItem, WatchFixRoundDisplayItem };
export type WatchFixDisplayItem =
  | WatchFixCheckCollapseDisplayItem
  | WatchFixRoundDisplayItem;

export function isStatusCollapseType(type: string): boolean {
  return (
    type === 'turn_collapse' ||
    type === 'background_round_collapse' ||
    type === 'watch_fix_check_collapse' ||
    type === 'watch_fix_round'
  );
}

export function isWatchFixDisplayItem(item: {
  type: string;
}): item is WatchFixDisplayItem {
  return (
    item.type === 'watch_fix_check_collapse' || item.type === 'watch_fix_round'
  );
}

export function hasWatchFixTrigger(
  items: readonly WatchFixCollapseCompatibleItem[],
): boolean {
  return items.some(
    (item) =>
      item.type === 'message' &&
      'message' in item &&
      item.message !== undefined &&
      item.message.role === 'user' &&
      /\/autofix-pr\b/i.test(item.message.content),
  );
}

export function preserveTurnCollapseMarkers<
  T extends WatchFixCollapseCompatibleItem,
>(sourceItems: readonly T[], postItems: readonly T[]): T[] {
  const turnCollapseByMessageId = new Map<string, unknown>();
  for (const item of postItems) {
    if (
      item.type === 'message' &&
      'message' in item &&
      item.message !== undefined &&
      'turnCollapse' in item &&
      (item as { turnCollapse?: unknown }).turnCollapse !== undefined
    ) {
      turnCollapseByMessageId.set(
        item.message.id,
        (item as { turnCollapse?: unknown }).turnCollapse,
      );
    }
  }
  if (turnCollapseByMessageId.size === 0) return sourceItems as T[];
  return sourceItems.map((item) => {
    if (
      item.type !== 'message' ||
      !('message' in item) ||
      item.message === undefined
    ) {
      return item;
    }
    const turnCollapse = turnCollapseByMessageId.get(item.message.id);
    return turnCollapse !== undefined ? { ...item, turnCollapse } : item;
  });
}

export function getWatchFixTurnId(item: WatchFixDisplayItem): string {
  return item.type === 'watch_fix_check_collapse'
    ? item.watchFixCheckCollapse.groupId
    : item.watchFixRound.turnId;
}

export function activeWatchFixExecutionKey(
  item: WatchFixDisplayItem,
): string | null {
  if (
    item.type !== 'watch_fix_round' ||
    item.watchFixRound.roundStatus !== 'running'
  ) {
    return null;
  }
  const { turnId, activeStage, totalToolCount } = item.watchFixRound;
  return `wfr:${turnId}:${activeStage ?? ''}:${totalToolCount}`;
}

export function matchesCollapsedWatchFixMessage(
  item: WatchFixDisplayItem,
  messageId: string,
): boolean {
  if (item.type === 'watch_fix_round') {
    return (
      item.watchFixRound.collapsed &&
      item.watchFixRound.hiddenMessageIdSet.has(messageId)
    );
  }
  return (
    item.watchFixCheckCollapse.collapsed &&
    item.watchFixCheckCollapse.hiddenMessageIdSet.has(messageId)
  );
}

export interface WatchFixCheckCollapseRowProps {
  summary: WatchFixCheckCollapseSummary;
  onToggle: (
    groupId: string,
    nextExpanded: boolean,
    turnIds: readonly string[],
  ) => void;
}

export interface WatchFixLocateTarget {
  messageId: string;
  callId?: string;
  records?: readonly string[];
}

export interface WatchFixApplyParams<T extends WatchFixCollapseCompatibleItem> {
  items: T[];
  sourceItems: readonly WatchFixCollapseCompatibleItem[];
  enabled: boolean;
  isResponding: boolean;
  pendingApprovalCallId?: string | null;
  historicalEdgeTurns?: ReadonlySet<string>;
  paginatedExpandedTurns?: ReadonlySet<string>;
  firstUserId?: string;
}

export function useWatchFixCheckCollapse<
  TItem extends WatchFixCollapseCompatibleItem = WatchFixCollapseCompatibleItem,
>(
  findIndex?: (
    items: readonly TItem[],
    messageId: string,
    callId?: string,
    records?: readonly string[],
  ) => number,
  findTurnId?: (items: readonly TItem[], index: number) => string | null,
  initialOverrides?: ReadonlyMap<string, boolean>,
  setTurnCollapseOverrides?: Dispatch<
    SetStateAction<ReadonlyMap<string, boolean>>
  >,
) {
  const [overrides, setOverrides] = useState<ReadonlyMap<string, boolean>>(
    () => (initialOverrides ? new Map(initialOverrides) : new Map()),
  );
  const overridesRef = useRef(overrides);
  overridesRef.current = overrides;
  const [roundOverrides, setRoundOverrides] = useState<
    ReadonlyMap<string, boolean>
  >(() => (initialOverrides ? new Map(initialOverrides) : new Map()));
  const roundOverridesRef = useRef(roundOverrides);
  roundOverridesRef.current = roundOverrides;

  const syncTurnCollapseOverrides = useCallback(
    (ids: readonly string[], expanded: boolean) => {
      if (!setTurnCollapseOverrides || ids.length === 0) return;
      setTurnCollapseOverrides((prev) => {
        let next: Map<string, boolean> | null = null;
        for (const id of ids) {
          if (prev.get(id) === expanded) continue;
          next ??= new Map(prev);
          next.set(id, expanded);
        }
        return next ?? prev;
      });
    },
    [setTurnCollapseOverrides],
  );

  const reset = useCallback(() => {
    setOverrides((prev) => (prev.size ? new Map() : prev));
    setRoundOverrides((prev) => (prev.size ? new Map() : prev));
  }, []);

  const toggle = useCallback(
    (groupId: string, nextExpanded: boolean, turnIds: readonly string[]) => {
      setOverrides((prev) =>
        toggleWatchFixCheckOverride(prev, groupId, nextExpanded, turnIds),
      );
      syncTurnCollapseOverrides([groupId, ...turnIds], nextExpanded);
    },
    [syncTurnCollapseOverrides],
  );

  const expand = useCallback(
    (groupId: string) => {
      setOverrides((prev) => expandWatchFixCheckOverride(prev, groupId));
      syncTurnCollapseOverrides([groupId], true);
    },
    [syncTurnCollapseOverrides],
  );

  const toggleRound = useCallback(
    (turnId: string, nextExpanded: boolean) => {
      setRoundOverrides((prev) => {
        if (prev.get(turnId) === nextExpanded) return prev;
        const next = new Map(prev);
        next.set(turnId, nextExpanded);
        return next;
      });
      syncTurnCollapseOverrides([turnId], nextExpanded);
    },
    [syncTurnCollapseOverrides],
  );

  const expandRound = useCallback(
    (turnId: string) => {
      setRoundOverrides((prev) => {
        if (prev.get(turnId) === true) return prev;
        const next = new Map(prev);
        next.set(turnId, true);
        return next;
      });
      syncTurnCollapseOverrides([turnId], true);
    },
    [syncTurnCollapseOverrides],
  );

  const apply = useCallback(
    <T extends WatchFixCollapseCompatibleItem>(
      params: WatchFixApplyParams<T>,
    ): T[] => {
      const excludedTurnIds = buildWatchFixExcludedTurnIds(
        params.historicalEdgeTurns,
        params.paginatedExpandedTurns,
        params.firstUserId,
      );
      const afterChecks = applyWatchFixCheckCollapse(params.items, {
        sourceItems: params.sourceItems,
        enabled: params.enabled,
        isResponding: params.isResponding,
        pendingApprovalCallId: params.pendingApprovalCallId,
        overrides,
        excludedTurnIds,
      });
      return applyWatchFixRoundProgress(afterChecks, {
        sourceItems: params.sourceItems,
        enabled: params.enabled,
        isResponding: params.isResponding,
        pendingApprovalCallId: params.pendingApprovalCallId,
        overrides: roundOverrides,
        excludedTurnIds,
      });
    },
    [overrides, roundOverrides],
  );

  const expandForAnchor = useCallback(
    (
      visibleItems: readonly WatchFixCollapseCompatibleItem[],
      anchorMsgId: string,
    ): boolean => {
      const groupId = findCollapsedWatchFixCheckGroupId(
        visibleItems,
        anchorMsgId,
      );
      if (groupId && overridesRef.current.get(groupId) !== false) {
        expand(groupId);
        return true;
      }
      const roundTurnId = findCollapsedWatchFixRoundTurnId(
        visibleItems,
        anchorMsgId,
      );
      if (roundTurnId && roundOverridesRef.current.get(roundTurnId) !== false) {
        expandRound(roundTurnId);
        return true;
      }
      return false;
    },
    [expand, expandRound],
  );

  const expandContainer = useCallback(
    (
      visibleItems: readonly WatchFixCollapseCompatibleItem[],
      target: WatchFixLocateTarget,
      displayItems: readonly TItem[],
      collapsedBgGroupId: string | null,
      setBackgroundRoundOverrides: Dispatch<
        SetStateAction<ReadonlyMap<string, boolean>>
      >,
      setCollapseOverrides?: Dispatch<
        SetStateAction<ReadonlyMap<string, boolean>>
      >,
    ): boolean => {
      if (collapsedBgGroupId) {
        setBackgroundRoundOverrides((prev) => {
          if (prev.get(collapsedBgGroupId) === true) return prev;
          const next = new Map(prev);
          next.set(collapsedBgGroupId, true);
          return next;
        });
        return true;
      }
      const groupId = findCollapsedWatchFixCheckGroupId(
        visibleItems,
        target.messageId,
        target.callId,
        target.records,
        displayItems,
      );
      if (groupId) {
        expand(groupId);
        if (findIndex && findTurnId && setCollapseOverrides) {
          const idx = findIndex(
            displayItems,
            target.messageId,
            target.callId,
            target.records,
          );
          const innerTurnId = idx >= 0 ? findTurnId(displayItems, idx) : null;
          if (innerTurnId) {
            setCollapseOverrides((prev) => {
              if (prev.get(innerTurnId) === true) return prev;
              const next = new Map(prev);
              next.set(innerTurnId, true);
              return next;
            });
          }
        }
        return true;
      }
      const roundTurnId = findCollapsedWatchFixRoundTurnId(
        visibleItems,
        target.messageId,
        target.callId,
        target.records,
        displayItems,
      );
      if (!roundTurnId) return false;
      expandRound(roundTurnId);
      return true;
    },
    [expand, expandRound, findIndex, findTurnId],
  );

  const renderRow = useCallback(
    (item: WatchFixDisplayItem) =>
      item.type === 'watch_fix_round' ? (
        <WatchFixRoundCard
          summary={item.watchFixRound}
          onToggle={toggleRound}
        />
      ) : (
        <WatchFixCheckCollapseRow
          summary={item.watchFixCheckCollapse}
          onToggle={toggle}
        />
      ),
    [toggle, toggleRound],
  );

  return {
    reset,
    toggle,
    apply,
    expandForAnchor,
    expandContainer,
    renderRow,
  };
}

export const WatchFixCheckCollapseRow = memo(function WatchFixCheckCollapseRow({
  summary,
  onToggle,
}: WatchFixCheckCollapseRowProps) {
  const { t } = useI18n();
  const countLabel = t('watchFix.checks.unchanged', {
    pr: summary.prNumber,
    count: summary.checkCount,
  });
  const durationLabel =
    summary.firstTimestamp !== undefined &&
    summary.lastTimestamp !== undefined &&
    summary.lastTimestamp > summary.firstTimestamp
      ? formatDuration(summary.lastTimestamp - summary.firstTimestamp)
      : undefined;
  const toggleLabel = summary.collapsed
    ? t('watchFix.checks.expand')
    : t('watchFix.checks.collapse');
  const toggleExpanded = () =>
    onToggle(summary.groupId, summary.collapsed, summary.turnIds);

  return (
    <div
      className={turnCollapseStyles.backgroundRoundRow}
      data-watch-fix-check-collapse={summary.groupId}
      data-watch-fix-pr={String(summary.prNumber)}
      data-watch-fix-repo={summary.repo}
      data-watch-fix-count={String(summary.checkCount)}
      data-collapsed={summary.collapsed ? 'true' : 'false'}
      role="button"
      tabIndex={0}
      aria-expanded={!summary.collapsed}
      aria-label={`${toggleLabel}: ${countLabel}`}
      title={toggleLabel}
      onClick={toggleExpanded}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggleExpanded();
      }}
    >
      <span className={turnCollapseStyles.collapseIcon} aria-hidden="true">
        <span
          className={
            summary.collapsed
              ? turnCollapseStyles.chevronRight
              : turnCollapseStyles.chevronDown
          }
        />
      </span>
      <span className={turnCollapseStyles.backgroundRoundCount}>
        {countLabel}
      </span>
      {durationLabel && (
        <span className={turnCollapseStyles.backgroundRoundDuration}>
          {durationLabel}
        </span>
      )}
    </div>
  );
});
