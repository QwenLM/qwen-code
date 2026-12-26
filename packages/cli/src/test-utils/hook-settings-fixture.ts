/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { vi } from 'vitest';

/**
 * A throwaway settings tree for hook management tests: a user scope under
 * QWEN_HOME, a workspace scope under a repo directory, and empty system files.
 * Nothing here reads or writes the real `~/.qwen`.
 */
export interface HookSettingsFixture {
  root: string;
  workspace: string;
  userPath: string;
  workspacePath: string;
  writeUser(value: Record<string, unknown>): void;
  writeWorkspace(value: Record<string, unknown>): void;
  writeSystem(value: Record<string, unknown>): void;
  writeSystemDefaults(value: Record<string, unknown>): void;
  readUser(): Record<string, unknown>;
  readWorkspace(): Record<string, unknown>;
  dispose(): void;
}

function writeSettings(filePath: string, value: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    JSON.stringify({ $version: 4, ...value }, null, 2),
  );
}

function readSettings(filePath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<
    string,
    unknown
  >;
}

export function createHookSettingsFixture(
  prefix = 'hooks-mgmt-',
): HookSettingsFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const workspace = path.join(root, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  const userPath = path.join(root, 'user', 'settings.json');
  const workspacePath = path.join(workspace, '.qwen', 'settings.json');
  writeSettings(userPath, {});
  writeSettings(workspacePath, {});
  fs.writeFileSync(path.join(root, 'system.json'), '{}');
  fs.writeFileSync(path.join(root, 'defaults.json'), '{}');
  vi.stubEnv('QWEN_HOME', path.join(root, 'user'));
  vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(root, 'system.json'));
  vi.stubEnv(
    'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    path.join(root, 'defaults.json'),
  );
  return {
    root,
    workspace,
    userPath,
    workspacePath,
    writeUser: (value) => writeSettings(userPath, value),
    writeWorkspace: (value) => writeSettings(workspacePath, value),
    writeSystem: (value) =>
      writeSettings(path.join(root, 'system.json'), value),
    writeSystemDefaults: (value) =>
      writeSettings(path.join(root, 'defaults.json'), value),
    readUser: () => readSettings(userPath),
    readWorkspace: () => readSettings(workspacePath),
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/** One command hook definition, the shape the settings files hold. */
export function commandHook(
  command: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { type: 'command', command, ...extra };
}

export function hookBlock(
  eventName: string,
  hooks: Array<Record<string, unknown>>,
  matcher?: string,
): Record<string, unknown> {
  return {
    [eventName]: [{ ...(matcher !== undefined ? { matcher } : {}), hooks }],
  };
}
