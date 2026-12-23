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
import styles from './tools/ToolChrome.module.css';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolGroup } = await import('./ToolGroup');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function shellTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'run_shell_command',
    status: 'completed',
    args: { command: 'npm run build', description: 'Build project' },
    ...overrides,
  };
}

describe('live command group chevron', () => {
  // Both groups stay mounted: the test clicks the running one after rendering
  // the completed one, so cleanup has to cover every root, not just the last.
  const mounted: { root: Root; container: HTMLDivElement }[] = [];

  afterEach(() => {
    for (const { root, container } of mounted.splice(0)) {
      act(() => root.unmount());
      container.remove();
    }
  });

  function renderGroup(
    tool: ACPToolCall,
    thoughts?: { id: string; content: string; isStreaming: boolean }[],
  ): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <ToolGroup tools={[tool]} thoughts={thoughts} />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    return container;
  }

  it('marks only the collapsed running-shell chevron as live', () => {
    const running = renderGroup(
      shellTool({ status: 'in_progress', startTime: Date.now() }),
    );
    const runningChevron = running.querySelector('[class*="chatChevronRight"]');
    expect(runningChevron?.classList.contains(styles.chatChevronRight)).toBe(
      true,
    );
    expect(
      runningChevron?.classList.contains(styles.chatChevronRightLive),
    ).toBe(true);

    const completed = renderGroup(shellTool());
    const completedChevron = completed.querySelector(
      '[class*="chatChevronRight"]',
    );
    expect(completedChevron?.classList.contains(styles.chatChevronRight)).toBe(
      true,
    );
    expect(
      completedChevron?.classList.contains(styles.chatChevronRightLive),
    ).toBe(false);

    act(() => (running.querySelector('button') as HTMLButtonElement).click());
    expect(running.querySelector(`.${styles.chatChevronDown}`)).not.toBeNull();
    expect(running.querySelector(`.${styles.chatChevronRightLive}`)).toBeNull();
  });

  it('drops the live hint while a streaming thought replaces the live rows', () => {
    const thinking = renderGroup(
      shellTool({ status: 'in_progress', startTime: Date.now() }),
      [{ id: 't1', content: 'Pondering', isStreaming: true }],
    );
    expect(thinking.textContent).toContain('Thinking');
    expect(thinking.querySelector('time')).toBeNull();
    const thinkingChevron = thinking.querySelector(
      '[class*="chatChevronRight"]',
    );
    expect(thinkingChevron?.classList.contains(styles.chatChevronRight)).toBe(
      true,
    );
    expect(
      thinkingChevron?.classList.contains(styles.chatChevronRightLive),
    ).toBe(false);
  });
});
