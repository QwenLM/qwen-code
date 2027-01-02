/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import nodeFs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const workflowReadGate = vi.hoisted(() => ({ hang: false }));
const directoryReadGate = vi.hoisted(() => ({
  dir: '',
  code: undefined as string | undefined,
  listingPhase: false,
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      if (directoryReadGate.dir === args[0]) {
        if (directoryReadGate.code) {
          throw Object.assign(new Error(directoryReadGate.code), {
            code: directoryReadGate.code,
          });
        }
      }
      return actual.readdir(...args);
    }) as typeof actual.readdir,
  };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = {
    ...actual.promises,
    readdir: (async (...args: Parameters<typeof actual.promises.readdir>) => {
      if (
        directoryReadGate.listingPhase &&
        directoryReadGate.dir === args[0] &&
        directoryReadGate.code
      ) {
        throw Object.assign(new Error(directoryReadGate.code), {
          code: directoryReadGate.code,
        });
      }
      return actual.promises.readdir(...args);
    }) as typeof actual.promises.readdir,
  };
  return {
    ...actual,
    promises,
    default: { ...actual, promises },
  };
});
const listingGate = vi.hoisted(() => ({
  failDir: '',
  failOnce: false,
  failFile: '',
  entered: undefined as (() => void) | undefined,
}));
vi.mock(
  '@qwen-code/qwen-code-core/agents/workflow-snapshot.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/agents/workflow-snapshot.js')
      >();
    return {
      ...actual,
      listWorkflowSnapshotsInDirDetailed: (async (
        ...args: Parameters<typeof actual.listWorkflowSnapshotsInDirDetailed>
      ) => {
        listingGate.entered?.();
        if (workflowReadGate.hang) return new Promise<never>(() => {});
        if (listingGate.failOnce && args[0] === listingGate.failDir) {
          listingGate.failOnce = false;
          // A transient directory-read failure must not look like an empty
          // directory; the caller must not cache this listing.
          args[1]?.(
            Object.assign(new Error('simulated list readdir failure'), {
              code: 'EMFILE',
            }),
          );
          return { snapshots: [], readErrors: 1, invalid: 0 };
        }
        const listing = await actual.listWorkflowSnapshotsInDirDetailed(
          ...args,
        );
        return listingGate.failFile && args[0] === listingGate.failDir
          ? {
              ...listing,
              snapshots: listing.snapshots.filter(
                (snapshot) => snapshot.runId !== listingGate.failFile,
              ),
              readErrors: listing.readErrors + 1,
            }
          : listing;
      }) as typeof actual.listWorkflowSnapshotsInDirDetailed,
    };
  },
);
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import type { WorkflowSnapshot } from '@qwen-code/qwen-code-core/agents/workflow-snapshot.js';
import type { DaemonLogger } from './daemon-logger.js';
// Preload during Vitest collection so the first dynamic import inside
// readLocalTranscriptPage does not spend the test timeout transforming the
// replay graph under load.
import './support/acp-integration/session/history-replay-page.js';
import {
  createSameHostBridgeOptions,
  createServerSameHostBridgeOptions,
  mapLocalTranscriptReadError,
} from './same-host-bridge-options.js';

