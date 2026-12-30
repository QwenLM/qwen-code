// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import {
  GitHubPrTasksPanel,
  WorkspacePrTasks,
  type GitHubPrTasksPanelProps,
} from './GitHubPrTasksPanel';

afterEach(cleanup);

const review = {
  taskId: 'a',
  repository: 'acme/tools',
  prNumber: 42,
  headSha: 'a'.repeat(40),
  workspaceId: 'tools-ws',
  action: 'review',
  modelServiceId: 'flash-a',
  state: 'succeeded',
} as const;
const secondReview = {
  ...review,
  prNumber: 43,
  taskId: 'b',
  modelServiceId: 'flash-b',
  sessionId: 's2',
} as const;

function panel(
  loadReport: GitHubPrTasksPanelProps['loadReport'],
  tasks: GitHubPrTasksPanelProps['tasks'] = [review, secondReview],
  loadUsage: GitHubPrTasksPanelProps['loadUsage'] = vi.fn(),
) {
  return (
    <I18nProvider language="en">
      <GitHubPrTasksPanel
        tasks={tasks}
        loadReport={loadReport}
        loadUsage={loadUsage}
      />
    </I18nProvider>
  );
}

describe('GitHubPrTasksPanel', () => {
  it('discards late report and usage after the workspace changes with the same task ID', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const client = {
      getInboxPrTasks: vi.fn(async (workspaceId: string) => [
        { ...secondReview, workspaceId },
      ]),
      getInboxPrReport: vi.fn(async () => {
        await pending;
        return 'obsolete';
      }),
      getInboxPrUsage: vi.fn(async () => {
        await pending;
        throw new Error('obsolete');
      }),
    };
    const view = (workspaceId: string) => (
      <I18nProvider language="en">
        <WorkspacePrTasks
          client={client}
          workspaceId={workspaceId}
          revision={0}
        />
      </I18nProvider>
    );
    const { rerender } = render(view('old-ws'));
    fireEvent.click(await screen.findByText('View report'));
    fireEvent.click(screen.getByText('Token usage'));
    await waitFor(() =>
      expect(client.getInboxPrUsage).toHaveBeenCalledWith('old-ws', 'b'),
    );
    expect(client.getInboxPrReport).toHaveBeenCalledWith('old-ws', 'b');
    rerender(view('new-ws'));
    await screen.findByText('new-ws');
    await act(async () => {
      finish();
      await pending;
    });
    expect(screen.queryByText('obsolete')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('old-ws')).toBeNull();
  });
  it.each([
    ['token_budget_exceeded', 'Token budget reached'],
    ['request_budget_exceeded', 'Model request limit reached'],
    ['usage_unknown', 'Model usage could not be determined'],
    ['container_start_timeout', 'Container startup timed out'],
    ['model_unavailable', 'Selected model unavailable'],
    ['invalid_report', 'Report validation failed'],
  ] as const)('shows %s only on failed tasks', (failureCode, label) => {
    render(
      panel(vi.fn(), [
        { ...review, state: 'failed', failureCode },
        { ...secondReview, state: 'canceled', failureCode },
      ]),
    );
    expect(screen.getAllByText(label)).toHaveLength(1);
  });
  it('loads usage on demand for failed sessions without counting unknown as zero', async () => {
    const row = {
      inputTokens: 4,
      outputTokens: 0,
      cachedTokens: 2,
      totalTokens: 4,
    };
    const missing = {
      inputTokens: null,
      outputTokens: null,
      cachedTokens: null,
      totalTokens: null,
    };
    const load = vi.fn().mockResolvedValue({
      summary: { ...missing, requests: 2, unknownRequests: 1 },
      requests: [row, missing],
      maxRequests: 10,
      maxTokens: 500,
      elapsedMs: 1500,
    });
    const { rerender } = render(
      panel(vi.fn(), [{ ...secondReview, state: 'failed' }], load),
    );
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Token usage'));
    const table = await screen.findByRole('table');
    expect(load).toHaveBeenCalledWith('b');
    expect(table.textContent).toContain('Unknown');
    expect(within(table).getByText('0')).toBeTruthy();
    expect(table.textContent).toContain('50%');
    expect(screen.getByText('Requests: 2 / 10')).toBeTruthy();
    expect(screen.getByText('Time to last response: 1.5 s')).toBeTruthy();
    rerender(
      panel(
        vi.fn(),
        [{ ...secondReview, state: 'failed', sessionId: 'other' }],
        load,
      ),
    );
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('displays the task ledger and only offers reports for successes', () => {
    const load = vi.fn();
    const states = [
      'queued',
      'running',
      'cancel_requested',
      'succeeded',
      'failed',
      'blocked',
      'superseded',
      'canceled',
      'future',
    ];
    render(
      panel(
        load,
        states.map((state) => ({ ...review, taskId: state, state })),
      ),
    );
    const rows = screen.getAllByRole('listitem');
    expect(
      rows.map((row) => row.querySelector('[data-slot="badge"]')?.textContent),
    ).toEqual([
      'Queued',
      'Running',
      'Canceling',
      'Succeeded',
      'Failed',
      'Blocked',
      'Superseded',
      'Canceled',
      'future',
    ]);
    expect(rows[0].textContent).toContain('acme/tools #42');
    expect(rows[0].textContent).toContain('flash-a');
    expect(rows[0].textContent).toContain('tools-ws');
    expect(within(rows[0]).getByTitle(review.headSha).textContent).toContain(
      'aaaaaaaaaaaa',
    );
    expect(screen.getAllByRole('button')).toEqual([
      within(rows[3]).getByRole('button'),
    ]);
    expect(load).not.toHaveBeenCalled();
  });

  it('loads the selected task by ID and renders untrusted content literally', async () => {
    const text = '<img src=x>\n[click](https://example.org)';
    const load = vi.fn().mockResolvedValue(text);
    render(panel(load));
    const row = within(screen.getAllByRole('listitem')[1]);
    expect(row.getByText('review')).toBeTruthy();
    expect(row.getByText('flash-b')).toBeTruthy();
    fireEvent.click(row.getByRole('button', { name: 'View report' }));
    expect(load).toHaveBeenCalledExactlyOnceWith('b');
    const report = await row.findByText(/<img/);
    expect(report.textContent).toBe(text);
    expect(report.childElementCount).toBe(0);
    fireEvent.click(row.getByRole('button', { name: 'Hide report' }));
    expect(report.isConnected).toBe(false);
  });

  it('ignores late success and failure after switching A → B → A', async () => {
    let finish!: (text: string) => void;
    let fail!: () => void;
    const load = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<string>((_, reject) => {
          fail = reject;
        }),
      )
      .mockResolvedValueOnce('current');
    render(panel(load));
    const [a, b] = screen.getAllByRole('button');
    fireEvent.click(a);
    expect(screen.getByRole('status').textContent).toContain('Loading report');
    fireEvent.click(b);
    fireEvent.click(a);
    expect(await screen.findByText('current')).toBeTruthy();
    await act(async () => {
      finish('obsolete');
      fail();
    });
    expect(screen.getByText('current')).toBeTruthy();
    expect(screen.queryByText('obsolete')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('drops reports when a task disappears or its session changes', async () => {
    const load = vi.fn().mockResolvedValue('result');
    const { rerender } = render(panel(load, [secondReview]));
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('result')).toBeTruthy();
    rerender(panel(load, [{ ...secondReview, sessionId: 'other' }]));
    expect(screen.queryByText('result')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('result')).toBeTruthy();
    rerender(panel(load, []));
    expect(screen.getByText('No PR tasks yet.')).toBeTruthy();
    rerender(panel(load, [{ ...secondReview, sessionId: 'other' }]));
    expect(screen.queryByText('result')).toBeNull();
  });

  it('does not expose raw loader errors', async () => {
    render(
      panel(vi.fn().mockRejectedValue(new Error('private details')), [review]),
    );
    fireEvent.click(screen.getByRole('button'));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Could not load the report.',
    );
    expect(screen.queryByText(/private details/)).toBeNull();
  });
});
