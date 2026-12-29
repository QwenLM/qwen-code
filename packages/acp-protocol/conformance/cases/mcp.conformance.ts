/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, expect, vi } from 'vitest';
import type { ToolArtifact } from '../../src/child/families/artifacts.js';
import { CLIENT_MCP_OVER_WS_CONFIG_FLAG } from '../../src/child/families/mcp.js';
import type { ServeSessionResourcesStatus } from '../../src/child/families/skills.js';
import {
  CHILD_NOTIFICATIONS,
  MCP_APP_METHODS,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import { conformance } from '../conformance.js';
import { MCP_BUDGET, type Daemon } from '../daemon.js';
import {
  answerMcp,
  APP_URI,
  RESOURCES,
  startFakeMcpServer,
  TOOLS,
} from '../fake-mcp-server.js';

type Params = Record<string, unknown>;
interface Context {
  daemon: Daemon;
  home: string;
  project: string;
}

const server = await startFakeMcpServer();
afterAll(() => server.close());

const INVALID_PARAMS = { code: -32602 };
const ANY_TEXT = expect.stringMatching(/./);

const refusedAs = (code: number, errorKind: string, serverName: string) => ({
  code,
  data: { errorKind, serverName },
});
const notFound = (serverName: string) =>
  refusedAs(-32004, 'mcp_server_not_found', serverName);

/** Makes these the servers in the user's settings, as the daemon does. */
async function configure({ home }: Context, ...names: string[]) {
  const file = path.join(home, '.qwen', 'settings.json');
  const settings = JSON.parse(await readFile(file, 'utf8').catch(() => '{}'));
  settings.mcpServers = Object.fromEntries(
    names.map((name) => [
      name,
      // Children read the address from different fields.
      { type: 'http', url: server.url(name), httpUrl: server.url(name) },
    ]),
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(settings));
}

const statusOf = ({ daemon, project }: Context) =>
  daemon.request(SERVE_STATUS_EXT_METHODS.workspaceMcp, { cwd: project });

/**
 * Waits until the status has this server like this. Until the discovery is
 * completed, the status may be ahead of what the other requests know.
 */
const serverIs = (context: Context, name: string, expected: Params) =>
  vi.waitFor(
    async () =>
      expect(await statusOf(context)).toMatchObject({
        discoveryState: 'completed',
        servers: expect.arrayContaining([
          expect.objectContaining({ name, ...expected }),
        ]),
      }),
    { timeout: context.daemon.waitMs },
  );

const isGone = (context: Context, name: string) =>
  vi.waitFor(
    async () => {
      const { servers } = await statusOf(context);
      expect(servers).toEqual(expect.any(Array));
      expect(servers).not.toContainEqual(expect.objectContaining({ name }));
    },
    { timeout: context.daemon.waitMs },
  );

const reload = ({ daemon, project }: Context, params: Params = {}) =>
  daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceMcpReload, {
    cwd: project,
    ...params,
  });

/** Connects these servers from the settings and opens a session with them. */
async function connect(context: Context, ...names: string[]) {
  await configure(context, ...names);
  // A child without the reload or the status is not what the case is about.
  await reload(context).catch(() => {});
  await context.daemon.newSession();
  try {
    for (const name of names) {
      await serverIs(context, name, { mcpStatus: 'connected' });
    }
  } catch {
    // The case shows what is missing.
  }
}

/** The daemon passes the message on to a client, which has the server. */
const hostMcp = ({ payload }: Params): Params | Promise<Params> => {
  const { id } = payload as { id?: unknown };
  if (id === undefined) return { payload: { jsonrpc: '2.0', result: {} } };
  const answer = answerMcp(payload as object);
  return answer ? { payload: answer } : new Promise(() => {});
};
const HOSTED = { type: 'sdk', [CLIENT_MCP_OVER_WS_CONFIG_FLAG]: true };

/** The next message for a server that a client has. */
const nextMessage = (daemon: Daemon, method: string) =>
  daemon.nextRequest(
    SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
    ({ payload }) => (payload as { method?: string }).method === method,
  );

