/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { snapshotSkillHookScripts } from './skill-hook-scripts.js';
import { HookType, type CommandHookConfig, type HookConfig } from './types.js';

let root: string;
let script: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'skill-hooks-'));
  script = join(root, 'check.py');
  writeFileSync(script, 'print(1)');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function command(value: string, args?: string[]): CommandHookConfig {
  return { type: HookType.Command, command: value, args };
}

function snapshot(...hooks: HookConfig[]) {
  return snapshotSkillHookScripts({
    skillRoot: root,
    hooks: { PostToolUse: [{ hooks }] },
  });
}

describe('snapshotSkillHookScripts', () => {
  it('leaves HTTP definitions to the caller', () => {
    expect(
      snapshot({ type: HookType.Http, url: 'https://example.com' })?.digest,
    ).toBe(snapshot()?.digest);
  });

  it.skipIf(process.platform === 'win32')(
    'recognizes shell no-ops only in shell form',
    () => {
      expect(snapshot(command(':'), command('true'))?.unchanged()).toBe(true);
      expect(snapshot(command('true', []))).toBeUndefined();
    },
  );

  it.skipIf(process.platform === 'win32')(
    'uses the injected root and rejects unquoted shell field splitting',
    () => {
      const dir = mkdtempSync(join(root, 'skill with spaces '));
      writeFileSync(join(dir, 'check.py'), 'print(2)');
      const check = (path: string) =>
        snapshotSkillHookScripts({
          skillRoot: dir,
          hooks: {
            PostToolUse: [
              {
                hooks: [
                  {
                    ...command('python3 ' + path),
                    env: { QWEN_SKILL_ROOT: root },
                  },
                ],
              },
            ],
          },
        });
      expect(check('$QWEN_SKILL_ROOT/check.py')).toBeUndefined();
      const first = check('"$QWEN_SKILL_ROOT/check.py"');
      expect(first?.unchanged()).toBe(true);
      unlinkSync(join(dir, 'check.py'));
      expect(first?.unchanged()).toBe(false);
    },
  );

  it
    .skipIf(process.platform === 'win32')
    .each([
      'python3 "$QWEN_SKILL_ROOT/check.py"',
      'sh $QWEN_SKILL_ROOT/check.py',
      'node "${QWEN_SKILL_ROOT}/check.py" --validate',
      'bash "$QWEN_SKILL_ROOT/check.py"',
      '"$QWEN_SKILL_ROOT/check.py"',
      'python "%ROOT%/check.py"',
      "'%ROOT%/check.py'",
    ])('pins the entry script for %s', (value) => {
    const hook = command(value.replace('%ROOT%', root));
    const first = snapshot(hook);
    expect(first?.unchanged()).toBe(true);
    writeFileSync(script, 'print(2)');
    expect(first?.unchanged()).toBe(false);
    expect(snapshot(hook)?.digest).not.toBe(first?.digest);
  });

  it('checks every script in exec form and fails closed if a file disappears', () => {
    const other = join(root, 'with spaces.js');
    writeFileSync(other, 'process.exit(0)');
    const first = snapshot(
      command(script, []),
      command('node', [other, '--x']),
    );
    expect(first?.unchanged()).toBe(true);
    unlinkSync(other);
    expect(first?.unchanged()).toBe(false);
    expect(snapshot(command('node', [other]))).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'detects a symlink change even with identical content',
    () => {
      const link = join(root, 'link.py');
      const other = join(root, 'other.py');
      writeFileSync(other, 'print(1)');
      symlinkSync(script, link);
      const original = snapshot(command('python3', [link]));
      expect(original?.unchanged()).toBe(true);
      unlinkSync(link);
      symlinkSync(other, link);
      expect(original?.unchanged()).toBe(false);
    },
  );

  it('rejects non-files and bounds the total bytes per skill', () => {
    expect(snapshot(command('node', [root]))).toBeUndefined();
    writeFileSync(script, Buffer.from([127, 0, 66]));
    expect(snapshot(command(script, []))).toBeUndefined();
    writeFileSync(script, Buffer.alloc(600 * 1024, 65));
    const hook = command('node', [script]);
    expect(snapshot(hook)?.unchanged()).toBe(true);
    expect(snapshot(hook, hook)).toBeUndefined();
  });

  it.each([
    command('python3 check.py'),
    command('bash "$QWEN_SKILL_ROOT/check.py" | sh'),
    command('node "$QWEN_SKILL_ROOT/check.py"; true'),
    command('node "$QWEN_SKILL_ROOT/check.py" $(date)'),
    command("python3 '$QWEN_SKILL_ROOT/check.py'"),
    command('python3', ['$QWEN_SKILL_ROOT/check.py']),
    command('node', ['${QWEN_PROJECT_DIR}/check.py']),
    command('node', ['-e', 'process.exit()']),
    command('node', ['../check.js']),
    command('true\nfalse'),
  ])('declines unsupported commands %o', (hook) => {
    expect(snapshot(hook)).toBeUndefined();
  });
});
