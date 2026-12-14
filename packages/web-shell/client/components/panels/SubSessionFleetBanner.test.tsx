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

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="sub-session-fleet-banner-toggle"]',
    )!;
    expect(toggle.getAttribute('aria-label')).toContain('待干预 1');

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

    const stopButtons = Array.from(
      expandedList!.querySelectorAll<HTMLButtonElement>(
        'button[aria-label^="停止子会话"]',
      ),
    );
    expect(stopButtons.map((el) => el.getAttribute('aria-label'))).toEqual([
      '停止子会话 Worker wait-1',
      '停止子会话 Worker run-1',
    ]);
    act(() => stopButtons[0]!.click());
    expect(onCancelSubSession).toHaveBeenLastCalledWith(tasks[1]);

    // Non-first-row actions target that row's own task, not entries[0].
    const openRunBtn = rowButtons.find((el) =>
      el.textContent?.includes('Worker run-1'),
    );
    expect(openRunBtn).toBeDefined();
    act(() => openRunBtn!.click());
    expect(onOpenSubSession).toHaveBeenLastCalledWith(tasks[2]);
    act(() => stopButtons[1]!.click());
    expect(onCancelSubSession).toHaveBeenLastCalledWith(tasks[2]);

    // Second toggle click collapses the quick list again.
    act(() => toggle.click());
    expect(banner?.getAttribute('data-expanded')).toBe('false');
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner-list"]'),
    ).toBeNull();
    act(() => toggle.click());
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner-list"]'),
    ).not.toBeNull();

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

  it('resets expanded state when the banner hides and reappears for a later fleet', () => {
    const running = [
      makeTask('run-a', { status: 'running' }),
      makeTask('run-b', { status: 'running' }),
    ];
    const renderWith = (tasks: DaemonSessionSubSessionTaskStatus[]) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <SubSessionFleetBanner sessionKey="parent-1" subSessions={tasks} />
          </I18nProvider>,
        );
      });
    };
    renderWith(running);
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-banner-toggle"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner-list"]'),
    ).not.toBeNull();

    renderWith([
      makeTask('run-a', { status: 'completed' }),
      makeTask('run-b', { status: 'completed' }),
    ]);
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner"]'),
    ).toBeNull();

    renderWith(running);
    expect(
      container
        .querySelector('[data-testid="sub-session-fleet-banner"]')
        ?.getAttribute('data-expanded'),
    ).toBe('false');
    expect(
      container.querySelector('[data-testid="sub-session-fleet-banner-list"]'),
    ).toBeNull();
  });

  it('shows location, PR signal, in-flight stop, and omits stop for remote launches', () => {
    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        'sess-local-1',
        {
          sessionId: 'sess-local-1',
          workspaceCwd: '/work/other-repo',
          prs: [
            {
              number: 123,
              url: 'https://github.com/QwenLM/qwen-code/pull/123',
              state: 'open',
              activity: {
                observedAt: '2026-12-14T10:00:00.000Z',
                checks: 'failing',
                failingChecksTotal: 1,
              },
            },
          ],
        },
      ],
    ]);
    const tasks = [
      makeTask('local-1', {
        status: 'running',
        workspaceCwd: '/work/other-repo',
      }),
      makeTask('remote-1', {
        status: 'running',
        daemonLink: 'devbox',
        workspaceCwd: '/srv/remote',
      }),
    ];
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetBanner
            sessionKey="parent-1"
            subSessions={tasks}
            baseWorkspaceCwd="/work/qwen-code"
            catalogSummaries={catalogSummaries}
            cancellingSubSessionIds={new Set(['sess-local-1'])}
            onOpenSubSession={vi.fn()}
            onCancelSubSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-banner-toggle"]',
        )!
        .click();
    });
    const localRow = container.querySelector<HTMLElement>(
      '[data-testid="sub-session-fleet-banner-list"] li[data-session-id="sess-local-1"]',
    )!;
    expect(localRow.textContent).toContain('other-repo');
    expect(localRow.textContent).toContain('#123');
    expect(localRow.textContent).toContain('CI failed (1)');
    const localStop = localRow.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop Worker local-1"]',
    )!;
    expect(localStop.disabled).toBe(true);
    expect(localStop.querySelector('.animate-spin')).not.toBeNull();

    const remoteRow = container.querySelector<HTMLElement>(
      '[data-testid="sub-session-fleet-banner-list"] li[data-session-id="sess-remote-1"]',
    )!;
    expect(remoteRow.querySelector('button[aria-label^="Stop"]')).toBeNull();
    expect(remoteRow.textContent).toContain('devbox');
  });
});
