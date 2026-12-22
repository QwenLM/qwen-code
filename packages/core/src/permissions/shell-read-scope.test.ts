/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PermissionManager } from './permission-manager.js';
import { isUnpromptedShellRead } from './shell-read-scope.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';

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
    if (process.platform !== 'win32') {
      await fs.symlink(root, path.join(workspace, 'src', 'up'));
      await fs.symlink(workspace, path.join(workspace, 'src', 'self'));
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
    "rg -g '!*.test.ts' foo src",
    "sed -n '1,20p' src/a.ts",
    "awk '/start/ {print $1}' src/a.ts",
    "find . -name '*.ts' -path './src/*'",
    'git log --oneline -5',
    'git diff main..feature/x -- src',
    'git show HEAD@{1}:src/a.ts',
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
    ])('follows links before %s', async (command) => {
    expect(await isUnpromptedShellRead(command, workspace, canRead)).toBe(
      false,
    );
  });

  describe('with permission rules', () => {
    const decide = async (command: string, allow: string[]) => {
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
      return pm.evaluate({ toolName: 'run_shell_command', command });
    };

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
    });
  });
});
