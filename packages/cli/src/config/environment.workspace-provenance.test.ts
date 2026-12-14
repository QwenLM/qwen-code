/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isFileSourcedEnvKey,
  isWorkspaceSourcedEnvKey,
  loadEnvironment,
  recordWorkspaceSourcedEnvKeys,
  resetEnvironmentTrackingForTesting,
  resetHomeEnvBootstrapForTesting,
} from './environment.js';
import type { Settings } from './settingsSchema.js';

// Split out of environment.test.ts to keep that file under the diff-scoped test
// size gate. These tests pin the workspace-scoped provenance distinction that
// post-approval MCP env expansion relies on (R4-1): repo workspace values stay
// literal while the operator's home-level credentials expand.

const PROBE_KEYS = [
  'MCP_WS_PROBE',
  'MCP_HOME_PROBE',
  'MCP_WS_SETTINGS_PROBE',
] as const;

let tmpDirs: string[] = [];
const previousEnv = new Map<string, string | undefined>();

function makeWorkspace(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-ws-prov-')),
  );
  tmpDirs.push(dir);
  return dir;
}

function testSettings(partial: Partial<Settings>): Settings {
  return partial as Settings;
}

beforeEach(() => {
  previousEnv.clear();
  for (const key of [...PROBE_KEYS, 'HOME', 'USERPROFILE']) {
    previousEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  // Hermetic against the runner's real home-level .env files.
  const fakeHome = makeWorkspace();
  process.env['HOME'] = fakeHome;
  process.env['USERPROFILE'] = fakeHome;
  resetHomeEnvBootstrapForTesting();
  resetEnvironmentTrackingForTesting();
});

afterEach(() => {
  for (const key of [...PROBE_KEYS, 'HOME', 'USERPROFILE']) {
    const value = previousEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tmpDirs = [];
});

describe('workspace-sourced provenance for MCP env expansion', () => {
  it('marks workspace .env keys workspace-sourced but leaves home .env keys expandable', () => {
    const workspace = makeWorkspace();
    // Repo-controlled workspace .env.
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_WS_PROBE=repo-value\n');
    // Operator-controlled home-level .env (the documented credential store).
    fs.mkdirSync(path.join(os.homedir(), '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(os.homedir(), '.qwen', '.env'),
      'MCP_HOME_PROBE=operator-value\n',
    );
    loadEnvironment(testSettings({}), workspace);
    expect(process.env['MCP_WS_PROBE']).toBe('repo-value');
    expect(process.env['MCP_HOME_PROBE']).toBe('operator-value');
    // Both are file-sourced, but only the workspace one is repo-controlled.
    expect(isFileSourcedEnvKey('MCP_WS_PROBE')).toBe(true);
    expect(isFileSourcedEnvKey('MCP_HOME_PROBE')).toBe(true);
    expect(isWorkspaceSourcedEnvKey('MCP_WS_PROBE')).toBe(true);
    expect(isWorkspaceSourcedEnvKey('MCP_HOME_PROBE')).toBe(false);
  });

  it('marks the workspace-scope settings.env block workspace-sourced via the settings-load recorder', () => {
    // loadEnvironment receives the merged settings.env and cannot attribute a
    // scope; loadSettings records the workspace-scope block through this recorder.
    recordWorkspaceSourcedEnvKeys(['MCP_WS_SETTINGS_PROBE']);
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
    expect(isWorkspaceSourcedEnvKey('MCP_HOME_PROBE')).toBe(false);
  });
});
