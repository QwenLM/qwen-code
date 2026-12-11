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
});
