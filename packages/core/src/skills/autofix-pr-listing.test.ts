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
import {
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
      await config.getToolRegistry()?.stop();
    }
    await Promise.all(leases.splice(0).map((lease) => lease.dispose()));
    resetUnattendedFixGrantsForTests();
    clearCollectedSkillEntriesCache();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  async function setupSession(): Promise<Config> {
    const config = new Config({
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

  function confirmWatch(config: Config): void {
    recordConfirmedWatch(config.getSessionId(), {
      pr: 7,
      repo: 'o/r',
      host: 'github.com',
      targetDir: directory,
      preparedAt: null,
      worktree: path.join(directory, '.qwen', 'tmp', 'autofix-pr-7'),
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

  it('keeps the skill out of the listing while this session holds no watch', async () => {
    const config = await setupSession();

    expect(await listedNames(config)).not.toContain('autofix-pr');
    expect(
      config.getSkillManager()!.isSkillActive(bundledAutofix(config)),
    ).toBe(false);
  });

  it('offers the skill once this session confirmed a watch', async () => {
    const config = await setupSession();
    confirmWatch(config);

    expect(await listedNames(config)).toContain('autofix-pr');
    expect(
      config.getSkillManager()!.isSkillActive(bundledAutofix(config)),
    ).toBe(true);
  });

  it('offers the skill for a scheduled watch this session never confirmed', async () => {
    const config = await setupSession();
    // The signal a rehydrated durable task produces: a scheduled watch with no
    // confirmed watch in this process's memory.
    config
      .getCronScheduler()
      .create('*/2 * * * *', 'Run /autofix-pr tick o/r#7', true, WATCH_GATE);

    expect(await listedNames(config)).toContain('autofix-pr');
  });

  it('keeps the skill out for an unrelated scheduled task', async () => {
    const config = await setupSession();
    config
      .getCronScheduler()
      .create('*/2 * * * *', 'check the build', true, 'npm run build');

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
    function skillTool(config: Config): SkillTool {
      const tool = config.getToolRegistry()!.getTool(ToolNames.SKILL);
      expect(tool).toBeDefined();
      return tool as unknown as SkillTool;
    }

    it('names the way in when this session holds no watch', async () => {
      const config = await setupSession();

      expect(
        skillTool(config).validateToolParams({ skill: 'autofix-pr' }),
      ).toBe(NO_WATCH_HINT);
    });

    it('names the same way in on a pinned turn', async () => {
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
