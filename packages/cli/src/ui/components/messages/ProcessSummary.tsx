/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { Box, Text, getFrameController, useStdout, type DOMElement } from 'ink';
import type { ProcessHistoryItem } from '../../utils/process-history.js';
import { buildToolSummary } from '../../utils/tool-group-summary.js';
import { theme } from '../../semantic-colors.js';
import { useShowToolCallDetails } from '../../hooks/use-show-tool-call-details.js';
import { themeManager } from '../../themes/theme-manager.js';
import { useMouseEvents } from '../../hooks/useMouseEvents.js';
import { useMouseTrackingEnabled } from '../../hooks/use-mouse-tracking-enabled.js';
import { useTerminalSize } from '../../hooks/useTerminalSize.js';
import { useContextMenu } from '../../context-menu/ContextMenuContext.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from '../../utils/measure-element-position.js';
import { formatDuration } from '../../utils/formatters.js';
import { getCachedStringWidth } from '../../utils/textUtils.js';
import {
  getSettleColor,
  SETTLE_EASE_OUT,
  SETTLE_FRAME_MS,
  shouldUseMotionTransitions,
} from '../../utils/working-cadence.js';
import { t } from '../../../i18n/index.js';

export function ProcessSummary({
  item,
  width,
  expanded,
  interactive,
  justAbsorbed = false,
  onToggle,
}: {
  item: ProcessHistoryItem;
  width: number;
  expanded: boolean;
  interactive: boolean;
  /** True when this summary just absorbed a newly completed step in an active turn. */
  justAbsorbed?: boolean;
  onToggle: () => void;
}) {
  const ref = useRef<DOMElement>(null);
  const press = useRef<{ col: number; row: number } | null>(null);
  const { rows } = useTerminalSize();
  const { stdout } = useStdout();
  const mouseEnabled = useMouseTrackingEnabled();
  const { menu } = useContextMenu();
  const clickable = interactive && mouseEnabled && menu === null;
  const [hovered, setHovered] = useState(false);

  const activeTheme = themeManager.getActiveTheme();
  const motionEnabled =
    activeTheme.name !== 'NoColor' && shouldUseMotionTransitions();
  const [settleStep, setSettleStep] = useState(
    justAbsorbed && motionEnabled ? 0 : -1,
  );

  useEffect(() => {
    if (!clickable) setHovered(false);
  }, [clickable]);

  useEffect(() => {
    if (settleStep < 0 || !motionEnabled) return;
    if (settleStep >= SETTLE_EASE_OUT.length - 1) {
      setSettleStep(-1);
      return;
    }
    const timer = setTimeout(() => {
      setSettleStep((s) => s + 1);
    }, SETTLE_FRAME_MS);
    return () => clearTimeout(timer);
  }, [settleStep, motionEnabled]);

  useMouseEvents(
    (event) => {
      if (!ref.current) return;
      const box = measureElementPosition(ref.current);
      const row = layoutRowForEvent(ref.current, event.row, rows);
      const inside =
        event.col - 1 >= box.x &&
        event.col - 1 < box.x + box.width &&
        row >= box.y &&
        row < box.y + box.height;
      if (event.name === 'move') {
        setHovered((prev) => (prev === inside ? prev : inside));
        if (
          press.current &&
          (event.col !== press.current.col || event.row !== press.current.row)
        ) {
          press.current = null;
        }
        return;
      }
      if (event.name !== 'left-press' && event.name !== 'left-release') {
        press.current = null;
        return;
      }
      if (event.name === 'left-press') {
        press.current = inside ? { col: event.col, row: event.row } : null;
      } else {
        if (
          inside &&
          press.current?.col === event.col &&
          press.current.row === event.row &&
          !getFrameController(stdout)?.getSelection()
        ) {
          onToggle();
        }
        press.current = null;
      }
    },
    { isActive: clickable, tracking: 'any' },
  );
  const tools = item.members.flatMap((member) =>
    member.type === 'tool_group' ? member.tools : [],
  );
  const durationMs = item.members.reduce(
    (total, member) =>
      total + (member.type === 'gemini_thought' ? (member.durationMs ?? 0) : 0),
    0,
  );
  const marker = expanded ? '⌄ ' : '› ';
  const duration =
    durationMs > 0
      ? ` · ${t('Thought for')} ${formatDuration(durationMs, { hideTrailingZeros: true })}`
      : '';
  const action = t(
    clickable
      ? expanded
        ? 'click to collapse'
        : 'click to expand'
      : expanded
        ? 'ctrl+o for details'
        : 'ctrl+o to expand',
  );
  const details = expanded && clickable ? ` · ${t('ctrl+o for details')}` : '';
  const hints = ` · ${action}${details}`;
  const hideDetails = !useShowToolCallDetails();
  const summaryWidth = width - getCachedStringWidth(marker + duration + hints);

  const baseTextColor = hovered ? theme.text.primary : theme.text.secondary;
  const textColor =
    settleStep >= 0
      ? (getSettleColor(settleStep, baseTextColor, theme.text.primary) ??
        baseTextColor)
      : baseTextColor;

  return (
    <Box
      ref={ref}
      marginX={2}
      marginTop={1}
      width={width}
      height={1}
      backgroundColor={
        hovered && clickable ? theme.background.surface : undefined
      }
    >
      <Text color={textColor} wrap="truncate-end">
        {marker}
        {buildToolSummary(tools, false, summaryWidth, { hideDetails })}
        {duration && <Text dimColor={!hovered}>{duration}</Text>}
        <Text
          color={hovered ? theme.text.accent : undefined}
          dimColor={!hovered}
        >
          {hints}
        </Text>
      </Text>
    </Box>
  );
}
