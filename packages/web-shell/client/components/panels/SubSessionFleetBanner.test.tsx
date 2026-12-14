// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionSubSessionTaskStatus } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SubSessionFleetBanner } from './SubSessionFleetBanner';

function makeTask(
  id: string,
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id,
    sessionId: `sess-${id}`,
    workspaceCwd: '/work/qwen-code',
    label: `Worker ${id}`,
    status: 'running',
    startTime: 1000,
    runtimeMs: 400,
    byPerson: false,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('SubSessionFleetBanner', () => {
  it('stays hidden when < 2 sub-sessions or when all are completed', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetBanner
            sessionKey="parent-1"
            subSessions={[makeTask('one', { status: 'running' })]}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner"]'),
    ).toBeNull();

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetBanner
            sessionKey="parent-1"
            subSessions={[
              makeTask('a', { status: 'completed' }),
              makeTask('b', { status: 'completed' }),
            ]}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner"]'),
    ).toBeNull();
  });

  it('expands quick jump/stop list, opens fleet panel, resets collapse on session switch, and supports zh-CN', () => {
    const onOpenSubSession = vi.fn();
    const onCancelSubSession = vi.fn();
    const onOpenPanel = vi.fn();
    const tasks = [
      makeTask('done-1', { status: 'completed' }),
      makeTask('wait-1', { status: 'running', waitingForInput: true }),
      makeTask('run-1', { status: 'running' }),
    ];

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <SubSessionFleetBanner
            sessionKey="parent-1"
            subSessions={tasks}
            onOpenSubSession={onOpenSubSession}
            onCancelSubSession={onCancelSubSession}
            onOpenPanel={onOpenPanel}
          />
        </I18nProvider>,
      );
    });

    const banner = container.querySelector(
      '[data-testid="sub-session-fleet-banner"]',
    );
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('子任务集群 (1/3)');
    expect(banner?.textContent).toContain('待干预 1');
    expect(banner?.textContent).toContain('运行 1');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-banner-open-panel"]',
        )!
        .click();
    });
    expect(onOpenPanel).toHaveBeenCalledTimes(1);

    // Expand quick list
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-banner-toggle"]',
        )!
        .click();
    });
    const expandedList = container.querySelector(
      '[data-testid="sub-session-fleet-banner-list"]',
    );
    expect(expandedList).not.toBeNull();

    // Jump and inline stop actions inside the expanded quick list
    const rowButtons = Array.from(
      expandedList!.querySelectorAll<HTMLButtonElement>('li button'),
    );
    const openWaitBtn = rowButtons.find((el) =>
      el.textContent?.includes('Worker wait-1'),
    );
    expect(openWaitBtn).toBeDefined();
    act(() => openWaitBtn!.click());
    expect(onOpenSubSession).toHaveBeenCalledWith(tasks[1]);

    const stopBtn = rowButtons.find((el) => el.textContent?.includes('停止'));
    expect(stopBtn).toBeDefined();
    act(() => stopBtn!.click());
    expect(onCancelSubSession).toHaveBeenCalledWith(tasks[1]);

    // Switch session resets expanded state
    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <SubSessionFleetBanner
            sessionKey="parent-2"
            subSessions={tasks}
            onOpenSubSession={onOpenSubSession}
            onCancelSubSession={onCancelSubSession}
            onOpenPanel={onOpenPanel}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner-list"]'),
    ).toBeNull();
  });
});
