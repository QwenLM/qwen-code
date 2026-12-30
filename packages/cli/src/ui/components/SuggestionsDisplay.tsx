/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useRef } from 'react';
import { Box, Text, type DOMElement } from 'ink';
import { theme } from '../semantic-colors.js';
import { RowMouseController } from './shared/RowMouseController.js';
import { CompletionCategoryMouseController } from './CompletionCategoryMouseController.js';
import { PrepareLabel, MAX_WIDTH } from './PrepareLabel.js';
import { Colors } from '../colors.js';
import { t } from '../../i18n/index.js';
import {
  MAX_SUGGESTIONS_TO_SHOW,
  normalizeDescription,
  type Suggestion,
  type SuggestionCategory,
} from '../utils/suggestions.js';

export { MAX_SUGGESTIONS_TO_SHOW } from '../utils/suggestions.js';
export type { Suggestion, SuggestionCategory } from '../utils/suggestions.js';

interface SuggestionsDisplayProps {
  suggestions: Suggestion[];
  activeIndex: number;
  isLoading: boolean;
  width: number;
  scrollOffset: number;
  userInput: string;
  mode: 'reverse' | 'slash';
  expandedIndex?: number;
  /** Highlight a suggestion on hover (mouse). */
  onHoverIndex?: (index: number) => void;
  /** Accept a suggestion on click (mouse). */
  onSelectIndex?: (index: number) => void;
  /** Scroll suggestions on mouse wheel inside the dropdown. */
  onWheel?: (direction: 'up' | 'down') => void;
  /** Whether mouse interactions are enabled (alternate-screen mode + setting). */
  mouseEnabled?: boolean;
  /**
   * Active category tab for the `@` completion UI. When set and not 'all',
   * only suggestions of this category are rendered. Defaults to 'all'.
   * The parent (useCompletion) filters the array it manages scroll/active
   * state against; this prop drives the tab bar rendering + a defensive
   * in-component filter.
   */
  activeCategory?: SuggestionCategory | 'all';
  /** Ordered list of tabs to show. The tab bar renders only when >2 entries. */
  availableCategories?: Array<SuggestionCategory | 'all'>;
  /** Activate an exact category tab on click (mouse). */
  onSelectCategory?: (category: SuggestionCategory | 'all') => void;
}

export function categoryLabel(cat: SuggestionCategory | 'all'): string {
  switch (cat) {
    case 'all':
      return t('All');
    case 'file':
      return t('Files');
    case 'session':
      return t('Sessions');
    case 'mcp':
      return t('MCP');
    case 'extension':
      return t('Extensions');
    default:
      return cat;
  }
}

export { MAX_WIDTH };

/**
 * In @-mention mode a wide resource-reference column must still leave the row's
 * description at least this many columns, so an unusually long reference can't
 * shrink the description away entirely.
 */
const MIN_DESCRIPTION_WIDTH = 12;
const ACTIVE_MARKER_WIDTH = 2;

