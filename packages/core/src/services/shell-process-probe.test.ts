/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectShellOutputRedirectionTarget,
  MAX_CHILD_COMMAND_CHARS,
  MAX_CHILD_PROCESS_SUMMARIES,
  MAX_REDIRECTION_TARGET_CHARS,
  normalizeProcessState,
  parseLinuxProcStat,
  parseLinuxVmRssBytes,
  parsePosixCpuTimeMs,
  parsePosixPsOutput,
  sampleShellProcessHealth,
  summarizeProcessTreeHealth,
} from './shell-process-probe.js';

const spawnedChildren: ChildProcess[] = [];

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
  }
}

afterEach(() => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop()!;
    killTree(child);
  }
});

describe('shell-process-probe parsers', () => {
  it('parses Linux /proc/<pid>/stat even when comm contains spaces and parentheses', () => {
    const stat =
      '4321 (node (worker 1)) R 1000 4321 1000 0 -1 4194304 100 0 0 0 125 45 0 0 20 0 4 0 999 1024000 2500';
    expect(parseLinuxProcStat(stat)).toEqual({
      pid: 4321,
      ppid: 1000,
      comm: 'node (worker 1)',
      state: 'R',
      cpuTimeMs: 1700,
    });
    expect(parseLinuxProcStat('malformed')).toBeNull();
  });

  it('parses VmRSS from Linux /proc/<pid>/status', () => {
    expect(
      parseLinuxVmRssBytes(
        'Name:\tnode\nVmSize:\t100000 kB\nVmRSS:\t97280 kB\n',
      ),
    ).toBe(97280 * 1024);
    expect(parseLinuxVmRssBytes('Name:\tzombie\n')).toBeUndefined();
  });

  it('parses POSIX cputime formats into milliseconds', () => {
    expect(parsePosixCpuTimeMs('00:12')).toBe(12_000);
    expect(parsePosixCpuTimeMs('01:02.50')).toBe(62_500);
    expect(parsePosixCpuTimeMs('02:03:04')).toBe(7_384_000);
    expect(parsePosixCpuTimeMs('1-00:00:05.25')).toBe(86_405_250);
    expect(parsePosixCpuTimeMs('invalid')).toBeUndefined();
    expect(parsePosixCpuTimeMs('-01:02')).toBeUndefined();
    expect(parsePosixCpuTimeMs(':05')).toBeUndefined();
    expect(parsePosixCpuTimeMs('1-:05')).toBeUndefined();
    expect(parsePosixCpuTimeMs('-')).toBeUndefined();
  });

  it('normalizes platform process states', () => {
    expect(normalizeProcessState('R+')).toBe('R');
    expect(normalizeProcessState('Ss')).toBe('S');
    expect(normalizeProcessState('I')).toBe('S');
    expect(normalizeProcessState('Un')).toBe('D');
    expect(normalizeProcessState('T')).toBe('T');
    expect(normalizeProcessState('Z')).toBe('Z');
    expect(normalizeProcessState('?')).toBeUndefined();
  });

  it('parses POSIX ps rows and summarizes process tree health with active-child priority and cap', () => {
    const psOutput = [
      '  100    1  2048 Ss   00:00.10 bash -c node watch.mjs',
      '  101  100 10240 S    00:01.00 sh -c wrapper',
      '  102  101 81920 R+   00:12.40 node gh-pr-watch.mjs 20309',
      '  103  100  1024 S    00:00.05 sleep 10',
      '  104  100  1024 S    00:00.05 sleep 20',
      '  105  100  1024 S    00:00.05 sleep 30',
      '  106  100  1024 Z    00:00.00 defunct',
      '  107  100  1024 T    00:00.00 paused-child',
      '  999    1 99999 R    05:00.00 unrelated-process',
    ].join('\n');

    const rows = parsePosixPsOutput(psOutput);
    const summary = summarizeProcessTreeHealth(rows, 100);
    expect(summary).toBeDefined();
    expect(summary!.processState).toBe('R');
    expect(summary!.memoryBytes).toBe((2048 + 10240 + 81920 + 1024 * 5) * 1024);
    expect(summary!.cpuTimeMs).toBe(100 + 1000 + 12400 + 50 * 3);
    expect(summary!.childProcesses).toHaveLength(MAX_CHILD_PROCESS_SUMMARIES);
    expect(summary!.childProcessCount).toBe(7);
    expect(summary!.childProcesses![0]).toEqual({
      pid: 102,
      command: 'node gh-pr-watch.mjs 20309',
      state: 'R',
    });
  });

  it('keeps a running child over earlier sleeping children when capping summaries', () => {
    const nodes = [
      { pid: 1, ppid: 0, state: 'S', command: 'bash' },
      ...Array.from({ length: 5 }, (_, i) => ({
        pid: 20 + i,
        ppid: 1,
        state: 'S',
        command: `sleep ${i + 1}`,
      })),
      { pid: 30, ppid: 1, state: 'R', command: 'node busy-worker.js' },
    ];
    const summary = summarizeProcessTreeHealth(nodes, 1);
    expect(summary!.childProcesses).toHaveLength(MAX_CHILD_PROCESS_SUMMARIES);
    expect(summary!.childProcessCount).toBe(6);
    expect(summary!.childProcesses!.some((child) => child.pid === 30)).toBe(
      true,
    );
  });

  it('reports total descendants beyond the five-summary cap', () => {
    const nodes = Array.from({ length: 12 }, (_, i) => ({
      pid: 100 + i,
      ppid: 1,
      state: 'S',
      command: `worker-${i}`,
    }));
    nodes.unshift({ pid: 1, ppid: 0, state: 'S', command: 'bash' });
    const summary = summarizeProcessTreeHealth(nodes, 1);
    expect(summary!.childProcesses).toHaveLength(MAX_CHILD_PROCESS_SUMMARIES);
    expect(summary!.childProcessCount).toBe(12);
  });

  it('sanitizes control characters and truncates overly long child process commands', () => {
    const noisy = `node \u001b[31mworker\u001b[0m\u0007\u202e ${'a'.repeat(300)}`;
    const summary = summarizeProcessTreeHealth(
      [
        { pid: 10, ppid: 1, state: 'S', command: 'bash' },
        { pid: 11, ppid: 10, state: 'R', command: noisy },
      ],
      10,
    );
    const cmd = summary?.childProcesses?.[0]?.command ?? '';
    expect(cmd).toContain('node');
    expect(cmd).toContain('worker');
    expect(cmd.includes('\u001b')).toBe(false);
    expect(cmd.includes('\u0007')).toBe(false);
    expect(cmd.includes('\u202e')).toBe(false);
    expect(cmd.length).toBeLessThanOrEqual(MAX_CHILD_COMMAND_CHARS);
    expect(cmd.endsWith('…')).toBe(true);
  });

  it('returns undefined when rootPid is missing or invalid', () => {
    expect(summarizeProcessTreeHealth([], 123)).toBeUndefined();
    expect(summarizeProcessTreeHealth([], 0)).toBeUndefined();
  });
});

