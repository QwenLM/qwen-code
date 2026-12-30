/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookApp,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';

/** Runs one Turn and returns the options its input record was written with. */
async function inputWriteOptions(
  server: Server,
  clientId: string,
  prompt: Array<Record<string, unknown>>,
) {
  const write = vi.spyOn(ManagedSessionRecordSink.prototype, 'write');
  await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
    .set('X-Qwen-Client-Id', clientId)
    .send({
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    })
    .expect(202);
  await vi.waitFor(
    () =>
      expect(
        write.mock.calls.some(([record]) => record.subtype === 'turn_result'),
      ).toBe(true),
    { timeout: settleTimeoutMs() },
  );
  const inputs = write.mock.calls.filter(
    ([record]) => record.type === 'user' && record.daemonPromptId === PROMPT_ID,
  );
  expect(inputs).toHaveLength(1);
  return inputs[0]![2];
}

describe('Hosted Harness Turn-start commit batching', () => {
  useHostedTextSession();

  const text = [{ type: 'text', text: 'hello' }];
  const open = async (fields: Record<string, unknown> = {}) => {
    const server = await app();
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...fields,
      })
      .expect(200);
    return { server, clientId: created.body.clientId as string };
  };

  it('holds the input record for the model attempt behind it', async () => {
    const { server, clientId } = await open();
    expect(await inputWriteOptions(server, clientId, text)).toEqual({
      batchWithNext: true,
    });
  });

  it('commits the input record of a workflow Turn before the workflow runs', async () => {
    const script =
      'export const meta = { name: "audit", description: "d" };\nreturn 1;';
    const parent = '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1';
    const { server, clientId } = await open({
      lineage: {
        parentSessionId: parent,
        rootSessionId: parent,
        parentChildRunId: 'run-1',
        depth: 1,
      },
    });
    const launch = {
      type: 'workflow_launch',
      definition: {
        definitionId: 'workflow/audit',
        definitionRevision: 1,
        definitionDigest: createHash('sha256').update(script).digest('hex'),
      },
      script,
    };
    expect(await inputWriteOptions(server, clientId, [launch])).toBeUndefined();
  });

  it('holds the input record in a Session with Hooks', async () => {
    const { server, clientId } = await hookApp('hosted-workspace-shell/1');
    expect(await inputWriteOptions(server, clientId, text)).toEqual({
      batchWithNext: true,
    });
  });

  // A crash loses held commits: the input is accepted, its record is not stored.
  it.each([
    {
      load: 'a drive takeover',
      fields: { driveRuntimeRecovery: true },
      expected: { status: 200, reason: undefined, settled: ['completed'] },
    },
    {
      load: 'a cancellation',
      fields: { driveRuntimeRecovery: true, cancellationTakeover: true },
      expected: { status: 200, reason: undefined, settled: ['cancelled'] },
    },
  ])(
    'answers $load alike whether or not a crash lost the held input record',
    async ({ fields, expected }) => {
      const answers = [];
      for (const recorded of [true, false]) {
        const sessionId = randomUUID();
        const sessionKey = {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId,
        };
        const transcriptPath = path.join(state.root, `${sessionId}.jsonl`);
        const resources = LocalManagedSessionResourceStore.create({
          runtimeBaseDir: state.root,
          sessionKey,
        });
        const publish = (kind: string, body: unknown) =>
          resources.publish(kind, Buffer.from(JSON.stringify(body)));
        const managed = await openManagedSession({
          runtimeBaseDir: state.root,
          transcriptPath: '',
          sessionId,
          sessionKey,
          cwd: state.root,
          version: 'hosted-harness/1',
          workerId: BOOT_ID,
          activationLeaseDurationMs: 60_000,
          journalStore: new LocalJsonlManagedSessionJournalStore({
            runtimeBaseDir: state.root,
            sessionId,
            transcriptPath,
          }),
          resourceStore: resources,
          create: {
            definitionRef: await publish('managed-definition', {
              engine: 'managed',
              sessionId,
            }),
            rootSnapshotRef: await publish('managed-root', { cwd: state.root }),
            createdBy: 'hosted-harness',
          },
        });
        const contentRef = await publish('managed-input', text);
        await managed.authority.submitInput(
          {
            operation: 'submitInput',
            commandId: PROMPT_ID,
            sessionKey,
            contentDigest: contentRef.digest,
          },
          {
            inputId: PROMPT_ID,
            turnId: PROMPT_ID,
            source: 'hosted-harness',
            contentRef,
            admissionRef: await publish('managed-admission', {}),
            deadline: null,
            wakeReason: 'input',
          },
        );
        await createManagedHarnessHandle(managed).ensureRunnable();
        if (recorded)
          await managed.sink.write({
            uuid: randomUUID(),
            parentUuid: null,
            sessionId,
            timestamp: new Date().toISOString(),
            cwd: state.root,
            version: 'hosted-harness/1',
            type: 'user',
            daemonPromptId: PROMPT_ID,
            message: { role: 'user', parts: [{ text: 'hello' }] },
          });
        await managed.close();
        const loaded = await headers(
          supertest(await app()).post(`/session/${sessionId}/load`),
        ).send({ managedSessionStore: store(), ...fields });
        const settled = await vi.waitFor(
          async () => {
            const journal = await LocalJsonlManagedSessionJournalStore.read({
              transcriptPath,
              runtimeBaseDir: state.root,
              sessionKey,
            });
            const outcomes = journal.events
              .filter((event) => event.kind === 'turn.settled')
              .map((event) => event.payload['outcome']);
            expect(outcomes).not.toEqual([]);
            return outcomes;
          },
          { timeout: settleTimeoutMs() },
        );
        answers.push({
          status: loaded.status,
          reason: loaded.body.reason,
          settled,
        });
      }
      expect(answers).toEqual([expected, expected]);
    },
  );
});
