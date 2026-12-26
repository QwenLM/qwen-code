/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { useOverflowState } from '../contexts/OverflowContext.js';
import { useStreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState } from '../types.js';
import { theme } from '../semantic-colors.js';

interface ShowMoreLinesProps {
  constrainHeight: boolean;
}

export function useShowMoreLines(constrainHeight: boolean) {
  const overflowState = useOverflowState();
  const streamingState = useStreamingContext();

  return Boolean(
    overflowState?.overflowingIds.size &&
      constrainHeight &&
      (streamingState === StreamingState.Idle ||
        streamingState === StreamingState.WaitingForConfirmation),
  );
}

export const ShowMoreLines = ({ constrainHeight }: ShowMoreLinesProps) => {
  if (!useShowMoreLines(constrainHeight)) {
    return null;
  }

  return (
    <Box>
      <Text color={theme.text.secondary} wrap="truncate">
        Press ctrl-s to show more lines
      </Text>
    </Box>
  );
};
