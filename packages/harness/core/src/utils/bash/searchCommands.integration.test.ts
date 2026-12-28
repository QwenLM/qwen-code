/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SEARCH_SHELL_FUNCTIONS } from './searchCommands.js';

const exec = promisify(execFile);
const shells = ['/bin/bash', '/bin/zsh'];

describe.skipIf(process.platform === 'win32').each(shells)(
  'search command integration (%s)',
  (shell) => {
    let directory: string;

    beforeEach(async ({ skip }) => {
      if (!(await access(shell).then(() => true, () => false))) {
        skip(`${shell} is unavailable`);
      }
      if (!(await exec('rg', ['--version']).then(() => true, () => false))) {
        skip('ripgrep is unavailable');
      }
      directory = await mkdtemp(path.join(os.tmpdir(), 'shell-search-'));
    });

    afterEach(async () => {
      if (directory) await rm(directory, { recursive: true, force: true });
    });

    async function run(script: string): Promise<string> {
      const args = shell.endsWith('zsh') ? ['-f'] : ['--noprofile', '--norc'];
      const { stdout } = await exec(
        shell,
        [
          ...args,
          '-c',
          `function __qoder_search_rg { command rg "$@"; }\n${SEARCH_SHELL_FUNCTIONS}\n${script}`,
        ],
        { cwd: directory, env: { ...process.env, LC_ALL: 'C' } },
      );
      return stdout;
    }

    it('preserves ignore-case when suppressing recursive grep errors', async () => {
      await writeFile(path.join(directory, 'matches.txt'), 'FOO\nfoo\nother\n');
      expect(await run("grep -ris 'foo' .")).toBe(
        './matches.txt:FOO\n./matches.txt:foo\n',
      );
    });

    it.each([
      '-rc',
      '--recursive --count',
      '-rFc',
      '-rc --no-filename',
      '-rcq',
      '-rcl',
    ])(
      'keeps native zero counts, status and filtering with %s',
      async (options) => {
        await Promise.all([
          writeFile(path.join(directory, '.gitignore'), 'ignored.txt\n'),
          writeFile(path.join(directory, 'ignored.txt'), 'needle\n'),
          writeFile(path.join(directory, 'excluded.txt'), 'needle\n'),
          writeFile(path.join(directory, 'matches.txt'), 'needle\nneedle\n'),
          writeFile(path.join(directory, 'other.txt'), 'other\n'),
          writeFile(path.join(directory, '.empty.txt'), ''),
        ]);
        const output = await run(`
for pattern in needle missing; do
  native=$(command grep ${options} -- "$pattern" ./matches.txt ./other.txt ./.empty.txt)
  native_rc=$?
  wrapped=$(grep ${options} --include='*.txt' --exclude=excluded.txt -- "$pattern" .)
  wrapped_rc=$?
  [[ "$native_rc" == "$wrapped_rc" ]] || exit 52
  native=$(printf '%s\\n' "$native" | sort)
  wrapped=$(printf '%s\\n' "$wrapped" | sort)
  [[ "$native" == "$wrapped" ]] || exit 53
  printf '%s\\nstatus=%s\\n' "$wrapped" "$wrapped_rc"
done
`);
        expect(output).toContain('status=0\n');
        expect(output).toContain('status=1\n');
        if (options === '-rc') {
          expect(output).toContain('./.empty.txt:0\n');
          expect(output).toContain('./other.txt:0\n');
          expect(output).toContain('./matches.txt:2\n');
        }
      },
    );

    it.each([
      '-rEo',
      '--recursive --extended-regexp --only-matching',
      '-r -E --only-matching -n',
      '-ro --extended-regexp --no-filename',
      '-rEco',
      '-rEoq',
    ])('keeps native ERE extraction and filtering with %s', async (options) => {
      await Promise.all([
        writeFile(path.join(directory, '.gitignore'), 'ignored.txt\n'),
        writeFile(path.join(directory, 'ignored.txt'), 'ab\n'),
        writeFile(path.join(directory, 'excluded.txt'), 'ab\n'),
        writeFile(path.join(directory, 'matches.txt'), 'ab ab\nabb\n'),
        writeFile(path.join(directory, 'other.txt'), 'other\n'),
      ]);
      const output = await run(`
native=$(command grep ${options} -- 'a|ab' ./matches.txt ./other.txt)
native_rc=$?
wrapped=$(grep ${options} --include='*.txt' --exclude=excluded.txt -- 'a|ab' .)
wrapped_rc=$?
[[ "$native_rc" == "$wrapped_rc" ]] || exit 54
native=$(printf '%s\\n' "$native" | sort)
wrapped=$(printf '%s\\n' "$wrapped" | sort)
[[ "$native" == "$wrapped" ]] || exit 55
printf '%s\\nstatus=%s\\n' "$wrapped" "$wrapped_rc"
`);
      expect(output).toContain('status=0\n');
      if (options === '-rEo') {
        expect(output).toBe('./matches.txt:ab\n'.repeat(3) + 'status=0\n');
      }
    });

    it('combines includes with gitignore, searches hidden files and follows only -R links', async () => {
      await Promise.all([
        writeFile(path.join(directory, '.gitignore'), 'ignored.ts\ngenerated/\n'),
        writeFile(path.join(directory, 'visible.ts'), 'matching text\n'),
        writeFile(path.join(directory, '.hidden.ts'), 'matching text\n'),
        writeFile(path.join(directory, 'ignored.ts'), 'matching text ignored only\n'),
        writeFile(path.join(directory, 'visible.txt'), 'matching text\n'),
        mkdir(path.join(directory, 'generated')),
        mkdir(path.join(directory, 'scan')),
        mkdir(path.join(directory, 'link-target')),
      ]);
      await Promise.all([
        writeFile(path.join(directory, 'generated', 'out.ts'), 'matching text\n'),
        writeFile(path.join(directory, 'link-target', 'link.txt'), 'linked text\n'),
      ]);
      await symlink('../link-target', path.join(directory, 'scan', 'linked'), 'dir');
      const output = await run(`
grep -RIl --include='*.ts' 'matching text' .
grep -REl 'linked (text|other)' scan
grep -rl 'linked text' scan
printf 'no-follow=%s\\n' "$?"
grep -Rq 'ignored only' .
printf 'status=%s\\n' "$?"
grep -l 'ignored only' ignored.ts
`);
      expect(output.trim().split('\n').sort()).toEqual([
        './.hidden.ts',
        './visible.ts',
        'ignored.ts',
        'no-follow=1',
        'scan/linked/link.txt',
        'status=1',
      ]);
    });

    it.each(['--include=a,b.txt', '--include=a:b.txt', '--exclude=a,b.txt', '--exclude=a:b.txt'])(
      'delegates %s to native grep without reinterpreting the glob',
      async (option) => {
        await Promise.all([
          writeFile(path.join(directory, '.gitignore'), '*.txt\n'),
          writeFile(path.join(directory, 'a,b.txt'), 'needle\n'),
          writeFile(path.join(directory, 'a:b.txt'), 'needle\n'),
          writeFile(path.join(directory, 'plain.txt'), 'needle\n'),
        ]);
        const output = await run(`
native=$(command grep -rl '${option}' needle . | sort)
wrapped=$(grep -rl '${option}' needle . | sort)
[[ "$native" == "$wrapped" && -n "$wrapped" ]] || exit 50
printf '%s' "$wrapped"
`);
        expect(output).toContain('.txt');
      },
    );

    it('keeps native BRE matching and text-mode binary input in the walker fallback', async () => {
      await writeFile(path.join(directory, 'binary.txt'), Buffer.from('foo(foo)\0tail\n'));
      const output = await run(`
native=$(command grep -ra 'foo(foo)' .)
wrapped=$(grep -ra 'foo(foo)' .)
[[ "$native" == "$wrapped" && -n "$wrapped" ]] || exit 51
grep -rIa 'foo(foo)' . >/dev/null
printf 'text=%s\\n' "$?"
grep -raI 'foo(foo)' . >/dev/null
printf 'binary-skip=%s\\n' "$?"
`);
      expect(output).toBe('text=0\nbinary-skip=1\n');
    });

    it('finds hidden and ignored regular files while delegating other predicates', async () => {
      await Promise.all([
        writeFile(path.join(directory, '.gitignore'), 'ignored.ts\n'),
        writeFile(path.join(directory, 'ignored.ts'), ''),
        writeFile(path.join(directory, '.hidden.TS'), ''),
        mkdir(path.join(directory, 'nested.ts')),
      ]);
      await writeFile(path.join(directory, 'nested.ts', 'nested.ts'), '');
      await symlink('ignored.ts', path.join(directory, 'link.ts'));
      const output = await run(`
find . -maxdepth 1 -type f -iname '*.ts' -print0
find . -name nested.ts -type d -print0
find . -type f -name missing.ts
printf 'status=%s\\0' "$?"
`);
      expect(output.split('\0').sort()).toEqual([
        '', './.hidden.TS', './ignored.ts', './nested.ts', 'status=0',
      ]);
    });
  },
);
