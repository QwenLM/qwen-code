/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readFilePaths = vi.hoisted(() => [] as string[]);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const wrappedReadFileSync = ((
    ...args: Parameters<typeof actual.readFileSync>
  ) => {
    readFilePaths.push(String(args[0]));
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  return {
    ...actual,
    readFileSync: wrappedReadFileSync,
    default: {
      ...actual,
      readFileSync: wrappedReadFileSync,
    },
  };
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadServeFastPathSettings,
  readServeFastPathGlobalScopesSnapshot,
  resetServeFastPathHomeEnvBootstrapForTesting,
} from './fast-path-settings.js';

describe('loadServeFastPathSettings globalScopesSnapshot reuse', () => {
  let tmpRoot: string;
  let qwenHome: string;
  let savedQwenHome: string | undefined;
  let savedSysSettings: string | undefined;
  let savedSysDefaults: string | undefined;
  let savedDemoVar: string | undefined;

  beforeEach(() => {
    readFilePaths.length = 0;
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-fp-snap-')),
    );
    qwenHome = path.join(tmpRoot, 'qwen-home');
    fs.mkdirSync(qwenHome, { recursive: true });
    savedQwenHome = process.env['QWEN_HOME'];
    savedSysSettings = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    savedSysDefaults = process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
    savedDemoVar = process.env['FP_SNAP_DEMO_VAR'];
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = path.join(
      tmpRoot,
      'missing-system.json',
    );
    process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = path.join(
      tmpRoot,
      'missing-defaults.json',
    );
    delete process.env['FP_SNAP_DEMO_VAR'];
    fs.writeFileSync(
      path.join(qwenHome, '.env'),
      'FP_SNAP_DEMO_VAR=resolved-from-home-dotenv\n',
    );
    resetServeFastPathHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = savedQwenHome;
    if (savedSysSettings === undefined)
      delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    else process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = savedSysSettings;
    if (savedSysDefaults === undefined)
      delete process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'];
    else process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = savedSysDefaults;
    if (savedDemoVar === undefined) delete process.env['FP_SNAP_DEMO_VAR'];
    else process.env['FP_SNAP_DEMO_VAR'] = savedDemoVar;
    resetServeFastPathHomeEnvBootstrapForTesting();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('produces identical settings across N workspaces while reading global user settings only once', () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        $version: 3,
        security: { folderTrust: { enabled: true } },
        serve: { maxSessions: 12 },
        context: { fileName: '$FP_SNAP_DEMO_VAR' },
      }),
    );

    const workspaces: string[] = [];
    const trustedRules: Record<string, string> = {};
    for (let i = 0; i < 5; i++) {
      const ws = path.join(tmpRoot, `ws-${i}`);
      fs.mkdirSync(path.join(ws, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.qwen', 'settings.json'),
        JSON.stringify({
          $version: 3,
          context: { fileName: `WS_${i}.md` },
          serve: { channels: [`ch-${i}`] },
        }),
      );
      workspaces.push(ws);
      if (i % 2 === 0) {
        trustedRules[ws] = 'TRUST_FOLDER';
      }
    }
    fs.writeFileSync(
      path.join(qwenHome, 'trustedFolders.json'),
      JSON.stringify(trustedRules),
    );

    const countUserReads = () =>
      readFilePaths.filter((p) => p === userSettingsPath).length;

    // Baseline without snapshot: reads user settings for every workspace.
    readFilePaths.length = 0;
    const withoutSnapshot = workspaces.map((ws) =>
      loadServeFastPathSettings(ws),
    );
    const readsWithoutSnapshot = countUserReads();
    expect(readsWithoutSnapshot).toBeGreaterThanOrEqual(workspaces.length);

    // With shared global snapshot: reads user settings once inside
    // readServeFastPathGlobalScopesSnapshot(), then zero additional global
    // reads across all N workspaces.
    readFilePaths.length = 0;
    const globalScopesSnapshot = readServeFastPathGlobalScopesSnapshot();
    const readsAfterSnapshot = countUserReads();
    const withSnapshot = workspaces.map((ws) =>
      loadServeFastPathSettings(ws, { globalScopesSnapshot }),
    );
    const readsAfterAllWorkspaces = countUserReads();

    expect(readsAfterAllWorkspaces).toBe(readsAfterSnapshot);
    expect(readsAfterAllWorkspaces).toBeLessThan(readsWithoutSnapshot);
    expect(withSnapshot).toEqual(withoutSnapshot);
    // Untrusted workspace (i = 1) falls back to user context.fileName resolved
    // from QWEN_HOME/.env (not process.env), pinning homeEnvFallback propagation.
    expect(withSnapshot[1]?.context?.fileName).toBe(
      'resolved-from-home-dotenv',
    );
  });

  it('keeps default calls without globalScopesSnapshot reading fresh edits from disk', () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    const ws = path.join(tmpRoot, 'ws-hot');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({ $version: 3, serve: { maxSessions: 4 } }),
    );
    expect(loadServeFastPathSettings(ws).serve?.maxSessions).toBe(4);

    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({ $version: 3, serve: { maxSessions: 9 } }),
    );
    expect(loadServeFastPathSettings(ws).serve?.maxSessions).toBe(9);
  });
});
