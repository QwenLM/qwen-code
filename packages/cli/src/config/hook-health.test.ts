/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { inspectHookHealth } from './hook-health.js';

const command = (
  value: string,
  extra: Record<string, unknown> = {},
): HookConfig =>
  ({ type: HookType.Command, command: value, ...extra }) as HookConfig;

describe('inspectHookHealth', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-health-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function existingFile(name: string): string {
    const filePath = path.join(directory, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '#!/bin/sh\n');
    return filePath;
  }

  it('reports a plain shell command as ok', () => {
    expect(inspectHookHealth(command('echo hi'))).toEqual({ status: 'ok' });
  });

  it('reports a missing absolute executable as broken', () => {
    const absent = path.join(directory, 'absent-tool');
    expect(inspectHookHealth(command(absent))).toEqual({
      status: 'broken',
      code: 'missing_executable',
      message: `Executable not found: ${absent}`,
    });
  });

  it('checks existence, not the executable bit, as the shared contract requires', () => {
    const filePath = existingFile('present-without-exec-bit');
    fs.chmodSync(filePath, 0o644);
    expect(inspectHookHealth(command(filePath))).toEqual({ status: 'ok' });
  });

  it('does not probe a bare executable name resolved through PATH', () => {
    expect(inspectHookHealth(command('definitely-not-on-path'))).toEqual({
      status: 'ok',
    });
  });

  it('reports a missing interpreter script as broken', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command(`bash ${script}`))).toEqual({
      status: 'broken',
      code: 'missing_script',
      message: `Script not found: ${script}`,
    });
  });

  it('keeps a quoted script path with spaces as one token', () => {
    const script = path.join(directory, 'with space.sh');
    expect(inspectHookHealth(command(`bash "${script}"`)).code).toBe(
      'missing_script',
    );
  });

  it('probes an interpreter pair later in the command line', () => {
    const script = path.join(directory, 'absent.sh');
    expect(
      inspectHookHealth(command(`cd ${directory} && bash ${script}`)).code,
    ).toBe('missing_script');
  });

  // The interpreter head is a fixture this test controls: a host path such as
  // /usr/bin/bash does not exist on macOS, where core would report
  // missing_executable before ever probing the script.
  it('probes the script for an absolute interpreter path', () => {
    const interpreter = existingFile('bash');
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command(`${interpreter} ${script}`)).code).toBe(
      'missing_script',
    );
    fs.rmSync(interpreter);
    expect(inspectHookHealth(command(`${interpreter} ${script}`)).code).toBe(
      'missing_executable',
    );
  });

  it('does not treat a non-interpreter argument as a script', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command(`echo ${script}`))).toEqual({
      status: 'ok',
    });
  });

  // On win32 the fixture joins to a native drive path, which core correctly
  // classifies as Windows rather than macOS; pin this POSIX case off win32.
  it.skipIf(process.platform === 'darwin' || process.platform === 'win32')(
    'reports a macOS path as broken on this platform even when it exists',
    () => {
      const filePath = existingFile('Thing.app/Contents/MacOS/thing');
      expect(inspectHookHealth(command(filePath))).toEqual({
        status: 'broken',
        code: 'platform_path_mismatch',
        message: `Hook references a macOS path on ${process.platform}: ${filePath}`,
      });
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'reports an absent macOS user path as broken',
    () => {
      expect(
        inspectHookHealth(command('/Users/dev/.local/bin/notify')).code,
      ).toBe('platform_path_mismatch');
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'reports a macOS path carried in exec-form arguments',
    () => {
      expect(
        inspectHookHealth(command('node', { args: ['/Users/dev/script.js'] }))
          .code,
      ).toBe('platform_path_mismatch');
    },
  );

  it.skipIf(process.platform === 'darwin')(
    'reports the offending macOS argument, not just the executable',
    () => {
      const health = inspectHookHealth(
        command('node', { args: ['/Users/dev/script.js'] }),
      );
      expect(health.message).toContain('node');
      expect(health.message).toContain('/Users/dev/script.js');
    },
  );

  it.skipIf(process.platform === 'darwin')(
    're-exports core macOS path semantics (flags macOS executables/scripts, ignores Windows/WSL/comments/echo strings)',
    () => {
      expect(
        inspectHookHealth(
          command(
            '/Users/alice/.claude/hooks/notify.sh "${CLAUDE_PROJECT_DIR}"',
          ),
        ).code,
      ).toBe('platform_path_mismatch');
      expect(
        inspectHookHealth(
          command('/Users/alice/bin/my-hook', {
            args: ['--glob', '*.ts', '{"a":1}'],
          }),
        ).code,
      ).toBe('platform_path_mismatch');
      expect(
        inspectHookHealth(command('echo "Error: /Users/alice/foo"')),
      ).toEqual({ status: 'ok' });
      expect(inspectHookHealth(command('echo ok # /Users/alice/foo'))).toEqual({
        status: 'ok',
      });
      expect(
        inspectHookHealth(
          command('echo', {
            args: ['https://example.com/Foo.app/Contents/file'],
          }),
        ),
      ).toEqual({ status: 'ok' });
      expect(
        inspectHookHealth(
          command('echo', {
            args: ['C:/Users/dev/notify.js'],
          }),
        ),
      ).toEqual({ status: 'ok' });
      expect(
        inspectHookHealth(
          command('echo', {
            args: ['/mnt/c/Users/dev/notify.js'],
          }),
        ),
      ).toEqual({ status: 'ok' });
    },
  );

  it('probes the executable of an exec-form hook even when literal args contain glob or brace characters', () => {
    const absent = path.join(directory, 'absent-tool');
    expect(
      inspectHookHealth(
        command(absent, { args: ['--flag', '*.ts', '{"a":1}'] }),
      ).code,
    ).toBe('missing_executable');
  });

  it('probes an absolute script argument of an exec-form interpreter', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command('node', { args: [script] })).code).toBe(
      'missing_script',
    );
  });

  it('does not probe a non-interpreter exec-form argument as a script', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command('echo', { args: [script] }))).toEqual({
      status: 'ok',
    });
  });

  it('treats inline --eval= and bundled -pe code as code, not a following script path', () => {
    const missing = path.join(directory, 'absent.js');
    expect(
      inspectHookHealth(
        command('node', {
          args: ['--eval=process.exit(0)', missing],
        }),
      ),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth(command(`node --eval='process.exit(0)' ${missing}`)),
    ).toEqual({ status: 'ok' });
    expect(inspectHookHealth(command(`node -pe '${missing}'`))).toEqual({
      status: 'ok',
    });
  });

  // /usr/bin/env is an absolute path on win32 too, so it would be probed as a
  // missing executable before the unwrapped script is considered.
  it.skipIf(process.platform === 'win32')(
    'unwraps env -S with leading KEY=VAL assignments before probing the script',
    () => {
      const missing = path.join(directory, 'absent.sh');
      expect(
        inspectHookHealth(command(`/usr/bin/env -S "FOO=1 bash ${missing}"`))
          .code,
      ).toBe('missing_script');
    },
  );

  it('probes a script after interpreter options', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command(`bash -e ${script}`)).code).toBe(
      'missing_script',
    );
  });

  it('probes scripts after known interpreter flags and fails closed on unknown flags', () => {
    const script = path.join(directory, 'absent.js');
    const optEnv = path.join(directory, 'absent.env');
    const presentScript = existingFile('present-node.js');
    expect(
      inspectHookHealth(command(`node --no-warnings ${script}`)).code,
    ).toBe('missing_script');
    expect(
      inspectHookHealth(command(`bash +e ${path.join(directory, 'absent.sh')}`))
        .code,
    ).toBe('missing_script');
    expect(
      inspectHookHealth(
        command(`env --unset FOO ${path.join(directory, 'absent-bin')}`),
      ).code,
    ).toBe('missing_executable');
    expect(
      inspectHookHealth(
        command(`node --env-file-if-exists ${optEnv} ${presentScript}`),
      ),
    ).toEqual({ status: 'ok' });
  });

  it('probes scripts after shell token boundaries', () => {
    const script = existingFile('present.sh');
    expect(inspectHookHealth(command(`bash ${script}; echo done`))).toEqual({
      status: 'ok',
    });
  });

  it.skipIf(process.platform === 'win32')(
    'preserves backslash-escaped spaces in a script path',
    () => {
      const script = existingFile('with space/present.sh');
      const escaped = script.replace(/ /g, '\\ ');
      expect(inspectHookHealth(command(`bash ${escaped}`))).toEqual({
        status: 'ok',
      });
    },
  );

  it('warns when the legacy timeout is a numeric string', () => {
    expect(inspectHookHealth(command('echo hi', { timeout: '60000' }))).toEqual(
      expect.objectContaining({
        status: 'warning',
        code: 'legacy_ms_timeout',
      }),
    );
  });

  it('warns about a legacy millisecond timeout', () => {
    const health = inspectHookHealth(command('echo hi', { timeout: 60000 }));
    expect(health.status).toBe('warning');
    expect(health.code).toBe('legacy_ms_timeout');
    expect(health.message).toContain('60000');
  });

  it('accepts a timeout written in seconds', () => {
    expect(inspectHookHealth(command('echo hi', { timeout: 60 }))).toEqual({
      status: 'ok',
    });
  });

  it.skipIf(process.platform === 'darwin')(
    'ranks a macOS path above a timeout warning',
    () => {
      expect(
        inspectHookHealth(command('/Users/dev/bin/notify', { timeout: 60000 }))
          .code,
      ).toBe('platform_path_mismatch');
    },
  );

  it('ranks a missing executable above a missing script', () => {
    const absentTool = path.join(directory, 'absent-tool');
    const absentScript = path.join(directory, 'absent.sh');
    expect(
      inspectHookHealth(command(`${absentTool} ${absentScript}`)).code,
    ).toBe('missing_executable');
  });

  it('leaves http, prompt and function hooks ok', () => {
    expect(
      inspectHookHealth({
        type: HookType.Http,
        url: 'https://example.invalid/hook',
        timeout: 60000,
      } as HookConfig),
    ).toEqual({ status: 'ok' });
    expect(
      inspectHookHealth({
        type: HookType.Prompt,
        prompt: 'check',
        timeout: 60000,
      } as HookConfig),
    ).toEqual({ status: 'ok' });
  });
});
