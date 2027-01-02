/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI-native Stats and Skills dialogs (parity follow-up to #8677).
 * The Stats dialog is a faithful port of the ink `StatsDialog` Session tab
 * (ui/components/StatsSessionTab.tsx) driven by the real
 * `uiTelemetryService` metrics + `computeSessionStats`, so `/stats` shows the
 * same numbers/sections as the original. Tab/shift+tab switch, Esc closes.
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  useRenderer,
  useKeyboard,
  useTerminalDimensions,
} from '@opentui/react';
import type { ScrollBoxRenderable } from '@opentui/core';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import {
  computeGenerationRates,
  computeSessionStats,
} from '../utils/computeStats.js';
import { formatDuration } from '../utils/formatters.js';
import {
  getStatusColor,
  TOOL_SUCCESS_RATE_HIGH,
  TOOL_SUCCESS_RATE_MEDIUM,
} from '../utils/displayUtils.js';
import {
  fmtTokens,
  getSeriesColors,
  statsTabs,
  type StatsTab,
} from '../components/stats-helpers.js';
import { useSubscriptionUsage } from '../hooks/use-subscription-usage.js';
import { ICON } from '../constants.js';
import { toOriginalKey } from './key-map.js';
import { clampDialogHeight } from '../utils/layoutUtils.js';
import { C } from './theme.js';
import { scrollDialogLayout } from './dialogs-core.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import { truncateToWidth } from '../utils/textUtils.js';

/** Close the dialog on a raw Escape, like the other dialog hosts. */
function useEscToClose(onClose: () => void, enabled: boolean) {
  const renderer = useRenderer();
  useLayoutEffect(() => {
    if (!enabled) return;
    const onRawInput = (sequence: string): boolean => {
      if (sequence !== '\x1b') return false;
      onClose();
      return true;
    };
    renderer.addInputHandler(onRawInput);
    return () => renderer.removeInputHandler(onRawInput);
  }, [renderer, onClose, enabled]);
  // Fallback: also close via the parsed-key path in case the lone-ESC raw
  // sequence is swallowed by the input parser.
  useKeyboard((key) => {
    if (!enabled) return;
    if (toOriginalKey(key).name === 'escape') onClose();
  });
}

const LABEL_W = 28;
const WIDE_TWO_COL_MIN_WIDTH = 78;

const Row = ({
  label,
  labelWidth = LABEL_W,
  children,
}: {
  label: string;
  labelWidth?: number;
  children?: ReactNode;
}) => (
  <box flexDirection="row">
    <box width={labelWidth} flexShrink={0}>
      <text fg={C.dim}>{label}</text>
    </box>
    <box flexGrow={1} flexShrink={1} flexDirection="row">
      {children}
    </box>
  </box>
);

const SubRow = ({
  label,
  labelWidth = LABEL_W - 2,
  children,
}: {
  label: string;
  labelWidth?: number;
  children?: ReactNode;
}) => (
  <box flexDirection="row" paddingLeft={2}>
    <box width={labelWidth} flexShrink={0}>
      <text fg={C.dim}>{`» ${label}`}</text>
    </box>
    <box flexGrow={1} flexShrink={1} flexDirection="row">
      {children}
    </box>
  </box>
);

const SectionTitle = ({
  marginTop = 1,
  children,
}: {
  marginTop?: number;
  children?: ReactNode;
}) => (
  <box flexDirection="column">
    {/* A margin is missed by the native scroll extent in a one-row viewport. */}
    {marginTop > 0 && <box height={marginTop} />}
    <text fg={C.text} attributes={1}>
      {children}
    </text>
  </box>
);

