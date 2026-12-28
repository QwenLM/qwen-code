/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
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

  it('keeps literal command and argument identity across environments', () => {
    const literal = {
      type: 'command',
      command: '${BIN}/node',
      args: ['${TOKEN}'],
    };
    const key = computeHookKey('Stop', undefined, literal);
    for (const value of ['a', 'b']) {
      expect(
        computeHookKey('Stop', undefined, {
          type: 'command',
          command: `${value}/node`,
          commandForDisplay: literal.command,
          args: [value],
          argsForDisplay: literal.args,
        }),
      ).toBe(key);
    }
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
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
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

  it.each(['absolute', 'relative'])(
    'probes %s exec paths only when dollars are literal',
    (kind) => {
      const base = kind === 'absolute' ? dir : '.';
      const command = path.join(base, '$HOME', 'missing');
      const raw = path.join(base, '$$HOME', 'missing');
      const exec = { type: 'command', command, args: [] };
      expect(checkHookHealth(exec, dir)).toEqual({ status: 'ok' });
      expect(
        checkHookHealth({ ...exec, commandForDisplay: raw }, dir),
      ).toMatchObject({
        status: 'broken',
        code: 'missing_executable',
      });
      expect(
        checkHookHealth(
          { ...exec, commandForDisplay: raw + '-different' },
          dir,
        ),
      ).toEqual({ status: 'ok' });
      const script = {
        type: 'command',
        command: process.execPath,
        args: ['--inspect', command + '.js'],
      };
      expect(checkHookHealth(script, dir)).toEqual({ status: 'ok' });
      expect(
        checkHookHealth(
          { ...script, argsForDisplay: ['--inspect', raw + '.js'] },
          dir,
        ),
      ).toMatchObject({
        status: 'broken',
        code: 'missing_script',
      });
    },
  );

  it('defers a repeated script path with ambiguous dollar escaping', () => {
    const script = path.join('$HOME', 'missing.js');
    expect(
      checkHookHealth(
        {
          type: 'command',
          command: process.execPath,
          args: ['--inspect', script, script],
          argsForDisplay: [
            '--inspect',
            path.join('$$HOME', 'missing.js'),
            script,
          ],
        },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('probes literal dollars under the workspace but defers mixed unresolved paths', () => {
    const exec = {
      type: 'command',
      command: '${QWEN_PROJECT_DIR}/$HOME/missing',
      commandForDisplay: '${QWEN_PROJECT_DIR}/$$HOME/missing',
      args: [],
    };
    expect(checkHookHealth(exec, dir)).toMatchObject({
      status: 'broken',
      code: 'missing_executable',
    });
    expect(
      checkHookHealth(
        {
          ...exec,
          command: '$HOME/$BIN/missing',
          commandForDisplay: '$$HOME/$BIN/missing',
        },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('defers numeric environment references mixed with a literal dollar', () => {
    expect(
      checkHookHealth(
        {
          type: 'command',
          command: '$1/$/x',
          commandForDisplay: '$1/$$/x',
          args: [],
        },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('accepts an existing exec-form executable', () => {
    const bin = path.join(dir, 'tool');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(bin, 0o755);
    expect(
      checkHookHealth({ type: 'command', command: bin, args: [] }, dir),
    ).toEqual({ status: 'ok' });
  });

  it('treats empty POSIX PATH components as the workspace for bare exec names', () => {
    if (process.platform === 'win32') return;
    fs.writeFileSync(path.join(dir, 'local-tool'), '#!/bin/sh\n', {
      mode: 0o755,
    });
    const config = { type: 'command', command: 'local-tool', args: [] };
    expect(checkHookHealth(config, dir, ':/usr/bin')).toEqual({ status: 'ok' });
    expect(checkHookHealth(config, dir, '/usr/bin')).toMatchObject({
      status: 'broken',
      code: 'missing_executable',
    });
  });

  it.each(['exe', 'com'])(
    'resolves bare Windows exec names via .%s on PATH only',
    (suffix) => {
      const bin = path.join(dir, 'tools;bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(dir, 'eslint.exe'), '');
      fs.writeFileSync(path.join(bin, 'eslint.cmd'), '');
      vi.stubEnv('PATH', 'missing;"tools;bin"');
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const config = { type: 'command', command: 'eslint', args: [] };
      expect(checkHookHealth(config, dir)).toMatchObject({
        status: 'broken',
        code: 'missing_executable',
      });
      fs.writeFileSync(path.join(bin, `eslint.${suffix}`), '');
      expect(checkHookHealth(config, dir)).toEqual({ status: 'ok' });
    },
  );

  it('does not infer a missing bare executable from a redacted custom PATH', () => {
    vi.stubEnv('PATH', dir);
    const config = {
      type: 'command',
      command: 'absent',
      commandText: 'absent',
      hasCustomPath: true,
    };
    expect(checkHookHealth(config, dir)).toEqual({ status: 'ok' });
    expect(
      checkHookHealth({ ...config, command: './absent' }, dir),
    ).toMatchObject({ code: 'missing_executable' });
  });

  it('checks a script argv with a real interpreter, without shell tokenization', () => {
    const script = 'missing file.js';
    const config = {
      type: 'command',
      command: process.execPath,
      args: ['${QWEN_PROJECT_DIR}/' + script],
    };
    expect(checkHookHealth(config, dir)).toMatchObject({
      status: 'broken',
      code: 'missing_script',
    });
    fs.writeFileSync(path.join(dir, script), '');
    expect(checkHookHealth(config, dir)).toEqual({ status: 'ok' });
    expect(
      checkHookHealth({ ...config, args: ['-e', 'console.log(1)'] }, dir),
    ).toEqual({ status: 'ok' });
  });

  it('substitutes braced exec command placeholders', () => {
    fs.writeFileSync(path.join(dir, 'tool'), '', { mode: 0o755 });
    expect(
      checkHookHealth(
        { type: 'command', command: '${CLAUDE_PROJECT_DIR}/tool', args: [] },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it.each([
    '"$QWEN_PROJECT_DIR/.qwen/hooks/security-check.sh"',
    'bash "${CLAUDE_PROJECT_DIR}/.qwen/hooks/security-check.sh"',
    'sh $GEMINI_PROJECT_DIR/.qwen/hooks/security-check.sh',
  ])('checks expanded project scripts: %s', (command) => {
    const config = { type: 'command', command };
    expect(checkHookHealth(config, dir)).toMatchObject({
      status: 'broken',
      code: 'missing_script',
    });
    fs.mkdirSync(path.join(dir, '.qwen/hooks'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.qwen/hooks/security-check.sh'), '');
    expect(checkHookHealth(config, dir)).toEqual({ status: 'ok' });
  });

  it.each([
    'bash ~/hook.sh',
    '"$HOME/hooks/run.sh"',
    'sh "${X}/hook.sh"',
    'node "$QWEN_PROJECT_DIR/$NAME.js"',
    'bash $(pwd)/hook.sh',
    'sh hooks/*.sh',
    'sh && echo hi',
    'bash "$ROOT"/hook.sh',
  ])('does not diagnose dynamic shell paths: %s', (command) => {
    expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
      status: 'ok',
    });
  });

  it('flags a missing script referenced by a shell-form command', () => {
    const health = checkHookHealth(
      { type: 'command', command: `bash ${path.join(dir, 'gone.sh')}` },
      dir,
    );
    expect(health.status).toBe('broken');
    expect(health.code).toBe('missing_script');
  });

  it('follows core health through shell interpreter options', () => {
    const missing = path.join(dir, 'gone-audit.sh');
    // `-e` (errexit) is a known shell no-arg flag, so the script behind it
    // is still probed — core reports missing_script for the same hook.
    expect(
      checkHookHealth({ type: 'command', command: `bash -e ${missing}` }, dir),
    ).toMatchObject({ status: 'broken', code: 'missing_script' });
  });

  it('follows core health through an env wrapper', () => {
    const missing = path.join(dir, 'gone-tool');
    expect(
      checkHookHealth(
        { type: 'command', command: `env FOO=1 ${missing}` },
        dir,
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_executable' });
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

  it('checks the Node inspector script but not inline inspector code', () => {
    const command = 'node --inspect "$QWEN_PROJECT_DIR/gone.js"';
    expect(checkHookHealth({ type: 'command', command }, dir)).toMatchObject({
      status: 'broken',
      code: 'missing_script',
    });
    fs.writeFileSync(path.join(dir, 'gone.js'), '');
    expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
      status: 'ok',
    });
    expect(
      checkHookHealth(
        { type: 'command', command: 'node --inspect -e "process.exit(0)"' },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('does not misclassify shell redirects, leading env assignments, or shell +flags as missing scripts', () => {
    fs.writeFileSync(path.join(dir, 'hook.sh'), 'echo ok\n');
    fs.writeFileSync(path.join(dir, 'init.sh'), 'echo init\n');
    fs.writeFileSync(path.join(dir, 'script.js'), 'console.log(1)\n');
    for (const command of [
      'bash ./hook.sh',
      'bash ./hook.sh 2>/dev/null',
      'bash 2>&1 ./hook.sh',
      'bash 2>/dev/null ./hook.sh',
      'node 2>/dev/null script.js',
      'BASH_ENV=./init.sh bash ./hook.sh',
      'bash +x ./hook.sh',
      'sh +e ./hook.sh',
    ]) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
        status: 'ok',
      });
    }
    expect(
      checkHookHealth(
        { type: 'command', command: 'bash ./actually-missing.sh' },
        dir,
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_script' });
  });

  it('treats unexpanded env placeholders in exec hooks conservatively beside a missing-path control', () => {
    expect(
      checkHookHealth(
        {
          type: 'command',
          command: '${TOOL_HOME}/bin/check',
          args: ['--check'],
        },
        dir,
      ),
    ).toEqual({ status: 'ok' });
    expect(
      checkHookHealth(
        {
          type: 'command',
          command: path.join(dir, 'no-such-bin'),
          args: ['--check'],
        },
        dir,
      ),
    ).toMatchObject({ status: 'broken', code: 'missing_executable' });
    expect(
      checkHookHealth(
        {
          type: 'command',
          command: process.execPath,
          args: ['${HOOK_DIR}/run.js'],
        },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('refuses .cmd/.bat exec hooks and treats Windows drive-relative paths as explicit', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-win-exec-'));
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      fs.writeFileSync(path.join(binDir, 'eslint.cmd'), '@echo off\r\n');
      fs.writeFileSync(path.join(binDir, 'runner.exe'), '');
      expect(
        checkHookHealth(
          { type: 'command', command: 'eslint', args: ['--check'] },
          dir,
          binDir,
        ),
      ).toMatchObject({ status: 'broken', code: 'missing_executable' });
      expect(
        checkHookHealth(
          { type: 'command', command: 'eslint.cmd', args: ['--check'] },
          dir,
          binDir,
        ),
      ).toMatchObject({ status: 'broken', code: 'missing_executable' });
      expect(
        checkHookHealth(
          {
            type: 'command',
            command: 'eslint.cmd',
            args: ['--check'],
            hasCustomPath: true,
          },
          dir,
          binDir,
        ),
      ).toMatchObject({ status: 'broken', code: 'missing_executable' });
      expect(
        checkHookHealth(
          { type: 'command', command: 'runner', args: ['--check'] },
          dir,
          binDir,
        ),
      ).toEqual({ status: 'ok' });

      // Drive-relative command: on native win32 derive from `dir`'s drive so
      // `path.win32.resolve(dir, driveCmd)` resolves to `<dir>\\tool.exe`; on
      // POSIX simulation `path.resolve(dir, 'C:tool.exe')` checks `<dir>/C:tool.exe`.
      const driveCmd =
        platform.value === 'win32'
          ? `${path.parse(dir).root.slice(0, 2)}tool.exe`
          : 'C:tool.exe';
      fs.writeFileSync(path.resolve(dir, driveCmd), '');
      expect(
        checkHookHealth(
          { type: 'command', command: driveCmd, args: [] },
          dir,
          binDir,
        ),
      ).toEqual({ status: 'ok' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'honors POSIX empty PATH components and resolves bare shell scripts on PATH',
    () => {
      const wsTool = path.join(dir, 'local-tool');
      fs.writeFileSync(wsTool, '#!/bin/sh\n', { mode: 0o755 });
      expect(
        checkHookHealth(
          { type: 'command', command: 'local-tool', args: [] },
          dir,
          '',
        ),
      ).toEqual({ status: 'ok' });

      const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-path-bin-'));
      try {
        const pathScript = path.join(binDir, 'my-path-hook.sh');
        fs.writeFileSync(pathScript, '#!/bin/sh\necho ok\n', { mode: 0o755 });
        expect(
          checkHookHealth(
            { type: 'command', command: 'bash my-path-hook.sh' },
            dir,
            binDir,
          ),
        ).toEqual({ status: 'ok' });
        expect(
          checkHookHealth(
            { type: 'command', command: 'bash missing-path-hook.sh' },
            dir,
            binDir,
          ),
        ).toMatchObject({ status: 'broken', code: 'missing_script' });
      } finally {
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    },
  );

  it('handles quoted cross-platform paths and case-insensitive Windows interpreters', () => {
    for (const command of process.platform === 'win32'
      ? ['"/usr/local/bin/hook.sh"', '"/usr/local/bin/hook.sh" --flag']
      : ['"C:\\hooks\\check.ps1"', '"C:\\hooks\\check.ps1" --strict']) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toMatchObject({
        status: 'broken',
        code: 'platform_path_mismatch',
      });
    }

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      expect(
        checkHookHealth(
          { type: 'command', command: 'Node.EXE missing.js' },
          dir,
          '',
        ),
      ).toMatchObject({ status: 'broken', code: 'missing_script' });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('flags a foreign platform path in shell or exec script arguments', () => {
    const foreign =
      process.platform === 'win32'
        ? '/usr/local/bin/hook.ps1'
        : 'C:\\hooks\\x.ps1';
    const shellCommands = [
      `powershell -File ${foreign}`,
      `bash ${foreign}`,
      `bash -e ${foreign}`,
      `bash -l ${foreign}`,
      `sh -e ${foreign}`,
      `bash --noprofile ${foreign}`,
      `node --no-warnings ${foreign}`,
      `node --require helper.js ${foreign}`,
      `cmd /c ${foreign}`,
      `cmd /k ${foreign}`,
      `cmd /K ${foreign}`,
      `cmd -c ${foreign}`,
      `cmd -k ${foreign}`,
      ...(process.platform === 'win32'
        ? []
        : [`sh "${foreign}"`, `cmd /c "${foreign}"`]),
    ];
    for (const command of shellCommands) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toMatchObject({
        status: 'broken',
        code: 'platform_path_mismatch',
      });
    }
    for (const args of [[foreign], ['-e', foreign]]) {
      expect(
        checkHookHealth({ type: 'command', command: 'bash', args }, dir),
      ).toMatchObject({
        status: 'broken',
        code: 'platform_path_mismatch',
      });
    }
    expect(
      checkHookHealth({ type: 'command', command: 'cmd /c echo hi' }, dir),
    ).toEqual({ status: 'ok' });
    fs.writeFileSync(path.join(dir, 'check.js'), '');
    fs.writeFileSync(path.join(dir, 'run.sh'), '');
    fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
    const foreignArg =
      process.platform === 'win32' ? '/api/v1' : 'C:\\tmp\\out.json';
    for (const command of [
      `node check.js --report ${foreignArg}`,
      `bash run.sh ${foreignArg}`,
    ]) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
        status: 'ok',
      });
    }
    expect(
      checkHookHealth(
        {
          type: 'command',
          command: 'node',
          args: ['check.js', '--report', foreignArg],
        },
        dir,
      ),
    ).toEqual({ status: 'ok' });
  });

  it('stops probing at unknown or value-taking interpreter flags', () => {
    for (const command of [
      `node --require helper.js ${path.join(dir, 'gone.js')}`,
      `python3 -W ignore ${path.join(dir, 'gone.py')}`,
    ]) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toEqual({
        status: 'ok',
      });
    }
    for (const command of [
      `powershell -File ${path.join(dir, 'gone.ps1')}`,
      `cmd /c ${path.join(dir, 'gone.ps1')}`,
    ]) {
      expect(checkHookHealth({ type: 'command', command }, dir)).toMatchObject({
        status: 'broken',
        code: 'missing_script',
      });
    }
  });
});
