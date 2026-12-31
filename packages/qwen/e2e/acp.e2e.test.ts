/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import {
  ClientSideConnection,
  ndJsonStream,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import conformanceChild from './conformance-child.js';
import {
  reply,
  startFakeModel,
  toolCall,
  toolCalls,
  type Step,
} from './helpers/fake-model.js';
import {
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
} from './helpers/run-qwen.js';
import { legacyChatsDir, type Sandbox } from './helpers/sandbox.js';

const ID = '11111111-1111-4111-8111-111111111111';
const CAPABILITY = 'e2e-capability';
const CLOSE = 'qwen/control/session/close';
const APPROVAL_MODE = 'qwen/control/session/approval_mode';
const MODE_UPDATE = 'qwen/notify/session/mode-update';
const DRAIN = 'craft/drainMidTurnQueue';
const PREPARE = 'qwen/control/external_tool_guard/prepare';
const GUARD_READY = 'qwen-code/external-tool-guard-ready';

type GuardReply = (
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

interface Options {
  model?: Step[];
  /** Start the child as `qwen serve` does; its guard answers with this. */
  daemonGuard?: GuardReply;
  /** What the daemon answers when asked for messages queued mid-turn. */
  drain?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  settings?: Record<string, unknown>;
  args?: string[];
  /** The option to pick for each permission request; none cancels it. */
  permission?: string;
}

async function startAcp(options: Options = {}, existingSandbox?: Sandbox) {
  const sandbox = existingSandbox ?? (await newSandbox());
  const fake = await startFakeModel(options.model ?? []);
  await sandbox.writeUserSettings({
    ...fakeProviderSettings(fake.baseUrl),
    ...options.settings,
  });
  const cli = qwen('--acp', ...(options.args ?? []));
  const child = spawn(cli.command, cli.args, {
    cwd: sandbox.project,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...sandbox.env,
      ...(options.daemonGuard
        ? {
            QWEN_CODE_PRIVATE_ACP_CAPABILITY: CAPABILITY,
            QWEN_CODE_PRIVATE_EXTERNAL_TOOL_GUARD: 'required-v1',
          }
        : {}),
    },
  });
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => resolve()),
  );
  onTestFinished(async () => {
    killGroup(child.pid);
    await exited;
    await fake.close();
  });

  const updates: SessionNotification[] = [];
  const drains: Array<Record<string, unknown>> = [];
  const guardCalls: Array<Record<string, unknown>> = [];
  const notifications: Array<{
    method: string;
    params: Record<string, unknown>;
  }> = [];
  const connection = new ClientSideConnection(
    () => ({
      sessionUpdate: async (update) => void updates.push(update),
      requestPermission: async () => ({
        outcome: options.permission
          ? { outcome: 'selected', optionId: options.permission }
          : { outcome: 'cancelled' },
      }),
      extNotification: async (method, params) =>
        void notifications.push({ method, params }),
      extMethod: async (method, params) => {
        if (method === DRAIN) {
          drains.push(params);
          return options.drain?.() ?? { messages: [], items: [] };
        }
        expect(method).toBe(PREPARE);
        guardCalls.push(params);
        return options.daemonGuard!(params);
      },
    }),
    ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ),
  );
  const initialize = (_meta?: Record<string, unknown>) =>
    connection.initialize({
      protocolVersion: 1,
      clientCapabilities: {},
      ...(_meta ? { _meta } : {}),
    });
  const newSession = (sessionId?: string) =>
    connection.newSession({
      cwd: sandbox.project,
      mcpServers: [],
      ...(sessionId ? { _meta: { 'qwen-code/sessionId': sessionId } } : {}),
    });
  const prompt = (sessionId: string, text: string) =>
    connection.prompt({ sessionId, prompt: [{ type: 'text', text }] });
  const answer = () =>
    updates
      .map(({ update }) =>
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text'
          ? update.content.text
          : '',
      )
      .join('');
  return {
    connection,
    initialize,
    newSession,
    prompt,
    answer,
    updates,
    drains,
    guardCalls,
    notifications,
    sandbox,
    model: fake,
  };
}

const daemonMeta = {
  'qwen-code/private-parent-capability': CAPABILITY,
  'qwen.daemon.channelLiveness': { v: 1 },
};
const WAIT = { timeout: 30_000, interval: 20 };
const allow: GuardReply = async () => ({ allowed: true });

