/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import type { Part } from '@google/genai';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { expect, vi } from 'vitest';
import {
  HookEventName,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedMcpControl,
  ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import { slowHostBudgetMs } from './support/test-utils/slow-test-host.js';

export const PLAN_WAIT_TIMEOUT_MS = slowHostBudgetMs(15_000, 45_000);
export const PLAN_TEST_TIMEOUT_MS = slowHostBudgetMs(60_000, 90_000);

export type PlanConfig =
  | 'baseline'
  | 'hooks'
  | 'mcp-definition'
  | 'mcp-settings'
  | 'hooks-and-mcp';

export const ALL_CONFIGS: readonly PlanConfig[] = [
  'baseline',
  'hooks',
  'mcp-definition',
  'mcp-settings',
  'hooks-and-mcp',
];

export const DEMO_PIN = {
  serverId: 'demo',
  serverRevision: 1,
  definitionDigest: 'a'.repeat(64),
};

export interface HookRun {
  event: unknown;
  hookId: string;
  toolName: unknown;
  toolInput: unknown;
  permissionMode: unknown;
}

export const readJournal = async () =>
  (
    await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    })
  ).events;

export const digestOf = (value: unknown) =>
  `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

export const hasMcpTool = (decls: readonly string[]) =>
  decls.some((name) => name.startsWith('mcp_'));

export const hasHookRun = (
  runs: readonly HookRun[],
  event: HookEventName,
  toolName: string,
  permissionMode?: string,
) =>
  runs.some(
    (r) =>
      r.event === event &&
      r.toolName === toolName &&
      (permissionMode === undefined || r.permissionMode === permissionMode),
  );

export function runTool(
  turn: HostedWorkspaceToolTurn,
  signal: AbortSignal,
  name: string,
  callId: string,
  args: Record<string, unknown>,
  promptId = PROMPT_ID,
): Promise<Part[]> {
  return turn.execute(
    [{ name, callId, args, isClientInitiated: false, prompt_id: promptId }],
    [{ functionCall: { id: callId, name, args } }],
    'test-model',
    signal,
  );
}

export async function sendPlanPrompt(
  server: Parameters<typeof supertest>[0],
  clientId: string,
  text: string,
  approvalSelection: Record<string, unknown>,
  promptId = PROMPT_ID,
) {
  const prompt = [{ type: 'text', text }];
  return headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
    .set('X-Qwen-Client-Id', clientId)
    .send({
      prompt,
      promptId,
      payloadDigest: digestOf(prompt),
      approvalSelection,
    });
}

export function mockWorkspaceAndMcp() {
  const brokerOwners = new Set<string>();
  const replies = new Map<string, ManagedMcpOperationView>();
  const executedTools: Array<{ toolName: string; input: unknown }> = [];
  const mcpControls: ManagedMcpControl[] = [];
  const runtime = {
    bindingId: 'binding',
    generation: '1',
    workspaceGeneration: '1',
  };

  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = runtime;
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      brokerOwners.add(this.runtimeSessionId);
      this.runtime = runtime;
      this.mcpParkable = true;
      this.provisionerKind = 'local-process';
    },
  );
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'authorizeLifecycle',
  ).mockResolvedValue();
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'activeHoldRuntimeSessionIds',
  ).mockResolvedValue([]);
  vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockImplementation(
    async () => randomUUID(),
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockImplementation(
    async (_id, payloadJson) => {
      const parsed = JSON.parse(payloadJson) as {
        toolName: string;
        input: unknown;
      };
      executedTools.push(parsed);
      return {
        executionStatus: 'success',
        responseParts: [{ text: `ok:${parsed.toolName}` }],
      };
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'mcpDefinitions').mockResolvedValue(
    [{ ...DEMO_PIN, transport: 'stdio' }],
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'control').mockImplementation(
    async function (this: HostedWorkspaceBroker, operation: ManagedMcpControl) {
      mcpControls.push(operation);
      if (!brokerOwners.has(this.runtimeSessionId))
        throw new Error('Runtime Session is not active in this Broker');
      if (operation.kind === 'mcp-status' || operation.kind === 'mcp-cancel')
        return (
          replies.get(operation.targetOperationId) ?? {
            operationId: operation.targetOperationId,
            state: 'outcome_unknown',
          }
        );
      if (operation.kind === 'mcp-configure') {
        const settled: ManagedMcpOperationView = {
          operationId: operation.operationId,
          state: 'settled',
          catalog: {
            serverId: operation.serverId,
            serverRevision: operation.serverRevision,
            definitionDigest: operation.definitionDigest,
            configRevision: operation.configRevision,
            connectionGeneration: operation.configRevision,
            catalogRevision: operation.configRevision,
            tools: [
              {
                name: 'lookup',
                description: 'Look up a record',
                inputSchema: {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                  required: ['query'],
                  additionalProperties: false,
                },
              },
            ],
            resources: [{ name: 'note', uri: 'memory://note' }],
            prompts: [],
            discovery: {
              tools: 'complete',
              resources: 'complete',
              prompts: 'complete',
            },
          },
        };
        replies.set(operation.operationId, settled);
        return settled;
      }
      if (operation.kind === 'mcp-discover')
        return {
          ...replies.get(operation.grant.operationId)!,
          operationId: operation.operationId,
        };
      return {
        operationId: operation.operationId,
        state: 'settled',
        response: { contents: [] },
      };
    },
  );
  return { executedTools, mcpControls };
}

export function mockHooks(
  respond?: (entry: HookRun) => HookOutput | undefined,
  sequentialPermission = false,
) {
  const executions: HookRun[] = [];
  const hookEntry = (
    eventName: HookEventName,
    hookId: string = eventName,
    sequential = false,
  ) => ({
    hookId,
    eventName,
    sequential,
    async: false,
    failClosed: true,
    onceKey: null,
    config: { type: 'command' as const },
  });
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    async (operation) => {
      if (operation.kind === 'hook-catalog') {
        return {
          operationId: operation.operationId,
          state: 'settled',
          catalog: {
            ...operation.pin,
            hooks: [
              hookEntry(HookEventName.PreToolUse),
              hookEntry(HookEventName.PostToolUse),
              hookEntry(HookEventName.PostToolUseFailure),
              ...(sequentialPermission
                ? ['perm-1', 'perm-2'].map((id) =>
                    hookEntry(HookEventName.PermissionRequest, id, true),
                  )
                : [hookEntry(HookEventName.PermissionRequest)]),
            ],
          },
        };
      }
      let output: HookOutput | undefined;
      if (operation.kind === 'hook-execute') {
        const entry: HookRun = {
          event: operation.input['hook_event_name'],
          hookId: operation.hookId,
          toolName: Reflect.get(operation.input, 'tool_name'),
          toolInput: Reflect.get(operation.input, 'tool_input'),
          permissionMode: Reflect.get(operation.input, 'permission_mode'),
        };
        executions.push(entry);
        output = respond?.(entry);
      }
      return {
        operationId: operation.operationId,
        state: 'settled',
        result: {
          success: true,
          outcome: 'success',
          duration: 0,
          ...(output ? { output } : {}),
        },
      };
    },
  );
  return executions;
}

export async function openConfiguredSession(
  config: PlanConfig,
  approvalMode: 'default' | 'yolo' = 'yolo',
  suspensionOptions?: Parameters<typeof app>[3],
) {
  const server = await app(true, undefined, true, suspensionOptions);
  const hasHooks = config === 'hooks' || config === 'hooks-and-mcp';
  const hasDefMcp = config === 'mcp-definition' || config === 'hooks-and-mcp';
  const definition = {
    managedSessionStore: store(),
    toolProfile: 'hosted-workspace-shell/1',
    approvalMode,
    approvalTimeoutMs: 60_000,
    lifecycleProtocolVersion: 2,
    ...(hasHooks ? { hookCatalog: hookPin } : {}),
    ...(hasDefMcp ? { mcpServers: [DEMO_PIN] } : {}),
  };
  const created = await headers(supertest(server).post('/session'))
    .send({ sessionId: SESSION_ID, sessionScope: 'thread', ...definition })
    .expect(200);
  const clientId = created.body.clientId as string;
  if (config === 'mcp-settings') {
    await headers(
      supertest(server).post(`/session/${SESSION_ID}/mcp/management`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        operationId: randomUUID(),
        actorKey: 'c'.repeat(64),
        action: 'add',
        serverId: 'demo',
        expectedRevision: 0,
        server: DEMO_PIN,
      })
      .expect(202);
  }
  return { server, clientId, definition };
}

export async function waitForAction(seenIds: Set<string>): Promise<string> {
  let requestId = '';
  await vi.waitFor(
    async () => {
      const match = (await readJournal()).find(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested' &&
          !seenIds.has(String(event.payload['requestId'])),
      );
      expect(match).toBeDefined();
      requestId = String(match!.payload['requestId']);
    },
    { timeout: PLAN_WAIT_TIMEOUT_MS },
  );
  seenIds.add(requestId);
  return requestId;
}

export async function resolveAction(
  server: Parameters<typeof supertest>[0],
  clientId: string,
  requestId: string,
  optionId: 'allow' | 'deny',
) {
  await vi.waitFor(
    async () => {
      const res = await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requestId}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          optionId,
          inputRevision: 1,
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
        });
      expect(res.status).toBe(200);
    },
    { timeout: PLAN_WAIT_TIMEOUT_MS },
  );
}

export async function resolveNextAction(
  server: Parameters<typeof supertest>[0],
  clientId: string,
  seenIds: Set<string>,
  optionId: 'allow' | 'deny',
) {
  const id = await waitForAction(seenIds);
  await resolveAction(server, clientId, id, optionId);
}

export async function waitForTurnSettled(
  server?: Parameters<typeof supertest>[0],
  clientId?: string,
  promptId = PROMPT_ID,
) {
  await vi.waitFor(
    async () => {
      expect(
        (await readJournal()).some(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === promptId,
        ),
      ).toBe(true);
      if (server && clientId) {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      }
    },
    { timeout: PLAN_WAIT_TIMEOUT_MS },
  );
}
