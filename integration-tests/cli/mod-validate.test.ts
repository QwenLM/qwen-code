/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { removeScratchDir } from '../scratch-dir.js';

const bundle = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));

describe('qwen extensions validate on the built CLI', () => {
  let scratch: string;

  beforeEach(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'qwen-mod-validate-'));
  });

  afterEach(() => removeScratchDir(scratch));

  async function put(file: string, content: string) {
    const target = join(scratch, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    return target;
  }

  async function validate(register: string) {
    await put('mod/qwen-extension.json', '{"name":"mod","version":"1.0.0"}');
    await put('mod/hooks/hooks.json', '{"modules":["./register.js"]}');
    await put('mod/hooks/register.js', register);
    const child = spawn(
      process.execPath,
      [bundle, 'extensions', 'validate', '../mod'],
      {
        cwd: join(scratch, 'workspace'),
        env: {
          PATH: process.env['PATH'],
          HOME: join(scratch, 'home'),
          USERPROFILE: join(scratch, 'home'),
          QWEN_HOME: join(scratch, 'settings'),
          QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
          QWEN_CODE_SYSTEM_SETTINGS_PATH: join(scratch, 'policy.json'),
          QWEN_CODE_SYSTEM_DEFAULTS_PATH: join(scratch, 'defaults.json'),
          QWEN_TELEMETRY_DISABLED: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      },
    );
    const closed = once(child, 'close');
    const stderr = text(child.stderr);
    // The reader is slow, so a command that does not wait loses the rest.
    await setTimeout(1_000);
    const stdout = await text(child.stdout);
    return { code: (await closed)[0], stdout, stderr: await stderr };
  }

  it('reports whole, or gives the reason, and leaves the settings alone', async () => {
    const settings = {
      // Loading these would add a version to the first and reset the second.
      user: await put('settings/settings.json', '{"theme":"Default"}'),
      workspace: await put('workspace/.qwen/settings.json', '{"broken":\n'),
    };
    const report = await validate(`export function register(on) {
      const hook = () => { throw new Error('a hook ran'); };
      on('session.start', hook);
      // The registration fits the worker's limit, but the report is larger.
      for (let i = 0; i < 125; i++) {
        on('ui.' + 'long'.repeat(516) + String(i).padStart(3, '0'), hook);
      }
    }`);
    expect(report).toMatchObject({ code: 0, stderr: '' });
    expect(report.stdout.length).toBeGreaterThan(260_000);
    expect(report.stdout).toMatch(/^Mod "mod" loads\.\n/);
    expect(report.stdout).toMatch(/\n {2}session\.start {2,60}yes +yes +yes\n/);
    expect(report.stdout).toMatch(/experimental\.mods on\.\n$/);

    expect(await validate(`throw new Error('BROKEN');`)).toMatchObject({
      code: 1,
      stdout: '',
      stderr: expect.stringMatching(/^This Mod does not load: .*BROKEN/),
    });

    expect(await readFile(settings.user, 'utf8')).toBe('{"theme":"Default"}');
    expect(await readFile(settings.workspace, 'utf8')).toBe('{"broken":\n');
  });
});