describe('detectShellOutputRedirectionTarget', () => {
  it.each([
    [
      'bash -c "node ~/.qwen/scripts/gh-pr-watch.mjs 20309 > /tmp/s4-r13-ciwatch-20309.log 2>&1"',
      '/tmp/s4-r13-ciwatch-20309.log',
    ],
    ['node watch.mjs >> /tmp/watch.log 2>&1', '/tmp/watch.log'],
    ['node watch.mjs 1>/tmp/out.log', '/tmp/out.log'],
    ['node watch.mjs &>/tmp/combined.log', '/tmp/combined.log'],
    ['node watch.mjs >| "/tmp/my watch.log"', '/tmp/my watch.log'],
    ['node watch.mjs > "/tmp/ci  run 42.log" 2>&1', '/tmp/ci  run 42.log'],
    ['node app.js >& /tmp/both.log', '/tmp/both.log'],
    [
      'cd /repo && node watch.mjs > /tmp/after-cd.log 2>&1 &',
      '/tmp/after-cd.log',
    ],
    ['exec > /tmp/script.log 2>&1; node watch.mjs', '/tmp/script.log'],
    ['node app.js | tee /tmp/copy.log > /dev/null', '/dev/null'],
    [
      "cat > /tmp/notes.log <<'EOF'\nhello > /tmp/body-line.log\nEOF",
      '/tmp/notes.log',
    ],
    [
      "cat > /tmp/h.log <<'EOF'\nhi\nEOF\nnode app.js > /tmp/after.log",
      '/tmp/after.log',
    ],
    ['(node watch.mjs > /tmp/x.log)', '/tmp/x.log'],
    ['(node watch.mjs > /tmp/x.log) 2>&1', '/tmp/x.log'],
    ['cat <<< "$value" > /tmp/herestring.log', '/tmp/herestring.log'],
    ['echo [ > /tmp/bracket.log', '/tmp/bracket.log'],
    ['echo [abc ] > /tmp/literal-bracket.log', '/tmp/literal-bracket.log'],
    ['while true; do date > /tmp/tick.log; sleep 1; done', '/tmp/tick.log'],
    [
      "env FOO=1 sh -lc 'node worker.mjs >> /tmp/nested.log 2>&1'",
      '/tmp/nested.log',
    ],
  ])('detects stdout redirection target for %s', (command, expected) => {
    expect(detectShellOutputRedirectionTarget(command)).toBe(expected);
  });

  it.each([
    'node app.js',
    'node app.js 2> /tmp/err.log',
    'node app.js 2>> /tmp/err.log',
    'node app.js 1>&2',
    'node app.js >&2',
    'echo "hello > /tmp/not-a-redirect.log"',
    'echo $(node x > /tmp/n.log)',
    'echo `node x > /tmp/n.log`',
    '[[ "$branch" > "main" ]]',
    '[[ "$a" > "$b" ]] && echo ok',
    '(( count > limit )) && echo high',
    'cmd1 > /tmp/stage1.log | grep ready',
    '',
  ])('returns undefined when stdout is not redirected: %s', (command) => {
    expect(detectShellOutputRedirectionTarget(command)).toBeUndefined();
  });

  it('strips control characters and caps overly long targets', () => {
    const target = `/tmp/\u001b[31m${'x'.repeat(250)}.log`;
    const detected = detectShellOutputRedirectionTarget(
      `node a.js > ${target}`,
    );
    expect(detected).toBeDefined();
    expect(detected).toContain('/tmp/');
    expect(detected).not.toContain('\u001b');
    expect(detected!.length).toBeLessThanOrEqual(MAX_REDIRECTION_TARGET_CHARS);
  });
});

