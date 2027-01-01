/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useDialogSize } from '../contexts/DialogSizeContext.js';
import { Box, Text } from 'ink';
import { useState, useEffect, useCallback, useRef } from 'react';
import { theme } from '../semantic-colors.js';
import { themeManager } from '../themes/theme-manager.js';
import { useKeypress } from '../hooks/useKeypress.js';
import { MouseTarget } from './shared/MouseTarget.js';
import {
  ScrollableList,
  type ScrollableListRef,
} from './shared/ScrollableList.js';
import { useSubscriptionUsage } from '../hooks/use-subscription-usage.js';
import { loadStatsData, type StatsData } from '../utils/statsDataService.js';
import {
  hasRunActivity,
  metricsToRunUsageRecord,
} from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import type { TimeRange } from '@qwen-code/qwen-code-core/services/usageHistoryService.js';
import { useSessionStats } from '../contexts/SessionContext.js';
import { formatContextStats } from '../utils/computeStats.js';
import { useConfig } from '../contexts/ConfigContext.js';
import { t } from '../../i18n/index.js';
import {
  type StatsTab,
  statsTabs,
  RANGE_CYCLE,
  getRangeLabel,
} from './stats-helpers.js';
import {
  SessionTab,
  useSessionTabSections,
  type SessionTabSection,
} from './StatsSessionTab.js';
import { ActivityTab } from './StatsActivityTab.js';
import { EfficiencyTab } from './StatsEfficiencyTab.js';

// Fixed rows of chrome the embedded Efficiency tab renders around the model
// table, subtracted from the host's availableHeight when capping the model
// list. Itemized: dialog border (2) + padding (2) + tab bar (1) + performance
// cards (3) + cards marginBottom (1) + range indicator (2) + hint row (2) +
// inter-section spacing + "Models" header (2). A height-based estimate,
// deliberately left with headroom.
const EFFICIENCY_CHROME_ROWS = 24;
// The tool leaderboard, when present, adds its data rows plus 3 fixed rows
// (title + column header + marginBottom); when empty it renders nothing.
const TOOL_LEADERBOARD_FIXED_ROWS = 3;
// In embedded (height-limited) mode the tool leaderboard is itself capped so a
// long tool list can't eat the entire height budget and force the model table
// to overflow. Mirrors how the model table is capped via maxModelRows.
const MAX_EMBEDDED_TOOL_ROWS = 5;
// The Code Impact section, rendered only when there are line changes, occupies
// one row below the model table. Subtract it when present so the model list
// can't overestimate its available space and overflow the host view.
const CODE_IMPACT_ROWS = 1;

const StatsTabs: React.FC<{
  tabs: ReturnType<typeof statsTabs>;
  activeTab: StatsTab;
  onSelectTab: (tab: StatsTab) => void;
  hint?: string;
}> = ({ tabs, activeTab, onSelectTab, hint }) => {
  const activeTheme = themeManager.getActiveTheme();
  const activeTabBg =
    activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#ECEAF8'
        : '#252236';
  const hoverBg =
    theme.background.surface ??
    (activeTheme.name === 'NoColor'
      ? undefined
      : activeTheme.type === 'light'
        ? '#EFEFF2'
        : '#242428');
  return (
    <Box flexDirection="row">
      {tabs.map(({ tab, label }) => {
        const active = tab === activeTab;
        return (
          <Box key={tab} marginLeft={tab === 'session' ? 0 : 1}>
            <MouseTarget onClick={() => onSelectTab(tab)}>
              {({ hovered }) =>
                active ? (
                  <Text
                    bold
                    color={theme.text.primary}
                    backgroundColor={activeTabBg}
                  >
                    <Text color={theme.text.accent}>{'▏'}</Text>
                    {` ${label()} `}
                  </Text>
                ) : (
                  <Text
                    color={hovered ? theme.text.primary : theme.text.secondary}
                    backgroundColor={hovered ? hoverBg : undefined}
                  >
                    {` ${label()} `}
                  </Text>
                )
              }
            </MouseTarget>
          </Box>
        );
      })}
      {hint && (
        <Box marginLeft={2}>
          <Text color={theme.ui.comment}>{hint}</Text>
        </Box>
      )}
    </Box>
  );
};

