/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  hasContextFileNameSetting,
  needsExtensionCheckout,
  needsMcpCheckout,
  needsStartupHooks,
  needsStartupMcpCheckout,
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

  it('retries a transient unknown store read before requiring checkout', async () => {
    const spy = vi
      .spyOn(ExtensionStore.prototype, 'inspectEmptiness')
      .mockResolvedValueOnce({
        status: 'unknown',
        reason: 'the extension store changed while it was read',
      })
      .mockResolvedValueOnce({
        status: 'unknown',
        reason: 'the extension store is locked',
      })
      .mockResolvedValueOnce({
        status: 'unknown',
        reason: 'the extension enablement projection needs reconciliation',
      })
      .mockResolvedValueOnce({ status: 'empty' });
    try {
      expect(
        await needsExtensionCheckout('/nonexistent/ext', '/nonexistent/store'),
      ).toBe(false);
      expect(spy).toHaveBeenCalledTimes(4);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([
    'an extension store transaction is in progress or awaits recovery',
    'an extension install or removal is in progress or was interrupted',
  ])('retries the concurrent-store reason %s', async (reason) => {
    const spy = vi
      .spyOn(ExtensionStore.prototype, 'inspectEmptiness')
      .mockResolvedValueOnce({ status: 'unknown', reason })
      .mockResolvedValueOnce({ status: 'empty' });
    try {
      expect(
        await needsExtensionCheckout('/nonexistent/ext', '/nonexistent/store'),
      ).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('requires checkout immediately for a non-transient unknown store', async () => {
    const spy = vi
      .spyOn(ExtensionStore.prototype, 'inspectEmptiness')
      .mockResolvedValue({
        status: 'unknown',
        reason: 'the extension store state is corrupt',
      });
    try {
      expect(
        await needsExtensionCheckout('/nonexistent/ext', '/nonexistent/store'),
      ).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('startup dependencies', () => {
  it.each([
    ['', false],
    ['   ', false],
    ['AGENTS.md', true],
    [[], false],
    [['', '  '], false],
    [['', 'AGENTS.md'], true],
    [undefined, false],
    [42, false],
  ])('detects context.fileName %j -> %s', (value, expected) => {
    expect(hasContextFileNameSetting(value)).toBe(expected);
  });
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
  it('classifies only servers discovery would connect at startup', () => {
    const local = { command: 'fixture' };
    expect(needsStartupMcpCheckout({ servers: { local } })).toBe(true);
    expect(
      needsStartupMcpCheckout({
        servers: { local },
        excluded: new Set(['local']),
      }),
    ).toBe(false);
    expect(
      needsStartupMcpCheckout({
        servers: { local },
        excluded: new Set(['*']),
      }),
    ).toBe(false);
    expect(
      needsStartupMcpCheckout({
        servers: { local },
        excluded: new Set(['other']),
      }),
    ).toBe(true);
    expect(
      needsStartupMcpCheckout({
        servers: { local },
        allowed: new Set(['other']),
      }),
    ).toBe(false);
    expect(
      needsStartupMcpCheckout({
        servers: { local },
        allowed: new Set(['loc*']),
      }),
    ).toBe(true);
    expect(
      needsStartupMcpCheckout({ servers: { local }, pending: ['local'] }),
    ).toBe(false);
    expect(
      needsStartupMcpCheckout({ servers: { local }, pending: ['other'] }),
    ).toBe(true);
    expect(
      needsStartupMcpCheckout({
        servers: { remote: { httpUrl: 'https://example.invalid/mcp' } },
      }),
    ).toBe(false);
    expect(needsStartupMcpCheckout({ servers: undefined })).toBe(false);
  });
});
