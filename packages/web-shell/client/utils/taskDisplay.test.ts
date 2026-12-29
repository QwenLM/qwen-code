/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionMonitorTaskStatus,
  DaemonSessionShellTaskStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import {
  formatTaskDisplayLabel,
  formatTaskSecondaryMeta,
  formatTaskTooltip,
  partitionAndSortPanelTasks,
  firstShellLine,
} from './taskDisplay';

function shellTask(
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  return {
    kind: 'shell',
    id: 'shell-1',
    label: 'Shell',
    description: '',
    status: 'running',
    startTime: 1000,
    runtimeMs: 65_000,
    command: 'npm run build',
    cwd: '/work/qwen-code',
    ...overrides,
  };
}

function monitorTask(
  overrides: Partial<DaemonSessionMonitorTaskStatus> = {},
): DaemonSessionMonitorTaskStatus {
  return {
    kind: 'monitor',
    id: 'monitor-1',
    label: 'Watch CI',
    description: 'Watch PR checks',
    status: 'running',
    startTime: 1000,
    runtimeMs: 120_000,
    command: 'gh pr checks --watch',
    eventCount: 4,
    droppedLines: 0,
    lastEventTime: 2000,
    ...overrides,
  };
}

function agentTask(
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'agent-1',
    label: 'Explore codebase',
    description: 'Inspect session routes',
    status: 'running',
    startTime: 1000,
    runtimeMs: 42_000,
    isBackgrounded: true,
    ...overrides,
  };
}

function workflowTask(
  overrides: Partial<DaemonSessionWorkflowTaskStatus> = {},
): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id: 'wf-1',
    label: 'Review and fix',
    description: 'Automated review loop',
    status: 'running',
    startTime: 1000,
    runtimeMs: 90_000,
    isBackgrounded: true,
    currentPhase: 'Verify',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 3,
    agentsCompleted: 2,
    tokensSpent: 1000,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    ...overrides,
  };
}

describe('firstShellLine', () => {
  it('returns the first line verbatim, keeping chained clauses and quotes intact', () => {
    expect(
      firstShellLine(
        'export PATH="/home/user/opt/node-v22/bin:$PATH" && set -euo pipefail && node ~/.qwen/scripts/gh-pr-watch.mjs 20427',
      ),
    ).toBe(
      'export PATH="/home/user/opt/node-v22/bin:$PATH" && set -euo pipefail && node ~/.qwen/scripts/gh-pr-watch.mjs 20427',
    );
  });

  it('skips leading comments and blank lines to reach the first command line', () => {
    expect(
      firstShellLine(
        [
          '# setup env',
          '',
          'set -o pipefail',
          'export PATH="/opt/node/bin:$PATH"; export NODE_ENV="test"',
          'npx vitest run src/foo.test.ts',
        ].join('\n'),
      ),
    ).toBe('set -o pipefail');
  });

  it('never splits a substitution carrying a semicolon', () => {
    const command = 'export A=$(echo a; echo b) && npm test';
    expect(firstShellLine(command)).toBe(command);
  });

  it('never splits a substitution carrying &&', () => {
    const command = 'export X=$(a && b) && npm test';
    expect(firstShellLine(command)).toBe(command);
  });

  it('keeps a subshell intact instead of returning a fragment', () => {
    const command = '(cd /repo && npm test)';
    expect(firstShellLine(command)).toBe(command);
  });

  it('keeps a trailing continuation backslash on the first physical line', () => {
    expect(
      firstShellLine(
        'export PATH="/opt/node/bin:$PATH" && \\\n  node scripts/watch.mjs',
      ),
    ).toBe('export PATH="/opt/node/bin:$PATH" && \\');
  });

  it('does not treat a line ending in an escaped backslash as a continuation', () => {
    expect(firstShellLine('echo foo\\\\\nbar')).toBe('echo foo\\\\');
  });

  it('keeps a single-quoted trailing backslash and its continuation line untouched', () => {
    expect(
      firstShellLine("git commit -m 'fix: handle trailing \\\nbackslash'"),
    ).toBe("git commit -m 'fix: handle trailing \\");
  });

  it('does not fold a continuation into a comment line', () => {
    expect(firstShellLine('npm ci && \\\n# bump cache\nnpm test')).toBe(
      'npm ci && \\',
    );
  });

  it('does not insert a separator when a continuation splits a token', () => {
    expect(firstShellLine('export PATH=/opt/node/bin:\\\n$PATH')).toBe(
      'export PATH=/opt/node/bin:\\',
    );
  });

  it('keeps quoted semicolons and && verbatim', () => {
    expect(firstShellLine('export FOO="a; b && c" && npm run typecheck')).toBe(
      'export FOO="a; b && c" && npm run typecheck',
    );
  });

  it('preserves every whitespace character verbatim', () => {
    expect(firstShellLine('npm   run\tbuild')).toBe('npm   run\tbuild');
    expect(firstShellLine('grep -rn "foo  bar"   .')).toBe(
      'grep -rn "foo  bar"   .',
    );
    expect(firstShellLine("printf '%s  %s'   a   b")).toBe(
      "printf '%s  %s'   a   b",
    );
    expect(firstShellLine("echo $'a  b'   c")).toBe("echo $'a  b'   c");
    expect(firstShellLine('echo hello\u00a0world')).toBe(
      'echo hello\u00a0world',
    );
    expect(
      firstShellLine('& "C:\\Program Files\\My  App\\tool.exe" --flag'),
    ).toBe('& "C:\\Program Files\\My  App\\tool.exe" --flag');
    expect(firstShellLine('  npm test\nnext')).toBe('  npm test');
    expect(firstShellLine('npm test\r\nnext')).toBe('npm test');
  });

  it('falls back to the trimmed command when the command is comment-only', () => {
    expect(firstShellLine('# only a comment')).toBe('# only a comment');
    expect(firstShellLine('\n# only a comment')).toBe('# only a comment');
    expect(firstShellLine('# first\n# second')).toBe('# first\n# second');
  });

  it('never collapses a bare continuation character into an empty label', () => {
    expect(firstShellLine('\\')).toBe('\\');
  });
});

