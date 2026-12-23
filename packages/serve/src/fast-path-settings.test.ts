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
  getOperatorSettingsPaths,
  readOperatorSandboxSettings,
} from '@qwen-code/settings/config/execution-sandbox-settings.js';
import {
  createServeFastPathGlobalScopesSnapshotReader,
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

  it('reuses all three global layers once across N workspaces', () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    const operatorPaths = getOperatorSettingsPaths();
    expect(operatorPaths.length).toBe(3);
    for (const file of operatorPaths) {
      expect(file.startsWith(`${tmpRoot}${path.sep}`)).toBe(true);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ $version: 3 }));
    }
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

    const globalPaths = new Set([userSettingsPath, ...operatorPaths]);
    expect(globalPaths.size).toBe(3);
    const countGlobalReads = () =>
      Object.fromEntries(
        [...globalPaths].map((file) => [
          file,
          readFilePaths.filter((p) => p === file).length,
        ]),
      );

    // Baseline without snapshot: each global file is read for every workspace.
    readFilePaths.length = 0;
    const withoutSnapshot = workspaces.map((ws) =>
      loadServeFastPathSettings(ws),
    );
    for (const reads of Object.values(countGlobalReads())) {
      expect(reads).toBeGreaterThanOrEqual(workspaces.length);
    }

    // With shared global snapshot: reads user settings once inside
    // readServeFastPathGlobalScopesSnapshot(), then zero additional global
    // reads across all N workspaces.
    const operator = { ...readOperatorSandboxSettings() };
    readFilePaths.length = 0;
    const globalScopesSnapshot = readServeFastPathGlobalScopesSnapshot({
      operator,
    });
    const withSnapshot = workspaces.map((ws) =>
      loadServeFastPathSettings(ws, { globalScopesSnapshot }),
    );

    expect(globalScopesSnapshot.operator).toBe(operator);
    for (const reads of Object.values(countGlobalReads())) {
      expect(reads).toBe(1);
    }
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

  it('freezes home-env only inside an explicitly supplied boot snapshot', () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({
        $version: 3,
        context: { fileName: '$FP_SNAP_DEMO_VAR' },
      }),
    );
    const workspace = path.join(tmpRoot, 'ws-env-freeze');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ $version: 3 }),
    );
    fs.writeFileSync(path.join(qwenHome, 'trustedFolders.json'), '{}');

    const globalScopesSnapshot = readServeFastPathGlobalScopesSnapshot();
    expect(
      loadServeFastPathSettings(workspace, { globalScopesSnapshot }).context
        ?.fileName,
    ).toBe('resolved-from-home-dotenv');

    fs.writeFileSync(
      path.join(qwenHome, '.env'),
      'FP_SNAP_DEMO_VAR=edited-after-snapshot\n',
    );
    expect(
      loadServeFastPathSettings(workspace, { globalScopesSnapshot }).context
        ?.fileName,
    ).toBe('resolved-from-home-dotenv');
    expect(loadServeFastPathSettings(workspace).context?.fileName).toBe(
      'edited-after-snapshot',
    );
  });

  it('memoizes once per reader without sharing stale state with a new reader', () => {
    const userSettingsPath = path.join(qwenHome, 'settings.json');
    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({ $version: 3, serve: { maxSessions: 4 } }),
    );
    const operator = readOperatorSandboxSettings();
    readFilePaths.length = 0;
    const readGlobals = createServeFastPathGlobalScopesSnapshotReader(operator);
    expect(readFilePaths).toHaveLength(0);

    const first = readGlobals();
    expect(first.operator).toBe(operator);
    expect(first.user.serve?.maxSessions).toBe(4);
    expect(readFilePaths).toContain(userSettingsPath);

    fs.writeFileSync(
      userSettingsPath,
      JSON.stringify({ $version: 3, serve: { maxSessions: 9 } }),
    );
    readFilePaths.length = 0;
    expect(readGlobals()).toBe(first);
    expect(readGlobals().user.serve?.maxSessions).toBe(4);
    expect(readFilePaths).toHaveLength(0);

    const fresh = createServeFastPathGlobalScopesSnapshotReader(operator)();
    expect(fresh).not.toBe(first);
    expect(fresh.user.serve?.maxSessions).toBe(9);
    expect(readFilePaths).toContain(userSettingsPath);
  });
});