describe.skipIf(process.platform === 'win32')(
  'sampleShellProcessHealth real child process',
  () => {
    it('samples live processState, cpuTimeMs, memoryBytes, and childProcesses for a spawned bash -> node tree', async () => {
      const child = spawn(
        'bash',
        [
          '-c',
          `"${process.execPath}" -e "setTimeout(() => {}, 30000); const end = Date.now() + 250; while (Date.now() < end) {}"; true`,
        ],
        {
          detached: true,
          stdio: 'ignore',
        },
      );
      spawnedChildren.push(child);
      expect(child.pid).toBeGreaterThan(0);

      let snapshot: Awaited<ReturnType<typeof sampleShellProcessHealth>>;
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        snapshot = await sampleShellProcessHealth(child.pid!);
        if (
          snapshot &&
          snapshot.childProcesses &&
          snapshot.childProcesses.some((proc) =>
            proc.command.includes('setTimeout'),
          ) &&
          (snapshot.cpuTimeMs ?? 0) > 0
        ) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(snapshot).toBeDefined();
      expect(snapshot!.memoryBytes).toBeGreaterThan(0);
      expect(['R', 'S', 'D']).toContain(snapshot!.processState);
      expect(snapshot!.cpuTimeMs).toBeGreaterThan(0);
      expect(snapshot!.childProcesses).toBeDefined();
      expect(snapshot!.childProcesses!.length).toBeGreaterThanOrEqual(1);
      const nodeChild = snapshot!.childProcesses!.find((proc) =>
        proc.command.includes('setTimeout'),
      );
      expect(nodeChild).toBeDefined();
      expect(nodeChild!.pid).not.toBe(child.pid);

      const exitPromise = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      killTree(child);
      await exitPromise;

      const afterExit = await sampleShellProcessHealth(child.pid!);
      expect(afterExit).toBeUndefined();
    });
  },
);
