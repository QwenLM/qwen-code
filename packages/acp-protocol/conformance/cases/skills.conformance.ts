/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expect } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import type {
  ServeWorkspaceSkillsRefreshResult,
  WorkspaceSkillsResult,
} from '../../src/child/families/skills.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { changeSettings } from '../settings-file.js';
import { writeSkill } from '../skill-file.js';

type Params = Record<string, unknown>;

const { workspaceSkills, sessionSupportedCommands } = SERVE_STATUS_EXT_METHODS;
const { workspaceSkillsRefresh } = SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };

const skillsIn = (dir: string): string => path.join(dir, '.qwen', 'skills');

const skillsOf = async (
  daemon: Daemon,
  sessionId: string,
): Promise<string[]> => {
  const { availableSkills } = await daemon.request(sessionSupportedCommands, {
    sessionId,
  });
  return availableSkills as string[];
};

conformance.daemonToChildRequest(
  workspaceSkills,
  async ({ daemon, home, project }) => {
    const forAll = await writeSkill(skillsIn(project), 'for-all');
    await writeSkill(
      skillsIn(home),
      'for-the-user',
      'disable-model-invocation: true',
      "argument-hint: '[file]'",
    );
    await writeSkill(skillsIn(home), 'for-the-model', 'user-invocable: false');
    const sessionId = await daemon.newSession();
    // A child without the refresh is not what the case is about.
    await daemon
      .request(workspaceSkillsRefresh, {
        cwd: project,
        sessionIds: [sessionId],
      })
      .catch(() => {});

    const status = (await daemon.request(workspaceSkills, {
      cwd: project,
    })) as unknown as WorkspaceSkillsResult;
    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: project,
      initialized: true,
    });
    const skill = (name: string) =>
      status.skills.find((entry) => entry.name === name);
    const entry = { kind: 'skill', status: 'ok' };
    expect(skill('for-all')).toEqual({
      ...entry,
      name: 'for-all',
      description: 'About for-all',
      level: 'project',
      modelInvocable: true,
      installedPath: forAll,
    });
    expect(skill('for-the-user')).toMatchObject({
      ...entry,
      level: 'user',
      modelInvocable: false,
      argumentHint: '[file]',
    });
    expect(skill('for-the-model')).toMatchObject({
      ...entry,
      level: 'user',
      modelInvocable: true,
      userInvocable: false,
    });
  },
);

conformance.daemonToChildRequest(
  workspaceSkillsRefresh,
  async ({ daemon, home, project, act, take }) => {
    const [first, second] = [
      await daemon.newSession(),
      await daemon.newSession(),
    ];
    const refresh = async (params: Params) =>
      (await daemon.request(workspaceSkillsRefresh, {
        cwd: project,
        ...params,
      })) as unknown as ServeWorkspaceSkillsRefreshResult;
    const sessionIds = [first];
    /** Whether the first session lets the model use the skill. */
    const works = async () => {
      const use = act('useSkill', { name: 'added' });
      const { told } = await take(first, use, 'Use it');
      return told.slice(told.lastIndexOf('Use it')).includes('Say PONG.');
    };

    await writeSkill(skillsIn(project), 'added');
    const content = await refresh({ reason: 'content', sessionIds });
    expect(content).toEqual({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: expect.any(Number),
      configsFailed: 0,
      reason: 'content',
    });
    expect(content.configsRefreshed).toBeGreaterThan(0);
    expect(await skillsOf(daemon, first)).toContain('added');

    const all = await refresh({});
    expect(all).toMatchObject({ sessionsFailed: 0, reason: 'all' });
    expect(all.sessionsRefreshed).toBeGreaterThanOrEqual(2);
    expect(await skillsOf(daemon, second)).toContain('added');

    const settings = {
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'settings',
    };
    const off = { skills: { disabled: ['added'] } };
    const on = { skills: undefined };
    await changeSettings(project, off);
    expect(await refresh({ reason: 'settings', sessionIds })).toEqual(settings);
    expect(await works()).toBe(false);

    await changeSettings(project, on);
    await changeSettings(home, off);
    const includeUserSettings = true;
    expect(
      await refresh({ reason: 'settings', sessionIds, includeUserSettings }),
    ).toEqual(settings);
    expect(await works()).toBe(false);
    await changeSettings(home, on);
    await refresh({ reason: 'settings', includeUserSettings });
    expect(await works()).toBe(true);

    expect(await refresh({ reason: 'content', sessionIds: [] })).toEqual({
      ...content,
      sessionsRefreshed: 0,
      configsRefreshed: 0,
    });
    for (const refused of [
      { reason: 'unknown' },
      { sessionIds: first },
      { sessionIds: [' '] },
      { sessionIds: [randomUUID()] },
      { includeUserSettings: 'yes' },
      { reason: 'content', includeUserSettings },
    ]) {
      await expect(
        refresh(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);