export function SuggestionsDisplay({
  suggestions,
  activeIndex,
  isLoading,
  width,
  scrollOffset,
  userInput,
  mode,
  expandedIndex,
  onHoverIndex,
  onSelectIndex,
  onWheel,
  mouseEnabled,
  activeCategory = 'all',
  availableCategories,
  onSelectCategory,
}: SuggestionsDisplayProps) {
  const containerRef = useRef<DOMElement | null>(null);
  const itemRefs = useRef<Array<DOMElement | null>>([]);
  const categoryRefs = useRef<Array<DOMElement | null>>([]);

  if (isLoading) {
    return (
      <Box width={width}>
        <Text color={theme.text.secondary}>{t('Loading suggestions...')}</Text>
      </Box>
    );
  }

  // Defensive filter: the parent normally hands us the already-filtered list
  // for the active tab (so scroll/active-index line up), but filtering here too
  // keeps rendering correct if a caller passes the full list.
  const filteredSuggestions =
    activeCategory === 'all'
      ? suggestions
      : suggestions.filter((s) => (s.category ?? 'file') === activeCategory);

  const showTabBar = (availableCategories?.length ?? 0) > 2;

  if (filteredSuggestions.length === 0) {
    return null; // Don't render anything if there are no suggestions
  }

  // Calculate the visible slice based on scrollOffset
  const startIndex = scrollOffset;
  const endIndex = Math.min(
    scrollOffset + MAX_SUGGESTIONS_TO_SHOW,
    filteredSuggestions.length,
  );
  const visibleSuggestions = filteredSuggestions.slice(startIndex, endIndex);

  const getFullLabel = (s: Suggestion) =>
    [s.label, s.argumentHint, s.sourceBadge].filter(Boolean).join(' ');

  const maxLabelLength = Math.max(
    ...filteredSuggestions.map((s) => getFullLabel(s).length),
  );
  // Width of the left label column. In slash mode every row shares one
  // half-width command column. In @-mention (reverse) mode only rows WITH a
  // description (MCP resources/servers) share a column — sized to the longest
  // such reference so the references stay intact and their descriptions line
  // up, capped so the description keeps a minimum readable width — while plain
  // file rows (no description) keep the full row width. The reference takes
  // priority over its description, which truncates.
  const describedLabelLengths = filteredSuggestions
    .filter((s) => s.description)
    .map((s) => getFullLabel(s).length);
  const contentWidth = Math.max(width - ACTIVE_MARKER_WIDTH, 1);
  const MAX_SLASH_LABEL_COLUMN_WIDTH = 32;
  const labelColumnWidth =
    mode === 'slash'
      ? Math.min(
          maxLabelLength,
          MAX_SLASH_LABEL_COLUMN_WIDTH,
          Math.max(12, Math.floor(contentWidth * 0.4)),
        )
      : describedLabelLengths.length > 0
        ? Math.min(
            Math.max(...describedLabelLengths),
            Math.max(contentWidth - MIN_DESCRIPTION_WIDTH - 2, 1),
          )
        : 0;

  return (
    <Box flexDirection="column" width={width} ref={containerRef}>
      {mouseEnabled && onHoverIndex && onSelectIndex && (
        <RowMouseController
          containerRef={containerRef}
          itemRefs={itemRefs}
          scrollOffset={startIndex}
          onHoverIndex={onHoverIndex}
          onSelectIndex={onSelectIndex}
          onWheel={onWheel}
        />
      )}
      {mouseEnabled &&
        showTabBar &&
        availableCategories &&
        onSelectCategory && (
          <CompletionCategoryMouseController
            containerRef={containerRef}
            categoryRefs={categoryRefs}
            categories={availableCategories}
            onSelectCategory={onSelectCategory}
          />
        )}
      {showTabBar && availableCategories && (
        <Box flexDirection="row" marginBottom={1}>
          {availableCategories.map((cat, i) => {
            const active = cat === activeCategory;
            return (
              <Box
                key={cat}
                marginLeft={i === 0 ? 0 : 1}
                ref={(node) => {
                  categoryRefs.current[i] = node;
                }}
              >
                <Text
                  bold={active}
                  color={active ? theme.text.primary : theme.text.secondary}
                  backgroundColor={
                    active ? theme.background.surface : undefined
                  }
                >
                  {active ? (
                    <>
                      <Text color={theme.text.accent}>{'▏'}</Text>
                      {`${categoryLabel(cat)} `}
                    </>
                  ) : (
                    ` ${categoryLabel(cat)} `
                  )}
                </Text>
              </Box>
            );
          })}
          {/* Bare ←/→: the original Ctrl+←/→ was unreachable because terminals
              and macOS Mission Control intercept it (#8069). */}
          <Box marginLeft={2}>
            <Text color={theme.text.secondary}>{t('(←/→ to switch)')}</Text>
          </Box>
        </Box>
      )}
      {scrollOffset > 0 && <Text color={theme.text.primary}>▲</Text>}

      {visibleSuggestions.map((suggestion, index) => {
        const originalIndex = startIndex + index;
        const isActive = originalIndex === activeIndex;
        const isExpanded = originalIndex === expandedIndex;
        const textColor = isActive ? theme.text.accent : theme.text.secondary;
        const displayLabel = suggestion.label ?? suggestion.value;
        const isLong = displayLabel.length >= MAX_WIDTH;
        const expansionIndicatorWidth = isActive && isLong ? 3 : 0;
        const descriptionColumnWidth = Math.max(
          contentWidth - labelColumnWidth - 2 - expansionIndicatorWidth,
          1,
        );
        const labelElement = (
          <PrepareLabel
            label={displayLabel}
            matchedIndex={suggestion.matchedIndex}
            userInput={userInput}
            textColor={textColor}
            isExpanded={isExpanded}
          />
        );

        return (
          <Box
            key={`${suggestion.value}-${originalIndex}`}
            flexDirection="row"
            ref={(node) => {
              itemRefs.current[index] = node;
            }}
          >
            <Box width={ACTIVE_MARKER_WIDTH} flexShrink={0}>
              <Text color={textColor}>{isActive ? '> ' : '  '}</Text>
            </Box>
            <Box
              {...(mode === 'slash' || suggestion.description
                ? { width: labelColumnWidth, flexShrink: 0 as const }
                : { flexShrink: 1 as const })}
            >
              {/* The label keeps PrepareLabel's own wrapping: the Ctrl+R
                  expand/collapse snapshots render the long label across
                  lines, so the container must not truncate. Only hint and
                  badge truncate; left wrappable, an owner badge longer than
                  the half-width column's leftover wrapped one character per
                  line. */}
              <Box>
                <Box flexShrink={0}>{labelElement}</Box>
                {suggestion.argumentHint && (
                  <Text color={theme.text.secondary} wrap="truncate-end">
                    {' '}
                    {suggestion.argumentHint}
                  </Text>
                )}
                {suggestion.sourceBadge && (
                  <Text color={textColor} wrap="truncate-end">
                    {' '}
                    {suggestion.sourceBadge}
                  </Text>
                )}
              </Box>
            </Box>

            {suggestion.description && (
              <Box
                width={descriptionColumnWidth}
                flexGrow={1}
                flexShrink={1}
                paddingLeft={2}
              >
                <Text color={textColor} wrap="truncate-end">
                  {normalizeDescription(suggestion.description)}
                </Text>
              </Box>
            )}
            {isActive && isLong && (
              <Box>
                <Text color={Colors.Gray}>{isExpanded ? ' ← ' : ' → '}</Text>
              </Box>
            )}
          </Box>
        );
      })}
      {(endIndex < filteredSuggestions.length ||
        filteredSuggestions.length > MAX_SUGGESTIONS_TO_SHOW) && (
        <Text color={theme.ui.comment}>
          {endIndex < filteredSuggestions.length ? '▼ ' : '  '}
          {filteredSuggestions.length > MAX_SUGGESTIONS_TO_SHOW
            ? `(${activeIndex + 1}/${filteredSuggestions.length})`
            : ''}
        </Text>
      )}
    </Box>
  );
}
