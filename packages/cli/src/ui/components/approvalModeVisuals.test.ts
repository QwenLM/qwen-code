/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { theme } from '../semantic-colors.js';
import {
  getApprovalModeIndicatorColor,
  getApprovalModePromptStyle,
} from './approvalModeVisuals.js';

describe('approval mode visuals', () => {
  it('uses distinct colors for auto-edit and classifier auto mode', () => {
    expect(getApprovalModeIndicatorColor(ApprovalMode.AUTO_EDIT)).toBe(
      theme.status.warning,
    );
    expect(getApprovalModeIndicatorColor(ApprovalMode.AUTO)).toBe(
      theme.text.link,
    );
  });

  it('gives classifier auto mode its own input styling', () => {
    expect(getApprovalModePromptStyle(ApprovalMode.AUTO_EDIT)).toEqual({
      color: theme.status.warningDim,
      prefix: '>',
    });
    expect(getApprovalModePromptStyle(ApprovalMode.AUTO)).toEqual({
      color: theme.text.link,
      prefix: '>',
    });
  });

  it('keeps yolo visually separate from both auto modes', () => {
    expect(getApprovalModePromptStyle(ApprovalMode.YOLO)).toEqual({
      color: theme.status.errorDim,
      prefix: '*',
    });
  });
});