describe('createSameHostBridgeOptions', () => {
  const dirsToCleanup: string[] = [];

  afterEach(async () => {
    directoryReadGate.dir = '';
    directoryReadGate.code = undefined;
    directoryReadGate.listingPhase = false;
    listingGate.failDir = '';
    listingGate.failOnce = false;
    listingGate.failFile = '';
    listingGate.entered = undefined;
    workflowReadGate.hang = false;
    for (const dir of dirsToCleanup.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), prefix)),
    );
    dirsToCleanup.push(dir);
    return dir;
  }

  function makeFakeFsFactory(sshWorkspace?: {
    host: string;
    directory: string;
  }) {
    return {
      forContext: vi.fn(),
      ...(sshWorkspace ? { sshWorkspace } : {}),
    } as unknown as Parameters<
      typeof createSameHostBridgeOptions
    >[0]['fsFactory'];
  }

  it('disables same-host offload for SSH workspaces and injected custom fs factories', () => {
    const sshOpts = createSameHostBridgeOptions({
      workspaceCwd: '/tmp/ssh-ws',
      fsFactory: makeFakeFsFactory({ host: 'remote', directory: '/srv/app' }),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: '/tmp/runtime',
    });
    expect(sshOpts.delegateReadTextFileToClient).toBe(false);
    expect(sshOpts.stageLargeSameHostWrites).toBeUndefined();
    expect(sshOpts.readLocalTranscriptPage).toBeUndefined();
    expect(sshOpts.readLocalWorkflowHistory).toBeUndefined();

    const customFsOpts = createSameHostBridgeOptions({
      workspaceCwd: '/tmp/local-ws',
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: false,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: '/tmp/runtime',
    });
    expect(customFsOpts.stageLargeSameHostWrites).toBeUndefined();
    expect(customFsOpts.readLocalTranscriptPage).toBeUndefined();
    expect(customFsOpts.readLocalWorkflowHistory).toBeUndefined();
  });

  it('reads local transcript pages from disk and maps missing sessions to SessionNotFoundError', async () => {
    const workspaceCwd = await makeTempDir('qws-same-host-ws-');
    const runtimeBaseDir = await makeTempDir('qws-same-host-rt-');
    const sessionId = '11111111-2222-4333-8444-555555555555';

    const storage = new Storage(workspaceCwd, runtimeBaseDir);
    const chatsDir = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: 'rec-1',
        parentUuid: null,
        sessionId,
        timestamp: '2026-12-09T00:00:00.000Z',
        type: 'user',
        cwd: workspaceCwd,
        version: '0.29.6',
        message: { role: 'user', parts: [{ text: 'hello local transcript' }] },
      })}\n`,
      'utf8',
    );

    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });
    expect(opts.stageLargeSameHostWrites).toBe(true);
    expect(opts.readLocalTranscriptPage).toBeDefined();

    const page = await opts.readLocalTranscriptPage!({
      sessionId,
      direction: 'backward',
      limit: 10,
    });
    expect(page.v).toBe(1);
    expect(page.sessionId).toBe(sessionId);
    expect(page.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(page.events)).toContain('hello local transcript');

    await expect(
      opts.readLocalTranscriptPage!({
        sessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        direction: 'backward',
        limit: 10,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  }, 30_000);

  it('reads, anchors, caches, and invalidates local workflow history snapshots', async () => {
    const workspaceCwd = await makeTempDir('qws-wf-ws-');
    const effectiveCwd = await makeTempDir('qws-wf-eff-');
    const runtimeBaseDir = await makeTempDir('qws-wf-rt-');

    const wsWorkflowsDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    const effWorkflowsDir = new Storage(
      effectiveCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(wsWorkflowsDir, { recursive: true });
    await fs.mkdir(effWorkflowsDir, { recursive: true });

    const makeSnapshot = (
      runId: string,
      description: string,
      startTime: number,
    ): WorkflowSnapshot => ({
      runId,
      workflowName: runId,
      description,
      meta: null,
      status: 'completed',
      script: '',
      startTime,
      endTime: startTime + 100,
      phases: ['p1'],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      agentsRespawned: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      events: [],
    });

    const wsFile = path.join(wsWorkflowsDir, 'wf_ws1.json');
    const effFile = path.join(effWorkflowsDir, 'wf_eff1.json');
    await fs.writeFile(
      wsFile,
      JSON.stringify(makeSnapshot('wf_ws1', 'workspace-run', 1000)),
      'utf8',
    );
    await fs.writeFile(
      effFile,
      JSON.stringify(makeSnapshot('wf_eff1', 'effective-run', 2000)),
      'utf8',
    );

    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });

    const firstWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(firstWs.map((t) => t.id)).toEqual(['wf_ws1']);
    expect(firstWs[0]?.isHistorical).toBe(true);

    // Cache hit returns the exact cached array when disk signature is unchanged.
    const secondWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(secondWs).toBe(firstWs);

    // Effective anchor resolves its distinct storage directory.
    const effTasks = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'effective',
    });
    expect(effTasks.map((t) => t.id)).toEqual(['wf_eff1']);

    // Adding a file invalidates the cache immediately.
    await fs.writeFile(
      path.join(wsWorkflowsDir, 'wf_ws2.json'),
      JSON.stringify(makeSnapshot('wf_ws2', 'workspace-run-2', 3000)),
      'utf8',
    );
    const updatedWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(updatedWs).not.toBe(firstWs);
    expect(updatedWs.map((t) => t.id)).toEqual(['wf_ws2', 'wf_ws1']);

    // Atomic same-size / same-mtime rename replacement (different inode) invalidates cache.
    const sameLenOrig = makeSnapshot('wf_ws1', 'workspace-run-A', 1000);
    const sameLenNext = makeSnapshot('wf_ws1', 'workspace-run-B', 1000);
    const origJson = JSON.stringify(sameLenOrig);
    const nextJson = JSON.stringify(sameLenNext);
    expect(Buffer.byteLength(nextJson, 'utf8')).toBe(
      Buffer.byteLength(origJson, 'utf8'),
    );
    await fs.writeFile(wsFile, origJson, 'utf8');
    const origStat = await fs.stat(wsFile);
    const beforeIno = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(beforeIno.find((t) => t.id === 'wf_ws1')?.description).toBe(
      'workspace-run-A',
    );
    const tempReplacement = path.join(wsWorkflowsDir, '.wf_ws1.tmp');
    await fs.writeFile(tempReplacement, nextJson, 'utf8');
    await fs.utimes(tempReplacement, origStat.atime, origStat.mtime);
    await fs.rename(tempReplacement, wsFile);
    const afterStat = await fs.stat(wsFile);
    expect(afterStat.ino).not.toBe(origStat.ino);
    expect(afterStat.size).toBe(origStat.size);
    const afterIno = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(afterIno).not.toBe(beforeIno);
    expect(afterIno.find((t) => t.id === 'wf_ws1')?.description).toBe(
      'workspace-run-B',
    );

    // Transient non-ENOENT readdir error (real EACCES on POSIX non-root) preserves cached tasks.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      await fs.chmod(wsWorkflowsDir, 0o000);
      try {
        const onTransientError = await opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd,
          anchor: 'workspace',
        });
        expect(onTransientError).toBe(afterIno);
      } finally {
        await fs.chmod(wsWorkflowsDir, 0o700);
      }
    }

    // Deleting all files clears cache and returns empty array.
    await fs.rm(wsFile);
    await fs.rm(path.join(wsWorkflowsDir, 'wf_ws2.json'));
    const emptyWs = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd,
      anchor: 'workspace',
    });
    expect(emptyWs).toEqual([]);
  });

  it('clears a prior warning on a healthy cache hit and de-duplicates a recurrence', async () => {
    const workspaceCwd = await makeTempDir('qws-wf-cache-warning-ws-');
    const runtimeBaseDir = await makeTempDir('qws-wf-cache-warning-rt-');
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(workflowDir, { recursive: true });
    await fs.writeFile(
      path.join(workflowDir, 'wf_aa000008.json'),
      wfSnapshotFixture('wf_aa000008'),
      'utf8',
    );
    const daemonLog = { warn: vi.fn() };
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    const healthy = await read();
    expect(healthy.map((task) => task.id)).toEqual(['wf_aa000008']);
    expect(await read()).toBe(healthy);

    directoryReadGate.dir = workflowDir;
    directoryReadGate.code = 'EACCES';
    expect(await read()).toBe(healthy);
    expect(await read()).toBe(healthy);
    expect(daemonLog.warn).toHaveBeenCalledOnce();

    directoryReadGate.dir = '';
    directoryReadGate.code = undefined;
    expect(await read()).toBe(healthy);
    directoryReadGate.dir = workflowDir;
    directoryReadGate.code = 'EACCES';
    expect(await read()).toBe(healthy);
    expect(await read()).toBe(healthy);
    expect(daemonLog.warn).toHaveBeenCalledTimes(2);
  });

  it('keeps actual listing-stage missing directories silent and re-arms errors', async () => {
    const workspaceCwd = await makeTempDir('qws-wf-list-missing-ws-');
    const runtimeBaseDir = await makeTempDir('qws-wf-list-missing-rt-');
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(workflowDir, { recursive: true });
    await fs.writeFile(
      path.join(workflowDir, 'wf_aa000009.json'),
      wfSnapshotFixture('wf_aa000009', 300),
      'utf8',
    );
    const daemonLog = { warn: vi.fn() };
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    const healthy = await read();
    expect(healthy.map((task) => task.id)).toEqual(['wf_aa000009']);
    for (const [index, code] of ['ENOENT', 'ENOTDIR'].entries()) {
      const secondId = `wf_bb00000${index}`;
      await fs.writeFile(
        path.join(workflowDir, secondId + '.json'),
        wfSnapshotFixture(secondId, 200 - index * 10),
        'utf8',
      );
      let entered = false;
      directoryReadGate.dir = '';
      directoryReadGate.code = undefined;
      listingGate.entered = () => {
        entered = true;
        directoryReadGate.listingPhase = true;
        directoryReadGate.dir = workflowDir;
        directoryReadGate.code = code;
      };
      const duringListingError = await read();
      expect(entered).toBe(true);
      expect(duringListingError).toEqual([]);
      expect(daemonLog.warn).not.toHaveBeenCalled();

      listingGate.entered = undefined;
      directoryReadGate.dir = '';
      directoryReadGate.code = undefined;
      const recovered = await read();
      expect(recovered.map((task) => task.id)).toEqual([
        'wf_aa000009',
        ...(index === 0 ? [secondId] : ['wf_bb000000', secondId]),
      ]);
    }

    directoryReadGate.dir = workflowDir;
    directoryReadGate.code = 'EACCES';
    await read();
    expect(daemonLog.warn).toHaveBeenCalledOnce();
    directoryReadGate.code = 'ENOENT';
    await read();
    directoryReadGate.code = 'EACCES';
    await read();
    expect(daemonLog.warn).toHaveBeenCalledTimes(2);
  });

  it('preserves child error taxonomy (ENOENT with cursor/snapshot -> -32010, invalid cursor -> -32602) and honors shouldFinalizeDangling double-sampling', async () => {
    const workspaceCwd = await makeTempDir('qws-err-tax-ws-');
    const runtimeBaseDir = await makeTempDir('qws-err-tax-rt-');
    const sessionId = '33333333-4444-4555-8666-777777777777';

    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: makeFakeFsFactory(),
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });

    const storage = new Storage(workspaceCwd, runtimeBaseDir);
    const chatsDir = path.join(storage.getProjectDir(), 'chats');
    await fs.mkdir(chatsDir, { recursive: true });
    const jsonlPath = path.join(chatsDir, `${sessionId}.jsonl`);
    await fs.writeFile(
      jsonlPath,
      [
        JSON.stringify({
          uuid: 'u-1',
          parentUuid: null,
          sessionId,
          timestamp: '2026-12-09T00:00:00.000Z',
          type: 'user',
          cwd: workspaceCwd,
          version: '0.29.7',
          message: { role: 'user', parts: [{ text: 'run tool' }] },
        }),
        JSON.stringify({
          uuid: 'a-1',
          parentUuid: 'u-1',
          sessionId,
          timestamp: '2026-12-09T00:00:01.000Z',
          type: 'assistant',
          cwd: workspaceCwd,
          version: '0.29.7',
          message: {
            role: 'model',
            parts: [
              {
                functionCall: {
                  id: 'call-dangling-1',
                  name: 'read_file',
                  args: { file_path: '/tmp/a.txt' },
                },
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Invalid cursor maps to -32602 invalid_transcript_cursor.
    await expect(
      opts.readLocalTranscriptPage!({
        sessionId,
        cursor: 'not-a-valid-cursor',
        limit: 10,
      }),
    ).rejects.toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_cursor' },
    });

    // Double-sample guard: returning true before read and false after read
    // must keep the dangling tool_call non-finalized (kills single-sample mutant).
    let sampleCount = 0;
    const midTurnPage = await opts.readLocalTranscriptPage!(
      { sessionId, direction: 'backward', limit: 10 },
      {
        shouldFinalizeDangling: () => {
          sampleCount += 1;
          return sampleCount === 1;
        },
      },
    );
    expect(sampleCount).toBe(2);
    const midTurnHasFailedUpdate = midTurnPage.events.some((e) => {
      const data = e.data as Record<string, unknown>;
      return (
        data?.['sessionUpdate'] === 'tool_call_update' &&
        data?.['toolCallId'] === 'call-dangling-1' &&
        data?.['status'] === 'failed'
      );
    });
    expect(midTurnHasFailedUpdate).toBe(false);

    // R2-7: the mirrored pair (false -> true) is what kills a reduction to
    // the after-sample alone — a tool call settling between the samples must
    // not be finalized on this page either.
    let mirroredCount = 0;
    const mirroredPage = await opts.readLocalTranscriptPage!(
      { sessionId, direction: 'backward', limit: 10 },
      {
        shouldFinalizeDangling: () => {
          mirroredCount += 1;
          return mirroredCount !== 1;
        },
      },
    );
    expect(mirroredCount).toBe(2);
    expect(
      mirroredPage.events.some((e) => {
        const data = e.data as Record<string, unknown>;
        return (
          data?.['sessionUpdate'] === 'tool_call_update' &&
          data?.['toolCallId'] === 'call-dangling-1'
        );
      }),
    ).toBe(false);

    // Positive control: returning true on both samples finalizes the dangling tool_call.
    const idlePage = await opts.readLocalTranscriptPage!(
      { sessionId, direction: 'backward', limit: 10 },
      { shouldFinalizeDangling: () => true },
    );
    const idleHasFailedUpdate = idlePage.events.some((e) => {
      const data = e.data as Record<string, unknown>;
      return (
        data?.['sessionUpdate'] === 'tool_call_update' &&
        data?.['toolCallId'] === 'call-dangling-1' &&
        data?.['status'] === 'failed'
      );
    });
    expect(idleHasFailedUpdate).toBe(true);

    // R1-2: lightweight replay config populates tool_call kind !== 'other'
    // and non-empty locations from the built-in tool registry.
    const toolCallEvent = idlePage.events.find((e) => {
      const data = e.data as Record<string, unknown>;
      return (
        data?.['sessionUpdate'] === 'tool_call' &&
        data?.['toolCallId'] === 'call-dangling-1'
      );
    });
    expect(toolCallEvent).toBeDefined();
    const toolCallData = toolCallEvent!.data as Record<string, unknown>;
    expect(toolCallData['kind']).toBe('read');
    expect(toolCallData['locations']).toEqual([
      { path: '/tmp/a.txt', line: null },
    ]);

    // R1-9: two-page cursor pagination advances to record #2 without duplicating page #1.
    const firstPage = await opts.readLocalTranscriptPage!({
      sessionId,
      limit: 1,
    });
    expect(firstPage.nextCursor).toBeDefined();
    expect(JSON.stringify(firstPage.events)).toContain('run tool');
    const secondPage = await opts.readLocalTranscriptPage!({
      sessionId,
      cursor: firstPage.nextCursor!,
      limit: 1,
    });
    expect(JSON.stringify(secondPage.events)).toContain('call-dangling-1');
    expect(JSON.stringify(secondPage.events)).not.toContain('run tool');

    // Obtain a real signed pagination cursor, remove the transcript file to trigger real ENOENT,
    // and assert cursor-bearing ENOENT maps to -32010 transcript_snapshot_unavailable while
    // anchor-less ENOENT still maps to SessionNotFoundError.
    await fs.rm(jsonlPath);

    await expect(
      opts.readLocalTranscriptPage!({
        sessionId,
        cursor: firstPage.nextCursor!,
        limit: 1,
      }),
    ).rejects.toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable', sessionId },
    });

    await expect(
      opts.readLocalTranscriptPage!({
        sessionId,
        direction: 'backward',
        limit: 1,
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
  });
});

describe('mapLocalTranscriptReadError', () => {
  const sessionId = '99999999-8888-4777-8666-555555555555';

  async function makeDeps() {
    const reader = await import(
      '@qwen-code/qwen-code-core/services/session-transcript-reader.js'
    );
    const sdk = await import('@agentclientprotocol/sdk');
    const errors = await import('@qwen-code/acp-bridge/bridgeErrors');
    return {
      reader,
      deps: {
        ...reader,
        RequestError: sdk.RequestError,
        SessionNotFoundError: errors.SessionNotFoundError,
      },
    };
  }

  it('maps every error class to its own code and errorKind', async () => {
    const { reader, deps } = await makeDeps();
    const req = { sessionId };
    const map = (error: unknown) =>
      mapLocalTranscriptReadError(
        error,
        req,
        deps as unknown as Parameters<typeof mapLocalTranscriptReadError>[2],
      );

    expect(map(new reader.InvalidSessionTranscriptCursorError())).toMatchObject(
      {
        code: -32602,
        data: { errorKind: 'invalid_transcript_cursor' },
      },
    );
    expect(
      map(new reader.InvalidSessionTranscriptTurnAnchorError()),
    ).toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_turn_anchor' },
    });
    expect(map(new RangeError('limit out of range'))).toMatchObject({
      code: -32602,
      data: { errorKind: 'invalid_transcript_limit' },
    });
    expect(
      map(new reader.SessionTranscriptSnapshotUnavailableError(sessionId)),
    ).toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable', sessionId },
    });
    expect(
      map(new reader.SessionTranscriptTooLargeError(sessionId, 900, 500)),
    ).toMatchObject({
      code: -32011,
      data: {
        errorKind: 'transcript_too_large',
        snapshotSize: 900,
        maxBytes: 500,
      },
    });
    // Non-default dimension carries the conditional wire fields the client
    // uses for retry / re-anchor guidance; checked-in producers throw this
    // shape (index + measuredBytes + retryable), not the snapshot default.
    expect(
      map(
        new reader.SessionTranscriptTooLargeError(sessionId, 900, 500, {
          dimension: 'index',
          measuredBytes: 250,
          retryable: true,
        }),
      ),
    ).toMatchObject({
      code: -32011,
      data: {
        errorKind: 'transcript_too_large',
        dimension: 'index',
        measuredBytes: 250,
        retryable: true,
      },
    });
    expect(
      map(new reader.SessionTranscriptPageTooLargeError(sessionId, 800, 400)),
    ).toMatchObject({
      code: -32012,
      data: {
        errorKind: 'transcript_page_too_large',
        pageBytes: 800,
        maxBytes: 400,
      },
    });
  });

  it('splits ENOENT by anchor: cursor and snapshot re-anchor, unanchored is a missing session', async () => {
    const { deps } = await makeDeps();
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const map = (req: {
      sessionId: string;
      cursor?: string;
      snapshot?: string;
    }) =>
      mapLocalTranscriptReadError(
        enoent,
        req,
        deps as unknown as Parameters<typeof mapLocalTranscriptReadError>[2],
      );

    expect(map({ sessionId, cursor: 'c1' })).toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
    // Snapshot-only anchoring must re-anchor too; dropping the snapshot term
    // from the mapper turns this into SessionNotFoundError.
    expect(map({ sessionId, snapshot: 's1' })).toMatchObject({
      code: -32010,
      data: { errorKind: 'transcript_snapshot_unavailable' },
    });
    expect(map({ sessionId })).toBeInstanceOf(SessionNotFoundError);
  });
});

describe('local workflow history read bound', () => {
  it('fails on the bound instead of hanging when the workflow directory read stalls', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-hang-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-hang-rt-')),
    );
    try {
      const storage = new Storage(workspaceCwd, runtimeBaseDir);
      const wfDir = storage.getWorkflowRunsDir();
      await fs.mkdir(wfDir, { recursive: true });
      await fs.writeFile(
        path.join(wfDir, 'wf_aa000000.json'),
        JSON.stringify({ runId: 'wf_aa000000' }),
        'utf8',
      );
      const opts = createSameHostBridgeOptions({
        workspaceCwd,
        fsFactory: (() => {}) as never,
        allowSameHostToolWritesOutsideWorkspace: true,
        isWorkspaceTrusted: () => true,
        sessionRuntimeBaseDir: runtimeBaseDir,
      });
      // Warm the lazy imports before controlling time so this test does not
      // depend on an earlier test having loaded them.
      await opts.readLocalWorkflowHistory!({
        workspaceCwd: path.join(workspaceCwd, 'unrelated-path'),
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      listingGate.entered = markEntered;
      workflowReadGate.hang = true;
      vi.useFakeTimers();
      try {
        let captured: unknown;
        const pending = opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd: workspaceCwd,
          anchor: 'workspace',
        }).catch((error: unknown) => {
          captured = error;
        });
        // The fake clock must not reject until the production listing call is
        // actually wedged; otherwise simply arming the timer passes this test.
        await entered;
        expect(captured).toBeUndefined();
        await vi.advanceTimersByTimeAsync(60_000);
        await pending;
        expect(captured).toMatchObject({
          data: { errorKind: 'workflow_history_timeout' },
        });
      } finally {
        vi.useRealTimers();
        workflowReadGate.hang = false;
        listingGate.entered = undefined;
      }
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });
});

describe('local workflow history cache vs readability', () => {
  it('re-reads a snapshot that was skipped while unreadable once it becomes readable', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-mode-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-mode-rt-')),
    );
    const wfDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(wfDir, { recursive: true });
    const file = path.join(wfDir, 'wf_aa000001.json');
    await fs.writeFile(
      file,
      JSON.stringify({
        runId: 'wf_aa000001',
        workflowName: 'mode-flip',
        description: 'mode-flip',
        meta: null,
        status: 'completed',
        script: '',
        startTime: 1,
        endTime: 2,
        phases: [],
        phaseVisits: [],
        dispatches: [],
        agentsDispatched: 0,
        agentsCompleted: 0,
        agentsRespawned: 0,
        tokensSpent: 0,
        tokenBudgetTotal: null,
        perPhaseTokens: [],
        recentLogs: [],
        events: [],
      }),
      'utf8',
    );
    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: (() => {}) as never,
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    try {
      await fs.chmod(file, 0o000);
      expect(await read()).toEqual([]);
      // ino/mtimeNs/size are unchanged by chmod; only ctime moves.
      await fs.chmod(file, 0o644);
      const after = await read();
      expect(after.map((t) => t.id)).toContain('wf_aa000001');
    } finally {
      await fs.chmod(file, 0o644).catch(() => {});
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });
});

describe('local workflow history cache vs permanently invalid entries', () => {
  it('still caches the listing when the only skipped file is schema-invalid', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-invalid-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-invalid-rt-')),
    );
    const wfDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(wfDir, { recursive: true });
    const valid = {
      runId: 'wf_aa000002',
      workflowName: 'valid',
      description: 'valid',
      meta: null,
      status: 'completed',
      script: '',
      startTime: 1,
      endTime: 2,
      phases: [],
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      agentsRespawned: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      events: [],
    };
    await fs.writeFile(
      path.join(wfDir, 'wf_aa000002.json'),
      JSON.stringify(valid),
      'utf8',
    );
    // Readable but schema-invalid: a retry can never converge, so bypassing
    // the cache would re-parse the whole directory on every ~4s poll.
    await fs.writeFile(
      path.join(wfDir, 'wf_aa000003.json'),
      JSON.stringify({ notASnapshot: true }),
      'utf8',
    );
    const opts = createSameHostBridgeOptions({
      workspaceCwd,
      fsFactory: (() => {}) as never,
      allowSameHostToolWritesOutsideWorkspace: true,
      isWorkspaceTrusted: () => true,
      sessionRuntimeBaseDir: runtimeBaseDir,
    });
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    try {
      const first = await read();
      expect(first.map((t) => t.id)).toEqual(['wf_aa000002']);
      const second = await read();
      expect(second).toBe(first);
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });
});

describe('local workflow history cache vs non-file entries', () => {
  it('does not permanently bypass the cache for JSON directories or symlinks', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-nonfile-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-nonfile-rt-')),
    );
    const wfDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(wfDir, { recursive: true });
    await fs.mkdir(path.join(wfDir, 'directory.json'));
    if (process.platform !== 'win32') {
      await fs.symlink(
        'missing-target.json',
        path.join(wfDir, 'dangling.json'),
      );
    }
    await fs.writeFile(
      path.join(wfDir, 'wf_aa000006.json'),
      wfSnapshotFixture('wf_aa000006'),
      'utf8',
    );
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir);
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    try {
      const first = await read();
      expect(first.map((task) => task.id)).toEqual(['wf_aa000006']);
      expect(await read()).toBe(first);
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });
});

it.skipIf(process.platform === 'win32')(
  'caches a skipped symlink when only its target changes',
  async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-live-link-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-live-link-rt-')),
    );
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    const target = path.join(workspaceCwd, 'frequently-written.txt');
    try {
      await fs.mkdir(workflowDir, { recursive: true });
      await fs.writeFile(target, '{', 'utf8');
      await fs.symlink(target, path.join(workflowDir, 'linked.json'));
      await fs.writeFile(
        path.join(workflowDir, 'wf_aa000007.json'),
        wfSnapshotFixture('wf_aa000007'),
        'utf8',
      );
      const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir);
      const read = () =>
        opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd: workspaceCwd,
          anchor: 'workspace',
        });
      const first = await read();
      expect(first.map((task) => task.id)).toEqual(['wf_aa000007']);
      await fs.appendFile(target, 'x', 'utf8');
      expect(await read()).toBe(first);
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  },
);

describe('local workflow history failure paths', () => {
  const dirsToCleanup: string[] = [];

  afterEach(async () => {
    for (const directory of dirsToCleanup.splice(0)) {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  async function makeFailureDir(prefix: string): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    dirsToCleanup.push(directory);
    return fs.realpath(directory);
  }

  it('preserves and retries readable snapshots when one file fails to read', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-partial-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-partial-rt-')),
    );
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(workflowDir, { recursive: true });
    for (const [index, runId] of ['wf_ca000001', 'wf_ca000002'].entries()) {
      await fs.writeFile(
        path.join(workflowDir, `${runId}.json`),
        wfSnapshotFixture(runId, 200 - index * 10),
        'utf8',
      );
    }
    listingGate.failDir = workflowDir;
    listingGate.failFile = 'wf_ca000002';
    try {
      const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir);
      const read = () =>
        opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd: workspaceCwd,
          anchor: 'workspace',
        });
      const partial = await read();
      expect(partial.map((task) => task.id)).toEqual(['wf_ca000001']);

      listingGate.failFile = '';
      const recovered = await read();
      expect(recovered).toHaveLength(2);
      expect(recovered.map((task) => task.id)).toEqual([
        'wf_ca000001',
        'wf_ca000002',
      ]);
      expect(recovered.map((task) => task.description)).toEqual([
        'wf_ca000001',
        'wf_ca000002',
      ]);
    } finally {
      listingGate.failFile = '';
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it('does not cache a transient parent refusal after the same directory recovers', async () => {
    const workspaceCwd = await makeFailureDir('qws-wf-parent-recovery-ws-');
    const runtimeBaseDir = await makeFailureDir('qws-wf-parent-recovery-rt-');
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    const backupDir = `${workflowDir}.local`;
    const foreignRoot = await makeFailureDir('qws-wf-parent-foreign-');
    const foreignRuns = path.join(foreignRoot, 'runs');
    const runId = 'wf_ca000003';
    const file = path.join(workflowDir, `${runId}.json`);
    await fs.mkdir(workflowDir, { recursive: true });
    await fs.mkdir(foreignRuns, { recursive: true });
    await fs.writeFile(file, wfSnapshotFixture(runId), 'utf8');
    await fs.writeFile(
      path.join(foreignRuns, `${runId}.json`),
      wfSnapshotFixture(runId),
      'utf8',
    );
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir);
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    const originalOpen = nodeFs.promises.open.bind(nodeFs.promises);
    const openSpy = vi.spyOn(nodeFs.promises, 'open');
    let fired = false;
    let restored = false;
    try {
      openSpy.mockImplementation(async (...args) => {
        if (args[0] !== file || fired) return originalOpen(...args);
        fired = true;
        await fs.rename(workflowDir, backupDir);
        await fs.symlink(foreignRuns, workflowDir, 'dir');
        const handle = await originalOpen(...args);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          try {
            await close();
          } finally {
            await fs.unlink(workflowDir);
            await fs.rename(backupDir, workflowDir);
            restored = true;
          }
        };
        return handle;
      });
      expect(fired).toBe(false);
      expect(await read()).toEqual([]);
      expect(fired).toBe(true);
      expect(restored).toBe(true);
      const recovered = await read();
      expect(recovered.map((task) => task.id)).toEqual([runId]);
      expect(await read()).toBe(recovered);
      expect(
        openSpy.mock.calls.filter(([filePath]) => filePath === file),
      ).toHaveLength(2);
      expect(await fs.readFile(file, 'utf8')).toBe(wfSnapshotFixture(runId));
    } finally {
      openSpy.mockRestore();
      if (
        fired &&
        !restored &&
        (await fs.lstat(workflowDir)).isSymbolicLink()
      ) {
        await fs.unlink(workflowDir);
        await fs.rename(backupDir, workflowDir);
      }
    }
  });

  it('reports real directory read failures through the daemon logger', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-log-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-log-rt-')),
    );
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    const daemonLog = { warn: vi.fn() };
    await fs.mkdir(workflowDir, { recursive: true });
    try {
      const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
      const read = () =>
        opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd: workspaceCwd,
          anchor: 'workspace',
        });
      expect(await read()).toEqual([]);
      expect(daemonLog.warn).not.toHaveBeenCalled();

      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      await fs.chmod(workflowDir, 0o000);
      try {
        expect(await read()).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledExactlyOnceWith(
          'skipping unreadable workflow dir',
          expect.objectContaining({ directory: workflowDir, errno: 'EACCES' }),
        );
        expect(await read()).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledTimes(1);

        await fs.chmod(workflowDir, 0o700);
        expect(await read()).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledTimes(1);
        await fs.chmod(workflowDir, 0o000);
        expect(await read()).toEqual([]);
        expect(daemonLog.warn).toHaveBeenCalledTimes(2);
      } finally {
        await fs.chmod(workflowDir, 0o700);
      }
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'uses the runtime base dir for embedded server workflow history',
    async () => {
      const workspaceCwd = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-server-ws-')),
      );
      const runtimeBaseDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-server-rt-')),
      );
      const workflowDir = new Storage(
        workspaceCwd,
        runtimeBaseDir,
      ).getWorkflowRunsDir();
      await fs.mkdir(path.dirname(workflowDir), { recursive: true });
      await fs.symlink(workflowDir, workflowDir, 'dir');
      const daemonLog = { warn: vi.fn() };
      const runtimeBaseDirSpy = vi
        .spyOn(Storage, 'getRuntimeBaseDir')
        .mockReturnValueOnce(runtimeBaseDir)
        .mockReturnValue(path.join(runtimeBaseDir, 'deferred-runtime'));
      try {
        const opts = createServerSameHostBridgeOptions({
          workspaceCwd,
          fsFactory: (() => {}) as never,
          isWorkspaceTrusted: () => true,
          daemonLog,
        });
        expect(runtimeBaseDirSpy).toHaveBeenCalledOnce();
        runtimeBaseDirSpy.mockClear();
        expect(
          await opts.readLocalWorkflowHistory!({
            workspaceCwd,
            effectiveCwd: workspaceCwd,
            anchor: 'workspace',
          }),
        ).toEqual([]);
        expect(runtimeBaseDirSpy).not.toHaveBeenCalled();
        expect(daemonLog.warn).toHaveBeenCalledExactlyOnceWith(
          'skipping unreadable workflow dir',
          expect.objectContaining({ directory: workflowDir, errno: 'ELOOP' }),
        );
      } finally {
        runtimeBaseDirSpy.mockRestore();
        await fs.rm(workspaceCwd, { recursive: true, force: true });
        await fs.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'de-duplicates error pairs and re-arms all pairs after a healthy read',
    async () => {
      const workspaceCwd = await makeFailureDir('qws-wf-pairs-ws-');
      const runtimeBaseDir = await makeFailureDir('qws-wf-pairs-rt-');
      const workflowDir = new Storage(
        workspaceCwd,
        runtimeBaseDir,
      ).getWorkflowRunsDir();
      await fs.mkdir(path.dirname(workflowDir), { recursive: true });
      await fs.symlink(workflowDir, workflowDir, 'dir');
      const daemonLog = { warn: vi.fn() };
      const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
      const read = () =>
        opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd: workspaceCwd,
          anchor: 'workspace',
        });
      directoryReadGate.dir = workflowDir;
      try {
        await read();
        expect(daemonLog.warn).toHaveBeenCalledTimes(1);
        for (const [code, expectedErrnos] of [
          ['EACCES', ['ELOOP', 'EACCES']],
          ['ELOOP', ['ELOOP', 'EACCES']],
          [undefined, ['ELOOP', 'EACCES']],
          ['ELOOP', ['ELOOP', 'EACCES', 'ELOOP']],
          ['EACCES', ['ELOOP', 'EACCES', 'ELOOP', 'EACCES']],
        ] as const) {
          if (code === undefined) {
            await fs.rm(workflowDir, { recursive: true, force: true });
            await fs.mkdir(workflowDir, { recursive: true });
            directoryReadGate.dir = '';
          } else {
            directoryReadGate.dir = workflowDir;
          }
          directoryReadGate.code = code;
          await read();
          expect(
            daemonLog.warn.mock.calls.map(([, fields]) => fields?.errno),
          ).toEqual(expectedErrnos);
        }
      } finally {
        directoryReadGate.dir = '';
        directoryReadGate.code = undefined;
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    're-arms a warning after the workflow directory goes missing',
    async () => {
      const workspaceCwd = await makeFailureDir('qws-wf-missing-ws-');
      const runtimeBaseDir = await makeFailureDir('qws-wf-missing-rt-');
      const workflowDir = new Storage(
        workspaceCwd,
        runtimeBaseDir,
      ).getWorkflowRunsDir();
      await fs.mkdir(path.dirname(workflowDir), { recursive: true });
      await fs.symlink(workflowDir, workflowDir, 'dir');
      const daemonLog = { warn: vi.fn() };
      const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
      const read = () =>
        opts.readLocalWorkflowHistory!({
          workspaceCwd,
          effectiveCwd: workspaceCwd,
          anchor: 'workspace',
        });
      directoryReadGate.dir = workflowDir;
      try {
        await read();
        expect(daemonLog.warn).toHaveBeenCalledTimes(1);
        for (const [code, expected] of [
          ['ENOENT', 1],
          ['ELOOP', 2],
          ['ELOOP', 2],
        ] as const) {
          directoryReadGate.code = code;
          await read();
          expect(daemonLog.warn).toHaveBeenCalledTimes(expected);
        }
      } finally {
        directoryReadGate.dir = '';
        directoryReadGate.code = undefined;
      }
    },
  );

  it('stays silent for missing and non-directory workflow paths', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-missing-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-missing-rt-')),
    );
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    const daemonLog = { warn: vi.fn() };
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    try {
      expect(await read()).toEqual([]);
      expect(daemonLog.warn).not.toHaveBeenCalled();

      await fs.mkdir(path.dirname(workflowDir), { recursive: true });
      await fs.writeFile(workflowDir, 'not a directory');
      expect(await read()).toEqual([]);
      expect(daemonLog.warn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'retains the bounded failure state independently by directory',
    async () => {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-warn-bounds-')),
      );
      const runtimeBaseDir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-warn-bounds-rt-')),
      );
      const daemonLog = { warn: vi.fn() };
      const opts = makeWorkflowOptions(root, runtimeBaseDir, daemonLog);
      const directoryFor = (index: number) =>
        new Storage(
          path.join(root, `workspace-${index}`),
          runtimeBaseDir,
        ).getWorkflowRunsDir();
      try {
        for (let index = 0; index < 65; index++) {
          const workflowDir = directoryFor(index);
          await fs.mkdir(path.dirname(workflowDir), { recursive: true });
          await fs.symlink(workflowDir, workflowDir, 'dir');
          await opts.readLocalWorkflowHistory!({
            workspaceCwd: path.join(root, `workspace-${index}`),
            effectiveCwd: path.join(root, `workspace-${index}`),
            anchor: 'workspace',
          });
        }
        expect(daemonLog.warn).toHaveBeenCalledTimes(65);
        for (const [index, count] of [
          [63, 65],
          [1, 65],
          [0, 66],
        ] as const) {
          await opts.readLocalWorkflowHistory!({
            workspaceCwd: path.join(root, `workspace-${index}`),
            effectiveCwd: path.join(root, `workspace-${index}`),
            anchor: 'workspace',
          });
          expect(daemonLog.warn).toHaveBeenCalledTimes(count);
        }
        expect(daemonLog.warn).toHaveBeenLastCalledWith(
          'skipping unreadable workflow dir',
          expect.objectContaining({
            directory: directoryFor(0),
            errno: 'ELOOP',
          }),
        );
      } finally {
        await fs.rm(root, { recursive: true, force: true });
        await fs.rm(runtimeBaseDir, { recursive: true, force: true });
      }
    },
  );
});

const wfSnapshotFixture = (runId: string, startTime = 1) =>
  JSON.stringify({
    runId,
    workflowName: runId,
    description: runId,
    meta: null,
    status: 'completed',
    script: '',
    startTime,
    endTime: startTime + 1,
    phases: [],
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    agentsRespawned: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    perPhaseTokens: [],
    recentLogs: [],
    events: [],
  });

function makeWorkflowOptions(
  workspaceCwd: string,
  runtimeBaseDir: string,
  daemonLog?: Pick<DaemonLogger, 'warn'>,
) {
  return createSameHostBridgeOptions({
    workspaceCwd,
    fsFactory: (() => {}) as never,
    allowSameHostToolWritesOutsideWorkspace: true,
    isWorkspaceTrusted: () => true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    ...(daemonLog ? { daemonLog } : {}),
  });
}

describe('local workflow listing reliability', () => {
  it('keeps owner-scoped capture eligibility on cached local history rows', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-capture-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-capture-rt-')),
    );
    const workflowDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(workflowDir, { recursive: true });
    const owner = 'a5aa07cb-19b0-4d66-aa05-3153ce68066b';
    await fs.writeFile(
      path.join(workflowDir, 'wf_aa000010.json'),
      JSON.stringify({
        runId: 'wf_aa000010',
        parentSessionId: owner.toUpperCase(),
        description: 'capture',
        meta: null,
        status: 'completed',
        script: 'return 1;',
        startTime: 1000,
        endTime: 1001,
        phases: [],
        phaseVisits: [],
        dispatches: [],
        agentsDispatched: 0,
        agentsCompleted: 0,
        agentsRespawned: 0,
        tokensSpent: 0,
        tokenBudgetTotal: null,
        perPhaseTokens: [],
        recentLogs: [],
        events: [],
      }),
      'utf8',
    );
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir);
    const tasks = await opts.readLocalWorkflowHistory!({
      workspaceCwd,
      effectiveCwd: workspaceCwd,
      anchor: 'workspace',
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: 'wf_aa000010',
      parentSessionId: owner.toUpperCase(),
      captureAvailable: true,
    });
  });

  it('never caches an empty listing produced by a failed directory read', async () => {
    const workspaceCwd = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-emfile-ws-')),
    );
    const runtimeBaseDir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-emfile-rt-')),
    );
    const wfDir = new Storage(
      workspaceCwd,
      runtimeBaseDir,
    ).getWorkflowRunsDir();
    await fs.mkdir(wfDir, { recursive: true });
    await fs.writeFile(
      path.join(wfDir, 'wf_aa000004.json'),
      wfSnapshotFixture('wf_aa000004'),
      'utf8',
    );
    const daemonLog = { warn: vi.fn() };
    const opts = makeWorkflowOptions(workspaceCwd, runtimeBaseDir, daemonLog);
    const read = () =>
      opts.readLocalWorkflowHistory!({
        workspaceCwd,
        effectiveCwd: workspaceCwd,
        anchor: 'workspace',
      });
    try {
      // Signature readdir succeeds; the listing's own readdir throws EMFILE.
      listingGate.failDir = wfDir;
      listingGate.failOnce = true;
      expect(await read()).toEqual([]);
      expect(daemonLog.warn).toHaveBeenCalledExactlyOnceWith(
        'skipping unreadable workflow dir',
        expect.objectContaining({ directory: wfDir, errno: 'EMFILE' }),
      );
      listingGate.failOnce = true;
      expect(await read()).toEqual([]);
      expect(daemonLog.warn).toHaveBeenCalledTimes(1);
      // An empty listing caused by a read failure must not be cached: the next
      // poll retries the directory and finds the run again.
      const after = await read();
      expect(after.map((t) => t.id)).toContain('wf_aa000004');
      await fs.writeFile(
        path.join(wfDir, 'wf_bb000005.json'),
        wfSnapshotFixture('wf_bb000005'),
        'utf8',
      );
      listingGate.failOnce = true;
      expect(await read()).toEqual([]);
      expect(daemonLog.warn).toHaveBeenCalledTimes(2);
    } finally {
      await fs.rm(workspaceCwd, { recursive: true, force: true });
      await fs.rm(runtimeBaseDir, { recursive: true, force: true });
    }
  });

  it('reports retryable read failures separately from permanent validation skips', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      '@qwen-code/qwen-code-core/agents/workflow-snapshot.js'
    );
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qws-wf-counts-')),
    );
    try {
      // Empty directory is neither a read failure nor a validation skip.
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 0,
        invalid: 0,
      });
      await fs.writeFile(
        path.join(dir, 'wf_aa000005.json'),
        JSON.stringify({ notASnapshot: true }),
        'utf8',
      );
      const listing = await listWorkflowSnapshotsInDirDetailed(dir);
      expect(listing.readErrors).toBe(0);
      expect(listing.invalid).toBe(1);
      expect(listing.snapshots).toEqual([]);

      // A failed readdir must report a read error, not an empty directory.
      const notADir = path.join(dir, 'not-a-dir.json');
      await fs.writeFile(notADir, '{}', 'utf8');
      const failed = await listWorkflowSnapshotsInDirDetailed(notADir);
      expect(failed.snapshots).toEqual([]);
      expect(failed.readErrors).toBe(1);
      expect(failed.invalid).toBe(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
