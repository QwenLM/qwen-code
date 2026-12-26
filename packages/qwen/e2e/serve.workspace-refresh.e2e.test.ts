/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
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
const ID_2 = '22222222-2222-4222-8222-222222222222';

function normalizeProjectRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  return os.platform() === 'win32' ? resolved.toLowerCase() : resolved;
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

async function runPromptAndWait(
  url: string,
  sessionId: string,
  promptText: string,
  expectedReply: string,
): Promise<void> {
  const abort = new AbortController();
  const events = await fetch(`${url}/session/${sessionId}/events`, {
    signal: abort.signal,
    headers: {
      authorization: 'Bearer test-token',
      accept: 'text/event-stream',
    },
  });
  let stream = '';
  const reading = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of events.body!) stream += decoder.decode(chunk);
  })().catch(() => {});

  const prompted = await fetch(`${url}/session/${sessionId}/prompt`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test-token',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ prompt: [{ type: 'text', text: promptText }] }),
  });
  expect(prompted.status, await prompted.clone().text()).toBe(202);
  await until(`turn reply ${expectedReply}`, () =>
    stream.includes(expectedReply) && stream.includes('end_turn')
      ? true
      : undefined,
  );
  abort.abort();
  await reading;
}

it('refreshes workspace skills, extensions, hooks, and model providers without restart', async () => {
  const sandbox = await newSandbox();
  const fake1 = await startFakeModel([reply('from-fake-1')]);
  const fake2 = await startFakeModel([reply('from-fake-2')]);
  onTestFinished(() => fake1.close());
  onTestFinished(() => fake2.close());

  const initialUserSettings = {
    ...fakeProviderSettings(fake1.baseUrl),
    modelProviders: {
      openai: [
        {
          id: FAKE_MODEL,
          name: 'Fake Model One',
          baseUrl: fake1.baseUrl,
        },
      ],
    },
    hooks: {
      UserPromptSubmit: [touch(sandbox, 'user-hook')],
    },
  };
  await sandbox.writeUserSettings(initialUserSettings);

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

  // 2. Extensions refresh loads a newly installed plugin and exposes its command without restart.
  const pluginsRoot = path.join(sandbox.home, '.qwen', 'plugins');
  const liveExtDir = path.join(pluginsRoot, 'live-ext');
  await fs.mkdir(path.join(liveExtDir, '.qwen-plugin'), { recursive: true });
  await fs.mkdir(path.join(liveExtDir, 'commands'), { recursive: true });
  await fs.writeFile(
    path.join(liveExtDir, '.qwen-plugin', 'plugin.json'),
    JSON.stringify({
      name: 'live-ext',
      version: '1.0.0',
      description: 'Added while serve is running',
    }),
  );
  await fs.writeFile(
    path.join(liveExtDir, 'commands', 'ext-ping.md'),
    '---\ndescription: Live extension ping command\n---\nPing!\n',
  );
  await fs.writeFile(
    path.join(pluginsRoot, 'installed_plugins_v2.json'),
    JSON.stringify({
      version: 2,
      plugins: {
        'live-ext@local': [
          {
            scope: 'user',
            installPath: liveExtDir,
            version: '1.0.0',
          },
        ],
      },
    }),
  );
  await sandbox.writeUserSettings({
    ...initialUserSettings,
    enabledPlugins: { 'live-ext@local': true },
  });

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
  const daemonStatus = (await (
    await authed('/daemon/status?detail=full')
  ).json()) as {
    full: {
      workspace: {
        extensions: {
          data: { extensions: Array<{ name: string; isActive: boolean }> };
        };
      };
    };
  };
  expect(daemonStatus.full.workspace.extensions.data.extensions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'live-ext', isActive: true }),
    ]),
  );
  const commandsAfterExt = (await (
    await authed(`/session/${ID}/supported-commands`)
  ).json()) as {
    availableCommands: Array<{ name: string }>;
  };
  expect(commandsAfterExt.availableCommands).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: 'live-ext:ext-ping' }),
    ]),
  );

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

  // 4. Model providers reload reloads 0.28 provider/model settings into the live ACP child without restart.
  const modelsBefore = (await (await authed('/workspace/models')).json()) as {
    models: Array<{ key: string; modelId: string }>;
  };
  const fakeEntry = modelsBefore.models.find((m) => m.modelId === FAKE_MODEL);
  expect(fakeEntry?.key).toMatch(/^[a-f0-9]{64}$/);
  await sandbox.writeUserSettings({
    ...initialUserSettings,
    enabledPlugins: { 'live-ext@local': true },
    providers: {
      ...(fakeProviderSettings(fake1.baseUrl)['providers'] as Record<
        string,
        unknown
      >),
      fake2: {
        type: 'openai-compatible',
        baseUrl: fake2.baseUrl,
        apiKey: 'sk-e2e',
        model: 'fake-model-2',
      },
    },
    model: { name: 'fake2/fake-model-2' },
  });
  const patchModelRes = await authed('/workspace/models', 'PATCH', {
    key: fakeEntry!.key,
    name: 'Renamed Fake Model',
  });
  expect(patchModelRes.status, await patchModelRes.clone().text()).toBe(200);
  expect(await patchModelRes.json()).toMatchObject({
    runtimeSync: { status: 'applied' },
  });
  // Verify the live session in the ACP child adopted fake-model-2 and routes the next prompt to fake2.
  await runPromptAndWait(url, ID, 'hello after model reload', 'from-fake-2');
  expect(fake2.requests.length).toBe(1);
  expect(fake1.requests.length).toBe(0);

  await stop();
});

