/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnvironment } from './environment.js';
import type { Settings } from './settingsSchema.js';

const TRACKED_ENV = ['QWEN_NODE_BINARY', 'NVM_BIN'] as const;
let tmpDirs: string[] = [];
const previousEnv = new Map<string, string | undefined>();

function makeWorkspace(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-runtime-env-')),
  );
  tmpDirs.push(dir);
  return dir;
}

function testSettings(partial: Partial<Settings>): Settings {
  return partial as Settings;
}

beforeEach(() => {
  previousEnv.clear();
  for (const key of TRACKED_ENV) {
    previousEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  previousEnv.set('HOME', process.env['HOME']);
  previousEnv.set('USERPROFILE', process.env['USERPROFILE']);
  const fakeHome = makeWorkspace();
  process.env['HOME'] = fakeHome;
  process.env['USERPROFILE'] = fakeHome;
});

afterEach(() => {
  for (const key of [...TRACKED_ENV, 'HOME', 'USERPROFILE']) {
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

describe('clipboard helper Node selection', () => {
  // A project .env pointing the session-process entrypoint or a TLS trust
  // anchor at attacker-chosen files is the #8653 shape; user-level files stay
  // exempt (operator opt-in).
  it('never lets a project .env choose the Node the clipboard helper spawns', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      [
        'QWEN_NODE_BINARY=/workspace-a/evil-node',
        'NVM_BIN=/workspace-a/bin',
        '',
      ].join('\n'),
    );

    loadEnvironment(testSettings({}), workspace);

    expect(process.env['QWEN_NODE_BINARY']).toBeUndefined();
    expect(process.env['NVM_BIN']).toBeUndefined();
  });

  it('never lets project settings.env choose the Node the clipboard helper spawns', () => {
    const workspace = makeWorkspace();

    loadEnvironment(
      testSettings({
        env: {
          QWEN_NODE_BINARY: '/workspace-a/evil-node',
          NVM_BIN: '/workspace-a/bin',
        },
      }),
      workspace,
    );

    expect(process.env['QWEN_NODE_BINARY']).toBeUndefined();
    expect(process.env['NVM_BIN']).toBeUndefined();
  });
});
