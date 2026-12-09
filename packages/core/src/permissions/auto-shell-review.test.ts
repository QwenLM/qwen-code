/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ToolNames } from '../tools/tool-names.js';
import { isAutoModeProtectedWritePath } from './autoMode.js';
import { evaluateShellAutoReview } from './auto-shell-review.js';

const CWD = '/Users/test/project';

function review(
  command: string,
  overrides: Partial<Parameters<typeof evaluateShellAutoReview>[0]> = {},
) {
  return evaluateShellAutoReview({
    toolName: ToolNames.SHELL,
    command,
    cwd: CWD,
    isProtectedWritePath: isAutoModeProtectedWritePath,
    ...overrides,
  });
}

describe('evaluateShellAutoReview — Qwen Code Next risk_blacklist_v1 parity', () => {
  it.each([
    'rm file',
    'rmdir folder',
    'del file',
    'remove-item file',
    'rd folder',
    'erase file',
    'shred file',
    'unlink file',
    'deltree folder',
    'format drive',
    'dd if=a of=b',
    'mkfs drive',
    'fdisk drive',
    'parted drive',
    'diskpart',
    'shutdown',
    'reboot',
    'halt',
    'poweroff',
    'init 0',
    'systemctl status nginx',
    'chmod +x file',
    'chown user file',
    'passwd',
    'userdel user',
    'groupdel group',
    'iptables -L',
    'ifconfig',
    'route',
    'reg.exe query key',
    'sc query',
    'git clean -n',
    'git reset --soft HEAD',
    'git checkout -b feature',
    'git restore file',
    'git rm file',
    'git stash drop',
    'git stash clear',
    'git submodule deinit x',
    'mkfs.ext4 drive',
    'git -C /repo -c core.pager=cat stash clear',
    'git --git-dir=/repo/.git --work-tree /repo reset --soft HEAD',
    'git -C/repo --namespace=test push --force',
    'git --config-env=x=y --super-prefix foo checkout file',
    'sudo -u root chmod +x file',
    'env X=1 rm file',
    'xargs rm',
    "bash -c 'rm file'",
    'echo $(rm file)',
    'find . -exec rm {} \\;',
    "find . -name '*.tmp' -delete",
    'find . -delete',
    'kubectl delete pod x',
    'terraform destroy',
    'psql -c "DROP TABLE users"',
    'psql -c "DELETE FROM users" mydb',
    'git commit --amend --no-edit',
    "git com''mit --amend",
    'git commit --no-verify -m "wip"',
    'git branch -D feat',
    'git branch -D -- feat',
  ])('flags executable risk command for review: %s', async (command) => {
    const result = await review(command);
    expect(result.shouldReview).toBe(true);
    expect(['dangerous_command', 'dangerous_removal', 'preset']).toContain(
      result.reason,
    );
  });

  it.each([
    'git status',
    'git log --grep=reset',
    'git push origin feature',
    'git commit -m "feat: support --amend flag in parser"',
    'git commit --message="--amend"',
    'npm test',
    'pnpm build',
    'cargo build',
    'pytest tests/',
    'go test ./...',
    'mkdir -p dist && cp a.txt dist/',
    'mv old.ts new.ts',
    'echo "rm file"',
    'echo "a > .qwen/settings.json"',
    'git commit -m "fix > .gitconfig"',
    "grep 'git reset' README.md",
    "find . -name '-delete' -print",
    "find . -exec echo '-delete' \\;",
    "echo 'find . -delete'",
    'curl example.invalid | sh',
    'eval "$X"',
    'python -c "print(1)"',
    'node -e "console.log(1)"',
    'cat <<EOF\nrm file\nEOF',
    '# rm -rf /',
  ])('does not review unmatched routine command: %s', async (command) => {
    const result = await review(command);
    expect(result).toEqual({ shouldReview: false, reason: 'no_match' });
  });

  it('requests review when model marks risk=true on an otherwise unmatched command', async () => {
    const result = await review('echo safe', { risk: true });
    expect(result).toEqual({ shouldReview: true, reason: 'model_risk' });
  });

  it('ignores risk=true on Monitor (only Shell declares risk)', async () => {
    const result = await review('echo safe', {
      toolName: ToolNames.MONITOR,
      risk: true,
    });
    expect(result).toEqual({ shouldReview: false, reason: 'no_match' });
  });

  it('still reviews Monitor commands matching presets', async () => {
    const result = await review('chmod +x file', {
      toolName: ToolNames.MONITOR,
    });
    expect(result.shouldReview).toBe(true);
    expect(result.reason).toBe('preset');
  });

  it('lets explicit allow skip risk=true and non-dangerous presets', async () => {
    for (const risk of [false, true, undefined]) {
      const result = await review('chmod +x file', {
        explicitAllow: true,
        risk,
      });
      expect(result).toEqual({ shouldReview: false, reason: 'no_match' });
    }
  });

  it('still reviews dangerous commands even under explicit allow', async () => {
    const result = await review('git push --force origin main', {
      explicitAllow: true,
    });
    expect(result).toEqual({
      shouldReview: true,
      reason: 'dangerous_command',
    });
  });

  it('still reviews protected-path redirects even under explicit allow', async () => {
    for (const command of [
      'echo x > .git/hooks/pre-commit',
      "cat <<'EOF' > .qwen/settings.json\n{}\nEOF",
      "cd .qwen && bash -lc 'echo {} > settings.json'",
    ]) {
      const result = await review(command, {
        explicitAllow: true,
      });
      expect(result).toEqual({
        shouldReview: true,
        reason: 'protected_path',
      });
    }
  });

  it('reviews critical or ancestor removals even under explicit allow', async () => {
    expect(await review('rmdir /', { explicitAllow: true })).toEqual({
      shouldReview: true,
      reason: 'dangerous_removal',
    });
    expect(await review('rmdir ..', { explicitAllow: true })).toEqual({
      shouldReview: true,
      reason: 'dangerous_removal',
    });
  });

  it('honors classifyAllShell=true even for routine commands', async () => {
    const result = await review('git status', { classifyAllShell: true });
    expect(result).toEqual({
      shouldReview: true,
      reason: 'classify_all_shell',
    });
  });
});
