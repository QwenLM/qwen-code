/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  PROMPT_ID,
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
import { HostedShellPublisher } from './hosted-shell-publisher.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';

const SHELL_PROFILE = 'hosted-workspace-shell/1';

function exampleCliRules(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `Bash(example-cli read ${index + 1})`,
  );
}

function shellCall(callId: string, command: string, promptId = PROMPT_ID) {
  const args = { command };
  return {
    call: {
      name: 'run_shell_command',
      callId,
      args,
      isClientInitiated: false,
      prompt_id: promptId,
    },
    part: {
      functionCall: {
        id: callId,
        name: 'run_shell_command',
        args,
      },
    },
  };
}

async function mockShellBroker(executedCommands: string[]): Promise<void> {
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'resolveCapabilities',
  ).mockResolvedValue();
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'readWorkspaceContext',
  ).mockResolvedValue(null);
  vi.spyOn(
    HostedWorkspaceBroker.prototype,
    'registerPublisher',
  ).mockResolvedValue('1');
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    },
  });
  const outcomeRef = await resources.publish(
    'managed-tool-outcome',
    Buffer.from('{}'),
  );
  const manifests = new Map<
    string,
    Awaited<ReturnType<typeof resources.publish>>
  >();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockImplementation(
    async (executionCallId, payloadJson) => {
      const parsed = JSON.parse(payloadJson) as {
        input?: { command?: string };
      };
      const command = String(parsed.input?.command ?? '');
      executedCommands.push(command);
      const manifest = await resources.publish(
        'managed-tool-result-manifest',
        Buffer.from(
          JSON.stringify({
            toolResult: 'managed-tool-result/1',
            type: 'manifest',
            tenantId: 'tenant',
            sessionId: SESSION_ID,
            turnId: PROMPT_ID,
            executionCallId,
            callId: executionCallId,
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
      manifests.set(executionCallId, manifest);
      return {
        executionStatus: 'success',
        responseParts: [{ text: `ok: ${command}` }],
        capture: {
          manifest,
          captureStatus: 'complete',
          captureReason: null,
          previewTruncated: false,
          deliveryStatus: 'pending',
        },
      } as never;
    },
  );
  vi.spyOn(HostedShellPublisher.prototype, 'receipt').mockImplementation(
    async (executionCallId) => ({
      executionCallId,
      manifest: manifests.get(executionCallId)!,
      deliveryStatus: 'committed',
      historyRevision: 1,
      outcomeRef,
    }),
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acknowledge').mockResolvedValue();
}

describe('Hosted Harness Session/Turn expanded permission rules', () => {
  useToolApprovals();
  afterEach(() => {
    state.approvalSelections.delete(SESSION_ID);
  });

  it('executes allowed commands from a 35-rule allow list while preserving deny > ask > allow in a real Turn', async () => {
    const executedCommands: string[] = [];
    await mockShellBroker(executedCommands);

    let allowedResponse = '';
    let deniedResponse = '';
    let askedResponse = '';
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const allowed35 = shellCall('call-allow-35', 'example-cli read 35');
      const allowedParts = await toolTurn!.execute(
        [allowed35.call],
        [allowed35.part],
        'test-model',
        signal,
      );
      allowedResponse = JSON.stringify(allowedParts);

      const denied33 = shellCall('call-deny-33', 'example-cli read 33');
      const deniedParts = await toolTurn!.execute(
        [denied33.call],
        [denied33.part],
        'test-model',
        signal,
      );
      deniedResponse = JSON.stringify(deniedParts);

      const asked34 = shellCall('call-ask-34', 'example-cli read 34');
      const askedParts = await toolTurn!.execute(
        [asked34.call],
        [asked34.part],
        'test-model',
        signal,
      );
      askedResponse = JSON.stringify(askedParts);
      return { text: 'done', model: 'test-model' };
    });

    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: SHELL_PROFILE,
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const permissionRules = {
      allow: exampleCliRules(35),
      ask: ['Bash(example-cli read 34)'],
      deny: ['Bash(example-cli read 33)'],
    };
    const approvalSelection = {
      mode: 'default' as const,
      revision: 1,
      permissionRules,
    };
    state.approvalSelections.set(SESSION_ID, approvalSelection);
    const prompt = [{ type: 'text', text: 'run scoped commands' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        approvalSelection,
      })
      .expect(202);

    let askRequestId = '';
    let askOptionsRef: unknown;
    await waitFor(async () => {
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      const requested = journal.events.filter(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      );
      expect(requested).toHaveLength(1);
      askRequestId = requested[0].payload['requestId'] as string;
      askOptionsRef = requested[0].payload['optionsRef'];
    });

    // Only the 35th allow rule executed automatically; 33 was denied and 34 paused for approval.
    expect(executedCommands).toEqual(['example-cli read 35']);
    expect(allowedResponse).toContain('ok: example-cli read 35');
    expect(deniedResponse).toContain('permission rules denied');
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const askOptions = JSON.parse(
      (
        await resources.read(
          askOptionsRef as Parameters<typeof resources.read>[0],
        )
      ).toString('utf8'),
    ) as {
      functionCallId?: string;
      toolName?: string;
      requiresHumanDecision?: boolean;
    };
    expect(askOptions).toMatchObject({
      functionCallId: 'call-ask-34',
      toolName: 'run_shell_command',
      requiresHumanDecision: true,
    });

    await headers(
      supertest(server).post(
        `/session/${SESSION_ID}/actions/${askRequestId}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        optionId: 'deny',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);

    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body).toMatchObject({ hasActivePrompt: false });
    });
    const settledJournal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    expect(
      settledJournal.events.findLast((event) => event.kind === 'turn.settled')
        ?.payload['outcome'],
    ).toBe('completed');
    expect(askedResponse).toContain('denied');
    expect(executedCommands).toEqual(['example-cli read 35']);
  });

  it('executes the 64th explicit allow rule in a real Turn without requesting approval', async () => {
    const executedCommands: string[] = [];
    await mockShellBroker(executedCommands);

    let allowed64Response = '';
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const allowed64 = shellCall('call-allow-64', 'example-cli read 64');
      const allowedParts = await toolTurn!.execute(
        [allowed64.call],
        [allowed64.part],
        'test-model',
        signal,
      );
      allowed64Response = JSON.stringify(allowedParts);
      return { text: 'done', model: 'test-model' };
    });

    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: SHELL_PROFILE,
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const approvalSelection = {
      mode: 'default' as const,
      revision: 1,
      permissionRules: {
        allow: exampleCliRules(64),
        ask: [],
        deny: [],
      },
    };
    state.approvalSelections.set(SESSION_ID, approvalSelection);
    const prompt = [{ type: 'text', text: 'run 64th rule' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        approvalSelection,
      })
      .expect(202);

    await waitFor(async () => {
      const status = await headers(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', clientId);
      expect(status.body).toMatchObject({ hasActivePrompt: false });
    });
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const requested = journal.events.filter(
      (event) =>
        event.kind === 'action.changed' &&
        event.payload['state'] === 'requested',
    );
    expect(requested).toEqual([]);
    expect(
      journal.events.findLast((event) => event.kind === 'turn.settled')
        ?.payload['outcome'],
    ).toBe('completed');
    expect(allowed64Response).toContain('ok: example-cli read 64');
    expect(executedCommands).toEqual(['example-cli read 64']);
  });

  it('rejects over-limit permission rules at HTTP Turn admission without running the model', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: SHELL_PROFILE,
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
      })
      .expect(200);
    const clientId = created.body.clientId as string;

    const prompt = [{ type: 'text', text: 'rejected turn' }];
    const digest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    const oversizedBytes = Array.from(
      { length: 35 },
      (_, index) => `Bash(cmd-${index + 1} ${'a'.repeat(240)})`,
    );
    const rejectedPayloads = [
      { allow: exampleCliRules(65), ask: [], deny: [] },
      { allow: exampleCliRules(64), ask: ['Write'], deny: [] },
      { allow: [], ask: exampleCliRules(33), deny: [] },
      { allow: [], ask: [], deny: exampleCliRules(33) },
      { allow: oversizedBytes, ask: [], deny: [] },
    ];

    for (const permissionRules of rejectedPayloads) {
      const response = await headers(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      )
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: digest,
          approvalSelection: {
            mode: 'default',
            revision: 1,
            permissionRules,
          },
        })
        .expect(400);
      expect(response.body.code).toBe('invalid_hosted_approval_selection');
    }
    expect(state.model).not.toHaveBeenCalled();
  });
});
