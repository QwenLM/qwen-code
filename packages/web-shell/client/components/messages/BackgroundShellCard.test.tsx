// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionShellTaskStatus } from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../../adapters/types';
import { I18nProvider } from '../../i18n';
import { ShellDetailsProvider } from '../../shellDetailsContext';
import { TranscriptRenderModeProvider } from '../../transcriptRenderMode';
import {
  BackgroundShellCard,
  BackgroundShellSummaryBadge,
  filterBackgroundShellOutput,
} from './BackgroundShellCard';
import { parseBackgroundShellMeta } from './backgroundShellMeta';
import {
  BackgroundShellCard as StubBackgroundShellCard,
  BackgroundShellSummaryBadge as StubBackgroundShellSummaryBadge,
} from './BackgroundShellCard.transcript-stub';
import { ToolGroup } from './ToolGroup';

const CLI_BOILERPLATE_OUTPUT = [
  'Background shell started.',
  'id: bg_watch01',
  'pid: 98765',
  'output file: /tmp/qwen-shell-bg_watch01.log',
  'status file: /tmp/qwen-shell-bg_watch01.status',
  'To check whether this process is still running, Read the status file (status: running|completed|failed|cancelled). Do NOT infer liveness from the output file: programs often block-buffer stdout when not attached to a TTY, so an empty output file is normal while the process is alive (for live output, re-run with e.g. `python -u` or `stdbuf -oL`).',
  'To inspect: /tasks (text) or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter — detail view + live updates). Read the output file directly to view the captured output.',
].join('\n');

function makeBgShellTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'call-bg-shell-1',
    toolName: 'run_shell_command',
    title: 'Watch PR #20346',
    status: 'completed',
    args: {
      command:
        'export PATH="/opt/node/bin:$PATH" && node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
      description: 'Watch PR #20346 CI',
      is_background: true,
    },
    rawOutput: CLI_BOILERPLATE_OUTPUT,
    ...overrides,
  };
}

function makeLiveShellTask(
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  return {
    kind: 'shell',
    id: 'bg_watch01',
    label: 'gh-pr-watch',
    description: 'Watch PR #20346 CI',
    command: 'node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
    cwd: '/tmp/repo',
    status: 'running',
    startTime: 10_000,
    runtimeMs: 9_660_000,
    pid: 98765,
    outputFile: '/tmp/qwen-shell-bg_watch01.log',
    ...overrides,
  };
}

