/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { Box } from 'ink';
import { theme } from '../../semantic-colors.js';

export function DialogFrame({
  children,
  paddingY = 1,
}: {
  children: ReactNode;
  paddingY?: number;
}) {
  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      paddingX={1}
      paddingY={paddingY}
      width="100%"
    >
      {children}
    </Box>
  );
}
