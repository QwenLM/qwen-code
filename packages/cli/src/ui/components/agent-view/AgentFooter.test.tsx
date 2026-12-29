/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { AgentFooter } from './AgentFooter.js';

describe('AgentFooter', () => {
  it('can show the approval mode without the keyboard shortcut hint', () => {
    const { lastFrame } = render(
      <AgentFooter
        approvalMode={ApprovalMode.YOLO}
        showApprovalCycleHint={false}
        promptTokenCount={0}
        contextWindowSize={undefined}
        terminalWidth={80}
      />,
    );
    expect(lastFrame()).toContain('YOLO mode');
    expect(lastFrame()).not.toContain('tab to cycle');
  });

  it.each([false, true])(
    'keeps the cycle hint with its mode and preserves context usage (showMode=%s)',
    (showApprovalMode) => {
      const { lastFrame } = render(
        <AgentFooter
          approvalMode={ApprovalMode.YOLO}
          showApprovalMode={showApprovalMode}
          promptTokenCount={100}
          contextWindowSize={1000}
          terminalWidth={100}
        />,
      );
      expect(lastFrame()?.includes('tab to cycle')).toBe(showApprovalMode);
      expect(lastFrame()).toContain('10.0% context used');
      expect(lastFrame()?.includes('YOLO mode')).toBe(showApprovalMode);
    },
  );
});
