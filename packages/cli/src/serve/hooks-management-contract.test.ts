/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkHookHealth,
  computeHookKey,
} from './hooks-management-contract.js';

// Hard-coded vectors pin the shared v1 contract (PR 1 / PR 2 / PR 3): a
// refactor that reorders canonical fields or changes the digest length must
// fail here, not silently re-key every persisted disable list.
describe('computeHookKey (v1 shared contract)', () => {
  it('keys a shell-form command hook', () => {
    expect(
      computeHookKey('PreToolUse', 'Bash', {
        type: 'command',
        command: 'echo hi',
      }),
    ).toBe('v1:PreToolUse:Bash:680a506a7592e1fb');
  });

  it('keys an exec-form command hook including args', () => {
    expect(
      computeHookKey('PreToolUse', 'Bash', {
        type: 'command',
        command: '/bin/echo',
        args: ['hi'],
      }),
    ).toBe('v1:PreToolUse:Bash:56cb12f590d090b9');
  });

  it('ignores non-contract fields (name, timeout, env)', () => {
    expect(
      computeHookKey('PreToolUse', 'Bash', {
        type: 'command',
        command: 'echo hi',
        name: 'renamed',
        timeout: 5,
        env: { A: 'B' },
      } as Parameters<typeof computeHookKey>[2]),
    ).toBe('v1:PreToolUse:Bash:680a506a7592e1fb');
  });

  it('keys http, prompt and function hooks', () => {
    expect(
      computeHookKey('PostToolUse', undefined, {
        type: 'http',
        url: 'https://x.dev/hook',
      }),
    ).toBe('v1:PostToolUse:*:c730e2d0c673378c');
    expect(
      computeHookKey('Stop', '', { type: 'prompt', prompt: 'do it' }),
    ).toBe('v1:Stop:*:3a12dfa569db65eb');
    expect(
      computeHookKey('SessionStart', undefined, { type: 'function', id: 'f1' }),
    ).toBe('v1:SessionStart:*:c18ae89db8c7020a');
    expect(
      computeHookKey('SessionStart', undefined, {
        type: 'function',
        name: 'named',
      }),
    ).toBe('v1:SessionStart:*:a2be2080db5c80b7');
    expect(
      computeHookKey('SessionStart', undefined, { type: 'function' }),
    ).toBe('v1:SessionStart:*:2e07fb51393fb3e5');
  });

  it('distinguishes matcher and event', () => {
    const config = { type: 'command', command: 'echo hi' };
    expect(computeHookKey('PreToolUse', 'Bash', config)).not.toBe(
      computeHookKey('PreToolUse', 'Write', config),
    );
    expect(computeHookKey('PreToolUse', 'Bash', config)).not.toBe(
      computeHookKey('PostToolUse', 'Bash', config),
    );
  });
});

