/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  collectDisabledHookEntries,
  computeHookKey,
  isHookDisabledByList,
  matchesHookIdentifier,
} from './hook-key.js';
import { resolveEnvVarsInObject } from '../utils/envVarResolver.js';
import type { HookConfig } from './types.js';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
  type FunctionHookConfig,
  type HttpHookConfig,
  type PromptHookConfig,
} from './types.js';

const command: CommandHookConfig = {
  type: HookType.Command,
  command: '/usr/local/bin/notify.sh',
};

function sha16(json: string): string {
  return createHash('sha256').update(json).digest('hex').slice(0, 16);
}

describe('computeHookKey', () => {
  it('formats v1:<event>:<matcher>:<16 hex chars>', () => {
    const key = computeHookKey(command, HookEventName.PreToolUse, 'Bash');
    expect(key).toBe(
      `v1:PreToolUse:Bash:${sha16(
        JSON.stringify({ type: 'command', command: command.command }),
      )}`,
    );
    expect(key.split(':')[3]).toMatch(/^[0-9a-f]{16}$/);
  });

  it('uses * when the matcher is absent or empty', () => {
    expect(computeHookKey(command, HookEventName.Stop)).toBe(
      computeHookKey(command, HookEventName.Stop, ''),
    );
    expect(computeHookKey(command, HookEventName.Stop).split(':')[2]).toBe('*');
  });

  it('includes args only for exec form', () => {
    const exec: CommandHookConfig = { ...command, args: ['--flag', 'x'] };
    expect(computeHookKey(exec, HookEventName.PreToolUse)).toBe(
      `v1:PreToolUse:*:${sha16(
        JSON.stringify({
          type: 'command',
          command: command.command,
          args: ['--flag', 'x'],
        }),
      )}`,
    );
    expect(computeHookKey(exec, HookEventName.PreToolUse)).not.toBe(
      computeHookKey(command, HookEventName.PreToolUse),
    );
  });

  it('uses the unexpanded literal command and exec args so identities survive environment changes', () => {
    const base: CommandHookConfig = {
      type: HookType.Command,
      command: '/home/a/.qwen/hooks/guard.sh',
      commandForDisplay: '${HOME}/.qwen/hooks/guard.sh',
      args: ['/home/a/scripts/lint.sh'],
      argsForDisplay: ['${HOME}/scripts/lint.sh'],
    };
    const elsewhere: CommandHookConfig = {
      ...base,
      command: '/home/b/.qwen/hooks/guard.sh',
      args: ['/home/b/scripts/lint.sh'],
    };
    expect(computeHookKey(base, HookEventName.PreToolUse)).toBe(
      computeHookKey(elsewhere, HookEventName.PreToolUse),
    );
    // Fallback for legacy configs without the literal-display fields.
    expect(computeHookKey(command, HookEventName.PreToolUse)).toBe(
      `v1:PreToolUse:*:${sha16(
        JSON.stringify({ type: 'command', command: command.command }),
      )}`,
    );

    const resolveCommandHook = (home: string): HookConfig => {
      const resolved = resolveEnvVarsInObject(
        {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                {
                  type: 'command' as const,
                  command: '${HOME}/scripts/lint.sh',
                  args: ['${HOME}/scripts/lint.sh'],
                },
              ],
            },
          ],
        },
        { HOME: home },
        { resolveCommandHooks: true },
      );
      return resolved.PreToolUse[0].hooks[0] as HookConfig;
    };
    const first = resolveCommandHook('/home/a');
    const second = resolveCommandHook('/home/b');
    expect((first as CommandHookConfig).commandForDisplay).toBe(
      '${HOME}/scripts/lint.sh',
    );
    expect(computeHookKey(first, HookEventName.PreToolUse, 'Bash')).toBe(
      computeHookKey(second, HookEventName.PreToolUse, 'Bash'),
    );

    const resolveShellHook = (home: string): HookConfig =>
      resolveEnvVarsInObject(
        {
          type: HookType.Command,
          command: '${HOME}/scripts/lint.sh --flag',
        },
        { HOME: home },
        { resolveCommandHooks: true },
      );
    const shellA = resolveShellHook('/home/a') as CommandHookConfig;
    const shellB = resolveShellHook('/home/b') as CommandHookConfig;
    expect(shellA.command).toBe('/home/a/scripts/lint.sh --flag');
    expect(shellB.command).toBe('/home/b/scripts/lint.sh --flag');
    expect(shellA.commandForDisplay).toBe('${HOME}/scripts/lint.sh --flag');
    expect(computeHookKey(shellA, HookEventName.PreToolUse)).toBe(
      computeHookKey(shellB, HookEventName.PreToolUse),
    );
  });

  it('hashes url for http, prompt for prompt', () => {
    const http: HttpHookConfig = {
      type: HookType.Http,
      url: 'https://example.com/hook',
    };
    const prompt: PromptHookConfig = {
      type: HookType.Prompt,
      prompt: 'check $ARGUMENTS',
    };
    expect(computeHookKey(http, HookEventName.PostToolUse)).toBe(
      `v1:PostToolUse:*:${sha16(
        JSON.stringify({ type: 'http', url: http.url }),
      )}`,
    );
    expect(computeHookKey(prompt, HookEventName.Stop)).toBe(
      `v1:Stop:*:${sha16(
        JSON.stringify({ type: 'prompt', prompt: prompt.prompt }),
      )}`,
    );
  });

  it('falls back id -> name -> unknown for function hooks', () => {
    const base: FunctionHookConfig = {
      type: HookType.Function,
      callback: async () => true,
      errorMessage: 'failed',
    };
    const withId = { ...base, id: 'fn-1', name: 'named' };
    const nameOnly = { ...base, name: 'named' };
    expect(computeHookKey(withId, HookEventName.PreToolUse)).toBe(
      `v1:PreToolUse:*:${sha16(JSON.stringify({ type: 'function', id: 'fn-1' }))}`,
    );
    expect(computeHookKey(nameOnly, HookEventName.PreToolUse)).toBe(
      `v1:PreToolUse:*:${sha16(JSON.stringify({ type: 'function', id: 'named' }))}`,
    );
    expect(computeHookKey(base, HookEventName.PreToolUse)).toBe(
      `v1:PreToolUse:*:${sha16(
        JSON.stringify({ type: 'function', id: 'unknown' }),
      )}`,
    );
  });

  it('is stable across cosmetic fields and distinct across events/matchers', () => {
    const decorated: CommandHookConfig = {
      ...command,
      name: 'notify',
      description: 'cosmetic',
      statusMessage: 'notifying',
      timeout: 30,
    };
    expect(computeHookKey(decorated, HookEventName.PreToolUse, 'Bash')).toBe(
      computeHookKey(command, HookEventName.PreToolUse, 'Bash'),
    );
    expect(computeHookKey(command, HookEventName.PreToolUse, 'Bash')).not.toBe(
      computeHookKey(command, HookEventName.PostToolUse, 'Bash'),
    );
    expect(computeHookKey(command, HookEventName.PreToolUse, 'Bash')).not.toBe(
      computeHookKey(command, HookEventName.PreToolUse, 'Edit'),
    );
  });
});

