/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  escapeShellArg,
  getShellConfiguration,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { computeHookKey } from '../../config/hook-management.js';
import {
  commandHook,
  createHookSettingsFixture,
  hookBlock,
  type HookSettingsFixture,
} from '../../test-utils/hook-settings-fixture.js';
import { handleDoctor } from './doctor.js';

const state = vi.hoisted(() => ({
  workspace: '',
  out: [] as string[],
  err: [] as string[],
}));

vi.mock('@qwen-code/settings/config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@qwen-code/settings/config/settings.js')
    >();
  return {
    ...actual,
    loadSettings: () =>
      actual.loadSettings(state.workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }),
  };
});

vi.mock(
  '@qwen-code/qwen-code-core/utils/shell-utils.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/shell-utils.js')
      >();
    return {
      ...actual,
      getShellConfiguration: vi.fn(actual.getShellConfiguration),
    };
  },
);

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: (line: string) => {
    state.out.push(line);
  },
  writeStderrLine: (line: string) => {
    state.err.push(line);
  },
}));

describe('qwen hooks doctor', () => {
  let fixture: HookSettingsFixture;

  beforeEach(() => {
    state.out = [];
    state.err = [];
    fixture = createHookSettingsFixture('hooks-doctor-');
    state.workspace = fixture.workspace;
    fixture.writeUser({
      hooks: hookBlock('PreToolUse', [
        commandHook('/Users/dev/.local/bin/notify'),
        commandHook(`bash ${fixture.root}/absent.sh`),
        commandHook('echo ok', { timeout: 60000 }),
      ]),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo ws')]),
    });
  });

  afterEach(() => {
    vi.mocked(getShellConfiguration).mockRestore();
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('summarizes counts and names every finding', () => {
    handleDoctor({});
    const text = state.out.join('\n');
    expect(text).toContain('4 configured, 2 broken, 1 warning');
    expect(text).toContain('[broken]');
    expect(text).toContain('[warning]');
    expect(text).toContain('absent.sh');
  });

  it('keeps the hooks.disabled label without listing disabling scopes', () => {
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [
          commandHook(`bash ${fixture.root}/absent.sh`, { name: 'notify' }),
        ]),
        disabled: ['notify'],
      },
    });

    handleDoctor({});

    const text = state.out.join('\n');
    expect(text).toContain('disabled (hooks.disabled)');
    expect(text).not.toContain('hooks.disabled in');
  });

  it('does not suggest an unsupported deletion scope for system hooks', () => {
    fixture.writeSystem({
      hooks: hookBlock('Stop', [
        commandHook('/Deps/dev/no-tool', { name: 'admin-only' }),
      ]),
    });
    handleDoctor({ json: true });
    const report = JSON.parse(state.out[0]!);
    const system = report.findings.find(
      (finding: { scope: string }) => finding.scope === 'system',
    );
    expect(system.name).toBe('admin-only');
    expect(system.removeCommand).toBeNull();
    expect(state.out.join('\n')).not.toContain(
      'qwen hooks remove admin-only --scope system',
    );
  });

  it('omits removeCommand when a fallback name would resolve to another hook or is invalid', () => {
    const missing = '/Deps/dev/no-tool';
    fixture.writeUser({
      hooks: {
        ...hookBlock('PreToolUse', [commandHook('echo innocent-guard')]),
        ...hookBlock('Stop', [
          commandHook(missing, { name: 'v1:PreToolUse', timeout: 5 }),
          commandHook(missing, { name: 'other-broken', timeout: 50 }),
          commandHook('/Deps/dev/no-tool-2', { name: '', timeout: 5 }),
          commandHook('/Deps/dev/no-tool-2', { name: '-bad', timeout: 50 }),
        ]),
      },
    });
    handleDoctor({ json: true });
    const report = JSON.parse(state.out[0]!);
    const byName = new Map(
      report.findings.map(
        (finding: { name: string | null; removeCommand: string | null }) => [
          finding.name,
          finding.removeCommand,
        ],
      ),
    );
    expect(byName.get('v1:PreToolUse')).toBeNull();
    expect(byName.get('')).toBeNull();
    expect(byName.get('-bad')).toBeNull();
    expect(byName.get('other-broken')).toContain('other-broken');
  });

  it('prints a pasteable disable command for each broken hook', () => {
    handleDoctor({});
    const suggestions = state.out.filter((line) =>
      line.trimStart().startsWith('disable: qwen hooks disable '),
    );
    expect(suggestions).toHaveLength(2);
    expect(state.out.join('\n')).toContain(
      'Disable every broken hook: qwen hooks disable --broken',
    );
  });

  it('emits one JSON report that keeps exit status 0 with findings', () => {
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => undefined) as never);
    handleDoctor({ json: true });
    expect(exit).not.toHaveBeenCalled();
    expect(state.out).toHaveLength(1);
    const report = JSON.parse(state.out[0]!);
    expect(report).toMatchObject({
      total: 4,
      broken: 2,
      warning: 1,
      disableAllHooks: false,
    });
    expect(report.findings).toHaveLength(3);
    const broken = report.findings.filter(
      (finding: { health: { status: string } }) =>
        finding.health.status === 'broken',
    );
    expect(broken).toHaveLength(2);
    for (const finding of broken) {
      expect(finding.disableCommand).toBe(
        `qwen hooks disable ${escapeShellArg(finding.hookKey, getShellConfiguration().shell)}`,
      );
    }
    exit.mockRestore();
  });

  it('shell-quotes a hookKey before pasting it into a command', () => {
    const marker = path.join(fixture.root, 'injected');
    const capture = path.join(fixture.root, 'argv');
    const matcher = `Bash $(touch ${marker})`;
    fixture.writeUser({
      hooks: hookBlock(
        'PreToolUse',
        [commandHook('/Users/dev/no-tool')],
        matcher,
      ),
    });
    handleDoctor({});
    const suggestion = state.out
      .find((line) => line.trimStart().startsWith('disable: '))!
      .trim();
    const bin = path.join(fixture.root, 'bin');
    fs.mkdirSync(bin);
    // Paste exactly what doctor printed: the suggestion already carries the
    // executable token, so prepending another 'qwen' would test a doubled
    // command no code path emits.
    const command = suggestion.slice('disable: '.length);
    if (process.platform === 'win32') {
      expect(command).toContain(marker);
      expect(fs.existsSync(marker)).toBe(false);
      return;
    }
    fs.writeFileSync(
      path.join(bin, 'qwen'),
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE_FILE"\n',
      { mode: 0o755 },
    );
    execFileSync('/bin/bash', ['-c', command], {
      env: { ...process.env, PATH: bin, CAPTURE_FILE: capture },
    });
    const args = fs.readFileSync(capture, 'utf8').trimEnd().split('\n');
    expect(args).toEqual([
      'hooks',
      'disable',
      expect.stringContaining(':Bash $(touch '),
    ]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves an exact key containing terminal control characters when pasted',
    () => {
      const matcher = 'Bash\x1b[31m\nInjected';
      fixture.writeUser({
        hooks: hookBlock(
          'PreToolUse',
          [commandHook('/Users/dev/no-tool')],
          matcher,
        ),
      });
      const key = computeHookKey(
        commandHook('/Users/dev/no-tool') as unknown as HookConfig,
        'PreToolUse',
        matcher,
      );
      handleDoctor({ json: true });
      const report = JSON.parse(state.out[0]!);
      const command = report.findings[0].disableCommand;
      expect(command).not.toContain('\x1b');
      expect(command).not.toContain('\n');
      const capture = path.join(fixture.root, 'argv');
      const bin = path.join(fixture.root, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'qwen'),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE_FILE"\n',
        { mode: 0o755 },
      );
      execFileSync('/bin/bash', ['-c', command], {
        env: { ...process.env, PATH: bin, CAPTURE_FILE: capture },
      });
      expect(fs.readFileSync(capture, 'utf8')).toEqual(
        ['hooks', 'disable', key].join('\n') + '\n',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves C1 controls, quotes and DEL in a Bash-executed suggestion',
    () => {
      vi.mocked(getShellConfiguration).mockReturnValue({
        executable: 'bash',
        argsPrefix: ['-c'],
        shell: 'bash',
      });
      const matcher = "C1\u009b'\\\x7f";
      fixture.writeUser({
        hooks: hookBlock(
          'PreToolUse',
          [commandHook('/Users/dev/no-tool')],
          matcher,
        ),
      });
      const key = computeHookKey(
        commandHook('/Users/dev/no-tool') as unknown as HookConfig,
        'PreToolUse',
        matcher,
      );
      handleDoctor({ json: true });
      const report = JSON.parse(state.out[0]!);
      const command = report.findings[0].disableCommand;
      expect(report.findings[0].hookKey).toBe(key);
      expect(command).toContain('\\302\\233');
      expect(command).toContain("\\'");
      expect(command).toContain('\\\\');
      expect(command).toContain('\\x7f');
      expect(
        [...command].some((char) => {
          const code = char.codePointAt(0)!;
          return code < 0x20 || (code >= 0x7f && code <= 0x9f);
        }),
      ).toBe(false);

      const capture = path.join(fixture.root, 'argv');
      const bin = path.join(fixture.root, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, 'qwen'),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$CAPTURE_FILE"\n',
        { mode: 0o755 },
      );
      // A non-UTF-8 locale leaves bash's \uXXXX literal, and bash 3.2 (macOS)
      // has no \uXXXX at all: the octal UTF-8 form must replay under both.
      for (const locale of ['C', 'C.UTF-8']) {
        execFileSync('/bin/bash', ['-c', command], {
          env: {
            ...process.env,
            PATH: bin,
            CAPTURE_FILE: capture,
            LC_ALL: locale,
            LANG: locale,
          },
        });
        expect(fs.readFileSync(capture, 'utf8')).toEqual(
          ['hooks', 'disable', key].join('\n') + '\n',
        );
      }
    },
  );

  it('does not print or serialize a false cmd suggestion for controls', () => {
    vi.mocked(getShellConfiguration).mockReturnValue({
      executable: 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c'],
      shell: 'cmd',
    });
    const matcher = 'Bash\u009b\nInjected';
    fixture.writeUser({
      hooks: hookBlock(
        'PreToolUse',
        [commandHook('/Users/dev/no-tool')],
        matcher,
      ),
    });
    handleDoctor({ json: true });
    const serialized = state.out[0]!;
    expect(
      [...serialized].some((char) => {
        const code = char.codePointAt(0)!;
        return code < 0x20 || (code >= 0x7f && code <= 0x9f);
      }),
    ).toBe(false);
    const report = JSON.parse(serialized);
    expect(report.findings[0].disableCommand).toBeNull();
    expect(report.findings[0].hookKey).toBe(
      computeHookKey(
        commandHook('/Users/dev/no-tool') as unknown as HookConfig,
        'PreToolUse',
        matcher,
      ),
    );

    state.out = [];
    handleDoctor({});
    const output = state.out.join('\n');
    expect(output).toContain(
      'This key cannot be represented by a safe pasteable command here',
    );
    expect(output).toContain('settings.json');
    expect(output).not.toContain('\u009b');
    expect(output).not.toContain('disable: qwen hooks disable');
  });

  it('falls back to a unique pasteable name for the disable suggestion on cmd', () => {
    vi.mocked(getShellConfiguration).mockReturnValue({
      executable: 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c'],
      shell: 'cmd',
    });
    const matcher = 'Bash%X%';
    fixture.writeUser({
      hooks: hookBlock(
        'PreToolUse',
        [commandHook('/Users/dev/no-tool', { name: 'my-tool' })],
        matcher,
      ),
    });
    handleDoctor({ json: true });
    const report = JSON.parse(state.out[0]!);
    // The key embeds a cmd-refused matcher, but the unique name still resolves
    // (cmd quotes the name argument).
    expect(report.findings[0].disableCommand).toBe(
      'qwen hooks disable "my-tool"',
    );
  });

  it('does not suggest a name that prefix-matches a healthy hook in another scope', () => {
    vi.mocked(getShellConfiguration).mockReturnValue({
      executable: 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c'],
      shell: 'cmd',
    });
    // User broken hook whose name looks like a key prefix of the healthy
    // workspace Stop hook; the key itself is cmd-refused.
    fixture.writeUser({
      hooks: hookBlock(
        'PreToolUse',
        [commandHook('/Users/dev/no-tool', { name: 'v1:Stop' })],
        'Bash%X%',
      ),
    });
    fixture.writeWorkspace({
      hooks: hookBlock('Stop', [commandHook('echo healthy-ws')]),
    });
    handleDoctor({ json: true });
    const report = JSON.parse(state.out[0]!);
    const userFinding = report.findings.find(
      (f: { hookKey: string }) => !f.hookKey.startsWith('v1:Stop:*:'),
    );
    // Pasting `qwen hooks disable v1:Stop` would prefix-match the healthy
    // workspace hook, so no name suggestion may be emitted.
    expect(userFinding.disableCommand).toBeNull();
  });

  it('reports a healthy configuration', () => {
    fixture.writeUser({ hooks: hookBlock('Stop', [commandHook('echo ok')]) });
    fixture.writeWorkspace({});
    handleDoctor({});
    expect(state.out.join('\n')).toContain('1 configured, 0 broken, 0 warning');
    expect(state.out.join('\n')).toContain('No problems found.');
  });
});
