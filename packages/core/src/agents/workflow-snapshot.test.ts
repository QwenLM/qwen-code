/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import vm from 'node:vm';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  toSnapshot,
  readWorkflowSnapshot,
  writeWorkflowSnapshot,
  listWorkflowSnapshots,
  deleteWorkflowSnapshot,
  snapshotArgs,
  snapshotArgsUnavailable,
  MAX_RETAINED_SNAPSHOTS,
  MAX_SNAPSHOT_ARGS_CHARS,
} from './workflow-snapshot.js';
import {
  getWorkflowTaskMutationKey,
  markWorkflowRunPersistenceActive,
  tryWithWorkflowTaskMutation,
  type WorkflowTask,
} from './workflow-run-registry.js';
import { runFallbackReader } from './__tests__/workflow-no-follow-harness.js';
import { writeWorkflowCheckpoint } from './workflow-checkpoint.js';
import type { WorkflowSnapshotListing } from './workflow-snapshot.js';

/**
 * `atomicFileWrite` imports `node:fs/promises` as a namespace, whose bindings
 * a spy cannot replace, so the only way to fail a commit is the `_testFs`
 * seam that module documents. The mock is a pass-through: every call runs the
 * real temp-and-rename, and only a test that sets the flag diverts its rename.
 */
const noFollowReaderGate = vi.hoisted(() => ({
  path: '',
  onOpened: undefined as ((handle: FileHandle) => Promise<void>) | undefined,
}));
vi.mock('../utils/no-follow-open.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/no-follow-open.js')>();
  return {
    ...actual,
    openNoFollowWithParentIdentity: (async (
      ...args: Parameters<typeof actual.openNoFollowWithParentIdentity>
    ) => {
      const handle = await actual.openNoFollowWithParentIdentity(...args);
      if (args[0] === noFollowReaderGate.path) {
        await noFollowReaderGate.onOpened?.(handle);
      }
      return handle;
    }) as typeof actual.openNoFollowWithParentIdentity,
  };
});

const atomicWrite = vi.hoisted(() => ({ renameFails: false }));

vi.mock('../utils/atomicFileWrite.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/atomicFileWrite.js')>();
  return {
    ...actual,
    atomicWriteFile: (
      ...args: Parameters<typeof actual.atomicWriteFile>
    ): Promise<void> =>
      actual.atomicWriteFile(
        args[0],
        args[1],
        args[2],
        atomicWrite.renameFails
          ? {
              ...args[3],
              rename: () =>
                Promise.reject(
                  Object.assign(new Error('ENOSPC: no space left on device'), {
                    code: 'ENOSPC',
                  }),
                ),
            }
          : args[3],
      ),
  };
});

function fakeConfig(projectDir: string): Config {
  return { storage: new Storage(projectDir) } as unknown as Config;
}

function task(overrides: Partial<WorkflowTask> = {}): WorkflowTask {
  return {
    id: 'wf_a',
    kind: 'workflow',
    runId: 'wf_a',
    description: 'demo',
    meta: { name: 'demo', description: 'd' },
    status: 'completed',
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_005_000,
    outputFile: '',
    outputOffset: 0,
    notified: true,
    abortController: new AbortController(),
    currentPhase: null,
    phases: ['Plan', 'Build'],
    phaseVisits: [],
    currentPhaseVisitId: null,
    dispatches: [],
    agentsDispatched: 3,
    agentsCompleted: 3,
    recentLogs: ['log1'],
    events: [
      {
        id: 'event-1',
        type: 'log',
        at: 1_700_000_004_000,
        message: 'log1',
      },
      {
        id: 'event-2',
        type: 'workflow-completed',
        at: 1_700_000_005_000,
      },
    ],
    tokensSpent: 450,
    tokenBudgetTotal: 1000,
    perPhaseTokens: new Map<string | null, number>([
      ['Plan', 200],
      [null, 50],
    ]),
    pendingApprovals: [],
    script: 'return 1;',
    result: { answer: 42 },
    ...overrides,
  };
}

describe('toSnapshot', () => {
  it('preserves the originating chat when a workflow is stored in project history', () => {
    const source = { ...task(), parentSessionId: 'original-chat' };
    expect(toSnapshot(source)).toMatchObject({
      parentSessionId: 'original-chat',
    });
    expect(toSnapshot(task())).not.toHaveProperty('parentSessionId');
  });

  it.each(['running', 'pausing', 'paused'] as const)(
    'rejects an active %s workflow',
    (status) => {
      expect(() => toSnapshot(task({ status }))).toThrow(
        'Cannot snapshot active workflow wf_a.',
      );
    },
  );

  it('flattens perPhaseTokens Map into [phaseOrNull, tokens] pairs', () => {
    const s = toSnapshot(
      task({
        description: 'Review and fix',
        toolUseId: 'workflow-call-1',
        workflowName: 'review-and-fix',
        sourceRunId: 'wf_source',
        startMode: 'rerun',
      }),
    );
    expect(s.perPhaseTokens).toEqual([
      ['Plan', 200],
      [null, 50],
    ]);
    expect(s.runId).toBe('wf_a');
    expect(s.script).toBe('return 1;');
    expect(s.result).toEqual({ answer: 42 });
    expect(s).toMatchObject({
      description: 'Review and fix',
      toolUseId: 'workflow-call-1',
      workflowName: 'review-and-fix',
      sourceRunId: 'wf_source',
      startMode: 'rerun',
    });
  });

  it('replaces a non-JSON-serializable result with a placeholder string', () => {
    const s = toSnapshot(task({ result: 10n }));
    expect(typeof s.result).toBe('string');
    expect(s.result).toMatch(/non-JSON-serializable/);
  });

  it('previews a completed result from the live value, before plain JSON loses it', () => {
    const result = vm.runInNewContext(
      'const o = { err: new TypeError("boom"), errors: [new Error("lost")] }; o',
    );
    const t = task({ result });
    const s = toSnapshot(t);
    expect(s.result).toBe(result);
    expect(JSON.parse(s.resultPreview!.text)).toEqual({
      err: 'TypeError: boom',
      errors: ['Error: lost'],
    });
    expect(s.resultPreview!.reportedFailures).toEqual([
      'Reported errors: ["Error: lost"]',
    ]);
    // Display only: the live entry is untouched.
    expect(t.result).toBe(result);
  });

  it('previews an undefined result, and none for a run that did not complete', () => {
    expect(toSnapshot(task({ result: undefined })).resultPreview).toEqual({
      text: '(workflow returned no value)',
      truncated: false,
      reportedFailures: [],
    });
    for (const status of ['failed', 'cancelled'] as const) {
      expect(toSnapshot(task({ status })).resultPreview).toBeUndefined();
    }
  });

  it('copies arrays defensively (snapshot is decoupled from the live entry)', () => {
    const t = task();
    const s = toSnapshot(t);
    t.phases.push('Mutated');
    t.events[0]!.at = 0;
    expect(s.phases).toEqual(['Plan', 'Build']);
    expect(s.events?.[0]?.at).toBe(1_700_000_004_000);
  });

  it('never projects live pending approval data', () => {
    const live = task({
      pendingApprovals: [
        {
          approvalId: 'APPROVAL_ID_SENTINEL',
          subagentId: 'agent-a',
          callId: 'call-1',
          name: 'Edit',
          description: 'PRIVATE_DESCRIPTION_SENTINEL',
          confirmationDetails: {
            type: 'edit',
            title: 'Edit?',
            fileName: 'secret.ts',
            filePath: '/private/secret.ts',
            fileDiff: 'PRIVATE_DIFF_SENTINEL',
            originalContent: null,
            newContent: '',
            hideAlwaysAllow: true,
            hideModify: true,
            skipIdeDiff: true,
          },
          at: 1,
        },
      ],
    });

    const serialized = JSON.stringify(toSnapshot(live));
    expect(serialized).not.toContain('APPROVAL_ID_SENTINEL');
    expect(serialized).not.toContain('PRIVATE_DESCRIPTION_SENTINEL');
    expect(serialized).not.toContain('PRIVATE_DIFF_SENTINEL');
    expect(toSnapshot(live)).not.toHaveProperty('pendingApprovals');
    expect(toSnapshot(live).events).toEqual(live.events);
  });
});

