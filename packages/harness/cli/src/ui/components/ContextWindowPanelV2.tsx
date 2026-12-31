/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import type { ContextUsageReport } from '@qwen-code/core';
import { BaseTabDialog } from './shared/BaseTabDialog.js';
import {
  ScrollableList,
  type ScrollableListRef,
} from './shared/ScrollableList.js';
import { ProgressBar } from './ProgressBar.js';
import { theme } from '../semantic-colors.js';
import { figures } from '../utils/figures.js';
import { formatContextWindowValueLabel } from '../utils/contextWindow.js';
import { useTerminalSize } from '../hooks/useTerminalSize.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { useKeyMatchers } from '../hooks/useKeyMatchers.js';
import { Command } from '../key/keyBindings.js';
import {
  useActionHandlerRegistry,
  useRegisterActionHandlers,
} from '../contexts/ActionHandlerRegistry.js';

export interface ContextWindowSessionStats {
  readonly messageCount: number;
  readonly promptCount: number;
  readonly toolCalls?: {
    readonly total: number;
    readonly succeeded: number;
    readonly failed: number;
  };
  readonly linesChanged?: {
    readonly added: number;
    readonly removed: number;
  };
}

export interface ContextWindowPanelV2Props {
  report: ContextUsageReport;
  /** `/context all`: flatten every category's items into an expanded tree. */
  expandTree?: boolean;
  /** Optional V1-compatible session counters shown below the category list. */
  sessionStats?: ContextWindowSessionStats;
  onClose: () => void;
}

type Category = ContextUsageReport['categories'][number];
type Item = NonNullable<Category['items']>[number];

const LABEL_WIDTH = 21;
const DOT_FILLED = '⊙';
const DOT_BLOCKED = '⊗';

function formatMemoryMetadata(fileType: string, scope?: string): string {
  if (fileType === 'sdk_memory') return 'SDK memory';
  if (fileType === 'auto_memory') {
    return scope === 'user' || scope === 'project'
      ? `${scope} auto memory`
      : 'auto memory';
  }
  if (fileType === 'instruction') {
    return scope ? `${scope} rules` : 'instructions';
  }
  return scope ? `${scope} ${fileType}` : fileType;
}

function categoryColor(id: string): string {
  switch (id) {
    case 'system_prompt': return theme.agent.blue;
    case 'system_tools': return theme.agent.cyan;
    case 'mcp_tools': return theme.agent.green;
    case 'mcp_instructions': return theme.agent.cyan;
    case 'skills': return theme.agent.orange;
    case 'memory_files': return theme.agent.purple;
    case 'custom_agents': return theme.agent.pink;
    case 'messages': return theme.agent.purple;
    default: return theme.text.secondary;
  }
}

function categoryDot(category: Category): { char: string; color: string } {
  if (category.kind === 'free') return { char: figures.circle, color: theme.text.secondary };
  if (category.kind === 'buffer') return { char: DOT_BLOCKED, color: theme.status.error };
  if (category.kind === 'deferred') return { char: DOT_FILLED, color: theme.text.secondary };
  return { char: DOT_FILLED, color: categoryColor(category.id) };
}

function shortPath(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length <= 2 ? filePath : `…/${parts.slice(-2).join('/')}`;
}

