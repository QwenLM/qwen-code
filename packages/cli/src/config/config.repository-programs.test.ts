/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Settings } from './settings.js';
import { loadCliConfig } from './config.js';
import {
  loadHookApprovals,
  resetHookApprovalsForTesting,
} from './hook-approvals.js';
import {
  loadMcpApprovals,
  resetMcpApprovalsForTesting,
} from './mcpApprovals.js';
import { parseArguments } from './parse-arguments.js';
import { resetTrustedFoldersForTesting } from './trustedFolders.js';

const STREAM_JSON = [
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
];
const UNATTENDED = [
  ['a one-shot run', ['-p', 'hello']],
  ['a --yolo run', ['-p', 'hello', '--yolo']],
  ['stream-JSON input', STREAM_JSON],
] as const;
const ATTENDED = [
  ['ACP', ['--acp']],
  ['an interactive session', ['-i', 'hello']],
] as const;

describe('MCP servers and hooks of the repository', () => {
  const originalArgv = process.argv;
  let dir: string;
  let cwd: string;
  let main: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repository-programs-'));
    cwd = path.join(dir, 'worktree');
    main = path.join(dir, 'main');
    fs.mkdirSync(cwd);
    fs.mkdirSync(main);
    // Folder trust is decided about the current directory.
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    vi.stubEnv('QWEN_CODE_MCP_APPROVALS_PATH', path.join(dir, 'mcp.json'));
    vi.stubEnv('QWEN_CODE_HOOK_APPROVALS_PATH', path.join(dir, 'hooks.json'));
    vi.stubEnv(
      'QWEN_CODE_TRUSTED_FOLDERS_PATH',
      path.join(dir, 'trustedFolders.json'),
    );
    resetMcpApprovalsForTesting();
    resetHookApprovalsForTesting();
    resetTrustedFoldersForTesting();
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetMcpApprovalsForTesting();
    resetHookApprovalsForTesting();
    resetTrustedFoldersForTesting();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const load = async (
    flags: readonly string[],
    settings: Settings,
    hooks: Parameters<typeof loadCliConfig>[4] = {},
  ) => {
    process.argv = ['node', 'script.js', ...flags];
    return loadCliConfig(settings, await parseArguments(), cwd, undefined, {
      projectRoot: main,
      ...hooks,
    });
  };

  it.each([
    ...UNATTENDED.map(([label, flags]) => [label, flags, ['old', 'main']]),
    ...ATTENDED.map(([label, flags]) => [label, flags, ['new', 'old', 'main']]),
    ['an interactive --yolo session', ['-i', 'hello', '--yolo'], []],
  ] as Array<[string, string[], string[]]>)(
    'holds back the MCP servers that %s must not start',
    async (_label, flags, expected) => {
      const old = { command: 'old', scope: 'workspace' as const };
      await loadMcpApprovals().setState(cwd, 'old', old, 'rejected');
      // Rejected where the project settings are, running in a worktree.
      await loadMcpApprovals().setState(main, 'main', old, 'rejected');
      const config = await load(flags, {
        mcpServers: {
          new: { command: 'new', scope: 'workspace' },
          old: { ...old, command: 'old-v2' },
          main: old,
          user: { command: 'user' },
        },
      });

      expect(
        ['new', 'old', 'main', 'user'].filter((name) =>
          config.isMcpServerPendingApproval(name),
        ),
      ).toEqual(expected);
    },
  );

  it('honors main checkout MCP rejections when launched from a subdirectory', async () => {
    const server = { command: 'fixture' };
    await loadMcpApprovals().setState(main, 'blocked', server, 'rejected');
    fs.writeFileSync(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { blocked: server } }),
    );
    const worktreeRoots = {
      projectRoot: path.join(main, 'subdirectory'),
      mainCheckoutRoot: main,
    };

    const config = await load(['-p', 'hello'], {}, worktreeRoots);

    expect(config.isMcpServerPendingApproval('blocked')).toBe(true);
  });

  const block = (command: string) => {
    const hooks = { SessionStart: [{ hooks: [{ type: 'command', command }] }] };
    const env = { files: {}, settings: null };
    return { root: main, hooks, resolved: hooks, env };
  };

  it('requires project approvals for a one-shot run in a container sandbox', async () => {
    vi.stubEnv('SANDBOX', 'qwen-code-sandbox-test');
    const server = { command: 'fixture', scope: 'workspace' as const };
    const approval = block('fixture');
    const loadContainerConfig = () =>
      load(
        ['-p', 'hello'],
        { mcpServers: { project: server } },
        { projectHooks: approval.hooks, projectHooksApproval: approval },
      );

    const pending = await loadContainerConfig();
    expect(pending.isMcpServerPendingApproval('project')).toBe(true);
    expect(pending.getProjectHooks()).toBeUndefined();

    await loadMcpApprovals().setState(cwd, 'project', server, 'approved');
    await loadHookApprovals().setState(approval, 'approved');
    const approved = await loadContainerConfig();
    expect(approved.isMcpServerPendingApproval('project')).toBe(false);
    expect(approved.getProjectHooks()).toEqual(approval.hooks);
  });

  it('withholds hooks rejected in the target worktree', async () => {
    const approval = block('fixture');
    await loadHookApprovals().setState({ ...approval, root: cwd }, 'rejected');
    const config = await load(
      ['-p', 'hello'],
      {},
      {
        projectHooks: approval.hooks,
        projectHooksApproval: approval,
      },
    );

    expect(config.isProjectHooksRejected()).toBe(true);
    expect(config.getProjectHooks()).toBeUndefined();
  });

  it('withholds source checkout hooks when the target worktree is untrusted', async () => {
    fs.writeFileSync(
      path.join(dir, 'trustedFolders.json'),
      JSON.stringify({
        [fs.realpathSync(main)]: 'TRUST_FOLDER',
        [fs.realpathSync(cwd)]: 'DO_NOT_TRUST',
      }),
    );
    const approval = block('fixture');
    const config = await load(
      ['-p', 'hello'],
      { security: { folderTrust: { enabled: true } } },
      { projectHooks: approval.hooks, projectHooksApproval: approval },
    );

    expect(config.isTrustedFolder()).toBe(false);
    expect(config.getProjectHooks()).toBeUndefined();

    config.setHooksFromSettings({ projectHooks: approval.hooks });
    config.setProjectHooksApproval(approval, 'approved');
    expect(config.getProjectHooks()).toBeUndefined();
  });

  it.each([
    ...UNATTENDED.map(([label, flags]) => [label, flags, true, false]),
    ...ATTENDED.map(([label, flags]) => [label, flags, false, true]),
  ] as Array<[string, string[], boolean, boolean]>)(
    'decides about hooks for %s',
    async (_label, flags, undecided, rejectedButTrusted) => {
      const approval = block('./v2.sh');
      const runs = async (settings: Settings = {}) => {
        const config = await load(flags, settings, {
          projectHooks: approval.hooks,
          projectHooksApproval: approval,
        });
        expect(config.isTrustedFolder()).toBe(true);
        return config.getProjectHooks() !== undefined;
      };
      expect(await runs()).toBe(undecided);

      await loadHookApprovals().setState(block('./v1.sh'), 'rejected');
      expect(await runs()).toBe(false);

      // An explicitly trusted folder does not bring them back unattended.
      fs.writeFileSync(
        path.join(dir, 'trustedFolders.json'),
        JSON.stringify({ [fs.realpathSync(dir)]: 'TRUST_FOLDER' }),
      );
      resetTrustedFoldersForTesting();
      expect(await runs({ security: { folderTrust: { enabled: true } } })).toBe(
        rejectedButTrusted,
      );
    },
  );
});
