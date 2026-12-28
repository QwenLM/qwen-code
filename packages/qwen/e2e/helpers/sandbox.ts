/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Only these variables reach the CLI from the developer's or runner's shell,
// so a local OPENAI_API_KEY or QWEN_* setting cannot change a result.
const INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM'];

/** Sessions recorded with Qwen Code 0.29.2 by `fixtures/generate.ts`, by scenario. */
export const LEGACY_SESSIONS = {
  text: '0c0a1b2c-0000-4000-8000-000000000001',
  'tool-call': '0c0a1b2c-0000-4000-8000-000000000002',
  'multi-turn': '0c0a1b2c-0000-4000-8000-000000000003',
  compressed: '0c0a1b2c-0000-4000-8000-000000000004',
} as const;
export type LegacyScenario = keyof typeof LEGACY_SESSIONS;

const LEGACY_FIXTURES = fileURLToPath(
  new URL('../fixtures/sessions/', import.meta.url),
);

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  /** Base environment for the CLI: HOME, XDG, temp and git config all point inside the sandbox. */
  readonly env: Record<string, string>;
  writeUserSettings(settings: Record<string, unknown>): Promise<void>;
  /** Places a 0.29.2 session where 0.x keeps it for this project; returns its id. */
  seedLegacySession(scenario: LegacyScenario): Promise<string>;
  cleanup(): Promise<void>;
}

export async function createSandbox(): Promise<Sandbox> {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-e2e-')),
  );
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const tmp = path.join(root, 'tmp');
  await Promise.all([home, project, tmp].map((dir) => fs.mkdir(dir)));

  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    NO_COLOR: '1',
    // Telemetry ignores the black-hole proxy, so no test may report by default.
    QWEN_TELEMETRY_DISABLED: '1',
  };
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }

  execFileSync('git', ['init', '-q'], { cwd: project, env });

  const sandbox: Sandbox = {
    root,
    home,
    project,
    env,
    async writeUserSettings(settings) {
      const dir = path.join(home, '.qwen');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'settings.json'),
        JSON.stringify(settings, null, 2),
      );
    },
    async seedLegacySession(scenario) {
      const id = LEGACY_SESSIONS[scenario];
      const transcript = await fs.readFile(
        path.join(LEGACY_FIXTURES, `${scenario}.jsonl`),
        'utf8',
      );
      const dir = legacyChatsDir(sandbox);
      await fs.mkdir(dir, { recursive: true });
      // The placeholders sit inside JSON strings, so Windows paths need escaping.
      const json = (value: string) => JSON.stringify(value).slice(1, -1);
      await fs.writeFile(
        path.join(dir, `${id}.jsonl`),
        transcript
          .replaceAll('{{PROJECT}}', json(project))
          .replaceAll('{{HOME}}', json(home))
          .replaceAll('{{ROOT}}', json(root)),
      );
      return id;
    },
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
  return sandbox;
}

/** `~/.qwen/projects/<project>/chats`, as 0.x names it (`sanitizeCwd`). */
export function legacyChatsDir(sandbox: Sandbox): string {
  const project = (
    os.platform() === 'win32' ? sandbox.project.toLowerCase() : sandbox.project
  ).replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(sandbox.home, '.qwen', 'projects', project, 'chats');
}