export function OpenTuiStatsDialog(props: {
  config: Config | null | undefined;
  onClose: () => void;
  /** Called when pressing ↑ at the top of the scrollable body in embedded mode. */
  onReturnToTabs?: () => void;
  /** Embedded hosts pass false while their own focus zone owns the keys. */
  isFocused?: boolean;
  /** Omit outer border when embedded inside SettingsDialog. */
  embedded?: boolean;
  availableHeight?: number;
  /** The popup region's row budget; when set, caps the body height to prevent overflow. */
  availableTerminalHeight?: number;
}) {
  const {
    config,
    onClose,
    onReturnToTabs,
    isFocused = true,
    embedded = false,
    availableHeight,
    availableTerminalHeight,
  } = props;
  const [hoveredTab, setHoveredTab] = useState<StatsTab | null>(null);
  const [selectedTab, setTabState] = useState<StatsTab>('session');
  const usage = useSubscriptionUsage(
    config?.getAuthType?.(),
    selectedTab === 'usage',
  );
  const tabs = statsTabs(!!usage);
  const tab = selectedTab === 'usage' && !usage ? 'session' : selectedTab;
  // A held Tab hands the whole burst to the handler from the last render, so
  // the cycle must read where the previous key of the burst landed.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const setTab = (next: StatsTab) => {
    tabRef.current = next;
    setTabState(next);
    scrollRef.current?.scrollTo(0);
  };
  // Re-render on every telemetry update so stats stay live while the dialog
  // is open (ink re-renders via SessionStatsProvider's update event).
  const [, forceUpdate] = useState(0);
  useEffect(() => {
    const handler = () => forceUpdate((n) => n + 1);
    uiTelemetryService.on('update', handler);
    return () => {
      uiTelemetryService.off('update', handler);
    };
  }, []);
  useEscToClose(onClose, isFocused);
  useKeyboard((key) => {
    if (!isFocused || key.eventType === 'release') return;
    const original = toOriginalKey(key);
    const scroll = scrollRef.current;
    if (!embedded && scroll) {
      if (original.name === 'pageup') scroll.scrollBy(-scroll.viewport.height);
      if (original.name === 'pagedown') scroll.scrollBy(scroll.viewport.height);
      if (original.name === 'home') scroll.scrollTo(0);
      if (original.name === 'end') scroll.scrollTo(scroll.scrollHeight);
    }
    if (original.name === 'down' || original.name === 'j') {
      scrollRef.current?.scrollBy(1);
      return;
    }
    if (original.name === 'up' || original.name === 'k') {
      const top = scrollRef.current?.scrollTop ?? 0;
      if (top > 0) {
        scrollRef.current?.scrollBy(-1);
      } else if (original.name === 'up') {
        onReturnToTabs?.();
      }
      return;
    }
    if (original.name === 'tab') {
      const order = tabs.map((t) => t.tab);
      const idx = order.indexOf(tabRef.current);
      setTab(
        order[(idx + (original.shift ? -1 : 1) + order.length) % order.length],
      );
    }
  });

  const sessionId = config?.getSessionId?.();
  const metrics = sessionId
    ? uiTelemetryService.getMetricsForSession(sessionId)
    : uiTelemetryService.getMetrics();
  const computed = computeSessionStats(metrics);
  const wallDuration =
    Date.now() - uiTelemetryService.getSessionStartTime().getTime();

  let totalInput = 0;
  let totalOutput = 0;
  let totalCached = 0;
  for (const m of Object.values(metrics.models)) {
    totalInput += m.tokens.prompt;
    totalOutput += m.tokens.candidates;
    totalCached += m.tokens.cached;
  }
  const cacheRate = totalInput > 0 ? (totalCached / totalInput) * 100 : 0;
  const generation = metrics.generation;
  const lastGeneration = generation?.last;
  const { lastTps, averageTtft, sessionTps } =
    computeGenerationRates(generation);

  const successColor = getStatusColor(computed.successRate, {
    green: TOOL_SUCCESS_RATE_HIGH,
    yellow: TOOL_SUCCESS_RATE_MEDIUM,
  });
  const SERIES_COLORS = getSeriesColors();

  const { width: termWidth } = useTerminalDimensions();
  const activeTabBg = C.text === '' ? undefined : C.bg ? '#ECEAF8' : '#252236';
  const effectiveHeight = availableHeight ?? availableTerminalHeight;
  // The standalone frame uses four rows, and the tab bar and hint use four more.
  const region = embedded ? undefined : clampDialogHeight(effectiveHeight);
  const { compact, border, bodyRows } = scrollDialogLayout(
    region,
    8,
    region ?? 0,
  );
  const bodyMaxHeight =
    effectiveHeight == null
      ? undefined
      : embedded
        ? Math.max(3, effectiveHeight - 4)
        : bodyRows;
  const bodyWidth = embedded
    ? Math.max(10, dialogAreaWidth(termWidth) - 4)
    : Math.max(10, dialogAreaWidth(termWidth) - 6);
  const isWide = bodyWidth >= WIDE_TWO_COL_MIN_WIDTH;
  const leftColWidth = isWide
    ? Math.min(42, Math.floor((bodyWidth - 3) / 2))
    : undefined;
  const leftLabelW = isWide ? 18 : 26;
  const leftSubLabelW = leftLabelW - 2;
  const rightLabelW = isWide ? 26 : 26;
  const rightSubLabelW = rightLabelW - 2;
  const modelEntries = Object.entries(metrics.models);

  const interactionBlock = (
    <box flexDirection="column">
      <SectionTitle marginTop={isWide ? 0 : 1}>
        Interaction Summary
      </SectionTitle>
      <Row label="Tool Calls:" labelWidth={leftLabelW}>
        <box flexDirection="row">
          <text fg={C.text}>{`${metrics.tools.totalCalls} ( `}</text>
          <text fg={C.green}>{`● ${metrics.tools.totalSuccess}`}</text>
          <text fg={C.text}> </text>
          <text fg={C.red}>{`× ${metrics.tools.totalFail}`}</text>
          <text fg={C.text}>{' )'}</text>
        </box>
      </Row>
      <Row label="Success Rate:" labelWidth={leftLabelW}>
        <text fg={successColor}>{`${computed.successRate.toFixed(1)}%`}</text>
      </Row>
      {(metrics.files.totalLinesAdded > 0 ||
        metrics.files.totalLinesRemoved > 0) && (
        <Row label="Code Changes:" labelWidth={leftLabelW}>
          <box flexDirection="row">
            <text fg={C.green}>{`+${metrics.files.totalLinesAdded}`}</text>
            <text fg={C.text}> </text>
            <text fg={C.red}>{`-${metrics.files.totalLinesRemoved}`}</text>
          </box>
        </Row>
      )}
    </box>
  );

  const performanceBlock = (
    <box flexDirection="column">
      <SectionTitle>Performance</SectionTitle>
      <Row label="Wall Time:" labelWidth={leftLabelW}>
        <text fg={C.text}>{formatDuration(wallDuration)}</text>
      </Row>
      <Row label="Agent Active:" labelWidth={leftLabelW}>
        <text fg={C.text}>{formatDuration(computed.agentActiveTime)}</text>
      </Row>
      <SubRow label="API Time:" labelWidth={leftSubLabelW}>
        <box flexDirection="row">
          <text fg={C.text}>{formatDuration(computed.totalApiTime)}</text>
          <text fg={C.dim}>{` (${computed.apiTimePercent.toFixed(1)}%)`}</text>
        </box>
      </SubRow>
      <SubRow label="Tool Time:" labelWidth={leftSubLabelW}>
        <box flexDirection="row">
          <text fg={C.text}>{formatDuration(computed.totalToolTime)}</text>
          <text fg={C.dim}>{` (${computed.toolTimePercent.toFixed(1)}%)`}</text>
        </box>
      </SubRow>
    </box>
  );

  const tokensBlock = (
    <box flexDirection="column">
      <SectionTitle>Tokens</SectionTitle>
      <Row label="Input:" labelWidth={leftLabelW}>
        <text fg={C.yellow}>{totalInput.toLocaleString()}</text>
      </Row>
      <Row label="Output:" labelWidth={leftLabelW}>
        <text fg={C.yellow}>{totalOutput.toLocaleString()}</text>
      </Row>
      {totalCached > 0 && (
        <Row label="Cached:" labelWidth={leftLabelW}>
          <text fg={C.green}>
            {`${totalCached.toLocaleString()} (${cacheRate.toFixed(1)}%)`}
          </text>
        </Row>
      )}
    </box>
  );

  const generationBlock = lastGeneration ? (
    <box flexDirection="column">
      <SectionTitle marginTop={isWide ? 0 : 1}>
        {'Generation Metrics (Latest Request)'}
      </SectionTitle>
      <Row label="Model:" labelWidth={rightLabelW}>
        <text fg={C.text} wrapMode="none">
          {lastGeneration.model}
        </text>
      </Row>
      <Row label="TTFT:" labelWidth={rightLabelW}>
        <text fg={C.text}>{formatDuration(lastGeneration.ttftMs)}</text>
      </Row>
      <Row label="Generation Time:" labelWidth={rightLabelW}>
        <text fg={C.text}>
          {formatDuration(lastGeneration.generationDurationMs)}
        </text>
      </Row>
      <Row label="Output (incl. Reasoning):" labelWidth={rightLabelW}>
        <text fg={C.text}>{lastGeneration.outputTokens.toLocaleString()}</text>
      </Row>
      <Row label="TPS:" labelWidth={rightLabelW}>
        <text fg={C.text}>
          {lastTps === undefined ? '—' : `${lastTps.toFixed(1)} tok/s`}
        </text>
      </Row>
      <SubRow label="Requests:" labelWidth={rightSubLabelW}>
        <text fg={C.text}>{generation?.timedRequests}</text>
      </SubRow>
      <SubRow label="Average TTFT:" labelWidth={rightSubLabelW}>
        <text fg={C.text}>
          {averageTtft === undefined ? '—' : formatDuration(averageTtft)}
        </text>
      </SubRow>
      <SubRow label="Session TPS:" labelWidth={rightSubLabelW}>
        <text fg={C.text}>
          {sessionTps === undefined ? '—' : `${sessionTps.toFixed(1)} tok/s`}
        </text>
      </SubRow>
    </box>
  ) : null;

  const modelsBlock =
    modelEntries.length > 0 ? (
      <box flexDirection="column">
        <SectionTitle marginTop={isWide && !lastGeneration ? 0 : 1}>
          Models
        </SectionTitle>
        {modelEntries.map(([name, m], i) => (
          <box key={name} flexDirection="row">
            <text fg={SERIES_COLORS[i % SERIES_COLORS.length]}>
              {`${ICON.CIRCLE_FILLED} `}
            </text>
            <text fg={C.text}>{`${name} `}</text>
            <text fg={C.dim}>
              {`${m.api.totalRequests} reqs · in=${fmtTokens(m.tokens.prompt)} · out=${fmtTokens(m.tokens.candidates)}`}
            </text>
          </box>
        ))}
      </box>
    ) : null;

  const footerHint = !isFocused
    ? embedded
      ? '↓ focus & scroll · ←/→ switch tabs · esc close'
      : 'tab · esc'
    : bodyMaxHeight != null
      ? '↑↓ scroll · tab · esc'
      : 'tab · esc';

  const tabBar = (
    <>
      <box flexDirection="row" height={1} overflow="hidden">
        {tabs.map((tabItem) => {
          const active = tabItem.tab === tab;
          const hovered = hoveredTab === tabItem.tab;
          return (
            <box
              key={tabItem.tab}
              marginLeft={tabItem.tab === 'session' ? 0 : 1}
              backgroundColor={
                active ? activeTabBg : hovered ? C.hover : undefined
              }
              onMouseOver={() => setHoveredTab(tabItem.tab)}
              onMouseOut={() =>
                setHoveredTab((cur) => (cur === tabItem.tab ? null : cur))
              }
              onMouseUp={() => setTab(tabItem.tab)}
            >
              {active ? (
                <box flexDirection="row">
                  <text fg={C.accent}>{'▏'}</text>
                  <text
                    id="screen-reader-selected-tab"
                    fg={C.text}
                    attributes={1}
                  >
                    {` ${tabItem.label()} `}
                  </text>
                </box>
              ) : (
                <text
                  id="screen-reader-unselected-tab"
                  fg={hovered ? C.text : C.dim}
                >
                  {` ${tabItem.label()} `}
                </text>
              )}
            </box>
          );
        })}
      </box>
      <box height={1} />
    </>
  );

  const content = (
    <>
      {!compact && tabBar}
      <scrollbox
        key={
          embedded ? 'embedded' : `stats-${termWidth}-${bodyRows}-${compact}`
        }
        ref={(el) => {
          scrollRef.current = el as ScrollBoxRenderable | null;
        }}
        flexDirection="column"
        flexShrink={1}
        maxHeight={bodyMaxHeight}
        focusable={false}
      >
        {tab === 'usage' ? (
          <box flexDirection="column" paddingLeft={1}>
            {usage?.map(([label, value], index) => (
              <box key={label} marginTop={index === 2 ? 1 : 0}>
                <Row label={value ? `${label}:` : label}>
                  <text fg={C.text}>{value}</text>
                </Row>
              </box>
            ))}
          </box>
        ) : tab !== 'session' ? (
          <box flexDirection="column">
            <SectionTitle>
              {tab === 'activity'
                ? 'Activity (this session)'
                : 'Efficiency (this session)'}
            </SectionTitle>
            <Row label="Requests:">
              <text fg={C.text}>
                {Object.values(metrics.models)
                  .reduce((s, m) => s + m.api.totalRequests, 0)
                  .toLocaleString()}
              </text>
            </Row>
            <Row label="Input:">
              <text fg={C.yellow}>{totalInput.toLocaleString()}</text>
            </Row>
            <Row label="Output:">
              <text fg={C.yellow}>{totalOutput.toLocaleString()}</text>
            </Row>
            {totalCached > 0 && (
              <Row label="Cached:">
                <text fg={C.green}>
                  {`${totalCached.toLocaleString()} (${cacheRate.toFixed(1)}%)`}
                </text>
              </Row>
            )}
            <SectionTitle>Models</SectionTitle>
            {Object.entries(metrics.models).map(([name, m], i) => (
              <box key={name} flexDirection="row">
                <text fg={SERIES_COLORS[i % SERIES_COLORS.length]}>
                  {`${ICON.CIRCLE_FILLED} `}
                </text>
                <text fg={C.text}>{`${name} `}</text>
                <text fg={C.dim}>
                  {`${m.api.totalRequests} reqs · in=${fmtTokens(m.tokens.prompt)} · out=${fmtTokens(m.tokens.candidates)}`}
                </text>
              </box>
            ))}
          </box>
        ) : (
          <box flexDirection="column">
            <Row label="Session ID:" labelWidth={leftLabelW}>
              <text fg={C.text}>{sessionId ?? 'n/a'}</text>
            </Row>
            {isWide ? (
              <box flexDirection="row" marginTop={1} width="100%">
                <box flexDirection="column" width={leftColWidth} flexShrink={0}>
                  {interactionBlock}
                  {performanceBlock}
                  {tokensBlock}
                </box>
                {(generationBlock || modelsBlock) && (
                  <box
                    flexDirection="column"
                    flexGrow={1}
                    flexShrink={1}
                    marginLeft={3}
                  >
                    {generationBlock}
                    {modelsBlock}
                  </box>
                )}
              </box>
            ) : (
              <>
                {interactionBlock}
                {performanceBlock}
                {generationBlock}
                {tokensBlock}
                {modelsBlock}
              </>
            )}
          </box>
        )}
      </scrollbox>

      {!compact && (
        <box marginTop={1} paddingLeft={tab === 'usage' ? 1 : 0}>
          <text fg={C.dim} wrapMode="none">
            {footerHint}
          </text>
        </box>
      )}
    </>
  );

  if (embedded) {
    return (
      <box
        flexDirection="column"
        maxHeight={effectiveHeight}
        overflow={effectiveHeight != null ? 'hidden' : undefined}
        flexShrink={0}
      >
        {content}
      </box>
    );
  }

  return (
    <box
      flexDirection="column"
      key={compact ? `compact-${border}` : 'normal'}
      border={border ? true : []}
      borderStyle="rounded"
      borderColor={C.borderDefault}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={compact ? 0 : 1}
      paddingBottom={compact ? 0 : 1}
      flexShrink={0}
    >
      {content}
    </box>
  );
}