describe('formatTaskDisplayLabel & formatTaskTooltip', () => {
  it('prefers shell description when non-empty and distinct from command', () => {
    const task = shellTask({
      description: 'Watch PR #20427 CI checks',
      command:
        'export PATH="/opt/node/bin:$PATH" && node ~/.qwen/scripts/gh-pr-watch.mjs 20427',
    });
    const label = formatTaskDisplayLabel(task);
    expect(label).toBe('Watch PR #20427 CI checks');
    expect(formatTaskTooltip(task, label)).toBe(
      `Watch PR #20427 CI checks\n${task.command}`,
    );
  });

  it('keeps the first shell line verbatim when description is missing or identical to command', () => {
    const cmd =
      'export PATH="/opt/node/bin:$PATH" && \\\n  npx vitest run src/index.test.ts';
    const firstLine = 'export PATH="/opt/node/bin:$PATH" && \\';
    expect(
      formatTaskDisplayLabel(shellTask({ description: '', command: cmd })),
    ).toBe(firstLine);
    expect(
      formatTaskDisplayLabel(shellTask({ description: cmd, command: cmd })),
    ).toBe(firstLine);
  });

  it('does not duplicate a label derived from a multiline command in the tooltip', () => {
    const task = shellTask({
      description: '',
      command: 'echo a \\\n  echo b',
    });
    const label = formatTaskDisplayLabel(task);
    expect(label).toBe('echo a \\');
    expect(formatTaskTooltip(task, label)).toBe(task.command.trim());
  });

  it('preserves monitor, workflow, and agent label precedence', () => {
    expect(formatTaskDisplayLabel(monitorTask())).toBe('Watch PR checks');
    expect(
      formatTaskDisplayLabel(
        monitorTask({
          description: '',
          label: '',
          command: 'export FOO=1 && tail -f app.log',
        }),
      ),
    ).toBe('export FOO=1 && tail -f app.log');
    expect(formatTaskDisplayLabel(workflowTask())).toBe('Review and fix');
    expect(formatTaskDisplayLabel(agentTask())).toBe('Explore codebase');
  });
});

