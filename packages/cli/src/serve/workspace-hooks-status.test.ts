/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ServeWorkspaceHooksStatus } from '@qwen-code/acp-bridge/status';
import { loadSettings } from '../config/settings.js';
import { computeHookKey } from './hooks-management-contract.js';
import { enrichWorkspaceHooksStatus } from './workspace-hooks-status.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

let home: string;
let workspace: string;
let prevHome: string | undefined;

const command = { type: 'command', command: 'echo hi', name: 'hi' };
const brokenCommand = {
  type: 'command',
  command: '/nonexistent/hook-bin',
  commandText: '/nonexistent/hook-bin',
};
const key = computeHookKey('PreToolUse', 'Bash', command);
const brokenKey = computeHookKey('PreToolUse', 'Bash', brokenCommand);

function baseStatus(): ServeWorkspaceHooksStatus {
  return {
    v: 1,
    workspaceCwd: workspace,
    initialized: true,
    disabled: false,
    hooks: [
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        matcher: 'Bash',
        source: 'project',
        enabled: true,
        config: command,
      },
      {
        kind: 'hook',
        eventName: 'PreToolUse',
        matcher: 'Bash',
        source: 'project',
        enabled: true,
        config: brokenCommand,
      },
    ],
    events: {},
  };
}

function load() {
  return loadSettings(workspace, {
    skipLoadEnvironment: true,
    workspaceTrusted: true,
  });
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-enrich-home-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-enrich-ws-'));
  prevHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = home;
  mockedHome.dir = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevHome;
  mockedHome.dir = '';
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('enrichWorkspaceHooksStatus', () => {
  it('attaches hookKey and health, and counts broken entries', () => {
    const enriched = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(enriched.hooks[0].hookKey).toBe(key);
    expect(enriched.hooks[0].health).toEqual({ status: 'ok' });
    expect(enriched.hooks[1].hookKey).toBe(brokenKey);
    expect(enriched.hooks[1].health?.status).toBe('broken');
    expect(enriched.brokenCount).toBe(1);
    expect(enriched.allHooksDisabled).toBe(false);
    expect(enriched.disabledHookKeys).toEqual([]);
  });

  it('prefers the child-supplied hookKey over a wire-only computation', () => {
    // The wire redacts exec-form args, so a wire-only key would miss them;
    // the child computes the key from its registry config instead.
    const childKey = computeHookKey('PreToolUse', 'Bash', {
      type: 'command',
      command: '/bin/echo',
      args: ['resolved-secret'],
    });
    const status = baseStatus();
    status.hooks[0] = {
      ...status.hooks[0],
      hookKey: childKey,
      config: {
        type: 'command',
        command: '/bin/echo',
        commandText: '/bin/echo ${TOKEN}',
      },
    };
    const enriched = enrichWorkspaceHooksStatus(status, load());
    expect(enriched.hooks[0].hookKey).toBe(childKey);
    expect(enriched.hooks[0].hookKey).not.toBe(
      computeHookKey('PreToolUse', 'Bash', status.hooks[0].config),
    );
  });

  it('overlays persisted disable state onto enabled entries', () => {
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { disabled: [key] } }),
    );
    const enriched = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(enriched.disabledHookKeys).toEqual([key]);
    expect(enriched.hooks[0].enabled).toBe(false);
    expect(enriched.hooks[0].disabledReason).toBe('disabled_by_key');
    expect(enriched.hooks[1].enabled).toBe(true);
  });

  it('unions disabled keys across user and workspace scopes, deduplicated', () => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['u1', 'shared'] } }),
    );
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ hooks: { disabled: ['shared', 'w1'] } }),
    );
    const enriched = enrichWorkspaceHooksStatus(baseStatus(), load());
    expect(enriched.disabledHookKeys).toEqual(['u1', 'shared', 'w1']);
  });

  it('reports the effective disableAllHooks and its supplying scope', () => {
    fs.writeFileSync(
      path.join(home, 'settings.json'),
      JSON.stringify({ disableAllHooks: true }),
    );
    expect(enrichWorkspaceHooksStatus(baseStatus(), load())).toMatchObject({
      allHooksDisabled: true,
      allHooksDisabledScope: 'user',
    });
    fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(workspace, '.qwen', 'settings.json'),
      JSON.stringify({ disableAllHooks: false }),
    );
    expect(enrichWorkspaceHooksStatus(baseStatus(), load())).toMatchObject({
      allHooksDisabled: false,
      allHooksDisabledScope: 'workspace',
    });
  });

  it('keeps the approval fields and idle placeholder shape intact', () => {
    const idle: ServeWorkspaceHooksStatus = {
      v: 1,
      workspaceCwd: workspace,
      initialized: false,
      disabled: false,
      hooks: [],
      events: {},
      pendingApproval: true,
      pendingApprovalHash: 'h',
      pendingApprovalHooks: ['line'],
    };
    const enriched = enrichWorkspaceHooksStatus(idle, load());
    expect(enriched.pendingApproval).toBe(true);
    expect(enriched.pendingApprovalHash).toBe('h');
    expect(enriched.hooks).toEqual([]);
    expect(enriched.brokenCount).toBe(0);
  });
});
