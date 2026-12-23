/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HOOK_PUBLIC_PROJECTION,
  type ServeHookHealthStatus,
  type ServeWorkspaceHooksStatus,
} from '@qwen-code/acp-bridge/status';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { computeHookKey } from './hooks-management-contract.js';
import { enrichWorkspaceHooksStatus } from './workspace-hooks-status.js';

const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

const config = {
  type: 'command',
  command: 'bash ./gone.sh',
  name: 'native-broken',
} as const;
const key = computeHookKey('PreToolUse', 'Bash', config);
let home: string;
let workspace: string;
let previousHome: string | undefined;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-health-home-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-health-ws-'));
  previousHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = home;
  mockedHome.dir = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = previousHome;
  mockedHome.dir = '';
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

function health(
  hook: ServeHookHealthStatus | undefined,
  definitions: Array<typeof config> = [config],
): ServeWorkspaceHooksStatus {
  fs.writeFileSync(
    path.join(home, 'settings.json'),
    JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: definitions }] },
    }),
  );
  return {
    v: 1,
    workspaceCwd: workspace,
    initialized: true,
    disabled: false,
    hooks: definitions.map((definition) => ({
      kind: 'hook',
      eventName: 'PreToolUse',
      matcher: 'Bash',
      source: 'user',
      enabled: true,
      publicProjection: HOOK_PUBLIC_PROJECTION,
      config: definition,
      hookKey: key,
      ...(hook ? { health: hook } : {}),
    })),
    events: {},
  };
}

function enrich(status: ServeWorkspaceHooksStatus): ServeWorkspaceHooksStatus {
  return enrichWorkspaceHooksStatus(
    status,
    loadSettings(workspace, {
      skipLoadEnvironment: true,
      workspaceTrusted: true,
    }),
  );
}

describe('workspace hook health supplementation', () => {
  it('upgrades a child ok verdict from a matched script path', () => {
    const result = enrich(health({ status: 'ok' }, [config]));
    expect(result.hooks[0]?.health?.code).toBe('missing_script');
    expect(result.hooks[0]?.health?.message).toContain('gone.sh');
    expect(result.brokenCount).toBe(1);
  });

  it('preserves a more severe child diagnosis', () => {
    const child = {
      status: 'broken',
      code: 'missing_executable',
      message: 'child-reported executable failure',
    } as const;
    const result = enrich(health(child, [config]));
    expect(result.hooks[0]?.health).toEqual(child);
    expect(result.brokenCount).toBe(1);
  });

  it('does not upgrade an ok verdict for an ambiguous key', () => {
    const result = enrich(health({ status: 'ok' }, [config, config]));
    expect(result.hooks).toHaveLength(2);
    expect(result.hooks.every((entry) => entry.ambiguous)).toBe(true);
    expect(result.hooks.every((entry) => entry.health?.status === 'ok')).toBe(
      true,
    );
  });
});