function itemMetadata(item: Item): string | undefined {
  const parts: string[] = [];
  if ('fileType' in item && typeof item.fileType === 'string') {
    const scope =
      'scope' in item && typeof item.scope === 'string' ? item.scope : undefined;
    parts.push(formatMemoryMetadata(item.fileType, scope));
  }
  if ('role' in item && typeof item.role === 'string') {
    parts.push(item.role);
  }
  if ('source' in item && typeof item.source === 'string' && item.source) {
    parts.push(item.source);
  }
  if ('isMcpGetCalled' in item && typeof item.isMcpGetCalled === 'boolean') {
    parts.push(item.isMcpGetCalled ? 'schema loaded' : 'schema not loaded');
  }
  // An injected memory entry need not correspond to a file; never infer a path.
  if ('path' in item && typeof item.path === 'string' && item.path && item.path !== item.label) {
    parts.push(shortPath(item.path));
  } else if ('serverName' in item && typeof item.serverName === 'string' && item.serverName && item.serverName !== item.label) {
    parts.push(item.serverName);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

interface LegendRow {
  key: string;
  kind: 'category' | 'item';
  label: string;
  tokens: number;
  percentage: number;
  dot?: { char: string; color: string };
  count?: number;
  metadata?: string;
  deferred?: boolean;
  referenceTokens?: number;
}

function CategoryRow({ row, selected }: { row: LegendRow; selected: boolean }): React.JSX.Element {
  const labelColor = selected ? theme.ui.focus : theme.text.secondary;
  const valueColor = selected ? theme.ui.focus : theme.text.primary;
  return (
    <Box flexDirection="row" paddingLeft={1} flexShrink={0}>
      <Text color={row.dot?.color ?? theme.text.secondary}>{(row.dot?.char ?? DOT_FILLED) + ' '}</Text>
      <Box width={LABEL_WIDTH} flexShrink={0} marginRight={1}>
        <Text color={labelColor} bold={selected} wrap="truncate-end">{row.label}</Text>
      </Box>
      <Text color={valueColor} bold={selected} wrap="truncate-end">
        {row.tokens} tokens · {row.percentage.toFixed(2)}%
      </Text>
      {row.count !== undefined && (
        <Text color={theme.text.secondary} dimColor wrap="truncate-end">{` · ${row.count} items`}</Text>
      )}
      {row.deferred && row.referenceTokens !== undefined && (
        <Text color={theme.text.secondary} dimColor wrap="truncate-end">
          {` · ref ${row.referenceTokens} tokens (not used)`}
        </Text>
      )}
    </Box>
  );
}

function ItemRow({ row, selected }: { row: LegendRow; selected: boolean }): React.JSX.Element {
  return (
    <Box flexDirection="column" paddingLeft={3} flexShrink={0}>
      <Box flexDirection="row">
        <Text color={theme.text.secondary}>{'└ '}</Text>
        <Text color={selected ? theme.ui.focus : theme.text.primary} bold={selected} wrap="truncate-end">
          {row.label}
        </Text>
        <Text color={theme.text.secondary} wrap="truncate-end">
          {`  ${row.tokens} tokens · ${row.percentage.toFixed(2)}%`}
        </Text>
      </Box>
      {row.metadata && (
        <Box paddingLeft={2}>
          <Text color={theme.text.secondary} dimColor wrap="truncate-middle">{row.metadata}</Text>
        </Box>
      )}
      {row.deferred && (
        <Box paddingLeft={2}>
          <Text color={theme.text.secondary} dimColor wrap="truncate-end">
            {row.referenceTokens === undefined
              ? 'Deferred (not used)'
              : `Reference: ${row.referenceTokens} tokens (not used)`}
          </Text>
        </Box>
      )}
    </Box>
  );
}

/** Read-only view of Core's report; no token attribution or SDK projection. */
export function ContextWindowPanelV2({
  report,
  expandTree = false,
  sessionStats,
  onClose,
}: ContextWindowPanelV2Props): React.JSX.Element {
  const { columns, rows: terminalRows } = useTerminalSize();
  const listRef = useRef<ScrollableListRef<LegendRow>>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const rows = useMemo<LegendRow[]>(() => {
    const flat: LegendRow[] = [];
    report.categories.forEach((category, categoryIndex) => {
      const items = category.items ?? [];
      flat.push({
        key: `category-${categoryIndex}`,
        kind: 'category',
        label: category.displayName.trim() || category.id.trim() || 'Category',
        tokens: category.tokens,
        percentage: category.percentage,
        dot: categoryDot(category),
        count: items.length > 0 ? items.length : undefined,
        deferred: category.kind === 'deferred',
        referenceTokens: category.referenceTokens,
      });
      if (expandTree) {
        items.forEach((item, itemIndex) => {
          flat.push({
            key: `item-${categoryIndex}-${itemIndex}`,
            kind: 'item',
            label: item.label.trim() || `Item ${itemIndex + 1}`,
            tokens: item.tokens,
            percentage: item.percentage,
            metadata: itemMetadata(item),
            deferred: category.kind === 'deferred',
            referenceTokens: item.referenceTokens,
          });
        });
      }
    });
    return flat;
  }, [report.categories, expandTree]);

  const selected = Math.max(0, Math.min(selectedIndex, rows.length - 1));
  const selectIndex = useCallback(
    (index: number) => {
      setSelectedIndex(Math.max(0, Math.min(index, rows.length - 1)));
      return true;
    },
    [rows.length],
  );
  const movePage = useCallback(
    (direction: number) => {
      const height = listRef.current?.getScrollState().innerHeight ?? 2;
      return selectIndex(selected + direction * Math.max(1, Math.floor(height / 2)));
    },
    [selectIndex, selected],
  );

  useRegisterActionHandlers('Dialog', {
    'dialog:navigate:up': () => selectIndex(selected - 1),
    'dialog:navigate:down': () => selectIndex(selected + 1),
    // Enter is consumed so it never submits the underlying prompt; there is no drill-down.
    'dialog:confirm': () => true,
    'cursor:home': () => selectIndex(0),
    'cursor:end': () => selectIndex(rows.length - 1),
  });
  useRegisterActionHandlers(
    'Dialog',
    {
      'scroll:pageUp': () => movePage(-1),
      'scroll:pageDown': () => movePage(1),
    },
    true,
    { prepend: true },
  );

  const registry = useActionHandlerRegistry();
  const match = useKeyMatchers();
  useKeypress(
    useCallback(
      (key: Key) => {
        if (match[Command.ESCAPE](key)) { onClose(); return true; }
        if (match[Command.RETURN](key)) return true;
        if (match[Command.PAGE_UP](key)) return movePage(-1);
        if (match[Command.PAGE_DOWN](key)) return movePage(1);
        if (match[Command.HOME](key)) return selectIndex(0);
        if (match[Command.END](key)) return selectIndex(rows.length - 1);
        if (match[Command.DIALOG_NAVIGATION_UP](key)) return selectIndex(selected - 1);
        if (match[Command.DIALOG_NAVIGATION_DOWN](key)) return selectIndex(selected + 1);
        return false;
      },
      [match, onClose, movePage, selectIndex, selected, rows.length],
    ),
    { isActive: !registry },
  );

  const { window, autoCompact } = report;
  const overThreshold = window.usedTokens >= autoCompact.thresholdTokens;
  const barWidth = Math.max(1, Math.min(36, columns - 2));
  const toolCalls = sessionStats?.toolCalls;
  const linesChanged = sessionStats?.linesChanged;
  const sessionActivityParts = [
    toolCalls && toolCalls.total > 0
      ? `Tool calls: ${toolCalls.total} (${toolCalls.succeeded} ok / ${toolCalls.failed} fail)`
      : '',
    linesChanged && (linesChanged.added > 0 || linesChanged.removed > 0)
      ? `Lines changed: +${linesChanged.added} / -${linesChanged.removed}`
      : '',
  ].filter(Boolean);

  return (
    <BaseTabDialog
      title="Context"
      onClose={onClose}
      footer="↑↓ · PgUp/Dn · Esc close"
    >
      <Box flexDirection="column" height={Math.max(5, terminalRows - 5)}>
        <Box flexDirection="column" flexShrink={0}>
          <Text color={theme.text.secondary} wrap="truncate-end">
            Model: {report.model || 'Unknown model'} · {formatContextWindowValueLabel(window.sizeTokens)} context
          </Text>
          <Text wrap="truncate-end">
            Used: {window.usedTokens} / {window.sizeTokens} tokens
          </Text>
          <Text color={overThreshold ? theme.status.warning : undefined} wrap="truncate-end">
            {window.usedPercentage.toFixed(2)}%
          </Text>
          <ProgressBar
            value={window.usedPercentage}
            width={barWidth}
            activeChar="▓"
            inactiveChar="░"
            warningThreshold={autoCompact.thresholdPercentage}
          />
          <Box paddingLeft={1} marginTop={1}>
            <Text color={theme.text.secondary} dimColor wrap="truncate-end">
              {expandTree ? 'Usage by category (expanded)' : 'Usage by category'}
            </Text>
          </Box>
        </Box>
        <Box flexGrow={1} flexShrink={1} minHeight={1} flexDirection="column">
          {rows.length === 0 ? (
            <Text color={theme.text.secondary}>No categories.</Text>
          ) : (
            <ScrollableList
              ref={listRef}
              key={expandTree ? 'expanded' : 'legend'}
              data={rows}
              renderItem={({ item, index }) =>
                item.kind === 'category'
                  ? <CategoryRow row={item} selected={index === selected} />
                  : <ItemRow row={item} selected={index === selected} />
              }
              estimatedItemHeight={(index) => {
                const row = rows[index];
                if (!row || row.kind === 'category') return 1;
                return 1 + (row.metadata ? 1 : 0) + (row.deferred ? 1 : 0);
              }}
              keyExtractor={(item) => item.key}
              targetScrollIndex={selected}
              hasFocus={true}
            />
          )}
        </Box>
        {sessionStats && (
          <Box flexDirection="column" flexShrink={0} marginTop={1} paddingLeft={1}>
            <Text color={theme.text.secondary} dimColor wrap="truncate-end">
              Session stats
            </Text>
            <Text color={theme.text.secondary} wrap="truncate-end">
              Messages: {sessionStats.messageCount} · Prompts: {sessionStats.promptCount}
            </Text>
            {sessionActivityParts.length > 0 && (
              <Text color={theme.text.secondary} wrap="truncate-end">
                {sessionActivityParts.join(' · ')}
              </Text>
            )}
          </Box>
        )}
      </Box>
    </BaseTabDialog>
  );
}