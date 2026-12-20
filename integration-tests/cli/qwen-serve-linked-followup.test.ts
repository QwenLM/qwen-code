/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  DaemonSubSessionSendResult,
  SendToSubSessionRequest,
} from '@qwen-code/sdk/daemon';
import { expect, it, type TestContext } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import {
  DEFAULT_CLI_BIN,
  spawnDaemon,
  writeWorkspaceSettings,
  type SpawnedDaemon,
} from './_daemon-harness.js';

async function startLinkedSession({ skip, onTestFinished }: TestContext) {
  skip(process.platform === 'win32', 'requires the POSIX daemon harness');
  skip(
    Boolean(
      process.env['QWEN_SANDBOX'] && process.env['QWEN_SANDBOX'] !== 'false',
    ),
    'requires access to a local fake model',
  );
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-linked-')));
  const workspace = join(root, 'target');
  const daemons: SpawnedDaemon[] = [];
  let childId: string | undefined;
  let toolResult: string | undefined;
  let notification: string | undefined;
  const model = await startFakeOpenAIServer(({ body }) => {
    const messages = body['messages'] as Array<{
      role: string;
      content: unknown;
    }>;
    const last = messages.at(-1)!;
    const text = JSON.stringify(last.content);
    if (last.role === 'tool') toolResult = text;
    if (last.role !== 'user') return { content: 'done' };
    if (text.includes('<task-notification>')) {
      notification = text;
      return { content: 'done' };
    }
    const step = text.match(/delegate-(start|continue|missing|notify)/)?.[1];
    if (step) {
      return {
        toolCalls: [
          fakeToolCall('create_sub_session', {
            daemon: 'target',
            workspace,
            prompt: 'remote-' + step,
            completion: step === 'notify' ? 'sent' : 'first-turn',
            sessionId: step === 'missing' ? randomUUID() : childId,
          }),
        ],
      };
    }
    if (text.includes('remote-start')) return { content: 'remember-1937' };
    if (JSON.stringify(messages).includes('remember-1937')) {
      if (text.includes('remote-continue')) return { content: 'recalled-1937' };
      if (text.includes('remote-notify')) return { content: 'async-1937' };
    }
    return { content: 'done' };
  });

  async function start(workspaceCwd: string) {
    const home = workspaceCwd + '-home';
    mkdirSync(workspaceCwd);
    writeWorkspaceSettings(home, {
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: false },
      },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      model: { skipNextSpeakerCheck: true },
      ui: { enableFollowupSuggestions: false },
    });
    const env = {
      HOME: home,
      QWEN_HOME: join(home, '.qwen'),
      QWEN_SANDBOX: 'false',
      QWEN_CODE_NO_RELAUNCH: 'true',
      QWEN_CODE_MODELS_DEV_REFRESH: 'off',
      OPENAI_API_KEY: 'local-fixture',
      OPENAI_BASE_URL: model.baseUrl,
      OPENAI_MODEL: 'fixture',
      QWEN_MODEL: 'fixture',
      NO_PROXY: '127.0.0.1,localhost',
    };
    const daemon = await spawnDaemon({
      workspaceCwd,
      bootTimeoutMs: 60_000,
      envDrop: [/^(QWEN|OPENAI)_/, /^(HTTPS?_PROXY|ALL_PROXY)$/i],
      env,
    });
    daemons.push(daemon);
    const link = (args: string[], input?: string) =>
      execFileSync(
        process.execPath,
        [DEFAULT_CLI_BIN, 'daemon', 'link', ...args],
        {
          cwd: workspaceCwd,
          env: { PATH: process.env['PATH'], ...env },
          encoding: 'utf8',
          input,
          stdio: 'pipe',
          timeout: 60_000,
        },
      );
    return { ...daemon, link };
  }

  onTestFinished(async () => {
    await Promise.all(daemons.map((d) => d.dispose()));
    await model.close();
    rmSync(root, { recursive: true, force: true });
  });

  const target = await start(workspace);
  const caller = await start(join(root, 'caller'));
  caller.link(
    ['add', 'target', target.base],
    target.link(['grant', 'caller', '--workspace', workspace]),
  );
  const { client } = caller;
  const { sessionId, clientId } = await client.createOrAttachSession({
    sessionScope: 'thread',
  });
  await client.setSessionApprovalMode(sessionId, 'yolo');
  const prompt = async (text: string, targetSessionId?: string) => {
    childId = targetSessionId;
    toolResult = undefined;
    const result = await client.prompt(
      sessionId,
      { prompt: [{ type: 'text', text }] },
      AbortSignal.timeout(60_000),
      clientId,
    );
    expect(result.stopReason).toBe('end_turn');
    return toolResult;
  };
  const tasks = async () => {
    const { subSessions } = await client.sessionTasks(sessionId, clientId, {
      includeSubSessions: true,
      includeRemoteSubSessions: true,
    });
    return subSessions ?? [];
  };

  return {
    caller,
    target,
    workspace,
    sessionId,
    clientId,
    prompt,
    tasks,
    notification: () => notification,
  };
}