describe('writeWorkflowSnapshot + listWorkflowSnapshots', () => {
  let projectDir: string;
  let config: Config;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-snap-mod-'));
    config = fakeConfig(projectDir);
  });
  afterEach(async () => {
    await fs.rm(projectDir, { recursive: true, force: true });
  });

  const write = (overrides: Partial<WorkflowTask>) =>
    writeWorkflowSnapshot(config, task(overrides));
  const read = (runId: string) => readWorkflowSnapshot(config, runId);
  const list = () => listWorkflowSnapshots(config);
  const snapshotPath = (runId: string) =>
    config.storage.getWorkflowRunSnapshotPath(runId);
  const runsDir = () => config.storage.getWorkflowRunsDir();
  const ebusy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

  /** Rewrites run `runId`'s snapshot JSON through `edit`, into `to`. */
  async function editSnapshot(
    runId: string,
    edit: (parsed: Record<string, unknown>) => void,
    to = snapshotPath(runId),
  ) {
    const parsed: Record<string, unknown> = JSON.parse(
      await fs.readFile(snapshotPath(runId), 'utf8'),
    );
    edit(parsed);
    await fs.writeFile(to, JSON.stringify(parsed), 'utf8');
  }

  /** Writes `content` at `file`, creating its directory. */
  async function writeFileAt(file: string, content: string) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf8');
    return file;
  }
  const writeJournal = (runId: string) =>
    writeFileAt(config.storage.getWorkflowRunJournalPath(runId), '{}\n');
  const writeInlineScript = (runId: string) =>
    writeFileAt(config.storage.getInlineWorkflowScriptPath(runId), 'return 1');

  /** Writes a run with journal and inline script, its snapshot the oldest. */
  async function seedAgedRun(runId: string) {
    await write({ runId });
    const journalPath = await writeJournal(runId);
    const inlinePath = await writeInlineScript(runId);
    await fs.utimes(snapshotPath(runId), new Date(0), new Date(0));
    return { journalPath, inlinePath };
  }

  /** Writes a cap's worth of runs `wf_<prefix><hex i>`, newer than seeds. */
  async function writeCapOfRuns(prefix: string, t0: number, cfg = config) {
    for (let i = 0; i < MAX_RETAINED_SNAPSHOTS; i++) {
      const runId = `wf_${prefix}${i.toString(16)}`;
      await writeWorkflowSnapshot(cfg, task({ runId, startTime: t0 + i }));
    }
  }

  async function expectOnlySnapshotPruned(
    runId: string,
    kept: { journalPath: string; inlinePath: string },
  ) {
    await expect(fs.access(snapshotPath(runId))).rejects.toThrow();
    await expect(fs.access(kept.journalPath)).resolves.toBeUndefined();
    await expect(fs.access(kept.inlinePath)).resolves.toBeUndefined();
  }

  it('round-trips a snapshot through disk', async () => {
    await write({
      runId: 'wf_rt',
      toolUseId: 'workflow-call-1',
      parentSessionId: 'original-chat',
    });
    const snapshots = await list();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].runId).toBe('wf_rt');
    expect(snapshots[0].toolUseId).toBe('workflow-call-1');
    expect(snapshots[0].parentSessionId).toBe('original-chat');
    expect(snapshots[0].perPhaseTokens).toEqual([
      ['Plan', 200],
      [null, 50],
    ]);
    expect(snapshots[0].events).toEqual(task().events);
  });

  // A resume after a restart has a run id and no registry entry, and the
  // snapshot is what still says what the run recorded about itself.
  it('reads one run back by id, its source reference included', async () => {
    await write({
      runId: 'wf_one',
      sourceRef: { id: 'definition-7', revision: 'rev-3' },
    });
    await write({ runId: 'wf_other' });

    const snapshot = await read('wf_one');
    expect(snapshot?.runId).toBe('wf_one');
    expect(snapshot?.sourceRef).toEqual({
      id: 'definition-7',
      revision: 'rev-3',
    });
    expect((await read('wf_other'))?.sourceRef).toBeUndefined();
  });

  it('reads nothing for a run with no snapshot, an unparseable one, or a file that is not one', async () => {
    await expect(read('wf_absent')).resolves.toBeUndefined();

    await writeFileAt(snapshotPath('wf_broken'), '{not json');
    await expect(read('wf_broken')).resolves.toBeUndefined();

    await fs.writeFile(
      snapshotPath('wf_other_shape'),
      JSON.stringify({ sourceRef: { id: 'a', revision: 'b' } }),
      'utf8',
    );
    await expect(read('wf_other_shape')).resolves.toBeUndefined();

    await expect(
      readWorkflowSnapshot({} as Config, 'wf_absent'),
    ).resolves.toBeUndefined();
  });

  // A retry keys its journal from a hash of the run's args, so "the run had
  // none" has to be a recorded fact rather than the absence of a field: a
  // snapshot from before args were kept looks the same and must be refused.
  // The daemon refuses a restart on this answer and the task projection
  // reports it, so the two must never disagree about one snapshot.
  it.each([
    [
      'args it kept',
      { args: { a: 1 }, argsRecorded: true } as const,
      undefined,
    ],
    ['no args, recorded as none', { argsRecorded: true } as const, undefined],
    ['args too large to keep', { argsOmitted: true } as const, 'omitted'],
    ['a snapshot from before args were kept', {}, 'unrecorded'],
  ])('says of %s why a restart has no args to use', (_case, fields, why) => {
    expect(snapshotArgsUnavailable(fields)).toBe(why);
  });

  it('records that a run had no args, and rejects a marker that is not true', async () => {
    expect(snapshotArgs(undefined)).toEqual({ argsRecorded: true });
    expect(snapshotArgs({ q: 1 })).toEqual({
      args: { q: 1 },
      argsRecorded: true,
    });
    expect(snapshotArgs('x'.repeat(MAX_SNAPSHOT_ARGS_CHARS + 1))).toEqual({
      argsOmitted: true,
    });

    await write({ runId: 'wf_none' });
    expect(await read('wf_none')).toMatchObject({ argsRecorded: true });
    expect((await read('wf_none'))?.args).toBeUndefined();

    await editSnapshot(
      'wf_none',
      (parsed) =>
        Object.assign(parsed, { runId: 'wf_bad_marker', argsRecorded: 'yes' }),
      snapshotPath('wf_bad_marker'),
    );
    await expect(read('wf_bad_marker')).resolves.toBeUndefined();
  });

  // What a snapshot holds is started as a run, not only displayed, so the
  // reader makes the two checks the checkpoint reader makes.
  it('reads nothing through a symlink, or from a file that names another run', async () => {
    await write({ runId: 'wf_real' });
    const real = snapshotPath('wf_real');

    // The shape that matters: the link points outside the runs directory at
    // a file that does name this run, so only refusing the link refuses it.
    const outside = path.join(
      await fs.mkdtemp(path.join(os.tmpdir(), 'wf-outside-')),
      'planted.json',
    );
    await editSnapshot(
      'wf_real',
      (parsed) => (parsed['runId'] = 'wf_planted'),
      outside,
    );
    const planted = snapshotPath('wf_planted');
    await fs.symlink(outside, planted);
    await expect(read('wf_planted')).resolves.toBeUndefined();
    // Reading it directly is what the link would have delivered.
    expect(JSON.parse(await fs.readFile(planted, 'utf8')).runId).toBe(
      'wf_planted',
    );

    // A file placed under one id that claims to be another run.
    await fs.writeFile(
      snapshotPath('wf_mismatch'),
      await fs.readFile(real, 'utf8'),
      'utf8',
    );
    await expect(read('wf_mismatch')).resolves.toBeUndefined();

    // The run's own snapshot still reads.
    expect((await read('wf_real'))?.runId).toBe('wf_real');
  });

  it('refuses a snapshot swapped to a foreign link before a single-run open', async () => {
    if (process.platform === 'win32') return;
    const file = snapshotPath('wf_resume');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}\n', 'utf8');
    const foreignRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qws-single-swap-'),
    );
    const foreign = path.join(foreignRoot, 'planted.json');
    await fs.writeFile(
      foreign,
      JSON.stringify(
        toSnapshot(task({ runId: 'wf_resume', script: 'FOREIGN_SCRIPT' })),
      ),
      'utf8',
    );
    const originalOpen = fs.open.bind(fs);
    const originalReadFile = fs.readFile.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');
    let swapped = false;
    const swapToForeignLink = async () => {
      if (swapped) return;
      swapped = true;
      // Snapshot storage and the temp root can be different filesystems.
      await fs.unlink(file);
      await fs.symlink(foreign, file);
    };
    try {
      // Arm both the legacy fs.readFile route and the guarded fs.open route,
      // so the A/B fixture cannot lose its swap at a tool-binding boundary.
      openSpy.mockImplementationOnce(async (...args) => {
        await swapToForeignLink();
        return originalOpen(...args);
      });
      readFileSpy.mockImplementationOnce(async (...args) => {
        expect((await fs.lstat(file)).isFile()).toBe(true);
        await swapToForeignLink();
        return originalReadFile(...args);
      });
      await expect(read('wf_resume')).resolves.toBeUndefined();
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openSpy.mock.calls[0][0]).toBe(file);
      expect(typeof openSpy.mock.calls[0][1]).toBe('number');
      const flags = openSpy.mock.calls[0][1] as number;
      expect(flags & fsConstants.O_NOFOLLOW).toBe(fsConstants.O_NOFOLLOW);
      expect(await fs.readlink(file)).toBe(foreign);
    } finally {
      readFileSpy.mockRestore();
      openSpy.mockRestore();
      await fs.rm(foreignRoot, { recursive: true, force: true });
    }
  });

  it('keeps a valid single-run snapshot when its close rejects', async () => {
    const file = snapshotPath('wf_resume_close');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{}\n', 'utf8');
    const identity = await fs.lstat(file, { bigint: true });
    const handle = {
      stat: vi.fn().mockResolvedValue(identity),
      readFile: vi.fn(async () =>
        JSON.stringify(toSnapshot(task({ runId: 'wf_resume_close' }))),
      ),
      close: vi.fn().mockRejectedValue(
        Object.assign(new Error('simulated single-run close rejection'), {
          code: 'EIO',
        }),
      ),
    };
    const openSpy = vi.spyOn(fs, 'open');
    try {
      openSpy.mockResolvedValueOnce(handle as unknown as FileHandle);
      const result = await read('wf_resume_close');
      expect(result?.runId).toBe('wf_resume_close');
      expect(result?.script).toBe('return 1;');
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('does not block a single-run read on a FIFO', async () => {
    if (process.platform === 'win32') return;
    const file = snapshotPath('wf_fifo');
    await fs.mkdir(path.dirname(file), { recursive: true });
    execFileSync('mkfifo', [file]);
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    try {
      openSpy.mockImplementationOnce(async (...args) => originalOpen(...args));
      await expect(read('wf_fifo')).resolves.toBeUndefined();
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

  it('loads a legacy snapshot without an event ledger', async () => {
    await write({ runId: 'wf_legacy' });
    await editSnapshot('wf_legacy', (parsed) => {
      delete parsed['events'];
      delete parsed['phaseVisits'];
      delete parsed['dispatches'];
      delete parsed['description'];
    });

    const snapshots = await list();

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].events).toBeUndefined();
  });

  // Snapshots written before resume respawns were counted have no field for
  // it. An old run's history is worth more than a uniform shape, so the
  // validator accepts its absence rather than discarding the run.
  it('loads a snapshot written before respawns were counted', async () => {
    await write({ runId: 'wf_prerespawn' });
    await editSnapshot('wf_prerespawn', (parsed) => {
      expect(parsed['agentsRespawned']).toBe(0);
      delete parsed['agentsRespawned'];
    });

    const snapshots = await list();

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].agentsRespawned).toBeUndefined();
  });

  // The large-run flag is history worth keeping: a run's snapshot is what the
  // user reads after the fact to see why it was big. Older snapshots have no
  // flag and still load; a malformed one is not trusted.
  it('keeps the large-run flag, and loads snapshots without one', async () => {
    const sizeWarning = {
      axis: 'agents' as const,
      scheduledAgents: 16,
      totalTokens: 0,
      projectedTokens: 1_120_000,
      agentCap: 15,
      tokenCap: 1_500_000,
      capFromGuideline: true,
      at: 1_700_000_000_500,
    };
    await write({ runId: 'wf_sized', sizeWarning });
    await write({ runId: 'wf_unsized', startTime: 1_700_000_000_001 });

    const snapshots = await list();

    expect(snapshots.find((s) => s.runId === 'wf_sized')?.sizeWarning).toEqual(
      sizeWarning,
    );
    expect(
      snapshots.find((s) => s.runId === 'wf_unsized')?.sizeWarning,
    ).toBeUndefined();
  });

  it('reads back the preview a written run kept, where the raw result lost it', async () => {
    const result = vm.runInNewContext(
      'const o = { marker: "M", errors: [new Error("kept")] }; o.self = o; o',
    );
    const live = toSnapshot(task({ runId: 'wf_preview', result }));
    await write({ runId: 'wf_preview', result });

    const back = await read('wf_preview');
    expect(back?.result).toMatch(/non-JSON-serializable/);
    expect(back?.resultPreview).toEqual(live.resultPreview);
    expect(back?.resultPreview?.reportedFailures).toEqual([
      'Reported errors: ["Error: kept"]',
    ]);
  });

  it('keeps a run whose result cannot be formatted', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    await expect(write({ runId: 'wf_hostile', result: proxy })).resolves.toBe(
      true,
    );
    expect((await read('wf_hostile'))?.resultPreview).toBeDefined();
  });

  it('loads a snapshot written before result previews', async () => {
    await write({ runId: 'wf_nopreview', result: { a: 1 } });
    await editSnapshot('wf_nopreview', (parsed) => {
      delete parsed['resultPreview'];
    });
    expect((await read('wf_nopreview'))?.result).toEqual({ a: 1 });
  });

  it.each([
    ['a non-object', 'text'],
    [
      'a text that is not a string',
      { text: 1, truncated: false, reportedFailures: [] },
    ],
    ['a missing truncated flag', { text: 'x', reportedFailures: [] }],
    [
      'too many reported failures',
      { text: 'x', truncated: false, reportedFailures: ['a', 'b', 'c', 'd'] },
    ],
  ])(
    'discards a snapshot whose result preview is %s',
    async (_label, value) => {
      await write({ runId: 'wf_badpreview' });
      await editSnapshot('wf_badpreview', (parsed) => {
        parsed['resultPreview'] = value;
      });
      expect(await list()).toHaveLength(0);
      expect(await read('wf_badpreview')).toBeUndefined();
    },
  );

  it('rejects a malformed parent session identity instead of selecting another chat', async () => {
    await write({ runId: 'wf_badowner' });
    await editSnapshot('wf_badowner', (parsed) => {
      parsed['parentSessionId'] = 123;
    });
    expect(await list()).toHaveLength(0);
  });

  it('discards a snapshot whose size warning is malformed', async () => {
    await write({ runId: 'wf_badsize' });
    await editSnapshot('wf_badsize', (parsed) => {
      parsed['sizeWarning'] = { axis: 'time' };
    });

    expect(await list()).toHaveLength(0);
  });

  it('records the respawn count it was given', async () => {
    await write({ runId: 'wf_respawned', agentsRespawned: 2 });

    const snapshots = await list();

    expect(snapshots[0].agentsRespawned).toBe(2);
  });

  it('freezes the snapshot projection before the first fs await', async () => {
    // R11-27: in-flight dispatches keep mutating the live entry across
    // the fs yields — a projection captured after the first await would
    // freeze the snapshot at an fs-timing-dependent point mid-drain
    // (agents_completed reading higher than the settlement value).
    const t = task({ runId: 'wf_freeze', agentsCompleted: 1 });
    const realMkdir = fs.mkdir.bind(fs);
    const mkdirSpy = vi
      .spyOn(fs, 'mkdir')
      .mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
        // Simulate an in-flight dispatch draining across the yield.
        t.agentsCompleted += 1;
        return realMkdir(...args);
      });
    try {
      await writeWorkflowSnapshot(config, t);
    } finally {
      mkdirSpy.mockRestore();
    }
    const snapshots = await list();
    expect(snapshots).toHaveLength(1);
    // The settlement value, not the post-await drained value.
    expect(snapshots[0].agentsCompleted).toBe(1);
  });

  // A snapshot carries the run's script and up to 256 KiB of args, so the
  // write is long enough to be interrupted -- and a torn file fails
  // validation on read, dropping the run from the history it is there to
  // preserve.
  it('keeps the previous snapshot whole when the write cannot be committed', async () => {
    await write({ runId: 'wf_torn', agentsCompleted: 3 });
    const file = snapshotPath('wf_torn');
    const before = await fs.readFile(file, 'utf8');

    atomicWrite.renameFails = true;
    try {
      await expect(
        write({ runId: 'wf_torn', agentsCompleted: 99 }),
      ).resolves.toBe(false);
    } finally {
      atomicWrite.renameFails = false;
    }

    // Not half of the new snapshot, and not the new one either: the run is
    // still in history, exactly as it was.
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect((await read('wf_torn'))?.agentsCompleted).toBe(3);
    // And the failure leaves nothing behind for the sweep to find.
    expect(
      (await fs.readdir(runsDir())).filter((f) => f.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('writes a snapshot the project owner alone can read', async () => {
    await write({ runId: 'wf_mode' });
    const stat = await fs.stat(snapshotPath('wf_mode'));
    // Matches the run's journal, checkpoint and persisted script: it holds
    // the same script and args they do.
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o777).toBe(0o600);
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'sweeps a stale temp through the original parent after a later swap',
    async () => {
      const dir = runsDir();
      const backupDir = `${dir}.temp-original`;
      const tempName = 'wf_abcd.json.deadbeef.tmp';
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, tempName), 'LOCAL_STALE');
      await fs.utimes(path.join(dir, tempName), new Date(0), new Date(0));
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-temp-foreign-parent-'),
      );
      const foreignRuns = path.join(foreignRoot, 'runs');
      await fs.mkdir(foreignRuns);
      await fs.writeFile(path.join(foreignRuns, tempName), 'FOREIGN_TEMP');
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      let directory: FileHandle | undefined;
      let swapped = false;
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== dir || swapped) return handle;
          vi.spyOn(handle, 'close');
          directory = handle;
          await fs.rename(dir, backupDir);
          await fs.symlink(foreignRuns, dir, 'dir');
          swapped = true;
          return handle;
        });
        await expect(write({ runId: 'wf_new' })).resolves.toBe(true);
        expect(swapped).toBe(true);
        await expect(
          fs.readFile(path.join(dir, tempName), 'utf8'),
        ).resolves.toBe('FOREIGN_TEMP');
        await expect(
          fs.access(path.join(backupDir, tempName)),
        ).rejects.toThrow();
        expect(directory?.close).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it('neither lists nor prunes a temp file from an unfinished write', async () => {
    await write({ runId: 'wf_keep' });
    // Named exactly as an interrupted write would leave it, and young
    // enough that the sweep must leave it alone.
    const temp = path.join(runsDir(), 'wf_bee9.json.0123456789ab.tmp');
    await fs.writeFile(temp, 'half a snapshot', 'utf8');

    expect((await list()).map((s) => s.runId)).toEqual(['wf_keep']);

    await write({ runId: 'wf_keep' });
    await expect(fs.readFile(temp, 'utf8')).resolves.toBe('half a snapshot');
  });

  it('sweeps a snapshot temp file once it is too old to be in flight', async () => {
    await write({ runId: 'wf_sweep' });
    const dir = runsDir();
    const stale = path.join(dir, 'wf_dead1.json.abcdef012345.tmp');
    const inFlight = path.join(dir, 'wf_beef2.json.abcdef012345.tmp');
    const notOurs = path.join(dir, 'editor-scratch.tmp');
    for (const file of [stale, inFlight, notOurs]) {
      await fs.writeFile(file, 'x', 'utf8');
    }
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(stale, longAgo, longAgo);
    await fs.utimes(notOurs, longAgo, longAgo);

    await write({ runId: 'wf_sweep' });

    await expect(fs.access(stale)).rejects.toThrow();
    // A write in another process may still be holding this one.
    await expect(fs.access(inFlight)).resolves.toBeUndefined();
    // Only this module's own temp naming is swept, however old.
    await expect(fs.access(notOurs)).resolves.toBeUndefined();
  });

  it('lists newest-first by startTime', async () => {
    await write({ runId: 'wf_old', startTime: 1_000 });
    await write({ runId: 'wf_new', startTime: 9_000 });
    expect((await list()).map((s) => s.runId)).toEqual(['wf_new', 'wf_old']);
  });

  it('returns [] when the workflows dir does not exist', async () => {
    expect(await list()).toEqual([]);
  });

  it('skips unparseable snapshot files', async () => {
    await write({ runId: 'wf_good' });
    await fs.writeFile(
      path.join(runsDir(), 'broken.json'),
      '{ not json',
      'utf8',
    );
    expect((await list()).map((s) => s.runId)).toEqual(['wf_good']);
  });

  it('skips parseable files that do not match the snapshot contract', async () => {
    await write({ runId: 'wf_good' });
    await fs.writeFile(
      path.join(runsDir(), 'wf_invalid.json'),
      JSON.stringify({ runId: 'wf_invalid', status: 'completed' }),
      'utf8',
    );

    expect((await list()).map((s) => s.runId)).toEqual(['wf_good']);
  });

  it('closes a substituted FIFO without reading its valid payload', async () => {
    if (process.platform === 'win32') return;
    const file = snapshotPath('wf_f1f0cafe');
    await fs.mkdir(path.dirname(file), { recursive: true });
    execFileSync('mkfifo', [file]);
    let opened: FileHandle | undefined;
    noFollowReaderGate.path = file;
    noFollowReaderGate.onOpened = async (handle) => {
      vi.spyOn(handle, 'readFile');
      vi.spyOn(handle, 'close');
      const writer = await fs.open(file, fsConstants.O_WRONLY);
      await writer.writeFile(
        JSON.stringify(toSnapshot(task({ runId: 'wf_f1f0cafe' }))),
      );
      await writer.close();
      opened = handle;
    };
    try {
      expect(await readWorkflowSnapshot(config, 'wf_f1f0cafe')).toBe(undefined);
      expect(opened?.readFile).not.toHaveBeenCalled();
      expect(opened?.close).toHaveBeenCalledOnce();
    } finally {
      noFollowReaderGate.path = '';
      noFollowReaderGate.onOpened = undefined;
    }
  });

  it('deletes one saved run and its resume journal', async () => {
    const runId = 'wf_abcd';
    await write({ runId });
    const journalPath = await writeJournal(runId);
    const inlinePath = await writeInlineScript(runId);

    await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(true);

    await expect(fs.access(snapshotPath(runId))).rejects.toThrow();
    await expect(fs.access(path.dirname(journalPath))).rejects.toThrow();
    await expect(fs.access(inlinePath)).rejects.toThrow();
    await expect(list()).resolves.toEqual([]);
  });

  it('keeps the snapshot and reports failure when journal deletion fails', async () => {
    const runId = 'wf_dead';
    await write({ runId });
    const journalPath = await writeJournal(runId);
    const rmSpy = vi.spyOn(fs, 'rm').mockRejectedValueOnce(ebusy());

    await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(false);
    expect(rmSpy).toHaveBeenCalledTimes(1);

    rmSpy.mockRestore();
    await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
    await expect(fs.access(path.dirname(journalPath))).resolves.toBeUndefined();
  });

  it('keeps the snapshot when inline script deletion fails', async () => {
    const runId = 'wf_dead';
    await write({ runId });
    const inlinePath = await writeInlineScript(runId);
    const rmSpy = vi
      .spyOn(fs, 'rm')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(ebusy());

    await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(false);

    rmSpy.mockRestore();
    await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
    await expect(fs.access(inlinePath)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')(
    'deletes all run artifacts through the pinned parent after its name changes',
    async () => {
      const runId = 'wf_abcd';
      await write({ runId });
      await writeJournal(runId);
      const inline = config.storage.getInlineWorkflowScriptPath(runId);
      await fs.mkdir(path.dirname(inline), { recursive: true });
      await fs.writeFile(inline, 'LOCAL_INLINE');
      const dir = runsDir();
      const backupDir = `${dir}.deletion-original`;
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-explicit-delete-foreign-'),
      );
      const foreignRuns = path.join(foreignRoot, 'runs');
      await fs.mkdir(path.join(foreignRuns, runId), { recursive: true });
      await fs.mkdir(path.join(foreignRuns, 'generated', 'inline'), {
        recursive: true,
      });
      await fs.writeFile(path.join(foreignRuns, `${runId}.json`), 'FOREIGN');
      await fs.writeFile(
        path.join(foreignRuns, runId, 'journal.jsonl'),
        'FOREIGN',
      );
      await fs.writeFile(
        path.join(foreignRuns, 'generated', 'inline', `${runId}.js`),
        'FOREIGN',
      );
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      let directory: FileHandle | undefined;
      let swapped = false;
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== dir || swapped) return handle;
          vi.spyOn(handle, 'close');
          directory = handle;
          await fs.rename(dir, backupDir);
          await fs.symlink(foreignRuns, dir, 'dir');
          swapped = true;
          return handle;
        });
        await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(true);
        expect(swapped).toBe(true);
        for (const relative of [
          `${runId}.json`,
          path.join(runId, 'journal.jsonl'),
          path.join('generated', 'inline', `${runId}.js`),
        ]) {
          await expect(
            fs.readFile(path.join(dir, relative), 'utf8'),
          ).resolves.toBe('FOREIGN');
          await expect(
            fs.access(path.join(backupDir, relative)),
          ).rejects.toThrow();
        }
        expect(directory?.close).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'closes the directory handle when its stat rejects',
    async () => {
      const dir = runsDir();
      await fs.mkdir(dir, { recursive: true });
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      let directory: FileHandle | undefined;
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== dir) return handle;
          vi.spyOn(handle, 'stat').mockRejectedValue(
            Object.assign(new Error('simulated directory stat failure'), {
              code: 'EIO',
            }),
          );
          vi.spyOn(handle, 'close');
          directory = handle;
          return handle;
        });
        await expect(deleteWorkflowSnapshot(config, 'wf_abcd')).resolves.toBe(
          false,
        );
        expect(directory).toBeDefined();
        expect(directory?.close).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it('reports success when the entire runs directory is already absent', async () => {
    await fs.rm(runsDir(), { recursive: true, force: true });
    await expect(deleteWorkflowSnapshot(config, 'wf_abcd')).resolves.toBe(true);
  });

  it.skipIf(process.platform !== 'linux').each(['generated', 'inline'])(
    'does not delete through a linked %s parent',
    async (component) => {
      const runId = 'wf_abcd';
      await write({ runId });
      await writeJournal(runId);
      const dir = runsDir();
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-inline-parent-foreign-'),
      );
      await fs.writeFile(path.join(foreignRoot, `${runId}.js`), 'FOREIGN');
      const linkPath =
        component === 'generated'
          ? path.join(dir, 'generated')
          : path.join(dir, 'generated', 'inline');
      await fs.mkdir(path.dirname(linkPath), { recursive: true });
      await fs.rm(linkPath, { recursive: true, force: true });
      await fs.symlink(foreignRoot, linkPath, 'dir');
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      const opened: FileHandle[] = [];
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          vi.spyOn(handle, 'close');
          opened.push(handle);
          return handle;
        });
        await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(
          false,
        );
        expect(
          await fs.readFile(path.join(foreignRoot, `${runId}.js`), 'utf8'),
        ).toBe('FOREIGN');
        await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
        await expect(
          fs.access(config.storage.getWorkflowRunJournalPath(runId)),
        ).resolves.toBeUndefined();
        expect(opened).toHaveLength(component === 'inline' ? 3 : 2);
        for (const handle of opened)
          expect(handle.close).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it('refuses explicit deletion while a foreign checkpoint writer is alive', async () => {
    const runId = 'wf_abcd';
    await write({ runId });
    await writeJournal(runId);
    const inline = config.storage.getInlineWorkflowScriptPath(runId);
    await fs.mkdir(path.dirname(inline), { recursive: true });
    await fs.writeFile(inline, 'LOCAL_INLINE');
    await writeWorkflowCheckpoint(config, {
      v: 1,
      runId,
      sessionId: 'session',
      pid: 1,
      hostname: os.hostname(),
      startTime: 1,
      script: 'return 1;',
      meta: null,
      description: 'live foreign writer',
      tokenBudgetTotal: null,
    });
    await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(false);
    await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
    await expect(
      fs.access(config.storage.getWorkflowRunJournalPath(runId)),
    ).resolves.toBeUndefined();
    await expect(fs.access(inline)).resolves.toBeUndefined();
  });

  it('prunes a stale snapshot but keeps artifacts of a live foreign writer', async () => {
    await writeCapOfRuns('c', 2_000);
    await fs.unlink(snapshotPath('wf_c1d'));
    const runId = 'wf_a0';
    await write({ runId, startTime: 1 });
    await writeJournal(runId);
    const inline = config.storage.getInlineWorkflowScriptPath(runId);
    await fs.mkdir(path.dirname(inline), { recursive: true });
    await fs.writeFile(inline, 'LOCAL_INLINE');
    await writeWorkflowCheckpoint(config, {
      v: 1,
      runId,
      sessionId: 'session',
      pid: 1,
      hostname: os.hostname(),
      startTime: 1,
      script: 'return 1;',
      meta: null,
      description: 'live foreign writer',
      tokenBudgetTotal: null,
    });
    await fs.utimes(snapshotPath(runId), new Date(0), new Date(0));
    await write({ runId: 'wf_commit' });
    await expect(fs.access(snapshotPath(runId))).rejects.toThrow();
    await expect(
      fs.access(config.storage.getWorkflowRunJournalPath(runId)),
    ).resolves.toBeUndefined();
    await expect(fs.access(inline)).resolves.toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'keeps snapshot and journal when inline preflight refuses a linked parent',
    async () => {
      await writeCapOfRuns('c', 2_000);
      await fs.unlink(snapshotPath('wf_c1d'));
      const runId = 'wf_a0';
      await write({ runId, startTime: 1 });
      await writeJournal(runId);
      await fs.utimes(snapshotPath(runId), new Date(0), new Date(0));
      const dir = runsDir();
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-prune-inline-preflight-'),
      );
      await fs.writeFile(path.join(foreignRoot, `${runId}.js`), 'FOREIGN');
      const inlineDir = path.join(dir, 'generated', 'inline');
      await fs.mkdir(path.dirname(inlineDir), { recursive: true });
      await fs.rm(inlineDir, { recursive: true, force: true });
      await fs.symlink(foreignRoot, inlineDir, 'dir');
      try {
        await expect(write({ runId: 'wf_commit' })).resolves.toBe(true);
        await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
        await expect(
          fs.access(config.storage.getWorkflowRunJournalPath(runId)),
        ).resolves.toBeUndefined();
        expect(
          await fs.readFile(path.join(foreignRoot, `${runId}.js`), 'utf8'),
        ).toBe('FOREIGN');
      } finally {
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it('rejects traversal-shaped run ids without touching project files', async () => {
    // Extensionless on purpose: for input '../CANARY' an unguarded recursive
    // rm targets <projectDir>/CANARY exactly, so bypassing the guard makes
    // the read-back below fail instead of only the boolean assertion.
    const canary = path.join(projectDir, 'CANARY');
    await fs.writeFile(canary, 'keep', 'utf8');

    await expect(deleteWorkflowSnapshot(config, '../CANARY')).resolves.toBe(
      false,
    );
    await expect(deleteWorkflowSnapshot(config, 'wf_bad/path')).resolves.toBe(
      false,
    );

    await expect(fs.readFile(canary, 'utf8')).resolves.toBe('keep');
  });

  it('rejects malformed run ids without deleting another snapshot', async () => {
    const runId = 'wf_abcd';
    await write({ runId });

    await expect(deleteWorkflowSnapshot(config, `${runId}.json`)).resolves.toBe(
      false,
    );

    await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
  });

  it('does not count a foreign snapshot link toward the local retention cap', async () => {
    if (process.platform === 'win32') return;
    const external = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-external-'));
    const openSpy = vi.spyOn(fs, 'open');
    try {
      const cap = MAX_RETAINED_SNAPSHOTS;
      const externalConfig = fakeConfig(external);
      await writeWorkflowSnapshot(externalConfig, task({ runId: 'wf_link' }));
      const foreignSnapshot =
        externalConfig.storage.getWorkflowRunSnapshotPath('wf_link');
      for (let i = 0; i < cap; i++) {
        const runId = `wf_p${i.toString(16)}`;
        await write({ runId });
        await fs.utimes(
          snapshotPath(runId),
          new Date(100_000 + i * 1_000),
          new Date(100_000 + i * 1_000),
        );
      }
      const foreignLink = path.join(runsDir(), 'wf_link.json');
      await fs.symlink(foreignSnapshot, foreignLink);
      await fs.lutimes(foreignLink, new Date(0), new Date(0));

      await write({ runId: 'wf_new' });
      const foreignOpen = openSpy.mock.calls.find(
        ([file]) => file === foreignLink,
      );
      expect(foreignOpen).toBeDefined();
      expect(typeof foreignOpen?.[1]).toBe('number');
      const flags = foreignOpen![1] as number;
      expect(flags & fsConstants.O_NOFOLLOW).toBe(fsConstants.O_NOFOLLOW);
      expect(flags & fsConstants.O_NONBLOCK).toBe(fsConstants.O_NONBLOCK);

      // The link is foreign and cannot consume this directory's cap or delete
      // the local snapshot it would otherwise evict by following its target.
      expect((await fs.lstat(foreignLink)).isSymbolicLink()).toBe(true);
      await expect(fs.access(snapshotPath('wf_p0'))).rejects.toThrow();
      for (let i = 1; i < cap; i++) {
        await expect(
          fs.access(snapshotPath(`wf_p${i.toString(16)}`)),
        ).resolves.toBeUndefined();
      }
    } finally {
      openSpy.mockRestore();
      await fs.rm(external, { recursive: true, force: true });
    }
  });

  it('refuses a same-run inode replacement when native no-follow is unavailable', async () => {
    const cap = MAX_RETAINED_SNAPSHOTS;
    for (let i = 0; i < cap; i++) {
      const runId = `wf_p${i.toString(16)}`;
      await write({ runId });
      await fs.utimes(
        snapshotPath(runId),
        new Date(100_000 + i * 1_000),
        new Date(100_000 + i * 1_000),
      );
    }
    const candidate = snapshotPath('wf_p1');
    const original = path.join(runsDir(), 'original.json');
    const before = await fs.lstat(candidate);
    const result = await runFallbackReader({
      kind: 'prune',
      file: candidate,
      runId: 'wf_p1',
      storageDir: runsDir(),
      newTask: task({ runId: 'wf_new' }),
      swapAfterLstat: true,
    });
    expect(result.value).toBe(true);
    expect(result.readCount).toBe(0);
    expect(result.closeCount).toBe(1);
    expect(result.lstatCount).toBeGreaterThan(0);
    expect((await fs.lstat(candidate)).ino).not.toBe(before.ino);
    await expect(fs.access(original)).resolves.toBeUndefined();
    expect((await fs.lstat(candidate)).isFile()).toBe(true);
    await expect(fs.access(snapshotPath('wf_p0'))).resolves.toBeUndefined();
    for (let i = 2; i < cap; i++) {
      await expect(
        fs.access(snapshotPath(`wf_p${i.toString(16)}`)),
      ).resolves.toBeUndefined();
    }
    const retained = await fs.readdir(runsDir());
    expect(retained).toContain('wf_p0.json');
    expect(retained).toContain('original.json');
    expect(
      retained.filter(
        (file) => file.endsWith('.json') && file !== 'original.json',
      ),
    ).toHaveLength(cap + 1);
  });

  it.each([true, false])(
    'does not unlink a foreign candidate after its parent is replaced (symlink=%s)',
    async (asSymlink) => {
      if (process.platform === 'win32') return;
      await writeCapOfRuns('p', 1_000);
      const dir = runsDir();
      const backupDir = `${dir}.original`;
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-prune-foreign-parent-'),
      );
      const foreignRuns = path.join(foreignRoot, 'runs');
      await fs.mkdir(foreignRuns);
      await fs.writeFile(
        path.join(foreignRuns, 'wf_p0.json'),
        'FOREIGN_PRUNE_SENTINEL',
      );
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      let swapped = false;
      try {
        // Swap deterministically when prune's final verification opens the
        // runs directory (O_DIRECTORY), after every initial candidate has
        // already been validated. The identity re-check must then abort the
        // deletion instead of following the replaced parent.
        openSpy.mockImplementation(async (...args) => {
          const file = String(args[0]);
          const flags = Number(args[1]);
          if (file === dir && flags & fsConstants.O_DIRECTORY && !swapped) {
            await fs.rename(dir, backupDir);
            if (asSymlink) {
              await fs.symlink(foreignRuns, dir, 'dir');
            } else {
              // A fresh real directory (different inode). copyFile is used
              // instead of rename because CI's TMPDIR and the project dir can
              // sit on different filesystems (rename would throw EXDEV).
              await fs.mkdir(dir);
              await fs.copyFile(
                path.join(foreignRuns, 'wf_p0.json'),
                path.join(dir, 'wf_p0.json'),
              );
            }
            swapped = true;
          }
          return originalOpen(...args);
        });
        await expect(write({ runId: 'wf_new' })).resolves.toBe(true);
        expect(swapped).toBe(true);
        expect((await fs.lstat(dir)).isSymbolicLink()).toBe(asSymlink);
        await expect(
          fs.readFile(path.join(dir, 'wf_p0.json'), 'utf8'),
        ).resolves.toBe('FOREIGN_PRUNE_SENTINEL');
        await expect(
          fs.access(path.join(backupDir, 'wf_p0.json')),
        ).resolves.toBeUndefined();
        await expect(
          fs.access(path.join(backupDir, 'wf_new.json')),
        ).resolves.toBeUndefined();
        expect(
          (await fs.readdir(backupDir)).filter((f) => f.endsWith('.json')),
        ).toHaveLength(MAX_RETAINED_SNAPSHOTS + 1);
      } finally {
        openSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'linux')(
    'prunes through the pinned parent when the name is swapped after open',
    async () => {
      await writeCapOfRuns('a', 1_000);
      await writeJournal('wf_a0');
      const inline = config.storage.getInlineWorkflowScriptPath('wf_a0');
      await fs.mkdir(path.dirname(inline), { recursive: true });
      await fs.writeFile(inline, 'LOCAL_INLINE');
      const dir = runsDir();
      const backupDir = `${dir}.original`;
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-prune-pinned-parent-'),
      );
      const foreignRuns = path.join(foreignRoot, 'runs');
      await fs.mkdir(path.join(foreignRuns, 'wf_a0'), { recursive: true });
      await fs.mkdir(path.join(foreignRuns, 'generated', 'inline'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(foreignRuns, 'wf_a0.json'),
        'FOREIGN_PRUNE_SENTINEL',
      );
      await fs.writeFile(
        path.join(foreignRuns, 'wf_a0', 'journal.jsonl'),
        'FOREIGN_JOURNAL_SENTINEL',
      );
      await fs.writeFile(
        path.join(foreignRuns, 'generated', 'inline', 'wf_a0.js'),
        'FOREIGN_INLINE_SENTINEL',
      );
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      const unlinkSpy = vi.spyOn(fs, 'unlink');
      const rmSpy = vi.spyOn(fs, 'rm');
      let directory: FileHandle | undefined;
      let swapped = false;
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== dir || swapped) return handle;
          vi.spyOn(handle, 'close');
          directory = handle;
          await fs.rename(dir, backupDir);
          await fs.symlink(foreignRuns, dir, 'dir');
          swapped = true;
          return handle;
        });
        await expect(write({ runId: 'wf_new' })).resolves.toBe(true);
        expect(swapped).toBe(true);
        expect(
          unlinkSpy.mock.calls.some(
            ([file]) =>
              typeof file === 'string' &&
              /^\/proc\/self\/fd\/\d+\/wf_a0\.json$/.test(file),
          ),
        ).toBe(true);
        expect(rmSpy.mock.calls.map(([file]) => String(file))).toContainEqual(
          expect.stringMatching(/^\/proc\/self\/fd\/\d+\/wf_a0$/),
        );
        await expect(
          fs.readFile(path.join(dir, 'wf_a0.json'), 'utf8'),
        ).resolves.toBe('FOREIGN_PRUNE_SENTINEL');
        await expect(
          fs.readFile(path.join(dir, 'wf_a0', 'journal.jsonl'), 'utf8'),
        ).resolves.toBe('FOREIGN_JOURNAL_SENTINEL');
        await expect(
          fs.readFile(
            path.join(dir, 'generated', 'inline', 'wf_a0.js'),
            'utf8',
          ),
        ).resolves.toBe('FOREIGN_INLINE_SENTINEL');
        await expect(
          fs.access(path.join(backupDir, 'wf_a0.json')),
        ).rejects.toThrow();
        await expect(
          fs.access(path.join(backupDir, 'wf_a0')),
        ).rejects.toThrow();
        await expect(
          fs.access(path.join(backupDir, 'generated', 'inline', 'wf_a0.js')),
        ).rejects.toThrow();
        expect(
          (await fs.readdir(backupDir)).filter((file) =>
            file.endsWith('.json'),
          ),
        ).toHaveLength(MAX_RETAINED_SNAPSHOTS);
        expect(directory?.close).toHaveBeenCalledOnce();
      } finally {
        rmSpy.mockRestore();
        unlinkSpy.mockRestore();
        openSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it('does not count a filename/run ID mismatch toward the retention cap', async () => {
    await writeCapOfRuns('z', 1_700_000_000_000);
    await fs.rename(snapshotPath('wf_z0'), snapshotPath('wf_mismatch'));
    const future = new Date(Date.now() + 60_000);
    await fs.utimes(snapshotPath('wf_mismatch'), future, future);

    await write({ runId: 'wf_trigger' });

    await expect(fs.access(snapshotPath('wf_z1'))).resolves.toBeUndefined();
    expect((await fs.lstat(snapshotPath('wf_mismatch'))).isFile()).toBe(true);
    expect((await list()).map((snapshot) => snapshot.runId)).not.toContain(
      'wf_z0',
    );
  });

  it('keeps a verified retention candidate when its close rejects', async () => {
    await writeCapOfRuns('c', 2_000);
    const candidate = snapshotPath('wf_close');
    await fs.writeFile(
      candidate,
      JSON.stringify(toSnapshot(task({ runId: 'wf_close' }))),
      'utf8',
    );
    const identity = await fs.lstat(candidate, { bigint: true });
    const handle = {
      stat: vi.fn(async () => ({
        dev: identity.dev,
        ino: identity.ino,
        mtimeMs: Date.now() + 60_000,
        isFile: () => true,
      })),
      readFile: vi.fn(async () =>
        JSON.stringify(toSnapshot(task({ runId: 'wf_close' }))),
      ),
      close: vi.fn().mockRejectedValue(
        Object.assign(new Error('simulated retention close rejection'), {
          code: 'EIO',
        }),
      ),
    };
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    try {
      let substituted = false;
      openSpy.mockImplementation(async (...args) => {
        if (args[0] === candidate && !substituted) {
          substituted = true;
          return handle as unknown as FileHandle;
        }
        return originalOpen(...args);
      });
      await write({ runId: 'wf_commit' });
      expect(substituted).toBe(true);
      const remaining = (await fs.readdir(runsDir())).filter((file) =>
        file.endsWith('.json'),
      );
      expect(remaining).toHaveLength(MAX_RETAINED_SNAPSHOTS);
      await expect(fs.access(candidate)).resolves.toBeUndefined();
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      openSpy.mockRestore();
    }
  });

  it('does not confuse a large inode with its rounded number projection', async () => {
    await writeCapOfRuns('c', 2_000);
    const candidate = snapshotPath('wf_ffee');
    await fs.writeFile(
      candidate,
      JSON.stringify(toSnapshot(task({ runId: 'wf_ffee' }))),
      'utf8',
    );
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    const largeInode = 2n ** 60n + 1n;
    let statCalls = 0;
    try {
      openSpy.mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (path.basename(String(args[0])) !== 'wf_ffee.json') return handle;
        vi.spyOn(handle, 'stat').mockImplementation((async (options?: {
          bigint?: boolean;
        }) => {
          statCalls += 1;
          const exact = options?.bigint === true;
          return {
            dev: exact ? 0n : 0,
            ino: exact ? largeInode : Number(largeInode),
            mtimeMs: exact ? 0n : 0,
            isFile: () => true,
          };
        }) as typeof handle.stat);
        return handle;
      });
      await write({ runId: 'wf_commit' });
      expect(statCalls).toBe(2);
      await expect(fs.access(candidate)).rejects.toThrow();
      expect(
        (await fs.readdir(runsDir())).filter((f) => f.endsWith('.json')),
      ).toHaveLength(MAX_RETAINED_SNAPSHOTS);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('prunes the oldest beyond MAX_RETAINED_SNAPSHOTS, journal dirs too', async () => {
    const dir = runsDir();
    const total = MAX_RETAINED_SNAPSHOTS + 4;
    for (let i = 0; i < total; i++) {
      const runId = `wf_${i}`;
      // Each run also has a sibling journal dir; prune must remove both.
      await fs.mkdir(`${dir}/${runId}`, { recursive: true });
      await fs.writeFile(`${dir}/${runId}/journal.jsonl`, '{}\n', 'utf8');
      // Distinct runId per write; startTime ascending. Each write prunes.
      await write({ runId, startTime: 1_000 + i });
    }
    const entries = await fs.readdir(dir);
    const files = entries.filter((f) => f.endsWith('.json'));
    const journalDirs = entries.filter((f) => /^wf_\d+$/.test(f));
    expect(files.length).toBe(MAX_RETAINED_SNAPSHOTS);
    // The pruned runs' journal directories are gone too (no orphan leak).
    expect(journalDirs.length).toBe(MAX_RETAINED_SNAPSHOTS);
  });

  // An inline run leaves a third artifact — its persisted source. Retiring
  // the snapshot and the journal while the script stays would let those
  // accumulate for runs nothing can name any more.
  it('prunes the persisted inline script alongside the snapshot', async () => {
    const inlineDir = path.dirname(
      config.storage.getInlineWorkflowScriptPath('wf_0'),
    );
    await fs.mkdir(inlineDir, { recursive: true });
    // A file whose stem is not a well-formed run id must survive: prune only
    // removes what the `wf_<hex>` gate admits.
    const stranger = path.join(inlineDir, 'notarun.js');
    await fs.writeFile(stranger, 'keep', 'utf8');

    const total = MAX_RETAINED_SNAPSHOTS + 2;
    for (let i = 0; i < total; i++) {
      const runId = `wf_${i.toString(16)}`;
      await fs.writeFile(
        path.join(inlineDir, `${runId}.js`),
        'return 1',
        'utf8',
      );
      await write({ runId, startTime: 1_000 + i });
    }

    const scripts = (await fs.readdir(inlineDir)).filter((f) =>
      f.startsWith('wf_'),
    );
    expect(scripts.length).toBe(MAX_RETAINED_SNAPSHOTS);
    // The oldest two runs lost their scripts with their snapshots.
    expect(scripts).not.toContain('wf_0.js');
    expect(scripts).not.toContain('wf_1.js');
    await expect(fs.readFile(stranger, 'utf8')).resolves.toBe('keep');
  });

  it.skipIf(process.platform !== 'linux')(
    'rejects a competing resume claim while its artifacts are deleted',
    async () => {
      await writeCapOfRuns('c', 2_000);
      await fs.unlink(snapshotPath('wf_c1d'));
      const runId = 'wf_a0';
      await write({ runId, startTime: 1 });
      await writeJournal(runId);
      const inline = config.storage.getInlineWorkflowScriptPath(runId);
      await fs.mkdir(path.dirname(inline), { recursive: true });
      await fs.writeFile(inline, 'LOCAL_INLINE');
      await fs.utimes(snapshotPath(runId), new Date(0), new Date(0));
      const dir = runsDir();
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      let entered = false;
      let release: () => void = () => {};
      const onDirectoryStat = new Promise<void>((resolve) => {
        entered = true;
        release = resolve;
      });
      let enteredResolve: () => void = () => {};
      const inDirectoryStat = new Promise<void>((resolve) => {
        enteredResolve = resolve;
      });
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== dir || !entered) return handle;
          entered = false;
          const stat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementationOnce(async (...args) => {
            const value = await stat(...args);
            enteredResolve();
            await onDirectoryStat;
            return value;
          });
          return handle;
        });
        const persist = write({ runId: 'wf_commit' });
        let started = false;
        try {
          await inDirectoryStat;
          const claim = tryWithWorkflowTaskMutation(
            getWorkflowTaskMutationKey(config, runId),
            async () => {
              started = true;
            },
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(started).toBe(false);
          release();
          await expect(persist).resolves.toBe(true);
          await expect(claim).resolves.toMatchObject({ acquired: false });
          expect(started).toBe(false);
          await expect(
            fs.access(config.storage.getWorkflowRunJournalPath(runId)),
          ).rejects.toThrow();
          await expect(fs.access(inline)).rejects.toThrow();
          await expect(
            tryWithWorkflowTaskMutation(
              getWorkflowTaskMutationKey(config, runId),
              async () => {
                started = true;
              },
            ),
          ).resolves.toMatchObject({ acquired: true });
          expect(started).toBe(true);
        } finally {
          release();
          await persist;
        }
      } finally {
        openSpy.mockRestore();
      }
    },
  );

  it('keeps live run artifacts while pruning its stale snapshot', async () => {
    const liveRunId = 'wf_a0';
    const kept = await seedAgedRun(liveRunId);
    Object.assign(config, {
      getWorkflowRunRegistry: () => ({
        list: () => [task({ runId: liveRunId, status: 'running' })],
        listStartingRunIds: () => [],
      }),
    });

    await writeCapOfRuns('b', 2_000);

    await expectOnlySnapshotPruned(liveRunId, kept);
  });

  it('keeps starting run artifacts while pruning its stale snapshot', async () => {
    const runId = 'wf_a1';
    const kept = await seedAgedRun(runId);
    Object.assign(config, {
      getWorkflowRunRegistry: () => ({
        list: () => [],
        listStartingRunIds: () => [runId],
      }),
    });

    await writeCapOfRuns('c', 3_000);

    await expectOnlySnapshotPruned(runId, kept);
  });

  it('keeps sibling-session live artifacts while pruning', async () => {
    const ownerConfig = config;
    const pruningConfig = fakeConfig(projectDir);
    const runId = 'wf_a2';
    const kept = await seedAgedRun(runId);
    const release = markWorkflowRunPersistenceActive(ownerConfig, runId);

    try {
      await writeCapOfRuns('d', 4_000, pruningConfig);
    } finally {
      release();
    }

    await expectOnlySnapshotPruned(runId, kept);
  });

  // Security: prune derives `runId` from the snapshot filename and feeds it to
  // a recursive `fs.rm`. A crafted `.json` name must NOT let that delete
  // anything but a well-formed `wf_<hex>` run dir — a file named `...json`
  // yields `runId = ".."` (parent dir), `notarun.json` yields a sibling dir.
  it('does not recursively delete via a crafted snapshot filename (path traversal)', async () => {
    const dir = runsDir();
    await fs.mkdir(dir, { recursive: true });

    // Canary in the runs dir's PARENT — a `..` traversal would delete it.
    const canary = path.join(dir, '..', 'CANARY.txt');
    await fs.writeFile(canary, 'keep', 'utf8');
    // A non-run sibling dir INSIDE the runs dir — a `notarun.json` stem targets it.
    await fs.mkdir(path.join(dir, 'notarun'), { recursive: true });
    await fs.writeFile(path.join(dir, 'notarun', 'keep.txt'), 'keep', 'utf8');

    // Fill to the cap with legit run snapshots (no prune yet at == cap).
    await writeCapOfRuns('', 10_000);
    // Plant two malicious snapshot files as the OLDEST (pruned first):
    //   `...json`      → stem `..`      → would rm the parent (project root)
    //   `notarun.json` → stem `notarun` → would rm the sibling dir
    for (const name of ['...json', 'notarun.json']) {
      const p = path.join(dir, name);
      await fs.writeFile(p, '{}', 'utf8');
      await fs.utimes(p, new Date(0), new Date(0)); // oldest → selected to prune
    }
    // One more legit write tips the count over the cap and triggers prune.
    await write({ runId: 'wf_ff', startTime: 99_999 });

    // The guard spared both the parent canary and the non-run sibling dir.
    await expect(fs.access(canary)).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(dir, 'notarun', 'keep.txt')),
    ).resolves.toBeUndefined();
  });

  // A `.json` that is not a snapshot must not consume the retention cap.
  // `listWorkflowSnapshots` filters `.json` and then skips whatever
  // `isWorkflowSnapshot` rejects, so such a file is invisible to the user's
  // history; counting it here pushes the project over the cap and evicts a
  // real run in its place. Oldest-mtime-first means the newest malformed file
  // survives while a legitimate snapshot is silently lost.
  it('does not count a malformed .json toward the retention cap', async () => {
    const dir = runsDir();
    const t0 = 1_000_000;
    const runIds: string[] = [];
    for (let i = 0; i < MAX_RETAINED_SNAPSHOTS; i++) {
      const runId = `wf_${i.toString(16)}`;
      runIds.push(runId);
      await write({ runId, startTime: t0 + i });
      // Distinct, ascending mtimes so the eviction victim is deterministic.
      await fs.utimes(snapshotPath(runId), new Date(t0 + i), new Date(t0 + i));
    }
    // Newest file in the directory, and not a snapshot. The name deliberately
    // does not match SNAPSHOT_TEMP_FILE, so the temp sweep cannot remove it
    // before prune runs and hide the behaviour under test.
    const malformed = path.join(dir, 'notarun.json');
    await fs.writeFile(malformed, '{ not json', 'utf8');
    const newest = new Date(t0 + 9_000);
    await fs.utimes(malformed, newest, newest);

    // Rewriting an existing runId triggers prune without adding a file: 30
    // well-formed snapshots plus 1 malformed one is 31 `.json` on disk, but
    // only 30 of them are snapshots, so the cap is reached and not exceeded.
    const last = runIds[runIds.length - 1];
    await write({ runId: last, startTime: t0 + 99_000 });

    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(files.filter((f) => f !== 'notarun.json')).toHaveLength(
      MAX_RETAINED_SNAPSHOTS,
    );
    // The oldest legitimate run survived — it was the pre-fix victim.
    await expect(fs.access(snapshotPath(runIds[0]))).resolves.toBeUndefined();
    // Prune only excludes the malformed file from the count; it does not
    // delete `.json` files this module never wrote.
    await expect(fs.readFile(malformed, 'utf8')).resolves.toBe('{ not json');
  });

  // The cap fix must not disable pruning itself: 31 well-formed snapshots
  // still evict exactly the oldest one.
  it('still evicts the oldest of 31 well-formed snapshots', async () => {
    const t0 = 2_000_000;
    const runIds: string[] = [];
    for (let i = 0; i < MAX_RETAINED_SNAPSHOTS + 1; i++) {
      const runId = `wf_c${i.toString(16)}`;
      runIds.push(runId);
      await write({ runId, startTime: t0 + i });
      await fs.utimes(snapshotPath(runId), new Date(t0 + i), new Date(t0 + i));
    }

    const files = (await fs.readdir(runsDir())).filter((f) =>
      f.endsWith('.json'),
    );
    expect(files).toHaveLength(MAX_RETAINED_SNAPSHOTS);
    // Exactly one victim, and it is the oldest run.
    await expect(fs.access(snapshotPath(runIds[0]))).rejects.toThrow();
    await expect(fs.access(snapshotPath(runIds[1]))).resolves.toBeUndefined();
  });
});

