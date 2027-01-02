/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SESSION_ID,
  app,
  headers,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  useToolApprovals,
  waitFor,
} from './hosted-harness-session-approvals.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';

const PINNED_DEFINITION = {
  agentId: `agent_${'a'.repeat(32)}`,
  revision: '1',
  digest: 'b'.repeat(64),
};

const EXTERNAL_PROFILES = [
  'hosted-workspace-external-files/1',
  'hosted-workspace-external-shell/1',
] as const;

function payloadDigest(prompt: ReadonlyArray<{ type: 'text'; text: string }>) {
  return `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
}

async function mockExternalShellExecution(turnId: string, callId: string) {
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: key,
  });
  const manifest = await resources.publish(
    'managed-tool-result-manifest',
    Buffer.from(
      JSON.stringify({
        toolResult: 'managed-tool-result/1',
        type: 'manifest',
        tenantId: key.tenantId,
        sessionId: SESSION_ID,
        turnId,
        executionCallId: `shell-execution-${callId}`,
        callId,
        invocationDigest: 'digest',
        bindingGeneration: '1',
        captureId: randomUUID(),
        revision: 1,
        executionStatus: 'success',
        exitCode: 0,
        signal: null,
        captureScope: 'process_pipes',
        capturePolicy: 'complete_required',
        captureStatus: 'complete',
        captureReason: null,
        upstreamTruncated: false,
        contents: ['stdout', 'stderr'].map((streamId) => ({
          streamId,
          role: streamId,
          mimeType: 'application/octet-stream',
          state: 'sealed',
          byteLength: 0,
          digest: createHash('sha256').update('').digest('hex'),
          missingRanges: [],
          body: { pages: [] },
        })),
      }),
    ),
  );
  const envelope = {
    executionStatus: 'success' as const,
    responseParts: [{ text: 'shell ok' }],
    capture: {
      manifest,
      captureStatus: 'complete' as const,
      captureReason: null,
      previewTruncated: false,
      deliveryStatus: 'pending' as const,
    },
  };
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding-1',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'prepareV3').mockResolvedValue({
    executionCallId: `shell-execution-${callId}`,
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  const executeV3 = vi
    .spyOn(HostedWorkspaceBroker.prototype, 'executeV3')
    .mockResolvedValue(envelope);
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'acknowledgeV3',
  ).mockResolvedValue();
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'registerPublisher',
  ).mockResolvedValue('1');
  state.publicationRequest.mockImplementation(
    async (
      resourceStore: LocalManagedSessionResourceStore,
      route: string,
      body: unknown,
    ) => {
      if (route === '/grants') return { state: 'OPEN' };
      if (route === '/receipts/verify') return body;
      if (route.endsWith('/finished')) return { result: envelope };
      if (route.endsWith('/admissions/prepare'))
        return resourceStore.publish(
          'managed-tool-outcome',
          Buffer.from(JSON.stringify(body)),
        );
      throw new Error(`Unexpected publication route ${route}`);
    },
  );
  return executeV3;
}

async function requestedActionIds(): Promise<string[]> {
  const journal = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  return journal.events
    .filter(
      (event) =>
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested',
    )
    .map((event) => event.payload['requestId'] as string);
}

async function readSavedDefinition(): Promise<Record<string, unknown>> {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const journal = await LocalJsonlManagedSessionJournalStore.read({
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    runtimeBaseDir: state.root,
    sessionKey,
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey,
  });
  expect(journal.header).toBeDefined();
  const bytes = await resources.read(journal.header!.definitionRef);
  return JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
}

describe('Hosted Harness external-profile published AgentDefinition approval selection', () => {
  useToolApprovals();

  afterEach(() => {
    state.approvalSelections.clear();
    state.approvalQueries.length = 0;
  });

  it.each(EXTERNAL_PROFILES)(
    'round-trips default -> auto-edit -> default and preserves pinned definition across reconnect (%s)',
    async (toolProfile) => {
      const isShell = toolProfile === 'hosted-workspace-external-shell/1';
      let server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile,
          approvalMode: 'default',
          ...(isShell ? { captureBytes: 1024 * 1024 } : {}),
          agentDefinition: {
            ...PINNED_DEFINITION,
            model: { id: 'configured' },
          },
        })
        .expect(200);
      let clientId = created.body.clientId as string;

      const waitIdle = () =>
        waitFor(async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.hasActivePrompt).toBe(false);
        });

      const resolveAction = async (
        requestId: string,
        optionId: 'allow' | 'deny',
      ) => {
        // requestedActionIds() reads the JSONL journal on disk, which can become visible
        // one microtask before authority indexes the action in memory.
        await waitFor(async () => {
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
        });
      };

      const expectedTools = [
        'read_file',
        'write_file',
        'edit',
        ...(isShell ? ['run_shell_command'] : []),
        'glob',
      ];
      const advertised = new Map<string, Array<string | undefined>>();
      const runToolCall = (
        callName: 'write_file' | 'run_shell_command',
        args: Record<string, unknown>,
        promptId: string,
      ) => {
        state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
          advertised.set(
            promptId,
            (await toolTurn!.declarations(signal)).map((tool) => tool.name),
          );
          const call = {
            name: callName,
            callId: `call_${randomUUID()}`,
            args,
            isClientInitiated: false,
            prompt_id: promptId,
          };
          await toolTurn!.execute(
            [call],
            [
              {
                functionCall: {
                  id: call.callId,
                  name: call.name,
                  args: call.args,
                },
              },
            ],
            'configured',
            signal,
          );
          return { text: `ran ${callName}`, model: 'configured' };
        });
      };

      // Turn 1: initial default mode asks for write_file approval.
      const prompt1Id = randomUUID();
      const prompt1 = [{ type: 'text' as const, text: 'turn 1 default' }];
      runToolCall(
        'write_file',
        { file_path: 'a.txt', content: 'v1' },
        prompt1Id,
      );
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt: prompt1,
          promptId: prompt1Id,
          payloadDigest: payloadDigest(prompt1),
        })
        .expect(202);
      let actions: string[] = [];
      await waitFor(async () => {
        actions = await requestedActionIds();
        expect(actions).toHaveLength(1);
      });
      await resolveAction(actions[0]!, 'allow');
      await waitIdle();
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);

      // Turn 2: auto-edit (revision 1) runs write_file without asking.
      const prompt2Id = randomUUID();
      const prompt2 = [{ type: 'text' as const, text: 'turn 2 auto-edit' }];
      const turn2Request = {
        prompt: prompt2,
        promptId: prompt2Id,
        payloadDigest: payloadDigest(prompt2),
        approvalSelection: { mode: 'auto-edit' as const, revision: 1 },
      };
      runToolCall(
        'write_file',
        { file_path: 'b.txt', content: 'v2' },
        prompt2Id,
      );
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send(turn2Request)
        .expect(202);
      await waitIdle();
      expect(await requestedActionIds()).toHaveLength(1);
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(2);

      // On external-shell/1, run_shell_command still asks even under auto-edit.
      let expectedActionsAfterTurn2 = 1;
      if (isShell) {
        const shellPromptId = randomUUID();
        const shellPrompt = [
          { type: 'text' as const, text: 'turn 2b shell under auto-edit' },
        ];
        runToolCall('run_shell_command', { command: 'echo hi' }, shellPromptId);
        await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .set('X-Qwen-Client-Id', clientId)
          .send({
            prompt: shellPrompt,
            promptId: shellPromptId,
            payloadDigest: payloadDigest(shellPrompt),
            approvalSelection: { mode: 'auto-edit', revision: 1 },
          })
          .expect(202);
        await waitFor(async () => {
          actions = await requestedActionIds();
          expect(actions).toHaveLength(2);
        });
        await resolveAction(actions[1]!, 'deny');
        await waitIdle();
        expectedActionsAfterTurn2 = 2;
        expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(
          2,
        );
      }

      // Reconnect on a fresh Harness instance: pinned definition must match, replay checks selection.
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
      server = await app(true);
      await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          toolProfile,
          ...(isShell ? { captureBytes: 1024 * 1024 } : {}),
          agentDefinition: { ...PINNED_DEFINITION, revision: '2' },
        })
        .expect(409);

      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          toolProfile,
          ...(isShell ? { captureBytes: 1024 * 1024 } : {}),
          agentDefinition: PINNED_DEFINITION,
        })
        .expect(200);
      clientId = loaded.body.clientId as string;

      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          ...turn2Request,
          approvalSelection: { mode: 'default', revision: 2 },
        })
        .expect(409);
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send(turn2Request)
        .expect(202);

      // Turn 3: switching back to default (revision 2) after reconnect asks for write_file again.
      const prompt3Id = randomUUID();
      const prompt3 = [{ type: 'text' as const, text: 'turn 3 back default' }];
      runToolCall(
        'write_file',
        { file_path: 'c.txt', content: 'v3' },
        prompt3Id,
      );
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt: prompt3,
          promptId: prompt3Id,
          payloadDigest: payloadDigest(prompt3),
          approvalSelection: { mode: 'default', revision: 2 },
        })
        .expect(202);
      await waitFor(async () => {
        actions = await requestedActionIds();
        expect(actions).toHaveLength(expectedActionsAfterTurn2 + 1);
      });
      await resolveAction(actions[expectedActionsAfterTurn2]!, 'allow');
      await waitIdle();
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(3);
      expect(advertised.size).toBe(isShell ? 4 : 3);
      for (const tools of advertised.values()) {
        expect(tools).toEqual(expectedTools);
      }
      // Saved managed-definition keeps the original pinned definition and initial creation policy.
      expect(await readSavedDefinition()).toMatchObject({
        toolProfile,
        approvalMode: 'default',
        agentDefinition: {
          ...PINNED_DEFINITION,
          model: { id: 'configured' },
        },
      });
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
    },
  );

  it('admits yolo and auto on external-shell while refusing planMode on both external profiles', async () => {
    const server = await app(true);
    const createdShell = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-external-shell/1',
        approvalMode: 'default',
        captureBytes: 1024 * 1024,
        agentDefinition: { ...PINNED_DEFINITION, model: { id: 'configured' } },
      })
      .expect(200);
    const shellClientId = createdShell.body.clientId as string;
    const prompt = [{ type: 'text' as const, text: 'approval selection' }];
    const shellPlanRefused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', shellClientId)
      .send({
        prompt,
        promptId: randomUUID(),
        payloadDigest: payloadDigest(prompt),
        approvalSelection: { mode: 'default', revision: 1, planMode: true },
      });
    expect(shellPlanRefused.status).toBe(400);
    expect(shellPlanRefused.body.code).toBe(
      'invalid_hosted_approval_selection',
    );
    expect(state.model).not.toHaveBeenCalled();

    const yoloPromptId = randomUUID();
    const yoloCallId = `call_${randomUUID()}`;
    const executeV3 = await mockExternalShellExecution(
      yoloPromptId,
      yoloCallId,
    );
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'run_shell_command',
        callId: yoloCallId,
        args: { command: 'echo yolo' },
        isClientInitiated: false,
        prompt_id: yoloPromptId,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'configured',
        signal,
      );
      return { text: 'shell yolo ok', model: 'configured' };
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', shellClientId)
      .send({
        prompt,
        promptId: yoloPromptId,
        payloadDigest: payloadDigest(prompt),
        approvalSelection: { mode: 'yolo', revision: 1 },
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', shellClientId);
      expect(status.body.hasActivePrompt).toBe(false);
    });
    expect(await requestedActionIds()).toHaveLength(0);
    expect(executeV3).toHaveBeenCalledTimes(1);

    const autoPromptId = randomUUID();
    const autoCallId = `call_${randomUUID()}`;
    const autoExecuteV3 = await mockExternalShellExecution(
      autoPromptId,
      autoCallId,
    );
    autoExecuteV3.mockClear();
    const classify = vi.fn().mockResolvedValue({
      shouldBlock: false,
      reason: 'safe read-only shell command',
      model: 'classifier',
      stage: 'fast' as const,
      durationMs: 1,
    });
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      toolTurn!.setPermissionClassifier(classify);
      const call = {
        name: 'run_shell_command',
        callId: autoCallId,
        args: { command: 'df -h' },
        isClientInitiated: false,
        prompt_id: autoPromptId,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'configured',
        signal,
      );
      return { text: 'shell auto ok', model: 'configured' };
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', shellClientId)
      .send({
        prompt,
        promptId: autoPromptId,
        payloadDigest: payloadDigest(prompt),
        approvalSelection: { mode: 'auto', revision: 2 },
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', shellClientId);
      expect(status.body.hasActivePrompt).toBe(false);
    });
    expect(classify).toHaveBeenCalledTimes(1);
    expect(await requestedActionIds()).toHaveLength(0);
    expect(autoExecuteV3).toHaveBeenCalledTimes(1);

    const filesSessionId = randomUUID();
    const createdFiles = await headers(supertest(server).post('/session'))
      .send({
        sessionId: filesSessionId,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-external-files/1',
        approvalMode: 'default',
        agentDefinition: { ...PINNED_DEFINITION, model: { id: 'configured' } },
      })
      .expect(200);
    const planRefused = await headers(
      supertest(server).post(`/session/${filesSessionId}/prompt`),
    )
      .set('X-Qwen-Client-Id', createdFiles.body.clientId as string)
      .send({
        prompt,
        promptId: randomUUID(),
        payloadDigest: payloadDigest(prompt),
        approvalSelection: { mode: 'default', revision: 1, planMode: true },
      });
    expect(planRefused.status).toBe(400);
    expect(planRefused.body.code).toBe('invalid_hosted_approval_selection');

    state.model.mockResolvedValueOnce({ text: 'yolo ok', model: 'configured' });
    await headers(supertest(server).post(`/session/${filesSessionId}/prompt`))
      .set('X-Qwen-Client-Id', createdFiles.body.clientId as string)
      .send({
        prompt,
        promptId: randomUUID(),
        payloadDigest: payloadDigest(prompt),
        approvalSelection: { mode: 'yolo', revision: 1 },
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${filesSessionId}/status`),
      ).set('X-Qwen-Client-Id', createdFiles.body.clientId as string);
      expect(status.body.hasActivePrompt).toBe(false);
    });
    expect(state.model).toHaveBeenCalledTimes(3);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', shellClientId)
      .expect(204);
    await headers(supertest(server).post(`/session/${filesSessionId}/detach`))
      .set('X-Qwen-Client-Id', createdFiles.body.clientId as string)
      .expect(204);
  });

  it.each(EXTERNAL_PROFILES)(
    'live approval change to auto-edit permits a pending write_file on %s',
    async (toolProfile) => {
      const isShell = toolProfile === 'hosted-workspace-external-shell/1';
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile,
          approvalMode: 'default',
          ...(isShell ? { captureBytes: 1024 * 1024 } : {}),
          agentDefinition: {
            ...PINNED_DEFINITION,
            model: { id: 'configured' },
          },
        })
        .expect(200);
      const clientId = created.body.clientId as string;
      const promptId = randomUUID();
      const prompt = [{ type: 'text' as const, text: 'live upgrade' }];
      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const call = {
          name: 'write_file',
          callId: `call_${randomUUID()}`,
          args: { file_path: 'live.txt', content: 'live' },
          isClientInitiated: false,
          prompt_id: promptId,
        };
        await toolTurn!.execute(
          [call],
          [
            {
              functionCall: {
                id: call.callId,
                name: call.name,
                args: call.args,
              },
            },
          ],
          'configured',
          signal,
        );
        return { text: 'live done', model: 'configured' };
      });
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId,
          payloadDigest: payloadDigest(prompt),
        })
        .expect(202);
      await waitFor(async () => {
        expect(await requestedActionIds()).toHaveLength(1);
      });
      state.approvalSelections.set(SESSION_ID, {
        mode: 'auto-edit',
        revision: 1,
      });
      await waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      });
      expect(HostedWorkspaceBroker.prototype.execute).toHaveBeenCalledTimes(1);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
    },
  );

  it('live approval polling on external-shell permits a pending run_shell_command when switched to yolo', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-external-shell/1',
        approvalMode: 'default',
        captureBytes: 1024 * 1024,
        agentDefinition: {
          ...PINNED_DEFINITION,
          model: { id: 'configured' },
        },
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const promptId = randomUUID();
    const callId = `call_${randomUUID()}`;
    const executeV3 = await mockExternalShellExecution(promptId, callId);
    const prompt = [{ type: 'text' as const, text: 'live shell yolo' }];
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'run_shell_command',
        callId,
        args: { command: 'echo live-yolo' },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'configured',
        signal,
      );
      return { text: 'live yolo done', model: 'configured' };
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId,
        payloadDigest: payloadDigest(prompt),
      })
      .expect(202);
    let actions: string[] = [];
    await waitFor(async () => {
      actions = await requestedActionIds();
      expect(actions).toHaveLength(1);
    });
    const queriesBefore = state.approvalQueries.length;
    state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 1 });
    await waitFor(async () => {
      expect(state.approvalQueries.length).toBeGreaterThan(queriesBefore);
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    expect(executeV3).toHaveBeenCalledTimes(1);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
  });

  it('built-in external-shell session created with yolo executes run_shell_command without approval', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-external-shell/1',
        approvalMode: 'yolo',
        captureBytes: 1024 * 1024,
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    const promptId = randomUUID();
    const callId = `call_${randomUUID()}`;
    const executeV3 = await mockExternalShellExecution(promptId, callId);
    const prompt = [{ type: 'text' as const, text: 'initial yolo shell' }];
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'run_shell_command',
        callId,
        args: { command: 'echo initial-yolo' },
        isClientInitiated: false,
        prompt_id: promptId,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'configured',
        signal,
      );
      return { text: 'initial yolo done', model: 'configured' };
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId,
        payloadDigest: payloadDigest(prompt),
      })
      .expect(202);
    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body.hasActivePrompt).toBe(false);
    });
    expect(await requestedActionIds()).toHaveLength(0);
    expect(executeV3).toHaveBeenCalledTimes(1);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
  });
});
