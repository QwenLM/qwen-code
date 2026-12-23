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
import { afterEach, describe, expect, it } from 'vitest';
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

      const runToolCall = (
        callName: 'write_file' | 'run_shell_command',
        args: Record<string, unknown>,
        promptId: string,
      ) => {
        state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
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

  it('refuses non-asking modes on external-shell and planMode on both external profiles', async () => {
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
    const prompt = [{ type: 'text' as const, text: 'rejected selection' }];
    for (const badSelection of [
      { mode: 'yolo', revision: 1 },
      { mode: 'auto', revision: 1 },
      { mode: 'default', revision: 1, planMode: true },
    ]) {
      const refused = await headers(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      )
        .set('X-Qwen-Client-Id', createdShell.body.clientId as string)
        .send({
          prompt,
          promptId: randomUUID(),
          payloadDigest: payloadDigest(prompt),
          approvalSelection: badSelection,
        });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('invalid_hosted_approval_selection');
    }
    expect(state.model).not.toHaveBeenCalled();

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
    expect(state.model).toHaveBeenCalledTimes(1);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', createdShell.body.clientId as string)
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

  it('live approval polling on external-shell fails closed on a non-asking store mode', async () => {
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
    const prompt = [{ type: 'text' as const, text: 'live shell guard' }];
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'run_shell_command',
        callId: `call_${randomUUID()}`,
        args: { command: 'echo guard' },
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
      return { text: 'guarded', model: 'configured' };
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
        recoveryBlocked: true,
      });
    });
    // Non-asking live mode fails closed and never executes run_shell_command.
    expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
  });
});