const RangeIndicator: React.FC<{ range: TimeRange }> = ({ range }) => (
  <Box flexDirection="row" marginTop={1}>
    {RANGE_CYCLE.map((r, i) => (
      <Box key={r}>
        <Text
          bold={r === range}
          color={r === range ? theme.text.accent : theme.text.secondary}
          underline={r === range}
        >
          {getRangeLabel(r)}
        </Text>
        {i < RANGE_CYCLE.length - 1 && (
          <Text color={theme.text.secondary}> · </Text>
        )}
      </Box>
    ))}
  </Box>
);

export function buildCurrentSessionRecord(
  sessionId: string,
  startTime: Date,
  project: string,
  metrics: import('@qwen-code/qwen-code-core').SessionMetrics,
) {
  if (!hasRunActivity(metrics)) return undefined;
  const startMs = startTime.getTime();
  return metricsToRunUsageRecord(
    sessionId,
    project,
    startMs,
    Math.max(startMs, Date.now()),
    metrics,
  );
}

const SessionScrollableBody: React.FC<{
  bodyWidth: number;
  bodyMaxHeight: number;
  scrollRef: React.RefObject<ScrollableListRef<SessionTabSection> | null>;
  isFocused: boolean;
}> = ({ bodyWidth, bodyMaxHeight, scrollRef, isFocused }) => {
  const sections = useSessionTabSections(bodyWidth);
  return (
    <ScrollableList
      ref={scrollRef}
      hasFocus={isFocused}
      showScrollbar={true}
      scrollbarAutoHide={false}
      measureAtFullHeight={true}
      data={sections}
      containerHeight={bodyMaxHeight}
      estimatedItemHeight={() => 6}
      keyExtractor={(item) => item.key}
      stickToBottom={false}
      renderItem={({ item }) => item.node}
    />
  );
};

interface StatsDialogProps {
  onClose: () => void;
  width?: number;
  /**
   * When false, the dialog stops consuming keyboard input. Used when the dialog
   * is embedded inside another view (e.g. the Settings dialog's Stats tab) so it
   * only reacts to keys while that tab's content is focused.
   */
  isFocused?: boolean;
  /** Called when pressing ↑ at the top of the scrollable body in embedded mode. */
  onReturnToTabs?: () => void;
  /** Omit outer border when embedded inside SettingsDialog. */
  embedded?: boolean;
  /**
   * Rows available for the dialog content. When set (embedded mode), the
   * Efficiency tab's model table is capped so it cannot overflow the host view.
   */
  availableHeight?: number;
}

