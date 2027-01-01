/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../../src/child/methods.js';
import type { WorkspaceExtensionsResult } from '../../src/child/families/extensions.js';
import { conformance } from '../conformance.js';
import type { Daemon } from '../daemon.js';
import { changeSettings } from '../settings-file.js';
import { writeSkill } from '../skill-file.js';

type Params = Record<string, unknown>;

const { workspaceExtensions, sessionSupportedCommands } =
  SERVE_STATUS_EXT_METHODS;
const { workspaceExtensionsRefresh, compiledIndexReload } =
  SERVE_CONTROL_EXT_METHODS;

const INVALID_PARAMS = { code: -32602 };
const TEXT = expect.stringMatching(/./);

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** Installs an extension with one skill, for all the user's projects. */
async function install(home: string, name: string): Promise<string> {
  const qwenHome = path.join(home, '.qwen');
  const dir = path.join(qwenHome, 'extensions', name);
  await writeSkill(path.join(dir, 'skills'), `${name}-skill`);
  // Children look for the extension and its manifest in different places.
  const manifest = { name, version: '1.2.3', description: `About ${name}` };
  await writeJson(path.join(dir, 'qwen-extension.json'), manifest);
  await writeJson(path.join(dir, '.qwen-plugin', 'plugin.json'), manifest);
  const id = `${name}@local`;
  await writeJson(path.join(qwenHome, 'plugins', 'installed_plugins_v2.json'), {
    version: 2,
    plugins: { [id]: [{ scope: 'user', installPath: dir, version: '1.2.3' }] },
  });
  await changeSettings(home, { enabledPlugins: { [id]: true } });
  return dir;
}

const skillsOf = async (daemon: Daemon, sessionId: string): Promise<string> => {
  const { availableSkills } = await daemon.request(sessionSupportedCommands, {
    sessionId,
  });
  return (availableSkills as string[]).join();
};

conformance.daemonToChildRequest(
  workspaceExtensions,
  async ({ daemon, home, project }) => {
    const dir = await install(home, 'listed');
    const sessionId = await daemon.newSession();
    // A child without the refresh is not what the case is about.
    await daemon
      .request(workspaceExtensionsRefresh, { sessionId })
      .catch(() => {});

    const status = (await daemon.request(workspaceExtensions, {
      cwd: project,
    })) as unknown as WorkspaceExtensionsResult;
    expect(status).toEqual({
      v: 1,
      workspaceCwd: project,
      initialized: true,
      extensions: [
        expect.objectContaining({
          kind: 'extension',
          id: TEXT,
          name: 'listed',
          description: 'About listed',
          version: '1.2.3',
          isActive: true,
          path: dir,
          capabilities: {
            mcpServerCount: 0,
            skillCount: 1,
            agentCount: 0,
            hookCount: 0,
            commandCount: 0,
            contextFileCount: 0,
            channelCount: 0,
            hasSettings: false,
          },
          details: {
            mcpServers: [],
            commands: [],
            skills: [expect.stringMatching(/listed-skill$/)],
            agents: [],
            contextFiles: [],
            settings: [],
          },
        }),
      ],
    });
  },
);

conformance.daemonToChildRequest(
  workspaceExtensionsRefresh,
  async ({ daemon, home, take }) => {
    const sessionId = await daemon.newSession();
    const refresh = (params: Params) =>
      daemon.request(workspaceExtensionsRefresh, { sessionId, ...params });
    const dir = await install(home, 'added');
    /** Has the extension make this file when the user sends a prompt. */
    const makeOnPrompt = async (file: string) => {
      const command = `touch '${file}'`;
      await writeJson(path.join(dir, 'hooks', 'hooks.json'), {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command }] }],
        },
      });
      return file;
    };

    const first = await makeOnPrompt(path.join(home, 'first'));
    expect(await refresh({})).toEqual({ ok: true });
    expect(await skillsOf(daemon, sessionId)).toContain('added-skill');
    await take(sessionId, []);
    await access(first);

    const second = await makeOnPrompt(path.join(home, 'second'));
    await writeSkill(path.join(dir, 'skills'), 'later-skill');
    expect(
      await refresh({ skillsOnly: true, refreshBootstrap: false }),
    ).toEqual({ ok: true });
    expect(await skillsOf(daemon, sessionId)).toContain('later-skill');
    await take(sessionId, []);
    await expect(access(second)).rejects.toMatchObject({ code: 'ENOENT' });

    for (const refused of [
      { skillsOnly: 'yes' },
      { refreshBootstrap: 'yes' },
      { sessionId: randomUUID() },
    ]) {
      await expect(
        refresh(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
  },
);

// The last case, as the child keeps the index for the sessions that follow.
conformance.daemonToChildRequest(
  compiledIndexReload,
  async ({ daemon, home, project }) => {
    const store = path.join(home, '.qwen', 'extension-store');
    const write = async (
      dir: string,
      rev: string,
      extensions: unknown = [],
    ) => {
      const compiledIndexPath = path.join(dir, `compiled-index.${rev}.json`);
      const generatedAt = new Date().toISOString();
      const index = { schemaVersion: 1, rev, generatedAt, extensions };
      await writeJson(compiledIndexPath, index);
      return { compiledIndexPath };
    };
    const reload = (params: Params) =>
      daemon.request(compiledIndexReload, params);
    const first = await write(store, 'first');
    const second = await write(store, 'second');
    const restorePrevious = true;

    expect(await reload(first)).toEqual({ accepted: true, rev: 'first' });
    for (const refused of [
      {},
      { compiledIndexPath: path.relative(project, first.compiledIndexPath) },
      { compiledIndexPath: path.join(store, 'missing.json') },
      await write(project, 'outside'),
      await write(store, 'broken', 'none'),
      { restorePrevious: false },
      { ...second, restorePrevious },
    ]) {
      await expect(
        reload(refused),
        JSON.stringify(refused),
      ).rejects.toMatchObject(INVALID_PARAMS);
    }
    expect(await reload(second)).toEqual({ accepted: true, rev: 'second' });
    // Also shows that none of the refused ones took the place of the first.
    expect(await reload({ restorePrevious })).toEqual({
      accepted: true,
      restored: true,
      rev: 'first',
    });
    expect(await reload({ restorePrevious })).toEqual({
      accepted: true,
      restored: false,
    });
  },
);
