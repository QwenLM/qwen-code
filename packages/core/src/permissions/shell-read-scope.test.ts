/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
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
import { PermissionManager } from './permission-manager.js';
import { isUnpromptedShellRead } from './shell-read-scope.js';
import { evaluatePermissionRules } from '../core/permission-helpers.js';
import * as gitConfig from '../utils/git-config-safety.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';
import { stripShellWrapper } from '../utils/shell-utils.js';
import { isShellCommandReadOnlyASTInDirectory } from '../utils/shellAstParser.js';

describe('isUnpromptedShellRead', () => {
  let root: string;
  let workspace: string;
  const canRead = (filePath: string) =>
    isSubpath(workspace, realpathNearestExisting(filePath));

  beforeAll(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'read-scope-')),
    );
    workspace = path.join(root, 'ws');
    await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'secret.txt'), 'secret');
    await fs.mkdir(path.join(root, 'shared'));
    await fs.mkdir(path.join(root, 'state'));
    for (const file of ['notes.txt', 'src/notes.txt', '../shared/notes.txt']) {
      await fs.writeFile(path.join(workspace, file), 'notes');
    }
    if (process.platform !== 'win32') {
      await fs.symlink(root, path.join(workspace, 'src', 'up'));
      await fs.symlink(workspace, path.join(workspace, 'src', 'self'));
      await fs.symlink('../secret.txt', path.join(workspace, 'link.txt'));
      await fs.symlink('shared', path.join(root, 'alias'));
      await fs.symlink('../secret.txt', path.join(root, 'shared', 'out.txt'));
    }
  });

  afterAll(() => fs.rm(root, { recursive: true, force: true }));

  it.each([
    'pwd',
    'ls',
    'ls -la src',
    'cat package.json src/*.ts',
    'cat < package.json',
    'cat package.json 2>&1 | head -n 20',
    'cat src/../package.json',
    'cd src && cat index.ts',
    'echo ~ $HOME /etc/passwd',
    'which node',
    "grep -rn '/api/v1' src",
    'grep -c "end$" src/a.ts',
    "rg '/api/' src",
    "grep '/etc/pass*' package.json",
    'grep foo.*bar src/a.ts',
    "rg -g '!*.test.ts' foo src",
    "sed -n '1,20p' src/a.ts",
    "awk '/start/ {print $1}' src/a.ts",
    "find . -name '*.ts' -path './src/*'",
    'git log --oneline -5',
    'git diff main..feature/x -- src',
    'git show HEAD@{1}:src/a.ts',
    'git diff --no-index -- -draft.txt src/a.ts',
    "git grep -n '/api' -- src",
    'sort /dev/null package.json',
    'cd src && cat ../package.json 2>&1 | head -5',
    "git log --format='%h %s' --follow -- src/a.ts",
    'grep -r --fixed-strings foo src | cut -d/ -f2 | sort -t / -k2',
    "awk -F / '{print $2}' src/a.ts",
    'cat .github/*.yml',
    'ls src; echo "exit $?"; echo $?',
  ])('lets %s run', async (command) => {
    expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(true);
  });

  it('lets an absolute path inside the workspace run', async () => {
    const command = `cat '${path.join(workspace, 'package.json')}'`;
    expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(true);
  });

  it.each([
    'cat /etc/passwd',
    'cat ../secret.txt',
    'cat src/../../secret.txt',
    'cat ~/.ssh/id_rsa',
    'cat ~root/.profile',
    'cat $HOME/.ssh/id_rsa',
    'cat "${HOME}/.ssh/id_rsa"',
    'cat {/etc/passwd,package.json}',
    "cat $'/etc/passwd'",
    'cat /etc/pass""wd',
    'cat \\/etc/passwd',
    'cat < /etc/passwd',
    'cat package.json && cat /etc/passwd',
    'cat package.json | grep x - /etc/passwd',
    'cat package.json; (cd .. && cat secret.txt)',
    'cd .. && cat secret.txt',
    'cd && cat .netrc',
    'cd - && ls',
    'cd -P .. && ls',
    'ls /',
    'ls ..',
    'head -n5 /etc/passwd',
    'tail -c 10 -- /etc/passwd',
    'grep root /etc/passwd',
    'grep -e root /etc/passwd',
    'grep -ie root /etc/passwd',
    'grep --regexp=root /etc/passwd',
    'grep -f/etc/passwd package.json',
    'grep -f../secret.txt package.json',
    'grep --file=/etc/passwd package.json',
    'grep -r foo /etc',
    'rg --files /etc',
    'rg foo ..',
    "sed -n '1p' /etc/passwd",
    "awk '{print}' /etc/passwd",
    'awk \'BEGIN{ARGV[1]="/etc/passwd";ARGC=2}{print}\'',
    'find / -name id_rsa',
    'find . -newer /etc/passwd',
    'du --files0-from=list',
    'wc --files0-from list',
    'git diff --no-index /etc/passwd package.json',
    'git blame --contents /etc/passwd package.json',
    'git grep --no-index root /etc/passwd',
    'sort --files0-from=list',
    'stat ~',
    'node -p 42',
    'cat .?/secret.txt',
    'cat .[.]/secret.txt',
    'cat $"/etc/passwd"',
    'echo /etc/*',
    'echo $HOME/*',
    'cd src; cat ../package.json',
    'cd src && ls & cat ../package.json',
    'cd src | cat ../package.json',
    'cut -d / -f1 /etc/passwd',
    'sort -t / /etc/passwd',
    'grep -f/etc/a=b package.json',
    `awk -F , 'BEGIN{ARGV[1]="/etc/passwd";ARGC=2}{print}'`,
    `awk -v x=1 'BEGIN{ARGV[1]="/etc/passwd";ARGC=2}{print}'`,
    `awk 'BEGIN{while((getline l < "/etc/passwd")>0) print l}'`,
    "sed 'r /etc/passwd' package.json",
    'tree --fromfile list',
    'grep --exclude-from /etc/passwd foo package.json',
    'rg --ignore-file /etc/passwd foo src',
    // An option may itself be the value of the option before it.
    'grep -f -e /etc/passwd',
    'grep -fe /etc/passwd',
    'grep -e -e /etc/passwd',
    'grep -e foo --include -e /etc/passwd',
    'git grep --no-index -e -ne -nf/etc/passwd',
    'git grep --no-index -e -- -f/etc/passwd',
    'rg -e foo -g -e /etc/passwd',
    'rg -re foo /etc/passwd',
    'rg -tr foo /etc/passwd',
    'sed -n p package.json -e /etc/p',
    'git blame -S/etc/passwd package.json',
    'git diff -S foo -O /etc/passwd',
    // The shell turns an unquoted wildcard into several words.
    'grep /etc/pass* package.json',
    'grep -e /etc/pass* package.json',
    'grep -e p* -e /etc/passwd',
    'cut -d /etc/pass* package.json',
    'git --no-pager grep -Gf/etc/passwd foo',
    Array(40).fill('cd src').join('; '),
  ])('asks before %s', async (command) => {
    expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(
      false,
    );
  });

  it
    .skipIf(process.platform === 'win32')
    .each([
      'cat src/up/secret.txt',
      'cd src && cat up/secret.txt',
      'cd src/up && cat secret.txt',
      'cat src/self/../secret.txt',
      'cd src/self && cat ../secret.txt',
      'cd src/self && cd .. && cat ../secret.txt',
      'cat link.txt',
      'grep -flink.txt notes.txt',
      'grep -nflink.txt notes.txt',
      'rg -flink.txt notes.txt',
      'git diff -Olink.txt',
    ])('follows links before %s', async (command) => {
    expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(
      false,
    );
  });

  describe('with permission rules', () => {
    const manager = (allow: string[]) => {
      const pm = new PermissionManager(
        {
          getPermissionsAllow: () => allow,
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
          getProjectRoot: () => workspace,
          getCwd: () => workspace,
        },
        canRead,
      );
      pm.initialize();
      return pm;
    };
    const decide = (command: string, allow: string[]) =>
      manager(allow).evaluate({ toolName: 'run_shell_command', command });

    it('does not let an allowed command carry an outside read', async () => {
      const allow = ['Shell(npm test)'];
      expect(await decide('npm test && cat package.json', allow)).toBe('allow');
      expect(await decide('npm test && cat ../secret.txt', allow)).toBe('ask');
      expect(await decide('npm test && cd .. && ls', allow)).toBe('ask');
    });

    it('accepts a matching Shell or Read allow rule', async () => {
      const file = path.join(root, 'secret.txt').replace(/\\/g, '/');
      const command = 'cat ../secret.txt';
      expect(await decide(command, ['Shell(cat ../secret.txt)'])).toBe('allow');
      expect(await decide(command, [`Read(/${file})`])).toBe('allow');
      expect(await decide(command, ['Read(//elsewhere/**)'])).toBe('ask');
      for (const option of ['-f ', '-f', '-nf', '--file=']) {
        const search = `grep ${option}'${file}' package.json`;
        expect(await decide(search, [`Read(/${file})`])).toBe('allow');
        expect(await decide(search, [])).toBe('ask');
      }
    });

    it.skipIf(process.platform === 'win32')(
      'accepts a Read allow rule written through a link, as read_file does',
      async () => {
        const allow = [`Read(/${root}/alias/**)`];
        expect(await decide(`cat ${root}/alias/notes.txt`, allow)).toBe(
          'allow',
        );
        expect(await decide(`cat ${root}/alias/../secret.txt`, allow)).toBe(
          'ask',
        );
        // A link inside the granted directory: the same as read_file.
        const file = path.join(root, 'alias', 'out.txt');
        const readFile = manager(allow).evaluate({
          toolName: 'read_file',
          filePath: file,
        });
        expect(await decide(`cat ${file}`, allow)).toBe(await readFile);
      },
    );
  });

  // The check may only add a prompt. Words that merely look like paths must
  // never make a rule refuse a command, so no form of a command is special.
  describe.each(['run_shell_command', 'monitor'])(
    'compared with %s without the check',
    (toolName) => {
      beforeEach(() => {
        vi.spyOn(gitConfig, 'getLocalGitConfigRisk').mockReturnValue({
          diffExternal: false,
          fsmonitor: false,
        });
      });
      afterEach(() => vi.restoreAllMocks());

      // read_file may also read the product's own directories, while a tool
      // asks for any `directory` outside the workspace.
      const readable = (filePath: string) =>
        canRead(filePath) || isSubpath(path.join(root, 'state'), filePath);
      const toolDefaults = new Map<string, Promise<boolean>>();
      const toolAllows = (checked: boolean, command: string, cwd: string) => {
        const key = JSON.stringify([checked, command, cwd]);
        const plain = stripShellWrapper(command);
        const result =
          toolDefaults.get(key) ??
          (checked
            ? isUnpromptedShellRead(plain, cwd, readable)
            : isShellCommandReadOnlyASTInDirectory(plain, cwd));
        toolDefaults.set(key, result);
        return result;
      };

      const decide = async (
        checked: boolean,
        command: string,
        rules: Partial<Record<'allow' | 'ask' | 'deny', string[]>>,
        directory?: string,
      ) => {
        const cwd = directory ?? workspace;
        const pm = new PermissionManager(
          {
            getPermissionsAllow: () => rules.allow ?? [],
            getPermissionsAsk: () => rules.ask ?? [],
            getPermissionsDeny: () => rules.deny ?? [],
            getProjectRoot: () => workspace,
            getCwd: () => workspace,
            getWorkspaceContext: () => ({ isPathWithinWorkspace: canRead }),
          },
          checked ? readable : undefined,
        );
        pm.initialize();
        const runs = canRead(cwd) && (await toolAllows(checked, command, cwd));
        const { finalPermission, pmForcedAsk } = await evaluatePermissionRules(
          pm,
          runs ? 'allow' : 'ask',
          { toolName, command, cwd: directory },
        );
        return pmForcedAsk ? `forced ${finalPermission}` : finalPermission;
      };

      const inside = [
        'echo hello',
        'echo $HOME',
        'pwd',
        'ls',
        'git status',
        'git log -3',
        'cat notes.txt',
        'cat "$(echo notes.txt)"',
        'bash -c "cat notes.txt"',
        'cut -f 1 notes.txt',
        'grep -c -e -fnotes.txt src/notes.txt',
        'grep -A 2 -e -fnotes.txt src/notes.txt',
        'rg -e -fnotes.txt src/notes.txt',
        'git grep -e -fnotes.txt src/notes.txt',
        'grep -f notes.txt src/notes.txt',
        'grep -fsrc/notes.txt notes.txt',
        'grep -nfsrc/notes.txt notes.txt',
        'grep --file=notes.txt src/notes.txt',
        "grep -c -e '/api/' notes.txt",
        "grep -n -A 3 '/api/' notes.txt",
        "rg -t ts -e '/api/' src",
        "sed -n -e '/api/p' notes.txt",
        "git log -S'src/api/index.ts'",
        "git log -S '/api/' --grep=/api/",
        'git diff --no-index notes.txt src/notes.txt',
        'cd src && pwd',
        'cd src && cat notes.txt',
        'cd src && git diff --no-index notes.txt self',
        "cd 'src' && echo ok && git diff --no-index notes.txt self",
        'npm test && cat notes.txt',
      ];
      const outside = [
        'cat ../shared/notes.txt',
        'cat ../secret.txt',
        'cat "$FILE"',
        'bash -c "cat ../secret.txt"',
        'cd .. && ls',
        'cd ../shared && cat notes.txt && pwd',
        'cd src; cat ../notes.txt',
        'git diff --no-index ../secret.txt notes.txt',
        'grep -f../secret.txt notes.txt < ../shared/notes.txt',
        'npm test && cat ../secret.txt',
      ];
      const reads = ['Read', 'Read(./**)', 'Read(./notes.txt)'];
      const shell = ['Shell', 'Monitor'].flatMap((tool) =>
        ['cd *', 'cat *', 'git *', 'grep *', 'rg *', 'npm test'].map(
          (pattern) => `${tool}(${pattern})`,
        ),
      );
      const ruleSets = () => {
        const shared = `Read(/${path.join(root, 'shared').replace(/\\/g, '/')}/**)`;
        return [
          {},
          { allow: shell },
          { allow: [shared] },
          { allow: [shared], deny: [shared] },
          ...[[], shell, [shared]].flatMap((allow) =>
            reads.flatMap((rule) => [
              { allow, deny: [rule] },
              { allow, ask: [rule] },
            ]),
          ),
        ];
      };

      it('decides alike inside the workspace', async () => {
        for (const command of inside) {
          for (const rules of ruleSets()) {
            expect
              .soft(
                await decide(true, command, rules),
                `${command} ${JSON.stringify(rules)}`,
              )
              .toBe(await decide(false, command, rules));
          }
        }
      });

      it('only turns allow into ask elsewhere', async () => {
        for (const command of [...inside, ...outside]) {
          for (const rules of ruleSets()) {
            for (const directory of [
              undefined,
              'src',
              '../shared',
              '../state',
            ]) {
              const cwd = directory && path.join(workspace, directory);
              const before = await decide(false, command, rules, cwd);
              const after = await decide(true, command, rules, cwd);
              expect
                .soft(
                  before === 'allow' && after === 'ask' ? before : after,
                  `${command} in ${directory} ${JSON.stringify(rules)}`,
                )
                .toBe(before);
            }
          }
        }
      });
    },
  );
});
