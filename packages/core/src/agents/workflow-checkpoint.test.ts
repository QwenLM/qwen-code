/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  constants as fsConstants,
  promises as fs,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  resetDebugLoggingState,
  runWithDebugLogSession,
} from '../utils/debugLogger.js';
import { WorkflowJournal } from './runtime/workflow-journal.js';
import { INTERRUPTED_WORKFLOW_ERROR } from './workflow-constants.js';
import {
  checkpointFromTask,
  claimInterruptedWorkflowRun,
  claimInterruptedWorkflowRuns,
  readWorkflowCheckpoint,
  readWorkflowCheckpointDetailed,
  removeWorkflowCheckpoint,
  writeWorkflowCheckpoint,
  type WorkflowCheckpoint,
} from './workflow-checkpoint.js';
import {
  getWorkflowTaskMutationKey,
  markWorkflowRunPersistenceActive,
  tryWithWorkflowTaskMutation,
  type WorkflowTask,
} from './workflow-run-registry.js';
import {
  listWorkflowSnapshots,
  MAX_SNAPSHOT_ARGS_CHARS,
  persistWorkflowSnapshot,
  readWorkflowSnapshot,
  type WorkflowSnapshot,
} from './workflow-snapshot.js';

import { runFallbackReader } from './__tests__/workflow-no-follow-harness.js';

const RUN_ID = 'wf_0123abcd';
// A pid no test process has: the claim is told whether it is running.
const DEAD_PID = 999_999;

let root: string;
let config: Config;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-checkpoint-'));
  config = {
    storage: {
      getWorkflowRunsDir: () => root,
      getWorkflowRunJournalPath: (runId: string) =>
        path.join(root, runId, 'journal.jsonl'),
      getWorkflowRunSnapshotPath: (runId: string) =>
        path.join(root, `${runId}.json`),
      getInlineWorkflowScriptPath: (runId: string) =>
        path.join(root, 'generated', 'inline', `${runId}.js`),
      getGeneratedWorkflowsDir: () => path.join(root, 'generated'),
    },
  } as unknown as Config;
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function checkpoint(
  overrides: Partial<WorkflowCheckpoint> = {},
): WorkflowCheckpoint {
  return {
    v: 1,
    runId: RUN_ID,
    sessionId: 'session-1',
    pid: DEAD_PID,
    hostname: os.hostname(),
    startTime: 1_700_000_000_000,
    script: 'return await agent("work")',
    scriptPath: path.join(root, 'generated', 'inline', `${RUN_ID}.js`),
    meta: { name: 'audit', description: 'Audit the repo' },
    description: 'audit',
    tokenBudgetTotal: null,
    ...overrides,
  };
}

/** A run dir as a run leaves it: journal lines, then its checkpoint. */
async function leaveRun(
  cp: WorkflowCheckpoint,
  journalLines: object[] = [{ type: 'launched', version: 1 }],
): Promise<void> {
  const dir = path.join(root, cp.runId);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, 'journal.jsonl'),
    journalLines.map((line) => JSON.stringify(line) + '\n').join(''),
  );
  expect(await writeWorkflowCheckpoint(config, cp)).toBe('written');
}

const stopped = { isProcessRunning: () => false };

function task(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: RUN_ID,
    kind: 'workflow',
    runId: RUN_ID,
    description: RUN_ID,
    meta: null,
    status: 'running',
    startTime: 1_700_000_000_000,
    outputFile: '',
    outputOffset: 0,
    notified: false,
    abortController: new AbortController(),
    currentPhase: null,
    phases: [],
    phaseVisits: [],
    currentPhaseVisitId: null,
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    recentLogs: [],
    events: [],
    tokensSpent: 0,
    tokenBudgetTotal: 5000,
    perPhaseTokens: new Map(),
    pendingApprovals: [],
    script: 'return 1',
    ...overrides,
  };
}

