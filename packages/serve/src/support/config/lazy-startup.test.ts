/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ExtensionStore } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { isLazyWorktree } from '@qwen-code/qwen-code-core/services/lazy-worktree.js';
import { computeHookKey } from '@qwen-code/qwen-code-core/hooks/hook-key.js';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  hasContextFileNameSetting,
  needsExtensionCheckout,
  needsMcpCheckout,
  needsStartupHooks,
  needsStartupMcpCheckout,
} from './lazy-startup.js';
import { loadCliConfig, type CliArgs } from './config.js';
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
    'the extension store could not be read (EACCES)',
  ])('retries the transient reason %s', async (reason) => {
    const starts: number[] = [];
    const spy = vi
      .spyOn(ExtensionStore.prototype, 'inspectEmptiness')
      .mockImplementation(async () => {
        starts.push(Date.now());
        return starts.length === 1
          ? { status: 'unknown', reason }
          : { status: 'empty' };
      });
    try {
      expect(
        await needsExtensionCheckout('/nonexistent/ext', '/nonexistent/store'),
      ).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(15);
    } finally {
      spy.mockRestore();
    }
  });
  it.each([
    {
      name: 'non-transient',
      reason: 'the extension store state is corrupt',
      attempts: 1,
    },
    { name: 'exhausted', reason: 'the extension store is locked', attempts: 5 },
  ])(
    'requires checkout for a $name unknown store',
    async ({ reason, attempts }) => {
      const spy = vi
        .spyOn(ExtensionStore.prototype, 'inspectEmptiness')
        .mockResolvedValue({ status: 'unknown', reason });
      try {
        expect(
          await needsExtensionCheckout(
            '/nonexistent/ext',
            '/nonexistent/store',
          ),
        ).toBe(true);
        expect(spy).toHaveBeenCalledTimes(attempts);
      } finally {
        spy.mockRestore();
      }
    },
  );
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
  it.each([
    { type: HookType.Http, url: 'https://example.invalid' },
    { type: HookType.Prompt, prompt: 'review' },
  ])('does not require checkout for $type hooks', (hook) => {
    expect(
      needsStartupHooks({
        userHooks: { SessionStart: [{ hooks: [hook as never] }] },
      }),
    ).toBe(false);
  });
  it('ignores startup hooks withheld by project-hook approval', () => {
    expect(
      needsStartupHooks(
        { projectHooks: { SessionStart: [{ hooks: [command] }] } },
        { projectHooksWithheld: true },
      ),
    ).toBe(false);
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
    const check = (
      options: Partial<Parameters<typeof needsStartupMcpCheckout>[0]> = {},
    ) => needsStartupMcpCheckout({ servers: { local }, ...options });
    expect(check()).toBe(true);
    expect(check({ excluded: new Set(['local']) })).toBe(false);
    expect(check({ excluded: new Set(['*']) })).toBe(false);
    expect(check({ excluded: new Set(['other']) })).toBe(true);
    expect(check({ allowed: new Set(['other']) })).toBe(false);
    expect(check({ allowed: new Set(['loc*']) })).toBe(true);
    expect(check({ pending: ['local'] })).toBe(false);
    expect(check({ pending: ['other'] })).toBe(true);
    expect(
      check({
        servers: { remote: { httpUrl: 'https://example.invalid/mcp' } },
      }),
    ).toBe(false);
    expect(needsStartupMcpCheckout({ servers: undefined })).toBe(false);
  });
});
describe.runIf(process.platform === 'linux')('lazy startup MCP config', () => {
  it('materializes before reading --mcp-config from a lazy worktree', async () => {
    const originalCwd = process.cwd();
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'qwen-lazy-mcp-config-')),
    );
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    try {
      vi.stubEnv('HOME', root);
      vi.stubEnv('QWEN_HOME', join(root, 'qwen'));
      git('init', '-q', '-b', 'main');
      git('config', 'core.hooksPath', join(root, '.git/hooks'));
      git('config', 'user.name', 'Test');
      git('config', 'user.email', 'test@example.invalid');
      await writeFile(
        join(root, 'mcp.json'),
        JSON.stringify({
          mcpServers: { 'from-file': { command: 'echo', args: ['hi'] } },
        }),
      );
      await mkdir(join(root, 'src'));
      await writeFile(join(root, 'src/deferred.txt'), 'later');
      git('add', '.');
      git('commit', '-qm', 'initial');
      const base = git('rev-parse', 'HEAD');
      const result = await new GitWorktreeService(root).createUserWorktree(
        'lazy',
        base,
        { detached: true, lazy: true },
      );
      const worktree = result.worktree!.path;
      process.chdir(worktree);
      const config = await loadCliConfig(
        {},
        {
          mcpConfig: './mcp.json',
          acp: true,
          sessionId: 'lazy-mcp-config',
        } as CliArgs,
        worktree,
      );
      expect(config.getMcpServers()?.['from-file']).toBeDefined();
      const readOnly = await new GitWorktreeService(root).createUserWorktree(
        'readonly',
        base,
        { detached: true, lazy: true },
      );
      const readOnlyDir = readOnly.worktree!.path;
      process.chdir(readOnlyDir);
      await loadCliConfig(
        {},
        {
          acp: true,
          sessionId: 'lazy-readonly',
        } as CliArgs,
        readOnlyDir,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        { agentHostReadOnly: true },
      );
      expect(await isLazyWorktree(readOnlyDir)).toBe(true);
    } finally {
      process.chdir(originalCwd);
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});