describe('BackgroundShellCard & ToolGroup integration', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  it('extracts id, pid, output file and strips CLI TUI boilerplate instructions', () => {
    const tool = makeBgShellTool();
    expect(parseBackgroundShellMeta(tool)).toEqual({
      taskId: 'bg_watch01',
      pid: '98765',
      outputFile: '/tmp/qwen-shell-bg_watch01.log',
    });
    expect(
      filterBackgroundShellOutput(String(tool.rawOutput), 'bg_watch01'),
    ).toBe('');
  });

  it('strips notification and headless guidance but keeps real output', () => {
    const header = CLI_BOILERPLATE_OUTPUT.split('\n').slice(0, 5);
    const status =
      'The status file reports running|completed|failed|cancelled. Do NOT infer liveness from the output file: programs often block-buffer stdout, so an empty file is normal (for live output, use `python -u` or `stdbuf -oL`).';
    const notice =
      'A <task-notification> for bg_watch01 will arrive automatically on exit. Do not sleep or poll.';
    const next =
      'If you have no independent work left, tell the user what is running and end your turn.';
    const oneShotNext = 'If you have no independent work left, end your turn.';
    const oneShot =
      'This run cannot leave the command running: after your final answer it waits up to 10 minutes for the command, then stops it. If the command does not exit on its own, such as a server or watcher, stop it before your final answer.';
    const structured =
      'This run cannot leave the command running: your `structured_output` call ends the run and stops the command. If the command has to finish, do not make that call yet: end your turn, wait for the notice, and make the call then.';
    const stop =
      "To stop the now-background process: `task_stop({ task_id: 'bg_watch01' })`.";
    const inspect =
      'To inspect: read the output file after completion or on request.';
    const dialog =
      'To inspect: /tasks or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter).';
    const headless =
      'Do not sleep or poll for bg_watch01. Check the status file when needed.';
    const goal =
      'If nothing else can progress until this command exits, end this turn by calling update_goal with status="waiting", task_id="bg_watch01" and a reason. A plain reply triggers another Goal turn. After notification, read the terminal status file once to verify the exit. Do not wait for persistent servers or watchers.';
    for (const guidance of [
      [inspect, notice, next],
      [inspect, notice, oneShotNext, oneShot],
      [inspect, notice, oneShotNext, structured],
      [dialog, notice, goal],
      [inspect, headless],
      [
        inspect,
        headless,
        'This run cannot leave the command running: your `structured_output` call ends the run and stops the command. If the command has to finish, confirm its exit in the status file before making that call.',
      ],
    ]) {
      const rawOutput = [...header, status, ...guidance, stop].join('\n');
      expect(parseBackgroundShellMeta(makeBgShellTool({ rawOutput }))).toEqual(
        parseBackgroundShellMeta(makeBgShellTool()),
      );
      expect(filterBackgroundShellOutput(rawOutput, 'bg_watch01')).toBe('');
    }
    const real = `log: ${notice}\n${notice} extra\n  built`;
    expect(
      filterBackgroundShellOutput(`${notice}\n${next}\n${real}`, 'bg_watch01'),
    ).toBe(real);
  });

  it('hides bare producer banner strings without rendering a pre note', () => {
    const startedTool = makeBgShellTool({
      rawOutput: 'Background shell bg_watch01 started (pid 98765).',
    });
    const promotedTool = makeBgShellTool({
      rawOutput: 'Promoted to background: bg_watch01',
    });
    const startedMeta = parseBackgroundShellMeta(startedTool);
    const promotedMeta = parseBackgroundShellMeta(promotedTool);
    expect(
      filterBackgroundShellOutput(String(startedTool.rawOutput), 'bg_watch01'),
    ).toBe('');
    expect(startedMeta?.pid).toBe('98765');
    expect(
      filterBackgroundShellOutput(String(promotedTool.rawOutput), 'bg_watch01'),
    ).toBe('');
    expect(promotedMeta?.taskId).toBe('bg_watch01');

    // Genuine output lines that merely look like metadata are preserved.
    const rawOutputProbe =
      'Background shell bg_watch01 started (pid 98765).\npid: 4242\noutput file: ./build.log\nzip done';
    expect(filterBackgroundShellOutput(rawOutputProbe, 'bg_watch01')).toBe(
      'pid: 4242\noutput file: ./build.log\nzip done',
    );
    expect(
      filterBackgroundShellOutput(
        'pid: 4242\noutput file: ./build.log\nzip done',
        'bg_watch01',
      ),
    ).toBe('pid: 4242\noutput file: ./build.log\nzip done');

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    for (const tool of [startedTool, promotedTool]) {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <BackgroundShellCard tool={tool} />
          </I18nProvider>,
        );
      });
      expect(container.querySelector('pre')).toBeNull();
    }
  });

  it('preserves genuine output indentation, blank lines, and mid-line CLI-like text while stripping only exact noise lines', () => {
    const raw = [
      'Background shell bg_watch01 started (pid 98765).',
      'Status: 200 OK',
      'To check the dashboard, open http://localhost:3000',
      'status file: ./app.status',
      'src/legacy.ts:12: // focus the footer Background tasks pill, then Enter',
      'docs/keys.md:9: ↓ + Enter opens the footer pill',
      ' src/',
      '  a.ts',
      '',
      ' done',
    ].join('\n');
    expect(filterBackgroundShellOutput(raw, 'bg_watch01')).toBe(
      [
        'Status: 200 OK',
        'To check the dashboard, open http://localhost:3000',
        'status file: ./app.status',
        'src/legacy.ts:12: // focus the footer Background tasks pill, then Enter',
        'docs/keys.md:9: ↓ + Enter opens the footer pill',
        ' src/',
        '  a.ts',
        '',
        ' done',
      ].join('\n'),
    );
    expect(
      filterBackgroundShellOutput('Status: running. PID: 98765.', 'bg_watch01'),
    ).toBe('');
    expect(
      filterBackgroundShellOutput('Background tasks pill', 'bg_watch01'),
    ).toBe('');
    expect(filterBackgroundShellOutput('↓ +', 'bg_watch01')).toBe('');
    expect(
      filterBackgroundShellOutput(
        'Promoted to background: bg_watch01',
        'bg_watch01',
      ),
    ).toBe('');
    expect(
      filterBackgroundShellOutput(
        'promoted to background: bg_watch02',
        'bg_watch01',
      ),
    ).toBe('');
    expect(
      filterBackgroundShellOutput(
        'Promoted to background: feature enabled',
        'bg_watch01',
      ),
    ).toBe('Promoted to background: feature enabled');
    expect(
      filterBackgroundShellOutput(
        'Promoted to background: bg_watch01 extra words',
        'bg_watch01',
      ),
    ).toBe('Promoted to background: bg_watch01 extra words');
    expect(
      filterBackgroundShellOutput(
        [
          'Background shell started.',
          'id: bg_watch01',
          'pid: 98765',
          'output file: /tmp/x.log',
          'Promoted to background: feature enabled',
          'real output line',
        ].join('\n'),
        'bg_watch01',
      ),
    ).toBe(
      [
        'id: bg_watch01',
        'pid: 98765',
        'output file: /tmp/x.log',
        'Promoted to background: feature enabled',
        'real output line',
      ].join('\n'),
    );
    expect(
      filterBackgroundShellOutput(
        'Process has already exited cleanly',
        'bg_watch01',
      ),
    ).toBe('Process has already exited cleanly');
    expect(
      filterBackgroundShellOutput(
        'Process has already exited; no `task_stop` needed (the entry is observable in `/tasks` for inspection).',
        'bg_watch01',
      ),
    ).toBe('');
    expect(
      filterBackgroundShellOutput(
        'To inspect: `/tasks` (text), the Background tasks dialog (↓ + Enter on the footer pill), or `Read` the output file directly.',
        'bg_watch01',
      ),
    ).toBe('');
    expect(
      filterBackgroundShellOutput(
        "To stop the now-background process: `task_stop({ task_id: 'bg_watch01' })`.",
        'bg_watch01',
      ),
    ).toBe('');
    expect(
      filterBackgroundShellOutput(
        'Status: running. PID: (unknown).',
        'bg_watch01',
      ),
    ).toBe('');
    expect(
      filterBackgroundShellOutput(
        'log: please To inspect: /tasks later',
        'bg_watch01',
      ),
    ).toBe('log: please To inspect: /tasks later');
    expect(
      filterBackgroundShellOutput('To inspect: /tasks now', 'bg_watch01'),
    ).toBe('To inspect: /tasks now');
    expect(
      filterBackgroundShellOutput(
        'Status: running. PID: 42 is our worker',
        'bg_watch01',
      ),
    ).toBe('Status: running. PID: 42 is our worker');
  });

  it('preserves genuine output lines that only resemble envelope banners or snapshot metadata', () => {
    expect(
      filterBackgroundShellOutput(
        'Background shell started with warnings: disk low\nreal output',
        'bg_watch01',
      ),
    ).toBe('Background shell started with warnings: disk low\nreal output');
    expect(
      filterBackgroundShellOutput(
        'Background shell started with warnings: disk low',
        'bg_watch01',
      ),
    ).toBe('Background shell started with warnings: disk low');
    expect(
      filterBackgroundShellOutput(
        'Background shell bg_watch01 started (pid 98765). extra\nreal',
        'bg_watch01',
      ),
    ).toBe('Background shell bg_watch01 started (pid 98765). extra\nreal');
    expect(
      filterBackgroundShellOutput('Output snapshot counts: 4', 'bg_watch01'),
    ).toBe('Output snapshot counts: 4');
  });

  it('keeps foreign id lines in envelope-only payloads and linearizes long output-file lines', () => {
    expect(
      filterBackgroundShellOutput(
        [
          'Background shell started.',
          'id: bg_other',
          'pid: 98765',
          'output file: /tmp/qwen-shell-bg_watch01.log',
        ].join('\n'),
        'bg_watch01',
      ),
    ).toBe('id: bg_other');
    const longLine = `output file: a${' '.repeat(100_000)}b`;
    expect(
      filterBackgroundShellOutput(`${longLine}\nreal log`, 'bg_watch01'),
    ).toBe(`${longLine}\nreal log`);
  });

  it('escapes control characters and bidi overrides in rendered background output, summary, and file metadata', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const rawOutput = [
      'Background shell started.',
      'id: bg_watch01',
      'pid: 98765',
      'output file: /tmp/evil\u202egnp.exe',
      'progress 10%\rprogress 20%',
      '\x1b[31mred\x1b[0m',
      'archive \u202egnp.exe',
    ].join('\n');
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <BackgroundShellCard
            tool={makeBgShellTool({
              args: {
                command: 'node \u202escript.js',
                description: 'Watch \x1b[31mCI\x1b[0m',
                is_background: true,
              },
              rawOutput,
            })}
          />
        </I18nProvider>,
      );
    });
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toContain('progress 10%\\rprogress 20%');
    expect(pre?.textContent).toContain('\\u001b[31mred\\u001b[0m');
    expect(pre?.textContent).toContain('archive \\u202egnp.exe');
    expect(pre?.textContent).not.toContain('\x1b');
    expect(pre?.textContent).not.toContain('\u202e');
    expect(pre?.textContent).not.toContain('\r');
    expect(container.textContent).toContain('Watch \\u001b[31mCI\\u001b[0m');
    expect(container.textContent).toContain('/tmp/evil\\u202egnp.exe');
    expect(container.textContent).not.toContain('\u202e');
  });

  it('renders live pid and output file over parsed metadata', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const liveTask = makeLiveShellTask({
      pid: 55555,
      outputFile: '/tmp/live-shell.log',
    });
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShellDetailsProvider
            onOpen={vi.fn().mockResolvedValue(true)}
            getTask={() => liveTask}
          >
            <BackgroundShellCard tool={makeBgShellTool()} />
          </ShellDetailsProvider>
        </I18nProvider>,
      );
    });
    expect(container.textContent).toContain('55555');
    expect(container.textContent).toContain('/tmp/live-shell.log');
  });

  it('renders live running elapsed time, updates on timer ticks, hides CLI boilerplate, and opens ShellTaskDetail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000 + 2 * 3_600_000 + 41 * 60_000);
    const liveTask = makeLiveShellTask();
    const onOpen = vi.fn().mockResolvedValue(true);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShellDetailsProvider
            onOpen={onOpen}
            getTask={(id) => (id === liveTask.id ? liveTask : undefined)}
          >
            <ToolGroup tools={[makeBgShellTool()]} />
          </ShellDetailsProvider>
        </I18nProvider>,
      );
    });

    // Summary row immediately shows live status without expanding.
    const summaryBadge = container.querySelector(
      '[data-testid="bg-shell-summary-badge"]',
    );
    expect(summaryBadge?.textContent).toContain('Running');
    expect(summaryBadge?.textContent).toContain('2h 41m');

    // Expand tool group to inspect BackgroundShellCard.
    const summaryButton = container.querySelector(
      'button',
    ) as HTMLButtonElement;
    act(() => summaryButton.click());

    const card = container.querySelector('[data-testid="bg-shell-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('Watch PR #20346 CI');
    expect(card?.textContent).toContain('bg_watch01');
    expect(card?.textContent).toContain('98765');
    expect(card?.textContent).toContain('/tmp/qwen-shell-bg_watch01.log');
    expect(card?.textContent).not.toContain('focus the footer');
    expect(card?.textContent).not.toContain('/tasks (text)');

    // Advance one minute and verify ticking runtime updates.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent,
    ).toContain('2h 42m');

    // Click direct button to open ShellTaskDetail.
    const openBtn = container.querySelector(
      '[data-testid="bg-shell-open-details"]',
    ) as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await Promise.resolve();
    });
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 'bg_watch01' }),
    );
  });

  it('keeps the button in opening state when a superseded open request finishes before the newer request', async () => {
    let resolveFirst!: (opened: boolean) => void;
    let resolveSecond!: (opened: boolean) => void;
    const onOpen = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const tool = makeBgShellTool();
    const renderTask = (task: DaemonSessionShellTaskStatus) => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <ShellDetailsProvider onOpen={onOpen} getTask={() => task}>
              <BackgroundShellCard tool={tool} />
            </ShellDetailsProvider>
          </I18nProvider>,
        );
      });
    };
    renderTask(makeLiveShellTask({ status: 'running' }));
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="bg-shell-open-details"]',
        )!
        .click();
    });
    renderTask(makeLiveShellTask({ status: 'completed', exitCode: 0 }));
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="bg-shell-open-details"]',
        )!
        .click();
    });
    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="bg-shell-open-details"]',
    )!;
    expect(openBtn.disabled).toBe(true);
    await act(async () => {
      resolveFirst(true);
      await Promise.resolve();
    });
    expect(openBtn.disabled).toBe(true);
    await act(async () => {
      resolveSecond(true);
      await Promise.resolve();
    });
    expect(openBtn.disabled).toBe(false);
  });

  it('renders completed exit code, failed, cancelled, and graceful unknown fallback states', async () => {
    const onOpen = vi.fn().mockResolvedValue(false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderWithTask = (
      task: DaemonSessionShellTaskStatus | undefined,
      language: 'en' | 'zh-CN' = 'en',
    ) => {
      act(() => {
        root!.render(
          <I18nProvider language={language}>
            <ShellDetailsProvider
              onOpen={onOpen}
              getTask={(id) => (task && id === task.id ? task : undefined)}
            >
              <BackgroundShellCard tool={makeBgShellTool()} />
            </ShellDetailsProvider>
          </I18nProvider>,
        );
      });
    };

    renderWithTask(
      makeLiveShellTask({
        status: 'completed',
        exitCode: 0,
        runtimeMs: 65_000,
      }),
    );
    expect(
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent,
    ).toContain('Completed · exit 0');

    renderWithTask(
      makeLiveShellTask({ status: 'failed', exitCode: 2, runtimeMs: 4_000 }),
    );
    expect(
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent,
    ).toContain('Failed · exit 2');

    renderWithTask(
      makeLiveShellTask({ status: 'cancelled', runtimeMs: 3_000 }),
    );
    expect(
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent,
    ).toContain('Stopped');

    // Unavailable snapshot degrades gracefully without falsely claiming running.
    renderWithTask(undefined);
    const fallbackText =
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent ?? '';
    expect(fallbackText).toBe('Background shell · bg_watch01');
    expect(fallbackText).not.toContain('Running');

    // Non-English zh-CN rendering uses localized copy.
    renderWithTask(undefined, 'zh-CN');
    expect(
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent,
    ).toBe('后台 Shell · bg_watch01');
    expect(
      container.querySelector('[data-testid="bg-shell-open-details"]')
        ?.textContent,
    ).toContain('查看输出与控制');

    // When onOpen returns false, show unavailable feedback.
    const openBtn = container.querySelector(
      '[data-testid="bg-shell-open-details"]',
    ) as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="bg-shell-unavailable"]')
        ?.textContent,
    ).toBe('实时 Shell 详情不可用');
  });

  it('degrades cleanly to plain-text metadata in documentMode and transcript-stub', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="document">
            <BackgroundShellCard tool={makeBgShellTool()} />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });

    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('Shell · bg_watch01 · PID 98765');
    expect(container.textContent).toContain('/tmp/qwen-shell-bg_watch01.log');
    expect(container.textContent).not.toContain('focus the footer');

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShellDetailsProvider
            onOpen={vi.fn().mockResolvedValue(true)}
            getTask={() => makeLiveShellTask()}
          >
            <TranscriptRenderModeProvider value="document">
              <BackgroundShellCard tool={makeBgShellTool()} />
            </TranscriptRenderModeProvider>
          </ShellDetailsProvider>
        </I18nProvider>,
      );
    });
    expect(container.querySelector('button')).toBeNull();
    expect(
      container
        .querySelector('[data-testid="bg-shell-card"]')
        ?.getAttribute('data-bg-shell-mode'),
    ).toBe('document');
    expect(container.textContent).toContain('Shell · bg_watch01 · PID 98765');

    // A read-only shell details context (live tasks, canOpen=false) keeps live
    // status without rendering a dead Open details button.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShellDetailsProvider
            onOpen={vi.fn().mockResolvedValue(false)}
            getTask={() => makeLiveShellTask()}
            canOpen={false}
          >
            <BackgroundShellCard tool={makeBgShellTool()} />
          </ShellDetailsProvider>
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="bg-shell-status-badge"]')
        ?.textContent,
    ).toContain('Running');
    expect(
      container.querySelector('[data-testid="bg-shell-open-details"]'),
    ).toBeNull();

    // Verify transcript stub renders lightweight static output without boilerplate.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StubBackgroundShellSummaryBadge tool={makeBgShellTool()} />
          <StubBackgroundShellCard tool={makeBgShellTool()} />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('button')).toBeNull();
    expect(container.textContent).toBe('Shell · bg_watch01Shell · bg_watch01');
    expect(container.textContent).not.toContain(
      '/tmp/qwen-shell-bg_watch01.log',
    );
    expect(container.textContent).not.toContain('/tasks');
  });

  it('renders exactly one background-shell badge for a single tool group with thoughts and in document mode', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const bgTool = makeBgShellTool();
    const renderWithMode = (
      thoughts:
        | { id?: string; content: string; isStreaming?: boolean }[]
        | undefined,
      mode: 'interactive' | 'document',
    ) => {
      act(() => {
        root!.render(
          <I18nProvider language="en">
            <TranscriptRenderModeProvider value={mode}>
              <ToolGroup
                key={`${mode}-${thoughts ? 'thoughts' : 'no-thoughts'}`}
                tools={[bgTool]}
                thoughts={thoughts}
              />
            </TranscriptRenderModeProvider>
          </I18nProvider>,
        );
      });
    };

    renderWithMode(undefined, 'interactive');
    const summaryButton = container.querySelector(
      'button[class*="chatSummary"]',
    ) as HTMLButtonElement;
    act(() => summaryButton.click());
    expect(
      container.querySelectorAll('[data-testid="bg-shell-summary-badge"]'),
    ).toHaveLength(1);

    renderWithMode([{ id: 't-1', content: 'planning' }], 'interactive');
    const thoughtsButton = container.querySelector(
      'button[class*="chatSummary"]',
    ) as HTMLButtonElement;
    act(() => thoughtsButton.click());
    expect(
      container.querySelectorAll('[data-testid="bg-shell-summary-badge"]'),
    ).toHaveLength(1);

    renderWithMode(undefined, 'document');
    expect(
      container.querySelectorAll('[data-testid="bg-shell-summary-badge"]'),
    ).toHaveLength(1);
    expect(container.textContent).toContain('Shell · bg_watch01');

    renderWithMode([{ id: 't-1', content: 'planning' }], 'document');
    expect(
      container.querySelectorAll('[data-testid="bg-shell-summary-badge"]'),
    ).toHaveLength(1);
  });

  it('shows the badge on a collapsed single-tool group with folded thoughts', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <ShellDetailsProvider
            onOpen={vi.fn().mockResolvedValue(true)}
            getTask={() => makeLiveShellTask()}
          >
            <ToolGroup
              tools={[makeBgShellTool()]}
              thoughts={[{ id: 't-1', content: 'planning' }]}
            />
          </ShellDetailsProvider>
        </I18nProvider>,
      );
    });
    expect(
      container.querySelectorAll('[data-testid="bg-shell-summary-badge"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="bg-shell-summary-badge"]')
        ?.textContent,
    ).toContain('Running');

    const summaryButton = container.querySelector(
      'button[class*="chatSummary"]',
    ) as HTMLButtonElement;
    act(() => summaryButton.click());
    expect(
      container.querySelectorAll('[data-testid="bg-shell-summary-badge"]'),
    ).toHaveLength(1);
  });

  it('keeps the summary badge on its plain document label in document mode', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value="document">
            <BackgroundShellSummaryBadge tool={makeBgShellTool()} />
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
    });
    expect(container.textContent).toBe('Shell · bg_watch01');
  });

  it('renders the plain-text shell badge in the transcript stub', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StubBackgroundShellSummaryBadge tool={makeBgShellTool()} />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toBe('Shell · bg_watch01');

    // The transcript stub stays budget-small: it renders only the task-id
    // summary for banner, legacy-envelope, and promoted raw outputs without
    // interactive controls or CLI boilerplate.
    const bannerTool = makeBgShellTool({
      rawOutput: 'Background shell bg_watch01 started (pid 98765).',
    });
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StubBackgroundShellCard tool={bannerTool} />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toBe('Shell · bg_watch01');
    expect(container.querySelector('pre')).toBeNull();

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StubBackgroundShellCard tool={makeBgShellTool()} />
        </I18nProvider>,
      );
    });
    expect(container.children).toHaveLength(1);
    expect(container.children[0]!.textContent).toBe('Shell · bg_watch01');

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StubBackgroundShellCard
            tool={makeBgShellTool({
              rawOutput: [
                'Promoted to background: bg_1',
                'hello from the task',
                'pid: 4242',
                'output file: /tmp/user-program.log',
              ].join('\n'),
            })}
          />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toBe('Shell · bg_1');

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <StubBackgroundShellCard
            tool={makeBgShellTool({
              rawOutput:
                'Background shell bg_2 started.\nworker spawned (pid 999) retrying',
            })}
          />
        </I18nProvider>,
      );
    });
    expect(container.textContent).toBe('Shell · bg_2');
  });

  it('does not let lookalike output lines become metadata and keeps snapshot parsing linear', () => {
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Promoted to background: bg_1',
            'hello from the task',
            'pid: 4242',
            'output file: /tmp/user-program.log',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_1', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput:
            'Background shell bg_2 started.\nworker spawned (pid 999) retrying',
        }),
      ),
    ).toEqual({ taskId: 'bg_2', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'real output',
            'pid: 4242',
            'more',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'real output',
            'output file: ./build.log',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'pid: 98765',
            'output file: /tmp/qwen-shell-bg_x.log',
            'real output',
          ].join('\n'),
        }),
      ),
    ).toEqual({
      taskId: 'bg_x',
      pid: '98765',
      outputFile: '/tmp/qwen-shell-bg_x.log',
    });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'Output snapshot pending',
            'foo: bar',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'Output snapshot counts: 4',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'Output snapshot at promote time saved to: /tmp/promoted.log',
          ].join('\n'),
        }),
      ),
    ).toEqual({
      taskId: 'bg_x',
      pid: undefined,
      outputFile: '/tmp/promoted.log',
    });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'output file:',
            'real output',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'Output snapshot at promote time saved to:',
            'real output',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'pid:',
            '4242',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    expect(
      parseBackgroundShellMeta(
        makeBgShellTool({
          rawOutput: [
            'Background shell started.',
            'id: bg_x',
            'output file:   ',
            'real output',
          ].join('\n'),
        }),
      ),
    ).toEqual({ taskId: 'bg_x', pid: undefined, outputFile: undefined });
    const raw = [
      'Background shell started.',
      'id: bg_slow',
      ...Array.from(
        { length: 20000 },
        () => `Output snapshot ${'x'.repeat(40)}`,
      ),
    ].join('\n');
    const meta = parseBackgroundShellMeta(makeBgShellTool({ rawOutput: raw }));
    expect(meta?.pid).toBeUndefined();
    expect(meta?.outputFile).toBeUndefined();
  });
});
