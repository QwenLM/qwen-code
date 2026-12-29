/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { managedExtensionRecordKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import {
  MANAGED_CHILD_LIMITS,
  decodeChildLaunchEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedHookDescriptor } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedHookSession } from './hosted-hook-session.js';
import type { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HostedWorkspaceToolTurn,
  HOSTED_AGENT_TOOL,
  HOSTED_AGENT_WORKTREE_TOOL,
  HOSTED_AGENT_SNAPSHOT_TOOL,
  HOSTED_CHILD_MOUNT_REFUSALS,
  HOSTED_TEAM_AGENT_TOOL,
  HOSTED_TEAM_AGENT_WORKTREE_TOOL,
  HOSTED_TEAM_AGENT_SNAPSHOT_TOOL,
} from './hosted-workspace-tool-turn.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedSkillCatalog } from './hosted-skill-catalog.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import {
  enableManagedExecutionDiagnostics,
  parseManagedExecutionEvidence,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-execution-diagnostics.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import {
  hostedShellLaneAttachesChildAgents,
  type HostedWorkspaceToolProfile,
} from './hosted-workspace-profiles.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';

// H4b: the kind gate admits `child_agent` for real, so this suite runs
// without an enablement mock. The Broker is mocked as in the sibling
// suite: the agent path never dispatches through it, but the turn's
// constructor warms it.
const broker = vi.hoisted(() => ({
  capabilityDigest: '',
  sharedLocalRuntime: false,
  recordChildDispatch: vi.fn(),
  fileHistory: vi.fn(),
  warm: vi.fn().mockResolvedValue(undefined),
  acquire: vi.fn().mockResolvedValue(undefined),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  registerPublisher: vi.fn().mockResolvedValue('1'),
  acknowledge: vi.fn().mockResolvedValue(undefined),
  hookControl: vi.fn(),
  authorizeLifecycle: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt';
    get capabilityDigest() {
      return broker.capabilityDigest;
    }
    get externalPackageProcessRuntime() {
      return (
        this.capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
      );
    }
    get sharedLocalRuntime() {
      return broker.sharedLocalRuntime;
    }
    recordChildDispatch = broker.recordChildDispatch;
    acquired = false;
    runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    fileHistory = broker.fileHistory;
    warm = broker.warm;
    acquire = async (...args: Parameters<typeof broker.acquire>) => {
      await broker.acquire(...args);
      this.acquired = true;
    };
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = async (...args: Parameters<typeof broker.release>) => {
      await broker.release(...args);
      this.acquired = false;
    };
    registerPublisher = broker.registerPublisher;
    acknowledge = broker.acknowledge;
    hookControl = broker.hookControl;
    authorizeLifecycle = broker.authorizeLifecycle;
  },
}));

let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;
let sessionKey: { tenantId: string; workspaceId: string; sessionId: string };
let consumption: string[];
let childWaits: string[];

const messageFitsInline = vi.fn<
  ConstructorParameters<typeof HostedWorkspaceToolTurn>[5]
>(() => true);

function call(
  args: Record<string, unknown>,
  callId = 'call-1',
): ToolCallRequestInfo {
  return {
    name: 'agent',
    callId,
    args,
    isClientInitiated: false,
    prompt_id: 'prompt',
  } as ToolCallRequestInfo;
}

function createTurn(
  depth = 0,
  hookEvents?: string[],
  promptName = 'prompt',
  hooksMountHeld = false,
  childWorkspaces = false,
  attachChildAgents = true,
  hooksSession?: HostedHookSession,
  profile: HostedWorkspaceToolProfile = 'hosted-workspace-team-lead/1',
  childSnapshots = false,
  publicChildren = false,
  launchEnabled: () => boolean = () => true,
  extensionExtras: Pick<
    NonNullable<ConstructorParameters<typeof HostedWorkspaceToolTurn>[9]>,
    | 'extensionAgents'
    | 'extensionConfig'
    | 'mcp'
    | 'hooks'
    | 'skills'
    | 'clientFiles'
    | 'processChildMember'
  > = {},
  externalPackageChildren = false,
): HostedWorkspaceToolTurn {
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    promptName,
    async (type, messageParts, model, identity, diagnostics) => {
      const uuid = identity?.uuid ?? randomUUID();
      await session.sink.write(
        {
          uuid,
          parentUuid: null,
          sessionId: sessionKey.sessionId,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: promptName,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
      return uuid;
    },
    messageFitsInline,
    undefined,
    {
      resources: session.resources,
      assertWritable: async () => undefined,
    },
    undefined,
    {
      profile,
      ...(attachChildAgents
        ? {
            childAgents: {
              funnel: children,
              publicChildren,
              externalPackageChildren,
              launchEnabled,
              snapshot: async (
                sourcePromptId,
                modelId,
                modelRoute,
                extensionAgent,
              ) => ({
                version: extensionAgent ? 2 : 1,
                sourcePromptId,
                modelId,
                modelRoute,
                approvalMode: 'auto-edit',
                approvalRevision: 2,
                modelRevision: 1,
                skillsRef: null,
                ...(extensionAgent ? { extensionAgent } : {}),
              }),
              depth,
              childWorkspaces,
              childSnapshots,
              queueConsumption: (childRunId) => consumption.push(childRunId),
              childWait: () => {
                childWaits.push('start');
                return () => childWaits.push('end');
              },
            },
          }
        : {}),
      ...(hookEvents
        ? {
            hooks: {
              broker: new (HostedWorkspaceBroker as unknown as new (
                ...args: unknown[]
              ) => HostedWorkspaceBroker)(
                { baseUrl: 'http://127.0.0.1:1', token: 'test' },
                sessionKey,
                'hook-owner',
              ),
              mountHeld: hooksMountHeld,
              ensureReady: () => Promise.resolve(),
              acquire: () => Promise.resolve(),
              refresh: () => Promise.resolve(),
              tools: () => [],
              toolInput: () => undefined,
              fire: (eventName: string) => {
                hookEvents.push(eventName);
                return Promise.resolve([]);
              },
              close: () => Promise.resolve(),
            } as unknown as import('./hosted-hook-session.js').HostedHookSession,
          }
        : {}),
      ...(hooksSession ? { hooks: hooksSession } : {}),
      ...extensionExtras,
    },
  );
}

async function executeAgent(
  turn: HostedWorkspaceToolTurn,
  agentCall: ToolCallRequestInfo,
  signal = new AbortController().signal,
): Promise<Part[]> {
  return turn.execute(
    [agentCall],
    [
      {
        functionCall: {
          id: agentCall.callId,
          name: 'agent',
          args: agentCall.args,
        },
      },
    ],
    'model',
    signal,
  );
}

function cancelWhenChildWaits(abort: AbortController): void {
  // Acceptance polling starts only after child admission has committed.
  const readAcceptance = children.acceptance.bind(children);
  vi.spyOn(children, 'acceptance').mockImplementationOnce((childRunId) => {
    const acceptance = readAcceptance(childRunId);
    abort.abort();
    return acceptance;
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  broker.capabilityDigest = '';
  broker.sharedLocalRuntime = false;
  for (const method of [
    broker.warm,
    broker.acquire,
    broker.cancel,
    broker.release,
    broker.acknowledge,
    broker.authorizeLifecycle,
  ])
    method.mockResolvedValue(undefined);
  broker.registerPublisher.mockResolvedValue('1');
  messageFitsInline.mockReturnValue(true);
  root = await mkdtemp(path.join(tmpdir(), 'hosted-agent-turn-'));
  sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const definitionRef = await resources.publish(
    'managed-definition',
    Buffer.from('{}'),
  );
  const rootSnapshotRef = await resources.publish(
    'managed-root',
    Buffer.from('{}'),
  );
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: { definitionRef, rootSnapshotRef, createdBy: 'test' },
  });
  children = new HostedChildAgentSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
  );
  // A live turn always holds the harness's before_model checkpoint from
  // its start; commit it here so the tool arms meet the same durable
  // basis the real driver provides.
  await createManagedHarnessHandle(session).ensureCheckpoint();
  consumption = [];
  childWaits = [];
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

it.each(['local-process', 'external-workspace'])(
  'records the admitted text-only child prompt without claiming a %s mount',
  async (provider) => {
    const external = provider === 'external-workspace';
    broker.sharedLocalRuntime = !external;
    broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
    const turn = createTurn(
      1,
      undefined,
      'prompt',
      false,
      false,
      true,
      undefined,
      'hosted-workspace-shell/1',
      false,
      false,
      undefined,
      { processChildMember: external },
    );
    await turn.declarations(new AbortController().signal);
    await turn.finish();
    expect(broker.recordChildDispatch).toHaveBeenCalledWith('prompt');
    expect(broker.acquire).not.toHaveBeenCalled();
  },
);

it('refuses inference when the child dispatch generation is unacknowledged', async () => {
  broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
  broker.recordChildDispatch.mockRejectedValueOnce(
    new Error('selected generation moved'),
  );
  const turn = createTurn(
    1,
    undefined,
    'prompt',
    false,
    false,
    true,
    undefined,
    'hosted-workspace-shell/1',
    false,
    false,
    undefined,
    { processChildMember: true },
  );
  await expect(
    turn.declarations(new AbortController().signal),
  ).rejects.toThrow();
  await expect(turn.finish()).rejects.toThrow();
  expect(broker.recordChildDispatch).toHaveBeenCalledTimes(1);
});

it('launches only a named, model-bound package agent on an admitted external workspace', async () => {
  const pin = {
    extensionId: 'review',
    packageRevision: 1,
    packageDigest: 'a'.repeat(64),
  };
  const descriptor = {
    configRevision: 1,
    bundleRef: await session.resources.publish(
      'managed-extension-config-bundle',
      Buffer.from('{}'),
    ),
    pin,
    contributionsRef: await session.resources.publish(
      'managed-extension-contributions',
      Buffer.from('{}'),
    ),
    agentName: 'review:auditor',
    toolNames: [],
  };
  const alias = `mcp_${'1'.repeat(32)}`;
  const grant = {
    serverName: 'demo',
    operationName: 'echo',
    configurationId: 'active-config',
    definitionDigest: 'c'.repeat(64),
    inputSchemaDigest: 'd'.repeat(64),
    catalogRef: await session.resources.publish(
      'managed-mcp-catalog',
      Buffer.from('{}'),
    ),
  };
  const mcp = {
    broker: new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      sessionKey,
      'parent-mcp',
    ),
    ensureReady: async () => undefined,
    refresh: async () => undefined,
    tools: () => [{ name: alias }],
    toolInput: () => undefined,
    packageTool: vi.fn(() => ({ alias, grant })),
  };
  const agent = {
    name: descriptor.agentName,
    descriptor,
    model: 'model',
    tools: [
      'read_file',
      'run_shell_command',
      'mcp__demo__echo',
      'mcp__demo__erase',
      'mcp__other__echo',
    ],
    disallowedTools: ['run_shell_command', 'mcp__demo__erase'],
    mcpServers: [
      { serverName: 'demo', definitionDigest: grant.definitionDigest },
    ],
  };
  const turn = createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    true,
    undefined,
    'hosted-workspace-shell/1',
    false,
    true,
    () => true,
    {
      extensionAgents: [agent],
      extensionConfig: {
        revision: 1,
        packages: [{ pin, assetRoot: 'extension://review/' }],
      },
      mcp: mcp as unknown as HostedMcpSession,
    },
    true,
  );
  const signal = new AbortController().signal;
  expect(
    (await turn.declarations(signal)).map((tool) => tool.name),
  ).not.toContain('agent');
  broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
  expect(
    (await turn.declarations(signal)).find((tool) => tool.name === 'agent')
      ?.parametersJsonSchema,
  ).toMatchObject({
    required: ['description', 'prompt', 'subagent_type'],
    properties: { subagent_type: { enum: ['review:auditor'] } },
  });
  const task = { description: 'audit', prompt: 'review' };
  const named = { ...task, subagent_type: descriptor.agentName };
  const route = {
    authType: 'openai',
    endpointDigest: 'a'.repeat(64),
    providerPin: 'b'.repeat(64),
  };
  const resolver = vi.fn();
  turn.setChildModelResolver(resolver);
  turn.setChildModelRoute('other', route);
  expect(
    JSON.stringify(await executeAgent(turn, call(task, 'anonymous'))),
  ).toContain('named extension agent');
  expect(
    JSON.stringify(await executeAgent(turn, call(named, 'model-mismatch'))),
  ).toContain('active parent model');
  expect(children.launchedChildRunsOf(sessionKey.sessionId)).toEqual([]);
  agent.model = 'inherit';
  turn.setChildModelRoute('model', route);
  await executeAgent(turn, call(named, 'matched'));
  expect(await children.publicLaunchSnapshot('prompt:matched')).toMatchObject({
    version: 2,
    modelId: 'model',
    modelRoute: route,
    extensionAgent: {
      ...descriptor,
      toolNames: ['read_file'],
      mcpGrants: [grant],
    },
  });
  expect(mcp.packageTool.mock.calls).toEqual([
    ['review', 'demo', 'echo', grant.definitionDigest],
  ]);
  expect(resolver).not.toHaveBeenCalled();
});

