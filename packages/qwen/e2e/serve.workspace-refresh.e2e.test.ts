/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { reply, startFakeModel } from './helpers/fake-model.js';
import {
  FAKE_MODEL,
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

const ID = '11111111-1111-4111-8111-111111111111';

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

function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

function touch(sandbox: Sandbox, name: string) {
  const command = `touch '${path.join(sandbox.root, name)}'`;
  return { hooks: [{ type: 'command', command }] };
}

async function startServe(sandbox: Sandbox, args: string[]) {
  const cli = qwen('serve', '--port=0', ...args);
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
    if (child.exitCode === null) killAll(processTree(child.pid!));
    killGroup(child.pid);
  });
  const url = await until('the listener', () => {
    if (child.exitCode !== null) throw new Error(`serve exited:\n${output}`);
    return /listening on (http:\S+)/.exec(output)?.[1];
  });
  return {
    url,
    async stop() {
      const tree = processTree(child.pid!);
      expect(tree.length, 'serve and its ACP child').toBeGreaterThan(1);
      child.kill('SIGTERM');
      await until(`processes ${tree.join(', ')} to exit`, () =>
        tree.some(alive) ? undefined : true,
      );
    },
  };
}

it('refreshes workspace skills, extensions, hooks, and model providers without restart', async () => {
  const sandbox = await newSandbox();
  const fake = await startFakeModel([reply('ok')]);
  onTestFinished(() => fake.close());

  await sandbox.writeUserSettings({
    ...fakeProviderSettings(fake.baseUrl),
    modelProviders: {
      openai: [
        {
          id: FAKE_MODEL,
          name: 'Fake Model One',
          baseUrl: fake.baseUrl,
        },
      ],
    },
    hooks: {
      UserPromptSubmit: [touch(sandbox, 'user-hook')],
    },
  });

  const { url, stop } = await startServe(sandbox, ['--token=test-token']);
  const authed = (pathname: string, method = 'GET', body?: unknown) =>
    fetch(`${url}${pathname}`, {
      method,
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const created = await until('POST /session', async () => {
    const res = await authed('/session', 'POST', {
      sessionId: ID,
      approvalMode: 'default',
    });
    return res.status === 503 ? undefined : res;
  });
  expect(created.status).toBe(200);

  // 1. Skills refresh picks up a newly created project skill.
  const skillDir = path.join(sandbox.project, '.qwen', 'skills', 'live-skill');
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: live-skill\ndescription: Added while serve is running\n---\nBody\n',
  );
  const skillsRefreshRes = await authed(
    '/workspace/skills/refresh',
    'POST',
    {},
  );
  expect(skillsRefreshRes.status, await skillsRefreshRes.clone().text()).toBe(
    200,
  );
  expect(await skillsRefreshRes.json()).toMatchObject({
    sessionsRefreshed: 1,
    sessionsFailed: 0,
  });
  const skillsAfter = (await (await authed('/workspace/skills')).json()) as {
    skills: Array<{ name: string }>;
  };
  expect(skillsAfter.skills).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'live-skill' })]),
  );

  // 2. Extensions refresh succeeds against the live session.
  const extRefreshRes = await authed(
    '/workspace/extensions/refresh',
    'POST',
    {},
  );
  expect(extRefreshRes.status, await extRefreshRes.clone().text()).toBe(200);
  expect(await extRefreshRes.json()).toMatchObject({
    refreshed: 1,
    failed: 0,
  });

  // 3. Hooks state patch triggers workspace/hooks/reload and syncs disableAllHooks.
  const disableHooksRes = await authed('/workspace/hooks/state', 'PATCH', {
    scope: 'user',
    disableAllHooks: true,
  });
  expect(disableHooksRes.status, await disableHooksRes.clone().text()).toBe(
    200,
  );
  expect(await disableHooksRes.json()).toMatchObject({ reloaded: true });
  expect(await (await authed('/workspace/hooks')).json()).toMatchObject({
    initialized: true,
    disabled: true,
  });

  const enableHooksRes = await authed('/workspace/hooks/state', 'PATCH', {
    scope: 'user',
    disableAllHooks: false,
  });
  expect(enableHooksRes.status, await enableHooksRes.clone().text()).toBe(200);
  expect(await (await authed('/workspace/hooks')).json()).toMatchObject({
    initialized: true,
    disabled: false,
  });

  // 4. Model providers reload picks up edited 0.28 model provider settings.
  const modelsBefore = (await (await authed('/workspace/models')).json()) as {
    models: Array<{ key: string; modelId: string }>;
  };
  const fakeEntry = modelsBefore.models.find((m) => m.modelId === FAKE_MODEL);
  expect(fakeEntry?.key).toMatch(/^[a-f0-9]{64}$/);
  const patchModelRes = await authed('/workspace/models', 'PATCH', {
    key: fakeEntry!.key,
    name: 'Renamed Fake Model',
  });
  expect(patchModelRes.status, await patchModelRes.clone().text()).toBe(200);
  expect(await patchModelRes.json()).toMatchObject({
    runtimeSync: { status: 'applied' },
  });
  const providersAfter = (await (
    await authed('/workspace/providers')
  ).json()) as {
    providers: Array<{ models: Array<{ baseModelId: string; name: string }> }>;
  };
  expect(providersAfter.providers.flatMap((p) => p.models)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        baseModelId: FAKE_MODEL,
        name: 'Renamed Fake Model',
      }),
    ]),
  );

  await stop();
});