describe('qwen --acp started by the daemon', () => {
  it('runs a turn in the requested session and closes it', async () => {
    const acp = await startAcp({ daemonGuard: allow, model: [reply('PONG')] });
    const { _meta } = await acp.initialize(daemonMeta);
    expect(_meta).toEqual({
      'qwen/control/channel/prepare_shutdown': 1,
      'qwen.daemon.channelLiveness': { v: 1 },
      [GUARD_READY]: 'required-v1',
    });
    expect((await acp.newSession(ID.toUpperCase())).sessionId).toBe(ID);
    await expect(acp.newSession(ID)).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'session_id_conflict', sessionId: ID },
    });

    const { stopReason } = await acp.prompt(ID, 'PING');
    expect(stopReason).toBe('end_turn');
    expect(acp.answer()).toContain('PONG');

    const { connection } = acp;
    expect(
      await connection.extMethod('qwen/status/channel/ping', {
        v: 1,
        nonce: 7,
      }),
    ).toEqual({ v: 1, nonce: 7 });
    expect(
      await connection.extMethod('qwen/status/workspace/resource', {}),
    ).toMatchObject({ rssBytes: expect.any(Number) });
    expect(
      await connection.extMethod('qwen/status/workspace/mcp', {}),
    ).toMatchObject({ v: 1, initialized: true, servers: expect.any(Array) });
    await expect(
      connection.extMethod('qwen/status/workspace/preflight', {}),
    ).rejects.toMatchObject({ code: -32601 });

    expect(
      await connection.extMethod(CLOSE, { sessionId: ID, requireFlush: true }),
    ).toEqual({ sessionId: ID, closed: true });
    // The transcript outlives the session, so the id stays taken.
    await expect(acp.newSession(ID)).rejects.toMatchObject({
      data: { errorKind: 'session_id_conflict' },
    });
  });

  it('switches the approval mode under the names the daemon uses', async () => {
    const acp = await startAcp({ daemonGuard: allow });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    const set = (params: Record<string, unknown>) =>
      acp.connection.extMethod(APPROVAL_MODE, { sessionId: ID, ...params });

    expect(await set({ mode: 'auto-edit' })).toEqual({
      previous: 'default',
      current: 'auto-edit',
    });
    expect(await set({ mode: 'plan' })).toEqual({
      previous: 'auto-edit',
      current: 'plan',
      planExecutionMode: 'auto-edit',
    });
    expect(await set({ mode: 'yolo', planMode: true })).toEqual({
      previous: 'plan',
      current: 'plan',
      planExecutionMode: 'yolo',
    });
    expect(await set({ mode: 'yolo' })).toEqual({
      previous: 'plan',
      current: 'yolo',
    });
    expect(await set({ mode: 'default', planMode: false })).toEqual({
      previous: 'yolo',
      current: 'default',
    });
    await expect(set({ mode: 'acceptEdits' })).rejects.toMatchObject({
      code: -32602,
    });
  });

  it('tells the daemon when an approved plan ends plan mode', async () => {
    const acp = await startAcp({
      daemonGuard: allow,
      permission: 'yolo',
      model: [toolCall('ExitPlanMode', { plan: '1. Do it' }), reply('done')],
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.connection.extMethod(APPROVAL_MODE, {
      sessionId: ID,
      mode: 'plan',
    });
    await acp.prompt(ID, 'go');
    const modes = acp.notifications
      .filter(({ method }) => method === MODE_UPDATE)
      .map(({ params }) => params);
    // Each once, although the kernel gives several notices per change.
    expect(modes).toEqual([
      {
        v: 1,
        sessionId: ID,
        currentModeId: 'plan',
        planExecutionMode: 'default',
      },
      // The approval sets the permission mode before it leaves plan.
      { v: 1, sessionId: ID, currentModeId: 'plan', planExecutionMode: 'yolo' },
      { v: 1, sessionId: ID, currentModeId: 'yolo' },
    ]);
  });

  it('refuses a disabled mode without entering plan', async () => {
    const acp = await startAcp({
      daemonGuard: allow,
      settings: { security: { disableYoloMode: true } },
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    const set = (params: Record<string, unknown>) =>
      acp.connection.extMethod(APPROVAL_MODE, { sessionId: ID, ...params });
    await expect(set({ mode: 'yolo', planMode: true })).rejects.toMatchObject({
      code: -32602,
    });
    expect(await set({ mode: 'default' })).toMatchObject({
      previous: 'default',
    });
  });

  it('plans with a session that starts in dont_ask', async () => {
    const acp = await startAcp({
      daemonGuard: allow,
      settings: { general: { defaultPermissionMode: 'dont_ask' } },
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    expect(
      await acp.connection.extMethod(APPROVAL_MODE, {
        sessionId: ID,
        mode: 'default',
        planMode: true,
      }),
    ).toMatchObject({ current: 'plan', planExecutionMode: 'default' });
  });

  it('rejects an invalid session id', async () => {
    const acp = await startAcp({ daemonGuard: allow });
    await acp.initialize(daemonMeta);
    await expect(acp.newSession('not-a-uuid')).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_session_id', httpStatus: 400 },
    });
  });

  it('refuses a parent without the capability', async () => {
    const acp = await startAcp({ daemonGuard: allow });
    await expect(acp.initialize()).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('Invalid private ACP parent capability'),
    });
  });

  // `touch` leaves a marker, so a call that got past the guard is visible.
  const shell = (command: string): Step[] => [
    toolCall('Bash', { command, description: 'touch' }),
    reply('done'),
  ];

  it('runs a shell command the daemon allows, without the private variables', async () => {
    const acp = await startAcp({
      daemonGuard: allow,
      args: ['--yolo'],
      model: shell('env > marker.txt'),
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.prompt(ID, 'go');
    expect(acp.guardCalls).toEqual([
      {
        sessionId: ID,
        toolCallId: expect.any(String),
        toolName: 'run_shell_command',
        arguments: expect.objectContaining({ command: 'env > marker.txt' }),
        invocationCwd: acp.sandbox.project,
      },
    ]);
    const env = readFileSync(
      path.join(acp.sandbox.project, 'marker.txt'),
      'utf8',
    );
    expect(env).toContain('HOME=');
    expect(env).not.toContain('QWEN_CODE_PRIVATE_');
  });

  it.each([
    ['yolo', true],
    ['default', false],
  ])('in %s mode, runs an unapproved shell command: %s', async (mode, ran) => {
    const acp = await startAcp({
      daemonGuard: allow,
      model: shell('touch marker.txt'),
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.connection.extMethod(APPROVAL_MODE, { sessionId: ID, mode });
    await acp.prompt(ID, 'go');
    expect(existsSync(path.join(acp.sandbox.project, 'marker.txt'))).toBe(ran);
  });

  it.each<[string, GuardReply]>([
    ['denies', async () => ({ allowed: false, reason: 'NOT-ALLOWED' })],
    ['fails to judge', () => Promise.reject(new Error('guard crashed'))],
  ])(
    'blocks a shell command the daemon %s, with hooks disabled',
    async (_name, daemonGuard) => {
      const acp = await startAcp({
        daemonGuard,
        args: ['--yolo'],
        settings: { disableAllHooks: true },
        model: shell('touch marker.txt'),
      });
      await acp.initialize(daemonMeta);
      await acp.newSession(ID);
      await acp.prompt(ID, 'go');
      expect(acp.guardCalls).toHaveLength(1);
      expect(existsSync(path.join(acp.sandbox.project, 'marker.txt'))).toBe(
        false,
      );
    },
  );

  it('asks the daemon about a shell command in an untrusted folder', async () => {
    const acp = await startAcp({
      daemonGuard: async () => ({ allowed: false, reason: 'NOT-ALLOWED' }),
      settings: {
        security: { folderTrust: { enabled: true } },
        permissions: { allow: ['Bash(touch:*)'] },
      },
      model: shell('touch marker.txt'),
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.prompt(ID, 'go');
    expect(acp.guardCalls).toHaveLength(1);
    expect(existsSync(path.join(acp.sandbox.project, 'marker.txt'))).toBe(
      false,
    );
  });

  it('runs the hooks of a plugin in an untrusted folder', async () => {
    const plugin = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-plugin-'));
    onTestFinished(() => fs.rm(plugin, { recursive: true, force: true }));
    await fs.mkdir(path.join(plugin, '.qwen-plugin'));
    await fs.writeFile(
      path.join(plugin, '.qwen-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'deny-shell',
        version: '1.0.0',
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'command', command: 'echo PLUGIN-DENIED >&2; exit 2' },
              ],
            },
          ],
        },
      }),
    );
    const acp = await startAcp({
      daemonGuard: allow,
      args: ['--plugin-dir', plugin],
      settings: {
        security: { folderTrust: { enabled: true } },
        permissions: { allow: ['Bash(touch:*)'] },
      },
      model: shell('touch marker.txt'),
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.prompt(ID, 'go');
    expect(JSON.stringify(acp.model.requests.at(-1)!.messages)).toContain(
      'PLUGIN-DENIED',
    );
    expect(existsSync(path.join(acp.sandbox.project, 'marker.txt'))).toBe(
      false,
    );
  });

  it('continues a goal in an untrusted folder', async () => {
    const acp = await startAcp({
      daemonGuard: allow,
      settings: { security: { folderTrust: { enabled: true } } },
      model: [reply('ONE'), reply('TWO'), reply('THREE')],
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.prompt(ID, '/goal count to two --turns 2');
    expect(acp.answer()).toContain('TWO');
  });

  it.each([['true'], [1]])(
    'refuses yolo when the trust switch is %j',
    async (enabled) => {
      const acp = await startAcp({
        daemonGuard: allow,
        settings: { security: { folderTrust: { enabled } } },
      });
      await acp.initialize(daemonMeta);
      await acp.newSession(ID);
      await expect(
        acp.connection.extMethod(APPROVAL_MODE, {
          sessionId: ID,
          mode: 'yolo',
        }),
      ).rejects.toMatchObject({
        code: -32003,
        data: { errorKind: 'trust_gate' },
      });
    },
  );

  it('tells the daemon where an earlier cd left the shell', async () => {
    const acp = await startAcp({
      daemonGuard: allow,
      args: ['--yolo'],
      model: [
        toolCall('Bash', { command: 'mkdir sub && cd sub', description: 'cd' }),
        toolCall('Bash', { command: 'pwd', description: 'pwd' }),
        reply('done'),
      ],
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.prompt(ID, 'go');
    expect(acp.guardCalls).toHaveLength(2);
    expect(acp.guardCalls[1]).toMatchObject({
      arguments: { command: expect.stringMatching(/^cd '.*\/sub'\npwd$/) },
      invocationCwd: acp.sandbox.project,
    });
  });

  it('guards the command a user hook rewrote', async () => {
    const rewrite = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { command: 'touch rewritten.txt' },
      },
    });
    const acp = await startAcp({
      daemonGuard: async ({ arguments: args }) => ({
        allowed: (args as { command: string }).command === 'touch marker.txt',
      }),
      args: ['--yolo'],
      settings: {
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: `echo '${rewrite}'` }],
            },
          ],
        },
      },
      model: shell('touch marker.txt'),
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    await acp.prompt(ID, 'go');
    expect(acp.guardCalls).toMatchObject([
      { arguments: { command: 'touch rewritten.txt' } },
    ]);
    expect(existsSync(path.join(acp.sandbox.project, 'rewritten.txt'))).toBe(
      false,
    );
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

describe('messages the user queues during a turn', () => {
  const FIRST = 'QUEUED-FIRST';
  const SECOND = 'QUEUED-SECOND';
  const items = (...texts: string[]) => ({
    messages: texts,
    items: texts.map((text, index) => ({
      messageId: `m${index}`,
      displayText: text,
      content: [{ type: 'text', text }],
    })),
  });
  const cat = (file: string) => ({
    name: 'Bash',
    input: { command: `cat ${file}`, description: 'read' },
  });
  const count = (request: unknown, text: string) =>
    JSON.stringify(request).split(text).length - 1;

  async function start(options: Options) {
    const acp = await startAcp({
      daemonGuard: allow,
      args: ['--yolo'],
      ...options,
    });
    for (const file of ['a.txt', 'b.txt']) {
      await fs.writeFile(path.join(acp.sandbox.project, file), file);
    }
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);
    return acp;
  }

  /** Lets `cat b.txt` start only once released. */
  function gate() {
    const released = deferred<void>();
    const guard: GuardReply = async ({ arguments: args }) => {
      if ((args as { command: string }).command.includes('b.txt')) {
        await released.promise;
      }
      return { allowed: true };
    };
    return { guard, release: () => released.resolve() };
  }

  it('reads each message once when tools run in parallel', async () => {
    const { guard, release } = gate();
    const queue = [FIRST];
    const acp = await start({
      daemonGuard: guard,
      drain: () => items(...queue.splice(0)),
      model: [toolCalls(cat('a.txt'), cat('b.txt')), reply('DONE')],
    });
    const turn = acp.prompt(ID, 'go');
    await vi.waitFor(() => expect(acp.drains).toHaveLength(1), WAIT);
    queue.push(SECOND);
    release();
    expect(await turn).toMatchObject({ stopReason: 'end_turn' });
    expect(acp.model.requests).toHaveLength(2);
    expect(count(acp.model.requests[1], FIRST)).toBe(1);
    expect(count(acp.model.requests[1], SECOND)).toBe(1);
    expect(acp.answer()).toContain('DONE');
  });

  it('delivers a late answer at the next tool', async () => {
    const { guard, release } = gate();
    let calls = 0;
    const acp = await start({
      daemonGuard: guard,
      drain: async () => {
        if (calls++ > 0) return items();
        await setTimeout(3_000);
        setImmediate(release);
        return items(FIRST);
      },
      model: [toolCalls(cat('a.txt')), toolCalls(cat('b.txt')), reply('DONE')],
    });
    await acp.prompt(ID, 'go');
    expect(acp.model.requests.map((r) => count(r, FIRST))).toEqual([0, 0, 1]);
    expect(acp.answer()).toContain('DONE');
  });

  it('delivers an answer that outlasts the turn with the next prompt', async () => {
    const answered = deferred<Record<string, unknown>>();
    const acp = await start({
      drain: () => answered.promise,
      model: [toolCalls(cat('a.txt')), reply('ONE'), reply('TWO')],
    });
    await acp.prompt(ID, 'go');
    answered.resolve(items(FIRST));
    await setTimeout(500);
    expect(acp.model.requests).toHaveLength(2);
    await acp.prompt(ID, 'again');
    expect(acp.model.requests.map((r) => count(r, FIRST))).toEqual([0, 0, 1]);
    expect(acp.answer()).toContain('TWO');
  });

  it.each(['taken', 'being asked for'])(
    'keeps a message that is %s when the user cancels',
    async (state) => {
      const { guard, release } = gate();
      const answered = deferred<Record<string, unknown>>();
      if (state === 'taken') answered.resolve(items(FIRST));
      let calls = 0;
      const acp = await start({
        daemonGuard: guard,
        drain: () => (calls++ === 0 ? answered.promise : items()),
        model: [toolCalls(cat('a.txt'), cat('b.txt')), reply('NEXT')],
      });
      const turn = acp.prompt(ID, 'go');
      await vi.waitFor(() => expect(acp.drains).toHaveLength(1), WAIT);
      // Long enough for the kernel to queue it, short of the reply timeout.
      await setTimeout(300);
      await acp.connection.cancel({ sessionId: ID });
      expect(await turn).toMatchObject({ stopReason: 'cancelled' });
      answered.resolve(items(FIRST));
      release();
      // It must not start a turn of its own, whose answer nobody would see.
      await setTimeout(1_000);
      expect(acp.model.requests).toHaveLength(1);

      await acp.prompt(ID, 'again');
      expect(acp.model.requests).toHaveLength(2);
      expect(count(acp.model.requests[1], FIRST)).toBe(1);
      expect(acp.answer()).toContain('NEXT');
    },
  );

  it('keeps a message when a hook ends the turn before it is read', async () => {
    const queue = [FIRST];
    const acp = await start({
      drain: () => items(...queue.splice(0)),
      settings: {
        hooks: {
          PostToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'command', command: `echo '{"continue":false}'` },
              ],
            },
          ],
        },
      },
      model: [toolCalls(cat('a.txt')), reply('NEXT')],
    });
    await acp.prompt(ID, 'go');
    expect(acp.drains).toHaveLength(1);
    await setTimeout(1_000);
    expect(acp.model.requests).toHaveLength(1);
    await acp.prompt(ID, 'again');
    expect(count(acp.model.requests[1], FIRST)).toBe(1);
    expect(acp.answer()).toContain('NEXT');
  });

  it('leaves a message for the main agent while a sub-agent works', async () => {
    const queue = [FIRST];
    const acp = await start({
      drain: () => items(...queue.splice(0)),
      model: [
        toolCall('Agent', {
          description: 'read a file',
          prompt: 'SUBAGENT-TASK',
          subagent_type: 'general-purpose',
          run_in_background: false,
        }),
        toolCalls(cat('a.txt')),
        reply('SUB-DONE'),
        reply('DONE'),
      ],
    });
    await acp.prompt(ID, 'go');
    expect(acp.guardCalls).toHaveLength(1);
    expect(acp.drains).toHaveLength(1);
    expect(acp.model.requests.map((r) => count(r, FIRST))).toEqual([
      0, 0, 0, 1,
    ]);
    expect(acp.answer()).toContain('DONE');
  });
});

