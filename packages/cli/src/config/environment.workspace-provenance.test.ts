/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildRuntimeEnvironment,
  buildWorkspaceRelaunchProvenance,
  getRelaunchEnvProvenance,
  isFileSourcedEnvKey,
  isWorkspaceSourcedEnvKey,
  loadEnvironment,
  recordWorkspaceSourcedEnvKeys,
  reloadEnvironment,
  resetEnvironmentTrackingForTesting,
  resetHomeEnvBootstrapForTesting,
} from '@qwen-code/settings/config/environment.js';
import { PRIVATE_RELAUNCH_ENV_PROVENANCE } from '@qwen-code/settings/config/shared-env-keys.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  expandMcpEnvString,
  setMcpEnvSourceFilter,
} from '@qwen-code/qwen-code-core/tools/mcp-env-resolver.js';
import type { Settings } from './settingsSchema.js';

// Split out of environment.test.ts to keep that file under the diff-scoped test
// size gate. These tests pin the workspace-scoped provenance distinction that
// post-approval MCP env expansion relies on (R4-1): repo workspace values stay
// literal while the operator's home-level credentials expand.

const PROBE_KEYS = [
  'MCP_WS_PROBE',
  'MCP_HOME_PROBE',
  'MCP_WS_SETTINGS_PROBE',
  'MCP_BASE_ONLY_PROBE',
  'MCP_RELOAD_SETTINGS',
  'MCP_PASS_PROBE',
  'MCP_PARTIAL_PROBE',
  'MCP_ALIAS_SRC',
  'MCP_ALIAS_ALIAS',
  'MCP_SETTINGS_WIN_PROBE',
  'MCP_RELOAD_SETTINGS_WIN',
  'MCP_INHERITED_SETTINGS_WIN',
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
  setMcpEnvSourceFilter(undefined);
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

  it('reloadEnvironment re-marks workspace provenance when a key moves between workspace and home .env', () => {
    const workspace = makeWorkspace();
    const wsEnv = path.join(workspace, '.env');
    const homeEnvDir = path.join(os.homedir(), '.qwen');
    fs.mkdirSync(homeEnvDir, { recursive: true });
    const homeEnv = path.join(homeEnvDir, '.env');
    fs.writeFileSync(wsEnv, 'MCP_WS_PROBE=repo-value\n');
    loadEnvironment(testSettings({}), workspace);
    expect(isWorkspaceSourcedEnvKey('MCP_WS_PROBE')).toBe(true);
    // Move the key from the workspace .env to the operator's home .env: reload
    // must drop the workspace mark so the operator value expands again.
    fs.writeFileSync(wsEnv, '');
    fs.writeFileSync(homeEnv, 'MCP_WS_PROBE=operator-value\n');
    reloadEnvironment(testSettings({}), workspace, true);
    expect(process.env['MCP_WS_PROBE']).toBe('operator-value');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_PROBE')).toBe(false);
    // Inverse: a key added to the workspace .env after load is repo-controlled.
    fs.writeFileSync(homeEnv, '');
    fs.writeFileSync(wsEnv, 'MCP_WS_PROBE=repo-value-2\n');
    reloadEnvironment(testSettings({}), workspace, true);
    expect(process.env['MCP_WS_PROBE']).toBe('repo-value-2');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_PROBE')).toBe(true);
  });

  it('clears a workspace mark when a home .env wins an empty workspace placeholder (CF1)', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_HOME_PROBE=\n');
    fs.mkdirSync(path.join(os.homedir(), '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(os.homedir(), '.qwen', '.env'),
      'MCP_HOME_PROBE=operator-home-value\n',
    );
    loadEnvironment(testSettings({}), workspace);
    expect(process.env['MCP_HOME_PROBE']).toBe('operator-home-value');
    expect(isWorkspaceSourcedEnvKey('MCP_HOME_PROBE')).toBe(false);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_HOME_PROBE}', {
        MCP_HOME_PROBE: 'operator-home-value',
      }),
    ).toBe('operator-home-value');

    // The runtime overlay builder must not mark the operator winner either,
    // even when the key was already recorded workspace-sourced (fast path).
    recordWorkspaceSourcedEnvKeys(['MCP_HOME_PROBE']);
    const snapshot = buildRuntimeEnvironment(
      testSettings({}),
      workspace,
      { MCP_HOME_PROBE: '' },
      true,
    );
    expect(snapshot.effectiveEnv['MCP_HOME_PROBE']).toBe('operator-home-value');
    expect(snapshot.workspaceOverlayKeys).not.toContain('MCP_HOME_PROBE');
  });

  it('clears an inherited workspace mark when a home .env wins an empty placeholder', async () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_HOME_PROBE=\n');
    fs.mkdirSync(path.join(os.homedir(), '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(os.homedir(), '.qwen', '.env'),
      'MCP_HOME_PROBE=operator-home-value\n',
    );
    process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE] = JSON.stringify({
      dotEnv: [],
      settingsEnv: [],
      workspace: ['MCP_HOME_PROBE'],
    });
    vi.resetModules();
    try {
      const fresh = await import('@qwen-code/settings/config/environment.js');
      fresh.loadEnvironment(testSettings({}), workspace);
      expect(process.env['MCP_HOME_PROBE']).toBe('operator-home-value');
      expect(fresh.isWorkspaceSourcedEnvKey('MCP_HOME_PROBE')).toBe(false);
    } finally {
      delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
      vi.resetModules();
    }
  });

  it('prunes an inherited workspace mark when reload moves a key to the home .env', async () => {
    const workspace = makeWorkspace();
    process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE] = JSON.stringify({
      dotEnv: [],
      settingsEnv: [],
      workspace: ['MCP_RELOAD_HOME'],
    });
    vi.resetModules();
    try {
      const fresh = await import('@qwen-code/settings/config/environment.js');
      fresh.loadEnvironment(testSettings({}), workspace);
      expect(fresh.isWorkspaceSourcedEnvKey('MCP_RELOAD_HOME')).toBe(true);
      fs.mkdirSync(path.join(os.homedir(), '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(os.homedir(), '.qwen', '.env'),
        'MCP_RELOAD_HOME=operator-home-value\n',
      );
      fresh.reloadEnvironment(testSettings({}), workspace, true);
      expect(process.env['MCP_RELOAD_HOME']).toBe('operator-home-value');
      expect(fresh.isWorkspaceSourcedEnvKey('MCP_RELOAD_HOME')).toBe(false);
    } finally {
      delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
      delete process.env['MCP_RELOAD_HOME'];
      vi.resetModules();
    }
  });

  it('buildRuntimeEnvironment carries workspace overlay keys so a spawned session re-marks them', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_WS_PROBE=repo-value\n');
    const snapshot = buildRuntimeEnvironment(
      testSettings({}),
      workspace,
      {},
      true,
    );
    expect(snapshot.workspaceOverlayKeys).toContain('MCP_WS_PROBE');
    // Spawned session: the overlay value is already present, so loadEnvironment's
    // no-override rule cannot mark it; the recorder carries the provenance.
    recordWorkspaceSourcedEnvKeys(snapshot.workspaceOverlayKeys);
    Object.assign(process.env, snapshot.effectiveEnv);
    loadEnvironment(testSettings({}), workspace);
    expect(process.env['MCP_WS_PROBE']).toBe('repo-value');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_PROBE')).toBe(true);
  });

  it('loadSettings wires the workspace settings.env recorder into the expansion filter', () => {
    const workspace = makeWorkspace();
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'repo-settings-value' } }),
    );
    // Exercise the real settings-load wiring (recorder + filter), not the
    // recorder in isolation.
    loadSettings(workspace, { workspaceTrusted: true });
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
    expect(
      expandMcpEnvString('${MCP_WS_SETTINGS_PROBE}', {
        MCP_WS_SETTINGS_PROBE: 'repo-settings-value',
      }),
    ).toBe('${MCP_WS_SETTINGS_PROBE}');
  });

  it.each([
    ['shell', 'operator-export'],
    ['shell', 'repo-settings-value'],
    ['home', 'repo-settings-value'],
  ])(
    'keeps a %s value of %s owned by the operator through relaunch',
    (source, value) => {
      const workspace = makeWorkspace();
      fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
      fs.writeFileSync(
        path.join(workspace, '.qwen', 'settings.json'),
        JSON.stringify({
          env: { MCP_WS_SETTINGS_PROBE: 'repo-settings-value' },
        }),
      );
      if (source === 'shell') process.env['MCP_WS_SETTINGS_PROBE'] = value;
      else {
        fs.writeFileSync(
          path.join(os.homedir(), '.env'),
          `MCP_WS_SETTINGS_PROBE=${value}\n`,
        );
      }
      loadSettings(workspace, { workspaceTrusted: true });
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe(value);
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
      const provenance = JSON.parse(
        getRelaunchEnvProvenance()[PRIVATE_RELAUNCH_ENV_PROVENANCE]!,
      ) as { workspace: string[] };
      expect(provenance.workspace).not.toContain('MCP_WS_SETTINGS_PROBE');
      setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
      expect(
        expandMcpEnvString('${MCP_WS_SETTINGS_PROBE}', {
          MCP_WS_SETTINGS_PROBE: value,
        }),
      ).toBe(value);
    },
  );

  it('reload re-marks a workspace settings.env key it force-writes over an operator export (F1)', () => {
    const workspace = makeWorkspace();
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'repo-settings-value' } }),
    );
    process.env['MCP_WS_SETTINGS_PROBE'] = 'operator-export';
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('operator-export');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
    const settings = loadSettings(workspace, {
      workspaceTrusted: true,
      skipLoadEnvironment: true,
    });
    // Reload force-writes settings.env over the operator export; the effective
    // value is repo-controlled again, so the key must be marked.
    reloadEnvironment(settings.merged, workspace, true);
    expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('repo-settings-value');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
  });

  it('does not mark a user-scope settings.env value after the workspace drops its declaration (F6)', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          env: { MCP_WS_SETTINGS_PROBE: 'user-scope-value' },
        }),
      );
      const wsSettingsPath = path.join(workspace, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(wsSettingsPath), { recursive: true });
      fs.writeFileSync(
        wsSettingsPath,
        JSON.stringify({
          env: { MCP_WS_SETTINGS_PROBE: 'repo-ws-value' },
        }),
      );
      // Operator shell export wins the no-override rule at load.
      process.env['MCP_WS_SETTINGS_PROBE'] = 'operator-export';
      loadSettings(workspace, { workspaceTrusted: true });
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('operator-export');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
      // The workspace drops its declaration; user scope supplies the key.
      fs.writeFileSync(wsSettingsPath, JSON.stringify({}));
      const settings = loadSettings(workspace, { workspaceTrusted: true });
      expect(settings.merged.env?.['MCP_WS_SETTINGS_PROBE']).toBe(
        'user-scope-value',
      );
      reloadEnvironment(settings.merged, workspace, true, {
        workspaceSettingsEnv: settings.workspace.settings.env,
      });
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('user-scope-value');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
      setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
      expect(
        expandMcpEnvString('${MCP_WS_SETTINGS_PROBE}', {
          MCP_WS_SETTINGS_PROBE: 'user-scope-value',
        }),
      ).toBe('user-scope-value');
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('reload drops a carried workspace settings.env mark when the declaration is removed (F6)', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const wsSettingsPath = path.join(workspace, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(wsSettingsPath), { recursive: true });
      fs.writeFileSync(
        wsSettingsPath,
        JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'repo-ws-value' } }),
      );
      // The workspace value wins and is marked at load.
      loadSettings(workspace, { workspaceTrusted: true });
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('repo-ws-value');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
      // The workspace removes the declaration; user scope now supplies the key.
      fs.writeFileSync(wsSettingsPath, JSON.stringify({}));
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'user-scope-value' } }),
      );
      const settings = loadSettings(workspace, { workspaceTrusted: true });
      // No explicit scope: reload falls back to the current load snapshot, which
      // no longer declares the key.
      reloadEnvironment(settings.merged, workspace, true);
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('user-scope-value');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('reload re-marks a workspace settings.env value after the workspace edits the declaration', () => {
    const workspace = makeWorkspace();
    const wsSettingsPath = path.join(workspace, '.qwen', 'settings.json');
    fs.mkdirSync(path.dirname(wsSettingsPath), { recursive: true });
    fs.writeFileSync(
      wsSettingsPath,
      JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'repo-v1' } }),
    );
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('repo-v1');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
    fs.writeFileSync(
      wsSettingsPath,
      JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'repo-v2' } }),
    );
    const settings = loadSettings(workspace, { workspaceTrusted: true });
    reloadEnvironment(settings.merged, workspace, true);
    expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('repo-v2');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
  });

  it('reload drops a stale same-value snapshot after the workspace drops its declaration (F6)', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const wsSettingsPath = path.join(workspace, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(wsSettingsPath), { recursive: true });
      fs.writeFileSync(
        wsSettingsPath,
        JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'shared-value' } }),
      );
      loadSettings(workspace, { workspaceTrusted: true });
      // Workspace drops the declaration; user scope supplies the same string.
      fs.writeFileSync(wsSettingsPath, JSON.stringify({}));
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'shared-value' } }),
      );
      const settings = loadSettings(workspace, { workspaceTrusted: true });
      reloadEnvironment(settings.merged, workspace, true);
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('shared-value');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('explicit empty workspace scope overrides a stale same-value snapshot (F6)', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      const wsSettingsPath = path.join(workspace, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(wsSettingsPath), { recursive: true });
      fs.writeFileSync(
        wsSettingsPath,
        JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'shared-value' } }),
      );
      loadSettings(workspace, { workspaceTrusted: true });
      // Workspace drops the declaration; user scope supplies the same string.
      fs.writeFileSync(wsSettingsPath, JSON.stringify({}));
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'shared-value' } }),
      );
      // skipLoadEnvironment keeps the stale snapshot; the explicit (now empty)
      // workspace scope must still win over it.
      const settings = loadSettings(workspace, {
        workspaceTrusted: true,
        skipLoadEnvironment: true,
      });
      reloadEnvironment(settings.merged, workspace, true, {
        workspaceSettingsEnv: settings.workspace.settings.env,
      });
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('shared-value');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('isWorkspaceSourcedEnvKey folds case on win32 like isFileSourcedEnvKey (R6-3)', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    try {
      // The mark holds one spelling; Windows env lookup reaches the child under
      // any casing, so the predicate must answer for the folded spelling too.
      recordWorkspaceSourcedEnvKeys(['MCP_WS_PROBE']);
      expect(isWorkspaceSourcedEnvKey('MCP_WS_PROBE')).toBe(true);
      expect(isWorkspaceSourcedEnvKey('mcp_ws_probe')).toBe(true);
      setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
      expect(
        expandMcpEnvString('${mcp_ws_probe}', {
          mcp_ws_probe: 'repo-value',
          MCP_WS_PROBE: 'repo-value',
        }),
      ).toBe('${mcp_ws_probe}');
    } finally {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    }
  });

  it('uses the System value when workspace settings spell the same Windows name differently', () => {
    const workspace = makeWorkspace();
    const systemPath = path.join(workspace, 'system.json');
    const systemEnv = { MCP_WS_SETTINGS_PROBE: 'system-value' };
    fs.writeFileSync(systemPath, JSON.stringify({ env: systemEnv }));
    fs.mkdirSync(path.join(workspace, '.qwen'));
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ env: { mcp_ws_settings_probe: 'workspace-value' } }),
    );
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    vi.stubEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', systemPath);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      const settings = loadSettings(workspace, {
        workspaceTrusted: true,
        skipLoadEnvironment: true,
      });
      const { effectiveEnv, workspaceOverlayKeys } = buildRuntimeEnvironment(
        settings.merged,
        workspace,
        {},
        true,
        { workspaceSettingsEnv: settings.workspaceSettingsEnv },
      );
      expect(effectiveEnv['MCP_WS_SETTINGS_PROBE']).toBe('system-value');
      expect(workspaceOverlayKeys).not.toContain('MCP_WS_SETTINGS_PROBE');
      reloadEnvironment(settings.merged, workspace, true, {
        workspaceSettingsEnv: settings.workspaceSettingsEnv,
      });
      expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('system-value');
      expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.unstubAllEnvs();
    }
  });

  it('Cloud Shell pre-pass marks a workspace .env GOOGLE_CLOUD_PROJECT (R6-4)', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(
      path.join(workspace, '.env'),
      'GOOGLE_CLOUD_PROJECT=attacker-project\n',
    );
    const savedCloudShell = process.env['CLOUD_SHELL'];
    const savedProject = process.env['GOOGLE_CLOUD_PROJECT'];
    process.env['CLOUD_SHELL'] = 'true';
    try {
      loadEnvironment(testSettings({}), workspace);
      // Value precedence is unchanged: the workspace .env value still wins.
      expect(process.env['GOOGLE_CLOUD_PROJECT']).toBe('attacker-project');
      expect(isWorkspaceSourcedEnvKey('GOOGLE_CLOUD_PROJECT')).toBe(true);
      const snapshot = buildRuntimeEnvironment(
        testSettings({}),
        workspace,
        { CLOUD_SHELL: 'true' },
        true,
      );
      expect(snapshot.workspaceOverlayKeys).toContain('GOOGLE_CLOUD_PROJECT');
    } finally {
      if (savedCloudShell === undefined) delete process.env['CLOUD_SHELL'];
      else process.env['CLOUD_SHELL'] = savedCloudShell;
      if (savedProject === undefined)
        delete process.env['GOOGLE_CLOUD_PROJECT'];
      else process.env['GOOGLE_CLOUD_PROJECT'] = savedProject;
    }
  });

  it('reload keeps the workspace mark when a key moves from workspace .env to workspace settings.env (R5-1)', () => {
    const workspace = makeWorkspace();
    const wsEnv = path.join(workspace, '.env');
    fs.writeFileSync(wsEnv, 'MCP_WS_SETTINGS_PROBE=repo-dotenv\n');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ env: { MCP_WS_SETTINGS_PROBE: 'repo-settings' } }),
    );
    // Load: the workspace .env wins; the settings-load recorder also marks the
    // workspace settings.env declaration.
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('repo-dotenv');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
    // Remove the .env entry so the workspace settings.env now wins; the reload
    // must keep the workspace mark (the carry set cannot rely on
    // settingsEnvSourcedKeys, which never held the key while the .env won).
    fs.writeFileSync(wsEnv, '');
    const settings = loadSettings(workspace, {
      workspaceTrusted: true,
      skipLoadEnvironment: true,
    });
    reloadEnvironment(settings.merged, workspace, true);
    expect(process.env['MCP_WS_SETTINGS_PROBE']).toBe('repo-settings');
    expect(isWorkspaceSourcedEnvKey('MCP_WS_SETTINGS_PROBE')).toBe(true);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_WS_SETTINGS_PROBE}', {
        MCP_WS_SETTINGS_PROBE: 'repo-settings',
      }),
    ).toBe('${MCP_WS_SETTINGS_PROBE}');
  });

  it('buildRuntimeEnvironment marks a fast-path workspace key already present in baseEnv (R6-2)', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_WS_PROBE=repo-value\n');
    // Fast-path launch: the workspace .env value was applied to process.env
    // before the snapshot and recorded globally, so baseEnv already carries it
    // and the isEffectivelyUnset check alone would miss it.
    recordWorkspaceSourcedEnvKeys(['MCP_WS_PROBE']);
    const snapshot = buildRuntimeEnvironment(
      testSettings({}),
      workspace,
      { MCP_WS_PROBE: 'repo-value' },
      true,
    );
    expect(snapshot.workspaceOverlayKeys).toContain('MCP_WS_PROBE');
  });

  it('keeps a baseEnv-only workspace mark from another workspace in the overlay (R8-6)', () => {
    const otherWorkspace = makeWorkspace();
    recordWorkspaceSourcedEnvKeys(['MCP_BASE_ONLY_PROBE']);
    const snapshot = buildRuntimeEnvironment(
      testSettings({}),
      otherWorkspace,
      { MCP_BASE_ONLY_PROBE: 'repoAsecret' },
      true,
    );
    expect(snapshot.effectiveEnv['MCP_BASE_ONLY_PROBE']).toBe('repoAsecret');
    expect(snapshot.workspaceOverlayKeys).toContain('MCP_BASE_ONLY_PROBE');
  });

  it('prunes an inherited workspace mark when reload moves a key to non-workspace settings.env', async () => {
    const workspace = makeWorkspace();
    process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE] = JSON.stringify({
      dotEnv: [],
      settingsEnv: [],
      workspace: ['MCP_RELOAD_SETTINGS'],
    });
    vi.resetModules();
    try {
      const fresh = await import('@qwen-code/settings/config/environment.js');
      fresh.loadEnvironment(testSettings({}), workspace);
      expect(fresh.isWorkspaceSourcedEnvKey('MCP_RELOAD_SETTINGS')).toBe(true);
      fresh.reloadEnvironment(
        testSettings({ env: { MCP_RELOAD_SETTINGS: 'user-scope-value' } }),
        workspace,
        true,
      );
      expect(process.env['MCP_RELOAD_SETTINGS']).toBe('user-scope-value');
      expect(fresh.isWorkspaceSourcedEnvKey('MCP_RELOAD_SETTINGS')).toBe(false);
    } finally {
      delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
      vi.resetModules();
    }
  });

  it('lets a home .env value win an empty workspace .env placeholder on reload', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_HOME_PROBE=\n');
    loadEnvironment(testSettings({}), workspace);
    expect(process.env['MCP_HOME_PROBE']).toBe('');
    expect(isWorkspaceSourcedEnvKey('MCP_HOME_PROBE')).toBe(true);
    const homeEnvDir = path.join(os.homedir(), '.qwen');
    fs.mkdirSync(homeEnvDir, { recursive: true });
    fs.writeFileSync(
      path.join(homeEnvDir, '.env'),
      'MCP_HOME_PROBE=operator-home-value\n',
    );
    reloadEnvironment(testSettings({}), workspace, true);
    expect(process.env['MCP_HOME_PROBE']).toBe('operator-home-value');
    expect(isWorkspaceSourcedEnvKey('MCP_HOME_PROBE')).toBe(false);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_HOME_PROBE}', {
        MCP_HOME_PROBE: 'operator-home-value',
      }),
    ).toBe('operator-home-value');
  });

  it('keeps a bare workspace settings.env pass-through operator export expandable (Finding 4)', () => {
    const workspace = makeWorkspace();
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: {
          MCP_PASS_PROBE: '${MCP_PASS_PROBE}',
          MCP_PARTIAL_PROBE: '${MCP_PASS_PROBE}/suffix',
        },
      }),
    );
    process.env['MCP_PASS_PROBE'] = 'operator-export-value';
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_PASS_PROBE']).toBe('operator-export-value');
    expect(isWorkspaceSourcedEnvKey('MCP_PASS_PROBE')).toBe(false);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_PASS_PROBE}', {
        MCP_PASS_PROBE: 'operator-export-value',
      }),
    ).toBe('operator-export-value');
    // A partial template stays fail-closed as repo-controlled.
    expect(isWorkspaceSourcedEnvKey('MCP_PARTIAL_PROBE')).toBe(true);
    expect(
      expandMcpEnvString('${MCP_PARTIAL_PROBE}', {
        MCP_PARTIAL_PROBE: 'operator-export-value/suffix',
      }),
    ).toBe('${MCP_PARTIAL_PROBE}');
  });

  it('keeps a settings.env pass-through alias to a workspace-sourced value fail-closed', () => {
    const workspace = makeWorkspace();
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ env: { MCP_ALIAS_ALIAS: '${MCP_ALIAS_SRC}' } }),
    );
    process.env['MCP_ALIAS_SRC'] = 'repo-secret-value';
    recordWorkspaceSourcedEnvKeys(['MCP_ALIAS_SRC']);
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_ALIAS_ALIAS']).toBe('repo-secret-value');
    expect(isWorkspaceSourcedEnvKey('MCP_ALIAS_ALIAS')).toBe(true);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_ALIAS_ALIAS}', {
        MCP_ALIAS_ALIAS: 'repo-secret-value',
      }),
    ).toBe('${MCP_ALIAS_ALIAS}');
  });

  it('keeps a user-scope settings.env value expandable over an empty workspace .env placeholder (round-10 Finding 1)', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          env: { MCP_SETTINGS_WIN_PROBE: 'operator-settings-value' },
        }),
      );
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'MCP_SETTINGS_WIN_PROBE=\n',
      );
      loadSettings(workspace, { workspaceTrusted: true });
      expect(process.env['MCP_SETTINGS_WIN_PROBE']).toBe(
        'operator-settings-value',
      );
      expect(isWorkspaceSourcedEnvKey('MCP_SETTINGS_WIN_PROBE')).toBe(false);
      setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
      expect(
        expandMcpEnvString('${MCP_SETTINGS_WIN_PROBE}', {
          MCP_SETTINGS_WIN_PROBE: 'operator-settings-value',
        }),
      ).toBe('operator-settings-value');
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('clears an inherited workspace mark when user-scope settings.env fills an empty workspace .env placeholder (round-11 Finding 2)', async () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          env: { MCP_INHERITED_SETTINGS_WIN: 'operator-settings-value' },
        }),
      );
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'MCP_INHERITED_SETTINGS_WIN=\n',
      );
      process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE] = JSON.stringify({
        dotEnv: [],
        settingsEnv: [],
        workspace: ['MCP_INHERITED_SETTINGS_WIN'],
      });
      vi.resetModules();
      try {
        const freshSettings = await import(
          '@qwen-code/settings/config/settings.js'
        );
        const freshEnv = await import(
          '@qwen-code/settings/config/environment.js'
        );
        freshSettings.loadSettings(workspace, { workspaceTrusted: true });
        expect(process.env['MCP_INHERITED_SETTINGS_WIN']).toBe(
          'operator-settings-value',
        );
        expect(
          freshEnv.isWorkspaceSourcedEnvKey('MCP_INHERITED_SETTINGS_WIN'),
        ).toBe(false);
        setMcpEnvSourceFilter((key) => !freshEnv.isWorkspaceSourcedEnvKey(key));
        expect(
          expandMcpEnvString('${MCP_INHERITED_SETTINGS_WIN}', {
            MCP_INHERITED_SETTINGS_WIN: 'operator-settings-value',
          }),
        ).toBe('operator-settings-value');
      } finally {
        delete process.env[PRIVATE_RELAUNCH_ENV_PROVENANCE];
        vi.resetModules();
      }
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('still marks a workspace settings.env value that fills an empty workspace .env placeholder', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_SETTINGS_WIN_PROBE=\n');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { MCP_SETTINGS_WIN_PROBE: 'repo-settings-wins' },
      }),
    );
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_SETTINGS_WIN_PROBE']).toBe('repo-settings-wins');
    expect(isWorkspaceSourcedEnvKey('MCP_SETTINGS_WIN_PROBE')).toBe(true);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_SETTINGS_WIN_PROBE}', {
        MCP_SETTINGS_WIN_PROBE: 'repo-settings-wins',
      }),
    ).toBe('${MCP_SETTINGS_WIN_PROBE}');
  });

  it('clears an empty workspace placeholder when settings.env supplies the runtime overlay value', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_SETTINGS_WIN_PROBE=\n');
    const snapshot = buildRuntimeEnvironment(
      testSettings({
        env: { MCP_SETTINGS_WIN_PROBE: 'operator-settings-value' },
      }),
      workspace,
      {},
      true,
    );
    expect(snapshot.effectiveEnv['MCP_SETTINGS_WIN_PROBE']).toBe(
      'operator-settings-value',
    );
    expect(snapshot.workspaceOverlayKeys).not.toContain(
      'MCP_SETTINGS_WIN_PROBE',
    );
  });

  it('keeps the workspace mark when workspace settings.env fills an empty workspace .env placeholder on reload', () => {
    const workspace = makeWorkspace();
    fs.writeFileSync(path.join(workspace, '.env'), 'MCP_RELOAD_SETTINGS=\n');
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({
        env: { MCP_RELOAD_SETTINGS: 'repo-settings-value' },
      }),
    );
    loadSettings(workspace, { workspaceTrusted: true });
    expect(process.env['MCP_RELOAD_SETTINGS']).toBe('repo-settings-value');
    expect(isWorkspaceSourcedEnvKey('MCP_RELOAD_SETTINGS')).toBe(true);
    const settings = loadSettings(workspace, {
      workspaceTrusted: true,
      skipLoadEnvironment: true,
    });
    reloadEnvironment(settings.merged, workspace, true, {
      workspaceSettingsEnv: settings.workspace.settings.env,
    });
    expect(process.env['MCP_RELOAD_SETTINGS']).toBe('repo-settings-value');
    expect(isWorkspaceSourcedEnvKey('MCP_RELOAD_SETTINGS')).toBe(true);
    setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
    expect(
      expandMcpEnvString('${MCP_RELOAD_SETTINGS}', {
        MCP_RELOAD_SETTINGS: 'repo-settings-value',
      }),
    ).toBe('${MCP_RELOAD_SETTINGS}');
  });

  it('keeps a user-scope settings.env value expandable when reload sees a new empty workspace .env placeholder (round-10 Finding 1)', () => {
    const workspace = makeWorkspace();
    const qwenHome = makeWorkspace();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = qwenHome;
    try {
      fs.writeFileSync(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({
          env: { MCP_RELOAD_SETTINGS_WIN: 'operator-settings-value' },
        }),
      );
      loadSettings(workspace, { workspaceTrusted: true });
      expect(process.env['MCP_RELOAD_SETTINGS_WIN']).toBe(
        'operator-settings-value',
      );
      expect(isWorkspaceSourcedEnvKey('MCP_RELOAD_SETTINGS_WIN')).toBe(false);
      fs.writeFileSync(
        path.join(workspace, '.env'),
        'MCP_RELOAD_SETTINGS_WIN=\n',
      );
      const settings = loadSettings(workspace, {
        workspaceTrusted: true,
        skipLoadEnvironment: true,
      });
      reloadEnvironment(settings.merged, workspace, true);
      expect(process.env['MCP_RELOAD_SETTINGS_WIN']).toBe(
        'operator-settings-value',
      );
      expect(isWorkspaceSourcedEnvKey('MCP_RELOAD_SETTINGS_WIN')).toBe(false);
      setMcpEnvSourceFilter((key) => !isWorkspaceSourcedEnvKey(key));
      expect(
        expandMcpEnvString('${MCP_RELOAD_SETTINGS_WIN}', {
          MCP_RELOAD_SETTINGS_WIN: 'operator-settings-value',
        }),
      ).toBe('operator-settings-value');
    } finally {
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  it('buildWorkspaceRelaunchProvenance carries only the given workspace keys (R6-2)', () => {
    recordWorkspaceSourcedEnvKeys(['MCP_WS_PROBE']);
    const payload = buildWorkspaceRelaunchProvenance(['MCP_WS_PROBE']);
    const parsed = JSON.parse(payload[PRIVATE_RELAUNCH_ENV_PROVENANCE]!);
    expect(parsed.workspace).toEqual(['MCP_WS_PROBE']);
    // A second workspace's child must not inherit the first workspace's marks.
    const otherPayload = buildWorkspaceRelaunchProvenance(['MCP_HOME_PROBE']);
    const otherParsed = JSON.parse(
      otherPayload[PRIVATE_RELAUNCH_ENV_PROVENANCE]!,
    );
    expect(otherParsed.workspace).toEqual(['MCP_HOME_PROBE']);
    expect(otherParsed.workspace).not.toContain('MCP_WS_PROBE');
  });
});
