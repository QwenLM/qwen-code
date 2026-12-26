/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  SESSION_INITIAL_CWD_META_KEY,
  WORKTREE_MCP_DEFER_META_KEY,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { AGENT_HOST_SESSION_SOURCE_TYPE } from '../runtime/agent-session-source.js';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';

const hoisted = vi.hoisted(() => ({
  isPathTrusted: vi.fn<(p: string) => boolean | undefined>(() => true),
}));

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  loadTrustedFolders: () => ({
    isPathTrusted: hoisted.isPathTrusted,
  }),
}));

import {
  assertConfigAllowed,
  resolveInitialSessionWorkingDir,
  resolveNewSessionCwdOptions,
  responseMeta,
} from './initial-cwd.js';

function makeSettings(folderTrustEnabled = false): LoadedSettings {
  return {
    merged: {
      security: {
        folderTrust: {
          enabled: folderTrustEnabled,
        },
      },
    },
  } as unknown as LoadedSettings;
}

describe('ACP initial-cwd helpers', () => {
  let tmpRoot: string;
  let workspaceDir: string;
  let worktreesRoot: string;
  let worktreeDir: string;
  let outsideDir: string;

  beforeEach(async () => {
    hoisted.isPathTrusted.mockReset();
    hoisted.isPathTrusted.mockReturnValue(true);
    tmpRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-initial-cwd-')),
    );
    workspaceDir = path.join(tmpRoot, 'repo');
    worktreesRoot = path.join(workspaceDir, '.qwen', 'worktrees');
    worktreeDir = path.join(worktreesRoot, 'my-task');
    outsideDir = path.join(tmpRoot, 'outside');
    await fs.mkdir(worktreeDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('ignores initialCwd from untrusted non-managed parents and preserves MCP defer', async () => {
    const result = await resolveNewSessionCwdOptions(
      {
        cwd: workspaceDir,
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: worktreeDir,
            allowedRoots: [worktreesRoot],
          },
          [WORKTREE_MCP_DEFER_META_KEY]: true,
        },
      },
      makeSettings(false),
      false,
      undefined,
      undefined,
      undefined,
    );

    expect(result.initialWorkingDir).toBeUndefined();
    expect(result.initializeOptions).toEqual({ skipMcpDiscovery: true });
  });

  it('resolves symlinked worktree paths to canonical path and skips MCP defer', async () => {
    const linkPath = path.join(worktreesRoot, 'my-task-link');
    await fs.symlink(worktreeDir, linkPath);
    const controller = new AbortController();

    const result = await resolveNewSessionCwdOptions(
      {
        cwd: workspaceDir,
        _meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: linkPath,
            allowedRoots: [worktreesRoot],
          },
          [WORKTREE_MCP_DEFER_META_KEY]: true,
        },
      },
      makeSettings(false),
      true,
      'legacy',
      'default',
      controller.signal,
    );

    expect(result.initialWorkingDir).toBe(worktreeDir);
    expect(result.initializeOptions).toEqual({ signal: controller.signal });
  });

  it('canonicalizes symlinked allowedRoots and permits child directories starting with ..', async () => {
    const symlinkedRoots = path.join(tmpRoot, 'worktrees-link');
    await fs.symlink(worktreesRoot, symlinkedRoots);
    const dotdotChild = path.join(worktreesRoot, '..worktree');
    await fs.mkdir(dotdotChild, { recursive: true });

    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: dotdotChild,
            allowedRoots: [symlinkedRoots],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).resolves.toBe(dotdotChild);
  });

  it('rejects an untrusted deferred lazy worktree before materializing it', async () => {
    const untrustedRepo = path.join(tmpRoot, 'untrusted');
    const lazyRoot = path.join(untrustedRepo, '.qwen', 'worktrees', 'lazy');
    await fs.mkdir(lazyRoot, { recursive: true });
    const marker = path.join(
      untrustedRepo,
      '.git',
      'worktrees',
      'lazy',
      'qwen-lazy',
    );
    await fs.mkdir(path.dirname(marker), { recursive: true });
    await fs.writeFile(marker, 'base\n');
    const deferred = path.join(lazyRoot, 'src');
    const alias = path.join(workspaceDir, 'alias');
    await fs.symlink(deferred, alias);
    hoisted.isPathTrusted.mockImplementation(
      (candidate) =>
        candidate === workspaceDir ||
        candidate.startsWith(workspaceDir + path.sep),
    );

    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: { path: 'alias' },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(true),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: deferred },
    });
    await expect(fs.stat(deferred)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(marker)).resolves.toBeDefined();
  });

  it('keeps deferMcpDiscovery active when only WORKTREE_MCP_DEFER_META_KEY is sent', async () => {
    const result = await resolveNewSessionCwdOptions(
      {
        cwd: workspaceDir,
        _meta: { [WORKTREE_MCP_DEFER_META_KEY]: true },
      },
      makeSettings(false),
      true,
      'legacy',
      'default',
      undefined,
    );

    expect(result.initialWorkingDir).toBeUndefined();
    expect(result.initializeOptions).toEqual({ skipMcpDiscovery: true });
  });

  it('rejects paths outside allowedRoots including symlink escapes', async () => {
    const escapeLink = path.join(worktreesRoot, 'escape-link');
    await fs.symlink(outsideDir, escapeLink);

    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: escapeLink,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'containment_violation', path: outsideDir },
    });
    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: path.dirname(worktreesRoot),
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: {
        errorKind: 'containment_violation',
        path: path.dirname(worktreesRoot),
      },
    });
    const siblingPrefixDir = path.join(
      path.dirname(worktreesRoot),
      'worktrees-backup',
      'wt',
    );
    await fs.mkdir(siblingPrefixDir, { recursive: true });
    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: siblingPrefixDir,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32004,
      data: { errorKind: 'containment_violation', path: siblingPrefixDir },
    });
  });

  it('rejects missing directories and regular files with directory_not_found', async () => {
    const missing = path.join(worktreesRoot, 'missing');
    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: missing,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });

    const regularFile = path.join(worktreesRoot, 'not-a-dir.txt');
    await fs.writeFile(regularFile, 'hello');
    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: regularFile,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32002,
      data: { errorKind: 'directory_not_found' },
    });
  });

  it('enforces folder trust on the canonical path when enabled on the admission workspace', async () => {
    const trustLink = path.join(worktreesRoot, 'trust-link');
    await fs.symlink(worktreeDir, trustLink);
    hoisted.isPathTrusted.mockReturnValue(false);

    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: trustLink,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(true),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: worktreeDir },
    });
    expect(hoisted.isPathTrusted).toHaveBeenCalledWith(worktreeDir);

    hoisted.isPathTrusted.mockClear();
    hoisted.isPathTrusted.mockReturnValue(undefined);
    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: trustLink,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(true),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({
      code: -32001,
      data: { errorKind: 'directory_not_trusted', path: worktreeDir },
    });
    expect(hoisted.isPathTrusted).toHaveBeenCalledWith(worktreeDir);

    hoisted.isPathTrusted.mockClear();
    hoisted.isPathTrusted.mockReturnValue(true);
    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: trustLink,
            allowedRoots: [worktreesRoot],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(true),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).resolves.toBe(worktreeDir);
    expect(hoisted.isPathTrusted).toHaveBeenCalledWith(worktreeDir);
  });

  it('rejects unsupported session types and malformed payloads', async () => {
    await expect(
      resolveNewSessionCwdOptions(
        {
          cwd: workspaceDir,
          _meta: { [SESSION_INITIAL_CWD_META_KEY]: { path: worktreeDir } },
        },
        makeSettings(false),
        true,
        'legacy',
        'standalone',
        undefined,
      ),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      resolveInitialSessionWorkingDir({
        meta: { [SESSION_INITIAL_CWD_META_KEY]: null },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({ code: -32602 });

    for (const blank of ['', '   ']) {
      await expect(
        resolveInitialSessionWorkingDir({
          meta: { [SESSION_INITIAL_CWD_META_KEY]: { path: blank } },
          workspaceCwd: workspaceDir,
          settings: makeSettings(false),
          trustedManagedParent: true,
          provisionalStandalone: false,
          agentHostReadOnly: false,
        }),
      ).rejects.toMatchObject({ code: -32602 });
    }
    await expect(
      resolveNewSessionCwdOptions(
        {
          cwd: workspaceDir,
          _meta: { [SESSION_INITIAL_CWD_META_KEY]: { path: worktreeDir } },
        },
        makeSettings(false),
        true,
        'managed',
        'default',
        undefined,
      ),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      resolveNewSessionCwdOptions(
        {
          cwd: workspaceDir,
          _meta: { [SESSION_INITIAL_CWD_META_KEY]: { path: worktreeDir } },
        },
        makeSettings(false),
        true,
        'legacy',
        AGENT_HOST_SESSION_SOURCE_TYPE,
        undefined,
      ),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: worktreeDir,
            allowedRoots: [],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      resolveInitialSessionWorkingDir({
        meta: {
          [SESSION_INITIAL_CWD_META_KEY]: {
            path: worktreeDir,
            allowedRoots: ['   '],
          },
        },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({ code: -32602 });

    await expect(
      resolveInitialSessionWorkingDir({
        meta: { [SESSION_INITIAL_CWD_META_KEY]: { path: 'bad\0path' } },
        workspaceCwd: workspaceDir,
        settings: makeSettings(false),
        trustedManagedParent: true,
        provisionalStandalone: false,
        agentHostReadOnly: false,
      }),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it('rejects restrictive sandboxes and remote execution environments in assertConfigAllowed', () => {
    const restrictiveConfig = {
      isRestrictiveSandbox: () => true,
      getExecutionEnvironment: () => undefined,
    } as unknown as Config;
    expect(() => assertConfigAllowed(restrictiveConfig, worktreeDir)).toThrow(
      expect.objectContaining({
        code: -32003,
        data: { errorKind: 'restrictive_sandbox' },
      }),
    );

    const remoteEnvConfig = {
      isRestrictiveSandbox: () => false,
      getExecutionEnvironment: () => ({ type: 'ssh' }),
    } as unknown as Config;
    expect(() => assertConfigAllowed(remoteEnvConfig, worktreeDir)).toThrow(
      expect.objectContaining({ code: -32602 }),
    );

    const shellSandboxConfig = {
      isRestrictiveSandbox: () => false,
      getShellExecutionSandbox: () => ({ network: 'closed' }),
      getExecutionEnvironment: () => undefined,
    } as unknown as Config;
    expect(() => assertConfigAllowed(shellSandboxConfig, worktreeDir)).toThrow(
      expect.objectContaining({
        code: -32602,
        data: { errorKind: 'unsupported_operation' },
      }),
    );

    // No-op when initialWorkingDir is unset.
    expect(() =>
      assertConfigAllowed(restrictiveConfig, undefined),
    ).not.toThrow();
  });

  it('merges generatedUi and initialCwd receipt into responseMeta without adding empty _meta', () => {
    const plainConfig = {
      getBundledGeneratedUiStatus: () => undefined,
    } as unknown as Config;
    expect(responseMeta(plainConfig, undefined)).toEqual({});
    expect(responseMeta(plainConfig, worktreeDir)).toEqual({
      _meta: { [SESSION_INITIAL_CWD_META_KEY]: worktreeDir },
    });

    const uiStatus = { state: 'ready' as const };
    const uiConfig = {
      getBundledGeneratedUiStatus: () => uiStatus,
    } as unknown as Config;
    expect(responseMeta(uiConfig, worktreeDir)).toEqual({
      _meta: {
        generatedUi: uiStatus,
        [SESSION_INITIAL_CWD_META_KEY]: worktreeDir,
      },
    });
  });
});