export const StatsDialog: React.FC<StatsDialogProps> = ({
  onClose,
  onReturnToTabs,
  width,
  isFocused = true,
  embedded = false,
  availableHeight: requestedHeight,
}) => {
  const bounds = useDialogSize();
  const availableHeight =
    requestedHeight ?? (bounds.isDialog ? bounds.rows : undefined);
  const scrollRef = useRef<ScrollableListRef<SessionTabSection>>(null);
  const [selectedTab, setActiveTab] = useState<StatsTab>('session');
  const [rangeIndex, setRangeIndex] = useState(0);
  const [chartMonthOffset, setChartMonthOffset] = useState(0);
  const [data, setData] = useState<StatsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const { stats } = useSessionStats();
  const config = useConfig();
  const usage = useSubscriptionUsage(
    config.getAuthType?.(),
    selectedTab === 'usage',
  );
  const tabs = statsTabs(!!usage);
  const activeTab = selectedTab === 'usage' && !usage ? 'session' : selectedTab;
  const hasRange = activeTab === 'activity' || activeTab === 'efficiency';

  const range = RANGE_CYCLE[rangeIndex]!;
  const safeWidth = bounds.isDialog
    ? Math.max(6, Math.min(bounds.columns, width ?? bounds.columns))
    : Math.max(72, width ?? 100);
  const bodyWidth = embedded ? Math.max(10, safeWidth) : safeWidth - 6;

  useEffect(() => {
    let stale = false;
    setLoading(true);
    const usageProjectRoot =
      config.storage?.getProjectRoot?.() ?? config.getProjectRoot();
    const liveRecord = buildCurrentSessionRecord(
      stats.sessionId,
      uiTelemetryService.getRunStartTime(),
      usageProjectRoot,
      uiTelemetryService.getLiveMetrics(),
    );
    loadStatsData(range, liveRecord, stats.sessionId, usageProjectRoot)
      .then((d) => {
        if (!stale) {
          setData(d);
          setError(false);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!stale) {
          setError(true);
          setLoading(false);
        }
      });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only reload on range/session change, not every metrics tick
  }, [range, stats.sessionId]);

  const handleTabChange = useCallback(
    (direction: 1 | -1) => {
      const idx = tabs.findIndex((td) => td.tab === activeTab);
      const next = (idx + direction + tabs.length) % tabs.length;
      setActiveTab(tabs[next]!.tab);
    },
    [activeTab, tabs],
  );

  useKeypress(
    (key) => {
      if (key.name === 'escape') {
        onClose();
        return;
      }
      if (key.name === 'down' || key.name === 'j') {
        scrollRef.current?.scrollBy(1);
        return;
      }
      if (key.name === 'up' || key.name === 'k') {
        const scrollTop = scrollRef.current?.getScrollState().scrollTop ?? 0;
        if (scrollTop > 0) {
          scrollRef.current?.scrollBy(-1);
        } else if (key.name === 'up') {
          onReturnToTabs?.();
        }
        return;
      }
      if (key.name === 'tab') {
        handleTabChange(key.shift ? -1 : 1);
        return;
      }
      if (key.name === 'r' && activeTab !== 'usage') {
        setRangeIndex((i) => (i + 1) % RANGE_CYCLE.length);
        return;
      }
      if (
        (key.name === 'left' || key.name === 'h') &&
        activeTab === 'activity' &&
        range === 'all' &&
        data
      ) {
        const months = [
          ...new Set(data.tokensPerDay.map((d) => d.date.slice(0, 7))),
        ];
        const maxOffset = Math.max(0, months.length - 1);
        setChartMonthOffset((o) => Math.min(maxOffset, o + 1));
        return;
      }
      if (
        (key.name === 'right' || key.name === 'l') &&
        activeTab === 'activity' &&
        range === 'all'
      ) {
        setChartMonthOffset((o) => Math.max(0, o - 1));
        return;
      }
    },
    { isActive: isFocused },
  );

  const scrollHint = availableHeight != null ? '↑↓ scroll · ' : '';
  const hintText = !isFocused
    ? embedded
      ? '↓ focus & scroll · ←/→ switch tabs · esc close'
      : ''
    : !hasRange
      ? `${scrollHint}tab · esc`
      : activeTab === 'activity' && range === 'all'
        ? `${scrollHint}tab · r dates · ←→ month · esc`
        : `${scrollHint}tab · r dates · esc`;

  const chromeRows =
    (embedded ? 0 : 4) +
    1 + // StatsTabs
    (activeTab === 'session' ? 1 : 0) + // context stats line
    1 + // body marginTop
    (hasRange ? 2 : 0) + // RangeIndicator
    (hintText ? 2 : 0); // hint row
  const bodyMaxHeight =
    availableHeight != null
      ? Math.max(3, availableHeight - chromeRows)
      : undefined;
  const contentBodyWidth =
    bodyMaxHeight != null && bodyWidth > 10 ? bodyWidth - 1 : bodyWidth;

  const tabBody = (
    <>
      {activeTab === 'session' && <SessionTab bodyWidth={contentBodyWidth} />}
      {activeTab === 'usage' && (
        <Box flexDirection="column" width={contentBodyWidth} paddingLeft={1}>
          {usage?.map(([label, value], index) => (
            <Box key={label} marginTop={index === 2 ? 1 : 0}>
              <Box
                width={Math.min(28, Math.floor(contentBodyWidth / 2))}
                flexShrink={0}
                paddingRight={1}
              >
                <Text color={theme.text.secondary}>
                  {value ? `${label}:` : label}
                </Text>
              </Box>
              <Text color={theme.text.primary}>{value}</Text>
            </Box>
          ))}
        </Box>
      )}
      {hasRange && loading && (
        <Text color={theme.text.secondary}>{t('Loading stats...')}</Text>
      )}
      {hasRange && !loading && error && (
        <Text color={theme.status.error}>
          {t('Failed to load stats. Press r to retry.')}
        </Text>
      )}
      {activeTab === 'activity' && !loading && data && (
        <ActivityTab
          data={data}
          bodyWidth={contentBodyWidth}
          chartMonthOffset={chartMonthOffset}
          range={range}
        />
      )}
      {activeTab === 'efficiency' && !loading && data && (
        <EfficiencyTab
          data={data}
          bodyWidth={contentBodyWidth}
          maxToolRows={
            availableHeight != null ? MAX_EMBEDDED_TOOL_ROWS : undefined
          }
          maxModelRows={
            availableHeight != null
              ? Math.max(
                  3,
                  availableHeight -
                    EFFICIENCY_CHROME_ROWS -
                    (data.toolLeaderboard.length > 0
                      ? Math.min(
                          data.toolLeaderboard.length,
                          MAX_EMBEDDED_TOOL_ROWS,
                        ) +
                        TOOL_LEADERBOARD_FIXED_ROWS +
                        (data.toolLeaderboard.length > MAX_EMBEDDED_TOOL_ROWS
                          ? 1
                          : 0)
                      : 0) -
                    (data.report.files.linesAdded > 0 ||
                    data.report.files.linesRemoved > 0
                      ? CODE_IMPACT_ROWS
                      : 0),
                )
              : undefined
          }
        />
      )}
    </>
  );

  const scrollItems: SessionTabSection[] = [{ key: activeTab, node: tabBody }];

  const innerContent = (
    <>
      <StatsTabs
        tabs={tabs}
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        hint={
          availableHeight != null && isFocused
            ? t('(Tab to switch)')
            : undefined
        }
      />

      {activeTab === 'session' && (
        <Text color={theme.text.secondary}>{formatContextStats(config)}</Text>
      )}
      <Box
        marginTop={1}
        flexDirection="column"
        maxHeight={bodyMaxHeight}
        overflow={bodyMaxHeight != null ? 'hidden' : undefined}
      >
        {bodyMaxHeight != null ? (
          activeTab === 'session' ? (
            <SessionScrollableBody
              bodyWidth={contentBodyWidth}
              bodyMaxHeight={bodyMaxHeight}
              scrollRef={scrollRef}
              isFocused={isFocused}
            />
          ) : (
            <ScrollableList
              key={activeTab}
              ref={scrollRef}
              hasFocus={isFocused}
              showScrollbar={true}
              scrollbarAutoHide={false}
              measureAtFullHeight={true}
              data={scrollItems}
              containerHeight={bodyMaxHeight}
              estimatedItemHeight={() => 6}
              keyExtractor={(item) => item.key}
              stickToBottom={false}
              renderItem={({ item }) => item.node}
            />
          )
        ) : (
          tabBody
        )}
      </Box>

      {hasRange && <RangeIndicator range={range} />}

      {hintText !== '' && (
        <Box marginTop={1} paddingLeft={activeTab === 'usage' ? 1 : 0}>
          <Text italic color={theme.ui.comment}>
            {hintText}
          </Text>
        </Box>
      )}
    </>
  );

  if (embedded) {
    return (
      <Box
        flexDirection="column"
        width={safeWidth}
        maxHeight={availableHeight}
        overflow={availableHeight != null ? 'hidden' : undefined}
      >
        {innerContent}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={safeWidth} flexShrink={0}>
      <Box
        borderColor={theme.border.default}
        borderStyle="round"
        width={safeWidth}
      >
        <Box
          flexDirection="column"
          paddingX={2}
          paddingY={1}
          width={safeWidth - 2}
        >
          {innerContent}
        </Box>
      </Box>
    </Box>
  );
};
