// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { WebShellCustomizationProvider } from '../../customization';
import { OpenTrajectory } from '../../trajectory/TrajectoryLink';
import type { ChatTarget } from '../../trajectory/trajectory-links';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolLine } = await import('./ToolGroup');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('ToolLine summary-only trajectory link', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) act(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  function renderSummaryLine(tool: ACPToolCall): ChatTarget[] {
    const targets: ChatTarget[] = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <OpenTrajectory.Provider value={(target) => targets.push(target)}>
              <ToolLine tool={tool} summaryOnly />
            </OpenTrajectory.Provider>
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    const link = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Show in trajectory"]',
    );
    expect(link).not.toBeNull();
    act(() => link!.click());
    return targets;
  }

  it('sends the trimmed provider call id and persisted records', () => {
    expect(
      renderSummaryLine({
        callId: 'turn-1:item_tool_1',
        toolCallId: '  call-read-1  ',
        toolName: 'read_file',
        status: 'completed',
        sourceRecordIds: ['item_tool_1'],
      }),
    ).toEqual([{ callId: 'call-read-1', records: ['item_tool_1'] }]);
  });

  it('falls back to the chat call id when the provider id is blank', () => {
    expect(
      renderSummaryLine({
        callId: 'turn-1:item_tool_1',
        toolCallId: '   ',
        toolName: 'read_file',
        status: 'completed',
        sourceRecordIds: ['item_tool_1'],
      }),
    ).toEqual([{ callId: 'turn-1:item_tool_1', records: ['item_tool_1'] }]);
  });
});
