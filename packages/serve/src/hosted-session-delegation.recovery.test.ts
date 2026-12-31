/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ChildCompletion } from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import {
  answerCommittedTurnCalls,
  answerResumedTurnCalls,
  fillParkedRoundAgentGaps,
  settleCancelledAgentWaitRuns,
  settleInterruptedTurnRuntime,
} from './hosted-runtime-recovery.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { applyHostedDelegationOperation } from './hosted-session-delegation.js';
import { HOSTED_AGENT_CALL_NOT_REACHED_TEXT } from './hosted-child-call-answers.js';

// What a Turn that lost its owner answers for its `create_sub_session` calls
// (#22906): a `sent` one by its record, a waiting one by stopping the work.

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';
const TOOL = 'create_sub_session';
const sessionKey = {
  tenantId: 'tenant',
  workspaceId: 'workspace-a',
  sessionId: SESSION_ID,
};
const WAIT = {
  childRunId: `${PROMPT_ID}:waits`,
  functionCallId: 'waits',
  toolName: TOOL,
  modelMessageId: 'assistant-1',
  consumed: false,
};
const ASKED_TO_STOP = 'that work was asked to stop';

let root: string;
let session: ManagedSession;
let children: HostedChildAgentSession;

const stopRequested = (callId: string) =>
  children.delegation(`${PROMPT_ID}:${callId}`)?.stopRequested;

const admit = (callId: string, completion: ChildCompletion) =>
  children.admitDelegation({
    childRunId: `${PROMPT_ID}:${callId}`,
    completion,
    envelope: {
      sourcePromptId: PROMPT_ID,
      targetWorkspaceId: 'workspace-b',
      targetSessionId: null,
      name: null,
      prompt: 'Look at the build.',
    },
  });

async function round(...callIds: string[]): Promise<void> {
  await session.sink.write({
    uuid: 'assistant-1',
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: new Date().toISOString(),
    type: 'assistant',
    cwd: root,
    version: 'test',
    daemonPromptId: PROMPT_ID,
    message: {
      role: 'model',
      parts: callIds.map((id) => ({
        functionCall: { id, name: TOOL, args: {} },
      })),
    },
  });
}

async function answers(): Promise<Record<string, string>> {
  const projected = await session.sink.project();
  return Object.fromEntries(
    projected
      .filter((entry) => entry.type === 'tool_result')
      .flatMap((entry) => entry.message?.parts ?? [])
      .map((part) => [
        part.functionResponse!.id!,
        JSON.stringify(part.functionResponse!.response),
      ]),
  );
}

const funnels = () => ({
  session,
  sessionId: SESSION_ID,
  cwd: root,
  promptId: PROMPT_ID,
  children,
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-delegation-recovery-'));
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: SESSION_ID,
    sessionKey,
    version: 'test',
    workerId: `worker-${randomUUID()}`,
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
  await session.authority.submitInput(
    {
      operation: 'submitInput',
      commandId: PROMPT_ID,
      sessionKey,
      contentDigest: 'a'.repeat(64),
    },
    {
      inputId: PROMPT_ID,
      turnId: PROMPT_ID,
      source: 'hosted-harness',
      contentRef: await session.resources.publish(
        'managed-input',
        Buffer.from('[{"type":"text","text":"delegate"}]'),
      ),
      admissionRef: await session.resources.publish(
        'managed-admission',
        Buffer.from('{}'),
      ),
      deadline: null,
      wakeReason: 'input',
    },
  );
  const harness = createManagedHarnessHandle(session);
  await harness.ensureRunnable();
  await harness.commitAwaitAgent(
    [WAIT],
    { turnId: PROMPT_ID, promptId: PROMPT_ID },
    { attemptId: 'attempt-1', routeRef: await admit('waits', 'tool') },
  );
});