describe('checkpointFromTask', () => {
  it('records the run, its process, and the name its script declares', () => {
    const cp = checkpointFromTask(
      task({
        scriptPath: '/scripts/audit.js',
        workflowName: 'audit',
        resumeName: 'audit',
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
        toolUseId: 'call-1',
        sourceRunId: RUN_ID,
        startMode: 'retry',
        args: { files: ['a.csv'] },
      }),
      {
        sessionId: 'session-1',
        meta: { name: 'Audit', description: 'Audit the repo' },
      },
    );

    expect(cp).toEqual({
      v: 1,
      runId: RUN_ID,
      sessionId: 'session-1',
      pid: process.pid,
      hostname: os.hostname(),
      startTime: 1_700_000_000_000,
      script: 'return 1',
      scriptPath: '/scripts/audit.js',
      meta: { name: 'Audit', description: 'Audit the repo' },
      description: 'Audit',
      workflowName: 'audit',
      resumeName: 'audit',
      sourceRef: { id: 'definition-7', revision: 'rev-3' },
      toolUseId: 'call-1',
      sourceRunId: RUN_ID,
      startMode: 'retry',
      tokenBudgetTotal: 5000,
      args: { files: ['a.csv'] },
      argsRecorded: true,
    });
  });

  it('records that there were args it could not keep', () => {
    const big = 'x'.repeat(MAX_SNAPSHOT_ARGS_CHARS);
    const cp = checkpointFromTask(task({ args: big }), {
      sessionId: 's',
      meta: null,
    });
    expect(cp.argsOmitted).toBe(true);
    expect('args' in cp).toBe(false);
    expect(cp.description).toBe(RUN_ID);
  });
});

