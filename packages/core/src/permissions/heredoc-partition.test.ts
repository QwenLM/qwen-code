/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { expectWithinLatencyBudget } from '../test-utils/latency-budget.js';
import { splitCompoundCommand } from './rule-parser.js';
import {
  partitionDataSinkHeredocs,
  trimBashSpaces,
} from './heredoc-partition.js';

const shellTypeMock = vi.hoisted(() => ({
  value: 'bash' as 'bash' | 'cmd' | 'powershell',
}));

vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () => ({
      ...actual.getShellConfiguration(),
      shell: shellTypeMock.value,
    }),
  };
});

beforeEach(() => {
  shellTypeMock.value = 'bash';
});

describe('partitionDataSinkHeredocs', () => {
  it('partitions standalone cat/tee quoted-delimiter data-sink heredocs', () => {
    const cmd = [
      "cat <<'EOF' > /tmp/probe.mjs",
      "import fs from 'node:fs';",
      "const repo = 'cd /work/mini-repo';",
      'EOF',
      'node /tmp/probe.mjs',
    ].join('\n');

    const res = partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo');
    expect(res).toEqual({
      outerCommands: ["cat <<'EOF' > /tmp/probe.mjs", 'node /tmp/probe.mjs'],
      outerWithoutBodies: [
        "cat <<'EOF' > /tmp/probe.mjs",
        'EOF',
        'node /tmp/probe.mjs',
      ].join('\n'),
      bodies: [
        [
          "import fs from 'node:fs';",
          "const repo = 'cd /work/mini-repo';",
          'EOF',
        ].join('\n'),
      ],
    });
  });

  it('accepts tee, /bin/cat, double-quoted delimiter, <<-, standard FD dups, >|, and safe preceding commands', () => {
    expect(
      partitionDataSinkHeredocs(
        'mkdir -p /tmp/d && cd /tmp/d && grep -q foo /etc/hosts && /usr/bin/tee -a out.json <<"JSON" >/dev/null 2>&1\n{"ok":true}\nJSON',
        'run_shell_command',
        '/repo',
      ),
    ).toEqual({
      outerCommands: [
        'mkdir -p /tmp/d',
        'cd /tmp/d',
        'grep -q foo /etc/hosts',
        '/usr/bin/tee -a out.json <<"JSON" >/dev/null 2>&1',
      ],
      outerWithoutBodies:
        'mkdir -p /tmp/d && cd /tmp/d && grep -q foo /etc/hosts && /usr/bin/tee -a out.json <<"JSON" >/dev/null 2>&1\nJSON',
      bodies: ['{"ok":true}\nJSON'],
    });

    expect(
      partitionDataSinkHeredocs(
        'echo "build 123 #x" && /bin/cat <<-\'EOF\' >| /tmp/out.txt\n\thello\n\tEOF',
        'run_shell_command',
        '/repo',
      ),
    ).toEqual({
      outerCommands: [
        'echo "build 123 #x"',
        "/bin/cat <<-'EOF' >| /tmp/out.txt",
      ],
      outerWithoutBodies:
        'echo "build 123 #x" && /bin/cat <<-\'EOF\' >| /tmp/out.txt\nEOF',
      bodies: ['\thello\n\tEOF'],
    });
  });

  it('returns null on any CR (pure CRLF, mixed LF/CRLF, or bare CR) to preserve Bash \\r word semantics', () => {
    for (const cmd of [
      "cat <<'EOF' > /tmp/a.txt\r\nhello\r\nEOF",
      "cat <<'EOF' > /tmp/a.txt\nhello\r\nEOF",
      "cat <<'EOF' > /tmp/a.txt\rhello\nEOF",
    ]) {
      expect(
        partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo'),
      ).toBeNull();
    }
  });

  it('partitions back-to-back data-sink heredocs but rejects an unsafe command between two heredocs', () => {
    const twoSafe = [
      "cat <<'A' > /tmp/a.txt",
      'one',
      'A',
      "cat <<'B' > /tmp/b.txt",
      'two',
      'B',
    ].join('\n');
    const res = partitionDataSinkHeredocs(
      twoSafe,
      'run_shell_command',
      '/repo',
    );
    expect(res).toEqual({
      outerCommands: ["cat <<'A' > /tmp/a.txt", "cat <<'B' > /tmp/b.txt"],
      outerWithoutBodies: [
        "cat <<'A' > /tmp/a.txt",
        'A',
        "cat <<'B' > /tmp/b.txt",
        'B',
      ].join('\n'),
      bodies: ['one\nA', 'two\nB'],
    });

    const unsafeMiddle = [
      "cat <<'A' > /tmp/a.txt",
      'one',
      'A',
      'mkfifo /tmp/f',
      "cat <<'B' > /tmp/f",
      'two',
      'B',
    ].join('\n');
    expect(
      partitionDataSinkHeredocs(unsafeMiddle, 'run_shell_command', '/repo'),
    ).toBeNull();
  });

  it.each([
    ['non-heredoc command', 'echo hi && ls -la', '/repo'],
    ['monitor tool', "cat <<'EOF' > /tmp/a\nhi\nEOF", '/repo', 'monitor'],
    ['executed bash heredoc', "bash <<'EOF'\necho hi\nEOF", '/repo'],
    ['executed sh heredoc', "sh -s <<'EOF'\necho hi\nEOF", '/repo'],
    ['unquoted delimiter', 'cat <<EOF > /tmp/a\n$(id)\nEOF', '/repo'],
    ['here-string <<<', "cat <<<'hello'\n", '/repo'],
    ['unclosed heredoc', "cat <<'EOF' > /tmp/a\nhello", '/repo'],
    ['piped cat to bash', "cat <<'EOF' | bash\necho hi\nEOF", '/repo'],
    [
      'same-line trailing command',
      "cat <<'EOF' > /tmp/a && echo hi\nhi\nEOF",
      '/repo',
    ],
    [
      'multiple heredocs on one line',
      "cat <<'A' <<'B' > /tmp/a\nx\nA\ny\nB",
      '/repo',
    ],
    ['bare background &', "echo hi & cat <<'EOF' > /tmp/a\nhi\nEOF", '/repo'],
    ['non-standard FD dup >&3', "cat <<'EOF' >&3\nhi\nEOF", '/repo'],
    ['non-standard FD dup <&3', "cat <<'EOF' <&3\nhi\nEOF", '/repo'],
    ['direct /dev/fd/3 target', "cat <<'EOF' > /dev/fd/3\nhi\nEOF", '/repo'],
    [
      'direct /proc/self/fd/3 target',
      "tee /proc/self/fd/3 <<'EOF'\nhi\nEOF",
      '/repo',
    ],
    [
      'normalized /tmp/../dev/fd/3 target',
      "cat <<'EOF' > /tmp/../dev/fd/3\nhi\nEOF",
      '/repo',
    ],
    ['relative dev/fd/3 from root cwd', "cat <<'EOF' > dev/fd/3\nhi\nEOF", '/'],
    [
      'relative dev/fd/3 after cd /',
      "cd / && cat <<'EOF' > dev/fd/3\nhi\nEOF",
      '/repo',
    ],
    [
      'relative proc/self/fd/3 after cd /dev/..',
      "cd /dev/.. && tee proc/self/fd/3 <<'EOF'\nhi\nEOF",
      '/repo',
    ],
    [
      'read-write <> dev/fd/3 after cd /',
      "cd / && cat <<'EOF' <> dev/fd/3\nhi\nEOF",
      '/repo',
    ],
    [
      'cd /dev preceding heredoc',
      "cd /dev && cat <<'EOF' > fd/3\nhi\nEOF",
      '/repo',
    ],
    ['cwd inside /proc', "cat <<'EOF' > fd/3\nhi\nEOF", '/proc/self'],
    ['tilde path ~/fd/3', "cat <<'EOF' > ~/fd/3\nhi\nEOF", '/repo'],
    ['glob target /dev/f?/3', "tee /dev/f?/3 <<'EOF'\nhi\nEOF", '/repo'],
    [
      'preceding mkfifo',
      "mkfifo /tmp/f && cat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    [
      'preceding ln -s',
      "ln -s /dev/fd/3 /tmp/l && cat <<'EOF' > /tmp/l\nhi\nEOF",
      '/repo',
    ],
    [
      'preceding cp -s',
      "cp -s /dev/fd/3 /tmp/l && cat <<'EOF' > /tmp/l\nhi\nEOF",
      '/repo',
    ],
    [
      'preceding git',
      "git -C .s diff && cat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    [
      'preceding rg',
      "rg --pre sh x /tmp/a && cat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    ['preceding env', "env cat <<'EOF' > /tmp/f\nhi\nEOF", '/repo'],
    ['preceding printf', "printf hi && cat <<'EOF' > /tmp/f\nhi\nEOF", '/repo'],
    ['leading env assignment', "FOO=1 cat <<'EOF' > /tmp/f\nhi\nEOF", '/repo'],
    ['leading redirection', ">/tmp/f cat <<'EOF'\nhi\nEOF", '/repo'],
    ['quoted command head', "'cat' <<'EOF' > /tmp/f\nhi\nEOF", '/repo'],
    ['unquoted comment', "cat <<'EOF' > /tmp/f # note\nhi\nEOF", '/repo'],
    [
      'command substitution in outer line',
      'echo "$(date)" && cat <<\'EOF\' > /tmp/f\nhi\nEOF',
      '/repo',
    ],
    [
      'backtick in outer line',
      "echo `date` && cat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    ['backslash in outer line', "cat <<'EOF' > /tmp/a\\ b\nhi\nEOF", '/repo'],
    [
      'double-quoted expansion in outer line',
      'echo "$USER" && cat <<\'EOF\' > /tmp/f\nhi\nEOF',
      '/repo',
    ],
    ['bare cd before heredoc', "cd && cat <<'EOF' > out.txt\nhi\nEOF", '/repo'],
    ['cd - before heredoc', "cd - && cat <<'EOF' > out.txt\nhi\nEOF", '/repo'],
    [
      'cd -P physical symlink traversal before heredoc',
      "cd -P /tmp/sym/.. && cat <<'EOF' > fd/3\nhi\nEOF",
      '/repo',
    ],
    [
      'leading vertical tab \\vcat (Bash word char, not whitespace)',
      "\vcat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    [
      'standalone \\v line preceding heredoc',
      "\v\ncat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    ['leading form-feed \\fcat', "\fcat <<'EOF' > /tmp/f\nhi\nEOF", '/repo'],
    ['leading NBSP \\u00a0cat', "\u00a0cat <<'EOF' > /tmp/f\nhi\nEOF", '/repo'],
    [
      'leading line separator \\u2028cat',
      "\u2028cat <<'EOF' > /tmp/f\nhi\nEOF",
      '/repo',
    ],
    [
      'trailing non-ASCII whitespace redirect target',
      "cat <<'EOF' > /tmp/a\nhi\nEOF\necho hi >\v",
      '/repo',
    ],
    ['malformed >>&1 redirect', "cat <<'EOF' >>&1\nhi\nEOF", '/repo'],
    ['malformed <>&1 redirect', "cat <<'EOF' <>&1\nhi\nEOF", '/repo'],
    ['malformed &>| redirect', "cat <<'EOF' &>| /tmp/a\nhi\nEOF", '/repo'],
    ['malformed >>| redirect', "cat <<'EOF' >>| /tmp/a\nhi\nEOF", '/repo'],
    ['malformed <>| redirect', "cat <<'EOF' <>| /tmp/a\nhi\nEOF", '/repo'],
    ['malformed &>&1 redirect', "cat <<'EOF' &>&1\nhi\nEOF", '/repo'],
    [
      'double semicolon ;;',
      "echo hi ;; cat <<'EOF' > /tmp/a\nhi\nEOF",
      '/repo',
    ],
    [
      'single-quoted backslash in outer header (R3-1)',
      "cat <<'EOF' > '/tmp/a\\' ' && rm -rf /tmp/x'\nhello\nEOF",
      '/repo',
    ],
    [
      'single-quoted backslash in trailing outer line (R3-1)',
      "cat <<'EOF' > /tmp/a\nhello\nEOF\necho 'a\\' ' && rm -rf /tmp/x'",
      '/repo',
    ],
    [
      'Bash virtual network /dev/tcp target',
      "cat <<'EOF' > /dev/tcp/127.0.0.1/80\nhi\nEOF",
      '/repo',
    ],
    [
      'Bash virtual network /dev/udp target',
      "cat <<'EOF' > /dev/udp/127.0.0.1/53\nhi\nEOF",
      '/repo',
    ],
    [
      'path traversal through /usr/bin/../../ in preceding command (R4-1)',
      "/usr/bin/../../tmp/evil/echo && cat <<'EOF' > /tmp/pipe\nhi\nEOF",
      '/repo',
    ],
    [
      'path traversal through /bin/../ in preceding command (R4-1)',
      "/bin/../tmp/evil/true && cat <<'EOF' > /tmp/pipe\nhi\nEOF",
      '/repo',
    ],
    [
      'nested subdirectory /bin/sub/echo in preceding command (R4-1)',
      "/bin/sub/echo && cat <<'EOF' > /tmp/pipe\nhi\nEOF",
      '/repo',
    ],
    [
      'external /usr/bin/cd path instead of bare cd builtin (R4-1)',
      "/usr/bin/cd /tmp && cat <<'EOF' > out.txt\nhi\nEOF",
      '/repo',
    ],
    [
      'trailing slash /bin/echo/ in preceding command (R4-1)',
      "/bin/echo/ && cat <<'EOF' > /tmp/a\nhi\nEOF",
      '/repo',
    ],
    // R3-3: `/dev/stdin`, `/dev/stdout`, `/dev/stderr` aliases.
    [
      'direct /dev/stdin target (R3-3)',
      "cat <<'EOF' > /dev/stdin\nhi\nEOF",
      '/repo',
    ],
    [
      'direct /dev/stdout target (R3-3)',
      "cat <<'EOF' > /dev/stdout\nhi\nEOF",
      '/repo',
    ],
    [
      'direct /dev/stderr target (R3-3)',
      "tee /dev/stderr <<'EOF'\nhi\nEOF",
      '/repo',
    ],
    [
      'normalized /dev/fd/../stderr target (R3-3)',
      "cat <<'EOF' > /dev/fd/../stderr\nhi\nEOF",
      '/repo',
    ],
    [
      'relative dev/stdout from cd / (R3-3)',
      "cd / && cat <<'EOF' > dev/stdout\nhi\nEOF",
      '/repo',
    ],
    // R3-6: isolated guard rows (each fails when its own guard is removed).
    [
      'cd /dev with absolute safe target isolates trackedCwds fence (R3-6a)',
      "cd /dev && cat <<'EOF' > /tmp/a\nhi\nEOF",
      '/repo',
    ],
    [
      'cd /proc with absolute safe target isolates trackedCwds fence (R3-6a)',
      "cd /proc && cat <<'EOF' > /tmp/a\nhi\nEOF",
      '/repo',
    ],
    [
      'brace expansion outside /dev isolates {} disallow (R3-6b)',
      "cat <<'EOF' > /tmp/{a,b}\nhi\nEOF",
      '/repo',
    ],
    [
      'brace range inside /dev isolates {} disallow (R3-6b)',
      "cat <<'EOF' > /dev/{f..f}d/3\nhi\nEOF",
      '/repo',
    ],
    [
      'bracket glob outside /dev isolates [] disallow (R3-6b)',
      "cat <<'EOF' > /tmp/out[0]\nhi\nEOF",
      '/repo',
    ],
    [
      'asterisk glob outside /dev isolates * disallow (R3-6b)',
      "cat <<'EOF' > /tmp/out*\nhi\nEOF",
      '/repo',
    ],
    [
      'question-mark glob outside /dev isolates ? disallow (R3-6b)',
      "cat <<'EOF' > /tmp/out?\nhi\nEOF",
      '/repo',
    ],
    [
      'pre-operator redirect target to /dev/fd/3 (R3-6c)',
      "cat > /dev/fd/3 <<'EOF'\nhi\nEOF",
      '/repo',
    ],
    [
      'pre-operator redirect target to /dev/stdout (R3-6c)',
      "cat > /dev/stdout <<'EOF'\nhi\nEOF",
      '/repo',
    ],
    [
      'non-allowlisted /tmp/evil/cat sink binary (R3-6d)',
      "/tmp/evil/cat <<'EOF' > /tmp/a\nhi\nEOF",
      '/repo',
    ],
    [
      'relative ./cat sink binary (R3-6d)',
      "./cat <<'EOF' > /tmp/a\nhi\nEOF",
      '/repo',
    ],
    [
      'non-allowlisted /usr/local/bin/tee sink binary (R3-6d)',
      "/usr/local/bin/tee /tmp/a <<'EOF'\nhi\nEOF",
      '/repo',
    ],
  ])(
    'returns null for %s',
    (_label, cmd, cwd, toolName = 'run_shell_command') => {
      expect(partitionDataSinkHeredocs(cmd, toolName, cwd)).toBeNull();
    },
  );

  it('folds case for /dev and /proc fences on case-insensitive platforms (R3-2)', () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      for (const cmd of [
        "cat <<'EOF' > /DEV/FD/3\nhi\nEOF",
        "cat <<'EOF' > /Proc/self/fd/3\nhi\nEOF",
        "cat <<'EOF' > /DEV/STDOUT\nhi\nEOF",
        "cd /DEV && cat <<'EOF' > fd/3\nhi\nEOF",
        "cd /DEV && cat <<'EOF' > /tmp/a\nhi\nEOF",
        "cd /PROC && cat <<'EOF' > /tmp/a\nhi\nEOF",
      ]) {
        expect(
          partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo'),
        ).toBeNull();
      }
      // /dev/null (and /DEV/NULL) remains accepted.
      expect(
        partitionDataSinkHeredocs(
          "tee /tmp/out.txt <<'EOF' >/DEV/NULL\nhi\nEOF",
          'run_shell_command',
          '/repo',
        ),
      ).not.toBeNull();

      // Case-sensitive Linux keeps distinguishing a literal `/DEV/FD/3` path.
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(
        partitionDataSinkHeredocs(
          "cat <<'EOF' > /DEV/FD/3\nhi\nEOF",
          'run_shell_command',
          '/repo',
        ),
      ).not.toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('folds case on win32 too, where Git Bash still reports shell bash (R4-7)', () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      for (const cmd of [
        "cat <<'EOF' > /DEV/FD/3\nhi\nEOF",
        "cat <<'EOF' > /DEV/STDOUT\nhi\nEOF",
        "cd /DEV && cat <<'EOF' > fd/3\nhi\nEOF",
        "cd /PROC && cat <<'EOF' > /tmp/a\nhi\nEOF",
      ]) {
        expect(
          partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo'),
        ).toBeNull();
      }
      expect(
        partitionDataSinkHeredocs(
          "tee /tmp/out.txt <<'EOF' >/DEV/NULL\nhi\nEOF",
          'run_shell_command',
          '/repo',
        ),
      ).not.toBeNull();
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('pins both sides of MAX_TRACKED_CWDS (R4-8)', () => {
    const cds = (n: number) =>
      Array.from({ length: n }, (_, i) => `cd /a${i + 1}`).join(' && ');
    const sink = "cat <<'EOF' > /tmp/out.txt\nhi\nEOF";

    // Base cwd plus seven `cd`s fills the bound exactly.
    expect(
      partitionDataSinkHeredocs(
        `${cds(7)} && ${sink}`,
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();

    // One more distinct cwd exceeds it and must bail.
    for (const n of [8, 9, 40]) {
      expect(
        partitionDataSinkHeredocs(
          `${cds(n)} && ${sink}`,
          'run_shell_command',
          '/repo',
        ),
      ).toBeNull();
    }
  });

  it('resolves relative cd targets against each tracked cwd and carries them across lines (R4-9)', () => {
    // `../dev` from /repo is /dev, so the relative sink lands on /dev/fd/3.
    expect(
      partitionDataSinkHeredocs(
        "cd ../dev && cat <<'EOF' > fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();

    // The same cd on its own line must still be tracked for the heredoc below.
    expect(
      partitionDataSinkHeredocs(
        "cd /dev\ncat <<'EOF' > fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cd ../dev\ncat <<'EOF' > fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();

    // Accept direction: a relative cd into a plain subdirectory stays safe.
    for (const cmd of [
      "cd sub && cat <<'EOF' > out.txt\nhi\nEOF",
      "cd sub\ncat <<'EOF' > out.txt\nhi\nEOF",
    ]) {
      expect(
        partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo'),
      ).not.toBeNull();
    }
  });

  it('fences all /dev targets other than /dev/null, including terminal devices (R5-17)', () => {
    for (const cmd of [
      "cat <<'EOF' > /dev/tty\nhi\nEOF",
      "cat <<'EOF' > /dev/console\nhi\nEOF",
      "cat <<'EOF' > /dev/pts/3\nhi\nEOF",
      "tee /dev/tty <<'EOF'\nhi\nEOF",
      "cat <<'EOF' 1<>/dev/tty\nhi\nEOF",
    ]) {
      expect(
        partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo'),
      ).toBeNull();
    }

    const originalPlatform = process.platform;
    try {
      for (const platform of ['darwin', 'win32'] as const) {
        Object.defineProperty(process, 'platform', { value: platform });
        expect(
          partitionDataSinkHeredocs(
            "cat <<'EOF' > /DEV/TTY\nhi\nEOF",
            'run_shell_command',
            '/repo',
          ),
        ).toBeNull();
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }

    // /dev/null stays accepted as a discard sink.
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > /dev/null\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();
  });

  it('pins all six R5-22 partitioner guards in both reject and accept directions', () => {
    // 1. `;` and `||` outer segment splits.
    const semi = partitionDataSinkHeredocs(
      "mkdir -p /tmp/d; cat <<'EOF' > out.txt\nhi\nEOF",
      'run_shell_command',
      '/repo',
    );
    expect(semi?.outerCommands).toEqual([
      'mkdir -p /tmp/d',
      "cat <<'EOF' > out.txt",
    ]);
    const orChain = partitionDataSinkHeredocs(
      "grep -q foo /etc/hosts || true && cat <<'EOF' > /tmp/a\nhi\nEOF",
      'run_shell_command',
      '/repo',
    );
    expect(orChain?.outerCommands).toEqual([
      'grep -q foo /etc/hosts',
      'true',
      "cat <<'EOF' > /tmp/a",
    ]);

    // 2. `&>` / `&>>` target pushed into the device fence, while normal targets accept.
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' &>/dev/fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' &>>/dev/fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' &>/tmp/ok.txt\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();

    // 3. False half of `<<-` tab strip: plain `<<` must NOT close on `\tEOF`.
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > /tmp/a\nhi\n\tEOF\nrm -rf /tmp/x",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    const tabbedNonStrip = partitionDataSinkHeredocs(
      "cat <<'EOF' > /tmp/a\nhi\n\tEOF\nrm -rf /tmp/x\nEOF",
      'run_shell_command',
      '/repo',
    );
    expect(tabbedNonStrip?.outerCommands).toEqual(["cat <<'EOF' > /tmp/a"]);
    expect(tabbedNonStrip?.bodies).toEqual(['hi\n\tEOF\nrm -rf /tmp/x\nEOF']);

    // 4. `cd --` and `cd -L` accept branches (and still track cwd for fences).
    expect(
      partitionDataSinkHeredocs(
        "cd -- sub && cat <<'EOF' > out.txt\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cd -L sub && cat <<'EOF' > out.txt\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cd -- ../dev && cat <<'EOF' > fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cd -L ../dev && cat <<'EOF' > fd/3\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();

    // 5. In-quote backtick and `$` guards in double quotes (single quotes stay literal).
    expect(
      partitionDataSinkHeredocs(
        'cat <<\'EOF\' > "`echo /dev/fd/3`"\nhi\nEOF',
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        'cat <<\'EOF\' > "$HOME/x"\nhi\nEOF',
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > '/tmp/$literal'\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > '/tmp/`literal`'\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();

    // 6. `baseCwd || '/'` fallback when `baseCwd` is empty.
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > dev/fd/3\nhi\nEOF",
        'run_shell_command',
        '',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > out.txt\nhi\nEOF",
        'run_shell_command',
        '',
      ),
    ).not.toBeNull();
  });

  it('pins R4 deferred coverage: segmentation agreement, exact-path preceding commands, readWord dequoting, and remaining outer guards', () => {
    // R4-deferred #1: `scanOuterLine` segmentation matches `splitCompoundCommand`.
    for (const cmd of [
      "mkdir -p /tmp/d; grep -q foo /etc/hosts || true && cat <<'EOF' > /tmp/a\nhi\nEOF",
      'echo "a && b; c || d" && cat <<\'EOF\' > /tmp/a\nhi\nEOF',
      "cd sub\ncat <<'EOF' > out.txt\nhi\nEOF\necho done",
    ]) {
      const part = partitionDataSinkHeredocs(cmd, 'run_shell_command', '/repo');
      expect(part).not.toBeNull();
      const splitOuter = splitCompoundCommand(part!.outerWithoutBodies).filter(
        (seg) => seg !== 'EOF',
      );
      expect(part!.outerCommands).toEqual(splitOuter);
    }

    // R4-deferred #4: exact-path preceding-command allowlist accept direction.
    for (const prefix of [
      '/bin/mkdir -p /tmp/d',
      '/usr/bin/mkdir -p /tmp/d',
      '/bin/echo hi',
      '/usr/bin/echo hi',
      '/usr/bin/grep -q foo /etc/hosts',
      '/bin/true',
      '/usr/bin/true',
    ]) {
      const part = partitionDataSinkHeredocs(
        `${prefix} && cat <<'EOF' > /tmp/a\nhi\nEOF`,
        'run_shell_command',
        '/repo',
      );
      expect(part?.outerCommands[0]).toBe(prefix);
    }

    // R4-deferred #5: quoted path tokens exercise the `readWord` dequoting seam.
    for (const bad of [
      'cat <<\'EOF\' > "/dev/fd/3"\nhi\nEOF',
      "cat <<'EOF' > '/dev/stdout'\nhi\nEOF",
      "cat <<'EOF' > '/dev/tty'\nhi\nEOF",
      "cd '/dev' && cat <<'EOF' > 'fd/3'\nhi\nEOF",
      'tee "/dev/fd/3" <<\'EOF\'\nhi\nEOF',
    ]) {
      expect(
        partitionDataSinkHeredocs(bad, 'run_shell_command', '/repo'),
      ).toBeNull();
    }
    for (const ok of [
      "cat <<'EOF' > '/tmp/safe out.txt'\nhi\nEOF",
      'tee "/tmp/safe out.txt" <<\'EOF\'\nhi\nEOF',
    ]) {
      expect(
        partitionDataSinkHeredocs(ok, 'run_shell_command', '/repo'),
      ).not.toBeNull();
    }

    // Additional outer guards: `>&0` rejected while `<&0` accepted, trailing
    // glued token after delimiter, empty/unknown cd args, quoted tilde,
    // unsafe preceding line before a later heredoc, and blank lines.
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' >&0 > /tmp/a\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' <&0 > /tmp/a\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF'foo > /tmp/a\nhi\nEOFfoo",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cd '' && cat <<'EOF' > /tmp/a\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cd -x sub && cat <<'EOF' > /tmp/a\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > '~/x'\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "node a.js\ncat <<'EOF' > /tmp/a\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
    expect(
      partitionDataSinkHeredocs(
        "\n  \ncat <<'EOF' > /tmp/a\nhi\nEOF\n\n",
        'run_shell_command',
        '/repo',
      ),
    ).not.toBeNull();
  });

  it('returns null when shell is not bash', () => {
    shellTypeMock.value = 'powershell';
    expect(
      partitionDataSinkHeredocs(
        "cat <<'EOF' > /tmp/a\nhi\nEOF",
        'run_shell_command',
        '/repo',
      ),
    ).toBeNull();
  });
});

describe('trimBashSpaces', () => {
  it('trims only ASCII spaces and tabs while preserving other whitespace and interior spacing', () => {
    expect(trimBashSpaces('  \t hello \t world \t  ')).toBe('hello \t world');
    expect(trimBashSpaces('   \t\t  ')).toBe('');
    expect(trimBashSpaces('')).toBe('');
    expect(trimBashSpaces('\vcat\v')).toBe('\vcat\v');
    expect(trimBashSpaces('\fcat\f')).toBe('\fcat\f');
    expect(trimBashSpaces('\rcat\r')).toBe('\rcat\r');
    expect(trimBashSpaces('\u00a0cat\u00a0')).toBe('\u00a0cat\u00a0');
    expect(trimBashSpaces('\u2028cat\u2029')).toBe('\u2028cat\u2029');
  });

  it('runs in linear/O(1)-interior time on wide fixed-width whitespace gaps', () => {
    const wide = `colA${' '.repeat(50_000)}colB`;
    const padded = `  \t${wide}\t  `;
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) {
      expect(trimBashSpaces(padded)).toBe(wide);
    }
    expectWithinLatencyBudget(performance.now() - t0, 100, {
      poolMultiplier: 20,
    });
  });
});