afterEach(async () => {
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

it('stops the work of a wait that a cancellation gives up', async () => {
  const settle = () =>
    settleCancelledAgentWaitRuns({
      managed: session,
      sessionId: SESSION_ID,
      promptId: PROMPT_ID,
      cwd: root,
      runs: [WAIT],
      children,
    });
  await settle();
  await settle();
  expect((await answers())['waits']).toContain(ASKED_TO_STOP);
  expect(stopRequested('waits')).toBe(true);
});

it('answers a sent call from its record and leaves a wait to its owner', async () => {
  await admit('starts', 'sent');
  await admit('refused', 'sent');
  await applyHostedDelegationOperation(
    children,
    `${PROMPT_ID}:refused`,
    'fail',
    { stopReason: 'target_refused', reason: null, started: false },
  );
  await round('waits', 'starts', 'refused', 'never');
  expect(await answerCommittedTurnCalls(funnels())).toBe(2);
  const committed = await answers();
  expect(committed['starts']).toContain('its start is not confirmed yet');
  expect(committed['refused']).toContain('Nothing was started');
  expect(await answerResumedTurnCalls(funnels())).toBe(1);
  const resumed = await answers();
  expect(resumed['never']).toContain('The tool call never ran');
  expect(resumed).not.toHaveProperty('waits');
  expect(stopRequested('starts')).toBe(false);
});

it('ends an interrupted Turn without leaving a waited-for delegation running', async () => {
  await admit('starts', 'sent');
  await admit('unparked', 'tool');
  await round('waits', 'starts', 'unparked', 'never');
  const settled = await settleInterruptedTurnRuntime({
    ...funnels(),
    brokerOptions: undefined,
    toolProfile: true,
  });
  expect(settled.kind).toBe('ready');
  const all = await answers();
  expect(all['waits']).toContain(ASKED_TO_STOP);
  expect(all['unparked']).toContain(ASKED_TO_STOP);
  expect(all['starts']).toContain('its start is not confirmed yet');
  expect(Object.keys(all).sort()).toEqual([
    'never',
    'starts',
    'unparked',
    'waits',
  ]);
  expect(stopRequested('waits')).toBe(true);
  expect(stopRequested('unparked')).toBe(true);
  expect(stopRequested('starts')).toBe(false);
});

it('answers a wait whose delegation already ended by how it ended', async () => {
  const run = (callId: string) => `${PROMPT_ID}:${callId}`;
  const operate = (callId: string, kind: string, body: object) =>
    applyHostedDelegationOperation(children, run(callId), kind, { ...body });
  await admit('refused', 'tool');
  await operate('refused', 'fail', {
    stopReason: 'target_refused',
    reason: null,
    started: false,
  });
  for (const callId of ['waits', 'settled']) {
    if (callId === 'settled') await admit(callId, 'tool');
    await operate(callId, 'dispatch_started', {});
    await operate(callId, 'attach', {
      targetSessionId: 'target-session',
      targetTurnId: 'target-turn',
    });
    await children.settleCompleted(run(callId), {
      result: Buffer.from('Done.'),
      receipt: Buffer.from('{}'),
    });
  }
  await round('waits', 'refused', 'settled');
  await settleInterruptedTurnRuntime({
    ...funnels(),
    brokerOptions: undefined,
    toolProfile: true,
  });
  const all = await answers();
  expect(all['refused']).toContain('Nothing was started.');
  for (const callId of ['waits', 'settled'])
    expect(all[callId]).toContain(
      'settled (completed). Session target-session stays open',
    );
  expect(JSON.stringify(all)).not.toContain(ASKED_TO_STOP);
});

it('fills the gaps of a parked round from the records', async () => {
  await admit('starts', 'sent');
  await admit('unparked', 'tool');
  await round('waits', 'starts', 'unparked', 'never');
  const abort = new AbortController();
  abort.abort();
  await fillParkedRoundAgentGaps({
    managed: session,
    sessionId: SESSION_ID,
    promptId: PROMPT_ID,
    cwd: root,
    gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
    children,
    signal: abort.signal,
  });
  const all = await answers();
  expect(all['starts']).toContain('its start is not confirmed yet');
  expect(all['unparked']).toContain(ASKED_TO_STOP);
  expect(all).toHaveProperty('never');
  expect(stopRequested('unparked')).toBe(true);
});
