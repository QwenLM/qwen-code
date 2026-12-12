/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  HookType,
  type HookConfig,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { resolveEnvVarsInObjectWithHooks } from '@qwen-code/qwen-code-core/utils/envVarResolver.js';
import { computeHookKey } from '@qwen-code/serve/support/runtime/hooks-key.js';
import { serializeHookConfig } from './hooks-wire.js';

describe('serializeHookConfig wire boundary', () => {
  it('keeps resolved command env and raw exec args off the wire', () => {
    const config: HookConfig = {
      type: HookType.Command,
      command: './guard.sh',
      args: ['resolved-env-secret', 'check this'],
      argsForDisplay: ['${HOOK_TOKEN}', 'check this'],
      name: 'guard',
      description: 'runs the guard',
      timeout: 10,
      env: { TOKEN: 'resolved-env-secret', PATH: 'resolved-env-secret' },
      async: true,
      shell: 'bash',
      statusMessage: 'guarding',
    };
    const wire = serializeHookConfig(config);
    expect(wire).toEqual({
      type: 'command',
      command: './guard.sh',
      commandText: './guard.sh ${HOOK_TOKEN} "check this"',
      hasCustomPath: true,
      name: 'guard',
      description: 'runs the guard',
      timeout: 10,
      async: true,
      shell: 'bash',
      statusMessage: 'guarding',
    });
    expect(JSON.stringify(wire)).not.toContain('resolved-env-secret');
  });

  it('uses the unexpanded executable for both display fields', () => {
    const config = {
      type: HookType.Command as const,
      command: '/resolved-secret/run',
      commandForDisplay: '${BIN}/run',
      args: ['check'],
    };
    expect(serializeHookConfig(config)).toEqual({
      type: 'command',
      command: '${BIN}/run',
      commandText: '${BIN}/run check',
    });
  });

  it('keeps resolved http headers off the wire', () => {
    const config: HookConfig = {
      type: HookType.Http,
      url: 'https://hooks.example.com/stop',
      name: 'stop',
      timeout: 5,
      headers: { Authorization: 'Bearer resolved-env-secret' },
      allowedEnvVars: ['HOOK_TOKEN'],
      if: 'always',
      once: true,
      statusMessage: 'stopping',
    };
    const wire = serializeHookConfig(config);
    expect(wire).toEqual({
      type: 'http',
      url: 'https://hooks.example.com/stop',
      name: 'stop',
      timeout: 5,
      allowedEnvVars: ['HOOK_TOKEN'],
      if: 'always',
      once: true,
      statusMessage: 'stopping',
    });
    expect(JSON.stringify(wire)).not.toContain('resolved-env-secret');
  });

  it('detects a PATH override using only the operating system semantics', () => {
    const platform = vi.spyOn(process, 'platform', 'get');
    try {
      for (const [system, custom] of [
        ['linux', false],
        ['win32', true],
      ] as const satisfies ReadonlyArray<readonly [NodeJS.Platform, boolean]>) {
        platform.mockReturnValue(system);
        const wire = serializeHookConfig({
          type: HookType.Command,
          command: 'echo hi',
          env: { Path: '/custom-path' },
        });
        expect('hasCustomPath' in wire && wire.hasCustomPath).toBe(custom);
      }
    } finally {
      platform.mockRestore();
    }
  });

  it('shows literal HTTP URLs and prompts instead of resolved secret values', () => {
    const literalUrl = 'https://${HOOK_TOKEN}@example.invalid/hook';
    const literalPrompt = 'Inspect ${HOOK_TOKEN} without disclosing its value';
    const resolved = resolveEnvVarsInObjectWithHooks(
      {
        hooks: {
          Notification: [
            {
              hooks: [
                { type: HookType.Http, url: literalUrl },
                { type: HookType.Prompt, prompt: literalPrompt },
              ],
            },
          ],
        },
      },
      { HOOK_TOKEN: 'resolved-url-secret' },
      { processEnvFallback: false },
    );
    const wire = resolved.hooks.Notification?.[0]?.hooks.map((hook) =>
      serializeHookConfig(hook as HookConfig),
    );
    expect(JSON.stringify(wire)).not.toContain('resolved-url-secret');
    expect(wire).toEqual([
      expect.objectContaining({ type: HookType.Http, url: literalUrl }),
      expect.objectContaining({ type: HookType.Prompt, prompt: literalPrompt }),
    ]);
    for (const hook of resolved.hooks.Notification?.[0]?.hooks ?? []) {
      expect(computeHookKey('Notification', undefined, hook)).toBe(
        computeHookKey('Notification', undefined, {
          type: hook.type,
          ...(hook.type === HookType.Http
            ? { url: hook.url }
            : { prompt: (hook as { prompt?: string }).prompt }),
        }),
      );
    }
  });

  it('omits commandText for a shell-form command and passes other types through', () => {
    expect(
      serializeHookConfig({
        type: HookType.Command,
        command: 'echo hi',
        env: { TOKEN: 'resolved-env-secret' },
      }),
    ).toEqual({ type: 'command', command: 'echo hi' });
    expect(
      serializeHookConfig({
        type: HookType.Function,
        id: 'goal',
        callback: async () => true,
        errorMessage: 'x',
      }),
    ).toEqual({ type: 'function', id: 'goal', errorMessage: 'x' });
    expect(
      serializeHookConfig({
        type: HookType.Prompt,
        prompt: 'bye',
        model: 'm',
      }),
    ).toEqual({ type: 'prompt', prompt: 'bye', model: 'm' });
  });
});
