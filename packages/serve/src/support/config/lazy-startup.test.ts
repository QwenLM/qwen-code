/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  needsExtensionCheckout,
  needsMcpCheckout,
  needsStartupHooks,
} from './lazy-startup.js';

const command = {
  type: HookType.Command as const,
  command: 'fixture',
  name: 'example',
};
const SessionStart = [{ hooks: [command] }];

describe('extension checkout dependencies', () => {
  it('ignores control files and detects installed or versioned extensions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'qwen-lazy-ext-'));
    try {
      const extensionsDir = join(root, 'extensions');
      const storeDir = join(root, 'extension-store');
      await mkdir(extensionsDir, { recursive: true });
      await writeFile(join(extensionsDir, 'extension-enablement.json'), '{}');
      expect(await needsExtensionCheckout(extensionsDir, storeDir)).toBe(false);
      await mkdir(join(root, 'extension-versions/demo/v1'), {
        recursive: true,
      });
      expect(await needsExtensionCheckout(extensionsDir, storeDir)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('startup dependencies', () => {
  it('defers empty groups and tool events without interpreting commands', () => {
    expect(
      needsStartupHooks({
        userHooks: {
          SessionStart: [],
          PreToolUse: SessionStart,
          PostToolUse: SessionStart,
          PostToolUseFailure: SessionStart,
          PostToolBatch: SessionStart,
          disabled: ['unused'],
        },
      }),
    ).toBe(false);
  });
  it.each([
    'SessionStart',
    'UserPromptSubmit',
    'Stop',
    'Notification',
    'Unknown',
  ])('preserves active %s', (event) => {
    expect(needsStartupHooks({ hooks: { [event]: SessionStart } })).toBe(true);
  });
  it('uses stable keys and honors the registry scope boundary', () => {
    const disabled = [computeHookKey(command, 'SessionStart')];
    expect(
      needsStartupHooks({
        userHooks: { SessionStart },
        systemHooks: { disabled },
      }),
    ).toBe(false);
    expect(
      needsStartupHooks({
        userHooks: { SessionStart },
        projectHooks: { disabled },
      }),
    ).toBe(true);
    expect(
      needsStartupHooks({
        projectHooks: { SessionStart, disabled: ['example'] },
      }),
    ).toBe(false);
    expect(
      needsStartupHooks({
        hooks: { SessionStart: [{ hooks: [{ ...command, enabled: false }] }] },
      }),
    ).toBe(false);
  });
  it('exempts only the declared command without changing its disable key', () => {
    const light = { ...command, requiresCheckout: false };
    expect(computeHookKey(light, 'SessionStart')).toBe(
      computeHookKey(command, 'SessionStart'),
    );
    const lightweight = [{ hooks: [light] }];
    expect(
      needsStartupHooks({ userHooks: { SessionStart: lightweight } }),
    ).toBe(false);
    expect(
      needsStartupHooks({
        userHooks: { SessionStart: lightweight },
        projectHooks: { SessionStart },
      }),
    ).toBe(true);
    expect(
      needsStartupHooks({
        hooks: { SessionStart: [{ hooks: [light, command] }] },
      }),
    ).toBe(true);
    expect(
      needsStartupHooks({
        hooks: {
          PreToolUse: [{ hooks: [{ ...command, requiresCheckout: true }] }],
        },
      }),
    ).toBe(false);
  });
  it.each([true, 'false', 0, null, {}])(
    'keeps startup checkout for %j',
    (value) => {
      const hook = { ...command, requiresCheckout: value } as typeof command;
      expect(
        needsStartupHooks({ hooks: { SessionStart: [{ hooks: [hook] }] } }),
      ).toBe(true);
    },
  );
  it('ignores the declaration on HTTP hooks', () => {
    const http = {
      type: HookType.Http as const,
      url: 'https://example.invalid',
      requiresCheckout: false,
    };
    expect(
      needsStartupHooks({ userHooks: { SessionStart: [{ hooks: [http] }] } }),
    ).toBe(true);
  });
  it('accepts only pure HTTP or SSE', () => {
    const httpUrl = 'https://example.invalid/mcp';
    expect(
      needsMcpCheckout({
        one: { httpUrl },
        two: { url: httpUrl, headers: { test: 'fixture' } },
      }),
    ).toBe(false);
    for (const server of [
      {},
      { command: 'fixture' },
      { httpUrl, cwd: '/tmp' },
      { httpUrl, args: [] },
      { httpUrl, url: httpUrl },
      { url: 'file:///tmp' },
      { httpUrl, command: 'fixture' },
      { tcp: 'ws://localhost' },
    ])
      expect(needsMcpCheckout({ one: { httpUrl }, two: server })).toBe(true);
  });
});