describe('writing and reading a checkpoint', () => {
  it('round-trips, and is gone once removed', async () => {
    await fs.mkdir(path.join(root, RUN_ID));
    const cp = checkpoint({ args: [1, 2] });
    expect(await writeWorkflowCheckpoint(config, cp)).toBe('written');
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toEqual(cp);
    const mode = (await fs.stat(path.join(root, RUN_ID, 'checkpoint.json')))
      .mode;
    if (process.platform !== 'win32') expect(mode & 0o777).toBe(0o600);

    await removeWorkflowCheckpoint(config, RUN_ID);
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
  });

  // A resume refuses to start on this answer, so it must mean the write did
  // not happen -- not that there was nowhere to make it.
  it('reports a write that failed, apart from one it could not attempt', async () => {
    // No run directory: the write needs its parent to exist.
    await expect(writeWorkflowCheckpoint(config, checkpoint())).resolves.toBe(
      'failed',
    );
    const noStorage = { storage: undefined } as unknown as Config;
    await expect(
      writeWorkflowCheckpoint(noStorage, checkpoint()),
    ).resolves.toBe('unavailable');
  });

  it('ignores a checkpoint that names another run', async () => {
    await fs.mkdir(path.join(root, RUN_ID));
    await fs.writeFile(
      path.join(root, RUN_ID, 'checkpoint.json'),
      JSON.stringify(checkpoint({ runId: 'wf_ffff0000' })),
    );
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'does not write through a symlinked run directory',
    async () => {
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-outside-'));
      try {
        await fs.symlink(outside, path.join(root, RUN_ID));
        // Nowhere a checkpoint could live is not a failed write.
        expect(await writeWorkflowCheckpoint(config, checkpoint())).toBe(
          'unavailable',
        );
        await expect(fs.readdir(outside)).resolves.toEqual([]);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );
});

describe('claimInterruptedWorkflowRuns', () => {
  // A checkpoint from before `argsRecorded` existed says a run had no args
  // the only way it could: by carrying neither them nor `argsOmitted`. Read
  // as "unknown", such a run is refused a retry for want of args it never
  // had, and its resume notice asks the user for them.
  it('claims a run that had no args as a run that had none, not as one whose args are unknown', async () => {
    await leaveRun({ ...checkpoint(), argsRecorded: undefined }, [
      { type: 'launched', version: 1 },
    ]);

    const claimed = await claimInterruptedWorkflowRuns(config, stopped);

    expect(claimed[0]!.snapshot.argsRecorded).toBe(true);
    expect(claimed[0]!.snapshot).not.toHaveProperty('args');
    expect(claimed[0]!.snapshot.argsOmitted).toBeUndefined();
  });

  it('keeps a claimed run without args distinct from one whose args were too large', async () => {
    await leaveRun(checkpoint({ argsOmitted: true }), [
      { type: 'launched', version: 1 },
    ]);

    const claimed = await claimInterruptedWorkflowRuns(config, stopped);

    expect(claimed[0]!.snapshot.argsOmitted).toBe(true);
    expect(claimed[0]!.snapshot.argsRecorded).toBeUndefined();
  });

  it('turns a run whose process is gone into failed history', async () => {
    await leaveRun(
      checkpoint({ args: { files: ['a.csv'] }, resumeName: 'audit' }),
      [
        { type: 'launched', version: 1 },
        { type: 'started', key: 'k1', agentId: 'a1' },
        { type: 'result', key: 'k1', agentId: 'a1', result: 'ok' },
        { type: 'started', key: 'k2', agentId: 'a2' },
      ],
    );
    const journalWrittenAt = (
      await fs.stat(path.join(root, RUN_ID, 'journal.jsonl'))
    ).mtimeMs;

    const claimed = await claimInterruptedWorkflowRuns(config, stopped);

    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.hasJournal).toBe(true);
    expect(claimed[0]!.resumeName).toBe('audit');
    const snapshot = await readWorkflowSnapshot(config, RUN_ID);
    expect(snapshot).toEqual(claimed[0]!.snapshot);
    expect(snapshot).toMatchObject({
      runId: RUN_ID,
      parentSessionId: 'session-1',
      status: 'failed',
      error: INTERRUPTED_WORKFLOW_ERROR,
      meta: { name: 'audit', description: 'Audit the repo' },
      script: 'return await agent("work")',
      args: { files: ['a.csv'] },
      agentsDispatched: 2,
      agentsCompleted: 1,
      startTime: 1_700_000_000_000,
      endTime: journalWrittenAt,
    });
    // Claimed once: the checkpoint is gone, and the run is ordinary history.
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
    expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
    expect((await listWorkflowSnapshots(config)).map((s) => s.runId)).toEqual([
      RUN_ID,
    ]);
    // The journal stays: it is what a resume replays.
    await expect(
      fs.access(path.join(root, RUN_ID, 'journal.jsonl')),
    ).resolves.toBeUndefined();
  });

  it('excludes a pruned suffix from interrupted completion counts', async () => {
    await leaveRun(checkpoint(), [
      { type: 'launched', version: 1 },
      { type: 'started', key: 'prefix', agentId: '1' },
      { type: 'result', key: 'prefix', agentId: '1', result: 'kept' },
      { type: 'started', key: 'suffix', agentId: '2' },
      { type: 'result', key: 'suffix', agentId: '2', result: 'old' },
    ]);
    const journal = new WorkflowJournal(
      path.join(root, RUN_ID, 'journal.jsonl'),
      root,
    );
    await journal.retainReplayPrefix(new Set(['prefix']));

    const claimed = await claimInterruptedWorkflowRuns(config, stopped);

    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.snapshot).toMatchObject({
      agentsDispatched: 2,
      agentsCompleted: 1,
      status: 'failed',
    });
  });

  it('counts only the latest successful attempts when claiming interrupted history', async () => {
    await leaveRun(checkpoint(), [
      { type: 'launched', version: 1 },
      { type: 'started', key: 'prefix', agentId: '1' },
      { type: 'result', key: 'prefix', agentId: '1', result: 'kept' },
      { type: 'started', key: 'interrupted', agentId: '2' },
      { type: 'result', key: 'interrupted', agentId: '2', result: 'old' },
      { type: 'started', key: 'failed', agentId: '3' },
      { type: 'result', key: 'failed', agentId: '3', result: 'old' },
      { type: 'started', key: 'interrupted', agentId: '1' },
      { type: 'failed', key: 'failed', agentId: '2' },
    ]);

    const claimed = await claimInterruptedWorkflowRuns(config, stopped);

    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.snapshot).toMatchObject({
      agentsDispatched: 3,
      agentsCompleted: 1,
      status: 'failed',
    });
    expect(await readWorkflowSnapshot(config, RUN_ID)).toEqual(
      claimed[0]!.snapshot,
    );
  });

  it('leaves a run alone while the process that wrote it is running', async () => {
    await leaveRun(checkpoint());

    const claimed = await claimInterruptedWorkflowRuns(config, {
      isProcessRunning: (pid) => pid === DEAD_PID,
    });

    expect(claimed).toEqual([]);
    expect(await readWorkflowSnapshot(config, RUN_ID)).toBeUndefined();
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeDefined();
  });

  it('leaves a run alone when it was written on another machine', async () => {
    await leaveRun(checkpoint({ hostname: `${os.hostname()}-other` }));

    expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeDefined();
  });

  it('asks this process, not the pid, about a run this process wrote', async () => {
    await leaveRun(checkpoint({ pid: process.pid }));
    const release = markWorkflowRunPersistenceActive(config, RUN_ID);
    try {
      // Some session here still has it: not interrupted.
      expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
    } finally {
      release();
    }
    // An earlier process that happened to have our pid left it.
    const claimed = await claimInterruptedWorkflowRuns(config, {
      isProcessRunning: () => true,
    });
    expect(claimed.map((run) => run.snapshot.runId)).toEqual([RUN_ID]);
  });

  it('claims a run once when sessions of one process claim at the same time', async () => {
    await leaveRun(checkpoint());

    const [first, second] = await Promise.all([
      claimInterruptedWorkflowRuns(config, stopped),
      claimInterruptedWorkflowRuns(config, stopped),
    ]);

    expect(first.length + second.length).toBe(1);
  });

  it('does not claim a run a resume is starting', async () => {
    await leaveRun(checkpoint());
    const key = getWorkflowTaskMutationKey(config, RUN_ID);

    // A resume holds the run's lock while it starts, and is active once it has.
    await tryWithWorkflowTaskMutation(key, async () => {
      expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
    });
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeDefined();
  });

  it('does not claim a run whose checkpoint was rewritten since it was read', async () => {
    await leaveRun(checkpoint());
    const resumed = checkpoint({ startTime: 1_800_000_000_000 });

    const claimed = await claimInterruptedWorkflowRuns(config, {
      // Between the scan and the claim, a resume in another process starts.
      isProcessRunning: () => {
        writeFileSync(
          path.join(root, RUN_ID, 'checkpoint.json'),
          JSON.stringify(resumed),
        );
        return false;
      },
    });

    expect(claimed).toEqual([]);
    expect(await readWorkflowSnapshot(config, RUN_ID)).toBeUndefined();
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toEqual(resumed);
  });

  it('only removes a checkpoint the run outlived by settling', async () => {
    await leaveRun(checkpoint());
    const settled: WorkflowSnapshot = {
      runId: RUN_ID,
      meta: null,
      status: 'completed',
      script: 'return 1',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_001_000,
      result: 'done',
    };
    expect(await persistWorkflowSnapshot(config, settled)).toBe(true);

    expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
    expect(await readWorkflowSnapshot(config, RUN_ID)).toEqual(settled);
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
  });

  it('replaces the snapshot of an earlier attempt when a resume of it was interrupted', async () => {
    await persistWorkflowSnapshot(config, {
      runId: RUN_ID,
      meta: null,
      status: 'failed',
      script: 'return 1',
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_600_000_000_000,
      endTime: 1_600_000_001_000,
      error: 'first attempt',
    });
    await leaveRun(checkpoint({ sourceRunId: RUN_ID, startMode: 'retry' }), []);

    const claimed = await claimInterruptedWorkflowRuns(config, stopped);

    expect(claimed).toHaveLength(1);
    expect(await readWorkflowSnapshot(config, RUN_ID)).toMatchObject({
      error: INTERRUPTED_WORKFLOW_ERROR,
      startTime: 1_700_000_000_000,
      sourceRunId: RUN_ID,
      startMode: 'retry',
    });
  });

  it('says so when the run has no journal left to resume from', async () => {
    await leaveRun(checkpoint({ argsOmitted: true }));
    await fs.rm(path.join(root, RUN_ID, 'journal.jsonl'));

    const [run] = await claimInterruptedWorkflowRuns(config, stopped);

    expect(run!.hasJournal).toBe(false);
    expect(run!.snapshot).toMatchObject({
      argsOmitted: true,
      agentsDispatched: 0,
      endTime: 1_700_000_000_000,
    });
  });

  it('skips run directories without a checkpoint and names that are not runs', async () => {
    await fs.mkdir(path.join(root, 'wf_00000000'));
    await fs.mkdir(path.join(root, 'generated'));
    await fs.mkdir(path.join(root, 'not-a-run'));
    await fs.writeFile(
      path.join(root, 'not-a-run', 'checkpoint.json'),
      JSON.stringify(checkpoint({ runId: 'not-a-run' })),
    );

    expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
  });

  it('returns nothing without storage or a runs directory', async () => {
    expect(
      await claimInterruptedWorkflowRuns({} as unknown as Config, stopped),
    ).toEqual([]);
    await fs.rm(root, { recursive: true, force: true });
    expect(await claimInterruptedWorkflowRuns(config, stopped)).toEqual([]);
  });
});

