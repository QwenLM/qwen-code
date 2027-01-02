/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { ToolMessage } from './ToolMessage.js';
import { StreamingState, ToolCallStatus } from '../../types.js';
import { StreamingContext } from '../../contexts/StreamingContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../../config/settings.js';

const mockSettings = { merged: { ui: {} } } as unknown as LoadedSettings;

function renderToolMessage(props: React.ComponentProps<typeof ToolMessage>) {
  return render(
    <SettingsContext.Provider value={mockSettings}>
      <StreamingContext.Provider value={StreamingState.Idle}>
        <ToolMessage {...props} />
      </StreamingContext.Provider>
    </SettingsContext.Provider>,
  );
}

describe('ToolMessage autoApproval (Ink parity)', () => {
  it('delays reviewing row by 500ms and displays terminal snapshot metadata', () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const baseProps: React.ComponentProps<typeof ToolMessage> = {
        callId: 'call-1',
        name: 'Shell',
        description: 'npm test',
        resultDisplay: undefined,
        status: ToolCallStatus.Pending,
        confirmationDetails: undefined,
        contentWidth: 80,
      };

      const { lastFrame, rerender, unmount } = renderToolMessage({
        ...baseProps,
        autoApproval: {
          id: 'review-1',
          source: 'classifier',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: now,
            },
          ],
        },
      });

      expect(lastFrame()).not.toContain('Auto · reviewing');
      act(() => vi.advanceTimersByTime(500));
      expect(lastFrame()).toContain('Auto · reviewing · fast');

      rerender(
        <SettingsContext.Provider value={mockSettings}>
          <StreamingContext.Provider value={StreamingState.Idle}>
            <ToolMessage
              {...baseProps}
              status={ToolCallStatus.Success}
              autoApproval={{
                id: 'review-1',
                source: 'classifier',
                result: 'approved',
                durationMs: 420,
                stages: [
                  {
                    stage: 'fast',
                    model: 'fast-model',
                    status: 'completed',
                    startedAt: now,
                    durationMs: 400,
                    inputTokens: 12,
                    outputTokens: 0,
                  },
                ],
              }}
            />
          </StreamingContext.Provider>
        </SettingsContext.Provider>,
      );

      expect(lastFrame()).toContain('Auto · approved');
      expect(lastFrame()).toContain('input 12, output 0');
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reveals a future-dated reviewing snapshot within one delay', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const { lastFrame, unmount } = renderToolMessage({
        callId: 'call-skew',
        name: 'Shell',
        description: 'npm test',
        resultDisplay: undefined,
        status: ToolCallStatus.Pending,
        confirmationDetails: undefined,
        contentWidth: 80,
        autoApproval: {
          id: 'skewed-review',
          source: 'classifier',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: 70_000,
            },
          ],
        },
      });
      expect(lastFrame()).not.toContain('Auto · reviewing');
      act(() => vi.advanceTimersByTime(499));
      expect(lastFrame()).not.toContain('Auto · reviewing');
      act(() => vi.advanceTimersByTime(1));
      expect(lastFrame()).toContain('Auto · reviewing · fast');
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a single trailing newline consume a result row', () => {
    const { lastFrame, unmount } = renderToolMessage({
      callId: 'call-newline',
      name: 'some-other-tool',
      description: 'run',
      resultDisplay: 'alpha\nbeta\ngamma\n',
      status: ToolCallStatus.Success,
      confirmationDetails: undefined,
      contentWidth: 80,
      availableTerminalHeight: 9,
      limitResultToBudget: true,
    });
    const frame = lastFrame() ?? '';
    expect(frame).toContain('alpha');
    expect(frame).toContain('beta');
    expect(frame).toContain('gamma');
    expect(frame).not.toContain('lines hidden');
    unmount();
  });

  it.each([
    ['LF', 'alpha\nbeta\ngamma\n\n'],
    ['CRLF', 'alpha\r\nbeta\r\ngamma\r\n\r\n'],
  ])(
    'keeps the last real line when output ends in multiple %s newlines',
    (_name, output) => {
      const { lastFrame, unmount } = renderToolMessage({
        callId: 'call-multi-newline',
        name: 'some-other-tool',
        description: 'run',
        resultDisplay: output,
        status: ToolCallStatus.Success,
        confirmationDetails: undefined,
        contentWidth: 80,
        availableTerminalHeight: 3,
        limitResultToBudget: true,
      });
      const frame = lastFrame() ?? '';
      expect(frame).toContain('gamma');
      expect(frame).toContain('first 2 lines hidden');
      expect(frame).not.toContain('alpha');
      unmount();
    },
  );

  it('shows an already-old reviewing snapshot on the first frame', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const { lastFrame, unmount } = renderToolMessage({
        callId: 'call-old-review',
        name: 'Shell',
        description: 'npm test',
        resultDisplay: undefined,
        status: ToolCallStatus.Pending,
        confirmationDetails: undefined,
        contentWidth: 80,
        autoApproval: {
          id: 'old-review',
          source: 'classifier',
          result: 'reviewing',
          stages: [
            {
              stage: 'fast',
              model: 'fast-model',
              status: 'running',
              startedAt: 9_400,
            },
          ],
        },
      });
      expect(lastFrame()).toContain('Auto · reviewing · fast');
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a late-arriving old reviewing snapshot immediately after an earlier mount', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const baseProps: React.ComponentProps<typeof ToolMessage> = {
        callId: 'call-late-old-review',
        name: 'Shell',
        description: 'npm test',
        resultDisplay: undefined,
        status: ToolCallStatus.Pending,
        confirmationDetails: undefined,
        contentWidth: 80,
      };
      const { lastFrame, rerender, unmount } = renderToolMessage(baseProps);
      expect(lastFrame()).not.toContain('Auto ·');

      vi.setSystemTime(5_000);
      rerender(
        <SettingsContext.Provider value={mockSettings}>
          <StreamingContext.Provider value={StreamingState.Idle}>
            <ToolMessage
              {...baseProps}
              autoApproval={{
                id: 'late-old-review',
                source: 'classifier',
                result: 'reviewing',
                stages: [
                  {
                    stage: 'fast',
                    model: 'fast-model',
                    status: 'running',
                    startedAt: 4_400,
                  },
                ],
              }}
            />
          </StreamingContext.Provider>
        </SettingsContext.Provider>,
      );
      expect(lastFrame()).toContain('Auto · reviewing · fast');
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits Auto row for legacy calls without autoApproval', () => {
    const { lastFrame, unmount } = renderToolMessage({
      callId: 'call-legacy',
      name: 'Read',
      description: 'README.md',
      resultDisplay: undefined,
      status: ToolCallStatus.Success,
      confirmationDetails: undefined,
      contentWidth: 80,
    });

    expect(lastFrame()).not.toContain('Auto ·');
    unmount();
  });
});