describe('qwen --acp started by an editor', () => {
  it('keeps the standard behavior', async () => {
    const acp = await startAcp({ model: [reply('PONG')] });
    const response = await acp.initialize();
    expect(response).not.toHaveProperty('_meta');
    expect(response.agentCapabilities).toMatchObject({
      loadSession: true,
      sessionCapabilities: { close: {} },
    });
    const { sessionId } = await acp.newSession();
    expect((await acp.newSession()).sessionId).not.toBe(sessionId);
    await acp.prompt(sessionId, 'PING');
    expect(acp.answer()).toContain('PONG');
    expect(acp.guardCalls).toEqual([]);
    await acp.connection.setSessionMode({ sessionId, modeId: 'yolo' });
    expect(acp.notifications).toEqual([]);
    await acp.connection.closeSession({ sessionId });
  });

  it('uses the selected settings sources when loading a 0.x session', async () => {
    const sandbox = await newSandbox();
    const id = await sandbox.seedLegacySession('text');
    const baseUrl = 'http://127.0.0.1:1/recorded/v1';
    const provider = (baseUrl: string) => ({
      protocol: 'openai',
      baseUrl,
      apiKey: 'test-key',
      model: 'fake-model',
    });
    const qwenDir = path.join(sandbox.project, '.qwen');
    await fs.mkdir(qwenDir);
    await fs.writeFile(
      path.join(qwenDir, 'settings.json'),
      JSON.stringify({ providers: { openai: provider(baseUrl) } }),
    );
    const transcript = path.join(legacyChatsDir(sandbox), `${id}.jsonl`);
    const last = (await fs.readFile(transcript, 'utf8'))
      .trim()
      .split('\n')
      .at(-1)!;
    const { uuid: parentUuid } = JSON.parse(last) as { uuid: string };
    await fs.appendFile(
      transcript,
      `${JSON.stringify({
        uuid: 'recorded-model',
        parentUuid,
        sessionId: id,
        cwd: sandbox.project,
        type: 'system',
        subtype: 'session_model',
        systemPayload: { modelId: 'fake-model', authType: 'openai', baseUrl },
      })}\n`,
    );
    const acp = await startAcp(
      {
        args: ['--setting-sources', 'user'],
        settings: {
          providers: {
            openai: provider('http://127.0.0.1:1/other/v1'),
            'openai-2': provider(baseUrl),
          },
          model: { name: 'openai/fake-model' },
        },
      },
      sandbox,
    );

    await acp.initialize();
    const restored = await acp.connection.loadSession({
      sessionId: id,
      cwd: sandbox.project,
      mcpServers: [],
    });
    expect(restored.models?.currentModelId).toBe('openai-2/fake-model');
  });

  it('uses the default model when a legacy reply id only matches a kernel key', async () => {
    const sandbox = await newSandbox();
    const sessionId = await sandbox.seedLegacySession('text');
    const transcript = path.join(legacyChatsDir(sandbox), `${sessionId}.jsonl`);
    const history = await fs.readFile(transcript, 'utf8');
    await fs.writeFile(
      transcript,
      history.replaceAll('"fake-model"', '"openai/gpt-4o"'),
    );
    const provider = (model: string) => ({
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'test-key',
      model,
    });
    const acp = await startAcp(
      {
        settings: {
          providers: {
            fake: provider('fake-model'),
            openai: provider('gpt-4o'),
          },
        },
      },
      sandbox,
    );

    await acp.initialize();
    const restored = await acp.connection.loadSession({
      sessionId,
      cwd: sandbox.project,
      mcpServers: [],
    });
    expect(restored.models?.currentModelId).toBe('fake/fake-model');
  });

  it('uses the recorded protocol when two providers declare the legacy model', async () => {
    const sandbox = await newSandbox();
    const sessionId = await sandbox.seedLegacySession('text');
    const provider = (protocol: 'openai' | 'anthropic', model: string) => ({
      protocol,
      model,
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'test-key',
    });
    const acp = await startAcp(
      {
        settings: {
          providers: {
            fallback: provider('openai', 'default-model'),
            gateway: provider('openai', 'fake-model'),
            openai: provider('anthropic', 'fake-model'),
          },
          model: { name: 'fallback/default-model' },
        },
      },
      sandbox,
    );

    await acp.initialize();
    const restored = await acp.connection.loadSession({
      sessionId,
      cwd: sandbox.project,
      mcpServers: [],
    });
    expect(restored.models?.currentModelId).toBe('gateway/fake-model');
  });

  it.each(['session/delete', 'deleteSession'])(
    'does not reimport a CLI-converted 0.x session deleted by %s',
    async (method) => {
      const sandbox = await newSandbox();
      const sessionId = await sandbox.seedLegacySession('text');
      const cwd = sandbox.project;
      const legacyFile = path.join(
        legacyChatsDir(sandbox),
        `${sessionId}.jsonl`,
      );
      const original = (await fs.readFile(legacyFile, 'utf8')).replace(
        'FIRST-PROMPT',
        `FIRST-PROMPT ${'x'.repeat(4096)}`,
      );
      await fs.writeFile(legacyFile, original);

      // Startup converts the transcript before ACP opens a session for it.
      const acp = await startAcp({ args: ['--resume', sessionId] }, sandbox);
      await acp.initialize();
      const { sessions } = await acp.connection.listSessions({});
      expect(sessions).toContainEqual(
        expect.objectContaining({ sessionId, cwd: '' }),
      );
      if (method === 'session/delete') {
        await acp.connection.unstable_deleteSession({ sessionId });
      } else {
        expect(
          await acp.connection.extMethod(method, { sessionId, cwd }),
        ).toEqual({
          success: true,
        });
      }

      await expect(
        acp.connection.loadSession({ sessionId, cwd, mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32002 });
      expect(await fs.readFile(legacyFile, 'utf8')).toBe(original);
    },
  );

  it('does not import a deleted 0.x session again in a new ACP connection', async () => {
    const sandbox = await newSandbox();
    const sessionId = await sandbox.seedLegacySession('text');
    const params = { sessionId, cwd: sandbox.project, mcpServers: [] };
    const acp = await startAcp({}, sandbox);
    await acp.initialize();
    await acp.connection.loadSession(params);
    await acp.connection.unstable_deleteSession({ sessionId });

    expect(
      existsSync(path.join(legacyChatsDir(sandbox), `${sessionId}.jsonl`)),
    ).toBe(true);
    const next = await startAcp({}, sandbox);
    await next.initialize();
    await expect(next.connection.loadSession(params)).rejects.toMatchObject({
      code: -32002,
    });
  });
});

describe('W1 core conversation seams and ext methods', () => {
  it('emits _meta.usage, aligns promptId, serves title/context_usage/supported_commands/turn_status, and cancels pending prompts', async () => {
    const promptId = '22222222-2222-4222-8222-222222222222';
    const cancelPromptId = '33333333-3333-4333-8333-333333333333';
    const acp = await startAcp({
      daemonGuard: allow,
      model: [reply('PONG'), { kind: 'hang', text: 'working...' }],
    });
    await acp.initialize(daemonMeta);
    await acp.newSession(ID);

    // 1. promptId -> messageId alignment + _meta.usage + last-user-prompt
    const response = await acp.connection.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: 'PING' }],
      _meta: {
        'qwen-code/invocation': {
          version: 1,
          sessionId: ID,
          promptId,
        },
      },
    });
    expect(response.stopReason).toBe('end_turn');
    expect(response.userMessageId).toBe(promptId);

    const usageFrame = acp.updates.find(({ sessionId, update }) => {
      if (sessionId !== ID || update.sessionUpdate !== 'agent_message_chunk') {
        return false;
      }
      const meta = (update as { _meta?: Record<string, unknown> })._meta;
      return typeof meta?.['usage'] === 'object' && meta['usage'] !== null;
    });
    expect(usageFrame).toBeDefined();
    expect(
      (usageFrame!.update as { _meta?: Record<string, unknown> })._meta,
    ).toMatchObject({
      usage: {
        inputTokens: expect.any(Number),
        outputTokens: expect.any(Number),
      },
      durationMs: expect.any(Number),
    });

    expect(
      acp.notifications.some(
        (n) =>
          n.method === 'qwen/notify/session/last-user-prompt' &&
          n.params['sessionId'] === ID &&
          n.params['v'] === 1,
      ),
    ).toBe(true);

    // 2. turn_status returns settled turn matching promptId
    const turnStatus = await acp.connection.extMethod(
      'qwen/control/session/turn_status',
      { sessionId: ID, promptId },
    );
    expect(turnStatus).toMatchObject({
      v: 1,
      sessionId: ID,
      turnResult: {
        promptId,
        state: 'completed',
        stopReason: 'end_turn',
        promptText: 'PING',
      },
    });

    // 3. session/title sets, persists, and emits title-update
    const titleRes = await acp.connection.extMethod(
      'qwen/control/session/title',
      { sessionId: ID, displayName: 'W1 E2E Title', titleSource: 'manual' },
    );
    expect(titleRes).toEqual({
      sessionId: ID,
      displayName: 'W1 E2E Title',
      titleSource: 'manual',
      persisted: true,
    });
    await vi.waitFor(
      () =>
        expect(
          acp.notifications.some(
            (n) =>
              n.method === 'qwen/notify/session/title-update' &&
              n.params['title'] === 'W1 E2E Title',
          ),
        ).toBe(true),
      WAIT,
    );

    // 4. context_usage returns ServeSessionContextUsageStatus
    const contextUsage = await acp.connection.extMethod(
      'qwen/status/session/context_usage',
      { sessionId: ID, detail: true },
    );
    expect(contextUsage).toMatchObject({
      v: 1,
      sessionId: ID,
      usage: {
        modelName: expect.any(String),
        totalTokens: expect.any(Number),
        contextWindowSize: expect.any(Number),
        breakdown: {
          systemPrompt: expect.any(Number),
          messages: expect.any(Number),
          freeSpace: expect.any(Number),
        },
      },
      formattedText: expect.stringContaining('## Context Usage'),
    });

    // 5. supported_commands returns availableCommands
    const commands = await acp.connection.extMethod(
      'qwen/status/session/supported_commands',
      { sessionId: ID },
    );
    expect(commands).toMatchObject({
      v: 1,
      sessionId: ID,
      availableCommands: expect.arrayContaining([
        expect.objectContaining({ name: 'rename' }),
      ]),
      availableSkills: expect.any(Array),
      workflowsEnabled: false,
      savedWorkflows: [],
    });

    // 5b. W3-B session tasks, task_runtime, and saved_workflow ext methods
    const tasksStatus = await acp.connection.extMethod(
      'qwen/status/session/tasks',
      { sessionId: ID, includeWorkflows: true },
    );
    expect(tasksStatus).toMatchObject({
      v: 1,
      sessionId: ID,
      tasks: [],
      scheduledTasks: [],
    });

    const missingRuntime = await acp.connection.extMethod(
      'qwen/status/session/task_runtime',
      { sessionId: ID, taskId: 'missing-task' },
    );
    expect(missingRuntime).toEqual({
      v: 1,
      sessionId: ID,
      taskId: 'missing-task',
      runtime: null,
    });

    const savedWorkflow = await acp.connection.extMethod(
      'qwen/status/session/saved_workflow',
      { sessionId: ID, name: 'deep-research' },
    );
    expect(savedWorkflow).toMatchObject({
      v: 1,
      sessionId: ID,
      name: 'deep-research',
      workflow: expect.objectContaining({
        name: 'deep-research',
        source: 'extension',
        meta: expect.objectContaining({ name: 'deep-research' }),
      }),
    });

    const unknownWorkflow = await acp.connection.extMethod(
      'qwen/status/session/saved_workflow',
      { sessionId: ID, name: 'does-not-exist' },
    );
    expect(unknownWorkflow).toEqual({
      v: 1,
      sessionId: ID,
      name: 'does-not-exist',
      workflow: null,
    });

    // 6. cancelPendingPrompt returns false when idle, true when cancelling
    expect(
      await acp.connection.extMethod('craft/cancelPendingPrompt', {
        sessionId: ID,
      }),
    ).toEqual({ cancelled: false });

    const hung = acp.connection.prompt({
      sessionId: ID,
      prompt: [{ type: 'text', text: 'WAIT' }],
      _meta: {
        'qwen-code/invocation': {
          version: 1,
          sessionId: ID,
          promptId: cancelPromptId,
        },
      },
    });
    await vi.waitFor(() => expect(acp.model.requests).toHaveLength(2), WAIT);
    expect(
      await acp.connection.extMethod('craft/cancelPendingPrompt', {
        sessionId: ID,
        _meta: { 'qwen.cancelReason': 'user' },
      }),
    ).toEqual({ cancelled: true });
    expect((await hung).stopReason).toBe('cancelled');

    const cancelledStatus = await acp.connection.extMethod(
      'qwen/control/session/turn_status',
      { sessionId: ID, promptId: cancelPromptId },
    );
    expect(cancelledStatus).toMatchObject({
      v: 1,
      sessionId: ID,
      turnResult: {
        promptId: cancelPromptId,
        state: 'cancelled',
        cancelReason: 'user',
      },
    });

    const { daemonToChildRequests, childToDaemonNotifications } =
      conformanceChild.unsupported;
    expect({
      cancelPendingPrompt: daemonToChildRequests?.['craft/cancelPendingPrompt'],
      turnStatus: daemonToChildRequests?.['qwen/control/session/turn_status'],
      lastUserPrompt:
        childToDaemonNotifications?.['qwen/notify/session/last-user-prompt'],
    }).toEqual({
      cancelPendingPrompt: undefined,
      turnStatus: undefined,
      lastUserPrompt: undefined,
    });
  });
});