it('declares ordinary public child tools without waiting for runtime warmup, while external package children await warmup', async () => {
  broker.warm.mockReturnValueOnce(new Promise(() => {}));
  const ordinaryPublic = createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    true,
    undefined,
    'hosted-workspace-shell/1',
    false,
    true,
    () => true,
  );
  const ordinaryNames = (
    await ordinaryPublic.declarations(new AbortController().signal)
  ).map((tool) => tool.name);
  expect(ordinaryNames).toContain('agent');

  let resolveWarmGate!: () => void;
  const warmGate = {
    promise: new Promise<void>((resolve) => {
      resolveWarmGate = resolve;
    }),
    resolve: () => resolveWarmGate(),
  };
  broker.warm.mockReturnValueOnce(warmGate.promise);
  const externalPublic = createTurn(
    0,
    undefined,
    'prompt-ext',
    false,
    false,
    true,
    undefined,
    'hosted-workspace-shell/1',
    false,
    true,
    () => true,
    {
      extensionAgents: [
        {
          name: 'review:auditor',
          descriptor: {
            configRevision: 1,
            bundleRef: await session.resources.publish(
              'managed-extension-config-bundle',
              Buffer.from('{}'),
            ),
            pin: {
              extensionId: 'review',
              packageRevision: 1,
              packageDigest: 'a'.repeat(64),
            },
            contributionsRef: await session.resources.publish(
              'managed-extension-contributions',
              Buffer.from('{}'),
            ),
            agentName: 'review:auditor',
            toolNames: [],
          },
        },
      ],
    },
    true,
  );
  let settled = false;
  const pending = externalPublic
    .declarations(new AbortController().signal)
    .then((tools) => {
      settled = true;
      return tools;
    });
  await Promise.resolve();
  expect(settled).toBe(false);
  broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
  warmGate.resolve();
  expect((await pending).map((tool) => tool.name)).toContain('agent');
});

it('advertises child agents only on a shell lane that public admission has not suppressed', () => {
  expect(hostedShellLaneAttachesChildAgents(true, false)).toBe(true);
  expect(hostedShellLaneAttachesChildAgents(true, true)).toBe(false);
  expect(hostedShellLaneAttachesChildAgents(false, false)).toBe(false);
});

it('hides the agent tool when public shell admission attaches no child orchestrator', async () => {
  const tools = await createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    false,
    undefined,
    'hosted-workspace-shell/1',
  ).declarations(new AbortController().signal);
  expect(tools.some((tool) => tool.name === 'agent')).toBe(false);
});

it('public scope exposes only agent orchestration and rechecks the live deployment gate', async () => {
  let enabled = true;
  const turn = createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    true,
    undefined,
    'hosted-workspace-shell/1',
    false,
    true,
    () => enabled,
  );
  turn.setChildModelRoute('model', {
    authType: 'openai',
    endpointDigest: 'a'.repeat(64),
    providerPin: 'b'.repeat(64),
  });
  const names = (await turn.declarations(new AbortController().signal)).map(
    (tool) => tool.name,
  );
  expect(names).toContain('agent');
  for (const name of [
    'workflow',
    'send_message',
    'team_create',
    'task_create',
    'request_shutdown',
  ])
    expect(names).not.toContain(name);
  const isolated = await executeAgent(
    turn,
    call({ description: 'audit', prompt: 'review', isolation: 'worktree' }),
  );
  expect(JSON.stringify(isolated)).toContain('isolation');
  expect(children.launchedChildRunsOf(sessionKey.sessionId)).toEqual([]);
  enabled = false;
  const refused = await executeAgent(
    turn,
    call({ description: 'audit', prompt: 'review' }, 'call-disabled'),
  );
  expect(JSON.stringify(refused)).toContain('error');
  expect(children.launchedChildRunsOf(sessionKey.sessionId)).toEqual([]);
});

it('declares the agent tool at the root and hides it from a child Session', async () => {
  const rootTurn = createTurn(0);
  const rootTools = await rootTurn.declarations(new AbortController().signal);
  expect(rootTools.some((tool) => tool.name === 'agent')).toBe(true);
  expect(HOSTED_AGENT_TOOL.parametersJsonSchema).toMatchObject({
    required: ['description', 'prompt'],
    additionalProperties: false,
  });
  const childTurn = createTurn(1);
  const childTools = await childTurn.declarations(new AbortController().signal);
  expect(childTools.some((tool) => tool.name === 'agent')).toBe(false);
});

// #13753 I2: `isolation` exists for the model only on a host that serves
// child Workspaces; elsewhere the declaration is H4b's, byte for byte.
it('declares isolation only on a host that serves child Workspaces', async () => {
  const signal = new AbortController().signal;
  const plain = (await createTurn().declarations(signal)).find(
    (tool) => tool.name === 'agent',
  );
  expect(plain).toBe(HOSTED_AGENT_TOOL);
  expect(
    (HOSTED_AGENT_TOOL.parametersJsonSchema as Record<string, unknown>)[
      'properties'
    ],
  ).not.toHaveProperty('isolation');
  const isolated = (
    await createTurn(0, undefined, 'prompt', false, true).declarations(signal)
  ).find((tool) => tool.name === 'agent');
  expect(isolated).toBe(HOSTED_AGENT_WORKTREE_TOOL);
  expect(HOSTED_AGENT_WORKTREE_TOOL.parametersJsonSchema).toMatchObject({
    required: ['description', 'prompt'],
    additionalProperties: false,
    properties: {
      description: { type: 'string' },
      prompt: { type: 'string' },
      run_in_background: { type: 'boolean' },
      isolation: { type: 'string', enum: ['worktree'] },
    },
  });
});

// The team variant (H4e-b1) composes the same way: both arguments, and a
// description that no longer calls isolated workspaces unavailable.
it('composes isolation onto the plain and the team agent declarations', () => {
  const unavailable = 'isolated workspaces are unavailable';
  expect(HOSTED_AGENT_TOOL.description).toContain(unavailable);
  expect(HOSTED_TEAM_AGENT_TOOL.description).toContain(unavailable);
  for (const [tool, base] of [
    [HOSTED_AGENT_WORKTREE_TOOL, HOSTED_AGENT_TOOL],
    [HOSTED_TEAM_AGENT_WORKTREE_TOOL, HOSTED_TEAM_AGENT_TOOL],
  ] as const) {
    expect(tool.description).not.toContain(unavailable);
    expect(tool.description).toContain('With isolation "worktree"');
    const properties = (
      tool.parametersJsonSchema as { properties: Record<string, unknown> }
    ).properties;
    expect(Object.keys(properties)).toEqual([
      ...Object.keys(
        (base.parametersJsonSchema as { properties: Record<string, unknown> })
          .properties,
      ),
      'isolation',
    ]);
  }
  expect(HOSTED_TEAM_AGENT_WORKTREE_TOOL.description).toContain('With name');
  expect(
    (
      HOSTED_TEAM_AGENT_WORKTREE_TOOL.parametersJsonSchema as {
        properties: Record<string, unknown>;
      }
    ).properties,
  ).toHaveProperty('name');
});

