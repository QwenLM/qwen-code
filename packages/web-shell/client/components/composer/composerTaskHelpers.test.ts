/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionShellTaskStatus,
} from '@qwen-code/sdk/daemon';
import {
  cancelComposerTask,
  canStopComposerTask,
  formatComposerTaskDuration,
  formatShellTaskSummary,
  getComposerTaskTitle,
  isActiveBackgroundTask,
  isBackgroundChipTask,
  requiresStopConfirmation,
} from './composerTaskHelpers';

function makeShell(
  overrides: Partial<DaemonSessionShellTaskStatus> = {},
): DaemonSessionShellTaskStatus {
  return {
    kind: 'shell',
    id: 'bg_1',
    label: 'shell',
    description: '',
    command: 'npm run dev',
    cwd: '/tmp/repo',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 5_000,
    ...overrides,
  };
}

function makeAgent(
  overrides: Partial<DaemonSessionAgentTaskStatus> = {},
): DaemonSessionAgentTaskStatus {
  return {
    kind: 'agent',
    id: 'agent-1',
    label: 'Explore',
    description: 'Audit PR comments',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 2_000,
    isBackgrounded: true,
    ...overrides,
  };
}

describe('composerTaskHelpers', () => {
  it('prefers trimmed shell description over raw command when distinct', () => {
    expect(
      formatShellTaskSummary(
        'export PATH="/opt/node/bin:$PATH" && node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
        '  Watch PR #20346 CI  ',
      ),
    ).toBe('Watch PR #20346 CI');
  });

  it('strips leading export, set, cd, comment lines, and env assignments when no description is given', () => {
    const multiLine = [
      '# watch script',
      'set -euo pipefail',
      'export PATH="/home/u/opt/node/bin:$PATH"',
      'NODE_ENV=production node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
    ].join('\n');
    expect(formatShellTaskSummary(multiLine)).toBe(
      'node ~/.qwen/scripts/gh-pr-watch.mjs 20346',
    );

    const chained =
      'export PATH="/a/b:$PATH" && cd /work/repo && FOO="a && b" npm test -- foo';
    expect(formatShellTaskSummary(chained)).toBe('npm test -- foo');

    // When description merely copies raw command, still strip boilerplate.
    expect(formatShellTaskSummary(chained, chained)).toBe('npm test -- foo');
    expect(formatShellTaskSummary('FOO=1 && npm test')).toBe('npm test');
    expect(formatShellTaskSummary('NODE_ENV=production && npm test')).toBe(
      'npm test',
    );
    expect(formatShellTaskSummary('A=1 B="two words"; ./run.sh')).toBe(
      './run.sh',
    );
    expect(formatShellTaskSummary('FOO=1 && BAR=2')).toBe('FOO=1 && BAR=2');
    expect(formatShellTaskSummary('umask 077 && ./deploy.sh')).toBe(
      './deploy.sh',
    );
    expect(formatShellTaskSummary('echo $(date; uptime)')).toBe(
      'echo $(date; uptime)',
    );
    expect(formatShellTaskSummary('echo a\\;b')).toBe('echo a\\;b');
    expect(
      formatShellTaskSummary(
        'export PATH=${HOME}/bin:$PATH && node script.js --case sensitive --select all',
      ),
    ).toBe('node script.js --case sensitive --select all');
    expect(
      formatShellTaskSummary('cd /repo && node scripts/if.mjs && echo done'),
    ).toBe('node scripts/if.mjs');
    expect(
      formatShellTaskSummary('export A=${B:-foo;bar} && node watch.mjs'),
    ).toBe('node watch.mjs');
    expect(
      formatShellTaskSummary('export FOO="a|b" && cd /repo 2>&1 && npm test'),
    ).toBe('npm test');
    expect(
      formatShellTaskSummary('export FOO=1 && npm test | tee out.log'),
    ).toBe('npm test | tee out.log');
    expect(
      formatShellTaskSummary('cd /tmp || node fallback.mjs; echo done'),
    ).toBe('cd /tmp || node fallback.mjs');
    expect(formatShellTaskSummary('cd /tmp & node bg.mjs\nwait')).toBe(
      'cd /tmp & node bg.mjs',
    );
    expect(formatShellTaskSummary('cd /tmp && echo "$(date)"')).toBe(
      'echo "$(date)"',
    );
  });

  it('fails closed to the whole command for grouping, loops, and line continuations it cannot model', () => {
    expect(formatShellTaskSummary('(cd packages/web-shell && npm test)')).toBe(
      '(cd packages/web-shell && npm test)',
    );
    expect(formatShellTaskSummary('{ cd /repo && make build; }')).toBe(
      '{ cd /repo && make build; }',
    );
    expect(formatShellTaskSummary('for f in *.ts; do tsc "$f"; done')).toBe(
      'for f in *.ts; do tsc "$f"; done',
    );
    expect(formatShellTaskSummary('npm run build \\\n -- --watch')).toBe(
      'npm run build -- --watch',
    );
    expect(formatShellTaskSummary('echo "$(sh -c "a; b")"')).toBe(
      'echo "$(sh -c "a; b")"',
    );
    expect(formatShellTaskSummary('echo "$(sh -c "a && b")"')).toBe(
      'echo "$(sh -c "a && b")"',
    );
    expect(formatShellTaskSummary('echo "$(date "+%Y")"')).toBe(
      'echo "$(date "+%Y")"',
    );
    expect(formatShellTaskSummary('echo "$(sh -c \'echo "a; b"\')"')).toBe(
      'echo "$(sh -c \'echo "a; b"\')"',
    );
    expect(formatShellTaskSummary('echo "${x:-"a; b"}"')).toBe(
      'echo "${x:-"a; b"}"',
    );
    expect(formatShellTaskSummary('echo "`sh -c "a; b"`"')).toBe(
      'echo "`sh -c "a; b"`"',
    );
  });

  it('skips bare parameter-toggling lines without arguments', () => {
    expect(formatShellTaskSummary('set -\nnode watch.mjs')).toBe(
      'node watch.mjs',
    );
    expect(formatShellTaskSummary('shopt +\n./run.sh')).toBe('./run.sh');
  });

  it('falls back to original text when a command contains only boilerplate', () => {
    expect(formatShellTaskSummary('export FOO=bar')).toBe('export FOO=bar');
  });

  it('resolves readable titles across task kinds', () => {
    expect(
      getComposerTaskTitle(
        makeShell({
          description: 'Watch PR #20346',
          command: 'export PATH=/x && gh-pr-watch',
        }),
      ),
    ).toBe('Watch PR #20346');
    expect(getComposerTaskTitle(makeAgent())).toBe('Audit PR comments');
    expect(
      getComposerTaskTitle(makeAgent({ description: '', label: 'Explore' })),
    ).toBe('Explore');
  });

  it('distinguishes stoppable tasks and blocking agents', () => {
    expect(canStopComposerTask(makeShell({ status: 'running' }))).toBe(true);
    expect(canStopComposerTask(makeShell({ status: 'completed' }))).toBe(false);
    expect(canStopComposerTask(makeAgent({ status: 'paused' }))).toBe(true);
    expect(canStopComposerTask(makeAgent({ status: 'failed' }))).toBe(false);

    expect(isBackgroundChipTask(makeShell())).toBe(true);
    expect(isBackgroundChipTask(makeShell({ isBackgrounded: false }))).toBe(
      false,
    );
    expect(
      isBackgroundChipTask(makeAgent({ isBackgrounded: true, isIdle: true })),
    ).toBe(true);
    expect(
      isActiveBackgroundTask(makeAgent({ isBackgrounded: true, isIdle: true })),
    ).toBe(false);
    expect(isBackgroundChipTask(makeAgent({ isBackgrounded: true }))).toBe(
      true,
    );
    expect(isBackgroundChipTask(makeAgent({ isBackgrounded: false }))).toBe(
      false,
    );
    expect(requiresStopConfirmation(makeAgent({ isBackgrounded: false }))).toBe(
      true,
    );
    expect(requiresStopConfirmation(makeAgent({ isBackgrounded: true }))).toBe(
      false,
    );
    expect(requiresStopConfirmation(makeShell())).toBe(false);
  });

  it('computes live ticking durations for running tasks and static snapshots for paused tasks', () => {
    expect(
      formatComposerTaskDuration(
        makeShell({ status: 'running', startTime: 10_000, runtimeMs: 2_000 }),
        10_000 + 2 * 3_600_000 + 41 * 60_000,
      ),
    ).toBe('2h 41m');

    expect(
      formatComposerTaskDuration(
        makeAgent({ status: 'paused', startTime: 10_000, runtimeMs: 65_000 }),
        999_999,
      ),
    ).toBe('1m 5s');
    expect(
      formatComposerTaskDuration(
        makeAgent({
          status: 'pausing',
          startTime: 10_000,
          runtimeMs: 65_000,
        }),
        10_000 + 125_000,
      ),
    ).toBe('2m 5s');
  });

  it('delegates cancellation to actions.cancelTask and invokes onMutated', async () => {
    const cancelTask = vi.fn().mockResolvedValue({ cancelled: true });
    const onMutated = vi.fn();
    await cancelComposerTask(
      { cancelTask },
      makeShell({ id: 'bg_watch' }),
      onMutated,
    );
    expect(cancelTask).toHaveBeenCalledWith('bg_watch', 'shell');
    expect(onMutated).toHaveBeenCalledOnce();
  });

  it('surfaces a refused cancellation with its code and does not invoke onMutated', async () => {
    const cancelTask = vi
      .fn()
      .mockResolvedValue({ cancelled: false, reason: 'disabled' });
    const onMutated = vi.fn();
    await expect(
      cancelComposerTask(
        { cancelTask },
        makeShell({ id: 'bg_watch' }),
        onMutated,
      ),
    ).rejects.toMatchObject({ message: 'disabled', code: 'disabled' });
    expect(onMutated).not.toHaveBeenCalled();
  });

  it('refreshes and rejects for benign not_running/not_found cancellation races', async () => {
    for (const reason of ['not_running', 'not_found']) {
      const cancelTask = vi
        .fn()
        .mockResolvedValue({ cancelled: false, reason });
      const onMutated = vi.fn();
      await expect(
        cancelComposerTask(
          { cancelTask },
          makeShell({ id: 'bg_watch' }),
          onMutated,
        ),
      ).rejects.toMatchObject({ message: reason, code: reason });
      expect(onMutated).toHaveBeenCalledOnce();
    }
  });

  it('classifies quoted env-only chains without exponential backtracking', () => {
    // Each quoted assignment used to offer two parses (quoted vs unquoted
    // alternative), so a failing chain of k assignments cost 2^k steps and
    // froze the main thread from a model-authored command.
    const ambiguous = 'A="a" '.repeat(40) + 'x';
    const startedAt = performance.now();
    const summary = formatShellTaskSummary(ambiguous);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(500);
    // The chain is not a pure-env segment, so the leading assignments are
    // stripped and the meaningful tail survives.
    expect(summary).toBe('x');

    expect(formatShellTaskSummary('A="a" B="b"')).toBe('A="a" B="b"');
    expect(formatShellTaskSummary('A="a" B="b" && npm test')).toBe('npm test');
    expect(formatShellTaskSummary("A='a' B='b' && npm test")).toBe('npm test');
    // An unquoted value that runs into a quote is no longer a pure assignment;
    // the unmatched quote also fail-closes the summary to the whole command.
    expect(formatShellTaskSummary('A=foo"bar && npm test')).toBe(
      'A=foo"bar && npm test',
    );
    expect(formatShellTaskSummary('A=foo"bar')).toBe('A=foo"bar');
  });

  it('keeps an unquoted value that holds whitespace inside one assignment', () => {
    // Cutting at the first space turned the value's tail into the summary.
    expect(formatShellTaskSummary('FOO=$(echo hi) && npm test')).toBe(
      'npm test',
    );
    expect(formatShellTaskSummary('FOO=bar\\ baz && npm test')).toBe(
      'npm test',
    );
    expect(formatShellTaskSummary('FOO=${A:-x y} && npm test')).toBe(
      'npm test',
    );
    // An operator still ends the word, so the segment is not a pure assignment.
    expect(formatShellTaskSummary('A=1|x')).toBe('A=1|x');
    expect(formatShellTaskSummary('A=1>out npm test')).toBe('npm test');
  });

  it('ignores operators inside a substitution but keeps unquoted ones', () => {
    // An operator nested in $(…) or ${…} belongs to the value, not to the
    // segment: treating it as a pipe/background marker would drop the whole
    // assignment chain from the summary instead of just its leading part.
    expect(formatShellTaskSummary('FOO=$(echo a | b) && npm test')).toBe(
      'npm test',
    );
    expect(formatShellTaskSummary('FOO=$(echo a & b) && npm test')).toBe(
      'npm test',
    );
    expect(formatShellTaskSummary('FOO=$(echo a; b) && npm test')).toBe(
      'npm test',
    );
    expect(formatShellTaskSummary('FOO=${A:-x | y} && npm test')).toBe(
      'npm test',
    );
    // Outside a substitution the same operator is meaningful and survives.
    expect(formatShellTaskSummary('echo a | tee out.log')).toBe(
      'echo a | tee out.log',
    );
  });
});