describe('isHookDisabledByList', () => {
  const named: CommandHookConfig = { ...command, name: 'notify' };

  it('matches a non-empty name', () => {
    expect(
      isHookDisabledByList(
        named,
        HookEventName.PreToolUse,
        undefined,
        new Set(['notify']),
      ),
    ).toBe(true);
  });

  it('matches the stable hook key, including the matcher', () => {
    const key = computeHookKey(command, HookEventName.PreToolUse, 'Bash');
    expect(
      isHookDisabledByList(
        command,
        HookEventName.PreToolUse,
        'Bash',
        new Set([key]),
      ),
    ).toBe(true);
    // The same command under a different matcher is a different hook.
    expect(
      isHookDisabledByList(
        command,
        HookEventName.PreToolUse,
        'Edit',
        new Set([key]),
      ),
    ).toBe(false);
  });

  it('does not match an unnamed hook by empty name or unrelated entries', () => {
    expect(
      isHookDisabledByList(
        command,
        HookEventName.PreToolUse,
        undefined,
        new Set(['', 'other']),
      ),
    ).toBe(false);
    expect(
      isHookDisabledByList(
        named,
        HookEventName.PreToolUse,
        undefined,
        new Set(),
      ),
    ).toBe(false);
  });
});

describe('matchesHookIdentifier and collectDisabledHookEntries', () => {
  const named: CommandHookConfig = { ...command, name: 'notify' };

  it('matches by name or stable hook key, never by raw command or empty string', () => {
    const key = computeHookKey(command, HookEventName.PreToolUse, 'Bash');
    expect(
      matchesHookIdentifier(command, HookEventName.PreToolUse, 'Bash', key),
    ).toBe(true);
    expect(
      matchesHookIdentifier(
        command,
        HookEventName.PreToolUse,
        'Bash',
        command.command,
      ),
    ).toBe(false);
    expect(
      matchesHookIdentifier(command, HookEventName.PreToolUse, 'Bash', ''),
    ).toBe(false);
    expect(
      matchesHookIdentifier(
        named,
        HookEventName.PreToolUse,
        undefined,
        'notify',
      ),
    ).toBe(true);
  });

  it('UNIONs non-empty string entries across scopes and ignores invalid values', () => {
    const collected = collectDisabledHookEntries([
      undefined,
      null,
      { disabled: ['a', '', 42] },
      { disabled: ['b', 'a'] },
    ]);
    expect([...collected].sort()).toEqual(['a', 'b']);
  });
});
