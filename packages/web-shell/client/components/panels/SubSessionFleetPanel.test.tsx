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
  it('keeps acknowledged history collapsed and navigable without a failure alert', () => {
    const task = makeTask('past', { status: 'interrupted' });
    const onOpen = vi.fn();
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[task]}
            acknowledged={new Set([task])}
            onOpenSubSession={onOpen}
          />
        </I18nProvider>,
      ),
    );
    expect(container.textContent).not.toContain(
      'No sub-sessions match this status.',
    );
    const panel = container.querySelector(
      '[data-testid="sub-session-fleet-panel"]',
    )!;
    expect(
      Array.from(panel.children).some((child) => child.tagName === 'UL'),
    ).toBe(false);
    const history = container.querySelector('details')!;
    expect(history.open).toBe(false);
    expect(history.textContent).toContain('Acknowledged issues · 1');
    expect(container.textContent).not.toContain('Failed');
    act(() => history.querySelector('summary')!.click());
    expect(history.open).toBe(true);
    expect(history.textContent).toContain('Interrupted');
    act(() => history.querySelector('button')!.click());
    expect(onOpen).toHaveBeenCalledWith(task);
  });
  it('excludes acknowledged history from the live summary while keeping current rows', () => {
    const past = makeTask('past', { status: 'failed', endTime: 100 });
    const runA = makeTask('run-a', { status: 'running' });
    const runB = makeTask('run-b', { status: 'running' });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[past, runA, runB]}
            acknowledged={new Set([past])}
          />
        </I18nProvider>,
      ),
    );
    const overview = container.querySelector(
      '[data-testid="sub-session-fleet-overview"]',
    )!;
    expect(overview.textContent).toContain('2 running');
    expect(overview.textContent).not.toContain('failed');
    const list = container.querySelector('ul')!;
    expect(
      list.querySelectorAll('[data-status="running"] [data-running-ring]'),
    ).toHaveLength(2);
    expect(list.textContent).toContain('Slice run-a');
    expect(list.textContent).toContain('Slice run-b');
    expect(list.textContent).not.toContain('Slice past');
    expect(container.querySelector('details')!.textContent).toContain(
      'Acknowledged issues · 1',
    );
  });

  it('groups interrupted and unknown rows under Issues and draws their progress segment', () => {
    const interrupted = makeTask('i', {
      status: 'interrupted',
      endTime: 1200,
    });
    const unknown = makeTask('u', {
      status: 'failed',
      lostContact: true,
      endTime: 1200,
    });
    const done = makeTask('d', { status: 'completed', endTime: 1200 });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel subSessions={[interrupted, unknown, done]} />
        </I18nProvider>,
      ),
    );
    const issuesChip = container.querySelector<HTMLButtonElement>(
      '[data-testid="sub-session-fleet-filter-issues"]',
    )!;
    expect(issuesChip.textContent).toContain('2');
    act(() => issuesChip.click());
    const list = container.querySelector('ul')!;
    expect(list.textContent).toContain('Slice i');
    expect(list.textContent).toContain('Slice u');
    expect(list.textContent).not.toContain('Slice d');
    const bar = container.querySelector('[role="progressbar"]')!;
    const widths = Array.from(bar.children).map((segment) =>
      Number.parseFloat((segment as HTMLElement).style.width),
    );
    expect(widths.some((width) => Math.abs(width - 200 / 3) < 0.1)).toBe(true);
  });

  it('resets a filter that becomes hidden when fewer than two rows remain', () => {
    const interrupted = makeTask('i', {
      status: 'interrupted',
      endTime: 1200,
    });
    const doneA = makeTask('d1', { status: 'completed', endTime: 1200 });
    const doneB = makeTask('d2', { status: 'completed', endTime: 1200 });
    const renderPanel = (tasks: DaemonSessionSubSessionTaskStatus[]) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SubSessionFleetPanel subSessions={tasks} />
          </I18nProvider>,
        ),
      );
    renderPanel([interrupted, doneA]);
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-filter-issues"]',
        )!
        .click(),
    );
    expect(container.querySelector('ul')!.textContent).not.toContain(
      'Slice d1',
    );

    renderPanel([interrupted]);
    expect(container.querySelector('ul')!.textContent).toContain('Slice i');

    renderPanel([interrupted, doneB]);
    expect(
      container
        .querySelector('[data-testid="sub-session-fleet-filter-all"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');
    const list = container.querySelector('ul')!.textContent;
    expect(list).toContain('Slice i');
    expect(list).toContain('Slice d2');
  });

  it('resets the active filter when acknowledging empties its matched rows', () => {
    const failed = makeTask('failed', { status: 'failed', endTime: 1200 });
    const doneA = makeTask('done-a', { status: 'completed', endTime: 1200 });
    const doneB = makeTask('done-b', { status: 'completed', endTime: 1200 });
    const renderPanel = (
      acknowledged?: ReadonlySet<DaemonSessionSubSessionTaskStatus>,
    ) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SubSessionFleetPanel
              subSessions={[failed, doneA, doneB]}
              acknowledged={acknowledged}
            />
          </I18nProvider>,
        ),
      );
    renderPanel();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-filter-issues"]',
        )!
        .click(),
    );
    expect(container.querySelector('ul')!.textContent).toContain(
      'Slice failed',
    );
    expect(container.querySelector('ul')!.textContent).not.toContain(
      'Slice done-a',
    );

    renderPanel(new Set([failed]));
    expect(
      container
        .querySelector('[data-testid="sub-session-fleet-filter-all"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');
    const list = container.querySelector('ul')!.textContent;
    expect(list).toContain('Slice done-a');
    expect(list).toContain('Slice done-b');
    expect(container.textContent).not.toContain(
      'No sub-sessions match this status.',
    );
  });

  it('resets a filter that becomes populated after an empty selection and then empties', () => {
    const runA = makeTask('run-a', { status: 'running' });
    const runB = makeTask('run-b', { status: 'running' });
    const failed = makeTask('failed', { status: 'failed', endTime: 1200 });
    const renderPanel = (
      tasks: DaemonSessionSubSessionTaskStatus[],
      acknowledged?: ReadonlySet<DaemonSessionSubSessionTaskStatus>,
    ) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <SubSessionFleetPanel
              subSessions={tasks}
              acknowledged={acknowledged}
            />
          </I18nProvider>,
        ),
      );
    renderPanel([runA, runB]);
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sub-session-fleet-filter-issues"]',
        )!
        .click(),
    );
    expect(container.textContent).toContain(
      'No sub-sessions match this status.',
    );

    renderPanel([runA, runB, failed]);
    expect(container.querySelector('ul')!.textContent).toContain(
      'Slice failed',
    );

    renderPanel([runA, runB, failed], new Set([failed]));
    expect(
      container
        .querySelector('[data-testid="sub-session-fleet-filter-all"]')!
        .getAttribute('aria-pressed'),
    ).toBe('true');
    const list = container.querySelector('ul')!.textContent;
    expect(list).toContain('Slice run-a');
    expect(list).toContain('Slice run-b');
    expect(container.textContent).not.toContain(
      'No sub-sessions match this status.',
    );
  });

  it('shows the reconnecting label for a waiting row with degraded tracking', () => {
    const waiting = makeTask('waiting', {
      status: 'running',
      waitingForInput: true,
      trackingStatus: 'lost-contact',
    });
    const done = makeTask('done', { status: 'completed', endTime: 1200 });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel subSessions={[waiting, done]} />
        </I18nProvider>,
      ),
    );
    const row = container.querySelector(
      '[data-testid="sub-session-fleet-row"][data-bucket="waiting"]',
    )!;
    expect(row.textContent).toContain('reconnecting to task stream');
    expect(row.textContent).not.toContain('Needs your answer');
    expect(
      row
        .querySelector('[data-tracking-status]')
        ?.getAttribute('data-tracking-status'),
    ).toBe('lost-contact');
  });

  it('renders aggregate progress bar, status filters, branch/PR signals, and inline stop controls', () => {
    const onOpen = vi.fn();
    const onCancel = vi.fn();
    const tasks = [
      makeTask('done-1', { status: 'completed', endTime: 2000 }),
      makeTask('run-1', { label: 'Build' }),
      makeTask('wait-1', { label: 'Build', waitingForInput: true }),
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
    ).toEqual(['Stop Build · wait-1', 'Stop Build · run-1']);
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

  it('keeps daemon timestamps ahead of the browser clock', () => {
    const startTime = Date.now() - 30_000;
    const endTime = Date.now() + 5_000;
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[
              makeTask('skew', {
                status: 'completed',
                startTime,
                endTime,
              }),
            ]}
            baseWorkspaceCwd="/work/qwen-code"
          />
        </I18nProvider>,
      );
    });
    const row = container.querySelector(
      '[data-testid="sub-session-fleet-row"]',
    );
    expect(row?.textContent).toContain('Ended');
    expect(row?.querySelector('time')?.getAttribute('datetime')).toBe(
      new Date(endTime).toISOString(),
    );
  });

  it('treats out-of-range timestamps as invalid without throwing', () => {
    const outOfRange = 9_000_000_000_000_000;
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[
              makeTask('bad-end', {
                status: 'completed',
                startTime: 1000,
                endTime: outOfRange,
              }),
              makeTask('bad-start', {
                status: 'running',
                startTime: outOfRange,
              }),
            ]}
            baseWorkspaceCwd="/work/qwen-code"
          />
        </I18nProvider>,
      );
    });
    const rowText = (label: string) =>
      Array.from(
        container.querySelectorAll('[data-testid="sub-session-fleet-row"]'),
      ).find((row) => row.textContent?.includes(label))?.textContent ?? '';
    expect(rowText('Slice bad-end')).toContain('Started');
    expect(rowText('Slice bad-end')).not.toContain('Ended');
    expect(rowText('Slice bad-start')).not.toContain('Invalid Date');
  });

  it('guards timestamp order, running end times, and non-positive starts', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[
              makeTask('inverted', {
                status: 'completed',
                startTime: 2000,
                endTime: 1000,
              }),
              makeTask('running-end', {
                status: 'running',
                startTime: 1000,
                endTime: 2000,
              }),
              makeTask('epoch', { status: 'running', startTime: 0 }),
              makeTask('negative', { status: 'running', startTime: -1000 }),
            ]}
            baseWorkspaceCwd="/work/qwen-code"
          />
        </I18nProvider>,
      );
    });
    const row = (label: string) =>
      Array.from(
        container.querySelectorAll('[data-testid="sub-session-fleet-row"]'),
      ).find((item) => item.textContent?.includes(label));
    expect(row('Slice inverted')?.textContent).toContain('Started');
    expect(row('Slice inverted')?.textContent).not.toContain('Ended');
    expect(
      row('Slice inverted')?.querySelector('time')?.getAttribute('datetime'),
    ).toBe(new Date(2000).toISOString());
    expect(row('Slice running-end')?.textContent).toContain('Started');
    expect(row('Slice running-end')?.textContent).not.toContain('Ended');
    for (const label of ['Slice epoch', 'Slice negative']) {
      expect(row(label)?.querySelector('time')).toBeNull();
      expect(row(label)?.textContent).not.toContain('Invalid Date');
    }
  });

  it('shows start time rather than ended for unknown and interrupted observations', () => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[
              makeTask('lost', {
                status: 'failed',
                lostContact: true,
                startTime: 1000,
                endTime: 2000,
              }),
              makeTask('interrupted', {
                status: 'interrupted',
                startTime: 1000,
                endTime: 2000,
              }),
              makeTask('failed', {
                status: 'failed',
                startTime: 1000,
                endTime: 2000,
              }),
              makeTask('done', {
                status: 'completed',
                startTime: 1000,
                endTime: 2000,
              }),
            ]}
            baseWorkspaceCwd="/work/qwen-code"
          />
        </I18nProvider>,
      );
    });
    const rows = Array.from(
      container.querySelectorAll('[data-testid="sub-session-fleet-row"]'),
    );
    for (const [label, status, timeLabel, timestamp] of [
      ['Slice lost', 'Status unknown', 'Started', 1000],
      ['Slice interrupted', 'Interrupted', 'Started', 1000],
      ['Slice failed', 'Failed', 'Ended', 2000],
      ['Slice done', 'Completed', 'Ended', 2000],
    ] as const) {
      const row = rows.find((item) => item.textContent?.includes(label));
      expect(row?.textContent).toContain(status);
      expect(row?.textContent).toContain(timeLabel);
      if (timeLabel === 'Started')
        expect(row?.textContent).not.toContain('Ended');
      expect(row?.querySelector('time')?.dateTime).toBe(
        new Date(timestamp).toISOString(),
      );
    }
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

  it('updates row status, progress, and acknowledged history when a failed sub-session recovers', () => {
    const failedAt = Date.parse('2027-01-02T02:26:06.000Z');
    const recoveredTask = makeTask('recovered-done', {
      sessionId: 'sess-recovered',
      label: 'Recovered Worker',
      status: 'failed',
      trackingStatus: 'no-progress',
      startTime: failedAt - 5_000,
      endTime: failedAt,
    });
    const resumedTask = makeTask('recovered-run', {
      sessionId: 'sess-resumed',
      label: 'Resumed Worker',
      status: 'failed',
      trackingStatus: 'no-progress',
      startTime: failedAt - 5_000,
      endTime: failedAt,
    });
    const waitingTask = makeTask('recovered-wait', {
      sessionId: 'sess-wait',
      label: 'Waiting Worker',
      status: 'failed',
      startTime: failedAt - 5_000,
      endTime: failedAt,
    });
    const catalogSummaries = new Map<string, DaemonSessionSummary>([
      [
        subSessionSummaryKey('sess-recovered', '/work/qwen-code'),
        {
          sessionId: 'sess-recovered',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 1_000).toISOString(),
          updatedAt: new Date(failedAt + 3_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-resumed', '/work/qwen-code'),
        {
          sessionId: 'sess-resumed',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: true,
          hasTurnError: false,
          recencyAt: new Date(failedAt + 4_000).toISOString(),
        },
      ],
      [
        subSessionSummaryKey('sess-wait', '/work/qwen-code'),
        {
          sessionId: 'sess-wait',
          workspaceCwd: '/work/qwen-code',
          hasActivePrompt: false,
          hasTurnError: false,
          isWaitingForPermission: true,
          recencyAt: new Date(failedAt + 5_000).toISOString(),
          updatedAt: new Date(failedAt + 5_000).toISOString(),
        },
      ],
    ]);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <SubSessionFleetPanel
            subSessions={[recoveredTask, resumedTask, waitingTask]}
            acknowledged={new Set([resumedTask])}
            baseWorkspaceCwd="/work/qwen-code"
            catalogSummaries={catalogSummaries}
            onOpenSubSession={vi.fn()}
            onCancelSubSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    // A previously acknowledged failure that resumed moves back into active rows.
    expect(container.querySelector('details')).toBeNull();
    const failedFilter = container.querySelector<HTMLButtonElement>(
      '[data-testid="sub-session-fleet-filter-failed"]',
    );
    expect(failedFilter?.textContent).toBe('Failed0');
    const statuses = Array.from(
      container.querySelectorAll<HTMLElement>('[data-status]'),
    ).map((el) => [
      el.getAttribute('data-status'),
      el.getAttribute('data-tracking-status'),
    ]);
    expect(statuses).toEqual([
      ['waiting', null],
      ['running', null],
      ['completed', null],
    ]);
    expect(container.textContent).toContain('Waiting Worker');
    expect(container.textContent).toContain('Waiting for approval');
    expect(container.textContent).toContain('Latest turn started');
    expect(container.textContent).toContain('Resumed Worker');
    expect(container.textContent).toContain('Recovered Worker');
    expect(container.textContent).not.toContain('no progress yet');
    const times = Array.from(container.querySelectorAll('time')).map((el) =>
      el.getAttribute('dateTime'),
    );
    expect(times).toEqual([
      new Date(failedAt + 5_000).toISOString(),
      new Date(failedAt + 4_000).toISOString(),
      new Date(failedAt + 3_000).toISOString(),
    ]);
  });
});