it('approves pending project hooks via POST /workspace/hooks/approve and executes them without folder trust', async () => {
  const sandbox = await newSandbox();
  const fake = await startFakeModel([reply('ok-approved')]);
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
        UserPromptSubmit: [touch(sandbox, 'approved-project-hook')],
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

  const normalizedRoot = normalizeProjectRoot(sandbox.project);
  const approvalsJson = JSON.parse(
    await fs.readFile(
      path.join(sandbox.home, '.qwen', 'hookApprovals.json'),
      'utf8',
    ),
  ) as Record<string, { hash: string; status: string }>;
  expect(Object.keys(approvalsJson)).toEqual([normalizedRoot]);
  expect(approvalsJson[normalizedRoot]).toEqual({
    hash: hooksBeforeApprove.pendingApprovalHash,
    status: 'approved',
  });

  const hooksAfterApprove = (await (
    await authed('/workspace/hooks')
  ).json()) as {
    pendingApproval?: boolean;
    hooks: Array<{ source: string; eventName: string }>;
  };
  expect(hooksAfterApprove.pendingApproval).toBeFalsy();
  expect(hooksAfterApprove.hooks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        source: 'project',
        eventName: 'UserPromptSubmit',
      }),
    ]),
  );

  // The approved project hook must execute on the live session even though folder trust is still denied.
  await runPromptAndWait(url, ID, 'trigger approved hook', 'ok-approved');
  await until('approved project hook marker', () =>
    existsSync(path.join(sandbox.root, 'approved-project-hook'))
      ? true
      : undefined,
  );

  await stop();
});

it('rejects pending project hooks via POST /workspace/hooks/approve and keeps them suppressed across reloads and new sessions', async () => {
  const sandbox = await newSandbox();
  const fake = await startFakeModel([reply('ok-rejected')]);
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
        UserPromptSubmit: [touch(sandbox, 'rejected-project-hook')],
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

  const hooksBeforeReject = (await (
    await authed('/workspace/hooks')
  ).json()) as {
    pendingApproval?: boolean;
    pendingApprovalHash?: string;
  };
  expect(hooksBeforeReject.pendingApproval).toBe(true);
  expect(typeof hooksBeforeReject.pendingApprovalHash).toBe('string');

  const rejectRes = await authed('/workspace/hooks/approve', 'POST', {
    decision: 'reject',
    hash: hooksBeforeReject.pendingApprovalHash,
  });
  expect(rejectRes.status, await rejectRes.clone().text()).toBe(200);
  expect(await rejectRes.json()).toEqual({
    decision: 'reject',
    reloaded: true,
  });

  const normalizedRoot = normalizeProjectRoot(sandbox.project);
  const approvalsJson = JSON.parse(
    await fs.readFile(
      path.join(sandbox.home, '.qwen', 'hookApprovals.json'),
      'utf8',
    ),
  ) as Record<string, { hash: string; status: string }>;
  expect(Object.keys(approvalsJson)).toEqual([normalizedRoot]);
  expect(approvalsJson[normalizedRoot]).toEqual({
    hash: hooksBeforeReject.pendingApprovalHash,
    status: 'rejected',
  });

  const hooksAfterReject = (await (
    await authed('/workspace/hooks')
  ).json()) as {
    pendingApproval?: boolean;
    hooks: Array<{ source: string }>;
  };
  expect(hooksAfterReject.pendingApproval).toBeFalsy();
  expect(
    hooksAfterReject.hooks.filter((hook) => hook.source === 'project'),
  ).toEqual([]);

  // A subsequent hooks reload keeps the rejected project hook suppressed.
  const reloadRes = await authed('/workspace/hooks/state', 'PATCH', {
    scope: 'user',
    disableAllHooks: false,
  });
  expect(reloadRes.status, await reloadRes.clone().text()).toBe(200);
  const hooksAfterReload = (await (
    await authed('/workspace/hooks')
  ).json()) as {
    pendingApproval?: boolean;
    hooks: Array<{ source: string }>;
  };
  expect(hooksAfterReload.pendingApproval).toBeFalsy();
  expect(
    hooksAfterReload.hooks.filter((hook) => hook.source === 'project'),
  ).toEqual([]);

  // Opening a second session in the same workspace keeps the rejected project hook suppressed.
  const created2 = await authed('/session', 'POST', {
    sessionId: ID_2,
    approvalMode: 'default',
  });
  expect(created2.status).toBe(200);
  await runPromptAndWait(
    url,
    ID_2,
    'verify rejected hook stays off',
    'ok-rejected',
  );
  expect(existsSync(path.join(sandbox.root, 'rejected-project-hook'))).toBe(
    false,
  );

  await stop();
});
