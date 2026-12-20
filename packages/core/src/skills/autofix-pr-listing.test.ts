/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Content } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { addCronTask } from '../services/cronTasksFile.js';
import {
  autofixPrWatchGateSession,
  forgetConfirmedWatch,
  autofixPrWatchGate,
  recordConfirmedWatch,
  recordWatchTask,
  resetUnattendedFixGrantsForTests,
} from '../tools/autofix-pr-grants.js';
import type { SkillTool } from '../tools/skill.js';
import {
  buildSkillLlmContent,
  clearCollectedSkillEntriesCache,
  collectAvailableSkillEntries,
} from '../tools/skill-utils.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  prepareTurnSkillSnapshot,
  runWithTurnSkillSnapshot,
  type TurnSkillSnapshotLease,
} from './turn-skill-snapshot.js';

const WATCH_GATE =
  '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 7 --gate --repo o/r ' +
  '--host github.com --session sess --task feedc0ffee12';

/** The gate `schedule.ts` prints for `sessionId`'s own watch. */
const gateFor = (sessionId: string): string =>
  WATCH_GATE.replace('--session sess', `--session ${sessionId}`);

const NO_WATCH_HINT =
  'Skill "autofix-pr" is offered only while this session holds an ' +
  '/autofix-pr watch. Start one with /autofix-pr <pr>, or resume one with ' +
  '/autofix-pr resume <pr>.';

const CRON_DISABLED_HINT =
  'Skill "autofix-pr" is unavailable while cron is disabled in this ' +
  'session. Re-enable cron to use /autofix-pr.';

const SANDBOX_HINT =
  'Skill "autofix-pr" is unavailable in a session with ' +
  'tools.executionSandbox enabled. Run /autofix-pr in a session without it.';

