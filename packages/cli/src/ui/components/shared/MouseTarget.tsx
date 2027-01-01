/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useRef } from 'react';
import { Box, type DOMElement } from 'ink';
import {
  useMouseTarget,
  type MouseTargetState,
} from '../../hooks/use-mouse-target.js';

export interface MouseTargetProps {
  onClick?: () => void;
  isActive?: boolean;
  hover?: boolean;
  flexShrink?: number;
  children: (state: MouseTargetState) => React.ReactNode;
}

export const MouseTarget: React.FC<MouseTargetProps> = ({
  onClick,
  isActive = true,
  hover = true,
  flexShrink,
  children,
}) => {
  const ref = useRef<DOMElement | null>(null);
  const state = useMouseTarget({ ref, onClick, isActive, hover });

  return (
    <Box ref={ref} flexShrink={flexShrink}>
      {children(state)}
    </Box>
  );
};
