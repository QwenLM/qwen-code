/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { Box, Text } from 'ink';
import type { HistoryItemMemorySaved } from '../../types.js';
import { ICON } from '../../constants.js';
import { formatMemorySavedText } from '../../utils/memory-advisory.js';

interface MemorySavedMessageProps {
  item: HistoryItemMemorySaved;
}

/**
 * Displays a post-turn notification that managed-auto-memory files were written.
 * Shown when:
 *  - The model directly wrote to memory files in-turn (via write_file / edit_file).
 *  - The background dream / extraction pipeline completed and touched memory files.
 */
export const MemorySavedMessage: React.FC<MemorySavedMessageProps> = ({
  item,
}) => (
  <Box flexDirection="row">
    <Box width={2} flexShrink={0}>
      <Text dimColor>{ICON.CIRCLE_FILLED}</Text>
    </Box>
    <Text dimColor>{formatMemorySavedText(item.writtenCount, item.verb)}</Text>
  </Box>
);