describe('bundled autofix-pr skill listing gate', () => {
  let directory: string;
  const activeConfigs: Config[] = [];
  const leases: TurnSkillSnapshotLease[] = [];

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-listing-'));
    vi.stubEnv('QWEN_HOME', directory);
  });

  afterEach(async () => {
    for (const config of activeConfigs.splice(0)) {
      if (config.isCronEnabled()) {
        config.getCronScheduler().stop();
      }
      await config.getToolRegistry()?.stop();
    }
    await Promise.all(leases.splice(0).map((lease) => lease.dispose()));
    resetUnattendedFixGrantsForTests();
    clearCollectedSkillEntriesCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  async function setupSession(
    sessionId?: string,
    extra: Partial<ConstructorParameters<typeof Config>[0]> = {},
  ): Promise<Config> {
    const config = new Config({
      sessionId,
      cwd: directory,
      targetDir: directory,
      model: 'test-model',
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      telemetry: { enabled: false },
      overrideExtensions: ['none'],
      ...extra,
    });
    activeConfigs.push(config);
    await config.initialize();
    return config;
  }

  it('registers a standing watch before the first repair on start and resume', async () => {
    const { body } = bundledAutofix(await setupSession());
    const start = body.slice(
      body.indexOf('## Start'),
      body.indexOf('## Round'),
    );
    expect(start).toMatch(
      /autofix-pr schedule <n>[\s\S]*`nativeRegistration` receipt matching `prUrl`, `sessionId` and `task`; skip `cron_create`[\s\S]*Run one round now[\s\S]*create the task with `cron_create`/,
    );
    const step6 = start.slice(
      start.indexOf('6. **Unless `--once`'),
      start.indexOf('7. **Run one round now**'),
    );
    const step8 = start.slice(
      start.indexOf('8. **Unless `--once`'),
      start.indexOf('9. When the watch is registered'),
    );
    expect(step6).toContain('run the `autofix_pr` tool for `schedule` instead');
    expect(step8).toContain('do not call `schedule` again');
    expect(start).toContain("step 6's `task` as its `--task`");
    const resume = body.slice(body.indexOf('## Resume'));
    expect(resume).toMatch(
      /schedule <pr> --again[\s\S]*nativeRegistration[\s\S]*Then run one round for each/,
    );
    expect(resume).toContain('do not call `schedule` again');
  });

  /** A transcript that invoked the bundled skill and got its body back. */
  function resumedHistory(config: Config): Content[] {
    const skill = bundledAutofix(config);
    const output = buildSkillLlmContent(
      path.dirname(skill.filePath),
      skill.body,
      skill,
      config,
    );
    return [
      {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: ToolNames.SKILL,
              args: { skill: 'autofix-pr' },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-1',
              name: ToolNames.SKILL,
              response: { output },
            },
          },
        ],
      },
    ];
  }

  async function listedNames(config: Config): Promise<string[]> {
    clearCollectedSkillEntriesCache();
    const { entries } = await collectAvailableSkillEntries(
      config.getSkillManager()!,
      config,
    );
    return entries.map((entry) => entry.name);
  }

  function confirmWatch(config: Config, pr = 7): void {
    recordConfirmedWatch(config.getSessionId(), {
      pr,
      repo: 'o/r',
      host: 'github.com',
      targetDir: directory,
      preparedAt: null,
      worktree: path.join(directory, '.qwen', 'tmp', `autofix-pr-${pr}`),
      authorCanPush: true,
    });
  }

  /** The record `schedule` leaves for a watch this session scheduled. */
  function recordTask(config: Config, task = 'feedc0ffee12', pr = 7): void {
    recordWatchTask(config.getSessionId(), pr, {
      task,
      reply: true,
      instructions: '',
    });
  }

  /** The state file `prepare`/`schedule` write, which survives a restart.
   * Without a task id: the shape a watch saved before tasks had ids left. */
  function writeWatchState(sessionId: string, task?: string, pr = 7): void {
    const tmp = path.join(directory, '.qwen', 'tmp');
    mkdirSync(tmp, { recursive: true });
    writeFileSync(
      path.join(tmp, `autofix-pr-${pr}-state.json`),
      JSON.stringify({ version: 1, sessionId, prNumber: pr, watch: { task } }),
    );
  }

  function bundledAutofix(config: Config) {
    const skill = config
      .getSkillManager()!
      .getCachedSkills('bundled')
      ?.find((candidate) => candidate.name === 'autofix-pr');
    expect(skill).toBeDefined();
    return skill!;
  }

  function skillTool(config: Config): SkillTool {
    const tool = config.getToolRegistry()!.getTool(ToolNames.SKILL);
    expect(tool).toBeDefined();
    return tool as unknown as SkillTool;
  }

  it('keeps the skill out of the listing while this session holds no watch', async () => {
    const config = await setupSession();

    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(
      config.getSkillManager()!.isSkillActive(bundledAutofix(config)),
    ).toBe(false);
  });

  it('offers the skill once this session confirmed a watch and hides it once forgotten', async () => {
    const config = await setupSession();
    const tool = skillTool(config);
    confirmWatch(config);
    await tool.refreshSkills();

    expect(await listedNames(config)).toContain('autofix-pr');
    expect(
      config.getSkillManager()!.isSkillActive(bundledAutofix(config)),
    ).toBe(true);
    expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBeNull();

    // Watch stops without firing a SkillManager event: the cached listing in
    // `availableSkills` must not let a subsequent call through.
    forgetConfirmedWatch(config.getSessionId(), 7);
    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(
      config.getSkillManager()!.isSkillActive(bundledAutofix(config)),
    ).toBe(false);
    expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBe(
      NO_WATCH_HINT,
    );
  });

  it('isolates an in-memory confirmed watch to the session that confirmed it', async () => {
    const sessionA = await setupSession('session-a');
    const sessionB = await setupSession('session-b');
    confirmWatch(sessionA);

    expect(await listedNames(sessionA)).toContain('autofix-pr');
    expect(
      sessionA.getSkillManager()!.isSkillActive(bundledAutofix(sessionA)),
    ).toBe(true);
    expect(await listedNames(sessionB)).not.toContain('autofix-pr');
    expect(
      sessionB.getSkillManager()!.isSkillActive(bundledAutofix(sessionB)),
    ).toBe(false);
  });

  it('offers the skill for a rehydrated durable watch only in the bound session', async () => {
    // A restart drops the in-memory record; the helper-written state file is
    // what carries the task's provenance across it.
    writeWatchState('session-owner', 'feedc0ffee12');
    await addCronTask(directory, {
      id: 'feedc0ff',
      cron: '*/2 * * * *',
      prompt: 'Run /autofix-pr tick o/r#7 --task feedc0ffee12',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      gate: gateFor('session-owner'),
      sessionId: 'session-owner',
    });

    const owner = await setupSession('session-owner');
    const sibling = await setupSession('session-other');
    await owner.getCronScheduler().enableDurable(owner.getSessionId());
    await sibling.getCronScheduler().enableDurable(sibling.getSessionId());

    // Confirm the shared task file actually hydrated into both schedulers so
    // the negative assertion proves session-scoped filtering rather than an
    // empty task list.
    expect(
      owner
        .getCronScheduler()
        .list()
        .some((j) => j.id === 'feedc0ff'),
    ).toBe(true);
    expect(
      sibling
        .getCronScheduler()
        .list()
        .some((j) => j.id === 'feedc0ff'),
    ).toBe(true);

    expect(await listedNames(owner)).toContain('autofix-pr');
    expect(owner.getSkillManager()!.isSkillActive(bundledAutofix(owner))).toBe(
      true,
    );

    expect(await listedNames(sibling)).not.toContain('autofix-pr');
    expect(
      sibling.getSkillManager()!.isSkillActive(bundledAutofix(sibling)),
    ).toBe(false);
  });

  it('offers the skill for a session-only scheduled watch', async () => {
    const config = await setupSession();
    recordTask(config);
    config
      .getCronScheduler()
      .create(
        '*/2 * * * *',
        'Run /autofix-pr tick o/r#7',
        true,
        gateFor(config.getSessionId()),
      );

    expect(await listedNames(config)).toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      null,
    );
  });

  it('offers the skill for a session-only watch whose probe carries no task id', async () => {
    const config = await setupSession();
    recordTask(config);
    config
      .getCronScheduler()
      .create(
        '*/2 * * * *',
        'Run /autofix-pr tick o/r#7',
        true,
        gateFor(config.getSessionId()).replace(' --task feedc0ffee12', ''),
      );

    expect(await listedNames(config)).toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      null,
    );
  });

  it('refuses a watch-shaped gate the model wrote without scheduling a watch', async () => {
    const config = await setupSession('sess-forger');
    // `cron_create` takes the gate from the model, so the exact probe text for
    // its own session is something it can author. No `schedule` ran here: no
    // recorded task, no helper-written state file.
    config
      .getCronScheduler()
      .create(
        '*/2 * * * *',
        'Run /autofix-pr tick o/r#7',
        true,
        gateFor('sess-forger'),
      );

    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      NO_WATCH_HINT,
    );

    // The state file is in the workspace the model writes in, so it is read
    // for what it says, not trusted for existing: another session's watch and
    // a task id other than the probe's both leave the skill unoffered.
    writeWatchState('sess-other', 'feedc0ffee12');
    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      NO_WATCH_HINT,
    );

    writeWatchState('sess-forger', 'deadbeefdead');
    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      NO_WATCH_HINT,
    );

    // A recorded task for a different id does not authorize this probe either.
    recordTask(config, 'deadbeefdead');
    expect(await listedNames(config)).not.toContain('autofix-pr');

    recordTask(config);
    expect(await listedNames(config)).toContain('autofix-pr');
  });

  it('offers the skill after a restart for a watch saved before tasks had ids', async () => {
    // Neither the state file nor the probe carries a task id, and the restart
    // dropped the in-memory record: the file is all this watch has left.
    writeWatchState('sess-legacy');
    await addCronTask(directory, {
      id: 'legacywatch',
      cron: '*/2 * * * *',
      prompt: 'Run /autofix-pr tick o/r#7',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      gate: gateFor('sess-legacy').replace(' --task feedc0ffee12', ''),
      sessionId: 'sess-legacy',
    });

    const config = await setupSession('sess-legacy');
    await config.getCronScheduler().enableDurable('sess-legacy');
    expect(
      config
        .getCronScheduler()
        .list()
        .some((job) => job.id === 'legacywatch'),
    ).toBe(true);

    expect(await listedNames(config)).toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      null,
    );

    // A later `schedule` gave the watch a task id while the armed probe still
    // predates it: the file's id must not disqualify the older probe.
    writeWatchState('sess-legacy', 'feedc0ffee12');
    expect(await listedNames(config)).toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      null,
    );
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a state path that is no regular file, without blocking on it',
    async () => {
      // The fix agent's worktree lives in this same `.qwen/tmp`, so it can
      // plant anything at the state path. A FIFO would make a plain open wait
      // for a writer forever and wedge the session's own thread — this case
      // would time out rather than fail. A symlink must not be followed.
      await addCronTask(directory, {
        id: 'fifowatch',
        cron: '*/2 * * * *',
        prompt: 'Run /autofix-pr tick o/r#7 --task feedc0ffee12',
        recurring: true,
        createdAt: Date.now(),
        lastFiredAt: null,
        gate: gateFor('sess-fifo'),
        sessionId: 'sess-fifo',
      });
      const config = await setupSession('sess-fifo');
      await config.getCronScheduler().enableDurable('sess-fifo');
      const tmp = path.join(directory, '.qwen', 'tmp');
      mkdirSync(tmp, { recursive: true });
      const statePath = path.join(tmp, 'autofix-pr-7-state.json');

      execFileSync('mkfifo', [statePath]);
      expect(await listedNames(config)).not.toContain('autofix-pr');
      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBe(NO_WATCH_HINT);

      rmSync(statePath);
      const foreign = path.join(directory, 'foreign.json');
      writeFileSync(
        foreign,
        JSON.stringify({
          sessionId: 'sess-fifo',
          watch: { task: 'feedc0ffee12' },
        }),
      );
      symlinkSync(foreign, statePath);
      expect(await listedNames(config)).not.toContain('autofix-pr');
      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBe(NO_WATCH_HINT);

      // A regular file the agent padded past the read bound: its content
      // would confirm, so only the cap refuses it.
      rmSync(statePath);
      writeFileSync(
        statePath,
        JSON.stringify({
          sessionId: 'sess-fifo',
          watch: { task: 'feedc0ffee12' },
          padding: 'x'.repeat(1_048_576),
        }),
      );
      expect(await listedNames(config)).not.toContain('autofix-pr');
      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBe(NO_WATCH_HINT);
    },
  );

  it('keeps the skill out for an unrelated or spoofed scheduled task gate', async () => {
    const config = await setupSession();
    const scheduler = config.getCronScheduler();
    scheduler.create('*/2 * * * *', 'check the build', true, 'npm run build');
    scheduler.create(
      '*/2 * * * *',
      'spoofed prefix',
      true,
      'echo autofix-pr snapshot 7 --gate',
    );
    scheduler.create(
      '*/2 * * * *',
      'spoofed chaining',
      true,
      `${WATCH_GATE}; echo pwn`,
    );

    expect(autofixPrWatchGate(WATCH_GATE) !== undefined).toBe(true);
    expect(
      autofixPrWatchGate('echo autofix-pr snapshot 7 --gate') !== undefined,
    ).toBe(false);
    expect(autofixPrWatchGate(`${WATCH_GATE}; echo pwn`) !== undefined).toBe(
      false,
    );
    expect(autofixPrWatchGateSession(WATCH_GATE)).toBe('sess');
    expect(
      autofixPrWatchGateSession('echo autofix-pr snapshot 7 --gate'),
    ).toBeUndefined();
    expect(
      autofixPrWatchGateSession(`${WATCH_GATE}; echo pwn`),
    ).toBeUndefined();
    expect(autofixPrWatchGateSession(undefined)).toBeUndefined();
    expect(await listedNames(config)).not.toContain('autofix-pr');
  });

  it('leaves a project-level skill of the same name ungated', async () => {
    const skillDir = path.join(directory, '.qwen', 'skills', 'autofix-pr');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: autofix-pr\ndescription: Project override\n---\n\nBody.\n',
    );
    const config = await setupSession();
    const manager = config.getSkillManager()!;
    const shadow = (await manager.listSkills()).find(
      (skill) => skill.name === 'autofix-pr',
    );

    expect(shadow?.level).toBe('project');
    expect(manager.isSkillActive(shadow!)).toBe(true);
    expect(await listedNames(config)).toContain('autofix-pr');
    // The live validation path must resolve the same skill the listing did:
    // resolving it by level instead would gate the user's own skill.
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      null,
    );
  });

  it("drops the departing session's session-only watch task on /clear", async () => {
    const config = await setupSession('sess-before-clear');
    recordTask(config);
    // A terminal watch is session-only: `schedule.ts` prints durable/sessionMode
    // only under QWEN_CODE_SERVE, so the job carries no boundSessionId.
    config
      .getCronScheduler()
      .create(
        '*/2 * * * *',
        'Run /autofix-pr tick o/r#7',
        true,
        gateFor('sess-before-clear'),
      );
    config
      .getCronScheduler()
      .create('*/5 * * * *', 'unrelated reminder', true, 'npm run build');
    // A watch probe naming another session: a `/resume` away from that
    // session left its task in this same scheduler, and this clear must not
    // reach it — the filter is by the session the gate names, not by shape.
    config
      .getCronScheduler()
      .create(
        '*/4 * * * *',
        'Run /autofix-pr tick o/r#9',
        true,
        gateFor('sess-other-owner'),
      );
    // A serve-mode watch is durable and project-level: a restart or another
    // session may still own it, so the rotation must leave it armed.
    await addCronTask(directory, {
      id: 'durablewatch',
      cron: '*/3 * * * *',
      prompt: 'Run /autofix-pr tick o/r#7 --task feedc0ffee12',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      gate: gateFor('sess-before-clear'),
      sessionId: 'sess-before-clear',
    });
    await config.getCronScheduler().enableDurable('sess-before-clear');
    expect(await listedNames(config)).toContain('autofix-pr');

    // The successor is refused the skill, so the round that would delete a
    // task whose watch is no longer this session's never runs: the departing
    // session's watch task must go with it, while unrelated jobs stay.
    // `/clear` drops them explicitly; the rotation itself does not.
    config.dropSessionWatchTasks('sess-before-clear');
    config.startNewSession('sess-after-clear');
    const jobs = config.getCronScheduler().list();
    expect(
      jobs.some(
        (job) =>
          !job.durable &&
          autofixPrWatchGateSession(job.gate) === 'sess-before-clear',
      ),
    ).toBe(false);
    expect(
      jobs.some(
        (job) => autofixPrWatchGateSession(job.gate) === 'sess-other-owner',
      ),
    ).toBe(true);
    expect(jobs.some((job) => job.id === 'durablewatch' && job.durable)).toBe(
      true,
    );
    expect(jobs.some((job) => job.gate === 'npm run build')).toBe(true);
    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      NO_WATCH_HINT,
    );
  });

  it('keeps the watch task through a session switch and its rollback', async () => {
    // `/resume` and `/branch` swap ids and roll the core back to the old id
    // when the swap fails. A watch belongs to its session id, so neither leg
    // may drop its task: the returned session still owns the watch.
    const config = await setupSession('sess-a');
    recordTask(config);
    // The rotation drops the in-memory record, as a resumed watch asks again;
    // the helper-written file is what carries the watch back.
    writeWatchState('sess-a', 'feedc0ffee12');
    config
      .getCronScheduler()
      .create(
        '*/2 * * * *',
        'Run /autofix-pr tick o/r#7',
        true,
        gateFor('sess-a'),
      );
    expect(await listedNames(config)).toContain('autofix-pr');

    config.startNewSession('sess-b');
    expect(
      config
        .getCronScheduler()
        .list()
        .some((job) => autofixPrWatchGate(job.gate) !== undefined),
    ).toBe(true);

    config.startNewSession('sess-a');
    expect(
      config
        .getCronScheduler()
        .list()
        .some((job) => autofixPrWatchGate(job.gate) !== undefined),
    ).toBe(true);
    expect(await listedNames(config)).toContain('autofix-pr');
    expect(skillTool(config).validateToolParams({ skill: 'autofix-pr' })).toBe(
      null,
    );
  });

  it('stops offering a confirmed watch after the session moves to another clone', async () => {
    const config = await setupSession('sess-relocating');
    confirmWatch(config);
    expect(await listedNames(config)).toContain('autofix-pr');

    const other = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-other-')),
    );
    try {
      await config.relocateWorkingDirectory(other, other, {
        skipProcessChdir: true,
        skipArtifactMigration: true,
      });
      expect(config.getTargetDir()).toBe(other);
      expect(await listedNames(config)).not.toContain('autofix-pr');
      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBe(NO_WATCH_HINT);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('keeps a scheduled watch reachable after the session moves to another clone', async () => {
    // The motivating case for leaving the recorded task unscoped by
    // directory: a terminal session in a linked worktree watches from the
    // clone's main worktree, and its round must still reach the skill.
    const config = await setupSession('sess-linked');
    recordTask(config);
    config
      .getCronScheduler()
      .create(
        '*/2 * * * *',
        'Run /autofix-pr tick o/r#7',
        true,
        gateFor('sess-linked'),
      );
    expect(await listedNames(config)).toContain('autofix-pr');

    const other = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'autofix-pr-linked-')),
    );
    try {
      await config.relocateWorkingDirectory(other, other, {
        skipProcessChdir: true,
        skipArtifactMigration: true,
      });
      expect(config.getTargetDir()).toBe(other);
      expect(await listedNames(config)).toContain('autofix-pr');
      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBeNull();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('re-arms the skill on resume only while a bound durable watch is loaded', async () => {
    writeWatchState('sess-resume', 'feedc0ffee12');
    await addCronTask(directory, {
      id: 'resumewatch',
      cron: '*/2 * * * *',
      prompt: 'Run /autofix-pr tick o/r#7 --task feedc0ffee12',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      gate: gateFor('sess-resume'),
      sessionId: 'sess-resume',
    });

    const owner = await setupSession('sess-resume');
    await owner.getCronScheduler().enableDurable('sess-resume');
    await skillTool(owner).restoreLoadedSkillsFromHistory(
      resumedHistory(owner),
    );
    expect(
      owner.getToolRegistry()!.getTool(ToolNames.AUTOFIX_PR),
    ).toBeDefined();

    const stranger = await setupSession('sess-no-watch');
    await stranger.getCronScheduler().enableDurable('sess-no-watch');
    await skillTool(stranger).restoreLoadedSkillsFromHistory(
      resumedHistory(stranger),
    );
    expect(
      stranger.getToolRegistry()!.getTool(ToolNames.AUTOFIX_PR),
    ).toBeUndefined();
  });

  describe('Skill tool validation', () => {
    it('names the sandbox, not cron, when a shell sandbox blocks the skill', async () => {
      // A real sandbox admission probes for Linux, so drive the two accessors
      // the hint reads: a sandbox also turns cron off, and the sandbox is what
      // the model must be told about.
      const config = await setupSession('sess-sandbox');
      vi.spyOn(config, 'getShellExecutionSandbox').mockReturnValue({
        workspace: directory,
        installation: path.resolve('/installation'),
        state: path.resolve('/sandbox-state'),
        filesystem: 'workspace-write',
        network: 'closed',
      });
      vi.spyOn(config, 'isCronEnabled').mockReturnValue(false);

      expect(await listedNames(config)).not.toContain('autofix-pr');
      const tool = skillTool(config);
      expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBe(
        SANDBOX_HINT,
      );

      const lease = await prepareTurnSkillSnapshot([bundledAutofix(config)], {
        baseDirectory: path.join(directory, 'snapshots-sandbox'),
        skillManager: config.getSkillManager()!,
      });
      leases.push(lease);
      expect(
        runWithTurnSkillSnapshot(lease.snapshot, () =>
          tool.validateToolParams({ skill: 'autofix-pr' }),
        ),
      ).toBe(SANDBOX_HINT);
    });

    it('names the disabled skill, not a watch, when the user disabled it', async () => {
      // The live gate must not answer a disabled skill with the watch hint:
      // starting a watch cannot make it invocable again.
      const disabled = {
        disabledSkillNamesProvider: () => new Set(['autofix-pr']),
      };
      const watchless = await setupSession('sess-disabled', disabled);
      expect(
        skillTool(watchless).validateToolParams({ skill: 'autofix-pr' }),
      ).toMatch(/is disabled/);

      const watching = await setupSession('sess-disabled-watch', disabled);
      confirmWatch(watching);
      expect(await listedNames(watching)).not.toContain('autofix-pr');
      expect(
        skillTool(watching).validateToolParams({ skill: 'autofix-pr' }),
      ).toMatch(/is disabled/);
    });

    it('names the way in when this session holds no watch', async () => {
      const config = await setupSession();

      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBe(NO_WATCH_HINT);
    });

    it('still refuses when a bundled slash command of the same name is registered', async () => {
      const config = await setupSession();
      // Mirrors CLI startup where BundledSkillLoader registers `/autofix-pr`
      // as a model-invocable slash command.
      config.setModelInvocableCommandsProvider(() => [
        { name: 'autofix-pr', description: 'Watch and fix a PR' },
      ]);
      const tool = skillTool(config);
      await tool.refreshSkills();

      expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBe(
        NO_WATCH_HINT,
      );
      expect(tool.validateToolParams({ skill: 'no-such-skill' })).not.toContain(
        'autofix-pr',
      );

      confirmWatch(config);
      expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBeNull();
    });

    it('names cron as the blocker when cron is disabled, on both validation paths', async () => {
      vi.stubEnv('QWEN_CODE_DISABLE_CRON', '1');
      const config = await setupSession();
      const tool = skillTool(config);

      expect(config.isCronEnabled()).toBe(false);
      expect(await listedNames(config)).not.toContain('autofix-pr');
      expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBe(
        CRON_DISABLED_HINT,
      );

      const lease = await prepareTurnSkillSnapshot([bundledAutofix(config)], {
        baseDirectory: path.join(directory, 'snapshots-cron-off'),
        skillManager: config.getSkillManager()!,
      });
      leases.push(lease);

      expect(
        runWithTurnSkillSnapshot(lease.snapshot, () =>
          tool.validateToolParams({ skill: 'autofix-pr' }),
        ),
      ).toBe(CRON_DISABLED_HINT);
    });

    it('names the same way in and allows watches on a pinned turn', async () => {
      const config = await setupSession();
      const lease = await prepareTurnSkillSnapshot([bundledAutofix(config)], {
        baseDirectory: path.join(directory, 'snapshots'),
        skillManager: config.getSkillManager()!,
      });
      leases.push(lease);

      expect(
        runWithTurnSkillSnapshot(lease.snapshot, () =>
          skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
        ),
      ).toBe(NO_WATCH_HINT);

      confirmWatch(config);
      expect(
        runWithTurnSkillSnapshot(lease.snapshot, () =>
          skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
        ),
      ).toBeNull();
    });

    it('accepts a watch the cached listing predates', async () => {
      const config = await setupSession();
      const tool = skillTool(config);
      await tool.refreshSkills();
      expect(tool.validateToolParams({ skill: 'autofix-pr' })).not.toBeNull();

      // No SkillManager event fires for a confirmed watch, so the snapshot
      // still lacks it: a scheduled round must not be refused by that.
      confirmWatch(config);
      expect(tool.validateToolParams({ skill: 'autofix-pr' })).toBeNull();
    });
  });
});