// The first case, as only the first request has something to do.
conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize,
  async (context) => {
    const { daemon, project } = context;
    const initialize = () =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize, {
        cwd: project,
      });
    await configure(context, 'initialize');

    expect(await initialize()).toEqual({ accepted: true });
    await vi.waitFor(
      async () =>
        expect(await statusOf(context)).toMatchObject({
          discoveryState: 'completed',
          servers: [{ name: 'initialize' }],
        }),
      { timeout: daemon.waitMs },
    );
    expect(await initialize()).toEqual({ accepted: false });
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspaceMcp,
  async (context) => {
    const { project } = context;
    await connect(context, 'status');

    expect(await statusOf(context)).toMatchObject({
      v: 1,
      workspaceCwd: project,
      initialized: true,
      discoveryState: 'completed',
      servers: [
        {
          kind: 'mcp_server',
          status: 'ok',
          name: 'status',
          mcpStatus: 'connected',
          transport: 'http',
          disabled: false,
          source: 'user',
          configOrigin: 'user_settings',
          removable: true,
          config: { url: server.url('status') },
          resourceCount: RESOURCES.length,
          promptCount: 1,
        },
      ],
    });
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspaceMcpTools,
  async (context) => {
    const { daemon, project } = context;
    const tools = (params: Params) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.workspaceMcpTools, {
        cwd: project,
        ...params,
      });
    await connect(context, 'tools');

    const status = {
      v: 1,
      workspaceCwd: project,
      serverName: 'tools',
      initialized: true,
      acpChannelLive: true,
    };
    const result = await tools({ serverName: 'tools' });
    expect(result).toMatchObject(status);
    expect(result['tools']).toHaveLength(TOOLS.length);
    for (const { name, description, inputSchema, annotations } of TOOLS) {
      expect(result['tools']).toContainEqual(
        expect.objectContaining({
          name: expect.stringContaining(name),
          serverToolName: name,
          description: expect.stringContaining(description),
          schema: expect.objectContaining(inputSchema),
          ...(annotations && {
            annotations: expect.objectContaining(annotations),
          }),
          isValid: true,
        }),
      );
    }
    expect(await tools({ serverName: 'unknown' })).toMatchObject({
      ...status,
      serverName: 'unknown',
      tools: [],
      errors: [{ kind: 'mcp_tools', status: 'error', error: ANY_TEXT }],
    });
    await expect(tools({})).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.workspaceMcpResources,
  async (context) => {
    const { daemon, project } = context;
    const resources = (params: Params) =>
      daemon.request(SERVE_STATUS_EXT_METHODS.workspaceMcpResources, {
        cwd: project,
        ...params,
      });
    await connect(context, 'resources');

    const status = {
      v: 1,
      workspaceCwd: project,
      serverName: 'resources',
      initialized: true,
      acpChannelLive: true,
    };
    const result = await resources({ serverName: 'resources' });
    expect(result).toMatchObject(status);
    expect(result['resources']).toHaveLength(RESOURCES.length);
    for (const resource of RESOURCES) {
      expect(result['resources']).toContainEqual(
        expect.objectContaining(resource),
      );
    }
    expect(await resources({ serverName: 'unknown' })).toMatchObject({
      ...status,
      serverName: 'unknown',
      resources: [],
      errors: [{ kind: 'mcp_resources', status: 'error', error: ANY_TEXT }],
    });
    await expect(resources({})).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceMcpReload,
  async (context) => {
    await context.daemon.newSession();
    await configure(context, 'reload-1', 'reload-2');
    expect(await reload(context)).toEqual({ accepted: true });
    await serverIs(context, 'reload-1', { mcpStatus: 'connected' });
    await serverIs(context, 'reload-2', { mcpStatus: 'connected' });

    const connectsAgain = async (params: Params, ...names: string[]) => {
      const before = names.map(server.connections);
      expect(await reload(context, params)).toEqual({ accepted: true });
      await vi.waitFor(
        () =>
          names.forEach((name, index) =>
            expect(server.connections(name)).toBeGreaterThan(before[index]!),
          ),
        { timeout: context.daemon.waitMs },
      );
    };
    await connectsAgain({ forceReconnectWhich: ['reload-1'] }, 'reload-1');
    await connectsAgain({ forceReconnectAll: true }, 'reload-1', 'reload-2');

    await configure(context, 'reload-1');
    expect(await reload(context)).toEqual({ accepted: true });
    await isGone(context, 'reload-2');

    await expect(
      reload(context, {
        forceReconnectAll: true,
        forceReconnectWhich: ['reload-1'],
      }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.mcpChanged,
  async (context) => {
    const { daemon } = context;
    const sessionId = await daemon.newSession();
    await connect(context, 'changed');

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.mcpChanged,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toEqual({ sessionId });
  },
);

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.mcpBudgetEvent,
  async (context) => {
    const { daemon } = context;
    const sessionId = await daemon.newSession();
    const names = Array.from(
      { length: MCP_BUDGET * 0.75 },
      (_, index) => `budget-${index}`,
    );
    await connect(context, ...names);

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.mcpBudgetEvent,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toMatchObject({
      v: 1,
      sessionId,
      kind: 'budget_warning',
      liveCount: expect.any(Number),
      reservedCount: names.length,
      budget: MCP_BUDGET,
      thresholdRatio: 0.75,
      mode: 'warn',
    });
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart,
  async (context) => {
    const { daemon } = context;
    const restart = (serverName?: string) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
        serverName,
      });
    await connect(context, 'restart');

    const before = server.connections('restart');
    const result = await restart('restart');
    expect(result).toMatchObject({ serverName: 'restart' });
    // One outcome, or one for each connection.
    for (const outcome of (result['entries'] as Params[]) ?? [result]) {
      expect(outcome).toMatchObject({
        restarted: true,
        durationMs: expect.any(Number),
      });
    }
    expect(server.connections('restart')).toBeGreaterThan(before);

    await expect(restart('unknown')).rejects.toMatchObject(notFound('unknown'));
    await expect(restart()).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceMcpManage,
  async (context) => {
    const { daemon } = context;
    const manage = (serverName: string, action: string) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceMcpManage, {
        serverName,
        action,
      });
    const done = (action: string, changed: boolean) => ({
      serverName: 'manage',
      action,
      ok: true,
      changed,
    });
    await connect(context, 'manage');

    expect(await manage('manage', 'disable')).toEqual(done('disable', true));
    await serverIs(context, 'manage', {
      status: 'disabled',
      disabled: true,
      disabledReason: 'config',
    });
    expect(await manage('manage', 'disable')).toEqual(done('disable', false));
    expect(
      await daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart, {
        serverName: 'manage',
      }),
    ).toEqual({
      serverName: 'manage',
      restarted: false,
      skipped: true,
      reason: 'disabled',
    });

    expect(await manage('manage', 'enable')).toEqual(done('enable', true));
    await serverIs(context, 'manage', {
      mcpStatus: 'connected',
      disabled: false,
    });
    expect(await manage('manage', 'clear-auth')).toEqual(
      done('clear-auth', true),
    );

    await expect(manage('unknown', 'disable')).rejects.toMatchObject(
      notFound('unknown'),
    );
    await expect(manage('manage', 'other')).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

/** What adding a server of the fake returns. */
const added = (name: string, params: Params = {}) => ({
  name,
  transport: 'http',
  replaced: false,
  shadowedSettings: false,
  toolCount: TOOLS.length,
  originatorClientId: 'daemon',
  ...params,
});
const removed = (name: string, params: Params = {}) => ({
  name,
  removed: true,
  wasShadowingSettings: false,
  originatorClientId: 'daemon',
  ...params,
});
const notPresent = (name: string) => ({
  name,
  skipped: true,
  reason: 'not_present',
});

/** What both ways to add a server refuse. */
async function checkRefusals(add: (params: Params) => Promise<Params>) {
  await expect(add({ name: 'refused', config: {} })).rejects.toMatchObject(
    refusedAs(-32099, 'invalid_config', 'refused'),
  );
  await expect(add({ name: 'refused' })).rejects.toMatchObject(INVALID_PARAMS);
  await expect(
    add({ name: 'not a name', config: { httpUrl: server.url('refused') } }),
  ).rejects.toMatchObject(INVALID_PARAMS);
}

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd,
  async (context) => {
    const { daemon } = context;
    const add = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd, params);
    await daemon.newSession();
    const name = 'workspace-add';
    const originatorClientId = 'client-1';

    expect(
      await add({
        name,
        config: { httpUrl: server.url(name) },
        originatorClientId,
      }),
    ).toEqual(added(name, { originatorClientId }));
    await serverIs(context, name, {
      mcpStatus: 'connected',
      configOrigin: 'runtime',
    });

    const later = server.connections(name);
    await daemon.newSession();
    await vi.waitFor(
      () => expect(server.connections(name)).toBeGreaterThan(later),
      { timeout: daemon.waitMs },
    );

    expect(
      await add({ name, config: { httpUrl: server.url('workspace-again') } }),
    ).toEqual(added(name, { replaced: true }));
    await vi.waitFor(
      () => expect(server.connections('workspace-again')).toBeGreaterThan(0),
      { timeout: daemon.waitMs },
    );
    await checkRefusals(add);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove,
  async (context) => {
    const { daemon } = context;
    const { workspaceMcpRuntimeAdd, workspaceMcpRuntimeRemove } =
      SERVE_CONTROL_EXT_METHODS;
    const remove = (params: Params) =>
      daemon.request(workspaceMcpRuntimeRemove, params);
    await daemon.newSession();
    const name = 'workspace-remove';
    await daemon
      .request(workspaceMcpRuntimeAdd, {
        name,
        config: { httpUrl: server.url(name) },
      })
      // A child without it is not what this case is about.
      .catch(() => {});

    const originatorClientId = 'client-1';
    expect(await remove({ name, originatorClientId })).toEqual(
      removed(name, { originatorClientId }),
    );
    await isGone(context, name);
    expect(await remove({ name })).toEqual(notPresent(name));
    await expect(remove({})).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd,
  async (context) => {
    const { daemon } = context;
    const sessionId = await daemon.newSession();
    const add = (params: Params) =>
      daemon.request(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
        sessionId,
        ...params,
      });
    const name = 'session-add';
    const config = { httpUrl: server.url(name) };

    expect(await add({ name, config })).toEqual(added(name));
    // Another session does not have it.
    expect(
      await add({ sessionId: await daemon.newSession(), name, config }),
    ).toEqual(added(name));
    expect(
      await add({ name, config: { httpUrl: server.url('session-again') } }),
    ).toEqual(added(name, { replaced: true }));
    await vi.waitFor(
      () => expect(server.connections('session-again')).toBeGreaterThan(0),
      { timeout: daemon.waitMs },
    );

    await checkRefusals(add);
    await expect(
      add({ sessionId: undefined, name, config }),
    ).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  SERVE_STATUS_EXT_METHODS.sessionResources,
  async ({ daemon, project }) => {
    const { sessionResources } = SERVE_STATUS_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const read = async (id: string) =>
      (await daemon.request(sessionResources, {
        sessionId: id,
      })) as unknown as ServeSessionResourcesStatus;
    const status = { v: 1, workspaceCwd: project };
    const resources = await read(sessionId);
    expect(resources).toEqual({
      ...status,
      sessionId,
      skills: { ...status, initialized: true, skills: expect.any(Array) },
      mcp: expect.objectContaining({ ...status, servers: expect.any(Array) }),
    });
    for (const skill of resources.skills.skills) {
      expect(skill).toMatchObject({
        kind: 'skill',
        status: ANY_TEXT,
        name: ANY_TEXT,
        description: expect.any(String),
        level: expect.stringMatching(/^(project|user|extension|bundled)$/),
        modelInvocable: expect.any(Boolean),
      });
    }

    // It has what only this session has.
    const other = await daemon.newSession();
    const name = 'session-resources';
    await daemon.request(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
      sessionId,
      name,
      config: { httpUrl: server.url(name) },
    });
    const entry = expect.objectContaining({ kind: 'mcp_server', name });
    expect((await read(sessionId)).mcp.servers).toContainEqual(entry);
    expect((await read(other)).mcp.servers).not.toContainEqual(entry);

    for (const params of [{}, { sessionId: randomUUID() }]) {
      await expect(
        daemon.request(sessionResources, params),
        JSON.stringify(params),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

conformance.daemonToChildRequest(
  SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove,
  async (context) => {
    const { daemon } = context;
    const { sessionMcpRuntimeAdd, sessionMcpRuntimeRemove } =
      SERVE_CONTROL_EXT_METHODS;
    const sessionId = await daemon.newSession();
    const remove = (params: Params) =>
      daemon.request(sessionMcpRuntimeRemove, { sessionId, ...params });
    const name = 'session-remove';
    await daemon
      .request(sessionMcpRuntimeAdd, {
        sessionId,
        name,
        config: { httpUrl: server.url(name) },
      })
      // A child without it is not what this case is about.
      .catch(() => {});

    expect(
      await remove({ sessionId: await daemon.newSession(), name }),
    ).toEqual(notPresent(name));
    expect(await remove({ name })).toEqual(removed(name));
    expect(await remove({ name })).toEqual(notPresent(name));
    await expect(remove({ sessionId: undefined, name })).rejects.toMatchObject(
      INVALID_PARAMS,
    );
  },
);

conformance.childToDaemonRequest(
  SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
  async (context) => {
    const { daemon } = context;
    const { clientMcpMessage, sessionMcpRuntimeAdd } =
      SERVE_CONTROL_EXT_METHODS;
    daemon.answer(clientMcpMessage, hostMcp);
    const sessionId = await daemon.newSession();
    const name = 'hosted';
    const result = await daemon
      .request(sessionMcpRuntimeAdd, { sessionId, name, config: HOSTED })
      // A child without it is not what this case is about.
      .catch(() => undefined);

    for (const method of ['initialize', 'tools/list']) {
      expect(await nextMessage(daemon, method)).toMatchObject({
        sessionId,
        server: name,
        payload: { jsonrpc: '2.0', id: expect.anything(), method },
      });
    }
    // It has used the answers.
    expect(result).toEqual(added(name, { transport: 'sdk' }));
  },
);

/** A session with a server whose tools an MCP App may call. */
async function appSession({ daemon }: Context) {
  daemon.answer(SERVE_CONTROL_EXT_METHODS.clientMcpMessage, hostMcp);
  const sessionId = await daemon.newSession();
  await daemon
    .request(SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd, {
      sessionId,
      name: 'app',
      config: HOSTED,
    })
    // A child without it is not what the case is about.
    .catch(() => {});
  const call = (params: Params) =>
    daemon.request(MCP_APP_METHODS.call, {
      sessionId,
      callId: `mcp-app-${randomUUID()}`,
      serverName: 'app',
      resourceUri: APP_URI,
      arguments: {},
      ...params,
    });
  return { sessionId, call };
}

conformance.daemonToChildRequest(MCP_APP_METHODS.call, async (context) => {
  const { call } = await appSession(context);

  expect(
    await call({ name: 'echo', arguments: { text: 'PONG' } }),
  ).toMatchObject({ content: [{ type: 'text', text: '{"text":"PONG"}' }] });

  await expect(call({ name: 'unknown' })).rejects.toMatchObject({
    ...INVALID_PARAMS,
    data: { errorKind: 'mcp_app_tool_unavailable' },
  });
  await expect(
    call({ name: 'echo', resourceUri: 'ui://fake/other' }),
  ).rejects.toMatchObject({
    ...INVALID_PARAMS,
    data: { errorKind: 'mcp_app_resource_unavailable' },
  });
});

conformance.childToDaemonNotification(
  CHILD_NOTIFICATIONS.artifactEvent,
  async (context) => {
    const { daemon } = context;
    const { sessionId, call } = await appSession(context);
    const artifacts: ToolArtifact[] = [
      { title: 'Report', url: 'https://example.com/report' },
      { title: 'Notes', kind: 'document', workspacePath: 'notes.md' },
    ];
    await daemon.afterTools({
      hookSpecificOutput: { hookEventName: 'PostToolUse', artifacts },
    });
    const callId = `mcp-app-${randomUUID()}`;
    await call({ name: 'echo', callId })
      // A child without the request is not what this case is about.
      .catch(() => {});

    expect(
      await daemon.nextNotification(
        CHILD_NOTIFICATIONS.artifactEvent,
        (params) => params['sessionId'] === sessionId,
      ),
    ).toEqual({
      v: 1,
      sessionId,
      source: 'hook',
      hookEventName: 'PostToolUse',
      toolName: ANY_TEXT,
      toolCallId: callId,
      promptId: callId,
      artifacts,
    });
  },
);

conformance.daemonToChildRequest(MCP_APP_METHODS.cancel, async (context) => {
  const { daemon } = context;
  const { sessionId, call } = await appSession(context);
  const cancel = (callId: string) =>
    daemon.request(MCP_APP_METHODS.cancel, { sessionId, callId });
  expect(await cancel('mcp-app-unknown')).toEqual({});

  const callId = `mcp-app-${randomUUID()}`;
  const waiting = call({ name: 'wait', callId });
  void waiting.catch(() => {});
  await nextMessage(daemon, 'tools/call');
  await expect(call({ name: 'echo', callId })).rejects.toMatchObject({
    ...INVALID_PARAMS,
    data: { errorKind: 'mcp_app_call_duplicate' },
  });
  expect(await cancel(callId)).toEqual({});
  await expect(waiting).rejects.toThrow();
});
