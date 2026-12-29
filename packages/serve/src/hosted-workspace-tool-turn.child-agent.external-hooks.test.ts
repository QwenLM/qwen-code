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
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  HookEventName,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedSkillCatalog } from './hosted-skill-catalog.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';

const broker = vi.hoisted(() => ({
  capabilityDigest: '',
  warm: vi.fn().mockResolvedValue(undefined),
  acquire: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  cancel: vi.fn().mockResolvedValue(undefined),
  registerPublisher: vi.fn().mockResolvedValue('1'),
  acknowledge: vi.fn().mockResolvedValue(undefined),
  hookControl: vi.fn(),
  authorizeLifecycle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    readonly runtimeSessionId = 'prompt';
    acquired = false;
    runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    get capabilityDigest() {
      return broker.capabilityDigest;
    }
    get externalPackageProcessRuntime() {
      return (
        this.capabilityDigest === MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
      );
    }
    get sharedLocalRuntime() {
      return false;
    }
    resolveCapabilities = async () => {};
    warm = broker.warm;
    acquire = async (...args: Parameters<typeof broker.acquire>) => {
      await broker.acquire(...args);
      this.acquired = true;
    };
    release = async (...args: Parameters<typeof broker.release>) => {
      await broker.release(...args);
      this.acquired = false;
    };
    cancel = broker.cancel;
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

beforeEach(async () => {
  vi.resetAllMocks();
  broker.capabilityDigest = MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST;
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

  root = await mkdtemp(path.join(tmpdir(), 'hosted-agent-external-hooks-'));
  sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from('{}'),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from('{}'),
      ),
      createdBy: 'test',
    },
  });
  children = new HostedChildAgentSession(
    { authority: session.authority, resources: session.resources },
    sessionKey,
  );
  await createManagedHarnessHandle(session).ensureCheckpoint();
});

afterEach(async () => {
  await session.close();
  await rm(root, { recursive: true, force: true });
});

it('admits and launches an external package child when the parent session has command Hooks', async () => {
  const hookPin = {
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
            ...hookPin,
            hooks: [
              {
                hookId: 'post-tool-command',
                eventName: HookEventName.PostToolUse,
                sequential: false,
                async: false,
                failClosed: true,
                onceKey: null,
                config: { type: HookType.Command },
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
  const hooks = new HostedHookSession(options, session, hookPin);
  await hooks.ensureReady();
  await hooks.acquire();
  broker.release.mockClear();

  const packagePin = {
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
    pin: packagePin,
    contributionsRef: await session.resources.publish(
      'managed-extension-contributions',
      Buffer.from('{}'),
    ),
    agentName: 'review:auditor',
    toolNames: [],
  };
  const consumption: string[] = [];
  const turn = new HostedWorkspaceToolTurn(
    options,
    session,
    createManagedHarnessHandle(session),
    'prompt',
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
          daemonPromptId: 'prompt',
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        },
        diagnostics,
      );
      return uuid;
    },
    () => true,
    undefined,
    {
      resources: session.resources,
      assertWritable: async () => undefined,
    },
    undefined,
    {
      profile: 'hosted-workspace-shell/1',
      hooks,
      childAgents: {
        funnel: children,
        publicChildren: true,
        externalPackageChildren: true,
        launchEnabled: () => true,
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
        depth: 0,
        queueConsumption: (childRunId) => consumption.push(childRunId),
      },
      extensionAgents: [
        {
          name: descriptor.agentName,
          tools: ['read_file', 'skill'],
          descriptor,
        },
      ],
      extensionConfig: {
        revision: 1,
        packages: [{ pin: packagePin, assetRoot: 'extension://review/' }],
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
  );
  turn.setChildModelRoute('model', {
    authType: 'openai',
    endpointDigest: 'a'.repeat(64),
    providerPin: 'b'.repeat(64),
  });

  try {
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

    const agentCall = {
      name: 'agent',
      callId: 'call-1',
      args: {
        description: 'extension audit',
        prompt: 'review the package',
        subagent_type: descriptor.agentName,
        run_in_background: false,
      },
      isClientInitiated: false,
      prompt_id: 'prompt',
    } as ToolCallRequestInfo;
    const completed: Promise<Part[]> = turn.execute(
      [agentCall],
      [
        {
          functionCall: {
            id: agentCall.callId,
            name: agentCall.name,
            args: agentCall.args,
          },
        },
      ],
      'model',
      new AbortController().signal,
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
    expect(consumption).toEqual(['prompt:call-1']);
    expect(hooks.mountHeld).toBe(true);
    expect(broker.release).not.toHaveBeenCalled();
  } finally {
    await turn.finish();
    await hooks.close();
  }
});