const dirLogStub = vi.hoisted(() => ({ warns: [] as string[] }));
vi.mock('../utils/debugLogger.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/debugLogger.js')>();
  const real = actual.createDebugLogger('TEST');
  return {
    ...actual,
    createDebugLogger: () => ({
      ...real,
      warn: (...args: unknown[]) => {
        dirLogStub.warns.push(args.map(String).join(' '));
      },
    }),
  };
});

describe('listWorkflowSnapshotsInDirDetailed failure logging', () => {
  it('warns for real directory read failures and stays silent for absent dirs', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dirPath = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qws-dir-logging-'),
    );
    try {
      dirLogStub.warns.length = 0;
      // The absent-dir silence assertion needs no filesystem privilege, so
      // it must run on Windows and as root too; only the chmod arm is gated.
      const absent = path.join(dirPath, 'does-not-exist');
      await listWorkflowSnapshotsInDirDetailed(absent);
      expect(dirLogStub.warns).toEqual([]);

      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      dirLogStub.warns.length = 0;
      try {
        await fs.chmod(dirPath, 0o000);
        const failed = await listWorkflowSnapshotsInDirDetailed(dirPath);
        expect(failed.readErrors).toBe(1);
        expect(dirLogStub.warns.length).toBe(1);
        expect(dirLogStub.warns[0]).toContain(
          'skipping unreadable workflow dir',
        );
      } finally {
        await fs.chmod(dirPath, 0o700);
      }
    } finally {
      await fs.rm(dirPath, { recursive: true, force: true });
    }
  });

  it('distinguishes permanent non-file and JSON skips from read errors', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-skip-taxonomy-'));
    try {
      await fs.mkdir(path.join(dir, 'directory.json'));
      await fs.writeFile(path.join(dir, 'malformed.json'), '{', 'utf8');
      let invalidExpected = 2;
      // Windows can require an additional privilege to create symlinks.
      if (process.platform !== 'win32') {
        await fs.symlink(
          'missing-target.json',
          path.join(dir, 'dangling.json'),
        );
        invalidExpected += 1;
      }
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 0,
        invalid: invalidExpected,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps vanishing before a regular-file open retryable', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-file-vanishes-'));
    const file = path.join(dir, 'vanished.json');
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    try {
      await fs.writeFile(file, '{}', 'utf8');
      let precondition = false;
      openSpy.mockImplementationOnce(async (...args) => {
        precondition =
          String(args[0]) === file && (await fs.lstat(args[0])).isFile();
        if (precondition) await fs.unlink(args[0]);
        return realOpen(...args);
      });
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 1,
        invalid: 0,
      });
      expect(openSpy).toHaveBeenCalledOnce();
      expect(precondition).toBe(true);
    } finally {
      openSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a snapshot swapped to a foreign link before its open', async () => {
    if (process.platform === 'win32') return;
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-list-swap-'));
    const dir = path.join(root, 'workflows');
    await fs.mkdir(dir);
    const file = path.join(dir, 'wf_listing.json');
    await fs.writeFile(file, '{}\n', 'utf8');
    const foreign = path.join(root, 'foreign.json');
    await fs.writeFile(
      foreign,
      JSON.stringify(toSnapshot(task({ runId: 'wf_listing' }))),
      'utf8',
    );
    let swapped = false;
    const swapToForeignLink = async () => {
      if (swapped) return;
      swapped = true;
      await fs.rename(file, path.join(root, 'original.json'));
      await fs.symlink(foreign, file);
    };
    const realLstat = fs.lstat.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat');
    const realOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open');
    try {
      lstatSpy.mockImplementationOnce(async (filePath) => {
        const stat = await realLstat(filePath);
        await swapToForeignLink();
        return stat;
      });
      openSpy.mockImplementationOnce(async (...args) => {
        await swapToForeignLink();
        return realOpen(...args);
      });
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 0,
        invalid: 1,
      });
      expect(swapped).toBe(true);
      expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a listed snapshot whose run id does not match its filename', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-list-id-'));
    try {
      await fs.writeFile(
        path.join(dir, 'wf_listing.json'),
        JSON.stringify(toSnapshot(task({ runId: 'wf_other' }))),
        'utf8',
      );
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 0,
        invalid: 1,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('forwards a real ELOOP from a self-linked directory to the observer', async () => {
    if (process.platform === 'win32') return;
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qws-eloop-observer-'),
    );
    const dir = path.join(root, 'loop');
    await fs.symlink(dir, dir, 'dir');
    const observer = vi.fn();
    try {
      expect(await listWorkflowSnapshotsInDirDetailed(dir, observer)).toEqual({
        snapshots: [],
        readErrors: 1,
        invalid: 0,
      });
      expect(observer).toHaveBeenCalledOnce();
      expect(observer.mock.calls[0][0]).toMatchObject({
        code: 'ELOOP',
        path: dir,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('passes the raw directory error to an optional observer', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-dir-observer-'));
    const error = Object.assign(new Error('simulated directory failure'), {
      code: 'EIO',
    });
    const readdirSpy = vi.spyOn(fs, 'readdir').mockRejectedValueOnce(error);
    try {
      const observer = vi.fn();
      expect(await listWorkflowSnapshotsInDirDetailed(dir, observer)).toEqual({
        snapshots: [],
        readErrors: 1,
        invalid: 0,
      });
      expect(observer).toHaveBeenCalledExactlyOnceWith(error);
    } finally {
      readdirSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('classifies an EUNVERIFIABLE fallback refusal as invalid, not retryable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-inode0-list-'));
    try {
      await fs.writeFile(
        path.join(dir, 'wf_inode.json'),
        JSON.stringify(toSnapshot(task({ runId: 'wf_inode' }))),
        'utf8',
      );
      // Simulates the helper's documented inode-0 fallback, not a physical
      // Windows/FAT/SMB run. The helper itself follows its real code path.
      expect(await listWithoutNativeNoFollow(dir, true)).toEqual({
        snapshots: [],
        readErrors: 0,
        invalid: 1,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('reads a verifiable regular file without a native no-follow flag', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-fallback-list-'));
    try {
      await fs.writeFile(
        path.join(dir, 'wf_fallback.json'),
        JSON.stringify(toSnapshot(task({ runId: 'wf_fallback' }))),
        'utf8',
      );
      const result = await listWithoutNativeNoFollow(dir);
      expect(result.snapshots.map((snapshot) => snapshot.runId)).toEqual([
        'wf_fallback',
      ]);
      expect(result).toMatchObject({ readErrors: 0, invalid: 0 });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it.each([true, false])(
    'does not let a close rejection replace an ordinary (%s) outcome',
    async (regular) => {
      const { listWorkflowSnapshotsInDirDetailed } = await import(
        './workflow-snapshot.js'
      );
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-close-list-'));
      const openSpy = vi.spyOn(fs, 'open');
      try {
        const file = path.join(dir, 'wf_close.json');
        await fs.writeFile(file, '{}\n', 'utf8');
        const identity = await fs.lstat(file, { bigint: true });
        const handle = {
          stat: vi.fn(async () => ({
            dev: identity.dev,
            ino: identity.ino,
            isFile: () => regular,
          })),
          readFile: vi.fn(async () =>
            JSON.stringify(toSnapshot(task({ runId: 'wf_close' }))),
          ),
          close: vi.fn().mockRejectedValue(
            Object.assign(new Error('simulated close rejection'), {
              code: 'EIO',
            }),
          ),
        };
        openSpy.mockResolvedValueOnce(handle as unknown as FileHandle);
        const result = await listWorkflowSnapshotsInDirDetailed(dir);
        expect(result.readErrors).toBe(0);
        expect(result.invalid).toBe(regular ? 0 : 1);
        expect(result.snapshots.map((snapshot) => snapshot.runId)).toEqual(
          regular ? ['wf_close'] : [],
        );
        expect(handle.close).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('keeps a read error retryable when close also rejects', async () => {
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-read-close-'));
    const openSpy = vi.spyOn(fs, 'open');
    try {
      const file = path.join(dir, 'wf_read_close.json');
      await fs.writeFile(file, '{}\n', 'utf8');
      const identity = await fs.lstat(file, { bigint: true });
      const handle = {
        stat: vi.fn(async () => ({
          dev: identity.dev,
          ino: identity.ino,
          isFile: () => true,
        })),
        readFile: vi.fn().mockRejectedValue(
          Object.assign(new Error('simulated read rejection'), {
            code: 'EIO',
          }),
        ),
        close: vi.fn().mockRejectedValue(
          Object.assign(new Error('simulated close rejection'), {
            code: 'EIO',
          }),
        ),
      };
      openSpy.mockResolvedValueOnce(handle as unknown as FileHandle);
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 1,
        invalid: 0,
      });
      expect(handle.readFile).toHaveBeenCalledOnce();
      expect(handle.close).toHaveBeenCalledOnce();
    } finally {
      openSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps a FIFO substituted before open non-blocking and invalid', async () => {
    if (process.platform === 'win32') return;
    const { listWorkflowSnapshotsInDirDetailed } = await import(
      './workflow-snapshot.js'
    );
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qws-fifo-list-'));
    const file = path.join(dir, 'wf_fifo.json');
    await fs.writeFile(file, '{}\n', 'utf8');
    const originalLstat = fs.lstat.bind(fs);
    const originalOpen = fs.open.bind(fs);
    const lstatSpy = vi.spyOn(fs, 'lstat');
    const openSpy = vi.spyOn(fs, 'open');
    try {
      lstatSpy.mockImplementationOnce(async (filePath) => {
        const stat = await originalLstat(filePath);
        await fs.unlink(file);
        execFileSync('mkfifo', [file]);
        return stat;
      });
      openSpy.mockImplementationOnce(async (...args) => originalOpen(...args));
      expect(await listWorkflowSnapshotsInDirDetailed(dir)).toEqual({
        snapshots: [],
        readErrors: 0,
        invalid: 1,
      });
      expect(
        lstatSpy.mock.calls.filter(([filePath]) => filePath === file),
      ).toHaveLength(1);
      expect(openSpy).toHaveBeenCalledOnce();
      const flags = openSpy.mock.calls[0][1];
      expect(typeof flags).toBe('number');
      expect((flags as number) & fsConstants.O_NOFOLLOW).toBe(
        fsConstants.O_NOFOLLOW,
      );
      expect((flags as number) & fsConstants.O_NONBLOCK).toBe(
        fsConstants.O_NONBLOCK,
      );
    } finally {
      lstatSpy.mockRestore();
      openSpy.mockRestore();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('verifies a single snapshot identity without native no-follow', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qws-fallback-'),
    );
    const config = fakeConfig(projectDir);
    try {
      await writeWorkflowSnapshot(config, task({ runId: 'wf_fa11bac0' }));
      const result = await runFallbackReader({
        kind: 'snapshot',
        file: config.storage.getWorkflowRunSnapshotPath('wf_fa11bac0'),
        runId: 'wf_fa11bac0',
        storageDir: config.storage.getWorkflowRunsDir(),
      });
      expect(result.value).toMatchObject({ runId: 'wf_fa11bac0' });
      expect(result.closeCount).toBe(1);
      expect(result.lstatCount).toBeGreaterThan(0);
    } finally {
      await fs.rm(projectDir, { recursive: true, force: true });
    }
  });

  it('refuses unverifiable and changed single-snapshot identities without native no-follow', async () => {
    const projectDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qws-fallback-'),
    );
    const config = fakeConfig(projectDir);
    try {
      await writeWorkflowSnapshot(config, task({ runId: 'wf_1de0cafe' }));
      const unverifiable = await runFallbackReader({
        kind: 'snapshot',
        file: config.storage.getWorkflowRunSnapshotPath('wf_1de0cafe'),
        runId: 'wf_1de0cafe',
        storageDir: config.storage.getWorkflowRunsDir(),
        inodeZero: true,
      });
      expect(unverifiable.isUndefined).toBe(true);
      expect(unverifiable.readCount).toBe(0);
      expect(unverifiable.closeCount).toBe(1);

      const runId = 'wf_51a9cafe';
      await writeWorkflowSnapshot(config, task({ runId }));
      const file = config.storage.getWorkflowRunSnapshotPath(runId);
      const before = await fs.lstat(file);
      const changed = await runFallbackReader({
        kind: 'snapshot',
        file,
        runId,
        storageDir: config.storage.getWorkflowRunsDir(),
        swapAfterLstat: true,
      });
      expect(changed.isUndefined).toBe(true);
      expect(changed.readCount).toBe(0);
      expect(changed.closeCount).toBe(1);
      const after = await fs.lstat(file);
      expect(after.isFile()).toBe(true);
      expect(after.ino).not.toBe(before.ino);
    } finally {
      await fs.rm(projectDir, { recursive: true, force: true });
    }
  });
});

async function listWithoutNativeNoFollow(dir: string, inodeZero = false) {
  const result = await runFallbackReader({
    kind: 'list',
    file: '',
    runId: '',
    storageDir: dir,
    inodeZero,
  });
  return result.value as WorkflowSnapshotListing;
}