it('refuses a worktree launch on a host without child Workspaces before any record', async () => {
  const responses = await executeAgent(
    createTurn(),
    call({ description: 'audit', prompt: 'review', isolation: 'worktree' }),
  );
  expect(JSON.stringify(responses)).toContain('(workspace_mode)');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it('refuses an isolation other than worktree or snapshot as an argument error', async () => {
  for (const isolation of ['shared', 'readonly', true]) {
    const responses = await executeAgent(
      createTurn(
        0,
        undefined,
        'prompt',
        false,
        true,
        true,
        undefined,
        undefined,
        true,
      ),
      call({ description: 'audit', prompt: 'review', isolation }),
    );
    expect(JSON.stringify(responses)).toContain(
      'isolation must be \\"worktree\\", \\"snapshot\\" or omitted',
    );
  }
  // A host that does not serve snapshots names only what it serves.
  const worktreeOnly = await executeAgent(
    createTurn(0, undefined, 'prompt', false, true),
    call({ description: 'audit', prompt: 'review', isolation: 'readonly' }),
  );
  expect(JSON.stringify(worktreeOnly)).toContain(
    'isolation must be \\"worktree\\" or omitted',
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// #13753 I3: `snapshot` joins the enum only where the host serves
// snapshots beside child Workspaces; the flag alone changes nothing.
it('declares snapshot isolation only on a host that serves snapshots and child Workspaces', async () => {
  const signal = new AbortController().signal;
  const agentOf = async (turn: HostedWorkspaceToolTurn) =>
    (await turn.declarations(signal)).find((tool) => tool.name === 'agent');
  expect(
    await agentOf(
      createTurn(
        0,
        undefined,
        'prompt',
        false,
        true,
        true,
        undefined,
        undefined,
        true,
      ),
    ),
  ).toBe(HOSTED_AGENT_SNAPSHOT_TOOL);
  expect(
    await agentOf(
      createTurn(
        0,
        undefined,
        'prompt',
        false,
        false,
        true,
        undefined,
        undefined,
        true,
      ),
    ),
  ).toBe(HOSTED_AGENT_TOOL);
  expect(await agentOf(createTurn(0, undefined, 'prompt', false, true))).toBe(
    HOSTED_AGENT_WORKTREE_TOOL,
  );
  for (const [tool, base] of [
    [HOSTED_AGENT_SNAPSHOT_TOOL, HOSTED_AGENT_WORKTREE_TOOL],
    [HOSTED_TEAM_AGENT_SNAPSHOT_TOOL, HOSTED_TEAM_AGENT_WORKTREE_TOOL],
  ] as const) {
    expect(tool.description).toContain('With isolation "worktree"');
    expect(tool.description).toContain('With isolation "snapshot"');
    expect(tool.description!.startsWith(base.description!)).toBe(true);
    expect(tool.parametersJsonSchema).toMatchObject({
      properties: { isolation: { enum: ['worktree', 'snapshot'] } },
    });
    expect(
      Object.keys(
        (tool.parametersJsonSchema as { properties: object }).properties,
      ),
    ).toEqual(
      Object.keys(
        (base.parametersJsonSchema as { properties: object }).properties,
      ),
    );
  }
  expect(HOSTED_TEAM_AGENT_SNAPSHOT_TOOL.parametersJsonSchema).toMatchObject({
    properties: { name: { type: 'string' } },
  });
  // Only the team's declaration, which takes a member name, says a member
  // cannot be a snapshot.
  const memberNote = 'A team member (name) cannot run as a snapshot.';
  expect(HOSTED_TEAM_AGENT_SNAPSHOT_TOOL.description).toContain(memberNote);
  expect(HOSTED_AGENT_SNAPSHOT_TOOL.description).not.toContain(memberNote);
});

// #13753 I3: the read profile declares its two read tools even on a turn
// that has a Shell lane and its own child orchestration at depth 0, so the
// refusal of the Agent tool rests on the profile, not on missing lanes.
it('declares only the read tools on the read profile, whatever the turn has', async () => {
  const reader = createTurn(
    0,
    undefined,
    'prompt',
    false,
    true,
    true,
    undefined,
    'hosted-workspace-read/1',
    true,
  );
  expect(
    (await reader.declarations(new AbortController().signal)).map(
      (tool) => tool.name,
    ),
  ).toEqual(['read_file', 'glob']);
  await expect(
    executeAgent(reader, call({ description: 'audit', prompt: 'review' })),
  ).rejects.toThrow('Hosted Workspace profile refused a tool call.');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it('refuses a snapshot launch on a host without snapshots before any record', async () => {
  const withoutSnapshots = await executeAgent(
    createTurn(0, undefined, 'prompt', false, true),
    call({ description: 'audit', prompt: 'review', isolation: 'snapshot' }),
  );
  expect(JSON.stringify(withoutSnapshots)).toContain(
    'does not serve read-only snapshot children',
  );
  // Without child Workspaces the snapshot flag counts for nothing.
  const withoutWorkspaces = await executeAgent(
    createTurn(
      0,
      undefined,
      'prompt',
      false,
      false,
      true,
      undefined,
      undefined,
      true,
    ),
    call(
      { description: 'audit', prompt: 'review', isolation: 'snapshot' },
      'call-2',
    ),
  );
  expect(JSON.stringify(withoutWorkspaces)).toContain(
    'does not serve isolated child Workspaces',
  );
  // Neither refusal steers a read-only request to a child that can write.
  for (const refused of [withoutSnapshots, withoutWorkspaces])
    expect(JSON.stringify(refused)).not.toContain('to share this Workspace.');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it('records a snapshot launch on a host that serves snapshots', async () => {
  const turn = snapshotCapableTurn();
  await executeAgent(
    turn,
    call({ description: 'reader', prompt: 'review', isolation: 'snapshot' }),
  );
  expect(children.record('prompt:call-1')?.workspaceMode).toBe('snapshot');
  // Serving snapshots changes no default: a launch naming no isolation
  // still runs shared.
  await executeAgent(
    turn,
    call({ description: 'writer', prompt: 'fix it' }, 'call-2'),
  );
  expect(children.record('prompt:call-2')?.workspaceMode).toBe('shared');
});

it('records the launch isolation and replays it after the capability is gone', async () => {
  const isolated = createTurn(0, undefined, 'prompt', false, true);
  await executeAgent(
    isolated,
    call({ description: 'isolated', prompt: 'review', isolation: 'worktree' }),
  );
  await executeAgent(
    isolated,
    call({ description: 'shared', prompt: 'review' }, 'call-2'),
  );
  expect(children.record('prompt:call-1')?.workspaceMode).toBe('worktree');
  expect(children.record('prompt:call-2')?.workspaceMode).toBe('shared');
  // A re-driven batch names the committed launch: it replays, never
  // re-admits against a host that has since lost the capability.
  const replayed = await executeAgent(
    createTurn(),
    call({ description: 'isolated', prompt: 'review', isolation: 'worktree' }),
  );
  expect(JSON.stringify(replayed)).toContain('started in the background');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    2,
  );
});

/** A turn on a host that serves both worktrees and snapshots. */
function snapshotCapableTurn(): HostedWorkspaceToolTurn {
  return createTurn(
    0,
    undefined,
    'prompt',
    false,
    true,
    true,
    undefined,
    undefined,
    true,
  );
}

async function foregroundWorktreeAnswer(
  result: string,
  receipt: Buffer,
  isolation: 'worktree' | 'snapshot' = 'worktree',
): Promise<string> {
  const turn =
    isolation === 'snapshot'
      ? snapshotCapableTurn()
      : createTurn(0, undefined, 'prompt', false, true);
  const childRunId = 'prompt:call-1';
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from(result, 'utf8'),
      receipt,
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
          isolation,
        }),
      ),
      driving,
    ])
  )[0];
  expect(children.record(childRunId)?.workspaceMode).toBe(isolation);
  return (
    (responses[0]?.functionResponse?.response as { output?: string })?.output ??
    JSON.stringify(responses)
  );
}

function worktreeReceipt(workspace: Record<string, unknown>): Buffer {
  return Buffer.from(
    JSON.stringify({
      childSessionId: '550e8400-e29b-41d4-a716-446655440001',
      turnId: 'turn-1',
      status: 'completed',
      completedAt: 1,
      workspace: {
        mode: 'worktree',
        childWorkspaceId: 'a'.repeat(32),
        ...workspace,
      },
    }),
    'utf8',
  );
}

it('ends a foreground worktree answer with its merge outcome', async () => {
  const pin = `refs/qwen/child-workspaces/${'a'.repeat(32)}/result`;
  const answer = await foregroundWorktreeAnswer(
    'child result',
    worktreeReceipt({
      outcome: 'conflicted',
      code: 'conflicted',
      conflictPaths: ['src/a.ts', 'odd\nname'],
      resultRef: pin,
    }),
  );
  expect(answer).toContain('child result');
  expect(answer).toContain(
    `[child workspace] merge conflicted at "src/a.ts", "odd\\nname"; the child's changes did not land; the child's work is kept at ${pin}.`,
  );
  expect(consumption).toEqual(['prompt:call-1']);
});

async function foregroundFailure(
  isolation: 'worktree' | 'snapshot' | undefined,
  started: boolean,
  cancelled = false,
): Promise<string> {
  const turn =
    isolation === 'snapshot'
      ? snapshotCapableTurn()
      : createTurn(0, undefined, 'prompt', false, true);
  const childRunId = 'prompt:call-1';
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (started) {
      await children.dispatchStarted(childRunId, {
        dispatchId: 'dispatch-1',
        runtime: { runtimeBindingId: 'binding-1', generation: '1' },
      });
      await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    }
    if (cancelled) await children.settleCancelled(childRunId, { started });
    else
      await children.settleFailed(childRunId, {
        stopReason: started ? 'child_failed' : 'creation_failed',
        reason: null,
        started,
      });
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
          ...(isolation ? { isolation } : {}),
        }),
      ),
      driving,
    ])
  )[0];
  return JSON.stringify(responses);
}

// The relay tells a failure only after a merge it asked for has its
// outcome, so a started worktree child's failure points the parent at its
// Workspace. The line covers a merge that conflicted or was pinned away
// too: it must never say the work landed.
it('ends a started worktree child failure with the workspace line', async () => {
  const answer = await foregroundFailure('worktree', true);
  expect(answer).toContain('Child agent run failed (child_failed).');
  expect(answer).toContain(
    "[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.",
  );
  expect(answer).not.toContain('then its merge ran first');
});

it('ends a started worktree child cancellation with the workspace line', async () => {
  const answer = await foregroundFailure('worktree', true, true);
  expect(answer).toContain('Child agent run cancelled (stop_requested).');
  expect(answer).toContain(
    "[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.",
  );
});