describe('partitionAndSortPanelTasks', () => {
  it('pins running/pausing before failed, paused, and settled, sorting newest first within a priority', () => {
    const items = [
      shellTask({ id: 'done-old', status: 'completed', startTime: 100 }),
      shellTask({ id: 'fail-1', status: 'failed', startTime: 200 }),
      shellTask({ id: 'done-new', status: 'completed', startTime: 300 }),
      workflowTask({ id: 'paused-1', status: 'paused', startTime: 250 }),
      shellTask({ id: 'run-old', status: 'running', startTime: 150 }),
      shellTask({ id: 'cancel-1', status: 'cancelled', startTime: 400 }),
      shellTask({ id: 'run-new', status: 'running', startTime: 500 }),
      workflowTask({ id: 'pausing-1', status: 'pausing', startTime: 450 }),
    ];

    const result = partitionAndSortPanelTasks(items);
    expect(result.primary.map((t) => t.id)).toEqual([
      'run-new',
      'pausing-1',
      'run-old',
      'fail-1',
      'paused-1',
    ]);
    expect(result.settled.map((t) => t.id)).toEqual([
      'cancel-1',
      'done-new',
      'done-old',
    ]);
    expect(result.runningCount).toBe(3);
    expect(result.totalCount).toBe(8);
    expect(result.defaultSettledCollapsed).toBe(true);
  });

  it('keeps up to 3 settled tasks expanded when no active/failed tasks exist, and collapses 4+', () => {
    const threeDone = [1, 2, 3].map((i) =>
      shellTask({ id: `s-${i}`, status: 'completed', startTime: i }),
    );
    expect(partitionAndSortPanelTasks(threeDone).defaultSettledCollapsed).toBe(
      false,
    );

    const fourDone = [1, 2, 3, 4].map((i) =>
      shellTask({ id: `s-${i}`, status: 'completed', startTime: i }),
    );
    expect(partitionAndSortPanelTasks(fourDone).defaultSettledCollapsed).toBe(
      true,
    );
  });
});

describe('formatTaskSecondaryMeta', () => {
  it('formats shell runtime and exit code in English and Chinese', () => {
    const tEn = getTranslator('en');
    const tZh = getTranslator('zh-CN');

    expect(
      formatTaskSecondaryMeta(
        shellTask({ status: 'running', runtimeMs: 95_000, exitCode: 0 }),
        tEn,
      ),
    ).toBe('1m 35s');

    expect(
      formatTaskSecondaryMeta(
        shellTask({ status: 'failed', runtimeMs: 12_000, exitCode: 2 }),
        tEn,
      ),
    ).toBe('12s · exit 2');

    expect(
      formatTaskSecondaryMeta(
        shellTask({ status: 'failed', runtimeMs: 12_000, exitCode: 2 }),
        tZh,
      ),
    ).toBe('12s · 退出码 2');
  });

  it('formats monitor runtime, events, and dropped lines', () => {
    const tEn = getTranslator('en');
    expect(
      formatTaskSecondaryMeta(
        monitorTask({ runtimeMs: 30_000, eventCount: 1, droppedLines: 0 }),
        tEn,
      ),
    ).toBe('30s · 1 event');
    expect(
      formatTaskSecondaryMeta(
        monitorTask({ runtimeMs: 30_000, eventCount: 5, droppedLines: 3 }),
        tEn,
      ),
    ).toBe('30s · 5 events · 3 dropped');
  });

  it('formats subagent runtime with latest activity or fallback tool count', () => {
    const tEn = getTranslator('en');
    expect(
      formatTaskSecondaryMeta(
        agentTask({
          runtimeMs: 42_000,
          recentActivities: [
            { name: 'Read', description: 'Read a.ts', at: 100 },
            { name: 'Bash', description: 'Bash npm test', at: 200 },
          ],
          stats: { totalTokens: 500, toolUses: 5, durationMs: 42_000 },
        }),
        tEn,
      ),
    ).toBe('42s · Bash npm test');

    expect(
      formatTaskSecondaryMeta(
        agentTask({
          runtimeMs: 42_000,
          recentActivities: [],
          stats: { totalTokens: 300, toolUses: 3, durationMs: 42_000 },
        }),
        tEn,
      ),
    ).toBe('42s · 3 tools');
  });

  it('formats workflow runtime with phase or dispatch progress', () => {
    const tEn = getTranslator('en');
    expect(formatTaskSecondaryMeta(workflowTask(), tEn)).toBe(
      '1m 30s · Verify',
    );
    expect(
      formatTaskSecondaryMeta(workflowTask({ currentPhase: undefined }), tEn),
    ).toBe('1m 30s · 2/3');
  });
});
