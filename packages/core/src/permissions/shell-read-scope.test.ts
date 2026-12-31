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
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '../config/config.js';
import { canReadWithoutApproval } from '../tools/file-read-permission.js';
import { ToolNames } from '../tools/tool-names.js';
import { isSubpath } from '../utils/paths.js';
import { PermissionManager } from './permission-manager.js';
import {
  isUnpromptedShellRead,
  needsRuleForEveryPart,
} from './shell-read-scope.js';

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

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

afterEach(() => {
  shell.type = 'bash';
  shell.windows = false;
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
    'cat < /dev/null',
    'cat <<EOF\ntext\nEOF',
    'wc -l src/*.ts',
    'wc -l *.ts',
    'ls *.md',
    'du -h *.ts',
    'cd src && grep foo *.ts',
    'cd src && cat a.ts',
    'cd src && cd deep && ls',
    '(cd src && ls) | sort',
    'echo done $?',
    'file=x',
    'echo ../notes.txt',
    'which node',
    'where node',
    'head -n 5 notes.txt',
    'find . -name "*.ts" -mtime 1',
    'sort -k2 -t, notes.txt',
    'du -sh --exclude=*.log .',
    'tree -L 2 src',
    'grep -rn --include=*.ts foo src',
    'grep -5 -A 3 -e ../foo notes.txt',
    'grep ../foo notes.txt',
    'grep foo *.txt',
    'grep -n foo ./*.txt',
    'grep -- foo *.txt',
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
    'cat src/../notes.txt',
    'cat src//.././notes.txt',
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
    "sed 'r ../secret.txt' notes.txt",
    'where /R ..',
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
    'ls */*.md',
    'ls **',
    // What only a run can resolve
    'cat $FILE',
    'cat "${FILE}"',
    'echo $TOKEN',
    'cat <<< "$TOKEN"',
    'cat src/{a,b}.ts',
    'cat {notes.txt,../secret.txt}',
    // Variables set for the rest of the command
    'HOME=..',
    'PATH[a]=.',
    'f=.. HOME=..',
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
    'cd src/.. && ls',
    'pushd src && ls',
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

  it('asks for a leading wildcard that can expand to an option', async () => {
    const dashed = path.join(workspace, 'dashed');
    // `*/secret.txt` becomes `-f../secret.txt`.
    fs.mkdirSync(path.join(dashed, '-f..'), { recursive: true });
    fs.writeFileSync(path.join(dashed, '-f..', 'secret.txt'), '');
    expect(await runs('grep foo */secret.txt', dashed)).toBe(false);
    expect(await runs('ls [-]*', dashed)).toBe(false);
    expect(await runs('cd dashed && grep foo *.txt')).toBe(false);
    expect(await runs('cd missing && grep foo *.txt')).toBe(false);
    expect(await runs('grep foo ./*/secret.txt', dashed)).toBe(true);
    expect(await runs('grep -- foo */secret.txt', dashed)).toBe(true);
    expect(await runs('cat *', dashed)).toBe(true);
  });

  it.each(['ask', 'deny'])(
    'asks before using a leading wildcard with a Read %s rule',
    async (decision) => {
      const canRead = (file: string) => isSubpath(workspace, file);
      const rule = 'Read(./draft.md)';
      const permissionManager = new PermissionManager(
        {
          getPermissionsAllow: () => [],
          getPermissionsAsk: () => (decision === 'ask' ? [rule] : []),
          getPermissionsDeny: () => (decision === 'deny' ? [rule] : []),
          getProjectRoot: () => workspace,
          getCwd: () => workspace,
        },
        canRead,
      );
      permissionManager.initialize();
      const config = {
        getPermissionManager: () => permissionManager,
        getWorkspaceContext: () => ({ isPathWithinWorkspace: canRead }),
      } as unknown as Config;
      const command = 'wc -l *.txt';

      expect(
        await isUnpromptedShellRead(
          command,
          workspace,
          canReadWithoutApproval(config),
        ),
      ).toBe(false);
      expect(
        await permissionManager.evaluate({
          toolName: ToolNames.SHELL,
          cwd: workspace,
          command,
        }),
      ).toBe('ask');
    },
  );

  it('asks for status expansion in file arguments and redirects', async () => {
    expect(await runs('head "$?"')).toBe(false);
    expect(await runs('cat < "$?"')).toBe(false);
    expect(await runs('echo $?')).toBe(true);
    expect(await runs("head '$?'")).toBe(true);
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

  it.each(['bash', 'cmd', 'powershell'])(
    'asks for paths that are unclear on Windows with %s',
    async (type) => {
      shell.type = type;
      shell.windows = true;
      const canRead = vi.fn(() => true);
      const runsOnWindows = (command: string) =>
        isUnpromptedShellRead(command, workspace, canRead);
      const asks = [
        'cat /etc/hosts',
        'cat //example.invalid/share/x',
        'cat "C:/notes.txt"',
        'cat src/../notes.txt',
        'cat ../secret.txt',
        'cat ~/notes.txt',
        'cd .. && ls',
        'where /R ..',
        "cat 'src\\..\\x'",
      ];
      const results = await Promise.all(asks.map(runsOnWindows));
      expect(asks.filter((_, i) => results[i])).toEqual([]);
      expect(await runsOnWindows('cd src && cat a.ts')).toBe(true);
      expect(await runsOnWindows('cat src/*.ts')).toBe(true);
      expect(await runsOnWindows('where node')).toBe(true);
      expect(await runsOnWindows('ls 2>/dev/null')).toBe(type === 'bash');
      expect(await runsOnWindows('cat /dev/null')).toBe(type === 'bash');
    },
  );

  // Creating a link needs extra rights on Windows.
  describe.skipIf(process.platform === 'win32')('links', () => {
    beforeAll(() => {
      const link = (target: string, name: string) =>
        fs.symlinkSync(target, path.join(workspace, name));
      link('../secret.txt', 'outside-file');
      link('..', 'outside');
      link('src/deep', 'inside');
      link('../missing.txt', 'dangling');
      link('.', 'src/self');
    });

    it('checks the real path of a potential leading wildcard match', async () => {
      const cwd = path.join(workspace, 'top');
      const target = path.join(workspace, 'notes.txt');
      fs.symlinkSync(target, path.join(cwd, 'linked.txt'));
      const canRead = (file: string) => file !== target;
      expect(await runs('grep foo *.txt', cwd)).toBe(true);
      expect(await isUnpromptedShellRead('grep foo *.txt', cwd, canRead)).toBe(
        false,
      );
    });

    it.each(['cat inside/a.ts', 'cd inside && ls', 'ls src/self'])(
      'runs %j',
      async (command) => {
        expect(await runs(command)).toBe(true);
      },
    );

    it.each([
      'cat outside-file',
      'cat dangling',
      'cat outside/secret.txt',
      // The link is followed before `..`, which a lexical check would drop.
      'cat inside/../a.ts',
      'cat outside/../notes.txt',
      'cd outside && cat secret.txt',
      'cd inside && cat ../../../secret.txt',
    ])('asks for %j', async (command) => {
      expect(await runs(command)).toBe(false);
    });

    it('checks where a link in the starting directory leads', async () => {
      const deep = path.join(workspace, 'src', 'deep');
      expect(await runs('cat ../a.ts', deep)).toBe(true);
      const canRead = vi.fn(() => true);
      const inside = path.join(workspace, 'inside');
      await isUnpromptedShellRead('cat ../a.ts', inside, canRead);
      expect(canRead).toHaveBeenCalledWith(path.join(workspace, 'src', 'a.ts'));
      canRead.mockClear();
      await isUnpromptedShellRead('cat a.ts', `${inside}/..`, canRead);
      expect(canRead).toHaveBeenCalledWith(path.join(workspace, 'src', 'a.ts'));
      expect(await runs('ls', `${workspace}/outside/..`)).toBe(false);
    });

    it('asks about a parent directory change after following a link', async () => {
      expect(await runs('cd self && cd ..', path.join(workspace, 'src'))).toBe(
        false,
      );
    });
  });
});

describe('needsRuleForEveryPart', () => {
  const needs = (command: string) =>
    needsRuleForEveryPart(command, workspace, (file) =>
      isSubpath(workspace, file),
    );

  it('is true only for reads that ask because of a cd', async () => {
    expect(await needs('cd .. && cat secret.txt')).toBe(true);
    expect(await needs('cd src && cat ../notes.txt')).toBe(true);
    expect(await needs('cd src && cat a.ts')).toBe(false);
    expect(await needs('cd .. && npm test')).toBe(false);
    expect(await needs('cat a.ts && cat ../secret.txt')).toBe(false);
  });
});
