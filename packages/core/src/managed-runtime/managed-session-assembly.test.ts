/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '../config/storage.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { SessionWriterLease } from '../services/session-writer-lease.js';
import {
  ManagedSessionAlreadyExistsError,
  ManagedSessionConflictError,
  ManagedSessionNotFoundError,
} from './managed-session-authority.js';
import {
  ManagedSessionCloseError,
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import { LocalJsonlManagedSessionJournalStore } from './local-jsonl-managed-session-journal-store.js';
import { readManagedSessionTitleInfoSync } from '../utils/sessionStorageUtils.js';
import { ManagedSessionAppendUnsettledError } from './managed-session-records.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import {
  ManagedSessionCommitRejectedError,
  type ManagedSessionJournalStore,
  type ManagedSessionResourceStore,
} from './managed-session-storage.js';

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = { tenantId: 't1', workspaceId: 'w1', sessionId };
const temporaryDirectories = new Set<string>();

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

interface Workspace {
  runtimeBaseDir: string;
  projectRoot: string;
  transcriptPath: string;
}

async function createWorkspace(): Promise<Workspace> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-managed-asm-'));
  temporaryDirectories.add(root);
  const projectRoot = path.join(root, 'project');
  const runtimeBaseDir = path.join(root, 'runtime');
  await fs.mkdir(projectRoot, { recursive: true });
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  const transcriptPath = path.join(
    new Storage(projectRoot, runtimeBaseDir).getProjectDir(),
    'chats',
    `${sessionId}.jsonl`,
  );
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return { runtimeBaseDir, projectRoot, transcriptPath };
}

async function open(
  workspace: Workspace,
  options: {
    create?: boolean;
    lease?: SessionWriterLease;
    journalStore?: ManagedSessionJournalStore;
    resourceStore?: ManagedSessionResourceStore;
    requireNew?: boolean;
  } = {},
): Promise<ManagedSession> {
  const roots = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: workspace.runtimeBaseDir,
    sessionKey,
  });
  return openManagedSession({
    runtimeBaseDir: workspace.runtimeBaseDir,
    sessionId,
    transcriptPath: workspace.transcriptPath,
    sessionKey,
    cwd: workspace.projectRoot,
    version: 'test',
    workerId: 'worker-1',
    activationLeaseDurationMs: 60_000,
    ...(options.lease === undefined ? {} : { lease: options.lease }),
    ...(options.journalStore === undefined
      ? {}
      : { journalStore: options.journalStore }),
    ...(options.resourceStore === undefined
      ? {}
      : { resourceStore: options.resourceStore }),
    ...(options.requireNew === true ? { requireNew: true } : {}),
    ...(options.create === false
      ? {}
      : {
          create: {
            definitionRef: await roots.publish(
              'managed-session-definition',
              Buffer.from('{}'),
            ),
            rootSnapshotRef: await roots.publish(
              'managed-session-root-snapshot',
              Buffer.from('{}'),
            ),
            createdBy: 'daemon',
          },
        }),
  });
}

function record(overrides: Partial<ChatRecord>): ChatRecord {
  return {
    uuid: 'rec-1',
    parentUuid: null,
    sessionId,
    timestamp: '2026-09-01T10:00:00.000Z',
    type: 'user',
    cwd: '/workspace',
    version: 'test',
    ...overrides,
  } as ChatRecord;
}

