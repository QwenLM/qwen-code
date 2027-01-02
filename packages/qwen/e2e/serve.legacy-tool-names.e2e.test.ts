/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
  runQwen,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

const LEGACY_HOOKS = {
  PreToolUse: [
    {
      matcher: 'run_shell_command',
      hooks: [{ type: 'command', command: 'true' }],
    },
  ],
  PostToolUse: [
    {
      matcher: 'run_shell_command',
      hooks: [{ type: 'command', command: 'true' }],
    },
  ],
  PostToolUseFailure: [
    {
      matcher: 'run_shell_command',
      hooks: [{ type: 'command', command: 'true' }],
    },
  ],
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processTree(root: number): number[] {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const pid of tree) {
    for (const [child, parent] of rows) if (parent === pid) tree.push(child!);
  }
  return tree;
}

async function until<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
): Promise<T> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function startServeAndVerifySession(
  sandbox: Sandbox,
  sessionId: string,
): Promise<string> {
  const cli = qwen('serve', '--port=0');
  const child = spawn(cli.command, cli.args, {
    cwd: sandbox.project,
    env: sandbox.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (d: string) => (output += d));
  child.stderr.setEncoding('utf8').on('data', (d: string) => (output += d));
  onTestFinished(() => {
    if (
      child.exitCode === null &&
      child.signalCode === null &&
      child.pid !== undefined
    ) {
      for (const pid of processTree(child.pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
    killGroup(child.pid);
  });
  const url = await until('the listener', () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`serve exited:\n${output}`);
    }
    return /listening on (http:\S+)/.exec(output)?.[1];
  });
  const session = await until('POST /session', async () => {
    const res = await fetch(`${url}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, approvalMode: 'default' }),
    });
    return res.status === 503 ? undefined : res;
  });
  expect(session.status).toBe(200);
  const tree = processTree(child.pid!);
  child.kill('SIGTERM');
  await until('processes to exit', () => (tree.some(alive) ? undefined : true));
  return output;
}

describe('qwen serve 0.28 tool names preflight', () => {
  it.each([
    ['fast path', []],
    ['full parser', ['--profile=default']],
  ])(
    'fails fast with exit 52 on the %s when user settings have 0.28 hook matchers',
    async (_name, extraArgs) => {
      const sandbox = await newSandbox();
      await sandbox.writeUserSettings({
        ...fakeProviderSettings('http://127.0.0.1:9/v1'),
        hooks: LEGACY_HOOKS,
      });

      const r = await runQwen({
        args: ['serve', '--port=0', ...extraArgs],
        sandbox,
        keepSettings: true,
      });

      expect(r.timedOut).toBe(false);
      expect(r.exitCode).toBe(52);
      expect(r.stderr).toContain('Settings name 0.28 tools:');
      expect(r.stderr).toContain(
        'hooks.PreToolUse[0].matcher: `run_shell_command` is a 0.28 tool name; use `Bash` instead.',
      );
      expect(r.stderr).toContain('hooks.PostToolUse[0].matcher');
      expect(r.stderr).toContain('hooks.PostToolUseFailure[0].matcher');
      expect(r.stderr).toContain(
        'Please fix the configuration file(s) and try again.',
      );
      expect(r.stderr).not.toContain('ACP preheat failed');
      expect(r.stdout).not.toContain('listening on');
    },
  );

  it('still prints help when user settings have 0.28 hook matchers', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings({
      ...fakeProviderSettings('http://127.0.0.1:9/v1'),
      hooks: LEGACY_HOOKS,
    });
    const help = await runQwen({
      args: ['serve', '--help'],
      sandbox,
      keepSettings: true,
    });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain('--port');
  });

  it('fails fast for trusted workspace settings with 0.28 hook matchers and allows untrusted ones', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings({
      ...fakeProviderSettings('http://127.0.0.1:9/v1'),
      security: { folderTrust: { enabled: true } },
    });
    await fs.mkdir(path.join(sandbox.project, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(sandbox.project, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { PreToolUse: LEGACY_HOOKS.PreToolUse } }),
    );
    await fs.writeFile(
      path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [sandbox.project]: 'TRUST_FOLDER' }),
    );

    const trusted = await runQwen({
      args: ['serve', '--port=0'],
      sandbox,
      keepSettings: true,
    });
    expect(trusted.timedOut).toBe(false);
    expect(trusted.exitCode).toBe(52);
    expect(trusted.stderr).toContain('project settings (');
    expect(trusted.stderr).toContain('hooks.PreToolUse[0].matcher');

    await fs.writeFile(
      path.join(sandbox.home, '.qwen', 'trustedFolders.json'),
      JSON.stringify({ [sandbox.project]: 'DO_NOT_TRUST' }),
    );
    await startServeAndVerifySession(
      sandbox,
      '22222222-2222-4222-8222-222222222222',
    );
  });

  it('starts cleanly when hook matcher uses the coexistence pattern ^(run_shell_command|Bash)$', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings({
      ...fakeProviderSettings('http://127.0.0.1:9/v1'),
      hooks: {
        PreToolUse: [
          {
            matcher: '^(run_shell_command|Bash)$',
            hooks: [{ type: 'command', command: 'true' }],
          },
        ],
      },
    });
    const output = await startServeAndVerifySession(
      sandbox,
      '33333333-3333-4333-8333-333333333333',
    );
    expect(output).not.toContain('ACP preheat failed');
  });

  it('fails fast with exit 52 when an ancestor .env redirects QWEN_CONFIG_DIR to settings with 0.28 matchers', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    const parentDir = path.join(sandbox.root, 'ancestor-parent');
    const childWorkspace = path.join(parentDir, 'child-ws');
    const redirectedConfig = path.join(sandbox.root, 'redirected-config');
    await fs.mkdir(childWorkspace, { recursive: true });
    await fs.mkdir(redirectedConfig, { recursive: true });
    await fs.writeFile(
      path.join(redirectedConfig, 'settings.json'),
      JSON.stringify({
        ...fakeProviderSettings('http://127.0.0.1:9/v1'),
        hooks: { PreToolUse: LEGACY_HOOKS.PreToolUse },
      }),
    );
    await fs.writeFile(
      path.join(parentDir, '.env'),
      `QWEN_CONFIG_DIR='${redirectedConfig}'\n`,
    );

    const r = await runQwen({
      args: ['serve', '--port=0', '--workspace', childWorkspace],
      sandbox,
      keepSettings: true,
    });

    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(52);
    expect(r.stderr).toContain('Settings name 0.28 tools:');
    expect(r.stderr).toContain(path.join(redirectedConfig, 'settings.json'));
    expect(r.stderr).toContain('hooks.PreToolUse[0].matcher');
    expect(r.stderr).not.toContain('ACP preheat failed');
    expect(r.stdout).not.toContain('listening on');
  });

  it('emits non-fatal migration notices for 0.28 agent tool names and bare Edit deny rules while starting cleanly (#23751)', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings({
      ...fakeProviderSettings('http://127.0.0.1:9/v1'),
      permissions: { deny: ['Edit'] },
    });
    const agentsDir = path.join(sandbox.home, '.qwen', 'agents');
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.writeFile(
      path.join(agentsDir, 'reviewer.md'),
      '---\nname: reviewer\ntools: [Read, run_shell_command]\n---\nReview the code.\n',
    );

    const output = await startServeAndVerifySession(
      sandbox,
      '44444444-4444-4444-8444-444444444444',
    );
    expect(output).toContain('reviewer.md');
    expect(output).toContain('use `Bash` instead');
    expect(output).toContain('bare `Edit`');
    expect(output).not.toContain('ACP preheat failed');
  });

  it('emits non-fatal notices for unmigrated .toml custom commands and skips migrated siblings (#23243)', async () => {
    const sandbox = await newSandbox();
    await sandbox.writeUserSettings(
      fakeProviderSettings('http://127.0.0.1:9/v1'),
    );
    const commandsDir = path.join(sandbox.home, '.qwen', 'commands');
    await fs.mkdir(commandsDir, { recursive: true });
    await fs.writeFile(
      path.join(commandsDir, 'legacy-cmd.toml'),
      'prompt = "Review the diff"\n',
    );
    await fs.writeFile(
      path.join(commandsDir, 'migrated-cmd.toml'),
      'prompt = "Old version"\n',
    );
    await fs.writeFile(
      path.join(commandsDir, 'migrated-cmd.md'),
      'Review the diff.\n',
    );

    const output = await startServeAndVerifySession(
      sandbox,
      '55555555-5555-4555-8555-555555555555',
    );
    expect(output).toContain('legacy-cmd.toml');
    expect(output).toContain('Markdown `.md` command file');
    expect(output).not.toContain('migrated-cmd.toml');
    expect(output).not.toContain('ACP preheat failed');
  });
});