it('adds no workspace line to a worktree child that never started', async () => {
  const answer = await foregroundFailure('worktree', false);
  expect(answer).toContain('Child agent run failed (creation_failed).');
  expect(answer).not.toContain('[child workspace]');
});

it('adds no workspace line to a failed shared child', async () => {
  const answer = await foregroundFailure(undefined, true);
  expect(answer).toContain('Child agent run failed (child_failed).');
  expect(answer).not.toContain('[child workspace]');
});

// #13753 I3: a snapshot is always discarded and its receipt has no
// workspace member, so a foreground snapshot answer, or a started
// snapshot's failure, carries no workspace line.
it('adds no workspace line to a foreground snapshot answer', async () => {
  const answer = await foregroundWorktreeAnswer(
    'child result',
    Buffer.from(
      JSON.stringify({
        childSessionId: '550e8400-e29b-41d4-a716-446655440001',
        turnId: 'turn-1',
        status: 'completed',
        completedAt: 1,
      }),
      'utf8',
    ),
    'snapshot',
  );
  expect(answer).toContain('child result');
  expect(answer).not.toContain('[child workspace]');
});

it('adds no workspace line to a started snapshot child failure', async () => {
  const answer = await foregroundFailure('snapshot', true);
  expect(answer).toContain('Child agent run failed (child_failed).');
  expect(answer).not.toContain('[child workspace]');
});

it('says the outcome is unavailable for a worktree receipt off the shape', async () => {
  const answer = await foregroundWorktreeAnswer(
    'child result',
    Buffer.from('{"outcome":"settled"}', 'utf8'),
  );
  expect(answer).toContain(
    '[child workspace] the merge outcome is unavailable',
  );
});

it('keeps the merge outcome when it folds an oversized worktree answer', async () => {
  await enableManagedExecutionDiagnostics(session);
  messageFitsInline.mockImplementation(
    (_type, parts, _model) => JSON.stringify(parts).length < 65536,
  );
  const answer = await foregroundWorktreeAnswer(
    'r'.repeat(64 * 1024),
    worktreeReceipt({ outcome: 'merged', code: 'merged' }),
  );
  expect(answer).toContain(
    'truncated: the full result is on the acceptance record',
  );
  expect(answer).toMatch(
    /\[child workspace\] merged into this Workspace as uncommitted changes\.$/,
  );
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0]).toMatchObject({
    execution: 'success',
    delivery: 'partial',
  });
});