describe('managed session assembly', () => {
  it('prepares an ownership release without sealing or business close events', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const before = session.authority.committedSequence;
    const proof = await session.prepareOwnershipRelease();
    expect(session.authority.currentActivation?.phase).toBe('released');
    expect(session.authority.writerSealed).toBe(false);
    expect(proof).toEqual(session.authority.commitProof);
    expect(proof.lastCommitSequence).toBeGreaterThan(before);
    expect(
      session.authority
        .eventsInSequenceRange(1, proof.lastCommitSequence)
        .filter((event) =>
          ['turn.settled', 'domain.committed'].includes(event.kind),
        ),
    ).toEqual([]);
    const prepared = session.authority.committedSequence;
    await expect(session.prepareOwnershipRelease()).resolves.toEqual(proof);
    expect(session.authority.committedSequence).toBe(prepared);
    await session.close({ releaseActivation: false });
  });
  it('accepts injected journal and resource stores', async () => {
    const workspace = await createWorkspace();
    const journalStore = new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });
    const resourceStore = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionKey,
    });

    const session = await open(workspace, { journalStore, resourceStore });
    await session.sink.write(record({ uuid: 'rec-user-injected' }));

    expect(await session.sink.project()).toHaveLength(1);
    await session.close();
  });

  it('carries one whole turn from input to terminal state', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);

    // Opening installed the activation, so every record names it as its harness
    // without the caller arranging anything.
    expect(session.activation.epoch).toBe(1);
    const installed = session.authority
      .readEvents()
      .filter((event) => event.kind === 'activation.changed');
    expect(installed).toHaveLength(1);
    expect(installed[0].payload['workerId']).toBe('worker-1');
    expect(installed[0].payload['phase']).toBe('active');

    const userRecord = record({
      uuid: 'rec-user-1',
      message: { role: 'user', parts: [{ text: 'summarise the docs' }] },
    });
    await session.sink.write(userRecord);

    const assistantRecord = record({
      uuid: 'rec-assistant-1',
      parentUuid: 'rec-user-1',
      type: 'assistant',
      model: 'qwen3-coder-plus',
      message: { role: 'model', parts: [{ text: 'Here it is.' }] },
    });
    await session.sink.write(assistantRecord);

    await session.sink.write(
      record({
        uuid: 'rec-title-1',
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle: 'Doc summary', titleSource: 'auto' },
      }),
    );

    await session.sink.write(
      record({
        uuid: 'rec-turn-1',
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId: 'turn-1',
          state: 'completed',
          stopReason: 'end_turn',
          endedAt: Date.parse('2026-09-01T10:00:10.000Z'),
        },
      }),
    );

    const settled = session.authority
      .readEvents()
      .filter((event) => event.kind === 'turn.settled');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload['outcome']).toBe('completed');

    expect(await session.sink.project()).toEqual([userRecord, assistantRecord]);
    await session.close();

    // Reopening reads the same history back, and the title reaches the session
    // directory through the metadata record rather than the message channel.
    const reopened = await open(workspace, { create: false });
    expect(await reopened.sink.project()).toEqual([
      userRecord,
      assistantRecord,
    ]);
    expect(
      readManagedSessionTitleInfoSync(
        workspace.transcriptPath,
        workspace.runtimeBaseDir,
      ),
    ).toEqual({ title: 'Doc summary', source: 'auto' });
    await reopened.close();
  });

  it('leaves the sealed barrier in place after closing', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();
    expect(session.authority.currentActivation?.phase).toBe('released');

    await expect(
      SessionWriterLease.acquire({
        runtimeBaseDir: workspace.runtimeBaseDir,
        sessionId,
        transcriptPath: workspace.transcriptPath,
      }),
    ).rejects.toThrow();
  });

  // Regression for issue #13182 finding 6a: a writer left unsealed because
  // releasing the activation failed could neither resume nor be taken over.
  it('still attempts to seal the writer when releasing the activation fails', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const sealAttempted = vi.spyOn(session.authority, 'close');
    vi.spyOn(session.authority, 'releaseActivation').mockRejectedValue(
      new Error('activation store unavailable'),
    );

    await expect(session.close()).rejects.toThrow(
      'activation store unavailable',
    );
    expect(sealAttempted).toHaveBeenCalled();
  });

  it('rejects with both failures when the seal fails too', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const releaseError = new Error('activation store unavailable');
    vi.spyOn(session.authority, 'releaseActivation').mockRejectedValue(
      releaseError,
    );
    // The seal's own failures usually carry a cause; it must survive.
    const sealCause = new Error('ENOSPC: no space left on device');
    const sealError = new Error('journal seal failed', { cause: sealCause });
    vi.spyOn(session.authority, 'close').mockRejectedValue(sealError);

    const failure = await session.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ManagedSessionCloseError);
    expect(failure).toBeInstanceOf(AggregateError);
    // A caller classifies a close failure on what the seal reported.
    expect((failure as ManagedSessionCloseError).sealError).toBe(sealError);
    expect((failure as ManagedSessionCloseError).releaseError).toBe(
      releaseError,
    );
    expect((failure as AggregateError).errors).toEqual([
      sealError,
      releaseError,
    ]);
    expect((failure as AggregateError).message).toContain(
      'journal seal failed',
    );
    expect((failure as AggregateError).message).toContain(
      'activation store unavailable',
    );
    expect(sealError.cause).toBe(sealCause);
  });

  // The lease memoizes a seal rejection and hands the same instance to
  // every later seal, so a close must never annotate it: a later close whose
  // release succeeded would otherwise report the earlier one's failure.
  it('leaves a memoized seal rejection untouched for a later close', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    vi.spyOn(session.authority, 'releaseActivation')
      .mockRejectedValueOnce(new Error('activation store unavailable'))
      .mockResolvedValue(undefined);
    const sealError = new Error('journal seal failed');
    vi.spyOn(session.authority, 'close').mockRejectedValue(sealError);

    await expect(session.close()).rejects.toBeInstanceOf(
      ManagedSessionCloseError,
    );
    const second = await session.close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(second).toBe(sealError);
    expect(sealError.cause).toBeUndefined();
  });

  it('stops renewal and seals an externally fenced writer without appending activation release', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const committed = session.authority.commitProof;
    const transcript = await fs.readFile(workspace.transcriptPath, 'utf8');
    let finishRenewal!: () => void;
    const pendingRenewal = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementation(async () => {
        await pendingRenewal;
        return undefined;
      });
    const release = vi
      .spyOn(session.authority, 'releaseActivation')
      .mockRejectedValue(new Error('journal appends are fenced'));

    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await session.close({ releaseActivation: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      expect(await fs.readFile(workspace.transcriptPath, 'utf8')).toBe(
        transcript,
      );
      expect(session.authority.commitProof).toEqual(committed);
      expect(session.authority.currentActivation?.phase).toBe('active');
      const lockPath = path.join(
        workspace.runtimeBaseDir,
        'tmp',
        'session-writer-locks',
        `${encodeURIComponent(sessionId)}.lock`,
      );
      expect(JSON.parse(await fs.readFile(lockPath, 'utf8'))).toMatchObject({
        state: 'sealed',
        last_commit_sequence: committed.lastCommitSequence,
        committed_prefix_hash: committed.committedPrefixHash,
      });
    } finally {
      finishRenewal();
    }
  });

  it('stopRenewal awaits the in-flight renewal and ends the loop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    let finishRenewal!: () => void;
    const pendingRenewal = new Promise<void>((resolve) => {
      finishRenewal = resolve;
    });
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementation(async () => {
        await pendingRenewal;
        return undefined;
      });
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      let settled = false;
      const stopped = session.stopRenewal().then(() => {
        settled = true;
      });
      // The stop waits for the renewal already in flight instead of
      // returning while it can still append, and schedules no new one.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toBe(false);
      expect(renew).toHaveBeenCalledTimes(1);
      finishRenewal();
      await stopped;
      expect(settled).toBe(true);
      await expect(session.stopRenewal()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      finishRenewal();
      renew.mockRestore();
      await session.close();
    }
  });

  it('follows the lease a boot lease grants and resumes a paused renewal', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const local = new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });
    let bootLeaseMs: number | undefined = 300_000;
    const journalStore: ManagedSessionJournalStore = {
      open: async (request) =>
        Object.assign(await local.open(request), {
          bootLeaseDurationMs: () => bootLeaseMs,
        }),
    };
    const session = await open(workspace, { journalStore });
    expect(
      session.authority.currentActivation!.expiresAt! - Date.now(),
    ).toBeGreaterThan(240_000);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementation(async () => undefined);
    try {
      await vi.advanceTimersByTimeAsync(99_000);
      expect(renew).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(renew).toHaveBeenLastCalledWith({ leaseDurationMs: 300_000 });
      // A grant without the boot lease returns the cadence to the caller's.
      bootLeaseMs = undefined;
      await vi.advanceTimersByTimeAsync(100_000);
      expect(renew).toHaveBeenLastCalledWith({ leaseDurationMs: 60_000 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(3);
      session.pauseRenewal();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
      session.resumeRenewal();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(4);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  it('stops renewal after three consecutive failures', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValue(new Error('append failed'));
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(renew).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  it('keeps renewing through unsettled appends until the store recovers', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const unsettled = new ManagedSessionAppendUnsettledError(
      new Error('store unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(unsettled)
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(4);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  it('keeps renewing through rollbackable commit rejections', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const rejected = new ManagedSessionCommitRejectedError(
      new Error('workspace_unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(rejected)
      .mockRejectedValueOnce(rejected)
      .mockRejectedValueOnce(rejected)
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(4);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  it('does not carry counted failures across deferred appends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const unsettled = new ManagedSessionAppendUnsettledError(
      new Error('store unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(unsettled)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(renew).toHaveBeenCalledTimes(6);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  it('counts only consecutive failures against the cap', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(new Error('append failed'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('append failed'))
      .mockRejectedValueOnce(new Error('append failed'))
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(100_000);
      expect(renew).toHaveBeenCalledTimes(5);
    } finally {
      renew.mockRestore();
      await session.close();
    }
  });

  it('stops renewal as soon as the writer stops accepting appends', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockRejectedValue(new Error('append failed'));
    const stopped = vi
      .spyOn(session.authority, 'writesStopped', 'get')
      .mockReturnValue(true);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);
    } finally {
      stopped.mockRestore();
      renew.mockRestore();
      await session.close();
    }
  });

  it('does not stack activation renewals behind one in flight', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    let finishFirst!: () => void;
    const pendingFirst = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let finishSecond!: () => void;
    const pendingSecond = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementationOnce(async () => {
        await pendingFirst;
        return undefined;
      })
      .mockImplementationOnce(async () => {
        await pendingSecond;
        return undefined;
      })
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(renew).toHaveBeenCalledTimes(1);

      finishFirst();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(renew).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(renew).toHaveBeenCalledTimes(2);
    } finally {
      finishFirst();
      finishSecond();
      await session.stopRenewal();
      renew.mockRestore();
      await session.close();
    }
  });

  it('resumes activation renewal on the next tick after a stalled renewal rejects', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const workspace = await createWorkspace();
    const session = await open(workspace);
    let settleFirst!: (outcome: Error | undefined) => void;
    const pendingFirst = new Promise<Error | undefined>((resolve) => {
      settleFirst = resolve;
    });
    const unsettled = new ManagedSessionAppendUnsettledError(
      new Error('store unavailable'),
    );
    const renew = vi
      .spyOn(session.authority, 'renewActivation')
      .mockImplementationOnce(async () => {
        const error = await pendingFirst;
        if (error !== undefined) throw error;
        return undefined;
      })
      .mockResolvedValue(undefined);
    try {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(renew).toHaveBeenCalledTimes(1);

      settleFirst(unsettled);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(renew).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(20_000);
      expect(renew).toHaveBeenCalledTimes(2);
    } finally {
      settleFirst(undefined);
      await session.stopRenewal();
      renew.mockRestore();
      await session.close();
    }
  });

  it('seals with the commit proof and reopens through a certified takeover', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();

    const lockPath = path.join(
      workspace.runtimeBaseDir,
      'tmp',
      'session-writer-locks',
      `${encodeURIComponent(sessionId)}.lock`,
    );
    const sealed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    expect(sealed).toMatchObject({
      schema_version: 3,
      state: 'sealed',
      format_version: 1,
    });
    expect(sealed.last_commit_sequence).toBeGreaterThan(0);
    expect(sealed.committed_prefix_hash).toMatch(/^[0-9a-f]{64}$/);

    const reopened = await open(workspace, { create: false });
    expect(await reopened.sink.project()).toHaveLength(1);
    await reopened.close();
  });

  it('refuses to advance a log whose sealed commit proof was tampered with', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();

    // The commit proof is not covered by the transcript hash, so editing the
    // lock passes the takeover's byte proof and reaches the authority, which
    // must refuse instead of advancing from an unproven position.
    const lockPath = path.join(
      workspace.runtimeBaseDir,
      'tmp',
      'session-writer-locks',
      `${encodeURIComponent(sessionId)}.lock`,
    );
    const sealed = JSON.parse(await fs.readFile(lockPath, 'utf8'));
    sealed.last_commit_sequence = sealed.last_commit_sequence + 1;
    await fs.writeFile(lockPath, JSON.stringify(sealed), { mode: 0o600 });

    await expect(open(workspace, { create: false })).rejects.toThrow(
      /does not match the sealed writer proof/,
    );
  });

  it('does not hold the writer when opening fails', async () => {
    const workspace = await createWorkspace();

    // No creation parameters and no existing header: opening cannot succeed.
    await expect(open(workspace, { create: false })).rejects.toBeInstanceOf(
      ManagedSessionNotFoundError,
    );

    // The writer was released rather than left held or sealed, so a fresh open
    // succeeds instead of colliding with an abandoned lock.
    const session = await open(workspace);
    expect(session.authority.committedSequence).toBe(1);
    await session.close();
  });

  it('does not reopen an existing authority through a create path', async () => {
    const workspace = await createWorkspace();
    const created = await open(workspace);
    await created.close();

    await expect(open(workspace, { requireNew: true })).rejects.toBeInstanceOf(
      ManagedSessionAlreadyExistsError,
    );

    const restored = await open(workspace, { create: false });
    await restored.close();
  });

  it('leaves an adopted writer to its owner', async () => {
    const workspace = await createWorkspace();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });
    const session = await open(workspace, { lease });
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    await session.close();

    // Closing the session must not end a lease it never acquired: the owner is
    // still writing through it after this point.
    expect(lease.isReleased).toBe(false);

    // The barrier arrives when the owner seals, which is the owner's decision
    // to make -- releasing instead would leave the Managed log unguarded.
    await lease.sealForHandoff();
    await expect(
      SessionWriterLease.acquire({
        runtimeBaseDir: workspace.runtimeBaseDir,
        sessionId,
        transcriptPath: workspace.transcriptPath,
      }),
    ).rejects.toThrow();
  });

  it('leaves an adopted writer intact when opening fails', async () => {
    const workspace = await createWorkspace();
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: workspace.runtimeBaseDir,
      sessionId,
      transcriptPath: workspace.transcriptPath,
    });

    await expect(open(workspace, { create: false, lease })).rejects.toThrow();
    expect(lease.isReleased).toBe(false);

    // Still the same writer, so the owner can retry through it.
    const session = await open(workspace, { lease });
    await session.sink.write(record({ uuid: 'rec-user-1' }));
    expect(await session.sink.project()).toHaveLength(1);
    await session.close();
    await lease.sealForHandoff();
  });

  it('names a replacement activation on later records', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    const first = session.activation.activationId;
    await session.sink.write(record({ uuid: 'rec-user-1' }));

    const replaced = await session.replaceActivation();
    expect(replaced.activationId).not.toBe(first);
    expect(session.activation.activationId).toBe(replaced.activationId);

    await session.sink.write(record({ uuid: 'rec-user-2' }));
    const messages = session.authority
      .readEvents()
      .filter((event) => event.kind === 'message.committed');
    expect(messages).toHaveLength(2);
    expect(messages[0]?.subject).toMatchObject({
      type: 'activation',
      activationId: first,
    });
    expect(messages[1]?.subject).toMatchObject({
      type: 'activation',
      activationId: replaced.activationId,
    });
    await session.close();
  });

  it('keeps the current activation when a named successor repeats an ID', async () => {
    const workspace = await createWorkspace();
    const session = await open(workspace);
    await session.replaceActivation(undefined, 'named-1');
    const current = await session.replaceActivation();
    const committed = session.authority.committedSequence;

    await expect(
      session.replaceActivation(undefined, 'named-1'),
    ).rejects.toThrow(
      new ManagedSessionConflictError(
        'activation named-1 was already installed.',
      ),
    );
    expect(session.authority.committedSequence).toBe(committed);
    expect(session.activation).toEqual(current);
    expect(session.authority.currentActivation).toMatchObject({
      ...current,
      phase: 'active',
    });
    await session.close();
  });
});
