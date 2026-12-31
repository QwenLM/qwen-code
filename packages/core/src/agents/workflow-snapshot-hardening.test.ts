/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  toSnapshot,
  readWorkflowSnapshot,
  writeWorkflowSnapshot,
  listWorkflowSnapshots,
  listWorkflowSnapshotsInDirDetailed,
  deleteWorkflowSnapshot,
  MAX_RETAINED_SNAPSHOTS,
  type WorkflowSnapshotListing,
} from './workflow-snapshot.js';
import {
  getWorkflowTaskMutationKey,
  tryWithWorkflowTaskMutation,
  type WorkflowTask,
} from './workflow-run-registry.js';
import { runFallbackReader } from './__tests__/workflow-no-follow-harness.js';
import { writeWorkflowCheckpoint } from './workflow-checkpoint.js';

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

describe('workflow snapshot identity and deletion hardening', () => {
  let projectDir: string;
  let config: Config;

  beforeEach(async () => {
    projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wf-snap-hard-'));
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

  async function writeFileAt(file: string, content: string) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content, 'utf8');
    return file;
  }
  const writeJournal = (runId: string) =>
    writeFileAt(config.storage.getWorkflowRunJournalPath(runId), '{}\n');
  const writeInlineScript = (runId: string) =>
    writeFileAt(config.storage.getInlineWorkflowScriptPath(runId), 'return 1');

  async function writeCapOfRuns(prefix: string, t0: number, cfg = config) {
    for (let i = 0; i < MAX_RETAINED_SNAPSHOTS; i++) {
      const runId = `wf_${prefix}${i.toString(16)}`;
      await writeWorkflowSnapshot(cfg, task({ runId, startTime: t0 + i }));
    }
  }

  it.skipIf(process.platform === 'win32')(
    'refuses writing a snapshot through a symlinked runs directory',
    async () => {
      const foreignRuns = path.join(projectDir, 'foreign-runs');
      await fs.mkdir(foreignRuns, { recursive: true });
      const dir = runsDir();
      await fs.mkdir(path.dirname(dir), { recursive: true });
      await fs.symlink(foreignRuns, dir, 'dir');

      await expect(write({ runId: 'wf_symroot' })).resolves.toBe(false);
      await expect(fs.readdir(foreignRuns)).resolves.toEqual([]);
    },
  );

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
      await fs.unlink(file);
      await fs.symlink(foreign, file);
    };
    try {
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

  it.skipIf(process.platform === 'win32')(
    'refuses a single-run snapshot when its parent directory is replaced during open',
    async () => {
      const runId = 'wf_parentswap';
      await write({ runId, script: 'LOCAL_SCRIPT' });
      const dir = runsDir();
      const backupDir = `${dir}.original`;
      const foreignRuns = `${dir}.foreign`;
      await fs.mkdir(foreignRuns, { recursive: true });
      await fs.writeFile(
        path.join(foreignRuns, `${runId}.json`),
        JSON.stringify(toSnapshot(task({ runId, script: 'FOREIGN_SCRIPT' }))),
        'utf8',
      );
      const file = snapshotPath(runId);
      const originalOpen = fs.open.bind(fs);
      let openedHandle: FileHandle | undefined;
      let swapped = false;
      const openSpy = vi
        .spyOn(fs, 'open')
        .mockImplementation(async (...args) => {
          if (String(args[0]) === file && !swapped) {
            swapped = true;
            await fs.rename(dir, backupDir);
            await fs.symlink(foreignRuns, dir, 'dir');
          }
          const handle = await originalOpen(...args);
          if (String(args[0]) === file) {
            vi.spyOn(handle, 'readFile');
            vi.spyOn(handle, 'close');
            openedHandle = handle;
          }
          return handle;
        });
      try {
        await expect(read(runId)).resolves.toBeUndefined();
        expect(swapped).toBe(true);
        expect(openedHandle).toBeDefined();
        expect(openedHandle?.readFile).not.toHaveBeenCalled();
        expect(openedHandle?.close).toHaveBeenCalledOnce();
      } finally {
        openSpy.mockRestore();
      }
    },
  );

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

  it.skipIf(process.platform !== 'linux')(
    'falls back to plain paths and removes artifacts when Linux procfs is absent',
    async () => {
      const runId = 'wf_abcd';
      await write({ runId });
      const journalPath = await writeJournal(runId);
      const inlinePath = await writeInlineScript(runId);
      const noProcfs = () =>
        Object.assign(new Error('procfs absent'), { code: 'ENOENT' });
      const isProcFd = (p: unknown) => String(p).startsWith('/proc/self/fd/');
      const originalStat = fs.stat.bind(fs);
      const originalOpen = fs.open.bind(fs);
      const originalRm = fs.rm.bind(fs);
      const originalUnlink = fs.unlink.bind(fs);
      let procProbes = 0;
      const statSpy = vi.spyOn(fs, 'stat').mockImplementation(((
        filePath: Parameters<typeof fs.stat>[0],
        opts?: Parameters<typeof fs.stat>[1],
      ) => {
        if (isProcFd(filePath)) {
          procProbes += 1;
          return Promise.reject(noProcfs());
        }
        return originalStat(filePath, opts);
      }) as typeof fs.stat);
      const openSpy = vi.spyOn(fs, 'open').mockImplementation(((
        filePath: Parameters<typeof fs.open>[0],
        ...rest: [
          flags?: Parameters<typeof fs.open>[1],
          mode?: Parameters<typeof fs.open>[2],
        ]
      ) => {
        if (isProcFd(filePath)) return Promise.reject(noProcfs());
        return originalOpen(filePath, ...rest);
      }) as typeof fs.open);
      const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(((
        filePath: Parameters<typeof fs.rm>[0],
        opts?: Parameters<typeof fs.rm>[1],
      ) => {
        if (isProcFd(filePath)) {
          return opts?.force ? Promise.resolve() : Promise.reject(noProcfs());
        }
        return originalRm(filePath, opts);
      }) as typeof fs.rm);
      const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(((
        filePath: Parameters<typeof fs.unlink>[0],
      ) => {
        if (isProcFd(filePath)) return Promise.reject(noProcfs());
        return originalUnlink(filePath);
      }) as typeof fs.unlink);
      try {
        await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(true);
        expect(procProbes).toBeGreaterThan(0);
        await expect(fs.access(snapshotPath(runId))).rejects.toThrow();
        await expect(fs.access(path.dirname(journalPath))).rejects.toThrow();
        await expect(fs.access(inlinePath)).rejects.toThrow();

        // Prune must also delete through the compensating fallback when procfs is absent.
        await writeCapOfRuns('p', 2_000);
        await fs.unlink(snapshotPath('wf_p1d'));
        const pruneId = 'wf_a0';
        await write({ runId: pruneId, startTime: 1 });
        const pruneJournal = await writeJournal(pruneId);
        const pruneInline = await writeInlineScript(pruneId);
        await fs.utimes(snapshotPath(pruneId), new Date(0), new Date(0));
        await expect(write({ runId: 'wf_commit' })).resolves.toBe(true);
        await expect(fs.access(snapshotPath(pruneId))).rejects.toThrow();
        await expect(fs.access(path.dirname(pruneJournal))).rejects.toThrow();
        await expect(fs.access(pruneInline)).rejects.toThrow();
      } finally {
        unlinkSpy.mockRestore();
        rmSpy.mockRestore();
        openSpy.mockRestore();
        statSpy.mockRestore();
      }
    },
  );

  it('reports success when the entire runs directory is already absent', async () => {
    await expect(deleteWorkflowSnapshot(config, 'wf_abcd')).resolves.toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'refuses explicit deletion of a symlinked or FIFO snapshot without deleting artifacts',
    async () => {
      const linkRun = 'wf_1111';
      await write({ runId: linkRun });
      const linkJournal = await writeJournal(linkRun);
      const foreign = path.join(projectDir, 'foreign-snapshot.json');
      await fs.writeFile(foreign, 'FOREIGN', 'utf8');
      await fs.unlink(snapshotPath(linkRun));
      await fs.symlink(foreign, snapshotPath(linkRun));

      await expect(deleteWorkflowSnapshot(config, linkRun)).resolves.toBe(
        false,
      );
      expect((await fs.lstat(snapshotPath(linkRun))).isSymbolicLink()).toBe(
        true,
      );
      expect(await fs.readFile(foreign, 'utf8')).toBe('FOREIGN');
      await expect(fs.access(linkJournal)).resolves.toBeUndefined();

      const fifoRun = 'wf_2222';
      await write({ runId: fifoRun });
      const fifoJournal = await writeJournal(fifoRun);
      await fs.unlink(snapshotPath(fifoRun));
      execFileSync('mkfifo', [snapshotPath(fifoRun)]);

      await expect(deleteWorkflowSnapshot(config, fifoRun)).resolves.toBe(
        false,
      );
      expect((await fs.lstat(snapshotPath(fifoRun))).isFIFO()).toBe(true);
      await expect(fs.access(fifoJournal)).resolves.toBeUndefined();
    },
  );

  it.skipIf(process.platform !== 'linux').each(['generated', 'inline'])(
    'does not delete through a linked %s parent',
    async (component) => {
      const runId = 'wf_abcd';
      await write({ runId });
      await writeJournal(runId);
      const dir = runsDir();
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-inline-link-'),
      );
      // Plant the canary at the exact target path deletion would hit if the
      // symlinked component were traversed: `<foreign>/inline/<runId>.js` for
      // a linked `generated`, and `<foreign>/<runId>.js` for a linked `inline`.
      const canary =
        component === 'generated'
          ? path.join(foreignRoot, 'inline', `${runId}.js`)
          : path.join(foreignRoot, `${runId}.js`);
      await fs.mkdir(path.dirname(canary), { recursive: true });
      await fs.writeFile(canary, 'FOREIGN');
      const linkPath =
        component === 'generated'
          ? path.join(dir, 'generated')
          : path.join(dir, 'generated', 'inline');
      await fs.mkdir(path.dirname(linkPath), { recursive: true });
      await fs.rm(linkPath, { recursive: true, force: true });
      await fs.symlink(foreignRoot, linkPath, 'dir');
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      const openedHandles: FileHandle[] = [];
      try {
        openSpy.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          vi.spyOn(handle, 'close');
          openedHandles.push(handle);
          return handle;
        });
        await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(
          false,
        );
        expect(await fs.readFile(canary, 'utf8')).toBe('FOREIGN');
        await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
        await expect(
          fs.access(config.storage.getWorkflowRunJournalPath(runId)),
        ).resolves.toBeUndefined();
        expect(openedHandles.length).toBeGreaterThanOrEqual(
          component === 'inline' ? 2 : 1,
        );
        for (const handle of openedHandles) {
          expect(handle.close).toHaveBeenCalledOnce();
        }
      } finally {
        openSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32').each(['generated', 'inline'])(
    'preflights a linked %s parent through the non-procfs compensating path',
    async (component) => {
      const runId = 'wf_abcd';
      await write({ runId });
      await writeJournal(runId);
      const dir = runsDir();
      const foreignRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), 'wf-inline-noprocs-'),
      );
      const canary =
        component === 'generated'
          ? path.join(foreignRoot, 'inline', `${runId}.js`)
          : path.join(foreignRoot, `${runId}.js`);
      await fs.mkdir(path.dirname(canary), { recursive: true });
      await fs.writeFile(canary, 'FOREIGN');
      const linkPath =
        component === 'generated'
          ? path.join(dir, 'generated')
          : path.join(dir, 'generated', 'inline');
      await fs.mkdir(path.dirname(linkPath), { recursive: true });
      await fs.rm(linkPath, { recursive: true, force: true });
      await fs.symlink(foreignRoot, linkPath, 'dir');
      const originalStat = fs.stat.bind(fs);
      const statSpy = vi.spyOn(fs, 'stat').mockImplementation(((
        filePath: Parameters<typeof fs.stat>[0],
        opts?: Parameters<typeof fs.stat>[1],
      ) => {
        if (String(filePath).startsWith('/proc/self/fd/')) {
          return Promise.reject(
            Object.assign(new Error('procfs absent'), { code: 'ENOENT' }),
          );
        }
        return originalStat(filePath, opts);
      }) as typeof fs.stat);
      try {
        await expect(deleteWorkflowSnapshot(config, runId)).resolves.toBe(
          false,
        );
        expect(await fs.readFile(canary, 'utf8')).toBe('FOREIGN');
        await expect(fs.access(snapshotPath(runId))).resolves.toBeUndefined();
        await expect(
          fs.access(config.storage.getWorkflowRunJournalPath(runId)),
        ).resolves.toBeUndefined();
      } finally {
        statSpy.mockRestore();
        await fs.rm(foreignRoot, { recursive: true, force: true });
      }
    },
  );

  it('refuses explicit deletion while a foreign checkpoint writer is alive', async () => {
    expect(process.ppid).toBeGreaterThan(0);
    expect(process.ppid).not.toBe(process.pid);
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
      pid: process.ppid,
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

  it('retains a live-foreign-writer candidate whole while pruning an older healthy run', async () => {
    expect(process.ppid).toBeGreaterThan(0);
    expect(process.ppid).not.toBe(process.pid);
    await writeCapOfRuns('c', 2_000);
    await fs.unlink(snapshotPath('wf_c1d'));
    const healthyOld = 'wf_a0';
    await write({ runId: healthyOld, startTime: 1 });
    await writeJournal(healthyOld);
    const healthyInline = await writeInlineScript(healthyOld);
    await fs.utimes(snapshotPath(healthyOld), new Date(0), new Date(0));

    const refusedRun = 'wf_a1';
    await write({ runId: refusedRun, startTime: 2 });
    await writeJournal(refusedRun);
    const refusedInline = await writeInlineScript(refusedRun);
    await writeWorkflowCheckpoint(config, {
      v: 1,
      runId: refusedRun,
      sessionId: 'session',
      pid: process.ppid,
      hostname: os.hostname(),
      startTime: 2,
      script: 'return 1;',
      meta: null,
      description: 'live foreign writer',
      tokenBudgetTotal: null,
    });
    await fs.utimes(snapshotPath(refusedRun), new Date(1_000), new Date(1_000));

    await write({ runId: 'wf_commit' });

    // Older healthy candidate is pruned completely.
    await expect(fs.access(snapshotPath(healthyOld))).rejects.toThrow();
    await expect(
      fs.access(config.storage.getWorkflowRunJournalPath(healthyOld)),
    ).rejects.toThrow();
    await expect(fs.access(healthyInline)).rejects.toThrow();

    // Refused candidate remains whole over the cap (including its snapshot).
    await expect(fs.access(snapshotPath(refusedRun))).resolves.toBeUndefined();
    await expect(
      fs.access(config.storage.getWorkflowRunJournalPath(refusedRun)),
    ).resolves.toBeUndefined();
    await expect(fs.access(refusedInline)).resolves.toBeUndefined();
  });

  it('retains an unreadable-checkpoint candidate whole while pruning an older healthy run', async () => {
    await writeCapOfRuns('c', 2_000);
    await fs.unlink(snapshotPath('wf_c1d'));
    const healthyOld = 'wf_a0';
    await write({ runId: healthyOld, startTime: 1 });
    await fs.utimes(snapshotPath(healthyOld), new Date(0), new Date(0));

    const unreadableRun = 'wf_a1';
    await write({ runId: unreadableRun, startTime: 2 });
    const journalPath = await writeJournal(unreadableRun);
    const inlinePath = await writeInlineScript(unreadableRun);
    await fs.writeFile(
      path.join(path.dirname(journalPath), 'checkpoint.json'),
      '{not-json',
      'utf8',
    );
    await fs.utimes(
      snapshotPath(unreadableRun),
      new Date(1_000),
      new Date(1_000),
    );

    await write({ runId: 'wf_commit' });

    await expect(fs.access(snapshotPath(healthyOld))).rejects.toThrow();
    await expect(
      fs.access(snapshotPath(unreadableRun)),
    ).resolves.toBeUndefined();
    await expect(fs.access(journalPath)).resolves.toBeUndefined();
    await expect(fs.access(inlinePath)).resolves.toBeUndefined();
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

  it.skipIf(process.platform !== 'linux').each([true, false])(
    'does not unlink a foreign candidate after its parent is replaced (symlink=%s)',
    async (asSymlink) => {
      await writeCapOfRuns('p', 1_000);
      const dir = runsDir();
      const backupDir = `${dir}.original`;
      const foreignRuns = `${dir}.foreign`;
      const originalOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, 'open');
      let swapped = false;
      try {
        // Hard-link the original wf_p0.json (same dev/ino) into the replaced
        // parent on the same filesystem so file-identity matching still passes
        // and only the directory-identity re-check can block the unlink.
        openSpy.mockImplementation(async (...args) => {
          const file = String(args[0]);
          const flags = Number(args[1]);
          if (file === dir && flags & fsConstants.O_DIRECTORY && !swapped) {
            await fs.rename(dir, backupDir);
            if (asSymlink) {
              await fs.mkdir(foreignRuns);
              await fs.link(
                path.join(backupDir, 'wf_p0.json'),
                path.join(foreignRuns, 'wf_p0.json'),
              );
              await fs.symlink(foreignRuns, dir, 'dir');
            } else {
              await fs.mkdir(dir);
              await fs.link(
                path.join(backupDir, 'wf_p0.json'),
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
          fs.access(path.join(dir, 'wf_p0.json')),
        ).resolves.toBeUndefined();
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
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not unlink a candidate when parent directory identity changed before deletion open',
    async () => {
      await writeCapOfRuns('p', 1_000);
      const dir = runsDir();
      const backupDir = `${dir}.original`;
      const originalLstat = fs.lstat.bind(fs);
      // In pruneSnapshots: 1 initial lstat(dir) + 2 lstat(dir) per candidate
      // during phase-1 openNoFollowWithParentIdentity; the next lstat(dir) is
      // openWorkflowDeletionDirectory's expectedIdentity check.
      const deletionCheckIndex = 1 + 2 * (MAX_RETAINED_SNAPSHOTS + 1) + 1;
      let dirLstatCalls = 0;
      let swapped = false;
      const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((
        p: Parameters<typeof fs.lstat>[0],
        opts?: Parameters<typeof fs.lstat>[1],
      ) => {
        if (String(p) === dir && opts?.bigint === true) {
          dirLstatCalls += 1;
          if (dirLstatCalls === deletionCheckIndex && !swapped) {
            swapped = true;
            return (async () => {
              await fs.rename(dir, backupDir);
              await fs.mkdir(dir);
              await fs.link(
                path.join(backupDir, 'wf_p0.json'),
                path.join(dir, 'wf_p0.json'),
              );
              return originalLstat(p, opts);
            })();
          }
        }
        return originalLstat(p, opts);
      }) as typeof fs.lstat);
      try {
        await expect(write({ runId: 'wf_new' })).resolves.toBe(true);
        expect(swapped).toBe(true);
        await expect(
          fs.access(path.join(dir, 'wf_p0.json')),
        ).resolves.toBeUndefined();
        await expect(
          fs.access(path.join(backupDir, 'wf_p0.json')),
        ).resolves.toBeUndefined();
      } finally {
        lstatSpy.mockRestore();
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
    const originalLstat = fs.lstat.bind(fs);
    const originalOpen = fs.open.bind(fs);
    const largeInode = 2n ** 60n + 1n;
    const makeProjectedStat = (exact: boolean) => ({
      dev: exact ? 0n : 0,
      ino: exact ? largeInode : Number(largeInode),
      mtimeMs: exact ? 0n : 0,
      isFile: () => true,
      isSymbolicLink: () => false,
    });
    // Mirror the synthetic large inode on lstat too so platforms without native
    // O_NOFOLLOW (Windows) pass openNoFollow's pre-open lstat -> fstat identity
    // check while still exercising prune's BigInt identity comparison.
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(((
      p: Parameters<typeof fs.lstat>[0],
      options?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (path.basename(String(p)) === 'wf_ffee.json') {
        return Promise.resolve(
          makeProjectedStat(options?.bigint === true) as unknown as BigIntStats,
        );
      }
      return originalLstat(p, options);
    }) as typeof fs.lstat);
    const openSpy = vi.spyOn(fs, 'open');
    let bigintStatCalls = 0;
    let nonBigintStatCalls = 0;
    try {
      openSpy.mockImplementation(async (...args) => {
        const handle = await originalOpen(...args);
        if (path.basename(String(args[0])) !== 'wf_ffee.json') return handle;
        vi.spyOn(handle, 'stat').mockImplementation((async (options?: {
          bigint?: boolean;
        }) => {
          const exact = options?.bigint === true;
          if (exact) bigintStatCalls += 1;
          else nonBigintStatCalls += 1;
          return makeProjectedStat(exact);
        }) as typeof handle.stat);
        return handle;
      });
      await write({ runId: 'wf_commit' });
      expect(nonBigintStatCalls).toBe(0);
      expect(bigintStatCalls).toBeGreaterThanOrEqual(2);
      await expect(fs.access(candidate)).rejects.toThrow();
      expect(
        (await fs.readdir(runsDir())).filter((f) => f.endsWith('.json')),
      ).toHaveLength(MAX_RETAINED_SNAPSHOTS);
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }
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
});

describe('listWorkflowSnapshotsInDirDetailed hardening', () => {
  it('keeps vanishing before a regular-file open retryable', async () => {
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
