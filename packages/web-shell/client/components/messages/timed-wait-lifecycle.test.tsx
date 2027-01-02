// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ACPToolCall } from '../../adapters/types';
import {
  getTranslator,
  I18nProvider,
  loadLanguage,
  type WebShellLanguage,
} from '../../i18n';
import { TurnExecution } from '../TurnExecution';
import { collectCompletedToolSummaryEntries, ToolGroup } from './ToolGroup';
import {
  formatTimedWaitDuration,
  formatTimedWaitElapsed,
  getTimedWait,
  parseTimedWaitCommand,
} from './toolFormatting';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function mount(
  node: React.ReactNode,
  language: WebShellLanguage = 'en',
): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  return container;
}

function makeWaitTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'wait-1',
    toolName: 'run_shell_command',
    status: 'completed',
    args: {
      command:
        'sleep 20 # intentional-sleep: wait out GitHub createPullRequest rate limit',
      description: 'Wait 20s for GitHub PR creation rate limit',
    },
    rawOutput: {
      type: 'shell_result',
      version: 1,
      text: '',
      outcome: 'completed',
      directory: '/repo',
      output: '',
      exitCode: 0,
      signal: null,
      pid: null,
      error: null,
      truncated: false,
      notices: [],
      outputFiles: [],
    },
    ...overrides,
  };
}

