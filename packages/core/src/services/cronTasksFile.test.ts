import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CronTaskDeletionObservation,
  DurableCronTask,
} from './cronTasksFile.js';
import {
  addCronTask,
  annotateCronRunSession,
  appendCronRun,
  cronTaskAutoRemovalId,
  cronTaskDeliveryFields,
  cronTaskSessionDeletionId,
  cronTaskLegacyDeletionId,
  generateCronTaskId,
  getCronFilePath,
  getCronTaskDeliveries,
  isCronDeliveryCurrent,
  isCronTaskDeletionObservationIntact,
  MAX_SCHEDULED_TASK_DELIVERIES,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  MAX_TASK_RUNS,
  readCronTasks,
  removeCronTasks,
  taskHasLegacyCondition,
  updateCronTasks,
  withTaskGate,
  writeCronTasks,
} from './cronTasksFile.js';
import { Storage } from '../config/storage.js';
import { getProjectHash } from '../utils/paths.js';

/** Writes `raw` to `file`, creating its parent dir. */
async function seedFile(file: string, raw: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, raw);
}

/** Seeds the on-disk tasks file directly, creating its (now hashed) dir. */
const seedTasksFile = (projectRoot: string, raw: string) =>
  seedFile(getCronFilePath(projectRoot), raw);

// Hook for the stale-lock race test: runs just before the implementation
// renames a stale update lock aside, so a test can interleave a competing
// takeover between the stat and the rename. Pass-through while null.
const renameHook = vi.hoisted(() => ({
  current: null as ((src: string) => Promise<void>) | null,
}));
const lstatHook = vi.hoisted(() => ({
  current: null as ((target: string) => Promise<void>) | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: (async (...args: Parameters<typeof actual.lstat>) => {
      if (lstatHook.current) await lstatHook.current(String(args[0]));
      return actual.lstat(...args);
    }) as typeof actual.lstat,
    rename: (async (
      src: Parameters<typeof actual.rename>[0],
      dst: Parameters<typeof actual.rename>[1],
    ) => {
      if (renameHook.current) await renameHook.current(String(src));
      return actual.rename(src, dst);
    }) as typeof actual.rename,
  };
});

function makeTask(overrides?: Partial<DurableCronTask>): DurableCronTask {
  return {
    id: 'test001',
    cron: '*/5 * * * *',
    prompt: 'echo hello',
    recurring: true,
    createdAt: 1718000000000,
    lastFiredAt: null,
    ...overrides,
  };
}

