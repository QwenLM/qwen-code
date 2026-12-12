/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import { loadedProjectHooksHash, reloadHooks } from './hooks-reload.js';
import {
  applyProjectHooksApproval,
  getProjectHooksForApproval,
} from '../config/hook-approvals.js';

vi.mock('../config/hook-approvals.js', () => ({
  applyProjectHooksApproval: vi.fn(() => undefined),
  getProjectHooksForApproval: vi.fn(() => undefined),
  hashProjectHooks: (subject: unknown) => `hash:${JSON.stringify(subject)}`,
}));

let root: string;
let otherRoot: string;

function makeConfig(projectRoot: string, gated = false) {
  const reload = vi.fn(async () => {});
  const config = {
    storage: { getProjectRoot: () => projectRoot },
    setHooksFromSettings: vi.fn(),
    getProjectHooksApprovalSubject: () => ({ hooks: {} }),
    isProjectHooksApprovalGated: () => gated,
    getBareMode: () => false,
    isSafeMode: () => false,
    getTopTierMcpServers: () => undefined,
    getHookSystem: () => ({ reload }),
  };
  return { config: config as unknown as Config, reload };
}

function makeSettings(overrides: { failUserWorkspace?: boolean } = {}) {
  return {
    reloadScopesFromDiskAtomically: vi.fn((scopes: readonly string[]) =>
      overrides.failUserWorkspace && scopes.includes('User') ? false : true,
    ),
    merged: { hooks: { PreToolUse: [] } },
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  } as unknown as LoadedSettings;
}

beforeEach(() => {
  vi.clearAllMocks();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-reload-root-'));
  otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-reload-other-'));
});

