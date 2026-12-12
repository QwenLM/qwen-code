/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { addCronTask } from '../services/cronTasksFile.js';
import {
  forgetConfirmedWatch,
  isAutofixPrWatchGate,
  recordConfirmedWatch,
  resetUnattendedFixGrantsForTests,
} from '../tools/autofix-pr-grants.js';
import type { SkillTool } from '../tools/skill.js';
import {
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

const NO_WATCH_HINT =
  'Skill "autofix-pr" is offered only while this session holds an ' +
  '/autofix-pr watch. Start one with /autofix-pr <pr>, or resume one with ' +
  '/autofix-pr resume <pr>.';

const CRON_DISABLED_HINT =
  'Skill "autofix-pr" is unavailable while cron is disabled in this ' +
  'session. Re-enable cron to use /autofix-pr.';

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

  async function setupSession(sessionId?: string): Promise<Config> {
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
    });
    activeConfigs.push(config);
    await config.initialize();
    return config;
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
    await addCronTask(directory, {
      id: 'feedc0ff',
      cron: '*/2 * * * *',
      prompt: 'Run /autofix-pr tick o/r#7 --task feedc0ffee12',
      recurring: true,
      createdAt: Date.now(),
      lastFiredAt: null,
      gate: WATCH_GATE,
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
    config
      .getCronScheduler()
      .create('*/2 * * * *', 'Run /autofix-pr tick o/r#7', true, WATCH_GATE);

    expect(await listedNames(config)).toContain('autofix-pr');
  });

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

    expect(isAutofixPrWatchGate(WATCH_GATE)).toBe(true);
    expect(isAutofixPrWatchGate('echo autofix-pr snapshot 7 --gate')).toBe(
      false,
    );
    expect(isAutofixPrWatchGate(`${WATCH_GATE}; echo pwn`)).toBe(false);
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
  });

  describe('Skill tool validation', () => {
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