describe('timed wait parsing and duration formatting', () => {
  it('parses literal sleeps with units and intentional-sleep comments', () => {
    expect(
      parseTimedWaitCommand(
        'sleep 20 # intentional-sleep: wait out GitHub rate limit',
      ),
    ).toEqual({ core: 'sleep 20', seconds: 20 });
    expect(parseTimedWaitCommand('sleep .5s')).toEqual({
      core: 'sleep .5s',
      seconds: 0.5,
    });
    expect(parseTimedWaitCommand('sleep 2m\n')).toEqual({
      core: 'sleep 2m',
      seconds: 120,
    });
    expect(parseTimedWaitCommand('sleep 2h')).toEqual({
      core: 'sleep 2h',
      seconds: 7200,
    });
    expect(parseTimedWaitCommand('sleep 1d')).toEqual({
      core: 'sleep 1d',
      seconds: 86400,
    });
  });

  it.each([
    'sleep 5   ',
    'sleep 5 \t\r\n',
    'sleep 5  # reason',
    'sleep 5\t# reason',
    'sleep 5 # reason\n',
    'sleep 5 # reason\r\n',
    'sleep 5 #\n',
  ])('accepts trailing whitespace and comments in %j', (command) => {
    expect(parseTimedWaitCommand(command)).toEqual({
      core: 'sleep 5',
      seconds: 5,
    });
  });

  it.each([
    'sleep 5 && echo ok',
    'sleep 5; git status',
    'sleep 5 | cat',
    'sleep 5 &',
    'sleep 5 # intentional-sleep: wait\necho ok',
    'sleep 5 # reason\n\n',
    'sleep 5\r',
    'sleep 5#not-comment',
    'sleep $DELAY',
    'sleep 9999999999999991',
    'echo sleep 5',
  ])('rejects non-standalone command %s', (command) => {
    expect(parseTimedWaitCommand(command)).toBeUndefined();
  });

  it('rejects long trailing whitespace without quadratic backtracking', () => {
    // At 200K spaces the quadratic tail took ~19s in review, while both
    // linear scans take a few ms. Keep the margin wide even on fast runners.
    const whitespace = ' '.repeat(200_000);
    const startedAt = performance.now();

    expect(parseTimedWaitCommand(`sleep 1${whitespace}X`)).toBeUndefined();
    expect(parseTimedWaitCommand(`sleep 1 #${whitespace}\nX`)).toBeUndefined();
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it('excludes background shell invocations from timed waits', () => {
    expect(
      getTimedWait(
        makeWaitTool({
          args: { command: 'sleep 20', is_background: true },
        }),
      ),
    ).toBeUndefined();
    expect(
      getTimedWait(
        makeWaitTool({
          args: { command: 'sleep 20', run_in_background: true },
        }),
      ),
    ).toBeUndefined();
    expect(
      getTimedWait(makeWaitTool({ executionMode: 'background' })),
    ).toBeUndefined();
  });

  it('excludes non-shell tools carrying a literal sleep command', () => {
    for (const toolName of ['read_file', 'mcp__server__tool']) {
      const tool = makeWaitTool({
        toolName,
        args: { command: 'sleep 20 # intentional-sleep: not a shell wait' },
      });
      expect(getTimedWait(tool)).toBeUndefined();
    }
  });

  it('does not count non-shell tools with sleep commands as waits in summaries', () => {
    const t = getTranslator('en');
    const tool = makeWaitTool({
      toolName: 'mcp__server__tool',
      args: { command: 'sleep 20 # intentional-sleep: not a shell wait' },
    });
    expect(collectCompletedToolSummaryEntries([tool], t, false)).toEqual([
      { kind: 'otherTools', count: 1, text: 'Called 1 other tool' },
    ]);
  });

  it('caches timed-wait parsing by args identity across repeated renders', () => {
    let commandReads = 0;
    const args = {
      get command() {
        commandReads++;
        return 'sleep 20 # intentional-sleep: wait for rate limit reset';
      },
    };
    const tool = makeWaitTool({ args });

    expect(getTimedWait(tool)).toEqual({ core: 'sleep 20', seconds: 20 });
    expect(commandReads).toBe(1);
    expect(getTimedWait(tool)).toEqual({ core: 'sleep 20', seconds: 20 });
    expect(getTimedWait(tool)).toEqual({ core: 'sleep 20', seconds: 20 });
    expect(commandReads).toBe(1);
  });

  it('formats planned and measured wait durations cleanly', () => {
    expect(formatTimedWaitDuration(0)).toBe('0s');
    expect(formatTimedWaitDuration(0.5)).toBe('0.5s');
    expect(formatTimedWaitDuration(1.5)).toBe('1.5s');
    expect(formatTimedWaitDuration(20)).toBe('20s');
    expect(formatTimedWaitDuration(60)).toBe('1m');
    expect(formatTimedWaitDuration(65)).toBe('1m 5s');
    expect(formatTimedWaitDuration(3660)).toBe('1h 1m');
    expect(formatTimedWaitDuration(86400)).toBe('1d');

    expect(formatTimedWaitElapsed(makeWaitTool())).toBe('');
    expect(formatTimedWaitElapsed(makeWaitTool({ durationMs: 500 }))).toBe(
      '500ms',
    );
    expect(formatTimedWaitElapsed(makeWaitTool({ durationMs: 999.6 }))).toBe(
      '1s',
    );
    expect(formatTimedWaitElapsed(makeWaitTool({ durationMs: 20_000 }))).toBe(
      '20s',
    );
    expect(
      formatTimedWaitElapsed(
        makeWaitTool({ startTime: 1_000, endTime: 66_000 }),
      ),
    ).toBe('1m 5s');
  });
});

describe('completed timed wait presentation in ToolGroup and TurnExecution', () => {
  it('shows a clock icon, reason and measured duration for a single completed timed wait', () => {
    const el = mount(
      <ToolGroup tools={[makeWaitTool({ durationMs: 23_000 })]} />,
    );
    const summary = el.querySelector('button[class*="chatSummary"]');
    expect(summary?.querySelector('svg.lucide-clock')).not.toBeNull();
    expect(summary?.textContent).toContain(
      'Wait 20s for GitHub PR creation rate limit',
    );
    expect(summary?.textContent).toContain('23s');
    expect(summary?.textContent).not.toContain('intentional-sleep');
  });

  it('sanitizes control characters in timed-wait reasons', () => {
    const el = mount(
      <ToolGroup
        tools={[
          makeWaitTool({
            durationMs: 20_000,
            args: {
              command:
                'sleep 20 # intentional-sleep: wait for rate limit reset',
              description: 'Wait 20s \u001b[31mrate limit reset',
            },
          }),
        ]}
      />,
    );
    const summary = el.querySelector('button[class*="chatSummary"]');
    expect(summary?.textContent).not.toContain('\u001b');
    expect(summary?.textContent).toContain('\\u001b');
  });

  it('hides raw intentional-sleep comments when a completed wait has no prose description', () => {
    const el = mount(
      <ToolGroup
        tools={[
          makeWaitTool({
            durationMs: 20_000,
            args: {
              command: 'sleep 20 # intentional-sleep: internal token backoff',
            },
          }),
        ]}
      />,
    );
    const summary = el.querySelector('button[class*="chatSummary"]');
    expect(summary?.textContent).toContain('Timed wait');
    expect(summary?.textContent).toContain('20s');
    expect(summary?.textContent).not.toContain('internal token backoff');
    expect(summary?.textContent).not.toContain('sleep 20');
  });

  it('counts timed waits separately from commands in ToolGroup and TurnExecution', () => {
    const t = getTranslator('en');
    const tools: ACPToolCall[] = [
      {
        callId: 'cmd-1',
        toolName: 'run_shell_command',
        status: 'completed',
        args: { command: 'gh pr create --title test', description: 'Open PR' },
      },
      makeWaitTool({ callId: 'wait-1', durationMs: 20_000 }),
      makeWaitTool({
        callId: 'wait-2',
        durationMs: 65_000,
        args: {
          command: 'sleep 65 # intentional-sleep: wait out 60s cooldown',
          description: 'Wait 65s for cooldown',
        },
      }),
    ];

    expect(collectCompletedToolSummaryEntries(tools, t, false)).toEqual([
      { kind: 'ranCommands', count: 1, text: 'Ran 1 command' },
      { kind: 'waited', count: 2, text: 'Waited 2 times' },
    ]);

    const el = mount(
      <>
        <TurnExecution tools={tools} />
        <TurnExecution tools={tools} compactIcons />
      </>,
    );
    expect(el.textContent).toContain('1 command');
    expect(el.textContent).toContain('2 waits');
    expect(el.querySelector('[data-turn-stat="waited"]')).not.toBeNull();
  });

  it('renders a clock icon, Timed wait label and elapsed duration inside an expanded multi-tool group', () => {
    const tools: ACPToolCall[] = [
      {
        callId: 'write-1',
        toolName: 'write_file',
        status: 'completed',
        args: { file_path: 'pr-body.md', content: 'body' },
      },
      makeWaitTool({
        callId: 'wait-65',
        durationMs: 65_000,
        args: {
          command: 'sleep 65 # intentional-sleep: secret cooldown reason',
          description: 'Wait 65s for cooldown',
        },
      }),
    ];
    const el = mount(<ToolGroup tools={tools} />);
    const toggle = el.querySelector(
      'button[class*="chatSummary"]',
    ) as HTMLButtonElement | null;
    act(() => {
      toggle?.click();
    });
    const waitRow = el.querySelector(
      '[data-transcript-tool-call-id="wait-65"]',
    );
    expect(waitRow?.querySelector('svg.lucide-clock')).not.toBeNull();
    expect(waitRow?.textContent).toContain('Timed wait');
    expect(waitRow?.textContent).toContain('Wait 65s for cooldown');
    expect(waitRow?.textContent).toContain('1m 5s');
    expect(waitRow?.textContent).not.toContain('secret cooldown reason');
  });

  it('shows live elapsed time for a running timed wait row inside an expanded group', () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start + 8_000);
      const tools: ACPToolCall[] = [
        {
          callId: 'write-1',
          toolName: 'write_file',
          status: 'completed',
          args: { file_path: 'pr-body.md', content: 'body' },
        },
        makeWaitTool({
          callId: 'wait-live',
          status: 'in_progress',
          startTime: start,
          rawOutput: undefined,
        }),
      ];
      const el = mount(<ToolGroup tools={tools} />);
      const toggle = el.querySelector(
        'button[class*="chatSummary"]',
      ) as HTMLButtonElement | null;
      act(() => {
        toggle?.click();
      });
      const waitRow = el.querySelector(
        '[data-transcript-tool-call-id="wait-live"]',
      );
      expect(waitRow?.querySelector('svg.lucide-clock')).not.toBeNull();
      expect(waitRow?.textContent).toContain('Timed wait');
      expect(waitRow?.textContent).toContain('8s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not render duplicate lineElapsed outside a single expanded running timed wait card', () => {
    vi.useFakeTimers();
    try {
      const start = 1_700_000_000_000;
      vi.setSystemTime(start + 8_000);
      const el = mount(
        <ToolGroup
          tools={[
            makeWaitTool({
              callId: 'wait-single-live',
              status: 'in_progress',
              startTime: start,
              rawOutput: undefined,
            }),
          ]}
        />,
      );
      const toggle = el.querySelector(
        'button[class*="chatSummary"]',
      ) as HTMLButtonElement | null;
      act(() => {
        toggle?.click();
      });
      expect(el.querySelector('[data-timed-wait-card]')).not.toBeNull();
      expect(el.querySelector('[class*="lineElapsed"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a clock icon for a collapsed group containing only timed waits', () => {
    const el = mount(
      <ToolGroup
        tools={[
          makeWaitTool({ callId: 'wait-1', durationMs: 20_000 }),
          makeWaitTool({ callId: 'wait-2', durationMs: 65_000 }),
        ]}
      />,
    );
    const summary = el.querySelector('button[class*="chatSummary"]');
    expect(summary?.querySelector('svg.lucide-clock')).not.toBeNull();
    expect(summary?.textContent).toContain('Waited 2 times');
    expect(summary?.textContent).not.toContain('command');
  });

  it.each<WebShellLanguage>(['en', 'zh-CN', 'zh-TW', 'ja', 'ru', 'ar'])(
    'provides timed wait translations for %s',
    async (language) => {
      await loadLanguage(language);
      const t = getTranslator(language);
      expect(t('shell.wait.title')).not.toBe('shell.wait.title');
      expect(t('shell.wait.planned')).not.toBe('shell.wait.planned');
      expect(t('shell.wait.actual')).not.toBe('shell.wait.actual');
      expect(t('toolGroup.summary.waited', { count: 2 })).not.toBe(
        'toolGroup.summary.waited',
      );
    },
  );
});
