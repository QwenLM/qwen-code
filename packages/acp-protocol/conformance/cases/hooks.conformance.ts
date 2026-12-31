/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { access, rm } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import {
  HOOK_PUBLIC_PROJECTION,
  type SessionHooksResult,
  type WorkspaceHooksResult,
} from '../../src/child/families/hooks.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { changeSettings } from '../settings-file.js';
import { writeSkill } from '../skill-file.js';

type Params = Record<string, unknown>;

const { workspaceHooks, sessionHooks } = SERVE_STATUS_EXT_METHODS;
const { workspaceHooksReload, projectHooksApprove } = SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };

const statusOf = async (
  daemon: Daemon,
  cwd: string,
): Promise<WorkspaceHooksResult> =>
  (await daemon.request(workspaceHooks, {
    cwd,
  })) as unknown as WorkspaceHooksResult;

const command = (text: string) => ({ type: 'command', command: text });

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

conformance.daemonToChildRequest(
  workspaceHooks,
  async ({ daemon, home, project }) => {
    const secret = 'not-for-the-client';
    await changeSettings(home, {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [
              { ...command('true'), env: { TOKEN: secret } },
              {
                type: 'http',
                url: 'http://127.0.0.1/hook',
                headers: { authorization: secret },
              },
            ],
          },
        ],
      },
    });
    await daemon.newSession();
    // A child without the reload is not what the case is about.
    await daemon
      .request(workspaceHooksReload, { cwd: project })
      .catch(() => {});

    const status = await statusOf(daemon, project);
    expect(status).toMatchObject({
      v: 1,
      workspaceCwd: project,
      initialized: true,
      disabled: false,
      events: {
        PreToolUse: {
          description: expect.stringMatching(/./),
          matcherKind: 'toolName',
        },
      },
    });
    const hook = {
      kind: 'hook',
      eventName: 'PreToolUse',
      matcher: 'Read',
      source: 'user',
      enabled: true,
      publicProjection: HOOK_PUBLIC_PROJECTION,
    };
    expect(status.hooks).toEqual([
      expect.objectContaining({
        ...hook,
        config: expect.objectContaining(command('true')),
      }),
      expect.objectContaining({
        ...hook,
        config: expect.objectContaining({
          type: 'http',
          url: 'http://127.0.0.1/hook',
        }),
      }),
    ]);
    expect(JSON.stringify(status)).not.toContain(secret);
  },
);

conformance.daemonToChildRequest(
  workspaceHooksReload,
  async ({ daemon, home, project, take }) => {
    const sessionId = await daemon.newSession();
    const ran = path.join(home, 'hook-ran');
    const reload = async (changes: Params) => {
      await changeSettings(home, changes);
      return daemon.request(workspaceHooksReload, { cwd: project });
    };

    expect(
      await reload({
        hooks: {
          UserPromptSubmit: [{ hooks: [command(`touch '${ran}'`)] }],
        },
      }),
    ).toEqual({ reloaded: true });
    await take(sessionId, []);
    expect(await exists(ran)).toBe(true);

    await rm(ran);
    expect(await reload({ disableAllHooks: true })).toEqual({ reloaded: true });
    expect(await statusOf(daemon, project)).toMatchObject({ disabled: true });
    await take(sessionId, []);
    expect(await exists(ran)).toBe(false);

    await reload({ disableAllHooks: false });
    expect(await statusOf(daemon, project)).toMatchObject({ disabled: false });
    await take(sessionId, []);
    expect(await exists(ran)).toBe(true);
  },
);

conformance.daemonToChildRequest(
  projectHooksApprove,
  async ({ daemon, project, take }) => {
    const sessionId = await daemon.newSession();
    const ran = path.join(project, 'project-hook-ran');
    await changeSettings(project, {
      hooks: { UserPromptSubmit: [{ hooks: [command(`touch '${ran}'`)] }] },
    });
    await daemon
      .request(workspaceHooksReload, { cwd: project })
      .catch(() => {});
    /** Whether the hook runs, which has to agree with the status. */
    const isOn = async () => {
      const { hooks } = await statusOf(daemon, project);
      const on = hooks.some(
        ({ source, enabled }) => source === 'project' && enabled,
      );
      await rm(ran, { force: true });
      await take(sessionId, []);
      expect(await exists(ran)).toBe(on);
      return on;
    };
    const decide = async (decision: string, hash?: unknown) =>
      daemon.request(projectHooksApprove, { decision, hash });

    // Absent when the child asks for no approval of these hooks. A child
    // without the status is not what the case is about.
    const pending = await statusOf(daemon, project).catch(() => undefined);
    expect(await decide('approve', pending?.pendingApprovalHash)).toEqual({
      decision: 'approve',
      reloaded: true,
    });
    expect(await isOn()).toBe(true);
    // The user saw other hooks.
    await decide('reject', '0'.repeat(64));
    expect(await isOn()).toBe(true);
    expect(await decide('reject')).toEqual({
      decision: 'reject',
      reloaded: true,
    });
    expect(await isOn()).toBe(false);

    await expect(decide('unknown')).rejects.toMatchObject(INVALID_PARAMS);
    await expect(decide('approve', 1)).rejects.toMatchObject(INVALID_PARAMS);
  },
);

conformance.daemonToChildRequest(
  sessionHooks,
  async ({ daemon, home, project, act, take }) => {
    await writeSkill(
      path.join(home, '.qwen', 'skills'),
      'guarded',
      'hooks:',
      '  PreToolUse:',
      '    - matcher: Read',
      '      hooks:',
      '        - type: command',
      "          command: 'true'",
    );
    // A child may read the user's skills only once.
    await daemon
      .request(SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh, {
        cwd: project,
      })
      .catch(() => {});
    const sessionId = await daemon.newSession();
    const statusOfSession = async (id: string) =>
      (await daemon.request(sessionHooks, {
        sessionId: id,
      })) as unknown as SessionHooksResult;
    // A child may list the hooks of the settings here too.
    const own = ({ hooks }: SessionHooksResult) =>
      hooks.filter(({ source }) => source === 'session');

    const before = await statusOfSession(sessionId);
    expect(before).toMatchObject({
      v: 1,
      sessionId,
      workspaceCwd: project,
      disabled: false,
    });
    expect(own(before)).toEqual([]);

    await take(sessionId, act('useSkill', { name: 'guarded' }));
    expect(own(await statusOfSession(sessionId))).toEqual([
      expect.objectContaining({
        kind: 'hook',
        eventName: 'PreToolUse',
        matcher: 'Read',
        enabled: true,
        publicProjection: HOOK_PUBLIC_PROJECTION,
        config: expect.objectContaining(command('true')),
      }),
    ]);
    expect(own(await statusOfSession(await daemon.newSession()))).toEqual([]);

    for (const refused of [{}, { sessionId: randomUUID() }]) {
      await expect(
        daemon.request(sessionHooks, refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);
