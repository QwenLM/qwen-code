/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { type ToolDefinition } from '../../types.js';
import { MarkdownDisplay } from '../../utils/MarkdownDisplay.js';
import { t } from '../../../i18n/index.js';

interface ToolsListProps {
  tools: readonly ToolDefinition[];
  showDescriptions: boolean;
  contentWidth: number;
}

export const ToolsList: React.FC<ToolsListProps> = ({
  tools,
  showDescriptions,
  contentWidth,
}) => (
  <Box flexDirection="column">
    <Text bold color={theme.text.primary}>
      {t('Available Qwen Code CLI tools:')}
    </Text>
    <Box height={1} />
    {tools.length > 0 ? (
      tools.map((tool) => (
        <Box key={tool.name} flexDirection="row">
          <Text color={theme.text.primary}>{'  '}- </Text>
          <Box flexDirection="column">
            <Text bold color={theme.text.accent}>
              {tool.displayName}
              {showDescriptions ? ` (${tool.name})` : ''}
              {tool.fixedOnly && (
                <Text bold={false} color={theme.text.secondary}>
                  {' '}
                  {t('[fixed-only: runs via media policies, not the model]')}
                </Text>
              )}
              {tool.deferred ? (
                <Text bold={false} color={theme.text.secondary}>
                  {' '}
                  {t('(on demand)')}
                </Text>
              ) : null}
            </Text>
            {showDescriptions && tool.description && (
              <MarkdownDisplay
                contentWidth={contentWidth}
                text={tool.description}
                isPending={false}
              />
            )}
          </Box>
        </Box>
      ))
    ) : (
      <Text color={theme.text.primary}> {t('No tools available')}</Text>
    )}
    {tools.some((tool) => tool.deferred) && (
      <>
        <Box height={1} />
        <Text color={theme.text.secondary}>
          {'  '}
          {t(
            'For tools marked "(on demand)", direct mode uses tool_search then tool_call. Code mode discovers deferred tools through ALL_TOOLS inside exec. If a bridge tool is missing, check tools.toolSearch.enabled (direct mode), tools.disabled, permissions.deny, and --exclude-tools. Restart Qwen Code after changing these settings or flags. To send schemas upfront, use tools.eager for eager-by-default tools or tools.visible for on-demand tools.',
          )}
        </Text>
      </>
    )}
  </Box>
);