describe('reloadHooks', () => {
  it('reloads every live config bound to the workspace root', async () => {
    const bootstrap = makeConfig(root);
    const session = makeConfig(root);
    const stranger = makeConfig(otherRoot);
    const settings = makeSettings();
    const result = await reloadHooks(
      settings,
      bootstrap.config,
      new Map([
        ['s1', { getConfig: () => session.config }],
        ['s2', { getConfig: () => stranger.config }],
      ]),
      root,
    );
    expect(result).toEqual({ reloaded: true });
    expect(bootstrap.config.setHooksFromSettings).toHaveBeenCalledTimes(1);
    expect(session.config.setHooksFromSettings).toHaveBeenCalledTimes(1);
    expect(stranger.config.setHooksFromSettings).not.toHaveBeenCalled();
    expect(bootstrap.reload).toHaveBeenCalledTimes(1);
    expect(session.reload).toHaveBeenCalledTimes(1);
    expect(stranger.reload).not.toHaveBeenCalled();
    // user+workspace atomically, system scopes separately.
    expect(settings.reloadScopesFromDiskAtomically).toHaveBeenCalledTimes(2);
  });

  it('scopes by the admission root, not a session/cd subdirectory', async () => {
    const moved = makeConfig(root);
    // The session moved into a subdirectory: storage still names the root.
    const settings = makeSettings();
    await reloadHooks(
      settings,
      makeConfig(otherRoot).config,
      new Map([['s1', { getConfig: () => moved.config }]]),
      root,
    );
    expect(moved.config.setHooksFromSettings).toHaveBeenCalledTimes(1);
  });

  it('supersedes the startup hash only after a replacement succeeds and stores the fresh hash', async () => {
    const { config } = makeConfig(root, true);
    const startupHash = loadedProjectHooksHash(config);
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'new' }] }] };
    const fresh = {
      root,
      hooks,
      resolved: hooks,
      env: { files: {}, settings: { TOKEN: 'v2' } },
    };
    vi.mocked(getProjectHooksForApproval).mockReturnValueOnce(fresh);
    vi.mocked(config.setHooksFromSettings).mockImplementationOnce(() => {
      throw new Error('swap failed');
    });
    await expect(
      reloadHooks(makeSettings(), config, new Map(), root),
    ).rejects.toThrow('swap failed');
    expect(loadedProjectHooksHash(config)).toBe(startupHash);
    vi.mocked(getProjectHooksForApproval).mockReturnValueOnce(fresh);
    await reloadHooks(makeSettings(), config, new Map(), root);
    expect(loadedProjectHooksHash(config)).toBe(
      `hash:${JSON.stringify(fresh)}`,
    );
    expect(loadedProjectHooksHash(config)).not.toBe(startupHash);
    await reloadHooks(makeSettings(), config, new Map(), root);
    expect(loadedProjectHooksHash(config)).toBeUndefined();
  });

  it('re-derives the project-hooks approval gate for gated configs', async () => {
    const gated = makeConfig(root, true);
    const settings = makeSettings();
    const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'new' }] }] };
    const fresh = {
      root,
      hooks,
      resolved: hooks,
      env: { files: {}, settings: null },
    };
    vi.mocked(getProjectHooksForApproval).mockReturnValueOnce(fresh);
    await reloadHooks(settings, gated.config, new Map(), root);
    expect(getProjectHooksForApproval).toHaveBeenCalledWith(settings);
    expect(applyProjectHooksApproval).toHaveBeenCalledWith(gated.config, fresh);
    expect(gated.reload).toHaveBeenCalled();
  });

  it('applies user edits but reports incomplete reload when system refresh fails', async () => {
    const bootstrap = makeConfig(root);
    const settings = makeSettings();
    vi.mocked(settings.reloadScopesFromDiskAtomically)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    await expect(
      reloadHooks(settings, bootstrap.config, new Map(), root),
    ).resolves.toEqual({ reloaded: false });
    expect(bootstrap.reload).toHaveBeenCalledOnce();
  });

  it('does not reload settings on disk when no live config matches', async () => {
    const bootstrap = makeConfig(otherRoot);
    const settings = makeSettings();
    await expect(
      reloadHooks(settings, bootstrap.config, new Map(), root),
    ).resolves.toEqual({ reloaded: false });
    expect(settings.reloadScopesFromDiskAtomically).not.toHaveBeenCalled();
    expect(bootstrap.reload).not.toHaveBeenCalled();
  });

  it('skips configs without a HookSystem, clones hook maps, and isolates per-config reload failures', async () => {
    const first = makeConfig(root);
    const second = makeConfig(root);
    const headless = makeConfig(root);
    headless.config.getHookSystem = () => undefined;
    first.reload.mockRejectedValueOnce(new Error('reload boom'));
    const projectHooks = {
      PreToolUse: [{ hooks: [{ type: 'command', command: 'echo x' }] }],
    };
    const settings = {
      ...makeSettings(),
      getProjectHooks: () => projectHooks,
    } as unknown as LoadedSettings;
    vi.mocked(first.config.setHooksFromSettings).mockImplementation((arg) => {
      const list = (arg.projectHooks as typeof projectHooks)?.PreToolUse;
      if (list) Object.assign(list[0]!.hooks[0]!, { mutated: true });
    });

    await expect(
      reloadHooks(
        settings,
        first.config,
        new Map([
          ['s2', { getConfig: () => second.config }],
          ['ro', { getConfig: () => headless.config }],
        ]),
        root,
      ),
    ).resolves.toEqual({ reloaded: false });
    expect(second.reload).toHaveBeenCalledOnce();
    expect(headless.config.setHooksFromSettings).not.toHaveBeenCalled();
    expect(projectHooks.PreToolUse[0]!.hooks[0]).not.toHaveProperty('mutated');
  });

  it('still updates bootstrapConfig and its approval hash when disableAllHooks left it without a HookSystem', async () => {
    const bootstrap = makeConfig(root, true);
    bootstrap.config.getHookSystem = () => undefined;
    const settings = makeSettings();
    const result = await reloadHooks(
      settings,
      bootstrap.config,
      new Map(),
      root,
    );
    expect(result).toEqual({ reloaded: true });
    expect(settings.reloadScopesFromDiskAtomically).toHaveBeenCalledTimes(2);
    expect(bootstrap.config.setHooksFromSettings).toHaveBeenCalledTimes(1);
    expect(loadedProjectHooksHash(bootstrap.config)).toBeUndefined();
  });

  it('throws when the user/workspace settings cannot be re-read', async () => {
    const bootstrap = makeConfig(root);
    const settings = makeSettings({ failUserWorkspace: true });
    await expect(
      reloadHooks(settings, bootstrap.config, new Map(), root),
    ).rejects.toThrow(/previous hooks are still active/);
    expect(bootstrap.config.setHooksFromSettings).not.toHaveBeenCalled();
    expect(bootstrap.reload).not.toHaveBeenCalled();
  });
});
