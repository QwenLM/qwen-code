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

  function existingFile(name: string, executable: boolean): string {
    const filePath = path.join(directory, name);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '#!/bin/sh\n');
    fs.chmodSync(filePath, executable ? 0o755 : 0o644);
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
      message: expect.stringContaining(absent),
    });
  });

  it('reports an existing but non-executable file as broken', () => {
    const filePath = existingFile('not-executable', false);
    expect(inspectHookHealth(command(filePath)).code).toBe(
      'missing_executable',
    );
  });

  it('accepts an existing executable file', () => {
    const filePath = existingFile('runnable', true);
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
      message: expect.stringContaining(script),
    });
  });

  it('keeps a quoted script path with spaces as one token', () => {
    const script = path.join(directory, 'with space.sh');
    expect(inspectHookHealth(command(`bash "${script}"`)).code).toBe(
      'missing_script',
    );
  });

  it('probes the script for an absolute interpreter path', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command(`/usr/bin/bash ${script}`)).code).toBe(
      'missing_script',
    );
  });

  it('does not treat a non-interpreter argument as a script', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command(`echo ${script}`))).toEqual({
      status: 'ok',
    });
  });

  it('reports an absent macOS path as broken on linux', () => {
    expect(
      inspectHookHealth(command('/Users/dev/.local/bin/notify'), 'linux'),
    ).toEqual({
      status: 'broken',
      code: 'platform_path_mismatch',
      message: expect.stringContaining('/Users/dev/.local/bin/notify'),
    });
  });

  it('reports an absent macOS app bundle path as broken on win32', () => {
    expect(
      inspectHookHealth(
        command('/Applications/Thing.app/Contents/MacOS/thing'),
        'win32',
      ).code,
    ).toBe('platform_path_mismatch');
  });

  it('reports an existing macOS-style path as a warning, not broken', () => {
    const filePath = existingFile('Thing.app/Contents/MacOS/thing', true);
    expect(inspectHookHealth(command(filePath), 'linux')).toEqual({
      status: 'warning',
      code: 'platform_path_mismatch',
      message: expect.stringContaining(filePath),
    });
  });

  it('does not flag a macOS path on darwin', () => {
    expect(
      inspectHookHealth(command('/Users/dev/.local/bin/notify'), 'darwin').code,
    ).toBe('missing_executable');
  });

  it('warns about a legacy millisecond timeout', () => {
    expect(inspectHookHealth(command('echo hi', { timeout: 60000 }))).toEqual({
      status: 'warning',
      code: 'legacy_ms_timeout',
      message: expect.stringContaining('60'),
    });
  });

  it('accepts a timeout written in seconds', () => {
    expect(inspectHookHealth(command('echo hi', { timeout: 60 }))).toEqual({
      status: 'ok',
    });
  });

  it('ranks a broken path above a timeout warning', () => {
    expect(
      inspectHookHealth(
        command('/Users/dev/bin/notify', { timeout: 60000 }),
        'linux',
      ).code,
    ).toBe('platform_path_mismatch');
  });

  it('ranks a missing executable above a missing script', () => {
    const absentTool = path.join(directory, 'absent-tool');
    const absentScript = path.join(directory, 'absent.sh');
    expect(
      inspectHookHealth(command(`${absentTool} ${absentScript}`)).code,
    ).toBe('missing_executable');
  });

  it('probes the executable of an exec-form hook', () => {
    const absent = path.join(directory, 'absent-tool');
    expect(inspectHookHealth(command(absent, { args: ['--flag'] })).code).toBe(
      'missing_executable',
    );
  });

  it('does not read exec-form arguments as a script path', () => {
    const script = path.join(directory, 'absent.sh');
    expect(inspectHookHealth(command('node', { args: [script] }))).toEqual({
      status: 'ok',
    });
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
