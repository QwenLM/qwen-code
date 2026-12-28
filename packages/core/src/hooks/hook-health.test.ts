/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectHookHealth } from './hook-health.js';
import {
  HookType,
  type CommandHookConfig,
  type HttpHookConfig,
  type PromptHookConfig,
} from './types.js';

let root: string | undefined;

function tmpRoot(): string {
  root ??= mkdtempSync(join(tmpdir(), 'hook-health-test-'));
  return root;
}

afterEach(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return run();
  } finally {
    Object.defineProperty(process, 'platform', { value: original });
  }
}

function command(config: Partial<CommandHookConfig>): CommandHookConfig {
  return { type: HookType.Command, command: 'echo ok', ...config };
}

describe('inspectHookHealth', () => {
  it('reports ok for non-command hooks without probing', () => {
    const http: HttpHookConfig = {
      type: HookType.Http,
      url: 'https://example.invalid/hook',
    };
    const prompt: PromptHookConfig = {
      type: HookType.Prompt,
      prompt: 'check $ARGUMENTS',
    };
    expect(inspectHookHealth(http)).toEqual({ status: 'ok' });
    expect(inspectHookHealth(prompt)).toEqual({ status: 'ok' });
  });

  it('reports ok for a plain shell command with no absolute paths', () => {
    expect(inspectHookHealth(command({ command: 'echo hello' }))).toEqual({
      status: 'ok',
    });
  });

  it('flags a missing absolute executable (exec form)', () => {
    const missing = join(tmpRoot(), 'no-such-executable');
    const status = inspectHookHealth(
      command({ command: missing, args: ['--flag'] }),
    );
    expect(status.status).toBe('broken');
    expect(status.code).toBe('missing_executable');
    expect(status.message).toContain(missing);
  });

  it('probes escaped dollars in exec paths but leaves unresolved variables alone', () => {
    const missing = join(tmpRoot(), '$HOME', 'missing');
    const raw = join(tmpRoot(), '$$HOME', 'missing');
    expect(
      inspectHookHealth(
        command({ command: missing, args: [missing], argsForDisplay: [raw] }),
      ),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(
        command({ command: missing, args: [], commandForDisplay: raw }),
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_executable' });
    expect(
      inspectHookHealth(
        command({ command: 'node', args: [missing], argsForDisplay: [raw] }),
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_script' });
    expect(inspectHookHealth(command({ command: missing, args: [] }))).toEqual({
      status: 'ok',
    });
    expect(
      inspectHookHealth(
        command({
          command: missing,
          args: [],
          commandForDisplay: raw + '-different',
        }),
      ),
    ).toEqual({ status: 'ok' });
  });

  it.each(['-S', '--split-string'])(
    'checks escaped paths inside env %s',
    (flag) => {
      const raw = join(tmpRoot(), '$$HOME', 'missing$', 'tool');
      const resolved = raw.replace('$$', '$');
      const check = (spec: string, display: string) =>
        inspectHookHealth(
          command({
            command: 'env',
            args: ['-i', flag, spec],
            argsForDisplay: ['-i', flag, display],
          }),
        );
      expect(check(`"${resolved}" --arg`, `"${raw}" --arg`).code).toBe(
        'missing_executable',
      );
      expect(check(`node "${resolved}"`, `node "${raw}"`).code).toBe(
        'missing_script',
      );
      expect(
        check(`"${resolved}/$MISSING" --arg`, `"${raw}/$MISSING" --arg`),
      ).toEqual({ status: 'ok' });
      expect(check(`"${resolved}" --arg`, `"${raw}" --other`)).toEqual({
        status: 'ok',
      });
    },
  );

  it.each(['', 'node '])(
    'keeps env -S %s paths separate from identical trailing args',
    (prefix) => {
      const literal = join(tmpRoot(), '$$UNSET', 'missing');
      const path = literal.replace('$$', '$');
      const spec = (token: string) => `${prefix}"${token}" --flag`;
      const check = (inside: string, outside: string) =>
        inspectHookHealth(
          command({
            command: 'env',
            args: ['-S', spec(path), path],
            argsForDisplay: ['-S', spec(inside), outside],
          }),
        );
      expect(check(path, literal)).toEqual({ status: 'ok' });
      expect(check(literal, path).code).toBe(
        prefix ? 'missing_script' : 'missing_executable',
      );
    },
  );

  it('does not infer a literal dollar from another argument with the same resolved path', () => {
    const script = join(tmpRoot(), '$HOME', 'missing.js');
    const literal = join(tmpRoot(), '$$HOME', 'missing.js');
    expect(
      inspectHookHealth(
        command({
          command: 'node',
          args: [script, script],
          argsForDisplay: [literal, script],
        }),
      ),
    ).toEqual({ status: 'ok' });
  });

  it.each([
    ['$$HOME/$BIN', '$HOME/$BIN'],
    ['$$$HOME/missing', '$$HOME/missing'],
    ['$${QWEN_PROJECT_DIR}/tool', '${QWEN_PROJECT_DIR}/tool'],
  ])(
    'defers probing %s when a runtime placeholder remains',
    (raw, resolved) => {
      expect(
        inspectHookHealth(
          command({
            command: join(tmpRoot(), resolved),
            commandForDisplay: join(tmpRoot(), raw),
            args: [],
          }),
        ),
      ).toEqual({ status: 'ok' });
    },
  );

  it('reports ok for an existing absolute executable (exec form)', () => {
    const script = join(tmpRoot(), 'tool.sh');
    writeFileSync(script, '#!/bin/sh\nexit 0\n');
    expect(inspectHookHealth(command({ command: script, args: [] }))).toEqual({
      status: 'ok',
    });
  });

  it('flags a missing absolute executable leading a shell command', () => {
    const missing = join(tmpRoot(), 'no-such-executable');
    const status = inspectHookHealth(command({ command: `${missing} --run` }));
    expect(status.status).toBe('broken');
    expect(status.code).toBe('missing_executable');
  });

  it('flags a missing script referenced by an interpreter', () => {
    const missing = join(tmpRoot(), 'missing-script.sh');
    for (const interpreter of [
      'bash',
      'sh',
      'zsh',
      'node',
      'python',
      'python3',
    ]) {
      const status = inspectHookHealth(
        command({ command: `${interpreter} ${missing}` }),
      );
      expect(status.status).toBe('broken');
      expect(status.code).toBe('missing_script');
      expect(status.message).toContain(missing);
    }
  });

  it('probes quoted script paths with spaces as one path', () => {
    const missing = join(tmpRoot(), 'dir with spaces', 'script.sh');
    const status = inspectHookHealth(command({ command: `bash "${missing}"` }));
    expect(status.code).toBe('missing_script');
    expect(status.message).toContain(missing);
  });

  it('finds interpreter script references mid-command', () => {
    const missing = join(tmpRoot(), 'late.sh');
    const status = inspectHookHealth(
      command({ command: `cd /tmp && bash ${missing}` }),
    );
    expect(status.code).toBe('missing_script');
  });

  it('flags a missing script passed as exec-form args to an interpreter', () => {
    const missing = join(tmpRoot(), 'arg-script.sh');
    const status = inspectHookHealth(
      command({ command: 'bash', args: [missing] }),
    );
    expect(status.code).toBe('missing_script');
  });

  it('reports ok when the referenced script exists', () => {
    const script = join(tmpRoot(), 'present.sh');
    writeFileSync(script, 'exit 0\n');
    expect(inspectHookHealth(command({ command: `bash ${script}` }))).toEqual({
      status: 'ok',
    });
  });

  it('flags macOS-style paths on linux and windows, not on darwin', () => {
    for (const platform of ['linux', 'win32'] as const) {
      const status = withPlatform(platform, () =>
        inspectHookHealth(
          command({ command: 'bash /Users/someone/scripts/hook.sh' }),
        ),
      );
      expect(status.status).toBe('broken');
      expect(status.code).toBe('platform_path_mismatch');
    }
    const appPath = command({
      command: '/Applications/Some.app/Contents/MacOS/tool --run',
    });
    expect(withPlatform('linux', () => inspectHookHealth(appPath)).code).toBe(
      'platform_path_mismatch',
    );
    // On darwin the platform axis is silent; the existence probe may still
    // fire for paths this machine does not have, which is a different code.
    expect(
      withPlatform('darwin', () => inspectHookHealth(appPath)).code,
    ).not.toBe('platform_path_mismatch');
    expect(
      withPlatform('darwin', () =>
        inspectHookHealth(
          command({ command: 'bash /Users/someone/scripts/hook.sh' }),
        ),
      ).code,
    ).not.toBe('platform_path_mismatch');
  });

  it('prefers the platform diagnosis over the missing-file symptom', () => {
    const status = withPlatform('linux', () =>
      inspectHookHealth(command({ command: 'bash /Users/someone/missing.sh' })),
    );
    expect(status.code).toBe('platform_path_mismatch');
  });

  it('warns on legacy millisecond timeouts and not on second values', () => {
    const legacy = inspectHookHealth(command({ timeout: 60000 }));
    expect(legacy.status).toBe('warning');
    expect(legacy.code).toBe('legacy_ms_timeout');
    expect(inspectHookHealth(command({ timeout: 10 }))).toEqual({
      status: 'ok',
    });
  });

  it('reports broken paths ahead of the timeout warning', () => {
    const missing = join(tmpRoot(), 'gone.sh');
    const status = inspectHookHealth(
      command({ command: `bash ${missing}`, timeout: 60000 }),
    );
    expect(status.status).toBe('broken');
    expect(status.code).toBe('missing_script');
  });

  it('splits shell operators and redirections so healthy chained commands stay ok', () => {
    const script = join(tmpRoot(), 'real.sh');
    writeFileSync(script, 'exit 0\n');
    for (const cmd of [
      `bash ${script}; echo ok`,
      `bash ${script}&&echo ok`,
      `bash ${script} >/dev/null 2>&1`,
      `FOO=1 bash ${script} | cat`,
    ]) {
      expect(inspectHookHealth(command({ command: cmd }))).toEqual({
        status: 'ok',
      });
    }
  });

  it('probes scripts behind interpreter flags and ignores inline-code flags', () => {
    const missing = join(tmpRoot(), 'flagged.sh');
    expect(
      inspectHookHealth(command({ command: `bash -eu ${missing}` })).code,
    ).toBe('missing_script');
    expect(
      inspectHookHealth(command({ command: `bash -o errexit ${missing}` }))
        .code,
    ).toBe('missing_script');
    expect(
      inspectHookHealth(command({ command: `python3 -u ${missing}` })).code,
    ).toBe('missing_script');
    expect(
      inspectHookHealth(command({ command: 'bash', args: ['-e', missing] }))
        .code,
    ).toBe('missing_script');
    // Inline-code flags mean the following token is code or data, not a script.
    expect(
      inspectHookHealth(command({ command: `bash -c ${missing}` })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command({ command: `bash -ec ${missing}` })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(
        command({ command: 'python3', args: ['-c', 'pass', missing] }),
      ),
    ).toEqual({ status: 'ok' });
    // These flags do not contain the shell's `c`, so they specifically pin the
    // explicit inline-code early return rather than generic '-c' handling.
    expect(
      inspectHookHealth(command({ command: `node -e ${missing}` })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command({ command: `node --eval ${missing}` })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command({ command: `node -p ${missing}` })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command({ command: `python3 -m ${missing}` })),
    ).toEqual({ status: 'ok' });
  });

  it('probes executables after env assignments or shell command separators', () => {
    const missing = join(tmpRoot(), 'missing-bin');
    expect(
      inspectHookHealth(command({ command: `FOO=1 ${missing} --flag` })).code,
    ).toBe('missing_executable');
    expect(
      inspectHookHealth(command({ command: `cd /tmp && ${missing}` })).code,
    ).toBe('missing_executable');
  });

  it('limits platform diagnosis to executable and script positions', () => {
    for (const commandText of [
      'grep -rq /Users/ /etc/hostname',
      'ssh ci@mac-mini ls /Users/ci/Library',
      'echo healthy # bash /Users/alice/missing.sh',
    ]) {
      expect(
        withPlatform('linux', () =>
          inspectHookHealth(command({ command: commandText })),
        ),
      ).toEqual({ status: 'ok' });
    }
    expect(
      withPlatform('linux', () =>
        inspectHookHealth(command({ command: 'bash /Users/alice/hook.sh' })),
      ),
    ).toMatchObject({
      status: 'broken',
      code: 'platform_path_mismatch',
    });
  });

  it('skips redirection targets without hiding the actual script', () => {
    const log = join(tmpRoot(), 'redirect.log');
    const missing = join(tmpRoot(), 'missing.sh');
    writeFileSync(log, '');
    expect(
      inspectHookHealth(command({ command: `bash >&${log} ${missing}` })),
    ).toMatchObject({
      status: 'broken',
      code: 'missing_script',
      message: `Script not found: ${missing}`,
    });
  });

  it('does not probe heredoc bodies as commands', () => {
    expect(
      inspectHookHealth(
        command({ command: "cat > output <<'EOF'\n/opt/missing\nEOF" }),
      ),
    ).toEqual({ status: 'ok' });
  });

  it('does not false-positive platform_path_mismatch on URLs or Windows drive paths', () => {
    for (const commandText of [
      'curl -s https://api.example.com/Users/me/hook',
      'curl -s https://example.invalid/releases/Foo.app/Contents/MacOS/tool',
      'curl -s "https://example.invalid/download?path=/Foo.app/Contents/MacOS/tool"',
      'curl -s "https://example.invalid/download?path=/Users/alice/hook.sh"',
      'curl -s "https://example.invalid/download#path=/Foo.app/Contents/MacOS/tool"',
    ]) {
      expect(
        withPlatform('linux', () =>
          inspectHookHealth(command({ command: commandText })),
        ),
      ).toEqual({ status: 'ok' });
    }
    expect(
      withPlatform('win32', () =>
        inspectHookHealth(command({ command: 'node C:/Users/alice/hook.js' })),
      ).code,
    ).not.toBe('platform_path_mismatch');
  });

  it.skipIf(process.platform === 'win32')(
    'unwraps env / /usr/bin/env wrappers in both shell and exec form',
    () => {
      const missing = join(tmpRoot(), 'env-script.sh');
      expect(
        inspectHookHealth(command({ command: `env FOO=1 bash ${missing}` }))
          .code,
      ).toBe('missing_script');
      expect(
        inspectHookHealth(
          command({ command: `/usr/bin/env python3 ${missing}` }),
        ).code,
      ).toBe('missing_script');
      expect(
        inspectHookHealth(command({ command: 'env', args: ['bash', missing] }))
          .code,
      ).toBe('missing_script');
    },
  );

  it('unwraps env -S split strings', () => {
    const missing = join(tmpRoot(), 'split-script.sh');
    expect(
      inspectHookHealth(
        command({ command: 'env', args: ['-S', `bash ${missing}`] }),
      ).code,
    ).toBe('missing_script');
    expect(
      inspectHookHealth(command({ command: `env -S "bash ${missing}"` })).code,
    ).toBe('missing_script');
  });

  it('recognizes backslash script paths in the win32 tokenizer branch', () => {
    expect(
      withPlatform('win32', () =>
        inspectHookHealth(command({ command: 'bash "C:\\missing\\hook.sh"' })),
      ),
    ).toMatchObject({
      status: 'broken',
      code: 'missing_script',
      message: 'Script not found: C:\\missing\\hook.sh',
    });
  });

  it('ignores health probes on runtime-expanded globs, heredocs and command substitution', () => {
    expect(
      inspectHookHealth(command({ command: 'bash /opt/scripts/*.sh' })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(
        command({ command: 'bash /scripts/lint.sh <<EOF\n-echo ok\nEOF' }),
      ),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(
        command({ command: 'bash "$(git rev-parse --show-toplevel)/lint.sh"' }),
      ),
    ).toEqual({ status: 'ok' });
  });

  it('uses the runner legacy reading for numeric-string timeouts', () => {
    expect(
      inspectHookHealth(command({ timeout: '60000' as unknown as number })),
    ).toMatchObject({ status: 'warning', code: 'legacy_ms_timeout' });
  });

  it('places the expanded exec-form path in the platform mismatch message', () => {
    const status = withPlatform('linux', () =>
      inspectHookHealth(
        command({ command: 'bash', args: ['/Users/alice/hook.sh'] }),
      ),
    );
    expect(status.code).toBe('platform_path_mismatch');
    expect(status.message).toContain('/Users/alice/hook.sh');
  });

  it('ignores unexpanded shell variable paths and malformed non-string args', () => {
    expect(
      inspectHookHealth(command({ command: 'bash /tmp/$HOOK_DIR/run.sh' })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command({ command: 'bash /tmp/${HOOK_DIR}/run.sh' })),
    ).toEqual({ status: 'ok' });
    const missing = join(tmpRoot(), 'after-bad-arg.sh');
    const malformed = {
      type: HookType.Command,
      command: 'bash',
      args: [123, missing],
    } as unknown as CommandHookConfig;
    expect(inspectHookHealth(malformed).code).toBe('missing_script');
  });

  it('fails closed on unknown interpreter/env flags, newline redirects, and unclosed quotes', () => {
    const existingScript = join(tmpRoot(), 'real.sh');
    const absentRc = join(tmpRoot(), 'absent.rc');
    const absentLog = join(tmpRoot(), 'nonexistent.log');
    writeFileSync(existingScript, 'exit 0\n');

    expect(
      inspectHookHealth(
        command({ command: `bash --init-file ${absentRc} ${existingScript}` }),
      ),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(
        command({ command: `bash ${existingScript} >\n${absentLog}` }),
      ),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command({ command: `bash "${absentRc}` })),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(
        command({
          command: `env --unknown-flag ${absentRc} ${existingScript}`,
        }),
      ),
    ).toEqual({ status: 'ok' });
  });

  it('still diagnoses a missing exec-form binary when its literal args contain globs or braces', () => {
    const missingBin = join(tmpRoot(), 'missing-exec-bin');
    expect(
      inspectHookHealth(
        command({ command: missingBin, args: ['--include=*.ts', '{a,b}'] }),
      ),
    ).toMatchObject({
      status: 'broken',
      code: 'missing_executable',
      message: `Executable not found: ${missingBin}`,
    });
  });

  it('diagnoses shell-form missing paths with glob arguments or known no-arg long flags while skipping globbed paths', () => {
    const missingBin = join(tmpRoot(), 'missing-shell-bin');
    const missingScript = join(tmpRoot(), 'missing-norc.sh');
    expect(
      inspectHookHealth(command({ command: `${missingBin} *.txt` })),
    ).toMatchObject({
      status: 'broken',
      code: 'missing_executable',
      message: `Executable not found: ${missingBin}`,
    });
    expect(
      inspectHookHealth(
        command({ command: `bash --noprofile --norc ${missingScript}` }),
      ),
    ).toMatchObject({
      status: 'broken',
      code: 'missing_script',
      message: `Script not found: ${missingScript}`,
    });
    expect(
      inspectHookHealth(
        command({ command: `bash ${join(tmpRoot(), '*.sh')}` }),
      ),
    ).toEqual({ status: 'ok' });
  });

  it('ignores macOS paths inside heredoc bodies while catching globbed macOS scripts', () => {
    expect(
      withPlatform('linux', () =>
        inspectHookHealth(
          command({
            command: "cat > /tmp/out <<'EOF'\n/Users/alice/ignored.sh\nEOF",
          }),
        ),
      ),
    ).toEqual({ status: 'ok' });
    expect(
      withPlatform('linux', () =>
        inspectHookHealth(command({ command: 'bash /Users/alice/*.sh' })),
      ),
    ).toMatchObject({
      status: 'broken',
      code: 'platform_path_mismatch',
    });
  });
});
