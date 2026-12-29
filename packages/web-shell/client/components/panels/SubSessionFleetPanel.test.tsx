// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider, WEB_SHELL_LANGUAGES } from '../../i18n';
import { SubSessionFleetPanel } from './SubSessionFleetPanel';
import { subSessionSummaryKey } from './sub-session-fleet-model';

function makeTask(
  id: string,
  overrides: Partial<DaemonSessionSubSessionTaskStatus> = {},
): DaemonSessionSubSessionTaskStatus {
  return {
    kind: 'session',
    id,
    sessionId: `sess-${id}`,
    workspaceCwd: '/work/qwen-code',
    label: `Slice ${id}`,
    status: 'running',
    startTime: 1000,
    runtimeMs: 500,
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

describe('SubSessionFleetPanel', () => {
  it('renders aggregate progress bar, status filters, branch/PR signals, and inline stop controls', () => {
    const onOpen = vi.fn();
    const onCancel = vi.fn();
    const tasks = [
      makeTask('done-1', { status: 'completed', endTime: 2000 }),
      makeTask('run-1', { status: 'running' }),
      makeTask('wait-1', { status: 'running', waitingForInput: true }),
      makeTask('fail-1', { status: 'failed', endTime: 1900 }),
      makeTask('remote-1', { daemonLink: 'devbox', status: 'running' }),
    ];
    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('sess-run-1', '/work/qwen-code'),
        {
          sessionId: 'sess-run-1',
          workspaceCwd: '/work/qwen-code',
          worktree: {
            path: '/work/qwen-code/.qwen/worktrees/s1',
            branch: 'feat/slice-1',
            slug: 's1',
          },
          prs: [
            {
              number: 512,
              url: 'https://github.com/QwenLM/qwen-code/pull/512',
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

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={tasks}
            baseWorkspaceCwd="/work/qwen-code"
            catalogSummaries={catalogSummaries}
            cancellingSubSessionIds={new Set(['sess-run-1'])}
            onOpenSubSession={onOpen}
            onCancelSubSession={onCancel}
          />
        </I18nProvider>,
      );
    });

    const progressbar = container.querySelector('[role="progressbar"]');
    expect(progressbar?.getAttribute('aria-valuenow')).toBe('1');
    expect(progressbar?.getAttribute('aria-valuemax')).toBe('5');
    expect(container.textContent).toContain('1/5 done');
    expect(container.textContent).toContain('feat/slice-1');
    expect(container.textContent).toContain('#512');
    expect(container.textContent).toContain('CI failed (1)');

    // Only local running/waiting launches (wait-1 and run-1) get stop buttons;
    // remote daemonLink launch omits it.
    const stopButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="sub-session-fleet-stop"]',
      ),
    );
    expect(stopButtons).toHaveLength(2);
    expect(
      stopButtons.map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Stop Slice wait-1', 'Stop Slice run-1']);
    expect(stopButtons[0]!.disabled).toBe(false);
    expect(stopButtons[1]!.disabled).toBe(true);
    expect(stopButtons[1]!.querySelector('.animate-spin')).not.toBeNull();
    act(() => stopButtons[0]!.click());
    expect(onCancel).toHaveBeenCalledWith(tasks[2]);

    // Filter to failed only
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-filter-failed"]',
        )!
        .click();
    });
    const rows = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        'button[data-testid="environment-sub-session"]',
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('Slice fail-1');
    act(() => rows[0]!.click());
    expect(onOpen).toHaveBeenCalledWith(tasks[3]);
  });

  it('limits task details to matching local activity and current wait flags', () => {
    const task = makeTask('a', { waitingForInput: true });
    const summary = {
      sessionId: task.sessionId,
      workspaceCwd: task.workspaceCwd,
      recencyAt: new Date(1500).toISOString(),
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
      displayName: 'PRIVATE',
      turnError: { message: 'PRIVATE' },
    };
    function render(overrides: Partial<DaemonSessionSubSessionTaskStatus>) {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SubSessionFleetPanel
              subSessions={[{ ...task, ...overrides }]}
              catalogSummaries={
                new Map([
                  [
                    subSessionSummaryKey(task.sessionId, task.workspaceCwd),
                    summary,
                  ],
                ])
              }
            />
          </I18nProvider>,
        ),
      );
      expect(container.innerHTML).not.toContain('PRIVATE');
      return container.textContent;
    }
    expect(render({})).toContain(
      'Waiting for approval · Needs your answer · Latest turn started',
    );
    expect(container.querySelector('time')?.dateTime).toBe(summary.recencyAt);
    for (const mismatch of [
      { daemonLink: 'other' },
      { workspaceCwd: '/other' },
    ]) {
      expect(render(mismatch)).toContain('Started');
      expect(container.textContent).not.toMatch(
        /approval|your answer|Latest turn/,
      );
    }
    expect(render({ waitingForInput: false })).not.toMatch(
      /approval|your answer/,
    );
    expect(render({ startTime: 1600 })).not.toContain('Latest turn');
    expect(
      render({
        status: 'completed',
        endTime: 2000,
        trackingStatus: 'no-progress',
      }),
    ).toContain('Ended');
    expect(container.textContent).not.toMatch(
      /approval|your answer|no progress|Latest turn/,
    );
    render({ startTime: NaN });
    expect(container.querySelector('time')).toBeNull();
  });

  it('localizes activity time labels in every shipped catalog', () => {
    for (const language of WEB_SHELL_LANGUAGES) {
      act(() => {
        root.render(
          <I18nProvider language={language}>
            <SubSessionFleetPanel
              subSessions={[
                makeTask('done', { status: 'completed', endTime: 2000 }),
                makeTask('run', { status: 'running' }),
              ]}
              baseWorkspaceCwd="/work/qwen-code"
            />
          </I18nProvider>,
        );
      });
      const t = getTranslator(language);
      expect(container.textContent).toContain(t('tasks.detail.endedAt'));
      expect(container.textContent).toContain(t('tasks.detail.startedAt'));
      if (language !== 'en') {
        expect(container.textContent).not.toContain('Ended');
        expect(container.textContent).not.toContain('Started');
      }
    }
  });

  it('omits fleet overview for a single sub-session and localizes in zh-CN', () => {
    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <SubSessionFleetPanel
            subSessions={[
              makeTask('a', { status: 'completed' }),
              makeTask('b', { status: 'running' }),
            ]}
            baseWorkspaceCwd="/work/qwen-code"
            onOpenSubSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('已完成 1/2');
    expect(container.textContent).toContain('运行 1');

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-filter-waiting"]',
        )!
        .click();
    });
    expect(container.textContent).toContain('当前状态下没有子会话。');
    expect(
      container.querySelectorAll('[data-testid="sub-session-fleet-row"]'),
    ).toHaveLength(0);
    const reset = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent === '显示全部');
    expect(reset).toBeDefined();
    act(() => reset!.click());
    expect(
      container.querySelectorAll('[data-testid="sub-session-fleet-row"]'),
    ).toHaveLength(2);

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <SubSessionFleetPanel
            subSessions={[makeTask('only', { status: 'running' })]}
            baseWorkspaceCwd="/work/qwen-code"
            onOpenSubSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="sub-session-fleet-overview"]'),
    ).toBeNull();
  });
});
