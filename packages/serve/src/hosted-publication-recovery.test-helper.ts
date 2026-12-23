/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Part } from '@google/genai';
import supertest from 'supertest';
import { expect, vi } from 'vitest';
import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  domainEnablement,
} from './hosted-harness-session.test-helper.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedTeamSession } from './hosted-team-session.js';

export function killHarnessOnToolResult(toolName: string) {
  const originalWrite = ManagedSessionRecordSink.prototype.write;
  let killed = false;
  vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
    async function (this: ManagedSessionRecordSink, item) {
      if (
        !killed &&
        item.type === 'tool_result' &&
        JSON.stringify(item.message).includes(JSON.stringify(toolName))
      ) {
        killed = true;
        throw new Error('Harness killed');
      }
      return originalWrite.call(this, item);
    },
  );

  return () => killed;
}

export async function crashPublicationTurn(
  sibling: 'task_create' | 'agent' | 'agent-unnamed' | 'agent-before-join',
) {
  domainEnablement.childRun = true;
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
        turnId: PROMPT_ID,
        executionCallId: 'shell-execution',
        callId: 'model-shell-call',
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
    responseParts: [{ text: 'hi' }],
    capture: {
      manifest,
      captureStatus: 'complete' as const,
      captureReason: null,
      previewTruncated: false,
      deliveryStatus: 'pending' as const,
    },
  };
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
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
    executionCallId: 'shell-execution',
    runtimeBindingId: 'binding-1',
    bindingGeneration: '1',
  });
  vi.spyOn(HostedWorkspaceBroker.prototype, 'executeV3').mockResolvedValue(
    envelope,
  );
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'acknowledgeV3',
  ).mockResolvedValue();
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'registerPublisher',
  ).mockResolvedValue('1');
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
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
      throw new Error('Unexpected publication route ' + route);
    },
  );
  const first = await app(true);
  const created = await headers(supertest(first).post('/session')).send({
    sessionId: SESSION_ID,
    sessionScope: 'thread',
    managedSessionStore: store(),
    toolProfile: 'hosted-workspace-shell/1',
    captureBytes: 1024 * 1024,
  });
  expect(created.status).toBe(200);
  const clientId = created.body.clientId as string;

  let killed: () => boolean;
  if (sibling === 'agent-before-join') {
    const join = vi
      .spyOn(HostedTeamSession.prototype, 'join')
      .mockRejectedValueOnce(new Error('Harness killed'));
    killed = () => join.mock.calls.length > 0;
  } else {
    killed = killHarnessOnToolResult(
      sibling === 'agent-unnamed' ? 'agent' : sibling,
    );
  }
  const teamCall = [
    {
      name: 'team_create',
      callId: 'call-0',
      args: { team_name: 'review' },
      isClientInitiated: false,
      prompt_id: PROMPT_ID,
    },
  ];
  const siblingCall =
    sibling === 'task_create'
      ? {
          name: 'task_create',
          callId: 'call-2',
          args: { subject: 'Audit the auth module', description: 'd' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        }
      : {
          name: 'agent',
          callId: 'call-2',
          args: {
            description: 'audit auth',
            prompt: 'audit the auth module',
            ...(sibling === 'agent-unnamed' ? {} : { name: 'alice' }),
          },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
  const batch = [
    {
      name: 'run_shell_command',
      callId: 'model-shell-call',
      args: { command: 'printf hi' },
      isClientInitiated: false,
      prompt_id: PROMPT_ID,
    },
    siblingCall,
    // A team call after the crash point never runs: it commits nothing.
    {
      name: 'task_create',
      callId: 'call-3',
      args: { subject: 'Fix the auth module', description: 'f' },
      isClientInitiated: false,
      prompt_id: PROMPT_ID,
    },
  ];
  state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
    await toolTurn!.declarations(signal);
    await toolTurn!.execute(
      teamCall,
      teamCall.map((call) => ({
        functionCall: {
          id: call.callId,
          name: call.name,
          args: call.args,
        },
      })),
      'test-model',
      signal,
    );
    const answers = await toolTurn!.execute(
      batch,
      batch.map((call) => ({
        functionCall: {
          id: call.callId,
          name: call.name,
          args: call.args,
        },
      })),
      'test-model',
      signal,
    );
    void answers;
    return { text: 'done', model: 'test-model' };
  });
  const prompt = [{ type: 'text', text: 'shell then sibling' }];
  await headers(supertest(first).post(`/session/${SESSION_ID}/prompt`))
    .set('X-Qwen-Client-Id', clientId)
    .send({
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    })
    .expect(202);
  await vi.waitFor(
    async () => {
      const status = await headers(
        supertest(first).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body.hasActivePrompt).toBe(false);
      expect(status.body.recoveryBlocked).toBe(true);
    },
    { timeout: settleTimeoutMs() },
  );

  expect(killed()).toBe(true);
  if (sibling !== 'agent-before-join')
    vi.mocked(ManagedSessionRecordSink.prototype.write).mockRestore();
  await headers(supertest(first).delete(`/session/${SESSION_ID}`));
  return key;
}

export async function resumePublicationTurn() {
  let resumed: Part[] | undefined;
  state.model.mockImplementationOnce(async (input) => {
    resumed = [
      ...((input as { resumeFromToolResults?: Part[] }).resumeFromToolResults ??
        []),
    ];
    return { text: 'resumed', model: 'test-model' };
  });
  const second = await app(true);
  const loaded = await headers(
    supertest(second).post(`/session/${SESSION_ID}/load`),
  ).send({ managedSessionStore: store() });
  expect(loaded.status).toBe(200);
  await vi.waitFor(() => expect(resumed).toBeDefined(), {
    timeout: settleTimeoutMs(),
  });
  // An empty replay is defined too: pin that the load really passed
  // the journaled siblings through, by the batch's own call ids.
  for (const id of ['model-shell-call', 'call-2', 'call-3'])
    expect(resumed!.some((part) => part.functionResponse?.id === id)).toBe(
      true,
    );
  expect(
    JSON.stringify(
      resumed!.find((part) => part.functionResponse?.id === 'call-3')
        ?.functionResponse?.response,
    ),
  ).toContain('The tool call never ran');
  return { second, loaded, resumed: resumed! };
}