/** The port's own body cap; ink windows its list at
 * Math.min(15, Math.max(1, residual)) (SkillsManagerDialog). */
const SKILLS_BODY_ROWS = 12;

/** The skills frame's rows outside the scrollbox: border 2, padding 2, title 1, body margin 1. */
const SKILLS_FRAME_CHROME_ROWS = 6;

interface SkillRow {
  name: string;
  description: string;
}

export function OpenTuiSkillsDialog(props: {
  config: Config | null | undefined;
  onClose: () => void;
  /** The popup region's row budget; the scrollbox windows its height from it. */
  availableTerminalHeight?: number;
}) {
  const { config, onClose } = props;
  const [rows, setRows] = useState<SkillRow[]>([]);
  const [loading, setLoading] = useState(true);
  useEscToClose(onClose, true);
  // The frame is unshrinkable and the region's clip cannot cut the border,
  // so the body's explicit height windows itself from what the region leaves
  // after the frame's chrome: border and padding 4, the title row 1, the
  // body's margin row 1. Without a budget the body keeps its twelve rows.
  const regionHeight = clampDialogHeight(props.availableTerminalHeight);
  const { width } = useTerminalDimensions();
  const bodyLayout = scrollDialogLayout(
    regionHeight,
    SKILLS_FRAME_CHROME_ROWS,
    SKILLS_BODY_ROWS,
  );
  const contentWidth = Math.max(1, dialogAreaWidth(width) - 6);
  useEffect(() => {
    let alive = true;
    const mgr = config?.getSkillManager?.();
    if (!mgr) {
      setLoading(false);
      return;
    }
    mgr
      .listSkills()
      .then((skills) => {
        if (!alive) return;
        setRows(
          (skills as Array<{ name: string; description?: string }>).map(
            (s) => ({ name: s.name, description: s.description ?? '' }),
          ),
        );
        setLoading(false);
      })
      .catch(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [config]);

  return (
    <box
      key={bodyLayout.compact ? `compact-${bodyLayout.border}` : 'normal'}
      flexDirection="column"
      border={bodyLayout.border ? true : []}
      borderColor={C.dim}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={bodyLayout.compact ? 0 : 1}
      paddingBottom={bodyLayout.compact ? 0 : 1}
      // A shrinkable frame lets a short region squeeze its text rows to zero
      // and paint them over each other; staying natural height keeps the rows
      // contiguous for the region's clip to cut at the tail, as ink does for
      // /stats. The clip cuts child text but not the frame's own border
      // strokes, so a frame taller than the region still paints its border
      // past it, and a body with an explicit height windows itself from the
      // region budget instead of relying on the clip (Decision 71).
      flexShrink={0}
    >
      {!bodyLayout.compact ? (
        <box flexDirection="row" justifyContent="space-between">
          <text fg={C.accent} attributes={1}>
            {truncateToWidth('Skills', contentWidth)}
          </text>
          {contentWidth >= 18 ? <text fg={C.dim}>{'esc to close'}</text> : null}
        </box>
      ) : null}
      <scrollbox
        key={`body-${width}-${bodyLayout.bodyRows}-${bodyLayout.compact}`}
        height={bodyLayout.bodyRows}
        marginTop={bodyLayout.compact ? 0 : 1}
        flexShrink={1}
        stickyScroll={false}
      >
        {loading ? (
          <text fg={C.dim}>{'loading skills…'}</text>
        ) : rows.length === 0 ? (
          <text fg={C.dim}>{'no skills available'}</text>
        ) : (
          rows.map((r) => (
            <box key={r.name} flexDirection="row">
              <text fg={C.green} attributes={1}>
                {r.name}
              </text>
              <text fg={C.dim}>{`  ${r.description}`}</text>
            </box>
          ))
        )}
      </scrollbox>
    </box>
  );
}