it('approves pending project hooks via POST /workspace/hooks/approve', async () => {
  const sandbox = await newSandbox();
  const fake = await startFakeModel([reply('ok')]);
  onTestFinished(() => fake.close());

  const base = fakeProviderSettings(fake.baseUrl);
  await sandbox.writeUserSettings({
    ...base,
    security: {
      ...(base['security'] as Record<string, unknown>),
      folderTrust: { enabled: true },
    },
  });
  await fs.mkdir(path.join(sandbox.project, '.qwen'), { recursive: true });
  await fs.writeFile(
    path.join(sandbox.project, '.qwen', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [touch(sandbox, 'project-hook')],
      },
    }),
  );

  const { url, stop } = await startServe(sandbox, ['--token=test-token']);
  const authed = (pathname: string, method = 'GET', body?: unknown) =>
    fetch(`${url}${pathname}`, {
      method,
      headers: {
        authorization: 'Bearer test-token',
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const created = await until('POST /session', async () => {
    const res = await authed('/session', 'POST', {
      sessionId: ID,
      approvalMode: 'default',
    });
    return res.status === 503 ? undefined : res;
  });
  expect(created.status).toBe(200);

  const hooksBeforeApprove = (await (
    await authed('/workspace/hooks')
  ).json()) as {
    pendingApproval?: boolean;
    pendingApprovalHash?: string;
  };
  expect(hooksBeforeApprove.pendingApproval).toBe(true);
  expect(typeof hooksBeforeApprove.pendingApprovalHash).toBe('string');

  const approveRes = await authed('/workspace/hooks/approve', 'POST', {
    decision: 'approve',
    hash: hooksBeforeApprove.pendingApprovalHash,
  });
  expect(approveRes.status, await approveRes.clone().text()).toBe(200);
  expect(await approveRes.json()).toEqual({
    decision: 'approve',
    reloaded: true,
  });
  const approvalsJson = JSON.parse(
    await fs.readFile(
      path.join(sandbox.home, '.qwen', 'hookApprovals.json'),
      'utf8',
    ),
  ) as Record<string, { hash: string; status: string }>;
  expect(Object.values(approvalsJson)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        hash: hooksBeforeApprove.pendingApprovalHash,
        status: 'approved',
      }),
    ]),
  );

  await stop();
});
