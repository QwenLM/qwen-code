import { runWithCodeModeFields } from '../code-mode/tool-call-runtime.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CronListTool } from './cron-list.js';
import { CronScheduler } from '../services/cronScheduler.js';
import { getCronFilePath, writeCronTasks } from '../services/cronTasksFile.js';
import type { DurableCronTask } from '../services/cronTasksFile.js';
import { Storage } from '../config/storage.js';

function makeDurableTask(
  overrides?: Partial<DurableCronTask>,
): DurableCronTask {
  return {
    id: 'durable01',
    cron: '0 */2 * * *',
    prompt: 'check deploy',
    recurring: true,
    createdAt: Date.now(),
    lastFiredAt: null,
    ...overrides,
  };
}

function makeConfig(projectRoot: string) {
  const scheduler = new CronScheduler(projectRoot);
  return {
    getCronScheduler: () => scheduler,
    getProjectRoot: () => projectRoot,
    _scheduler: scheduler,
  } as unknown as import('../config/config.js').Config & {
    _scheduler: CronScheduler;
  };
}

describe('CronListTool', () => {
  let tmpDir: string;
  let config: ReturnType<typeof makeConfig>;
  let tool: CronListTool;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cron-list-test-'));
    // Durable tasks live under the user runtime dir, not the tree.
    Storage.setRuntimeBaseDir(tmpDir);
    config = makeConfig(tmpDir);
    tool = new CronListTool(config);
  });

  afterEach(async () => {
    config._scheduler.destroy();
    Storage.setRuntimeBaseDir(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('has the correct name', () => {
    expect(tool.name).toBe('cron_list');
  });

  it('returns empty message when no jobs or wakeups', async () => {
    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain('No active cron jobs or loop wakeups');
  });

  it('lists created jobs', async () => {
    config._scheduler.create('*/5 * * * *', 'check build', true);
    config._scheduler.create('*/1 * * * *', 'ping', false);

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      '(recurring) [session-only]: check build',
    );
    expect(result.llmContent).toContain('(one-shot) [session-only]: ping');
    // Two lines, one per job
    expect(String(result.llmContent).split('\n')).toHaveLength(2);
    expect(result.returnDisplay).toContain('[session-only]');
  });

  it('lists pending wakeups', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 0, 15, 10, 30, 0));
    const longPrompt = `continue ${'x'.repeat(80)}`;
    config._scheduler.scheduleWakeup(300, longPrompt);

    try {
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain(
        new Date(2025, 0, 15, 10, 35, 0).toISOString(),
      );
      expect(result.llmContent).not.toContain('@wakeup');
      expect(result.llmContent).toContain(
        `[session-only]: ${longPrompt.slice(0, 57)}...`,
      );
      expect(result.llmContent).not.toContain(longPrompt);
      expect(result.returnDisplay).toContain('wakeup at');
      expect(result.returnDisplay).not.toContain('@wakeup');
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists durable jobs from the tasks file without the scheduler loading them', async () => {
    // Headless situation: the task is on disk but this scheduler never
    // called enableDurable, so its job map is empty.
    await writeCronTasks(tmpDir, [makeDurableTask()]);

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'durable01 — 0 */2 * * * (recurring) [durable]: check deploy',
    );
    expect(result.returnDisplay).toContain('[durable]');
  });

  it('surfaces a durable task name and its disabled status', async () => {
    await writeCronTasks(tmpDir, [
      makeDurableTask({ id: 'off01', name: 'Weekly digest', enabled: false }),
    ]);

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    // The disabled marker + name let the agent tell a disabled task apart from
    // an active one and reference it by name.
    expect(result.llmContent).toContain(
      'off01 — 0 */2 * * * (recurring) [durable, disabled]: Weekly digest: check deploy',
    );
    expect(result.returnDisplay).toContain(
      '[durable, disabled]: Weekly digest',
    );
  });

  it('reports a legacy condition task as disabled while a normal task stays enabled', async () => {
    // `condition` was removed from DurableCronTask, but a pre-removal version
    // stamped it on isolated/precondition tasks. Such a task can never fire —
    // the scheduler skips it — so cron_list must surface it as disabled
    // (enabled === false) rather than as an active task that silently never
    // runs. Attach the legacy field off the typed shape.
    const legacy = {
      ...makeDurableTask({ id: 'legacy01', prompt: 'guarded' }),
      condition: 'files_changed',
    } as DurableCronTask;
    await writeCronTasks(tmpDir, [
      legacy,
      makeDurableTask({ id: 'normal01', prompt: 'runs fine' }),
    ]);

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    // The legacy condition task is forced disabled...
    expect(result.llmContent).toContain(
      'legacy01 — 0 */2 * * * (recurring) [durable, disabled]: guarded',
    );
    // ...while an ordinary durable task stays enabled (no disabled marker).
    expect(result.llmContent).toContain(
      'normal01 — 0 */2 * * * (recurring) [durable]: runs fine',
    );
  });

  it('prints a gated task with its gate and the gate status', async () => {
    await writeCronTasks(tmpDir, [
      {
        ...makeDurableTask({ id: 'gated001', prompt: 'watch the PR' }),
        gate: 'qwen autofix-pr snapshot --gate 15057',
        gateStatus: {
          lastAt: Date.UTC(2026, 9, 21, 5, 7),
          lastOutcome: 'quiet',
          quietSinceDelivery: 41,
          lastDeliveredAt: Date.UTC(2026, 9, 21, 5, 5),
          consecutiveFailures: 0,
          lastError: 'not shown after recovery',
        },
      },
    ]);
    config._scheduler.create(
      '*/2 * * * *',
      'watch the repo',
      true,
      './probe.sh',
    );

    const invocation = tool.build({});
    const result = await runWithCodeModeFields(() =>
      invocation.execute(new AbortController().signal),
    );
    expect(result.codeModeData).toMatchObject({
      fields: {
        jobs: expect.arrayContaining([
          expect.objectContaining({
            id: 'gated001',
            gate_status: {
              lastAt: Date.UTC(2026, 9, 21, 5, 7),
              lastOutcome: 'quiet',
              quietSinceDelivery: 41,
              lastDeliveredAt: Date.UTC(2026, 9, 21, 5, 5),
              consecutiveFailures: 0,
            },
          }),
        ]),
      },
    });
    expect(JSON.stringify(result.codeModeData)).not.toContain(
      'not shown after recovery',
    );
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'gated001 — 0 */2 * * * (recurring) [durable]: watch the PR\n' +
        '    gate: qwen autofix-pr snapshot --gate 15057 — last quiet at 2026-10-21T05:07:00.000Z, quiet ×41, last delivered 2026-10-21T05:05:00.000Z, 0 failures',
    );
    expect(result.llmContent).toContain(
      '[session-only]: watch the repo\n    gate: ./probe.sh — not run yet',
    );
    expect(result.returnDisplay).toContain(
      'gated001 Every 2 hours [durable, gated]',
    );
    expect(result.returnDisplay).toContain('[session-only, gated]');
  });

  it('keeps live gate status scoped to each durable owner', async () => {
    await writeCronTasks(tmpDir, [
      makeDurableTask({
        id: 'shared',
        sessionId: 'session-a',
        prompt: 'owner-a',
        gate: './probe-a',
      }),
      makeDurableTask({
        id: 'shared',
        sessionId: 'session-b',
        prompt: 'owner-b',
        gate: './probe-b',
      }),
    ]);
    await config._scheduler.enableDurable('session-a');
    for (const [sessionId, count] of [
      ['session-a', 2],
      ['session-b', 9],
    ] as const) {
      const job = config._scheduler
        .list()
        .find((candidate) => candidate.boundSessionId === sessionId);
      job!.gateStatus = {
        lastAt: 1,
        lastOutcome: 'quiet',
        quietSinceDelivery: count,
        consecutiveFailures: 0,
      };
    }

    const result = await tool.build({}).execute(new AbortController().signal);

    expect(result.llmContent).toContain('owner-a\n    gate: ./probe-a');
    expect(result.llmContent).toContain('quiet ×2');
    expect(result.llmContent).toContain('owner-b\n    gate: ./probe-b');
    expect(result.llmContent).toContain('quiet ×9');
  });

  it('does not let a same-id session-only job overwrite an unbound durable gate status', async () => {
    await writeCronTasks(tmpDir, [
      makeDurableTask({
        id: 'shared-unbound',
        prompt: 'durable-unbound',
        gate: './probe-durable',
      }),
    ]);
    await config._scheduler.enableDurable('session-a');
    const durableJob = config._scheduler
      .list()
      .find(
        (candidate) => candidate.durable && candidate.id === 'shared-unbound',
      );
    durableJob!.gateStatus = {
      lastAt: 1,
      lastOutcome: 'quiet',
      quietSinceDelivery: 4,
      consecutiveFailures: 0,
    };
    // Inject a same-id session-only job into the scheduler list without gateStatus.
    const sessionOnly = config._scheduler.create(
      '* * * * *',
      'session-only-same-id',
      true,
    );
    const jobsMap = (
      config._scheduler as unknown as {
        jobs: Map<string, typeof sessionOnly>;
      }
    ).jobs;
    jobsMap.delete(sessionOnly.id);
    sessionOnly.id = 'shared-unbound';
    jobsMap.set('shared-unbound', sessionOnly);

    const result = await tool.build({}).execute(new AbortController().signal);

    expect(result.llmContent).toContain(
      'durable-unbound\n    gate: ./probe-durable',
    );
    expect(result.llmContent).toContain('quiet ×4');
  });

  it('merges file-backed durable jobs with session-only jobs', async () => {
    await writeCronTasks(tmpDir, [makeDurableTask()]);
    config._scheduler.create('*/10 * * * *', 'session task', true);

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    const lines = String(result.llmContent).split('\n');
    expect(lines).toHaveLength(2);
    expect(result.llmContent).toContain('[durable]: check deploy');
    expect(result.llmContent).toContain('[session-only]: session task');
  });

  it('does not double-list a durable job the scheduler has also loaded', async () => {
    // Interactive situation: createDurable persists to file AND registers
    // the job in the scheduler's map. The file copy is authoritative.
    await config._scheduler.createDurable('*/5 * * * *', 'persisted', true);

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    const lines = String(result.llmContent).split('\n');
    expect(lines).toHaveLength(1);
    expect(result.llmContent).toContain('[durable]: persisted');
  });

  it('surfaces a corrupted tasks file as an error instead of an empty list', async () => {
    const tasksFile = getCronFilePath(tmpDir);
    await fs.mkdir(path.dirname(tasksFile), { recursive: true });
    await fs.writeFile(tasksFile, '{broken json!!');

    const invocation = tool.build({});
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error?.message).toContain('Malformed JSON');
    expect(result.llmContent).not.toContain(
      'No active cron jobs or loop wakeups',
    );
  });
});
