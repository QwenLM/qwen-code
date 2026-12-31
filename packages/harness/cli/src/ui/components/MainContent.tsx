/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, type ReactNode } from 'react';
import { Box, Text } from 'ink';
import { useConversationContent } from '../hooks/useConversationContent.js';
import { theme } from '../semantic-colors.js';
import { useI18nService } from '../i18n/index.js';
import { AppHeader } from './AppHeader.js';
import { McpAuthHeaderNotice } from './McpAuthHeaderNotice.js';
import { useAppContext } from '../contexts/AppContext.js';
import { ScrollableList } from './shared/ScrollableList.js';
import { SCROLL_TO_ITEM_END } from './shared/VirtualizedList.js';
import { AgentTranscriptView } from './AgentTranscriptView.js';
import { FoldLevelOverride } from '../contexts/FoldStateContext.js';
import { FoldLevel } from '../constants/messageLayout.js';
import { Command } from '../key/keyBindings.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { TRANSCRIPT_SHOW_ALL_SHORTCUT } from '../constants.js';

const MemoizedAppHeader = memo(AppHeader);
const transcriptToggleKey = formatCommand(Command.SHOW_MORE_LINES);

const MainContentComponent = () => {
  const { version } = useAppContext();
  const i18n = useI18nService();
  const content = useConversationContent();
  const {
    uiState,
    mainAreaWidth,
    staticAreaMaxItemHeight,
    isDetailedTranscript,
    transcriptHiddenCount,
    transcriptTotalCount,
    preCompressionHiddenCount,
    isAlternateBufferOrTerminalBuffer,
    useTerminalBuffer,
    isAlternateBuffer,
    scrollableListRef,
    virtualizedData,
    staticHistoryItems,
    lastResponseHistoryItems,
    pendingItems,
    estimatedItemHeight,
    keyExtractor,
    isStaticItem,
    shouldRenderAgentTranscript,
    viewedAgentTask,
  } = content;
  const renderItem = useCallback(
    ({ item }: { item: (typeof virtualizedData)[number] }) => {
      if (item.type === 'header') {
        return (
          <Box flexDirection="column">
            <MemoizedAppHeader
              key="app-header"
              version={version}
              showDetails={uiState.cleanUiDetailsVisible}
            />
            <McpAuthHeaderNotice message={uiState.mcpAuthNotice} />
          </Box>
        );
      }
      return item.type === 'history' ? item.element : pendingItems;
    },
    [
      version,
      uiState.cleanUiDetailsVisible,
      uiState.mcpAuthNotice,
      pendingItems,
    ],
  );
  const renderForConversationScreen = (node: ReactNode) => (
    <FoldLevelOverride
      level={isDetailedTranscript ? FoldLevel.FullyExpanded : undefined}
    >
      {node}
    </FoldLevelOverride>
  );
  if (shouldRenderAgentTranscript && viewedAgentTask) {
    return renderForConversationScreen(
      <AgentTranscriptView
        task={viewedAgentTask}
        terminalWidth={mainAreaWidth}
        availableTerminalHeight={
          uiState.constrainHeight && !isDetailedTranscript
            ? staticAreaMaxItemHeight
            : undefined
        }
      />,
    );
  }
  if (!uiState.isConfigInitialized) {
    return renderForConversationScreen(
      isAlternateBufferOrTerminalBuffer ? null : (
        <>
          <Box flexDirection="column" key={uiState.conversationKey}>
            <MemoizedAppHeader key="app-header" version={version} />
          </Box>
        </>
      ),
    );
  }
  if (isAlternateBufferOrTerminalBuffer) {
    return renderForConversationScreen(
      <ScrollableList
        ref={scrollableListRef}
        hasFocus={!uiState.isEditorDialogOpen}
        keyboardContext="Chat"
        width={uiState.terminalWidth}
        data={virtualizedData}
        renderItem={renderItem}
        estimatedItemHeight={estimatedItemHeight}
        keyExtractor={keyExtractor}
        initialScrollIndex={SCROLL_TO_ITEM_END}
        initialScrollOffsetInIndex={SCROLL_TO_ITEM_END}
        renderStatic={useTerminalBuffer && !isAlternateBuffer}
        isStaticItem={
          useTerminalBuffer && !isAlternateBuffer ? isStaticItem : undefined
        }
        overflowToBackbuffer={useTerminalBuffer && !isAlternateBuffer}
        scrollbar={isAlternateBuffer}
      />,
    );
  }
  return renderForConversationScreen(
    <>
      <Box flexDirection="column" key={uiState.conversationKey}>
        <MemoizedAppHeader key="app-header" version={version} />
        <McpAuthHeaderNotice message={uiState.mcpAuthNotice} />
        {!isDetailedTranscript && preCompressionHiddenCount > 0 && (
          <Box paddingX={1} marginBottom={1}>
            <Text color={theme.text.secondary} dimColor>
              {i18n.get('status.transcript.preCompressionHidden', {
                count: preCompressionHiddenCount,
                shortcut: transcriptToggleKey,
              })}
            </Text>
          </Box>
        )}
        {transcriptHiddenCount > 0 && (
          <Box
            paddingX={1}
            marginTop={uiState.mcpAuthNotice ? 1 : 0}
            marginBottom={1}
          >
            <Text color={theme.text.secondary} dimColor>
              {i18n.get('status.transcript.truncated', {
                visible: transcriptTotalCount - transcriptHiddenCount,
                total: transcriptTotalCount,
                shortcut: TRANSCRIPT_SHOW_ALL_SHORTCUT,
              })}
            </Text>
          </Box>
        )}
        {staticHistoryItems}
        {lastResponseHistoryItems}
      </Box>
      {pendingItems}
    </>,
  );
};
MainContentComponent.displayName = 'MainContent';
export const MainContent = memo(MainContentComponent);
