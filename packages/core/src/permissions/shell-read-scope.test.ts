/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { isSubpath } from '../utils/paths.js';
import { splitCompoundCommandSegments } from './rule-parser.js';
import { isUnpromptedShellRead } from './shell-read-scope.js';

const shell = vi.hoisted(() => ({ type: 'bash', windows: false }));
vi.mock('../utils/shell-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/shell-utils.js')>()),
  getShellConfiguration: () => ({ shell: shell.type }),
  isWindows: () => shell.windows,
}));

let base: string;
let workspace: string;

const runs = (command: string, cwd = workspace) =>
  isUnpromptedShellRead(command, cwd, (file) => isSubpath(workspace, file));

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'read-scope-')));
  workspace = path.join(base, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'top'));
  fs.writeFileSync(path.join(workspace, 'notes.txt'), 'notes');
  fs.writeFileSync(path.join(base, 'secret.txt'), 'secret');
});

beforeEach(() => {
  vi.stubEnv('GREP_OPTIONS', undefined);
  vi.stubEnv('POSIXLY_CORRECT', undefined);
  vi.stubEnv('RIPGREP_CONFIG_PATH', undefined);
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

afterEach(() => {
  shell.type = 'bash';
  shell.windows = false;
  vi.unstubAllEnvs();
});

describe('isUnpromptedShellRead', () => {
  it('checks a single hyphen used as a file operand', async () => {
    const fileOperand = path.join(workspace, '-');
    const canRead = vi.fn((file: string) => file !== fileOperand);
    expect(await isUnpromptedShellRead('column -', workspace, canRead)).toBe(
      false,
    );
    expect(canRead).toHaveBeenCalledWith(fileOperand);
  });

  it.each([
    'ls',
    'pwd',
    'ls -la src 2>/dev/null',
    'ls src -la',
    'cat notes.txt -n',
    'ls missing 2>&1 | head -5',
    'cat notes.txt',
    'cat "notes.txt" \'src/a b.ts\'',
    'cat *.txt',
    'cat src/*/a.ts',
    'cat < notes.txt',
    'cat ./src/../notes.txt',
    'cat <<EOF\ntext\nEOF',
    'wc -l src/*.ts',
    'cd src && cat a.ts',
    'cd src && cd deep && ls',
    '(cd src && ls) | sort',
    'echo done $?',
    'LABEL=x',
    'echo ../notes.txt',
    'which node',
    'head -n 5 notes.txt',
    'find . -name "*.ts" -mtime 1',
    'sort -k2 -t, notes.txt',
    'du -sh --exclude=*.log .',
    'tree -L 2 src',
    'grep -rn --include=*.ts foo src',
    'grep -5 -A 3 -e ../foo notes.txt',
    'grep ../foo notes.txt',
    'grep foo src -m 1 --include "*.ts"',
    'grep -f src/patterns.txt notes.txt',
    'rg -n "^/api" src',
    'rg --files src',
    "sed -n '1,5p' notes.txt",
    "awk -F / '{print $1}' notes.txt",
    'git --version',
    'git status -sb',
    'git status -uno',
    'git diff -M50% -U3 main...HEAD -- src',
    "git log -5 --since '2 days ago' -S'../text' --format=%h",
    'git log -n 5 src',
    'git show HEAD:src/a.ts',
    'git grep -n /api -- src',
    'git blame -L 1,5 notes.txt',
    'git branch -a',
    'cat notes.txt \\\n  src/a.ts',
    'cat "~/notes.txt"',
  ])('runs %j', async (command) => {
    expect(await runs(command)).toBe(true);
  });

  it.each([
    // Not read-only
    'touch notes.txt',
    'ls > out.txt',
    'cat $(ls)',
    // Paths
    'cat ../secret.txt',
    'cat /etc/hosts',
    'cat ~/secret.txt',
    'cat ~root/secret.txt',
    'cat src/../../secret.txt',
    'cat "../secret.txt"',
    'cat ..""/secret.txt',
    "cat .'.'/secret.txt",
    'cat \\.\\./secret.txt',
    "cat $'../secret.txt'",
    "cat $'\\x2e./secret.txt'",
    'cat $"../secret.txt"',
    'cat notes.txt ../secret.txt',
    'cat notes.txt && cat ../secret.txt',
    'cat notes.txt | grep foo - ../secret.txt',
    'cat < ../secret.txt',
    'cat < $"../secret.txt"',
    'cat < $".."/secret.txt',
    'cat -- ../secret.txt',
    'grep -- -e ../secret.txt',
    'cat .\\\n./secret.txt',
    'ls # \\\ncat ../secret.txt',
    'du ..',
    'find .. -name x',
    'find -f..',
    'git diff ../secret.txt notes.txt',
    'git log -- ../secret.txt',
    // Wildcards
    'cat ../*',
    'cat ../s?cret.txt',
    'cat .*/secret.txt',
    'cat */../notes.txt',
    'cat .[.]/secret.txt',
    'cat */../../secret.txt',
    'grep ../* notes.txt',
    'echo ../*',
    'ls -*',
    // What only a run can resolve
    'cat $FILE',
    'cat "${FILE}"',
    'echo $TOKEN',
    'cat <<< "$TOKEN"',
    'cat src/{a,b}.ts',
    'cat {notes.txt,../secret.txt}',
    // Variables set for the rest of the command
    '{ PATH=.; }; cat notes.txt',
    '! PATH=.; cat notes.txt',
    // Directory changes
    'cd ..',
    'cd .. && cat secret.txt',
    'cd src && cat ../notes.txt',
    'cd src; cd deep; cat ../../../secret.txt',
    'cd',
    'cd -',
    'cd src top',
    'cd -P src',
    'cd sr* && ls',
    // Options
    'grep -f ../secret.txt notes.txt',
    'grep -f../secret.txt notes.txt',
    'grep -nf../secret.txt notes.txt',
    'grep --file=../secret.txt notes.txt',
    'grep --exclude-from=../secret.txt -r foo .',
    'grep -nB3 foo src',
    'grep -e foo ../secret.txt',
    'grep ../secret.txt -e foo',
    'grep foo src --include *.ts',
    'grep --context foo ../secret.txt',
    'grep -R foo .',
    'grep --unknown foo src',
    'rg -L foo',
    'rg --files ..',
    'rg --ignore-file ../secret.txt foo',
    'du -L .',
    'du -X ../secret.txt .',
    'wc --files0-from=notes.txt',
    'sort --files0-from=notes.txt',
    'sort --random-source=../secret.txt notes.txt',
    'tree -l',
    'ls -RL',
    'ls --dereference',
    'find -L . -name x',
    'find . -follow',
    'find -files0-from notes.txt',
    'git diff -O../secret.txt',
    'git diff -U ../secret.txt notes.txt',
    'git diff -C ../secret.txt notes.txt',
    'git ls-files -X ../secret.txt -o',
    'git blame --contents ../secret.txt notes.txt',
    'git shortlog',
    // Programs that read no options after the first operand
    'sed p notes.txt -e ../secret.txt',
    'cat notes.txt -n/../../secret.txt',
    'grep foo src --include=x/../../../secret.txt',
    "awk '{print}' notes.txt -v ../secret.txt",
    // `-l` takes no value on macOS
    'sed -l p ../secret.txt',
    // awk adds input files itself
    'awk \'BEGIN { ARGV[1] = "../secret.txt"; ARGC = 2 } { print }\'',
  ])('asks for %j', async (command) => {
    expect(await runs(command)).toBe(false);
  });

  it('checks the directory it runs in', async () => {
    expect(await runs('ls', path.join(workspace, 'src'))).toBe(true);
    expect(await runs('ls', base)).toBe(false);
    expect(await runs('cat workspace/notes.txt', base)).toBe(false);
    expect(await runs('pwd', base)).toBe(true);
  });

  it('asks for status expansion in file arguments and redirects', async () => {
    expect(await runs('head "$?"')).toBe(false);
    expect(await runs('cat < "$?"')).toBe(false);
    expect(await runs('echo $?')).toBe(true);
    expect(await runs("head '$?'")).toBe(true);
  });

  it('asks for grep with inherited options', async () => {
    vi.stubEnv('GREP_OPTIONS', '--ignore-case');
    expect(await runs('grep note notes.txt')).toBe(false);
  });

  it('asks for grep with an inherited change to option parsing', async () => {
    vi.stubEnv('POSIXLY_CORRECT', '');
    expect(await runs('grep note notes.txt')).toBe(false);
  });

  it('asks for inherited ripgrep configuration unless an option disables it', async () => {
    vi.stubEnv('RIPGREP_CONFIG_PATH', path.join(workspace, '.ripgreprc'));
    expect(await runs('rg note notes.txt')).toBe(false);
    expect(await runs('rg -e --no-config notes.txt')).toBe(false);
    expect(await runs('rg -- note --no-config')).toBe(false);
    expect(await runs('rg --no-config note notes.txt')).toBe(true);
  });

  it.each([
    ['sed -n p notes.txt -n', '-n'],
    ["awk '{print}' notes.txt -F ,", '-F'],
  ])('checks option-shaped file operands in %j', async (command, name) => {
    const canRead = vi.fn(() => true);
    expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(true);
    expect(canRead).toHaveBeenCalledWith(path.join(workspace, name));
  });

  it('expands ~ to the home directory', async () => {
    vi.spyOn(os, 'homedir').mockReturnValue(workspace);
    expect(await runs('cat ~/notes.txt')).toBe(true);
    expect(await runs('cd ~ && ls')).toBe(true);
    expect(await runs('cat ~/../secret.txt')).toBe(false);
    // Another user's home, not a name that continues this one.
    vi.mocked(os.homedir).mockReturnValue(path.join(base, 'work'));
    expect(await runs('cat ~space/notes.txt')).toBe(false);
    vi.mocked(os.homedir).mockRestore();
  });

  it('asks for a cd that CDPATH can redirect', async () => {
    vi.stubEnv('CDPATH', base);
    expect(await runs('cd src && ls')).toBe(false);
    expect(await runs('cd ./src && ls')).toBe(true);
  });

  it('stops following a long chain of cd', async () => {
    const chain = (length: number) =>
      Array.from({ length }, (_, i) => `cd d${i}`).join(' && ');
    expect(await runs(chain(5))).toBe(true);
    expect(await runs(chain(6))).toBe(false);
  });

  it.each(['cmd', 'powershell'])(
    'asks for characters that %s reads differently',
    async (type) => {
      shell.type = type;
      expect(await runs('git diff HEAD~1 -- src/a.ts')).toBe(true);
      const asks = [
        'cat ..\\secret.txt',
        'cat %FILE%',
        'cat ^../secret.txt',
        'cat notes.txt,../secret.txt',
        'ls -Path:../secret.txt',
        "cat 'a ../secret.txt '",
        'cat notes.txt; echo ../secret.txt',
      ];
      const results = await Promise.all(asks.map((command) => runs(command)));
      expect(asks.filter((_, i) => results[i])).toEqual([]);
    },
  );

  it('asks for absolute paths under Windows Bash', async () => {
    shell.windows = true;
    const filePath = path
      .join(workspace, 'notes.txt')
      .split(path.sep)
      .join('/');
    expect(await runs(`cat "${filePath}"`)).toBe(false);
    expect(await runs('cat notes.txt')).toBe(true);
  });

  it.each(['cmd', 'powershell'])(
    'asks for parent directory segments under Windows %s',
    async (type) => {
      shell.type = type;
      shell.windows = true;
      expect(await runs('cat src/../notes.txt')).toBe(false);
      expect(await runs('cat src/notes.txt')).toBe(true);
    },
  );

  it.each(['cmd', 'powershell'])(
    'allows a path-free command after an approved cd under Windows %s',
    async (type) => {
      shell.type = type;
      shell.windows = true;
      const next = type === 'cmd' ? 'whoami' : 'pwd';
      const command = `cd .. && ${next}`;
      const [cd] = splitCompoundCommandSegments(command);
      const canRead = (file: string) => isSubpath(workspace, file);
      expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(
        false,
      );
      expect(
        await isUnpromptedShellRead(command, workspace, canRead, [cd!]),
      ).toBe(true);
      expect(
        await isUnpromptedShellRead('cd .. && ls', workspace, canRead, [cd!]),
      ).toBe(false);
    },
  );

  it('checks Unix device spellings as paths under native PowerShell', async () => {
    shell.type = 'powershell';
    shell.windows = true;
    const entry = fs.lstatSync(workspace, { bigint: true });
    const lstat = vi.spyOn(fs, 'lstatSync').mockReturnValue(entry);
    try {
      const filePath = path.resolve(workspace, '/dev/null');
      const canRead = vi.fn((file: string) => file !== filePath);
      expect(
        await isUnpromptedShellRead('cat /dev/null', workspace, canRead),
      ).toBe(false);
      expect(canRead).toHaveBeenCalledWith(filePath);
    } finally {
      lstat.mockRestore();
    }
  });

  it('asks for a Windows share before resolving it or following a link to it', async () => {
    shell.type = 'powershell';
    shell.windows = true;
    const share = ['', '', 'example.invalid', 'fixtures'].join('/');
    const link = path.join(workspace, 'linked-notes');
    const entry = fs.lstatSync(workspace, { bigint: true });
    const linkEntry = Object.assign(fs.lstatSync(workspace, { bigint: true }), {
      isSymbolicLink: () => true,
    });
    const lstat = vi
      .spyOn(fs, 'lstatSync')
      .mockImplementation((file) => (file === link ? linkEntry : entry));
    const readlink = vi.spyOn(fs, 'readlinkSync').mockReturnValue(share);
    const realpath = vi
      .spyOn(fs.realpathSync, 'native')
      .mockImplementation((file) => String(file));
    const canRead = vi.fn(() => true);
    try {
      expect(await isUnpromptedShellRead('pwd', share, canRead)).toBe(false);
      expect(lstat).not.toHaveBeenCalled();
      expect(
        await isUnpromptedShellRead(
          `cat ${share}/notes.txt`,
          workspace,
          canRead,
        ),
      ).toBe(false);
      expect(
        await isUnpromptedShellRead('cat linked-notes', workspace, canRead),
      ).toBe(false);
      expect(readlink).toHaveBeenCalledWith(link);
      expect(
        lstat.mock.calls.every(
          ([file]) =>
            path.isAbsolute(file.toString()) &&
            !/^[\\/]{2}/.test(file.toString()),
        ),
      ).toBe(true);
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      lstat.mockRestore();
      readlink.mockRestore();
      realpath.mockRestore();
    }
  });

  // Creating a link needs extra rights on Windows.
  describe.skipIf(process.platform === 'win32')('links', () => {
    beforeAll(() => {
      const link = (target: string, name: string) =>
        fs.symlinkSync(target, path.join(workspace, name));
      link('../secret.txt', 'outside-file');
      link('..', 'outside');
      link('src/deep', 'inside');
      link('../missing.txt', 'dangling');
      link('../../src', 'src/deep/up');
      link('src/deep', 'into');
      fs.writeFileSync(path.join(workspace, 'src', 'notes.txt'), 'src notes');
      link('inside/../notes.txt', 'linked-notes');
      link('inside/./../notes.txt', 'linked-notes-dot');
      link('src/notes.txt', 'plain-notes');
    });

    it('asks on Windows for a link target that goes up after a name', async () => {
      shell.windows = true;
      expect(await runs('cat plain-notes')).toBe(true);
      expect(await runs('cat linked-notes')).toBe(false);
      expect(await runs('cat linked-notes-dot')).toBe(false);
    });

    it('stops on Windows at links that multiply with every level', async () => {
      shell.windows = true;
      const last = 16;
      for (let i = 0; i <= last; i++) {
        fs.symlinkSync(
          i === last ? '.' : `twice${i + 1}/twice${i + 1}`,
          path.join(workspace, `twice${i}`),
        );
      }
      const lstat = vi.spyOn(fs, 'lstatSync');
      try {
        expect(await runs('ls twice0')).toBe(false);
        expect(lstat.mock.calls.length).toBeLessThan(5_000);
      } finally {
        lstat.mockRestore();
      }
    });

    it('checks reads from the filesystem-resolved starting directory', async () => {
      const cwd = `${workspace}/inside/..`;
      const canRead = vi.fn(() => true);
      expect(await isUnpromptedShellRead('cat notes.txt', cwd, canRead)).toBe(
        true,
      );
      expect(canRead).toHaveBeenCalledWith(
        path.join(workspace, 'src', 'notes.txt'),
      );
    });

    it('checks both parent directories when Bash can inherit a logical cwd', async () => {
      const cwd = path.join(workspace, 'src', 'deep');
      const canRead = vi.fn(() => true);
      vi.stubEnv('PWD', path.join(workspace, 'inside'));
      expect(
        await isUnpromptedShellRead('cd .. && cat notes.txt', cwd, canRead),
      ).toBe(true);
      expect(canRead).toHaveBeenCalledWith(path.join(workspace, 'notes.txt'));
      expect(canRead).toHaveBeenCalledWith(
        path.join(workspace, 'src', 'notes.txt'),
      );

      canRead.mockClear();
      vi.stubEnv('PWD', path.join(workspace, 'top'));
      expect(
        await isUnpromptedShellRead('cd .. && cat notes.txt', cwd, canRead),
      ).toBe(true);
      expect(canRead).not.toHaveBeenCalledWith(
        path.join(workspace, 'notes.txt'),
      );
    });

    it('checks the filesystem-resolved target of a relative link', async () => {
      const canRead = vi.fn(() => true);
      expect(
        await isUnpromptedShellRead('cat linked-notes', workspace, canRead),
      ).toBe(true);
      expect(canRead).toHaveBeenCalledWith(
        path.join(workspace, 'src', 'notes.txt'),
      );
    });

    it('drops a link before .. in cd', async () => {
      const cwd = path.join(workspace, 'src', 'deep');
      expect(await runs('cat ../secret.txt', cwd)).toBe(true);
      expect(await runs('cd ../../into/.. && cat ../secret.txt', cwd)).toBe(
        false,
      );
    });

    it('follows a link before .. in cd if the path without it is missing', async () => {
      const cwd = path.join(workspace, 'src', 'deep');
      expect(await runs('cat ../../secret.txt', cwd)).toBe(true);
      expect(await runs('cd ./up/../top && cat ../../secret.txt', cwd)).toBe(
        false,
      );
    });

    it.each(['cat inside/a.ts', 'cat inside/../a.ts', 'cd inside && ls'])(
      'runs %j',
      async (command) => {
        expect(await runs(command)).toBe(true);
      },
    );

    it.each([
      'cat outside-file',
      'cat dangling',
      'cat outside/secret.txt',
      'cat outside/workspace/../secret.txt',
      // The link is followed before `..`, which a lexical check would drop.
      'cat inside/../../../secret.txt',
      'cat outside/../notes.txt',
      'cd outside && cat secret.txt',
      'cd inside && cat ../../../secret.txt',
    ])('asks for %j', async (command) => {
      expect(await runs(command)).toBe(false);
    });
  });
});