describe('checkHookHealth (read-only static)', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-health-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports ok for non-command hooks', () => {
    expect(
      checkHookHealth({ type: 'http', url: 'https://x.dev' }, dir),
    ).toEqual({ status: 'ok' });
    expect(checkHookHealth({ type: 'prompt', prompt: 'p' }, dir)).toEqual({
      status: 'ok',
    });
  });

  it('flags a missing exec-form executable', () => {
    const health = checkHookHealth(
      {
        type: 'command',
        command: path.join(dir, 'missing-bin'),
        args: ['x'],
      },
      dir,
    );
    expect(health.status).toBe('broken');
    expect(health.code).toBe('missing_executable');
  });

  it('accepts an existing exec-form executable', () => {
    const bin = path.join(dir, 'tool');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(bin, 0o755);
    expect(
      checkHookHealth({ type: 'command', command: bin, args: [] }, dir),
    ).toEqual({ status: 'ok' });
  });

  it('flags a missing script referenced by a shell-form command', () => {
    const health = checkHookHealth(
      { type: 'command', command: `bash ${path.join(dir, 'gone.sh')}` },
      dir,
    );
    expect(health.status).toBe('broken');
    expect(health.code).toBe('missing_script');
  });

  it('accepts a shell-form command whose script exists', () => {
    const script = path.join(dir, 'here.sh');
    fs.writeFileSync(script, 'echo ok\n');
    expect(
      checkHookHealth({ type: 'command', command: `bash ${script}` }, dir),
    ).toEqual({ status: 'ok' });
  });

  it('does not probe interpreter names appearing mid-command', () => {
    expect(
      checkHookHealth(
        { type: 'command', command: 'echo node missing.js' },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('resolves relative script paths against the workspace cwd', () => {
    fs.writeFileSync(path.join(dir, 'rel.sh'), 'echo ok\n');
    expect(
      checkHookHealth({ type: 'command', command: 'bash rel.sh' }, dir),
    ).toEqual({ status: 'ok' });
    expect(
      checkHookHealth({ type: 'command', command: 'bash rel.sh' }, os.tmpdir()),
    ).toMatchObject({ status: 'broken', code: 'missing_script' });
  });

  it('flags a cross-platform path', () => {
    const foreign =
      process.platform === 'win32' ? '/usr/local/bin/tool' : 'C:\\hooks\\x.ps1';
    const health = checkHookHealth(
      { type: 'command', command: foreign, args: [] },
      dir,
    );
    expect(health.status).toBe('broken');
    expect(health.code).toBe('platform_path_mismatch');
  });

  it('warns on a legacy millisecond timeout', () => {
    expect(
      checkHookHealth(
        { type: 'command', command: 'echo hi', timeout: 30000 },
        dir,
      ),
    ).toMatchObject({ status: 'warning', code: 'legacy_ms_timeout' });
    expect(
      checkHookHealth(
        { type: 'command', command: 'echo hi', timeout: 60 },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('prefers the broken verdict over the legacy warning', () => {
    const health = checkHookHealth(
      {
        type: 'command',
        command: path.join(dir, 'missing-bin'),
        args: [],
        timeout: 30000,
      },
      dir,
    );
    expect(health.status).toBe('broken');
    expect(health.code).toBe('missing_executable');
  });

  it('does not probe inline code passed to an interpreter flag', () => {
    for (const command of [
      "bash -c 'echo hi'",
      "bash -lc 'echo hi'",
      "node -e 'process.exit(0)'",
      "python3 -c 'pass'",
      `sh -s ${path.join(dir, 'gone.sh')}`,
      `bash -s ${path.join(dir, 'gone.sh')}`,
      `bash -O extglob ${path.join(dir, 'gone.sh')}`,
      `ruby -E utf-8 ${path.join(dir, 'gone.rb')}`,
      "bash -O extglob -c 'echo hi'",
    ]) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
        status: 'ok',
      });
    }
  });

  it('skips boolean interpreter flags before probing the script', () => {
    expect(
      checkHookHealth(
        { type: 'command', command: `python3 -u ${path.join(dir, 'gone.py')}` },
        dir,
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_script' });
    expect(
      checkHookHealth(
        { type: 'command', command: `bash -xu ${path.join(dir, 'gone.sh')}` },
        dir,
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_script' });
    const script = path.join(dir, 'here.py');
    fs.writeFileSync(script, 'pass\n');
    expect(
      checkHookHealth(
        { type: 'command', command: `python3 -u ${script}` },
        dir,
      ),
    ).toEqual({ status: 'ok' });
    expect(
      checkHookHealth(
        { type: 'command', command: `python3 -u "${script}"` },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('stops probing at long or value-taking interpreter flags', () => {
    for (const command of [
      `node --inspect ${path.join(dir, 'gone.js')}`,
      `powershell -File ${path.join(dir, 'gone.ps1')}`,
      `python3 -W ignore ${path.join(dir, 'gone.py')}`,
    ]) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
        status: 'ok',
      });
    }
  });
});
