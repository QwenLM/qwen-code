/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';
import { LocalManagedSessionAuthority } from './managed-session-authority.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';

// The kind is registered but not enabled for submission yet (#22906), so the
// suite opens the gate for it alone; the record suite pins that it is closed.
vi.mock('./managed-session-records.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./managed-session-records.js')>();
  return {
    ...actual,
    assertManagedSessionChildRunKindEnabled: (kind: string) => {
      if (kind !== 'session_delegation') {
        actual.assertManagedSessionChildRunKindEnabled(kind);
      }
    },
  };
});

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};
const TARGET = {
  targetSessionId: '0d7f3c2e-5b6a-4e1f-8a9b-abcdef012345',
  targetTurnId: 'turn-2',
};

let root: string;
let lease: SessionWriterLease;
let authority: LocalManagedSessionAuthority;
let refs: Record<'input' | 'result' | 'receipt', ManagedSessionDurableRef>;
let commands = 0;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-delegation-'));
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  const store = LocalManagedSessionResourceStore.create({
    runtimeBaseDir,
    sessionKey,
  });
  const publish = (kind: string, text: string) =>
    store.publish(kind, Buffer.from(text, 'utf8'));
  refs = {
    input: await publish('managed-input', '{"prompt":"audit"}'),
    result: await publish('managed-child-result', '{"summary":"clean"}'),
    receipt: await publish('managed-runtime-receipt', '{}'),
  };
  lease = await SessionWriterLease.acquire({
    runtimeBaseDir,
    sessionId,
    transcriptPath,
  });
  authority = await LocalManagedSessionAuthority.open({
    journal: LocalJsonlManagedSessionJournalStore.fromLease(lease, sessionKey),
    sessionKey,
    cwd: '/workspace',
    version: 'test',
    resources: store,
    create: {
      definitionRef: await publish('managed-definition', '{}'),
      rootSnapshotRef: await publish('managed-root', '{}'),
      createdBy: 'daemon',
    },
  });
});

afterEach(async () => {
  await lease.release().catch(() => undefined);
  await fs.rm(root, { recursive: true, force: true });
});

function delegation(
  state: string,
  execution: string,
  overrides: Record<string, unknown> = {},
  delivery = 'planned',
) {
  return {
    kind: 'session_delegation',
    childRunId: 'run-1',
    ownerScopeId: 'scope-main',
    completion: 'tool',
    targetWorkspaceId: 'workspace-2',
    inputRef: refs.input,
    targetSessionId: null,
    targetTurnId: null,
    resultVersion: 1,
    resultRef: null,
    terminalReceiptRef: null,
    stopReason: null,
    stopRequested: false,
    run: {
      state,
      reason: null,
      definition: null,
      executionCallId: 'call-1',
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution,
      runtime: null,
      delivery: { target: 'session', state: delivery },
    },
    ...overrides,
  };
}

function acceptance(parentExecutionCallId: string | null) {
  return {
    childRunId: 'run-1',
    parentScopeId: 'scope-main',
    parentExecutionCallId,
    resultVersion: 1,
    contentRef: refs.result,
    contentDigest: refs.result.digest,
    terminalReceiptRef: refs.receipt,
    run: {
      state: 'settled',
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: null,
      runtime: null,
      delivery: { target: 'session', state: 'accepted' },
    },
  };
}

function commit(domain: 'child_run' | 'child_acceptance', record: unknown) {
  return authority.commitExtensionRecord(
    {
      operation: 'acceptChildResult',
      commandId: `delegation:${commands++}`,
      sessionKey,
      contentDigest: 'd'.repeat(64),
    },
    { domain, record },
    { class: 'trusted_entry' },
  );
}

it('settles a delegation through its acceptance', async () => {
  await commit('child_run', delegation('admitted', 'intent'));
  expect(authority.taskViews()).toMatchObject([
    { kind: 'session_delegation', state: 'pending', definitionRevision: null },
  ]);
  await commit('child_run', delegation('admitted', 'dispatch_started'));
  await commit('child_run', delegation('running', 'running_attached', TARGET));
  expect(authority.taskViews()).toMatchObject([
    { kind: 'session_delegation', state: 'running' },
  ]);
  await expect(
    commit('child_acceptance', acceptance('call-1')),
  ).rejects.toThrow(
    'Child acceptance must name a run that ended with its result committed.',
  );

  const outcome = {
    ...TARGET,
    stopReason: 'completed',
    resultRef: refs.result,
    terminalReceiptRef: refs.receipt,
  };
  await commit(
    'child_run',
    delegation('settled', 'settled', outcome, 'accepting'),
  );
  const accepted = delegation('settled', 'settled', outcome, 'accepted');
  await expect(commit('child_run', accepted)).rejects.toThrow(
    'Child run delivery reaches accepted or consumed only with its acceptance record.',
  );
  await expect(commit('child_acceptance', acceptance(null))).rejects.toThrow(
    'Child acceptance must attach the completion call its child run names.',
  );
  await commit('child_acceptance', acceptance('call-1'));
  await commit('child_run', accepted);
  expect(authority.taskViews()).toMatchObject([
    { kind: 'session_delegation', state: 'completed' },
  ]);
});

it('refuses an acceptance of a delegation that was refused', async () => {
  await commit('child_run', delegation('admitted', 'intent'));
  await commit(
    'child_run',
    delegation(
      'failed',
      'not_started_proven',
      { stopReason: 'target_refused' },
      'cancelled',
    ),
  );
  await expect(
    commit('child_acceptance', acceptance('call-1')),
  ).rejects.toThrow(
    'Child acceptance must name a run that ended with its result committed.',
  );
});