it('continues a linked sub-session across turns and refuses a missing target', async (ctx) => {
  const { target, workspace, prompt, tasks, notification } =
    await startLinkedSession(ctx);
  expect(await prompt('delegate-start')).toContain('remember-1937');
  const childId = (await tasks())[0]?.sessionId;
  expect(childId).toBeTruthy();
  expect(await prompt('delegate-continue', childId)).toContain('recalled-1937');
  expect(await prompt('delegate-missing')).toContain('No active sub-session');

  await target.client.closeSession(childId!);
  expect(await prompt('delegate-notify', childId)).toContain('queue');
  await expect.poll(tasks, { timeout: 30_000 }).toMatchObject(
    Array.from({ length: 3 }, () => ({
      daemonLink: 'target',
      sessionId: childId,
      status: 'completed',
    })),
  );
  const taskIds = (await tasks()).map((task) => task.id);
  expect(new Set(taskIds).size).toBe(3);
  await expect
    .poll(notification, { timeout: 30_000 })
    .toContain('<result>async-1937</result>');
  expect(notification()).toContain(`<task-id>${taskIds[2]}</task-id>`);
  expect(await target.client.listWorkspaceSessions(workspace)).toMatchObject([
    { sessionId: childId },
  ]);
});

it('routes host sends to one linked session and reports each turn back to the caller', async (ctx) => {
  const {
    caller,
    target,
    workspace,
    sessionId,
    clientId,
    tasks,
    notification,
  } = await startLinkedSession(ctx);
  const { client } = caller;
  const send = (body: SendToSubSessionRequest) =>
    fetch(`${caller.base}/session/${sessionId}/sub-sessions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${caller.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });

  expect((await client.capabilities()).features).toContain(
    'session_sub_session_send_daemon',
  );
  const binding = (await target.client.capabilities()).workspaces?.find(
    (w) => w.cwd === workspace,
  );
  expect(binding?.workspaceGeneration).toBeTruthy();
  const remote = {
    daemonLink: 'target',
    workspaceCwd: workspace,
    workspaceId: binding!.id,
    workspaceGeneration: binding!.workspaceGeneration,
  };
  const address = { daemon: 'target', workspace };
  const response = await send({ ...address, prompt: 'remote-start' });
  expect(response.status).toBe(202);
  const first = (await response.json()) as DaemonSubSessionSendResult;
  expect(first).toMatchObject({
    ...remote,
    sessionId: expect.any(String),
    taskId: first.sessionId,
  });
  await expect
    .poll(notification, { timeout: 30_000 })
    .toContain('<result>remember-1937</result>');
  expect(notification()).toContain(`<task-id>${first.taskId}</task-id>`);

  const next = await client.sendToSubSession(
    sessionId,
    { ...address, targetSessionId: first.sessionId, prompt: 'remote-continue' },
    clientId,
  );
  expect(next).toMatchObject({ ...remote, sessionId: first.sessionId });
  expect(next.taskId?.split(':')).toEqual([
    first.sessionId,
    expect.stringMatching(/^[a-f0-9-]{36}$/i),
  ]);
  await expect
    .poll(notification, { timeout: 30_000 })
    .toContain('<result>recalled-1937</result>');
  expect(notification()).toContain(`<task-id>${next.taskId}</task-id>`);

  for (const invalid of [
    { daemon: 'unknown', workspace: caller.workspaceCwd },
    { ...address, targetSessionId: randomUUID() },
  ]) {
    const refused = await send({ ...invalid, prompt: 'must not run' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: 'sub_session_send_refused',
    });
  }
  expect(
    (await send({ daemon: 'target', prompt: 'missing workspace' })).status,
  ).toBe(400);
  await expect.poll(tasks, { timeout: 30_000 }).toMatchObject(
    [first, next].map(({ taskId }) => ({
      ...remote,
      sessionId: first.sessionId,
      id: taskId,
      byPerson: true,
      status: 'completed',
    })),
  );
  expect(await client.listWorkspaceSessions(caller.workspaceCwd)).toMatchObject(
    [{ sessionId }],
  );
  expect(await target.client.listWorkspaceSessions(workspace)).toMatchObject([
    { sessionId: first.sessionId },
  ]);
});