describe('claimInterruptedWorkflowRun', () => {
  const OTHER_RUN = 'wf_4567cdef';

  it('claims the one run it is asked about, and no other', async () => {
    await leaveRun(checkpoint());
    await leaveRun(checkpoint({ runId: OTHER_RUN }));

    const claimed = await claimInterruptedWorkflowRun(config, RUN_ID, stopped);

    expect(claimed?.snapshot).toMatchObject({
      runId: RUN_ID,
      status: 'failed',
      error: INTERRUPTED_WORKFLOW_ERROR,
    });
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
    expect(await readWorkflowCheckpoint(config, OTHER_RUN)).toBeDefined();
    expect(await readWorkflowSnapshot(config, OTHER_RUN)).toBeUndefined();
  });

  it('leaves a run alone while the process that wrote it is running', async () => {
    await leaveRun(checkpoint());

    expect(
      await claimInterruptedWorkflowRun(config, RUN_ID, {
        isProcessRunning: () => true,
      }),
    ).toBeUndefined();
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeDefined();
  });

  it('returns nothing for a run with no checkpoint', async () => {
    expect(
      await claimInterruptedWorkflowRun(config, RUN_ID, stopped),
    ).toBeUndefined();
  });

  // The id reaches here from a client; it is a path segment below.
  it('touches no path for an id that is not a run id', async () => {
    const outside = path.join(root, '..', `escape-${path.basename(root)}`);
    await fs.mkdir(outside, { recursive: true });
    try {
      await fs.writeFile(
        path.join(outside, 'checkpoint.json'),
        JSON.stringify(checkpoint({ runId: `../${path.basename(outside)}` })),
      );

      expect(
        await claimInterruptedWorkflowRun(
          config,
          `../${path.basename(outside)}`,
          stopped,
        ),
      ).toBeUndefined();
      await expect(
        fs.access(path.join(outside, 'checkpoint.json')),
      ).resolves.toBeUndefined();
      expect(await fs.readdir(root)).toEqual([]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('checkpoint file read hardening', () => {
  it('refuses a valid foreign checkpoint swapped in before the open', async () => {
    if (process.platform === 'win32') return;
    const original = checkpoint();
    const file = path.join(root, RUN_ID, 'checkpoint.json');
    await leaveRun(original);
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toEqual(original);

    const foreignRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wf-foreign-checkpoint-'),
    );
    const foreign = path.join(foreignRoot, 'checkpoint.json');
    await fs.writeFile(
      foreign,
      JSON.stringify(checkpoint({ script: 'return await agent("FOREIGN")' })),
      'utf8',
    );
    const originalOpen = fs.open.bind(fs);
    const originalReadFile = fs.readFile.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    let swapped = false;
    const swap = async () => {
      if (swapped) return;
      swapped = true;
      await fs.rename(file, path.join(root, 'original-checkpoint.json'));
      await fs.symlink(foreign, file);
    };
    let refusal: string | undefined;
    try {
      // Both the old fs.readFile path and the guarded fs.open path must plant
      // the same link, or this A/B witness can pass for the wrong reason.
      readFileSpy.mockImplementationOnce(async (...args) => {
        expect((await fs.lstat(file)).isSymbolicLink()).toBe(false);
        await swap();
        return originalReadFile(...args);
      });
      openSpy.mockImplementationOnce(async (...args) => {
        await swap();
        try {
          return await originalOpen(...args);
        } catch (error) {
          refusal = (error as NodeJS.ErrnoException).code;
          throw error;
        }
      });
      expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(file);
      const flags = openSpy.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect((flags as number) & fsConstants.O_NOFOLLOW).toBe(
        fsConstants.O_NOFOLLOW,
      );
      expect(refusal).toBe('ELOOP');
      expect(await fs.readlink(file)).toBe(foreign);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      await fs.rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it('refuses a foreign checkpoint whose parent run directory was swapped', async () => {
    if (process.platform === 'win32') return;
    const original = checkpoint();
    await leaveRun(original);
    expect(await readWorkflowCheckpoint(config, RUN_ID)).toEqual(original);
    const runDir = path.join(root, RUN_ID);
    const file = path.join(runDir, 'checkpoint.json');
    const backupDir = path.join(root, 'original-run');
    const foreignRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wf-foreign-checkpoint-parent-'),
    );
    const foreignRunDir = path.join(foreignRoot, RUN_ID);
    await fs.mkdir(foreignRunDir);
    await fs.writeFile(
      path.join(foreignRunDir, 'checkpoint.json'),
      JSON.stringify(checkpoint({ script: 'FOREIGN_PARENT_SCRIPT' })),
    );
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    let opened: FileHandle | undefined;
    let swapped = false;
    try {
      openSpy.mockImplementationOnce(async (...args) => {
        await fs.rename(runDir, backupDir);
        await fs.symlink(foreignRunDir, runDir, 'dir');
        swapped = true;
        const handle = await originalOpen(...args);
        vi.spyOn(handle, 'readFile');
        vi.spyOn(handle, 'close');
        opened = handle;
        return handle;
      });
      expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
      expect(swapped).toBe(true);
      expect((await fs.lstat(runDir)).isSymbolicLink()).toBe(true);
      expect(
        JSON.parse(
          await fs.readFile(path.join(backupDir, 'checkpoint.json'), 'utf8'),
        ),
      ).toEqual(original);
      expect(opened?.readFile).not.toHaveBeenCalled();
      expect(opened?.close).toHaveBeenCalledOnce();
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(file);
    } finally {
      openSpy.mockRestore();
      await fs.rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it('refuses a schema-valid checkpoint offered through a writer-backed FIFO', async () => {
    if (process.platform === 'win32') return;
    const file = path.join(root, RUN_ID, 'checkpoint.json');
    await leaveRun(checkpoint());
    await fs.unlink(file);
    execFileSync('mkfifo', [file]);
    const originalOpen = fs.open.bind(fs);
    let opened: FileHandle | undefined;
    const openSpy = vi.spyOn(fs, 'open');
    try {
      openSpy.mockImplementationOnce(async (...args) => {
        const reader = await originalOpen(...args);
        vi.spyOn(reader, 'readFile');
        vi.spyOn(reader, 'close');
        const writer = await originalOpen(file, fsConstants.O_WRONLY);
        try {
          await writer.writeFile(
            JSON.stringify(
              checkpoint({ script: 'return await agent("FIFO_WITH_WRITER")' }),
            ),
          );
        } finally {
          await writer.close();
        }
        // Reader stays open throughout the write, so a missing isFile guard
        // would receive complete schema-valid data followed by EOF.
        opened = reader;
        return reader;
      });
      // Pin the detailed refusal outcome as `unreadable`, not `missing`:
      // callers such as `canDeleteWorkflowRunArtifacts` treat `missing` as
      // safe to delete while `unreadable` must fail closed.
      expect(await readWorkflowCheckpointDetailed(config, RUN_ID)).toEqual({
        kind: 'unreadable',
      });
      expect(opened?.readFile).not.toHaveBeenCalled();
      expect(opened?.close).toHaveBeenCalledOnce();
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(file);
      const flags = openSpy.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect((flags as number) & fsConstants.O_NONBLOCK).toBe(
        fsConstants.O_NONBLOCK,
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('reads the opened checkpoint handle when the name is swapped after open', async () => {
    if (process.platform === 'win32') return;
    const original = checkpoint({
      script: 'return await agent("LOCAL_AFTER_OPEN")',
    });
    const file = path.join(root, RUN_ID, 'checkpoint.json');
    await leaveRun(original);
    const foreignRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'wf-foreign-after-open-'),
    );
    const foreign = path.join(foreignRoot, 'checkpoint.json');
    await fs.writeFile(
      foreign,
      JSON.stringify(
        checkpoint({ script: 'return await agent("FOREIGN_AFTER_OPEN")' }),
      ),
      'utf8',
    );
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    let openedHandle: FileHandle | undefined;
    try {
      openSpy.mockImplementationOnce(async (...args) => {
        const handle = await originalOpen(...args);
        vi.spyOn(handle, 'readFile');
        openedHandle = handle;
        await fs.rename(file, path.join(root, 'original-checkpoint.json'));
        await fs.symlink(foreign, file);
        return handle;
      });
      expect(await readWorkflowCheckpoint(config, RUN_ID)).toEqual(original);
      expect(openedHandle?.readFile).toHaveBeenCalledOnce();
      expect(await fs.readlink(file)).toBe(foreign);
    } finally {
      openSpy.mockRestore();
      await fs.rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it('does not block a checkpoint read on a FIFO with no writer', async () => {
    if (process.platform === 'win32') return;
    const file = path.join(root, RUN_ID, 'checkpoint.json');
    await leaveRun(checkpoint());
    await fs.unlink(file);
    execFileSync('mkfifo', [file]);
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    try {
      openSpy.mockImplementationOnce(async (...args) => originalOpen(...args));
      expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(file);
      const flags = openSpy.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect((flags as number) & fsConstants.O_NONBLOCK).toBe(
        fsConstants.O_NONBLOCK,
      );
    } finally {
      openSpy.mockRestore();
    }
  });

  it('keeps a validated checkpoint when its close rejects', async () => {
    const original = checkpoint();
    const file = path.join(root, RUN_ID, 'checkpoint.json');
    await leaveRun(original);
    const identity = await fs.lstat(file, { bigint: true });
    const handle = {
      stat: vi.fn().mockResolvedValue(identity),
      readFile: vi.fn(async () => JSON.stringify(original)),
      close: vi.fn().mockRejectedValue(
        Object.assign(new Error('simulated checkpoint close rejection'), {
          code: 'EIO',
        }),
      ),
    };
    const openSpy = vi.spyOn(fs, 'open');
    const previousRuntimeBaseDir = Storage.getRuntimeBaseDir();
    const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
    Storage.setRuntimeBaseDir(root);
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    resetDebugLoggingState();
    const diagSessionId = '11111111-1111-4111-8111-111111111111';
    try {
      openSpy.mockResolvedValueOnce(handle as unknown as FileHandle);
      expect(
        await runWithDebugLogSession(
          { getSessionId: () => diagSessionId },
          () => readWorkflowCheckpoint(config, RUN_ID),
        ),
      ).toEqual(original);
      expect(handle.close).toHaveBeenCalledOnce();
      const logPath = Storage.getDebugLogPath(diagSessionId);
      await vi.waitFor(async () => {
        const logged = await fs.readFile(logPath, 'utf8');
        expect(logged).toContain('[WARN] [WORKFLOW_CHECKPOINT]');
        expect(logged).toContain(
          `closing checkpoint ${RUN_ID} failed: Error: simulated checkpoint close rejection`,
        );
      });
    } finally {
      resetDebugLoggingState();
      Storage.setRuntimeBaseDir(previousRuntimeBaseDir);
      if (previousDebugLogFile === undefined) {
        delete process.env['QWEN_DEBUG_LOG_FILE'];
      } else {
        process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
      }
      openSpy.mockRestore();
    }
  });

  it('accepts verifiable fallback reads and rejects inode-0 without native no-follow', async () => {
    await leaveRun(checkpoint());
    const input = {
      kind: 'checkpoint',
      file: path.join(root, RUN_ID, 'checkpoint.json'),
      runId: RUN_ID,
      storageDir: root,
    } as const;
    const healthy = await runFallbackReader(input);
    expect(healthy.value).toMatchObject({ runId: RUN_ID });
    expect(healthy.closeCount).toBe(1);
    const unverifiable = await runFallbackReader({ ...input, inodeZero: true });
    expect(unverifiable.isUndefined).toBe(true);
    expect(unverifiable.closeCount).toBe(1);
  });

  it('logs refused reads while keeping ordinary absence silent', async () => {
    await leaveRun(checkpoint());
    const previousRuntimeBaseDir = Storage.getRuntimeBaseDir();
    const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
    Storage.setRuntimeBaseDir(root);
    process.env['QWEN_DEBUG_LOG_FILE'] = '1';
    resetDebugLoggingState();
    const diagSessionId = '22222222-2222-4222-8222-222222222222';
    const openSpy = vi.spyOn(fs, 'open').mockRejectedValueOnce(
      Object.assign(new Error('identity is unverifiable'), {
        code: 'EUNVERIFIABLE',
      }),
    );
    try {
      const logPath = Storage.getDebugLogPath(diagSessionId);
      expect(
        await runWithDebugLogSession(
          { getSessionId: () => diagSessionId },
          () => readWorkflowCheckpoint(config, RUN_ID),
        ),
      ).toBeUndefined();
      await vi.waitFor(async () => {
        const logged = await fs.readFile(logPath, 'utf8');
        expect(logged).toContain('[WARN] [WORKFLOW_CHECKPOINT]');
        expect(logged).toContain(`readWorkflowCheckpoint ${RUN_ID} failed`);
        expect(logged).toContain('identity is unverifiable');
      });

      await runWithDebugLogSession(
        { getSessionId: () => diagSessionId },
        async () => {
          await fs.unlink(path.join(root, RUN_ID, 'checkpoint.json'));
          expect(await readWorkflowCheckpoint(config, RUN_ID)).toBeUndefined();
        },
      );
      const logged = await fs.readFile(logPath, 'utf8');
      expect(logged.match(/\[WARN\]/g)).toHaveLength(1);
    } finally {
      resetDebugLoggingState();
      Storage.setRuntimeBaseDir(previousRuntimeBaseDir);
      if (previousDebugLogFile === undefined) {
        delete process.env['QWEN_DEBUG_LOG_FILE'];
      } else {
        process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
      }
      openSpy.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'returns unreadable when the runs root itself is a symlink to a real run directory',
    async () => {
      const foreignRuns = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-foreign-runs-root-'),
      );
      const linkedRuns = path.join(root, 'linked-runs');
      const foreignRunDir = path.join(foreignRuns, RUN_ID);
      await fs.mkdir(foreignRunDir, { recursive: true });
      await fs.writeFile(
        path.join(foreignRunDir, 'checkpoint.json'),
        JSON.stringify(checkpoint()),
        'utf8',
      );
      await fs.symlink(foreignRuns, linkedRuns, 'dir');
      const linkedConfig = {
        storage: {
          getWorkflowRunsDir: () => linkedRuns,
          getWorkflowRunJournalPath: (runId: string) =>
            path.join(linkedRuns, runId, 'journal.jsonl'),
        },
      } as unknown as Config;
      const previousRuntimeBaseDir = Storage.getRuntimeBaseDir();
      const previousDebugLogFile = process.env['QWEN_DEBUG_LOG_FILE'];
      Storage.setRuntimeBaseDir(root);
      process.env['QWEN_DEBUG_LOG_FILE'] = '1';
      resetDebugLoggingState();
      const diagSessionId = '33333333-3333-4333-8333-333333333333';
      try {
        const logPath = Storage.getDebugLogPath(diagSessionId);
        // The run directory itself is a real directory under foreignRuns, so
        // openNoFollowWithParentIdentity would succeed without the runs-root
        // guard in readWorkflowCheckpointDetailed.
        const result = await runWithDebugLogSession(
          { getSessionId: () => diagSessionId },
          () => readWorkflowCheckpointDetailed(linkedConfig, RUN_ID),
        );
        expect(result).toEqual({ kind: 'unreadable' });
        await vi.waitFor(async () => {
          const logged = await fs.readFile(logPath, 'utf8');
          expect(logged).toContain('[WARN] [WORKFLOW_CHECKPOINT]');
          expect(logged).toContain(
            `${RUN_ID} checkpoint directory is symlinked`,
          );
        });
      } finally {
        resetDebugLoggingState();
        Storage.setRuntimeBaseDir(previousRuntimeBaseDir);
        if (previousDebugLogFile === undefined) {
          delete process.env['QWEN_DEBUG_LOG_FILE'];
        } else {
          process.env['QWEN_DEBUG_LOG_FILE'] = previousDebugLogFile;
        }
        await fs.rm(foreignRuns, { recursive: true, force: true });
      }
    },
  );
});