describe('cronTasksFile', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-test-'));
    // Durable tasks live under the user runtime dir, not the working tree.
    // Redirect that base into the test temp dir so the per-project hash dir
    // lands under tmpDir instead of the real ~/.qwen.
    Storage.setRuntimeBaseDir(tmpDir);
  });

  afterEach(async () => {
    renameHook.current = null;
    lstatHook.current = null;
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const writeIds = (...ids: string[]) =>
    writeCronTasks(
      tmpDir,
      ids.map((id) => makeTask({ id })),
    );
  const readIds = async () => (await readCronTasks(tmpDir)).map((t) => t.id);
  const legacyFile = () =>
    path.join(tmpDir, 'tmp', getProjectHash(tmpDir), 'scheduled_tasks.json');

  describe('getCronFilePath', () => {
    it('resolves to the per-project runtime dir, not the working tree', () => {
      const file = getCronFilePath('/project');
      expect(file).toBe(
        path.join(
          tmpDir,
          'cron',
          getProjectHash('/project'),
          'scheduled_tasks.json',
        ),
      );
      // Crucially, not in the project working tree.
      expect(file.startsWith('/project')).toBe(false);
      expect(file).not.toContain(`${path.sep}.qwen${path.sep}scheduled_tasks`);
    });
  });

  describe('interrupted migration', () => {
    const raw = JSON.stringify([makeTask()]);
    const state = JSON.stringify({
      version: 2,
      watermark: 8,
      entries: [['old', 7]],
    });
    const sidecar = () => `${getCronFilePath(tmpDir)}.deletions`;

    it('loads the published task even if tmp cleanup removes its source', async () => {
      await seedFile(legacyFile(), raw);
      renameHook.current = () => fs.unlink(legacyFile());
      expect(await readIds()).toEqual(['test001']);
    });

    it('resumes after a failed task commit without losing deletion state', async () => {
      await seedFile(legacyFile(), raw);
      await seedFile(`${legacyFile()}.deletions`, state);
      renameHook.current = async (src) => {
        if (!src.includes('.deletions.')) throw new Error('interrupted');
      };
      await expect(readCronTasks(tmpDir)).rejects.toThrow('interrupted');
      expect(await fs.readFile(legacyFile(), 'utf8')).toBe(raw);
      expect(await fs.readFile(sidecar(), 'utf8')).toBe(state);

      renameHook.current = null;
      await Promise.all([
        readCronTasks(tmpDir),
        addCronTask(tmpDir, makeTask({ id: 'added' })),
      ]);
      expect(await readIds()).toEqual(['test001', 'added']);
      expect(await fs.readFile(sidecar(), 'utf8')).toBe(state);
    });
  });

  describe('deletion guard ids', () => {
    it('does not collide ordinary, owner, session or tagged guards', () => {
      const composite = JSON.stringify(['session-a', 'shared']);
      const ids = [
        'ordinary',
        composite,
        'session:session-a',
        'legacy:"ordinary"',
      ];
      const guards = [
        composite,
        cronTaskSessionDeletionId('session-a'),
        ...ids.map(cronTaskLegacyDeletionId),
      ];

      expect(new Set(guards).size).toBe(guards.length);
      expect(guards).toHaveLength(6);
      expect(cronTaskLegacyDeletionId('ordinary')).toBe('ordinary');
      expect(cronTaskLegacyDeletionId(composite)).toBe(
        `legacy:${JSON.stringify(composite)}`,
      );
      expect(cronTaskLegacyDeletionId('legacy:"ordinary"')).toBe(
        'legacy:' + JSON.stringify('legacy:"ordinary"'),
      );
    });
  });

  describe('readCronTasks', () => {
    const seedTask = (fields: object) =>
      seedTasksFile(tmpDir, JSON.stringify([{ ...makeTask(), ...fields }]));
    const expectInvalidEntry = () =>
      expect(readCronTasks(tmpDir)).rejects.toThrow(/Invalid task entry/);
    async function expectRoundTrip(overrides: Partial<DurableCronTask>) {
      const task = makeTask(overrides);
      await writeCronTasks(tmpDir, [task]);
      expect(await readCronTasks(tmpDir)).toEqual([task]);
    }

    it('returns [] when file does not exist', async () => {
      expect(await readCronTasks(tmpDir)).toEqual([]);
      expect(await fs.readdir(tmpDir)).toEqual([]);
    });

    it.each([42, null])('rejects a non-string runId: %j', async (runId) => {
      await seedTask({ runs: [{ at: 1, runId }] });
      await expectInvalidEntry();
    });

    it('accepts a string runId', async () => {
      await seedTask({ runs: [{ at: 1, runId: 'natural-run' }] });
      expect((await readCronTasks(tmpDir))[0]?.runs?.[0]?.runId).toBe(
        'natural-run',
      );
    });

    // A file that exists but doesn't parse must throw, not read as an
    // empty schedule: [] would let a reload reconcile every loaded job
    // away and let the next write clobber the user's recoverable file.
    it('throws for malformed JSON', async () => {
      await seedTasksFile(tmpDir, 'NOT JSON{{{');
      await expect(readCronTasks(tmpDir)).rejects.toThrow(/Malformed JSON/);
    });

    it('throws for non-array JSON', async () => {
      await seedTasksFile(tmpDir, '{"foo":1}');
      await expect(readCronTasks(tmpDir)).rejects.toThrow(/JSON array/);
    });

    it('throws for invalid task entries', async () => {
      const data = [
        makeTask(),
        { id: 'bad', missing: 'fields' },
        makeTask({ id: 'good2' }),
      ];
      await seedTasksFile(tmpDir, JSON.stringify(data));
      await expectInvalidEntry();
    });

    it('throws for non-finite timestamps', async () => {
      // JSON.parse turns -1e999 into -Infinity — typeof number, but it
      // poisons date math downstream (new Date(-Infinity).toISOString()
      // throws mid-load). Must be rejected like any other corrupt field.
      const raw = (createdAt: string, lastFiredAt: string) =>
        `[{"id":"t1","cron":"* * * * *","prompt":"p","recurring":true,` +
        `"createdAt":${createdAt},"lastFiredAt":${lastFiredAt}}]`;
      await seedTasksFile(tmpDir, raw('-1e999', 'null'));
      await expectInvalidEntry();
      await seedTasksFile(tmpDir, raw(`${Date.now()}`, '1e999'));
      await expectInvalidEntry();
    });

    it('reads valid tasks', async () => {
      const task = makeTask();
      await seedTasksFile(tmpDir, JSON.stringify([task]));
      const result = await readCronTasks(tmpDir);
      expect(result).toEqual([task]);
    });

    it('round-trips the optional name/enabled fields', () =>
      expectRoundTrip({ name: 'Weekly digest', enabled: false }));

    it('round-trips optional channel delivery metadata', () =>
      expectRoundTrip({
        delivery: {
          kind: 'channel',
          target: { channelName: 'dingtalk', type: 'user', id: 'user-1' },
        },
      }));

    it.each([
      {
        kind: 'channel',
        channelName: 'dingtalk',
        target: { type: 'user', id: 'user-1' },
      },
      {
        kind: 'channel',
        target: { channelName: 'dingtalk', type: 'topic', id: 'topic-1' },
      },
      {
        kind: 'channel',
        target: {
          channelName: 'dingtalk',
          type: 'user',
          id: 'user-1',
          threadId: 'thread-1',
        },
      },
    ])('rejects malformed delivery metadata %#', async (delivery) => {
      await seedTask({ delivery });
      await expectInvalidEntry();
    });

    const configuredChannel = (channelName: string) => ({
      kind: 'channel' as const,
      target: { channelName, type: 'chat' as const, id: 'default' },
    });
    const feishu = configuredChannel('feishu-project');
    const dingtalk = configuredChannel('dingtalk');
    const replacement = configuredChannel('feishu-team');

    it.each([
      { destinations: [], stored: {} },
      { destinations: [feishu], stored: { delivery: feishu } },
      {
        destinations: [feishu, dingtalk],
        stored: { deliveries: [feishu, dingtalk] },
      },
    ])(
      'round-trips the canonical destination fields %#',
      async ({ destinations, stored }) => {
        const fields = cronTaskDeliveryFields(destinations);
        expect(fields).toEqual(stored);
        const task = makeTask(fields);
        await writeCronTasks(tmpDir, [task]);
        const [loaded] = await readCronTasks(tmpDir);
        expect(loaded).toEqual(task);
        expect(getCronTaskDeliveries(loaded!)).toEqual(destinations);
      },
    );

    it.each([
      { edit: { delivery: replacement }, expected: { delivery: replacement } },
      {
        edit: { sessionMode: 'per_run' as const, groupId: 'team' },
        expected: { sessionMode: 'per_run' as const, groupId: 'team' },
      },
    ])(
      'recovers a single-destination daemon edit %#',
      async ({ edit, expected }) => {
        const unrelated = makeTask({ id: 'unrelated' });
        const edited = makeTask({ deliveries: [feishu, dingtalk], ...edit });
        await writeCronTasks(tmpDir, [edited, unrelated]);

        const recovered = [makeTask(expected), unrelated];
        expect(await readCronTasks(tmpDir)).toEqual(recovered);

        const added = makeTask({ id: 'added' });
        await addCronTask(tmpDir, added);
        const raw = await fs.readFile(getCronFilePath(tmpDir), 'utf8');
        expect(JSON.parse(raw)).toEqual([...recovered, added]);
      },
    );

    it.each([
      { deliveries: 'dingtalk' },
      { deliveries: [] },
      { deliveries: [feishu] },
      { delivery: feishu, deliveries: [feishu, feishu] },
      { delivery: {}, deliveries: [feishu, dingtalk] },
      { sessionMode: 'per_run', deliveries: [feishu, feishu] },
      {
        deliveries: [
          feishu,
          { ...feishu, target: { ...feishu.target, id: 'other' } },
        ],
      },
      {
        deliveries: [
          feishu,
          { ...dingtalk, target: { ...dingtalk.target, id: '' } },
        ],
      },
      {
        deliveries: Array.from(
          { length: MAX_SCHEDULED_TASK_DELIVERIES + 1 },
          (_, i) => configuredChannel(String(i)),
        ),
      },
    ])('rejects invalid stored delivery collections %#', async (fields) => {
      await seedTask(fields);
      await expectInvalidEntry();
    });

    it('accepts legacy tasks with no name/enabled fields', async () => {
      // A task written before the fields existed must still read back.
      const legacy = makeTask();
      await seedTasksFile(tmpDir, JSON.stringify([legacy]));
      const result = await readCronTasks(tmpDir);
      expect(result[0]!.name).toBeUndefined();
      expect(result[0]!.enabled).toBeUndefined();
    });

    it('round-trips a gate, its status and a gated run', async () => {
      const gated = withTaskGate(
        makeTask({
          gateStatus: {
            lastAt: 1718000240000,
            lastOutcome: 'delivered',
            quietSinceDelivery: 0,
            lastDeliveredAt: 1718000240000,
            consecutiveFailures: 0,
          },
          runs: [{ at: 1718000240000, kind: 'scheduled', gate: 'delivered' }],
        }),
        './probe.sh',
      );
      await seedTasksFile(tmpDir, JSON.stringify([gated]));
      const [result] = await readCronTasks(tmpDir);
      expect(result).toMatchObject({
        gate: './probe.sh',
        condition: './probe.sh',
        gateStatus: { lastOutcome: 'delivered' },
        runs: [{ gate: 'delivered' }],
      });
    });

    it('treats the downgrade fuse as a gate, not as a legacy precondition', () => {
      const gated = withTaskGate(makeTask(), './probe.sh');
      expect(gated.condition).toBe('./probe.sh');
      expect(taskHasLegacyCondition(gated)).toBe(false);
      // Removing the gate removes the fuse with it, so this version does not
      // withhold the task as legacy afterwards.
      const cleared = withTaskGate(gated, undefined);
      expect(cleared).not.toHaveProperty('gate');
      expect(cleared).not.toHaveProperty('condition');
      // A fuse written by this version but read by an older one stays a
      // legacy condition there: a bare `condition` is still fail-closed here.
      expect(
        taskHasLegacyCondition({
          ...makeTask(),
          condition: './probe.sh',
        } as DurableCronTask),
      ).toBe(true);
    });

    it.each([
      ['rejects an empty gate', { gate: '' }],
      ['rejects a non-string gate', { gate: 7 }],
      [
        'rejects a gate status with an unknown outcome',
        {
          gateStatus: {
            lastAt: 1718000240000,
            lastOutcome: 'maybe',
            quietSinceDelivery: 0,
            consecutiveFailures: 0,
          },
        },
      ],
      [
        'rejects a run entry with an unknown gate outcome',
        { runs: [{ at: 1718000240000, gate: 'skipped' }] },
      ],
    ])('%s', async (_label, over) => {
      await seedTasksFile(tmpDir, JSON.stringify([{ ...makeTask(), ...over }]));
      await expect(readCronTasks(tmpDir)).rejects.toThrow();
    });

    it.each([
      ['rejects a task whose name is not a string', { name: 123 }],
      ['rejects a task whose enabled is not a boolean', { enabled: 'yes' }],
      [
        'rejects a non-boolean session ownership marker',
        { sessionId: 'sess-1', sessionOwnedByTask: 'yes' },
      ],
      ['rejects an unknown session mode', { sessionMode: 'new' }],
      ['rejects a task whose runs is not an array', { runs: 'nope' }],
      [
        'rejects a run entry whose kind is not a string',
        { runs: [{ at: 1718000240000, kind: 7 }] },
      ],
      [
        'rejects a run entry whose withheld is not a boolean',
        { runs: [{ at: 1718000240000, withheld: 'yes' }] },
      ],
    ])('%s', async (_title, fields) => {
      await seedTask(fields);
      await expectInvalidEntry();
    });

    it('round-trips per-run session mode and dispatch failures', () =>
      expectRoundTrip({
        sessionMode: 'per_run',
        modelServiceId: 'qwen-max(openai)',
        groupId: 'group-1',
        runs: [
          { at: 1718000240000, kind: 'scheduled', sessionDispatchFailed: true },
        ],
      }));

    it.each(['modelServiceId', 'groupId'] as const)(
      'rejects an unsafe %s',
      async (field) => {
        for (const value of [
          'x'.repeat(MAX_CRON_TASK_ROUTING_ID_LENGTH + 1),
          'value\nqwen serve: forged',
        ]) {
          await seedTask({ sessionMode: 'per_run', [field]: value });
          await expectInvalidEntry();
        }
      },
    );

    it('strips routing fields from a persistent task instead of failing the file', async () => {
      // A version downgrade or hand edit can strand routing fields on a
      // non-per-run task. They are inert without per-run dispatch, so read
      // normalizes them away — the same normalization the PATCH route applies
      // on write — rather than making the whole schedule unreadable.
      await seedTask({
        sessionMode: 'persistent',
        modelServiceId: 'qwen-max(openai)',
        groupId: 'group-1',
      });

      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]).not.toHaveProperty('modelServiceId');
      expect(tasks[0]).not.toHaveProperty('groupId');
      expect(tasks[0]?.sessionMode).toBe('persistent');
    });

    // 129–256 characters: session creation always allowed these, so the task
    // file must too, or a valid session model id could never be scheduled.
    it('accepts a routing id within the shared session cap', () =>
      expectRoundTrip({
        sessionMode: 'per_run',
        modelServiceId: 'm'.repeat(200),
        groupId: 'g'.repeat(200),
      }));

    it('round-trips the optional runs history', () =>
      expectRoundTrip({
        lastFiredAt: 1718000300000,
        runs: [
          { at: 1718000240000, kind: 'scheduled' },
          { at: 1718000300000, kind: 'catch-up' },
        ],
      }));

    it('accepts a run entry with no kind (defaults on read)', async () => {
      await seedTask({ runs: [{ at: 1718000240000 }] });
      const result = await readCronTasks(tmpDir);
      expect(result[0]!.runs).toEqual([{ at: 1718000240000 }]);
    });

    it('rejects a run entry with a non-finite/absent timestamp', async () => {
      await seedTask({ runs: [{ kind: 'scheduled' }] });
      await expectInvalidEntry();
      // -Infinity (from -1e999) is typeof number but not finite — must reject.
      await seedTasksFile(
        tmpDir,
        `[{"id":"t1","cron":"* * * * *","prompt":"p","recurring":true,` +
          `"createdAt":1718000000000,"lastFiredAt":null,"runs":[{"at":-1e999}]}]`,
      );
      await expectInvalidEntry();
    });

    it('round-trips a run entry with the legacy withheld marker', () =>
      expectRoundTrip({
        lastFiredAt: 1718000300000,
        runs: [{ at: 1718000300000, kind: 'scheduled', withheld: true }],
      }));
  });

  describe('appendCronRun', () => {
    it('keeps the ring in time order when an older slot is booked late', () => {
      // A gated fire is booked when its gate settles, under its own slot,
      // after a manual run booked meanwhile.
      const runs = appendCronRun(
        appendCronRun([{ at: 60_000, kind: 'scheduled' }], {
          at: 150_500,
          kind: 'manual',
        }),
        { at: 120_000, kind: 'scheduled', gate: 'delivered' },
      );
      expect(runs.map((run) => run.at)).toEqual([60_000, 120_000, 150_500]);
    });

    it('appends newest-last, treating absent history as empty', () => {
      const once = appendCronRun(undefined, { at: 1, kind: 'scheduled' });
      expect(once).toEqual([{ at: 1, kind: 'scheduled' }]);
      const twice = appendCronRun(once, { at: 2, kind: 'catch-up' });
      expect(twice).toEqual([
        { at: 1, kind: 'scheduled' },
        { at: 2, kind: 'catch-up' },
      ]);
    });

    it('is pure — does not mutate the input array', () => {
      const input = [{ at: 1, kind: 'scheduled' as const }];
      const result = appendCronRun(input, { at: 2 });
      expect(input).toEqual([{ at: 1, kind: 'scheduled' }]);
      expect(result).toHaveLength(2);
    });

    it('caps at MAX_TASK_RUNS, dropping the oldest', () => {
      let runs: ReturnType<typeof appendCronRun> = [];
      for (let i = 0; i < MAX_TASK_RUNS + 5; i++) {
        runs = appendCronRun(runs, { at: i });
      }
      expect(runs).toHaveLength(MAX_TASK_RUNS);
      // Oldest five dropped: the window is the last MAX_TASK_RUNS entries.
      expect(runs[0]!.at).toBe(5);
      expect(runs[runs.length - 1]!.at).toBe(MAX_TASK_RUNS + 4);
    });
  });

  describe('annotateCronRunSession', () => {
    const task = makeTask({
      runs: [
        { at: 1, kind: 'scheduled', sessionId: 'controller' },
        { at: 2, kind: 'scheduled' },
      ],
    });

    it('stamps the fresh session onto the run fired at that minute', () => {
      const next = annotateCronRunSession(task, 2, { sessionId: 'child-1' });
      expect(next.runs).toEqual([
        { at: 1, kind: 'scheduled', sessionId: 'controller' },
        { at: 2, kind: 'scheduled', sessionId: 'child-1' },
      ]);
      // Pure — the stored task and its runs are untouched.
      expect(task.runs![1]).toEqual({ at: 2, kind: 'scheduled' });
    });

    it('records a failed dispatch with the session that ran it instead', () => {
      const failed = annotateCronRunSession(task, 1, {
        sessionId: 'controller',
        dispatchFailed: true,
      });
      expect(failed.runs![0]).toEqual({
        at: 1,
        kind: 'scheduled',
        sessionId: 'controller',
        sessionDispatchFailed: true,
      });
      // A later success clears the marker and replaces the session.
      const recovered = annotateCronRunSession(failed, 1, {
        sessionId: 'child-2',
      });
      expect(recovered.runs![0]).toEqual({
        at: 1,
        kind: 'scheduled',
        sessionId: 'child-2',
      });
    });

    it('returns the task unchanged when no run matches', () => {
      expect(annotateCronRunSession(task, 3, { sessionId: 'x' })).toBe(task);
      const bare = makeTask();
      expect(annotateCronRunSession(bare, 1, { sessionId: 'x' })).toBe(bare);
    });
  });

  describe('writeCronTasks', () => {
    const readFileJson = async () =>
      JSON.parse(await fs.readFile(getCronFilePath(tmpDir), 'utf-8'));

    it('creates the tasks dir if missing', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      expect(await readFileJson()).toHaveLength(1);
    });

    it('overwrites existing file', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      await writeCronTasks(tmpDir, []);
      expect(await readFileJson()).toEqual([]);
    });

    it('replaces a symlink at the tasks path instead of writing through it', async () => {
      // A pre-placed symlink at the tasks path (e.g. a tampered runtime dir)
      // must be replaced, not written through to clobber its target.
      await fs.mkdir(path.dirname(getCronFilePath(tmpDir)), {
        recursive: true,
      });
      const outside = path.join(tmpDir, 'outside.txt');
      await fs.writeFile(outside, 'PROTECTED');
      await fs.symlink(outside, getCronFilePath(tmpDir));

      await writeCronTasks(tmpDir, [makeTask()]);

      // Target untouched; the tasks path is now a regular file with the tasks.
      expect(await fs.readFile(outside, 'utf-8')).toBe('PROTECTED');
      expect((await fs.lstat(getCronFilePath(tmpDir))).isSymbolicLink()).toBe(
        false,
      );
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });
  });

  describe('addCronTask', () => {
    it('appends to existing tasks', async () => {
      await writeIds('first');
      await addCronTask(tmpDir, makeTask({ id: 'second' }));
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(2);
      expect(tasks[1]!.id).toBe('second');
    });

    it('rejects an id collision without duplicating the existing task', async () => {
      await addCronTask(tmpDir, makeTask({ id: 'shared-id' }));

      await expect(
        addCronTask(tmpDir, makeTask({ id: 'shared-id', prompt: 'other' })),
      ).rejects.toThrow('scheduled task id already exists: shared-id');
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.prompt).toBe('echo hello');
    });

    it('creates file when none exists', async () => {
      await addCronTask(tmpDir, makeTask());
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });
  });

  describe('removeCronTasks', () => {
    it('removes tasks by id', async () => {
      await writeIds('keep', 'remove');
      await removeCronTasks(tmpDir, ['remove']);
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.id).toBe('keep');
    });

    it('handles missing ids gracefully', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      await removeCronTasks(tmpDir, ['nonexistent']);
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });

    it('returns the number of tasks removed', async () => {
      await writeIds('a', 'b');
      expect(await removeCronTasks(tmpDir, ['a', 'b', 'missing'])).toBe(2);
      expect(await removeCronTasks(tmpDir, ['a'])).toBe(0);
    });

    it('leaves no trace when nothing matches', async () => {
      // A miss must not create the tasks dir or touch a lock file.
      expect(await removeCronTasks(tmpDir, ['ghost'])).toBe(0);
      await expect(
        fs.stat(path.dirname(getCronFilePath(tmpDir))),
      ).rejects.toThrow();
    });

    it('removes a task restored after the initial file check', async () => {
      const filePath = getCronFilePath(tmpDir);
      await writeIds('keep');
      let releaseAccess!: () => void;
      let markAccessed!: () => void;
      const accessed = new Promise<void>((resolve) => {
        markAccessed = resolve;
      });
      lstatHook.current = async (target) => {
        if (target !== filePath) return;
        lstatHook.current = null;
        markAccessed();
        await new Promise<void>((resolve) => {
          releaseAccess = resolve;
        });
      };

      const removal = removeCronTasks(tmpDir, ['restored']);
      await accessed;
      await writeIds('keep', 'restored');
      releaseAccess();

      expect(await removal).toBe(1);
      expect(await readIds()).toEqual(['keep']);
    });
  });

  describe('isCronDeliveryCurrent', () => {
    const target = { channelName: 'dingtalk', type: 'user' as const, id: 'u1' };
    const task = makeTask({
      sessionId: 'session-1',
      delivery: { kind: 'channel', target },
    });
    const isCurrent = () =>
      isCronDeliveryCurrent(tmpDir, 'session-1', task.id, [target]);
    const remove = (deletionIds: string[]) =>
      updateCronTasks(tmpDir, () => [], { deletionIds });

    it.each([
      ['its owner', JSON.stringify(['session-1', task.id]), false],
      ['its bare id', cronTaskLegacyDeletionId(task.id), false],
      ['its session', cronTaskSessionDeletionId('session-1'), false],
      ['another owner', JSON.stringify(['session-2', task.id]), true],
    ])(
      'honors a deletion by %s recorded after the automatic removal',
      async (_by, deletionId, expected) => {
        await writeCronTasks(tmpDir, [task]);
        await remove(cronTaskAutoRemovalId(task));
        expect(await isCurrent()).toBe(true);
        await remove([deletionId]);
        expect(await isCurrent()).toBe(expected);
      },
    );

    it('ignores a deletion older than the automatic removal', async () => {
      await remove([cronTaskLegacyDeletionId(task.id)]);
      await writeCronTasks(tmpDir, [task]);
      await remove(cronTaskAutoRemovalId(task));
      expect(await isCurrent()).toBe(true);
    });
  });

  it('canonicalizes UUID deletion keys while keeping legacy and Arena IDs distinct', () => {
    const uuid = 'ABCDEF12-3456-4789-ABCD-123456789ABC';
    expect(cronTaskSessionDeletionId(uuid)).toBe(
      `session:${uuid.toLowerCase()}`,
    );
    expect(cronTaskSessionDeletionId('legacy-A')).not.toBe(
      cronTaskSessionDeletionId('legacy-a'),
    );
    expect(cronTaskSessionDeletionId(`${uuid}-agent-A`)).toBe(
      `session:${uuid}-agent-A`,
    );
  });

  describe('updateCronTasks', () => {
    type DeletionState = {
      version: number;
      incarnation: string;
      watermark: number;
      evictedThrough: number;
      historyLost: boolean;
      entries: Array<[string, number]>;
    };
    const statePath = () => `${getCronFilePath(tmpDir)}.deletions`;
    const readState = async () =>
      JSON.parse(await fs.readFile(statePath(), 'utf8')) as DeletionState;
    const seedStaleLock = async () => {
      const lockPath = `${legacyFile()}.lock`;
      await seedFile(lockPath, '99999');
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(lockPath, past, past);
      return lockPath;
    };

    it('keeps the update lock and both staging files in the project temp dir', async () => {
      const tempDir = path.dirname(legacyFile());
      const staged: string[] = [];
      renameHook.current = async (src) => {
        expect(path.dirname(src)).toBe(tempDir);
        await fs.access(`${legacyFile()}.lock`);
        staged.push(path.basename(src));
      };
      await updateCronTasks(tmpDir, () => [makeTask()], {
        deletionIds: ['old'],
      });
      expect(staged).toEqual([
        expect.stringMatching(/^scheduled_tasks\.json\.deletions\..+\.tmp$/),
        expect.stringMatching(/^scheduled_tasks\.json\..+\.tmp$/),
      ]);
      expect(await fs.readdir(tempDir)).toEqual([]);
    });

    it('bounds deletion generations without reusing an evicted generation', async () => {
      await writeCronTasks(tmpDir, []);
      await seedFile(
        statePath(),
        JSON.stringify({
          version: 2,
          watermark: 1,
          entries: Array.from({ length: 10_000 }, (_, index) => [
            `old-${index}`,
            1,
          ]),
        }),
      );

      expect(await removeCronTasks(tmpDir, ['newest'])).toBe(0);
      let state = await readState();
      expect(state.version).toBe(3);
      expect(state.incarnation).toBe('v2');
      expect(state.evictedThrough).toBe(1);
      expect(state.historyLost).toBe(false);
      expect(state.entries).toHaveLength(10_000);
      expect(state.entries.at(-1)).toEqual(['newest', 2]);
      expect(state.entries.some(([id]) => id === 'old-0')).toBe(false);

      expect(await removeCronTasks(tmpDir, ['old-0'])).toBe(0);
      state = await readState();
      expect(state.entries).toHaveLength(10_000);
      expect(state.entries.at(-1)).toEqual(['old-0', 3]);
      expect(state.watermark).toBe(3);
      expect(state.evictedThrough).toBe(1);
    });

    it('rebuilds a corrupt deletion sidecar instead of failing the update', async () => {
      // The tick's fire/removal persist rides on this path, so a torn sidecar
      // (the atomic write's in-place fallback can leave one after a crash)
      // must not veto the tasks write, or the removal is lost and the
      // one-shot wedges as a zombie. The state is rebuilt from empty; a
      // pre-corruption generation an in-flight restore observed can no
      // longer match, so the restore declines safely.
      await writeIds('task-1');
      await seedFile(statePath(), JSON.stringify({ version: 1, entries: [] }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        expect(await removeCronTasks(tmpDir, ['task-1'])).toBe(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('.deletions'),
        );
      } finally {
        warn.mockRestore();
      }

      expect(await readCronTasks(tmpDir)).toEqual([]);
      expect(await readState()).toEqual({
        version: 3,
        incarnation: expect.any(String),
        watermark: 1,
        evictedThrough: 0,
        historyLost: true,
        entries: [['task-1', 1]],
      });
    });

    it('treats lost deletion history from corrupt rebuild, eviction, or sidecar removal as changed while keeping intact controls valid', async () => {
      const observe = async (ids: string[]) => {
        let observation: CronTaskDeletionObservation | undefined;
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          observeDeletionIds: ids,
          onDeletionGenerations: (generations, history) => {
            observation = { generations, history };
          },
        });
        return observation;
      };

      await writeIds('target', 'other');
      const atEnoent = await observe(['target']);
      expect(atEnoent?.history).toEqual({
        incarnation: null,
        watermark: 0,
        evictedThrough: 0,
        historyLost: false,
      });

      // Intact no-delete and unrelated-delete controls stay valid.
      expect(
        isCronTaskDeletionObservationIntact(
          atEnoent,
          await observe(['target']),
          ['target'],
        ),
      ).toBe(true);
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['other'],
      });
      const afterUnrelated = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(atEnoent, afterUnrelated, [
          'target',
        ]),
      ).toBe(true);

      // Corrupt rebuild after deleting target rejects both ENOENT and pre-rebuild observations.
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['target'],
      });
      await seedFile(statePath(), '{corrupt');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          deletionIds: ['unrelated-after-corrupt'],
        });
      } finally {
        warn.mockRestore();
      }
      const afterRebuild = await observe(['target']);
      expect(afterRebuild?.generations.get('target')).toBe(0);
      expect(
        isCronTaskDeletionObservationIntact(atEnoent, afterRebuild, ['target']),
      ).toBe(false);
      expect(
        isCronTaskDeletionObservationIntact(afterUnrelated, afterRebuild, [
          'target',
        ]),
      ).toBe(false);

      // New observations taken after rebuild still allow intact unrelated deletes.
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['unrelated-2'],
      });
      const afterPostRebuildUnrelated = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(
          afterRebuild,
          afterPostRebuildUnrelated,
          ['target'],
        ),
      ).toBe(true);

      // Evicting target past the 10,000-entry cap rejects pre-eviction observations.
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['target'],
      });
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: Array.from({ length: 10_000 }, (_, i) => `evict-${i}`),
      });
      const afterEviction = await observe(['target']);
      expect(afterEviction?.generations.get('target')).toBe(0);
      expect(
        isCronTaskDeletionObservationIntact(
          afterPostRebuildUnrelated,
          afterEviction,
          ['target'],
        ),
      ).toBe(false);

      // An observation taken after eviction still allows a newer unrelated delete.
      await updateCronTasks(tmpDir, (tasks) => tasks, {
        deletionIds: ['unrelated-after-eviction'],
      });
      const afterPostEvictionUnrelated = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(
          afterEviction,
          afterPostEvictionUnrelated,
          ['target'],
        ),
      ).toBe(true);

      // Removing the sidecar file invalidates any prior non-ENOENT observation.
      await fs.rm(statePath(), { force: true });
      const afterSidecarRemoved = await observe(['target']);
      expect(
        isCronTaskDeletionObservationIntact(
          afterPostEvictionUnrelated,
          afterSidecarRemoved,
          ['target'],
        ),
      ).toBe(false);
    });

    it('skips the deletion observation when the sidecar is unreadable', async () => {
      // "Unknown" must not be fabricated into "never deleted" (generation 0):
      // with no observation recorded, a consumer declines to restore.
      await writeIds('task-1');
      await seedFile(statePath(), '{torn');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const onDeletionGenerations = vi.fn();
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          observeDeletionIds: ['task-1'],
          onDeletionGenerations,
        });

        expect(onDeletionGenerations).not.toHaveBeenCalled();
        // The tasks file itself is untouched and still readable.
        expect(await readCronTasks(tmpDir)).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('shares deletion generations across module instances', async () => {
      const taskId = 'cross-process-delete';
      const observedGeneration = async () => {
        let generation: number | undefined;
        await updateCronTasks(tmpDir, (tasks) => tasks, {
          observeDeletionIds: [taskId],
          onDeletionGenerations: (generations) => {
            generation = generations.get(taskId);
          },
        });
        return generation;
      };
      await writeIds(taskId);
      const beforeDelete = await observedGeneration();

      vi.resetModules();
      const { Storage: otherStorage } = await import('../config/storage.js');
      otherStorage.setRuntimeBaseDir(tmpDir);
      try {
        const otherProcess = await import('./cronTasksFile.js');
        expect(await otherProcess.removeCronTasks(tmpDir, [taskId])).toBe(1);
      } finally {
        otherStorage.setRuntimeBaseDir(null);
      }

      const afterDelete = await observedGeneration();
      expect(beforeDelete).toBe(0);
      expect(afterDelete).toBe(1);
    });

    it('applies the mutation in a single read-modify-write', async () => {
      await writeIds('a', 'b');
      await updateCronTasks(tmpDir, (tasks) =>
        tasks
          .filter((t) => t.id !== 'b')
          .map((t) => ({ ...t, lastFiredAt: 9999999 })),
      );
      const tasks = await readCronTasks(tmpDir);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]!.id).toBe('a');
      expect(tasks[0]!.lastFiredAt).toBe(9999999);
    });

    it('does not lose mutations under concurrent updates', async () => {
      const ids = Array.from({ length: 10 }, (_, i) => `task-${i}`);
      await Promise.all(ids.map((id) => addCronTask(tmpDir, makeTask({ id }))));
      expect((await readIds()).sort()).toEqual([...ids].sort());
    });

    it('skips the write when mutate returns the input unchanged', async () => {
      await writeCronTasks(tmpDir, [makeTask()]);
      const filePath = getCronFilePath(tmpDir);
      const past = new Date(Date.now() - 60_000);
      await fs.utimes(filePath, past, past);

      await updateCronTasks(tmpDir, (tasks) => tasks);

      const stat = await fs.stat(filePath);
      expect(stat.mtimeMs).toBeLessThan(Date.now() - 30_000);
    });

    it('checks the caller guard at the commit boundary', async () => {
      await writeIds('existing');
      const assertCanCommit = vi.fn(() => {
        throw new Error('generation closed');
      });

      await expect(
        updateCronTasks(
          tmpDir,
          (tasks) => [...tasks, makeTask({ id: 'stale' })],
          { assertCanCommit },
        ),
      ).rejects.toThrow('generation closed');

      expect(assertCanCommit).toHaveBeenCalledOnce();
      expect(await readIds()).toEqual(['existing']);
    });

    it('steals a stale update lock left by a crashed holder', async () => {
      await seedStaleLock();
      await addCronTask(tmpDir, makeTask());
      expect(await readCronTasks(tmpDir)).toHaveLength(1);
    });

    it('refuses to clobber a malformed file', async () => {
      await seedTasksFile(tmpDir, 'NOT JSON{{{');
      await expect(
        updateCronTasks(tmpDir, (tasks) => tasks.filter(() => true)),
      ).rejects.toThrow(/Malformed JSON/);
      // The corrupted (hand-recoverable) content survives untouched.
      expect(await fs.readFile(getCronFilePath(tmpDir), 'utf-8')).toBe(
        'NOT JSON{{{',
      );
    });

    it('refuses to clobber a file with invalid task entries', async () => {
      const raw = JSON.stringify([makeTask(), { id: 'bad' }]);
      await seedTasksFile(tmpDir, raw);
      await expect(
        updateCronTasks(tmpDir, (tasks) => [
          ...tasks,
          makeTask({ id: 'new-task' }),
        ]),
      ).rejects.toThrow(/Invalid task entry/);
      expect(await fs.readFile(getCronFilePath(tmpDir), 'utf-8')).toBe(raw);
    });

    it('validates optional prLink metadata on read', async () => {
      const valid = makeTask({
        prLink: {
          url: 'https://github.com/o/r/pull/7',
          owner: 'abc',
          changedAt: 1000,
          state: 'active',
          coveredUntil: 2000,
          probeAfter: 1500,
        },
      });
      await writeCronTasks(tmpDir, [valid]);
      expect(await readCronTasks(tmpDir)).toEqual([valid]);
      await seedTasksFile(
        tmpDir,
        JSON.stringify([{ ...valid, prLink: { ...valid.prLink, state: 'x' } }]),
      );
      await expect(readCronTasks(tmpDir)).rejects.toThrow(/Invalid task entry/);
    });

    it('does not displace a fresh lock created after the stale inspection', async () => {
      const lockPath = await seedStaleLock();

      // Between the stat seeing a stale lock and the rename-aside, a
      // competing process clears the stale lock and creates a fresh one.
      renameHook.current = async (src) => {
        if (src !== lockPath) return;
        renameHook.current = null;
        await fs.rm(lockPath, { force: true });
        await fs.writeFile(lockPath, '88888'); // fresh mtime — live holder
      };

      const update = updateCronTasks(tmpDir, (tasks) => [
        ...tasks,
        makeTask({ id: 'after-race' }),
      ]);

      // The yanked fresh lock must be restored, not destroyed, and the
      // update must stay blocked behind it.
      await vi.waitFor(async () => {
        expect(await fs.readFile(lockPath, 'utf-8')).toBe('88888');
        const entries = await fs.readdir(path.dirname(lockPath));
        expect(entries.filter((e) => e.includes('.lock.stale.'))).toEqual([]);
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await fs.readFile(lockPath, 'utf-8')).toBe('88888');

      // The live holder releases; the blocked update proceeds.
      await fs.unlink(lockPath);
      await update;
      expect(await readIds()).toContain('after-race');
    });
  });

  describe('generateCronTaskId', () => {
    it('returns an 8-character base36 id', () => {
      expect(generateCronTaskId()).toMatch(/^[a-z0-9]{8}$/);
    });

    it('is very unlikely to collide across calls', () => {
      const ids = new Set(
        Array.from({ length: 200 }, () => generateCronTaskId()),
      );
      // 36^8 space — 200 draws essentially never collide (P ~ 1e-8). Assert
      // near-uniqueness with a tiny margin so this can't flake.
      expect(ids.size).toBeGreaterThan(195);
    });
  });
});
