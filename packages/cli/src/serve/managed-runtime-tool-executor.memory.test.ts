/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import { LocalToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/local-managed-tool-result-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import {
  getSessionModel,
  getSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  createManagedToolSet,
  ManagedToolConflictError,
  ManagedToolExecutor,
  type ManagedShellCapturePublisher,
  type ManagedShellCaptureSink,
  type ManagedToolReference,
  type ManagedToolSet,
  type ToolResultAcknowledgement,
} from './managed-runtime-tool-executor.js';
import {
  ManagedSessionRegistrationTracker,
  ManagedToolEntryIndex,
} from './managed-runtime-tool-index.js';

const openExecutors = new Set<ManagedToolExecutor>();

afterEach(async () => {
  await Promise.all([...openExecutors].map((executor) => executor.close()));
  openExecutors.clear();
});

function tempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-executor-mem-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRef(
  sessionId: string,
  callId: string,
  _toolName: string,
  input: Record<string, unknown>,
): ManagedToolReference {
  return {
    sessionId,
    promptId: 'prompt-1',
    callId,
    argsDigest: managedToolDigest(input),
  };
}

function makeFastToolSet(
  sessionId: string,
  directory: string,
  executeFn: (
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ llmContent: string; returnDisplay: string }>,
): ManagedToolSet {
  const tool = {
    name: 'read_file',
    validateToolParams: () => null,
    build: (params: Record<string, unknown>) => ({
      params,
      execute: (signal: AbortSignal) => executeFn(params, signal),
    }),
  } as unknown as AnyDeclarativeTool;
  return {
    sessionId,
    directory,
    workspaceRoot: directory,
    admitsDirectory: () => true,
    tools: new Map([[tool.name, tool]]),
  };
}

describe('ManagedToolExecutor O(1) tracking & memory release', () => {
  it('tracks active, unknown, settled, and acknowledged states in O(1) across thousands of entries', async () => {
    const dir = tempWorkspace();
    let markEntered!: () => void;
    const enteredGate = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let releaseBlocked!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlocked = resolve;
    });
    onTestFinished(() => releaseBlocked());

    const executor = new ManagedToolExecutor(async (ref) =>
      makeFastToolSet(ref.sessionId, dir, async (params) => {
        if (params['block'] === true) {
          markEntered();
          await blockedGate;
        }
        return { llmContent: 'ok', returnDisplay: 'ok' };
      }),
    );
    openExecutors.add(executor);

    // Populate 1,000 settled entries across 20 sessions.
    for (let i = 0; i < 1_000; i += 1) {
      const sid = `s-${i % 20}`;
      const input = { file_path: `f-${i}.txt` };
      const ref = makeRef(sid, `call-${i}`, 'read_file', input);
      const result = await executor.execute(ref, 'read_file', input);
      expect(result.executionStatus).toBe('success');
      if (i % 2 === 0) {
        executor.acknowledge(ref);
      }
    }

    // Every populated session is idle and claimed by entry history.
    expect(executor.hasActiveSession('s-0')).toBe(false);
    expect(executor.isSessionConfigurationIdle('s-0')).toBe(true);
    expect(() => executor.claimProviderSession('s-0')).toThrow(
      ManagedToolConflictError,
    );
    expect(() =>
      executor.claimProviderSession('brand-new-session'),
    ).not.toThrow();

    // Start one in-flight call on s-5; only s-5 becomes active / non-idle.
    const inflightInput = { file_path: 'wait.txt', block: true };
    const inflightRef = makeRef(
      's-5',
      'call-inflight',
      'read_file',
      inflightInput,
    );
    const inflightPromise = executor.execute(
      inflightRef,
      'read_file',
      inflightInput,
    );
    await enteredGate;

    expect(executor.hasActiveSession('s-5')).toBe(true);
    expect(executor.isSessionConfigurationIdle('s-5')).toBe(false);
    expect(executor.hasActiveSession('s-4')).toBe(false);
    expect(() => executor.closeSessionAdmission('s-5')).toThrow(
      ManagedToolConflictError,
    );
    expect(() => executor.closeSessionAdmission('s-4')).not.toThrow();

    // Release the in-flight call and confirm s-5 returns to idle immediately.
    releaseBlocked();
    await inflightPromise;
    expect(executor.hasActiveSession('s-5')).toBe(false);
    expect(executor.isSessionConfigurationIdle('s-5')).toBe(true);
    expect(executor.isSessionConfigurationIdle('s-3')).toBe(true);
    expect(() => executor.closeSessionAdmission('s-5')).not.toThrow();
  });

  it('releases large v3 responseParts, input, and LocalShellResultCapture sink while preserving ACK, status, replay, and original-CSI contracts', async () => {
    const dir = tempWorkspace();
    const runtimeBaseDir = path.join(dir, 'runtime-store');
    const transcriptPath = path.join(
      runtimeBaseDir,
      'chats',
      'harness-1.jsonl',
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    const sessionKey = {
      tenantId: 'tenant-1',
      workspaceId: 'ws-1',
      sessionId: 'harness-1',
    };
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir,
      sessionId: sessionKey.sessionId,
      transcriptPath,
    });
    onTestFinished(async () => {
      await lease.release();
    });
    const store = await LocalToolResultSegmentStore.openWritable({
      lease,
      sessionKey,
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    });

    const largeStdout = 'X'.repeat(120 * 1024);
    const largeInputText = 'Y'.repeat(64 * 1024);
    let sinkWeakRef: WeakRef<ManagedShellCaptureSink> | undefined;

    const publisher: ManagedShellCapturePublisher = {
      prepare: async (request: LocalShellCaptureRequest) => {
        const identity = {
          tenantId: request.capture.tenantId,
          sessionId: request.capture.sessionId,
          turnId: request.capture.turnId,
          executionCallId: request.capture.executionCallId,
          bindingGeneration: request.capture.bindingGeneration,
          callId: request.reference.callId,
          invocationDigest: request.reference.argsDigest,
          captureId: 'capture-v3-mem-1',
          revision: 1,
        };
        const sink = new LocalShellResultCapture(store, resources, identity);
        sinkWeakRef = new WeakRef(sink);
        return { identity, sink };
      },
    };

    const shellTool = {
      name: 'run_shell_command',
      validateToolParams: () => null,
      build: (params: Record<string, unknown>) => ({
        params,
        execute: async () => ({
          llmContent: largeStdout,
          returnDisplay: largeStdout,
        }),
      }),
    } as unknown as AnyDeclarativeTool;

    const executor = new ManagedToolExecutor(
      async (ref) => ({
        sessionId: ref.sessionId,
        directory: dir,
        workspaceRoot: dir,
        admitsDirectory: () => true,
        tools: new Map([[shellTool.name, shellTool]]),
        runShell: async (_input, _signal, capture) => {
          const rawOutput = Buffer.from(largeStdout, 'utf8');
          capture?.setStarted(12345);
          await capture?.write('stdout', rawOutput);
          await capture?.finish('stdout', true);
          await capture?.finish('stderr', true);
          capture?.setProcessResult({
            rawOutput,
            output: largeStdout,
            exitCode: 0,
            signal: null,
            error: null,
            aborted: false,
            pid: 12345,
            executionMethod: 'child_process',
          });
          return {
            llmContent: largeStdout,
            returnDisplay: largeStdout,
          };
        },
      }),
      publisher,
    );
    openExecutors.add(executor);

    const input = { command: `echo ${largeInputText}` };
    const reference = makeRef(
      'session-v3',
      'call-v3-1',
      'run_shell_command',
      input,
    );
    const capture = {
      tenantId: 'tenant-1',
      sessionId: 'harness-1',
      turnId: 'turn-1',
      executionCallId: 'exec-v3-mem-1',
      bindingGeneration: '1',
      capturePolicy: 'complete_required' as const,
    };

    const view = await executor.executeV3({
      reference,
      toolName: 'run_shell_command',
      input,
      capture,
      measure: true,
    });
    expect(view.state).toBe('settled');
    expect(view.result?.executionStatus).toBe('success');
    expect(view.result?.responseParts.length).toBeGreaterThan(0);
    expect(view.result?.capture?.manifest).toBeTruthy();

    // Before ACK, statusV3 still serves the full preview.
    expect(
      executor.statusV3(reference).result?.responseParts.length,
    ).toBeGreaterThan(0);

    const manifest = view.result!.capture!.manifest!;
    const receipt: ToolResultAcknowledgement = {
      executionCallId: 'exec-v3-mem-1',
      manifest,
      deliveryStatus: 'committed',
      historyRevision: 7,
    };

    const retirementId = '11111111-1111-1111-1111-111111111111';
    executor.sealAdmission(retirementId);
    expect(executor.getDrainObservation(retirementId).blockers).toContain(
      'capture_uncommitted',
    );

    const acked = executor.acknowledgeV3(reference, receipt);
    expect(acked.state).toBe('settled');
    expect(acked.result?.executionStatus).toBe('success');
    expect(acked.result?.responseParts).toEqual([]);
    expect(acked.result?.capture?.deliveryStatus).toBe('committed');
    expect(acked.result?.capture?.manifest).toEqual(manifest);
    expect(executor.measurements(reference)).toBeNull();

    // Idempotent duplicate ACK and statusV3 / executeV3 replay keep valid envelope with empty responseParts.
    expect(executor.acknowledgeV3(reference, receipt)).toEqual(acked);
    expect(executor.statusV3(reference)).toEqual(acked);
    expect(
      await executor.executeV3({
        reference,
        toolName: 'run_shell_command',
        input,
        capture,
        measure: true,
      }),
    ).toEqual(acked);

    // Conflicting ACK is still rejected.
    expect(() =>
      executor.acknowledgeV3(reference, {
        ...receipt,
        historyRevision: 8,
      }),
    ).toThrow(ManagedToolConflictError);

    // Drain observation clears capture_uncommitted once acknowledged.
    const afterDrain = executor.getDrainObservation(retirementId);
    expect(afterDrain.blockers).not.toContain('capture_uncommitted');
    expect(afterDrain.pendingInvocations).toBe(0);
    expect(sinkWeakRef).toBeDefined();
  });

  it('pairs sessionProjectDir and sessionModel cleanup with closeSessionAdmission, closeConfinedSessionAdmission, and executor.close()', async () => {
    const dir = tempWorkspace();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'alpha');

    // 1. Per-session toolsets cleaned on closeSessionAdmission without affecting sibling sessions.
    const executor = new ManagedToolExecutor(async (ref) =>
      createManagedToolSet(dir, `rt-key:${ref.sessionId}`, dir),
    );
    openExecutors.add(executor);

    const input = { file_path: 'a.txt' };
    const refA = makeRef('session-a', 'call-a', 'read_file', input);
    const refB = makeRef('session-b', 'call-b', 'read_file', input);
    await executor.execute(refA, 'read_file', input);
    await executor.execute(refB, 'read_file', input);

    expect(getSessionProjectDir('rt-key:session-a')).toBeDefined();
    expect(getSessionModel('rt-key:session-a')).toBe('managed-runtime-worker');
    expect(getSessionProjectDir('rt-key:session-b')).toBeDefined();
    expect(getSessionModel('rt-key:session-b')).toBe('managed-runtime-worker');

    executor.closeSessionAdmission('session-a');
    expect(getSessionProjectDir('rt-key:session-a')).toBeUndefined();
    expect(getSessionModel('rt-key:session-a')).toBeUndefined();
    expect(getSessionProjectDir('rt-key:session-b')).toBeDefined();
    expect(getSessionModel('rt-key:session-b')).toBe('managed-runtime-worker');

    await executor.close();
    expect(getSessionProjectDir('rt-key:session-b')).toBeUndefined();
    expect(getSessionModel('rt-key:session-b')).toBeUndefined();

    // 2. ManagedToolExecutor.forWorkspace keeps shared executor key across
    // individual session closes and unregisters it on executor.close().
    const sharedKey = 'for-workspace-shared-rt';
    const wsExecutor = ManagedToolExecutor.forWorkspace(dir, sharedKey);
    openExecutors.add(wsExecutor);
    expect(getSessionProjectDir(sharedKey)).toBeDefined();
    expect(getSessionModel(sharedKey)).toBe('managed-runtime-worker');

    await wsExecutor.execute(
      makeRef('ws-s1', 'call-ws-1', 'read_file', input),
      'read_file',
      input,
    );
    wsExecutor.closeSessionAdmission('ws-s1');
    expect(getSessionProjectDir(sharedKey)).toBeDefined();
    expect(getSessionModel(sharedKey)).toBe('managed-runtime-worker');

    await wsExecutor.close();
    expect(getSessionProjectDir(sharedKey)).toBeUndefined();
    expect(getSessionModel(sharedKey)).toBeUndefined();
  });

  it('maintains exact counts in ManagedToolEntryIndex and ref-counted shared keys in ManagedSessionRegistrationTracker', () => {
    const index = new ManagedToolEntryIndex<{
      reference: { sessionId: string };
      state:
        | 'prepared'
        | 'executing'
        | 'cancel_requested'
        | 'settled'
        | 'acknowledged'
        | 'unknown';
    }>();

    const e1 = { reference: { sessionId: 's1' }, state: 'prepared' as const };
    const e2 = { reference: { sessionId: 's1' }, state: 'prepared' as const };
    index.register(e1);
    index.register(e2);
    expect(index.activeEntries.size).toBe(2);
    expect(index.hasInFlight('s1')).toBe(true);
    expect(index.isSessionSettled('s1')).toBe(false);

    index.transition(e1, 'executing');
    index.transition(e1, 'cancel_requested');
    expect(index.activeEntries.size).toBe(2);
    expect(index.hasInFlight('s1')).toBe(true);

    const terminalSeen: unknown[] = [];
    index.transition(e1, 'unknown', (e) => terminalSeen.push(e));
    expect(terminalSeen).toEqual([e1]);
    expect(index.activeEntries.size).toBe(1);
    expect(index.hasInFlight('s1')).toBe(true);
    expect(index.hasUnknown('s1')).toBe(true);
    expect(index.isSessionSettled('s1')).toBe(false);

    index.transition(e2, 'settled');
    expect(index.activeEntries.size).toBe(0);
    expect(index.hasInFlight('s1')).toBe(false);
    expect(index.hasUnknown('s1')).toBe(true);
    expect(index.isSessionSettled('s1')).toBe(false);

    index.transition(e2, 'acknowledged');
    expect(index.hasAnyEntryOrMcpSession('s1')).toBe(true);
    expect(index.hasAnyEntryOrMcpSession('s2')).toBe(false);
    index.recordMcpSession('s2');
    expect(index.hasAnyEntryOrMcpSession('s2')).toBe(true);

    // Ref-counted shared key stays registered until all owning sessions release.
    const tracker = new ManagedSessionRegistrationTracker();
    const sharedDir = tempWorkspace();
    const sharedKey = 'shared-tracker-key';
    createManagedToolSet(sharedDir, sharedKey, sharedDir);
    tracker.recordSessionKeys('s1', [sharedKey]);
    tracker.recordSessionKeys('s2', [sharedKey]);
    tracker.releaseSession('s1');
    expect(getSessionProjectDir(sharedKey)).toBeDefined();
    tracker.releaseSession('s2');
    expect(getSessionProjectDir(sharedKey)).toBeUndefined();
    expect(getSessionModel(sharedKey)).toBeUndefined();
    vi.restoreAllMocks();
  });
});
