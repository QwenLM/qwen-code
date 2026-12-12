/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfig } from '@qwen-code/qwen-code-core/hooks/types.js';
import { loadSettings } from './settings.js';
import {
  collectManagedHooks,
  toDisplayableHookConfig,
} from './hook-management.js';
import {
  commandHook,
  createHookSettingsFixture,
  type HookSettingsFixture,
} from '../test-utils/hook-settings-fixture.js';

describe('hook definitions and registry identity', () => {
  let fixture: HookSettingsFixture;

  beforeEach(() => {
    fixture = createHookSettingsFixture('hooks-registry-');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.dispose();
  });

  it('collapses identical registry entries but preserves sequential variants', () => {
    const definition = { hooks: [commandHook('echo duplicate')] };
    fixture.writeUser({
      hooks: {
        Stop: [definition, definition, { ...definition, sequential: true }],
      },
    });
    const { hooks } = collectManagedHooks(
      loadSettings(fixture.workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }),
    );
    expect(hooks).toHaveLength(2);
  });

  it('retains differently named configs that share the persistent v1 key', () => {
    fixture.writeUser({
      hooks: {
        Stop: [
          {
            hooks: [
              commandHook('echo duplicate', { name: 'first' }),
              commandHook('echo duplicate', { name: 'second' }),
            ],
          },
        ],
      },
    });
    const { hooks } = collectManagedHooks(
      loadSettings(fixture.workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }),
    );
    expect(hooks).toHaveLength(2);
    expect(hooks[0]!.key).toBe(hooks[1]!.key);
    expect(hooks[0]!.registryKey).not.toBe(hooks[1]!.registryKey);
  });

  it('normalizes only display fields without mutating their source', () => {
    const original = {
      type: HookType.Command,
      command: 'echo safe',
      args: ['${TEST_ARG}'],
      name: 5,
      description: 7,
      statusMessage: { text: 'status' },
      if: true,
      timeout: '60000',
      async: 'unexpected',
      once: 'unexpected',
    } as unknown as HookConfig;
    const display = toDisplayableHookConfig(original);
    expect(display).toMatchObject({
      description: '7',
      statusMessage: '[object Object]',
      if: 'true',
      args: ['${TEST_ARG}'],
    });
    expect(display.name).toBeUndefined();
    expect(display.timeout).toBeUndefined();
    if (display.type === HookType.Command) {
      expect(display.async).toBeUndefined();
    }
    const httpDisplay = toDisplayableHookConfig({
      type: HookType.Http,
      url: 'https://example.invalid',
      once: 'unexpected',
    } as unknown as HookConfig);
    if (httpDisplay.type === HookType.Http) {
      expect(httpDisplay.once).toBeUndefined();
    }
    expect(original).toMatchObject({
      command: 'echo safe',
      name: 5,
      description: 7,
      timeout: '60000',
    });
  });
});