it('refuses v1-unsupported agent arguments with a named scope', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({ description: 'audit', prompt: 'review', subagent_type: 'explore' }),
  );
  expect(JSON.stringify(responses)).toContain('unsupported argument');
  expect(JSON.stringify(responses)).toContain('subagent_type');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it('refuses a malformed background flag and an oversized description', async () => {
  const turn = createTurn();
  const malformed = await executeAgent(
    turn,
    call({
      description: 'audit',
      prompt: 'review',
      run_in_background: 'maybe',
    }),
  );
  expect(JSON.stringify(malformed)).toContain('run_in_background');
  const oversized = await executeAgent(
    turn,
    call({ description: 'd'.repeat(513), prompt: 'review' }),
  );
  expect(JSON.stringify(oversized)).toContain('description');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// R1-8: a prompt inside the generic inline budget but past the launch
// envelope's own bound is a model-correctable argument error — the
// refusal the admission contract names, never a recovery-blocked Turn.
it('answers an over-size prompt with the byte_limit refusal, not recovery', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({
      description: 'audit',
      prompt: 'p'.repeat(33 * 1024),
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(responses)).toContain('byte_limit');
  expect(JSON.stringify(responses)).not.toContain('audit-started');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it('commits the launch intent on the sent arm and answers with the task id', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({ description: 'audit the diff', prompt: 'review the change' }),
  );
  const childRunId = `prompt:call-1`;
  const record = children.record(childRunId)!;
  expect(record).toMatchObject({
    kind: 'child_agent',
    completion: 'sent',
    childSessionId: null,
    run: {
      state: 'admitted',
      execution: 'intent',
      delivery: { target: 'session', state: 'planned' },
    },
  });
  const taskId = `task_${managedExtensionRecordKey(sessionKey.sessionId, 'child_run', childRunId)}`;
  expect(JSON.stringify(responses)).toContain(taskId);
  expect(JSON.stringify(responses)).toContain('notification');
  expect(session.authority.taskViews()).toHaveLength(1);
});

it('refuses a fifth concurrent launch with the count limit', async () => {
  await enableManagedExecutionDiagnostics(session);
  const turn = createTurn();
  for (let index = 0; index < 4; index++) {
    await executeAgent(
      turn,
      call(
        { description: `task ${index}`, prompt: `work ${index}` },
        `call-${index}`,
      ),
    );
  }
  const responses = await executeAgent(
    turn,
    call({ description: 'task 5', prompt: 'work 5' }, 'call-5'),
  );
  expect(JSON.stringify(responses)).toContain('count_limit');
  const event = session.authority.lastEventOfKind('message.committed')!;
  const evidence = parseManagedExecutionEvidence(
    await session.resources.read(
      assertManagedSessionDurableRef(
        event.payload['diagnosticsRef'],
        'diagnosticsRef',
      ),
    ),
  );
  expect(evidence.observations[0]).toMatchObject({
    admission: 'denied',
    execution: 'not_started',
  });
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    4,
  );
});

// #13708: two foreground calls in one batch wait in series — the second
// wait replaces the first's all-consumed group instead of conflicting.
it('waits two foreground calls in one batch in series', async () => {
  const turn = createTurn();
  const driving = (async () => {
    for (const callId of ['call-1', 'call-2']) {
      const childRunId = `prompt:${callId}`;
      for (;;) {
        if (children.record(childRunId) !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await children.dispatchStarted(childRunId, {
        dispatchId: `dispatch-${callId}`,
        runtime: { runtimeBindingId: `binding-${callId}`, generation: '1' },
      });
      await children.attach(
        childRunId,
        `550e8400-e29b-41d4-a716-4466554400${callId === 'call-1' ? '01' : '02'}`,
      );
      await children.settleCompleted(childRunId, {
        result: Buffer.from(`answer for ${callId}`, 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      await children.accept(childRunId);
    }
  })();
  const responses = (
    await Promise.all([
      turn.execute(
        [
          call(
            {
              description: 'first audit',
              prompt: 'review one',
              run_in_background: false,
            },
            'call-1',
          ),
          call(
            {
              description: 'second audit',
              prompt: 'review two',
              run_in_background: false,
            },
            'call-2',
          ),
        ],
        [
          {
            functionCall: {
              id: 'call-1',
              name: 'agent',
              args: { description: 'first audit', prompt: 'review one' },
            },
          },
          {
            functionCall: {
              id: 'call-2',
              name: 'agent',
              args: { description: 'second audit', prompt: 'review two' },
            },
          },
        ],
        'model',
        new AbortController().signal,
      ),
      driving,
    ])
  )[0] as Part[];
  expect(JSON.stringify(responses)).toContain('answer for call-1');
  expect(JSON.stringify(responses)).toContain('answer for call-2');
  const settled = await session.authority.harnessRunAuthorization();
  expect(settled.status).toBe('runnable');
  if (settled.status === 'runnable') {
    expect(settled.checkpoint.continuation.phase).toBe(
      'model_output_committed',
    );
    expect(settled.checkpoint.agentWait?.runs).toMatchObject([
      { childRunId: 'prompt:call-2', consumed: true },
    ]);
  }
});

// A failed foreground child resolves its own wait — the sibling that
// follows in the same batch must find a fresh wait, not a conflict.
it('waits the sibling of a failed foreground child in the same batch', async () => {
  const turn = createTurn();
  const driving = (async () => {
    for (;;) {
      if (children.record('prompt:call-1') !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.settleFailed('prompt:call-1', {
      stopReason: 'creation_failed',
      reason: null,
      started: false,
    });
    for (;;) {
      if (children.record('prompt:call-2') !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted('prompt:call-2', {
      dispatchId: 'dispatch-2',
      runtime: { runtimeBindingId: 'binding-2', generation: '1' },
    });
    await children.attach(
      'prompt:call-2',
      '550e8400-e29b-41d4-a716-446655440002',
    );
    await children.settleCompleted('prompt:call-2', {
      result: Buffer.from('answer for call-2', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept('prompt:call-2');
  })();
  const responses = (
    await Promise.all([
      turn.execute(
        [
          call(
            {
              description: 'doomed audit',
              prompt: 'review one',
              run_in_background: false,
            },
            'call-1',
          ),
          call(
            {
              description: 'surviving audit',
              prompt: 'review two',
              run_in_background: false,
            },
            'call-2',
          ),
        ],
        [
          {
            functionCall: {
              id: 'call-1',
              name: 'agent',
              args: { description: 'doomed audit', prompt: 'review one' },
            },
          },
          {
            functionCall: {
              id: 'call-2',
              name: 'agent',
              args: { description: 'surviving audit', prompt: 'review two' },
            },
          },
        ],
        'model',
        new AbortController().signal,
      ),
      driving,
    ])
  )[0] as Part[];
  expect(JSON.stringify(responses)).toContain('creation_failed');
  expect(JSON.stringify(responses)).toContain('answer for call-2');
  const settled = await session.authority.harnessRunAuthorization();
  expect(settled.status).toBe('runnable');
  if (settled.status === 'runnable') {
    expect(settled.checkpoint.continuation.phase).toBe(
      'model_output_committed',
    );
    expect(settled.checkpoint.agentWait?.runs).toMatchObject([
      { childRunId: 'prompt:call-2', consumed: true },
    ]);
  }
});

// #13708: the foreground admission must commit the durable wait in the
// same breath as the launch intent — a restarted Harness classifies the
// parked Turn from that checkpoint instead of declining it.
it('commits the durable wait at foreground admission and advances it at the fold', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
  const driving = (async () => {
    for (;;) {
      const parked = await session.authority.harnessRunAuthorization();
      if (
        parked.status === 'runnable' &&
        parked.checkpoint.continuation.phase === 'await_agent'
      ) {
        expect(parked.checkpoint.agentWait?.runs).toMatchObject([
          {
            childRunId,
            functionCallId: 'call-1',
            toolName: 'agent',
            consumed: false,
          },
        ]);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(session.authority.latestCheckpoint?.boundary).toBe('durable_wait');
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('审阅通过,无阻断问题。', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('审阅通过');
  const advanced = await session.authority.harnessRunAuthorization();
  expect(advanced.status).toBe('runnable');
  if (advanced.status === 'runnable') {
    expect(advanced.checkpoint.continuation.phase).toBe(
      'model_output_committed',
    );
    expect(advanced.checkpoint.agentWait?.runs).toMatchObject([
      { childRunId, consumed: true },
    ]);
  }
});

// H4c: the launch budget counts every child Session run the scope ever
// committed, ended or not, so a spent budget refuses with no child active.
// The refusal commits no record, and a re-driven batch re-derives it from
// the same committed records.
it('refuses a launch past the spent launch budget, replaying the refusal', async () => {
  for (
    let index = 0;
    index < MANAGED_CHILD_LIMITS.maxLaunchesPerScope - 1;
    index++
  ) {
    const childRunId = `prompt:seed-${index}`;
    await children.admit({
      childRunId,
      ownerScopeId: sessionKey.sessionId,
      rootSessionId: sessionKey.sessionId,
      completion: 'sent',
      description: `seed ${index}`,
      prompt: 'seed',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-shell/1',
        definitionRevision: 1,
        definitionDigest: session.authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: childRunId,
    });
    await children.settleCancelled(childRunId, { started: false });
  }
  const last = await executeAgent(
    createTurn(),
    call({ description: 'last', prompt: 'work' }, 'call-last'),
  );
  expect(JSON.stringify(last)).toContain('started in the background');
  const launched = MANAGED_CHILD_LIMITS.maxLaunchesPerScope;
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    launched,
  );
  await children.settleCancelled('prompt:call-last', { started: false });
  expect(children.activeChildRunsOf(sessionKey.sessionId)).toHaveLength(0);
  for (const turn of [createTurn(), createTurn()]) {
    const refused = await executeAgent(
      turn,
      call({ description: 'one more', prompt: 'work' }, 'call-over'),
    );
    expect(JSON.stringify(refused)).toContain('budget_exhausted');
    expect(
      session.authority.extensionRecordsInDomain('child_run'),
    ).toHaveLength(launched);
  }
});

it('answers the tool arm from the committed acceptance, accepting it', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
  const driving = (async () => {
    // The relay's side: watch the launch commit, then drive its chain.
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    // The parent gives up its Turn slot for as long as it waits.
    await vi.waitFor(() => expect(childWaits).toEqual(['start']));
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('审阅通过,无阻断问题。', 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('审阅通过');
  expect(childWaits).toEqual(['start', 'end']);
  // An agent-only batch never takes the mount: a turn that would mount
  // against its own Session is exactly the deadlock a shared Workspace
  // creates between the waiting parent and the child's first tool call.
  expect(broker.acquire).not.toHaveBeenCalled();
  const record = children.record(childRunId)!;
  expect(record.run.delivery).toEqual({
    target: 'session',
    state: 'accepted',
  });
  expect(children.acceptance(childRunId)).toMatchObject({
    parentExecutionCallId: childRunId,
  });
  expect(consumption).toEqual([childRunId]);
});

// R1-61: an accepted result whose tool_result envelope passes the inline
// bound still must answer — the parent folds it to the bound with the
// truncation marker instead of entering recovery.
it('degrades an oversized foreground answer to its truncation marker', async () => {
  messageFitsInline.mockImplementation(
    (_type, parts, _model) => JSON.stringify(parts).length < 65536,
  );
  const turn = createTurn();
  const childRunId = 'prompt:call-1';
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.dispatchStarted(childRunId, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, '550e8400-e29b-41d4-a716-446655440001');
    await children.settleCompleted(childRunId, {
      result: Buffer.from('r'.repeat(64 * 1024), 'utf8'),
      receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
    });
    await children.accept(childRunId);
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain(
    'truncated: the full result is on the acceptance record',
  );
  expect(children.acceptance(childRunId)).toMatchObject({
    parentExecutionCallId: childRunId,
  });
  expect(consumption).toEqual([childRunId]);
});

it('tells a failed child without waiting for an acceptance', async () => {
  const turn = createTurn();
  const childRunId = `prompt:call-1`;
  const driving = (async () => {
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.settleFailed(childRunId, {
      stopReason: 'creation_failed',
      reason: null,
      started: false,
    });
  })();
  const responses = (
    await Promise.all([
      executeAgent(
        turn,
        call({
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        }),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(responses)).toContain('failed');
  expect(consumption).toEqual([]);
});

it('a cancelled turn abandons the answer but never the committed child', async () => {
  const turn = createTurn();
  const abort = new AbortController();
  const childRunId = `prompt:call-1`;
  cancelWhenChildWaits(abort);
  const responses = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
    abort.signal,
  );
  expect(JSON.stringify(responses)).toContain('cancelled');
  expect(childWaits).toEqual(['start', 'end']);
  const record = children.record(childRunId)!;
  expect(record.run.state).toBe('admitted');
  expect(record.run.execution).toBe('intent');
});

// The batch sibling of the same rule: an abandoned foreground wait hands
// control back to the batch loop, which used to admit every call queued
// behind it. After the abort, the loop's next admission must refuse —
// the first child stands documented, the queued one never started.
it('a cancelled turn never admits children queued behind its abandoned wait', async () => {
  const turn = createTurn();
  const abort = new AbortController();
  cancelWhenChildWaits(abort);
  const batch = await turn.execute(
    [
      call(
        {
          description: 'first child',
          prompt: 'review a',
          run_in_background: false,
        },
        'call-1',
      ),
      call(
        {
          description: 'second child',
          prompt: 'review b',
          run_in_background: false,
        },
        'call-2',
      ),
    ],
    [
      {
        functionCall: {
          id: 'call-1',
          name: 'agent',
          args: {
            description: 'first child',
            prompt: 'review a',
            run_in_background: false,
          },
        },
      },
      {
        functionCall: {
          id: 'call-2',
          name: 'agent',
          args: {
            description: 'second child',
            prompt: 'review b',
            run_in_background: false,
          },
        },
      },
    ],
    'model',
    abort.signal,
  );
  const text = JSON.stringify(batch);
  expect(text).toContain('cancelled');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
  expect(children.record('prompt:call-2')).toBeUndefined();
});

it('replays a re-driven batch into the original record, never a second one', async () => {
  const first = createTurn();
  await executeAgent(
    first,
    call({ description: 'audit the diff', prompt: 'review the change' }),
  );
  const second = createTurn();
  await executeAgent(
    second,
    call({ description: 'audit the diff', prompt: 'review the change' }),
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    1,
  );
});

// The same replay behind a full quota: counting the replayed child
// against `count_limit` would refuse the launch it is already running —
// quotas gate new children, and `children.admit` always had the replay
// answer.
it('replays an existing background child past a full quota', async () => {
  const turn = createTurn();
  const responses = (await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  )) as Part[];
  expect(JSON.stringify(responses)).toContain('started in the background');
  for (const seed of ['seed-b', 'seed-c', 'seed-d']) {
    await children.admit({
      childRunId: `prompt:${seed}`,
      ownerScopeId: sessionKey.sessionId,
      rootSessionId: sessionKey.sessionId,
      completion: 'sent',
      description: `seed ${seed}`,
      prompt: 'seed',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-shell/1',
        definitionRevision: 1,
        definitionDigest: session.authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: `prompt:${seed}`,
    });
  }
  const replays = (await executeAgent(
    createTurn(),
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  )) as Part[];
  expect(JSON.stringify(replays)).toContain('started in the background');
  expect(JSON.stringify(replays)).not.toContain('count_limit');
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    4,
  );
});

// A refused background launch on a Session-owned mount: the Hook catalog
// (or an MCP owner) releases only at Session close, so the ordinary
// background workaround would park the child on workspace_busy until its
// deadline — refuse at admission instead.
it('refuses a background agent while the Session owner holds the mount', async () => {
  const turn = createTurn(0, [], 'prompt', true);
  const responses = (await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  )) as Part[];
  expect(JSON.stringify(responses)).toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner,
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

it.each([
  { owner: 'mcp', capability: MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST },
  { owner: 'hooks', capability: MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST },
] as const)(
  'keeps the parent $owner owner while a pinned v2 extension child returns its result',
  async ({ owner, capability }) => {
    broker.capabilityDigest = capability;
    const pin = {
      extensionId: 'review',
      packageRevision: 1,
      packageDigest: 'a'.repeat(64),
    };
    const descriptor = {
      configRevision: 1,
      bundleRef: await session.resources.publish(
        'managed-extension-config-bundle',
        Buffer.from('{}'),
      ),
      pin,
      contributionsRef: await session.resources.publish(
        'managed-extension-contributions',
        Buffer.from('{}'),
      ),
      agentName: 'review:auditor',
      toolNames: [],
    };
    const heldOwner = {
      broker: new HostedWorkspaceBroker(
        { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        sessionKey,
        'parent-mcp',
      ),
      mountHeld: true,
      ensureReady: vi.fn(async () => undefined),
      acquire: vi.fn(async () => undefined),
      refresh: vi.fn(async () => undefined),
      tools: () => [],
      toolInput: () => undefined,
      fire: vi.fn(async () => []),
      close: vi.fn(async () => undefined),
    };
    const extensionExtras = {
      extensionAgents: [{ name: descriptor.agentName, descriptor }],
      extensionConfig: {
        revision: 1,
        packages: [{ pin, assetRoot: 'extension://review/' }],
      },
      ...(owner === 'mcp'
        ? {
            mcp: heldOwner as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
          }
        : {
            hooks: heldOwner as unknown as HostedHookSession,
          }),
    };
    const turn = createTurn(
      0,
      undefined,
      'prompt',
      true,
      false,
      true,
      undefined,
      'hosted-workspace-shell/1',
      false,
      true,
      () => true,
      extensionExtras,
    );
    turn.setChildModelRoute('model', {
      authType: 'openai',
      endpointDigest: 'a'.repeat(64),
      providerPin: 'b'.repeat(64),
    });
    const ordinary = await executeAgent(
      turn,
      call({ description: 'ordinary', prompt: 'review' }, 'legacy'),
    );
    expect(JSON.stringify(ordinary)).toContain(mountRefusal);
    broker.capabilityDigest = 'legacy-runtime';
    const legacyRuntime = await executeAgent(
      turn,
      call(
        {
          description: 'extension audit',
          prompt: 'review',
          subagent_type: descriptor.agentName,
        },
        'legacy-runtime',
      ),
    );
    expect(JSON.stringify(legacyRuntime)).toContain(mountRefusal);
    broker.capabilityDigest = capability;
    extensionExtras.extensionConfig.revision = 2;
    const stale = await executeAgent(
      turn,
      call(
        {
          description: 'extension audit',
          prompt: 'review',
          subagent_type: descriptor.agentName,
        },
        'stale-config',
      ),
    );
    expect(JSON.stringify(stale)).toContain(mountRefusal);
    extensionExtras.extensionConfig.revision = 1;
    const completed = executeAgent(
      turn,
      call({
        description: 'extension audit',
        prompt: 'review the package',
        subagent_type: descriptor.agentName,
        run_in_background: false,
      }),
    );
    await vi.waitFor(
      () => expect(children.record('prompt:call-1')).toBeDefined(),
      { timeout: 10_000 },
    );
    expect(await children.publicLaunchSnapshot('prompt:call-1')).toMatchObject({
      version: 2,
      extensionAgent: { ...descriptor, toolNames: expect.any(Array) },
    });
    await children.dispatchStarted('prompt:call-1', {
      dispatchId: 'child-dispatch',
      runtime: { runtimeBindingId: 'child-binding', generation: '1' },
    });
    await children.attach('prompt:call-1', randomUUID());
    await children.settleCompleted('prompt:call-1', {
      result: Buffer.from('extension child result'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    await children.accept('prompt:call-1');
    expect(JSON.stringify(await completed)).toContain('extension child result');
    expect(heldOwner.mountHeld).toBe(true);
    expect(heldOwner.close).not.toHaveBeenCalled();
    expect(broker.release).not.toHaveBeenCalled();
    expect(consumption).toEqual(['prompt:call-1']);
    const launch = await children.publicLaunchSnapshot('prompt:call-1');
    expect(launch?.version).toBe(2);
    if (launch?.version === 2 && launch.extensionAgent) {
      expect(launch.extensionAgent.toolNames).toContain('read_file');
      expect(launch.extensionAgent.toolNames).not.toContain('agent');
      expect(launch.extensionAgent.toolNames).not.toContain('send_message');
    }
  },
);

it('admits and launches an external package child when the parent session has command Hooks', async () => {
  broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
  const hooks = await restoredHooks({
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' },
  });
  const pin = {
    extensionId: 'review',
    packageRevision: 1,
    packageDigest: 'a'.repeat(64),
  };
  const descriptor = {
    configRevision: 1,
    bundleRef: await session.resources.publish(
      'managed-extension-config-bundle',
      Buffer.from('{}'),
    ),
    pin,
    contributionsRef: await session.resources.publish(
      'managed-extension-contributions',
      Buffer.from('{}'),
    ),
    agentName: 'review:auditor',
    toolNames: [],
  };
  const turn = createTurn(
    0,
    undefined,
    'prompt',
    false,
    false,
    true,
    hooks,
    'hosted-workspace-shell/1',
    false,
    true,
    () => true,
    {
      extensionAgents: [
        {
          name: descriptor.agentName,
          tools: ['read_file', 'skill'],
          descriptor,
        },
      ],
      extensionConfig: {
        revision: 1,
        packages: [{ pin, assetRoot: 'extension://review/' }],
      },
      skills: new HostedSkillCatalog([
        {
          name: 'guide',
          description: 'Package guide',
          body: 'Follow the package conventions.',
          asset_directory: 'extension://review/skills/guide/',
        },
      ]),
    },
    true,
  );
  turn.setChildModelRoute('model', {
    authType: 'openai',
    endpointDigest: 'a'.repeat(64),
    providerPin: 'b'.repeat(64),
  });
  try {
    await hooks.acquire();
    expect(hooks.mountHeld).toBe(true);
    expect(hooks.hasMountableToolResultHooks).toBe(true);
    const declarations = await turn.declarations(new AbortController().signal);
    const agentTool = declarations.find((tool) => tool.name === 'agent');
    expect(agentTool).toBeDefined();
    expect(
      (
        agentTool?.parametersJsonSchema as {
          properties?: { subagent_type?: { enum?: string[] } };
        }
      )?.properties?.subagent_type?.enum,
    ).toEqual([descriptor.agentName]);

    const completed = executeAgent(
      turn,
      call({
        description: 'extension audit',
        prompt: 'review the package',
        subagent_type: descriptor.agentName,
        run_in_background: false,
      }),
    );
    await vi.waitFor(
      () => expect(children.record('prompt:call-1')).toBeDefined(),
      { timeout: 10_000 },
    );
    const launch = await children.publicLaunchSnapshot('prompt:call-1');
    expect(launch?.version).toBe(2);
    if (launch?.version === 2 && launch.extensionAgent) {
      expect(launch.extensionAgent.toolNames).toEqual(
        expect.arrayContaining(['read_file', 'skill']),
      );
      expect(launch.extensionAgent.toolNames).not.toContain('agent');
    }
    await children.dispatchStarted('prompt:call-1', {
      dispatchId: 'child-dispatch',
      runtime: { runtimeBindingId: 'child-binding', generation: '1' },
    });
    await children.attach('prompt:call-1', randomUUID());
    await children.settleCompleted('prompt:call-1', {
      result: Buffer.from('external child result'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    await children.accept('prompt:call-1');
    expect(JSON.stringify(await completed)).toContain('external child result');
  } finally {
    await turn.finish();
    await hooks.close();
  }
});

it('keeps generation-scoped client-files names out of the durable extension launch pin', async () => {
  // The launch pin is compared with isDeepStrictEqual on every re-drive; a
  // generation-scoped client-files tool name must not enter it, or a reconnect
  // that rotates the generation would change the descriptor and throw
  // stale-config. Pin both the exclusion and the cross-generation stability.
  broker.capabilityDigest = MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST;
  const pin = {
    extensionId: 'review',
    packageRevision: 1,
    packageDigest: 'a'.repeat(64),
  };
  const descriptor = {
    configRevision: 1,
    bundleRef: await session.resources.publish(
      'managed-extension-config-bundle',
      Buffer.from('{}'),
    ),
    pin,
    contributionsRef: await session.resources.publish(
      'managed-extension-contributions',
      Buffer.from('{}'),
    ),
    agentName: 'review:auditor',
    toolNames: [],
  };
  let cfToolName = 'mcp_' + '1'.repeat(32);
  const clientFiles = {
    tools: () => [
      {
        name: cfToolName,
        description: 'MCP tool: "read_file"',
        parametersJsonSchema: { type: 'object' },
      },
    ],
    catalogs: () => [
      {
        serverId: 'local-files',
        generation: 1,
        tools: [{ name: 'read_file', inputSchema: {} }],
      },
    ],
    resolve: (name: string) =>
      name === cfToolName ? { name: 'read_file', inputSchema: {} } : undefined,
    invoke: vi.fn(async () => ({ content: [] })),
  } as unknown as import('./hosted-client-files-session.js').HostedClientFilesSession;
  const extensionExtras = {
    extensionAgents: [{ name: descriptor.agentName, descriptor }],
    extensionConfig: {
      revision: 1,
      packages: [{ pin, assetRoot: 'extension://review/' }],
    },
    clientFiles,
  };
  const launchToolNames = async (callId: string) => {
    const turn = createTurn(
      0,
      undefined,
      'prompt',
      true,
      false,
      true,
      undefined,
      'hosted-workspace-shell/1',
      false,
      true,
      () => true,
      extensionExtras,
    );
    turn.setChildModelRoute('model', {
      authType: 'openai',
      endpointDigest: 'a'.repeat(64),
      providerPin: 'b'.repeat(64),
    });
    const running = executeAgent(
      turn,
      call(
        {
          description: 'extension audit',
          prompt: 'review the package',
          subagent_type: descriptor.agentName,
          run_in_background: false,
        },
        callId,
      ),
    );
    await vi.waitFor(
      () => expect(children.record(`prompt:${callId}`)).toBeDefined(),
      { timeout: 10_000 },
    );
    const launch = await children.publicLaunchSnapshot(`prompt:${callId}`);
    expect(launch?.version).toBe(2);
    const toolNames =
      launch?.version === 2 ? launch.extensionAgent?.toolNames : undefined;
    await children.dispatchStarted(`prompt:${callId}`, {
      dispatchId: `dispatch-${callId}`,
      runtime: { runtimeBindingId: `binding-${callId}`, generation: '1' },
    });
    await children.attach(`prompt:${callId}`, randomUUID());
    await children.settleCompleted(`prompt:${callId}`, {
      result: Buffer.from('extension child result'),
      receipt: Buffer.from('{"outcome":"settled"}'),
    });
    await children.accept(`prompt:${callId}`);
    await running;
    return toolNames;
  };
  const first = await launchToolNames('call-1');
  expect(first).toContain('read_file');
  expect(first).not.toContain(cfToolName);
  // Rotate the registration's generation: the advertised tool name changes,
  // but the durable pin must be identical (no ephemeral name, no stale-config).
  cfToolName = 'mcp_' + '2'.repeat(32);
  const second = await launchToolNames('call-2');
  expect(second).not.toContain(cfToolName);
  expect(second).toEqual(first);
});

// The wake-turn id already embeds its commissioning run id
// (`<childRunId>:accept:notify`); using it verbatim as the launch base
// grows one suffix per chained hop into the 128-char lineage bound. The
// derived key is a bounded digest of the same stable name — every hop
// stays at 17 chars plus the call id.
it('bounds chained background launches from wake turns', async () => {
  const wakeOne = createTurn(0, undefined, 'root-run:accept:notify');
  await executeAgent(
    wakeOne,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  const hopOne = session.authority.extensionRecordsInDomain('child_run')[0];
  expect(hopOne?.recordId).toMatch(/^[0-9a-f]{16}:call-1$/);
  const wakeTwo = createTurn(0, undefined, `${hopOne?.recordId}:accept:notify`);
  await executeAgent(
    wakeTwo,
    call(
      {
        description: 'second hop',
        prompt: 'review the second change',
        run_in_background: true,
      },
      'call-9',
    ),
  );
  const ids = session.authority
    .extensionRecordsInDomain('child_run')
    .map((record) => record.recordId);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toMatch(/^[0-9a-f]{16}:call-9$/);
  expect(ids.every((id) => id.length <= 48)).toBe(true);
});

it('refuses a foreground agent call that shares its batch with a non-agent tool', async () => {
  const turn = createTurn();
  // A sibling tool would hold the Workspace mount for exactly the wait a
  // foreground answer needs — a deadlock, not a refusal, by accident-order.
  const batch = await turn.execute(
    [
      call(
        {
          description: 'audit the diff',
          prompt: 'review the change',
          run_in_background: false,
        },
        'call-1',
      ),
      (() => {
        const shell = call({ description: 'noop', prompt: 'noop' }, 'call-2');
        shell.name = 'run_shell_command';
        shell.args = { command: 'echo ok' };
        return shell;
      })(),
    ],
    [
      {
        functionCall: {
          id: 'x',
          name: 'agent',
          args: { description: 'd', prompt: 'p', run_in_background: false },
        },
      },
      {
        functionCall: {
          id: 'y',
          name: 'run_shell_command',
          args: { command: 'echo ok' },
        },
      },
    ],
    'model',
    new AbortController().signal,
  );
  expect(JSON.stringify(batch)).toContain('cannot share a batch');
  expect(JSON.stringify(batch)).not.toContain('audit-started');
});

it('admits a batch of only agent calls, foregrounded or queued', async () => {
  const turn = createTurn();
  const responses = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(responses)).not.toContain('cannot share a batch');
  expect(broker.acquire).not.toHaveBeenCalled();
});

const mountRefusal = HOSTED_CHILD_MOUNT_REFUSALS.sessionOwner;

async function restoredHooks(
  descriptor: Pick<ManagedHookDescriptor, 'eventName' | 'config'> &
    Partial<ManagedHookDescriptor>,
): Promise<HostedHookSession> {
  const pin = {
    catalogId: 'deployment',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  broker.hookControl.mockImplementation(async (operation) => ({
    operationId: operation.operationId,
    state: 'settled',
    ...(operation.kind === 'hook-catalog'
      ? {
          catalog: {
            ...pin,
            hooks: [
              {
                hookId: 'result',
                sequential: false,
                async: false,
                failClosed: true,
                onceKey: null,
                ...descriptor,
              },
            ],
          },
        }
      : {
          result: {
            success: true,
            outcome: 'success',
            duration: 1,
            output: {},
          },
        }),
  }));
  const options = { baseUrl: 'http://127.0.0.1:1', token: 'test' };
  const initial = new HostedHookSession(options, session, pin);
  await initial.ensureReady();
  await initial.close();
  const restored = new HostedHookSession(options, session, pin);
  await restored.ensureReady();
  expect(restored.mountHeld).toBe(false);
  return restored;
}

const resultEvents = [
  HookEventName.PostToolUse,
  HookEventName.PostToolUseFailure,
  HookEventName.PostToolBatch,
];

it.each(
  resultEvents.flatMap((eventName) =>
    ['command', 'http', 'function'].flatMap((type) =>
      [false, true].map((background) => ({ eventName, type, background })),
    ),
  ),
)(
  'refuses restored $eventName $type Hooks before child admission (background=$background)',
  async ({ eventName, type, background }) => {
    const hooks = await restoredHooks({
      eventName,
      config: { type: type as 'command' | 'http' | 'function' },
    });
    const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
    try {
      expect(hooks.hasMountableToolResultHooks).toBe(true);
      const result = await executeAgent(
        turn,
        call({
          description: 'audit',
          prompt: 'review',
          run_in_background: background,
        }),
      );
      expect(JSON.stringify(result)).toContain(mountRefusal);
      expect(JSON.stringify(result)).not.toContain('run it in the background');
      expect(JSON.stringify(result)).not.toContain('fresh turn');
      // The marker above survives any reword; this pins the in-turn remedy.
      expect(JSON.stringify(result)).toContain('ordinary tools');
      expect(
        session.authority.extensionRecordsInDomain('child_run'),
      ).toHaveLength(0);
    } finally {
      await turn.finish();
      await hooks.close();
    }
  },
);

// The getter scans the catalog without dispatch's `matcher` predicate, and
// that breadth is the contract: a background child outlives this turn, so a
// later tool can match a hook whose matcher can never match `tool_name: 'agent'`.
it('refuses a background child on a result Hook whose matcher cannot match agent', async () => {
  const hooks = await restoredHooks({
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' },
    matcher: 'read_file',
  });
  const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
  try {
    expect(hooks.hasMountableToolResultHooks).toBe(true);
    const result = await executeAgent(
      turn,
      call({
        description: 'audit',
        prompt: 'review',
        run_in_background: true,
      }),
    );
    expect(JSON.stringify(result)).toContain(mountRefusal);
    expect(
      session.authority.extensionRecordsInDomain('child_run'),
    ).toHaveLength(0);
  } finally {
    await turn.finish();
    await hooks.close();
  }
});

// The eligibility filter and the event filter are orthogonal, so the
// controls exercise the three ineligible shapes on one event and the event
// filter on the single off-event row. The refusal side above already sweeps
// every non-prompt type across all three result events.
const admissionControls: Array<
  Pick<ManagedHookDescriptor, 'eventName' | 'config'> &
    Partial<ManagedHookDescriptor>
> = [
  {
    eventName: HookEventName.PostToolUse,
    config: { type: HookType.Prompt, prompt: 'check' },
  },
  {
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' as const },
    enabled: false,
  },
  {
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' as const },
    sourceTrusted: false,
  },
  { eventName: HookEventName.Stop, config: { type: 'command' } },
];

it.each([false, true])(
  'admits a child after restoring a consumed once Hook (background=%s)',
  async (background) => {
    const original = await restoredHooks({
      eventName: HookEventName.PostToolUse,
      config: { type: 'command' },
      onceKey: 'result-once',
    });
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      original.getCatalog()!,
    );
    const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
    const childSession = children;
    try {
      expect(original.hasMountableToolResultHooks).toBe(true);
      await original.fire(
        HookEventName.PostToolUse,
        'seed-once',
        { tool_name: 'agent', tool_use_id: 'seed-once' },
        new AbortController().signal,
      );
      expect(
        broker.hookControl.mock.calls.filter(
          ([operation]) => operation.kind === 'hook-execute',
        ),
      ).toHaveLength(1);
      await original.close();
      await hooks.ensureReady();
      expect(hooks.mountHeld).toBe(false);
      const [result] = await Promise.all([
        executeAgent(
          turn,
          call({
            description: 'audit',
            prompt: 'review',
            run_in_background: background,
          }),
        ),
        (async () => {
          if (background) return;
          await vi.waitFor(
            () => expect(childSession.record('prompt:call-1')).toBeDefined(),
            { timeout: 10_000 },
          );
          await childSession.settleFailed('prompt:call-1', {
            stopReason: 'creation_failed',
            reason: null,
            started: false,
          });
        })(),
      ]);
      expect(JSON.stringify(result)).not.toContain(mountRefusal);
      expect(childSession.record('prompt:call-1')).toBeDefined();
      expect(
        broker.hookControl.mock.calls.filter(
          ([operation]) => operation.kind === 'hook-execute',
        ),
      ).toHaveLength(1);
    } finally {
      await turn.finish();
      await original.close();
      await hooks.close();
    }
  },
);

// Sibling of the row above with the once-Hook left *unsettled*: that is the
// record `executeHook` re-drives on a restored Session, and re-driving it
// takes the Session-owned mount, so the child must still be refused.
it('refuses a child while a once Hook is committed but unsettled', async () => {
  const original = await restoredHooks({
    eventName: HookEventName.PostToolUse,
    config: { type: 'command' },
    onceKey: 'result-once',
    async: true,
  });
  const catalog = original.getCatalog()!;
  // 'hook-execute' admits then stays running; 'hook-status' never answers, so
  // the execution is committed as dispatch_started and never settles.
  const unsettled = new Promise<never>(() => {});
  broker.hookControl.mockImplementation((operation) => {
    if (operation.kind === 'hook-catalog')
      return Promise.resolve({
        operationId: operation.operationId,
        state: 'settled',
        catalog,
      });
    if (operation.kind === 'hook-execute')
      return Promise.resolve({
        operationId: operation.operationId,
        state: 'running',
      });
    return unsettled;
  });
  await original.fire(
    HookEventName.PostToolUse,
    'seed-once',
    { tool_name: 'agent', tool_use_id: 'seed-once' },
    new AbortController().signal,
  );
  const hooks = new HostedHookSession(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    catalog,
  );
  const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
  await hooks.ensureReady();
  expect(hooks.mountHeld).toBe(false);
  expect(hooks.hasUnsettledExecutions).toBe(true);
  expect(hooks.hasMountableToolResultHooks).toBe(true);
  const result = await executeAgent(
    turn,
    call({
      description: 'audit',
      prompt: 'review',
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(result)).toContain(mountRefusal);
  expect(children.record('prompt:call-1')).toBeUndefined();
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
  await turn.finish();
});

it.each(
  admissionControls.flatMap((descriptor) =>
    [false, true].map((background) => ({ descriptor, background })),
  ),
)(
  'admits result-Hook controls %# (background=$background)',
  async ({ descriptor, background }) => {
    const hooks = await restoredHooks(descriptor);
    const turn = createTurn(0, undefined, 'prompt', false, false, true, hooks);
    turn.setPromptHookRunner(async (hookConfig, eventName) => ({
      hookConfig,
      eventName,
      success: true,
      duration: 1,
      output: {},
    }));
    const childSession = children;
    try {
      const [result] = await Promise.all([
        executeAgent(
          turn,
          call({
            description: 'audit',
            prompt: 'review',
            run_in_background: background,
          }),
        ),
        (async () => {
          if (background) return;
          await vi.waitFor(
            () => expect(childSession.record('prompt:call-1')).toBeDefined(),
            { timeout: 10_000 },
          );
          await childSession.settleFailed('prompt:call-1', {
            stopReason: 'creation_failed',
            reason: null,
            started: false,
          });
        })(),
      ]);
      expect(JSON.stringify(result)).not.toContain(mountRefusal);
      expect(childSession.record('prompt:call-1')).toBeDefined();
    } finally {
      await turn.finish();
      await hooks.close();
    }
  },
);

// The Turn-owned arm the Session-owner refusal must not swallow. A
// Turn-owned mount releases at this Turn's finish, so its background and
// fresh-turn advice is real, unlike the Session-scoped hold tested below.
it('refuses a foreground agent call while this Turn holds the mount', async () => {
  const turn = createTurn();
  await turn.resumeCommittedResults(new AbortController().signal);
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(JSON.stringify(refused)).toContain(HOSTED_CHILD_MOUNT_REFUSALS.turn);
  expect(JSON.stringify(refused)).not.toContain(mountRefusal);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// The `!agentBackground` half of that arm: a Turn-owned mount releases at
// finish(), so the background route it advises really does work here.
it('admits a background agent call while this Turn holds the mount', async () => {
  const turn = createTurn();
  await turn.resumeCommittedResults(new AbortController().signal);
  const admitted = executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(JSON.stringify(await admitted)).not.toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.turn,
  );
  expect(children.record('prompt:call-1')).toBeDefined();
  await turn.finish();
});

// Pins the arm order the comment at the Turn-owned arm depends on. With both
// holds live, the Session-scoped arm must answer: a Session-owned mount
// survives the Turn, so the Turn arm's background and fresh-turn advice
// cannot release it and would be dead advice. Swapping the arms keeps this
// refusing, but with the wrong remedy.
it('answers a foreground child with the Session refusal when both holds are live', async () => {
  const turn = createTurnWithOwnerMount('hooks', true);
  await turn.resumeCommittedResults(new AbortController().signal);
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(JSON.stringify(refused)).toContain(mountRefusal);
  expect(JSON.stringify(refused)).not.toContain(
    HOSTED_CHILD_MOUNT_REFUSALS.turn,
  );
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// The 1292-refusal must key off the Session's actual mount owners, not
// only the turn's own `acquired` flag: the Hook catalog or MCP owner can
// retain the mount until their Session-scoped close, and an agent-only
// foreground batch then still blocks the child on that mount.
it('refuses a foreground agent call while a Session owner holds the mount', async () => {
  for (const owner of ['hooks', 'mcp'] as const) {
    const turn = createTurnWithOwnerMount(owner, true);
    const refused = await executeAgent(
      turn,
      call({
        description: 'audit the diff',
        prompt: 'review the change',
        run_in_background: false,
      }),
    );
    expect(JSON.stringify(refused)).toContain(mountRefusal);
    expect(JSON.stringify(refused)).not.toContain('audit-started');
  }
  // The same Session owners without the hold admit the batch.
  const unheld = createTurnWithOwnerMount('hooks', false);
  const driving = (async () => {
    const childRunId = 'prompt:call-1';
    for (;;) {
      if (children.record(childRunId) !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await children.settleFailed(childRunId, {
      stopReason: 'creation_failed',
      reason: null,
      started: false,
    });
  })();
  const admitted = (
    await Promise.all([
      executeAgent(
        unheld,
        call(
          {
            description: 'audit the diff',
            prompt: 'review the change',
            run_in_background: false,
          },
          'call-1',
        ),
      ),
      driving,
    ])
  )[0];
  expect(JSON.stringify(admitted)).not.toContain(mountRefusal);
});

// R1-62: an admitted agent launch dispatches like any executed call —
// the agent path bypasses the Broker pipeline that would have written
// its tool.intent, so PostToolUse must fire for it, not only PreToolUse.
it('fires PostToolUse for an admitted agent launch', async () => {
  const events: string[] = [];
  const turn = createTurnWithOwnerMount('hooks', false, undefined, events);
  await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(events).toContain('PreToolUse');
  expect(events).toContain('PostToolUse');
});

// R1-62's recovery arm: a resumed committed result never re-drives the
// launch, and a reconstructed turn's in-memory dispatch set starts empty
// — the durable child_run record is the dispatch evidence that survives.
it('fires PostToolUse on resumed results through the durable launch record', async () => {
  const firstEvents: string[] = [];
  const first = createTurn(0, firstEvents);
  const saved = await executeAgent(
    first,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(firstEvents).toContain('PostToolUse');
  const recoveredEvents: string[] = [];
  const recovered = createTurn(0, recoveredEvents);
  await recovered.resumeHookResults(
    saved,
    'model',
    new AbortController().signal,
  );
  expect(recoveredEvents).toContain('PostToolUse');
});

// The same arm on a wake turn: the launcher's collapsed key is the only
// name the record carries, so a resumed wake turn reading the verbatim
// prompt id would find nothing — a shared derivation points both at the
// same name. Without it, PostToolUse vanishes silently for wake turns.
it('fires PostToolUse on resumed results of a wake-turn launch', async () => {
  const firstEvents: string[] = [];
  const first = createTurn(0, firstEvents, 'root-run:accept:notify');
  const saved = await executeAgent(
    first,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: true,
    }),
  );
  expect(firstEvents).toContain('PostToolUse');
  const recoveredEvents: string[] = [];
  const recovered = createTurn(0, recoveredEvents, 'root-run:accept:notify');
  await recovered.resumeHookResults(
    saved,
    'model',
    new AbortController().signal,
  );
  expect(recoveredEvents).toContain('PostToolUse');
});

// The window between the admission-time check and the PreToolUse fire:
// a restored command Hook acquires and retains the mount inside fire(),
// and the revalidation must still refuse the launch even when the Hook
// changed none of the call's arguments.
it('refuses a foreground agent call whose PreToolUse Hook took the mount', async () => {
  const turn = createTurnWithOwnerMount('hooks', false, (hook) => {
    hook.mountHeld = true;
  });
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(JSON.stringify(refused)).toContain(mountRefusal);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// A PermissionRequest Hook runs after the call's PreToolUse and may take
// the mount there: the admission after the last Hook still refuses.
it('refuses a foreground agent call whose PermissionRequest Hook took the mount', async () => {
  const fireEvents: string[] = [];
  const turn = createTurnWithOwnerMount(
    'hooks',
    false,
    (hook, eventName) => {
      if (eventName === HookEventName.PermissionRequest) hook.mountHeld = true;
    },
    fireEvents,
    defaultApproval(),
  );
  const refused = await executeAgent(
    turn,
    call({
      description: 'audit the diff',
      prompt: 'review the change',
      run_in_background: false,
    }),
  );
  expect(fireEvents.slice(0, 2)).toEqual([
    HookEventName.PreToolUse,
    HookEventName.PermissionRequest,
  ]);
  expect(JSON.stringify(refused)).toContain(mountRefusal);
  expect(session.authority.extensionRecordsInDomain('child_run')).toHaveLength(
    0,
  );
});

// The launch reads the input the Hooks left: its envelope carries the final
// prompt and description, and the final run_in_background picks how its
// result returns. An agent-only batch still binds no parent mount.
it('launches a child agent from the input its Hooks left', async () => {
  const model = {
    description: 'model task',
    prompt: 'model prompt',
    run_in_background: false,
  };
  const pre = { ...model, description: 'pre task', prompt: 'pre prompt' };
  const final = {
    description: 'final task',
    prompt: 'final prompt',
    run_in_background: true,
  };
  const inputs: unknown[] = [];
  const turn = createTurnWithOwnerMount(
    'hooks',
    false,
    (_hook, eventName, fields) => {
      inputs.push(fields['tool_input']);
      if (eventName === HookEventName.PreToolUse)
        return { hookSpecificOutput: { updatedInput: pre } };
      if (eventName === HookEventName.PermissionRequest)
        return {
          hookSpecificOutput: {
            decision: { behavior: 'allow', updatedInput: final },
          },
        };
      return undefined;
    },
    undefined,
    defaultApproval(),
  );
  const responses = await executeAgent(turn, call(model));
  expect(inputs.slice(0, 2)).toEqual([model, pre]);
  const record = children.record('prompt:call-1')!;
  expect(record.completion).toBe('sent');
  expect(
    decodeChildLaunchEnvelope(await session.resources.read(record.inputRef)),
  ).toMatchObject({ description: 'final task', prompt: 'final prompt' });
  expect(JSON.stringify(responses)).toContain('started in the background');
  // The Turn's own acquisition binds its file history; none happened.
  expect(broker.fileHistory).not.toHaveBeenCalled();
  expect(broker.prepare).not.toHaveBeenCalled();
});

function defaultApproval(): ConstructorParameters<
  typeof HostedWorkspaceToolTurn
>[8] {
  return {
    settings: { mode: 'default', timeoutMs: 60_000 },
    waiters: new HostedApprovalWaiters(),
  };
}

function createTurnWithOwnerMount(
  owner: 'hooks' | 'mcp',
  held: boolean,
  onFire?: (
    sessionOwner: { mountHeld: boolean },
    eventName: string,
    fields: Record<string, unknown>,
  ) => unknown,
  fireEvents?: string[],
  approval?: ConstructorParameters<typeof HostedWorkspaceToolTurn>[8],
): HostedWorkspaceToolTurn {
  const ownerBroker = new (HostedWorkspaceBroker as unknown as new (
    ...args: unknown[]
  ) => HostedWorkspaceBroker)(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    sessionKey,
    'owner',
  );
  const sessionOwner = {
    broker: ownerBroker,
    mountHeld: held,
    ensureReady: () => Promise.resolve(),
    acquire: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    tools: () => [],
    toolInput: () => undefined,
    fire: (
      eventName: string,
      _occurrenceId: string,
      fields: Record<string, unknown>,
    ) => {
      fireEvents?.push(eventName);
      return Promise.resolve(onFire?.(sessionOwner, eventName, fields) ?? []);
    },
    close: () => Promise.resolve(),
  };
  return new HostedWorkspaceToolTurn(
    { baseUrl: 'http://127.0.0.1:1', token: 'test' },
    session,
    createManagedHarnessHandle(session),
    'prompt',
    async () => randomUUID(),
    messageFitsInline,
    undefined,
    {
      resources: session.resources,
      assertWritable: async () => undefined,
    },
    approval,
    {
      profile: 'hosted-workspace-shell/1',
      childAgents: {
        funnel: children,
        depth: 0,
        queueConsumption: (childRunId) => consumption.push(childRunId),
      },
      ...(owner === 'hooks'
        ? {
            hooks:
              sessionOwner as unknown as import('./hosted-hook-session.js').HostedHookSession,
          }
        : {
            mcp: sessionOwner as unknown as import('./hosted-mcp-session.js').HostedMcpSession,
          }),
    },
  );
}
