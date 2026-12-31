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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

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

const usageRow = {
  inputTokens: 4,
  outputTokens: 0,
  cachedTokens: 2,
  totalTokens: 4,
};
const missingUsage = {
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  totalTokens: null,
};
const usageFixture = {
  summary: { ...missingUsage, requests: 2, unknownRequests: 1 },
  requests: [usageRow, missingUsage],
  maxRequests: 10,
  maxTokens: 500,
  elapsedMs: 1500,
};

function panel(
  loadReport: GitHubPrTasksPanelProps['loadReport'],
  tasks: GitHubPrTasksPanelProps['tasks'] = [review, secondReview],
  loadUsage: GitHubPrTasksPanelProps['loadUsage'] = vi.fn(),
  workspaceLabel?: string,
) {
  return (
    <I18nProvider language="en">
      <GitHubPrTasksPanel
        tasks={tasks}
        workspaceLabel={workspaceLabel}
        loadReport={loadReport}
        loadUsage={loadUsage}
      />
    </I18nProvider>
  );
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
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
          workspaceLabel="alpha"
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
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();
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
    const load = vi.fn().mockResolvedValue(usageFixture);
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
    expect(screen.getByText('Tokens: Unknown / 500')).toBeTruthy();
    expect(screen.getByText('Unknown: 1')).toBeTruthy();
    expect(screen.getByText('Time to last response: 1.5 s')).toBeTruthy();
    const sigma = screen.getByText('Σ').closest('tr')!;
    expect(
      within(sigma)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['Unknown', 'Unknown', 'Unknown', 'Unknown']);
    const region = screen.getByRole('region', { name: 'Token usage' });
    expect(region.getAttribute('tabindex')).toBe('0');
    rerender(
      panel(
        vi.fn(),
        [{ ...secondReview, state: 'failed', sessionId: 'other' }],
        load,
      ),
    );
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows localized loading, handles rejection, and ignores stale usage responses', async () => {
    let finishFirst!: (value: typeof usageFixture) => void;
    let finishSecond!: (value: typeof usageFixture) => void;
    const load = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<typeof usageFixture>((resolve) => {
          finishFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<typeof usageFixture>((resolve) => {
          finishSecond = resolve;
        }),
      )
      .mockRejectedValueOnce(new Error('failed'));
    render(panel(vi.fn(), [{ ...secondReview, state: 'failed' }], load));
    fireEvent.click(screen.getByText('Token usage'));
    const status = await screen.findByRole('status');
    expect(status.textContent).toBe('Loading usage…');
    expect(status.getAttribute('aria-busy')).toBe('true');
    fireEvent.click(screen.getByText('Token usage'));
    await waitFor(() => expect(screen.queryByRole('table')).toBeNull());
    fireEvent.click(screen.getByText('Token usage'));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await act(async () => {
      finishSecond({ ...usageFixture, maxTokens: 900 });
    });
    expect(screen.getByText('Tokens: Unknown / 900')).toBeTruthy();
    await act(async () => {
      finishFirst({ ...usageFixture, maxTokens: 111 });
    });
    expect(screen.getByText('Tokens: Unknown / 900')).toBeTruthy();
    expect(screen.queryByText('Tokens: Unknown / 111')).toBeNull();
    fireEvent.click(screen.getByText('Token usage'));
    fireEvent.click(screen.getByText('Token usage'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('Usage unavailable');
  });

  it('hides zero unknown count and formats zero-input cached rows without NaN', async () => {
    const load = vi.fn().mockResolvedValue({
      summary: {
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        requests: 1,
        unknownRequests: 0,
      },
      requests: [
        {
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
        },
      ],
    });
    render(panel(vi.fn(), [{ ...secondReview, state: 'failed' }], load));
    fireEvent.click(screen.getByText('Token usage'));
    const table = await screen.findByRole('table');
    expect(table.textContent).not.toContain('NaN');
    expect(screen.queryByText('Unknown: 0')).toBeNull();
    expect(screen.getByText('Time to last response: Unknown')).toBeTruthy();
    expect(screen.getByText('Requests: 1 / Unknown')).toBeTruthy();
    expect(screen.getByText('Tokens: 0 / Unknown')).toBeTruthy();
  });

  it('does not invent zero cached tokens when cached usage is unknown', async () => {
    const load = vi.fn().mockResolvedValue({
      summary: {
        inputTokens: 4,
        outputTokens: 0,
        cachedTokens: null,
        totalTokens: 4,
        requests: 1,
        unknownRequests: 0,
      },
      requests: [
        {
          inputTokens: 4,
          outputTokens: 0,
          cachedTokens: null,
          totalTokens: 4,
        },
      ],
      maxRequests: 10,
      maxTokens: 500,
      elapsedMs: 1000,
    });
    render(panel(vi.fn(), [{ ...secondReview, state: 'failed' }], load));
    fireEvent.click(screen.getByText('Token usage'));
    const table = await screen.findByRole('table');
    expect(table.textContent).not.toContain('(0%)');
    expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0);
  });

  it('renders localized token labels in zh-CN', async () => {
    const load = vi.fn().mockResolvedValue({
      summary: {
        inputTokens: 4,
        outputTokens: 0,
        cachedTokens: 2,
        totalTokens: 4,
        requests: 1,
        unknownRequests: 0,
      },
      requests: [usageRow],
      maxRequests: 10,
      maxTokens: 500,
      elapsedMs: 1500,
    });
    render(
      <I18nProvider language="zh-CN">
        <GitHubPrTasksPanel
          tasks={[{ ...secondReview, state: 'failed' }]}
          loadReport={vi.fn()}
          loadUsage={load}
        />
      </I18nProvider>,
    );
    fireEvent.click(screen.getByText('用量明细'));
    expect(await screen.findByRole('table')).toBeTruthy();
    expect(screen.getByText('Token: 4 / 500')).toBeTruthy();
    expect(screen.queryByText(/^Tokens:/)).toBeNull();
  });

  it('keeps open usage and its data across a task state transition', async () => {
    const load = vi.fn().mockResolvedValue(usageFixture);
    const task = { ...secondReview, state: 'running' } as const;
    const { rerender } = render(panel(vi.fn(), [task], load));
    fireEvent.click(screen.getByText('Token usage'));
    expect(await screen.findByRole('table')).toBeTruthy();
    rerender(panel(vi.fn(), [{ ...task, state: 'succeeded' }], load));
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByRole('table').textContent).toContain('50%');
  });

  it('keeps open report and usage across fresh task objects on poll', async () => {
    const loadReport = vi.fn().mockResolvedValue('result');
    const loadUsage = vi.fn().mockResolvedValue(usageFixture);
    const { rerender } = render(panel(loadReport, [secondReview], loadUsage));
    fireEvent.click(screen.getByRole('button', { name: 'View report' }));
    expect(await screen.findByText('result')).toBeTruthy();
    fireEvent.click(screen.getByText('Token usage'));
    expect(await screen.findByRole('table')).toBeTruthy();
    rerender(panel(loadReport, [{ ...secondReview }], loadUsage));
    expect(screen.getByText('result')).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(loadReport).toHaveBeenCalledTimes(1);
    expect(loadUsage).toHaveBeenCalledTimes(1);
  });

  it('displays the task ledger, variants, and only offers reports for successes', () => {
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
      rows.map((row) => [
        row.querySelector('[data-slot="badge"]')?.getAttribute('data-variant'),
        row.querySelector('[data-slot="badge"]')?.textContent,
      ]),
    ).toEqual([
      ['secondary', 'Queued'],
      ['secondary', 'Running'],
      ['secondary', 'Canceling'],
      ['secondary', 'future'],
      ['secondary', 'Canceled'],
      ['secondary', 'Superseded'],
      ['destructive', 'Blocked'],
      ['destructive', 'Failed'],
      ['secondary', 'Succeeded'],
    ]);
    expect(rows[0].textContent).toContain('acme/tools #42');
    expect(rows[0].textContent).toContain('flash-a');
    expect(rows[0].textContent).toContain('tools-ws');
    expect(within(rows[0]).getByTitle(review.headSha).textContent).toContain(
      'aaaaaaaaaaaa',
    );
    const succeeded = rows.find((row) =>
      row.textContent?.includes('Succeeded'),
    )!;
    expect(screen.getAllByRole('button')).toEqual([
      within(succeeded).getByRole('button'),
    ]);
    expect(screen.queryByText('Token usage')).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it('loads the selected task by ID and renders untrusted content literally', async () => {
    const text = '<img src=x>\n[click](https://example.org)';
    const load = vi.fn().mockResolvedValue(text);
    render(panel(load, [secondReview]));
    const row = within(screen.getAllByRole('listitem')[0]);
    expect(row.getByText('review')).toBeTruthy();
    expect(row.getByText('flash-b')).toBeTruthy();
    const toggle = row.getByRole('button', { name: 'View report' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(load).toHaveBeenCalledExactlyOnceWith('b');
    const report = await row.findByText(/<img/);
    expect(report.textContent).toBe(text);
    expect(report.childElementCount).toBe(0);
    expect(report.getAttribute('tabindex')).toBe('0');
    expect(report.getAttribute('role')).toBe('region');
    expect(report.getAttribute('aria-label')).toBe('PR review report');
    const hide = row.getByRole('button', { name: 'Hide report' });
    expect(hide.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(hide);
    expect(
      row
        .getByRole('button', { name: 'View report' })
        .getAttribute('aria-expanded'),
    ).toBe('false');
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

  it('clears reports on success-to-failed and reloads after returning to success', async () => {
    const load = vi.fn().mockResolvedValue('result');
    const { rerender } = render(panel(load, [secondReview]));
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('result')).toBeTruthy();
    rerender(panel(load, [{ ...secondReview, state: 'failed' }]));
    expect(screen.queryByText('result')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    rerender(panel(load, [{ ...secondReview, state: 'succeeded' }]));
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('result')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('drops report and usage when headSha or workspaceId changes', async () => {
    const loadReport = vi.fn().mockResolvedValue('result');
    const loadUsage = vi.fn().mockResolvedValue(usageFixture);
    const { rerender } = render(panel(loadReport, [secondReview], loadUsage));
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('result')).toBeTruthy();
    fireEvent.click(screen.getByText('Token usage'));
    expect(await screen.findByRole('table')).toBeTruthy();
    rerender(
      panel(
        loadReport,
        [{ ...secondReview, headSha: 'b'.repeat(40) }],
        loadUsage,
      ),
    );
    expect(screen.queryByText('result')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('result')).toBeTruthy();
    fireEvent.click(screen.getByText('Token usage'));
    expect(await screen.findByRole('table')).toBeTruthy();
    rerender(
      panel(
        loadReport,
        [{ ...secondReview, workspaceId: 'other-ws' }],
        loadUsage,
      ),
    );
    expect(screen.queryByText('result')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('bounds task history to active plus recent terminal tasks newest-first', () => {
    const active = {
      ...review,
      taskId: 'active',
      prNumber: 999,
      state: 'queued',
    };
    const terminal = Array.from({ length: 25 }, (_, index) => ({
      ...review,
      taskId: `t-${index + 1}`,
      prNumber: index + 1,
      state: 'succeeded',
    }));
    render(panel(vi.fn(), [active, ...terminal]));
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(21);
    expect(rows[0].textContent).toContain('#999');
    expect(rows[1].textContent).toContain('#25');
    expect(rows[20].textContent).toContain('#6');
    expect(screen.getAllByRole('button')).toHaveLength(20);
  });

  it('bounds queued active tasks too', () => {
    const active = Array.from({ length: 25 }, (_, index) => ({
      ...review,
      taskId: `q-${index + 1}`,
      prNumber: index + 1000,
      state: 'queued',
    }));
    render(panel(vi.fn(), [...active, { ...review, prNumber: 1 }]));
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(21);
    expect(rows[0].textContent).toContain('#1000');
    expect(rows[19].textContent).toContain('#1019');
    expect(rows[20].textContent).toContain('#1');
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

describe('WorkspacePrTasks', () => {
  function view(
    client: {
      getInboxPrTasks: ReturnType<typeof vi.fn>;
      getInboxPrReport: ReturnType<typeof vi.fn>;
      getInboxPrUsage: ReturnType<typeof vi.fn>;
    },
    workspaceId = 'tools-ws',
    revision = 0,
  ) {
    return (
      <I18nProvider language="en">
        <WorkspacePrTasks
          client={client as never}
          workspaceId={workspaceId}
          revision={revision}
        />
      </I18nProvider>
    );
  }

  it('returns null for an empty list and updates on non-empty transitions', async () => {
    const client = {
      getInboxPrTasks: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([secondReview])
        .mockResolvedValueOnce([]),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    const { rerender } = render(view(client));
    await flush();
    expect(screen.queryByRole('heading')).toBeNull();
    rerender(view(client, 'tools-ws', 1));
    expect(await screen.findByText('acme/tools #43')).toBeTruthy();
    rerender(view(client, 'tools-ws', 2));
    await flush();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(3);
  });

  it('hides superseded client tasks until the new client resolves', async () => {
    let finishB!: (tasks: GitHubPrTasksPanelProps['tasks']) => void;
    const clientA = {
      getInboxPrTasks: vi.fn().mockResolvedValue([secondReview]),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    const clientB = {
      getInboxPrTasks: vi.fn(
        () =>
          new Promise<GitHubPrTasksPanelProps['tasks']>((resolve) => {
            finishB = resolve;
          }),
      ),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    const { rerender } = render(view(clientA));
    expect(await screen.findByText('acme/tools #43')).toBeTruthy();
    rerender(view(clientB));
    expect(screen.queryByText('acme/tools #43')).toBeNull();
    await act(async () => {
      finishB([review]);
    });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
  });

  it('polls every 30s, refetches on revision, and aborts on cleanup', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const client = {
      getInboxPrTasks: vi.fn(
        async (_workspaceId: string, signal: AbortSignal) => {
          signals.push(signal);
          return [secondReview];
        },
      ),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    const { rerender, unmount } = render(view(client));
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]!.aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(2);
    rerender(view(client, 'tools-ws', 1));
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(3);
    expect(signals[0]!.aborted).toBe(true);
    expect(signals.at(-1)!.aborted).toBe(false);
    unmount();
    expect(signals.at(-1)!.aborted).toBe(true);
  });

  it('ignores a stale response after revision change and stops polling after unmount', async () => {
    vi.useFakeTimers();
    let finishFirst!: (tasks: GitHubPrTasksPanelProps['tasks']) => void;
    const client = {
      getInboxPrTasks: vi
        .fn()
        .mockReturnValueOnce(
          new Promise<GitHubPrTasksPanelProps['tasks']>((resolve) => {
            finishFirst = resolve;
          }),
        )
        .mockResolvedValue([review]),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    const { rerender, unmount } = render(view(client, 'tools-ws', 0));
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(1);
    rerender(view(client, 'tools-ws', 1));
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(2);
    expect(screen.getByText('acme/tools #42')).toBeTruthy();
    await act(async () => {
      finishFirst([]);
    });
    await flush();
    expect(screen.getByText('acme/tools #42')).toBeTruthy();
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(2);
  });

  it('arms the next poll only after the in-flight request settles', async () => {
    vi.useFakeTimers();
    let finish!: (tasks: GitHubPrTasksPanelProps['tasks']) => void;
    const client = {
      getInboxPrTasks: vi
        .fn()
        .mockReturnValueOnce(
          new Promise<GitHubPrTasksPanelProps['tasks']>((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValue([review]),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    render(view(client));
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish([secondReview]);
    });
    await flush();
    expect(screen.getByText('acme/tools #43')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    await flush();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(2);
  });

  it('keeps tasks across a failed poll and recovers on a later poll', async () => {
    vi.useFakeTimers();
    const client = {
      getInboxPrTasks: vi
        .fn()
        .mockRejectedValueOnce(new Error('poll failed'))
        .mockResolvedValueOnce([secondReview])
        .mockRejectedValueOnce(new Error('poll failed'))
        .mockResolvedValueOnce([review]),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    render(view(client));
    await flush();
    expect(screen.queryByText('acme/tools #43')).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    await flush();
    expect(screen.getByText('acme/tools #43')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    await flush();
    expect(screen.getByText('acme/tools #43')).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    await flush();
    expect(screen.getByText('acme/tools #42')).toBeTruthy();
    expect(screen.queryByText('acme/tools #43')).toBeNull();
    expect(client.getInboxPrTasks).toHaveBeenCalledTimes(4);
  });

  it('hides the previous workspace rows until the new workspace resolves', async () => {
    let finishNew!: (tasks: GitHubPrTasksPanelProps['tasks']) => void;
    const client = {
      getInboxPrTasks: vi.fn((workspaceId: string) =>
        workspaceId === 'old-ws'
          ? Promise.resolve([{ ...secondReview, workspaceId: 'old-ws' }])
          : new Promise<GitHubPrTasksPanelProps['tasks']>((resolve) => {
              finishNew = resolve;
            }),
      ),
      getInboxPrReport: vi.fn(),
      getInboxPrUsage: vi.fn(),
    };
    const { rerender } = render(view(client, 'old-ws'));
    expect(await screen.findByText('old-ws')).toBeTruthy();
    rerender(view(client, 'new-ws'));
    expect(screen.queryByText('old-ws')).toBeNull();
    await act(async () => {
      finishNew([{ ...secondReview, workspaceId: 'new-ws', prNumber: 44 }]);
    });
    expect(await screen.findByText('new-ws')).toBeTruthy();
    expect(screen.getByText('acme/tools #44')).toBeTruthy();
  });
});
