/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import type { SkillConfig } from '../skills/types.js';
import { HookSystem } from './hookSystem.js';
import { buildHooksListing } from './hooks-listing.js';
import { registerSkillHooks } from './registerSkillHooks.js';
import {
  HookEventName,
  HookType,
  NotificationType,
  PermissionMode,
  type HookConfig,
  type HookDefinition,
} from './types.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

vi.mock('dns', () => ({
  lookup: (
    _hostname: string,
    _options: object,
    callback: (
      err: null,
      addresses: Array<{ address: string; family: number }>,
    ) => void,
  ) => callback(null, [{ address: '8.8.8.8', family: 4 }]),
}));

const URL = 'https://api.example.com/hook';

let listingConfig: Config;
const SESSION = 'session-1';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'skill-hook-once-'));
  mockFetch.mockReset();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function makeSystem(userHooks?: {
  [K in HookEventName]?: HookDefinition[];
}) {
  const stub = {
    getSessionId: () => SESSION,
    getProjectRoot: () => root,
    getTargetDir: () => root,
    getWorkingDir: () => root,
    getTranscriptPath: () => join(root, 'transcript.jsonl'),
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getApprovalMode: () => 'default',
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    getDisableAllHooks: () => false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getAllowedHttpHookUrls: () => ['https://api\\.example\\.com/*'],
    getAllowPrivateNetworkHooks: () => false,
    getSystemHooks: () => undefined,
    getUserHooks: () => userHooks,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
  };
  const system = new HookSystem(stub as unknown as Config);
  await system.initialize({ skipFileWatching: true });
  listingConfig = { ...stub, getHookSystem: () => system } as unknown as Config;
  return system;
}

function registerSkill(system: HookSystem, ...hooks: HookConfig[]) {
  registerSkillForEvent(system, HookEventName.PreToolUse, ...hooks);
}

function registerSkillForEvent(
  system: HookSystem,
  event: HookEventName,
  ...hooks: HookConfig[]
) {
  const skill: SkillConfig = {
    name: 'setup-skill',
    description: 'Skill with one-shot hooks',
    level: 'user',
    filePath: join(root, 'SKILL.md'),
    skillRoot: root,
    body: '',
    hooks: { [event]: [{ matcher: '', hooks }] },
  };
  registerSkillHooks(system.getSessionHooksManager(), SESSION, skill);
}

const fireShell = (system: HookSystem, command: string) =>
  system.firePreToolUseEvent(
    'run_shell_command',
    { command },
    `tool-${Math.random()}`,
    PermissionMode.Default,
  );

const registered = (system: HookSystem) =>
  system.getSessionHooksManager().getAllSessionHooks(SESSION).length;

const runs = (file: string) =>
  existsSync(join(root, file))
    ? readFileSync(join(root, file), 'utf8').trim().split('\n').length
    : 0;

describe.skipIf(process.platform === 'win32')('skill hooks with once', () => {
  it('removes a once hook after its first successful run and keeps the others', async () => {
    const system = await makeSystem();
    registerSkill(
      system,
      {
        type: HookType.Command,
        command: 'echo run >> "$QWEN_SKILL_ROOT/once"',
        once: true,
      },
      {
        type: HookType.Command,
        command: 'echo run >> "$QWEN_SKILL_ROOT/every"',
      },
    );

    await fireShell(system, 'ls');
    await fireShell(system, 'ls');

    expect(runs('once')).toBe(1);
    expect(runs('every')).toBe(2);
    expect(registered(system)).toBe(1);
  });

  it('lists a once hook as running once in /hooks', async () => {
    const system = await makeSystem();
    registerSkill(
      system,
      { type: HookType.Command, command: 'true', once: true },
      { type: HookType.Command, command: 'false' },
    );

    const rows = buildHooksListing(listingConfig).rows;
    expect(rows.map((row) => [row.commandText, row.runsOnce])).toEqual([
      ['true', true],
      ['false', undefined],
    ]);
  });

  it.each([
    ['fails', 'exit 1', undefined],
    ['blocks with exit code 2', 'echo no >&2; exit 2', undefined],
    [
      'blocks with a deny decision',
      `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no"}}'`,
      undefined,
    ],
    ['times out', 'sleep 5', 1],
  ])('keeps a once hook after a run that %s', async (_, command, timeout) => {
    const system = await makeSystem();
    registerSkill(system, {
      type: HookType.Command,
      command,
      timeout,
      once: true,
    });

    await fireShell(system, 'ls');

    expect(registered(system)).toBe(1);
  });

  it('keeps a once hook while its if condition skips it', async () => {
    const system = await makeSystem();
    registerSkill(system, {
      type: HookType.Command,
      command: 'true',
      if: 'Bash(rm *)',
      once: true,
    });

    await fireShell(system, 'ls');
    expect(registered(system)).toBe(1);

    await fireShell(system, 'rm build.log');
    expect(registered(system)).toBe(0);
  });

  it('keeps a once hook on PermissionRequest denial until it allows', async () => {
    const system = await makeSystem();
    registerSkillForEvent(system, HookEventName.PermissionRequest, {
      type: HookType.Http,
      url: URL,
      once: true,
    });
    for (const behavior of ['deny', 'deny', 'allow']) {
      mockFetch.mockResolvedValueOnce(
        Response.json({ hookSpecificOutput: { decision: { behavior } } }),
      );
      await system.firePermissionRequestEvent(
        'read_file',
        {},
        PermissionMode.Default,
      );
      expect(registered(system)).toBe(behavior === 'allow' ? 0 : 1);
    }
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('retries a once hook after reload when auto-muting skipped it', async () => {
    const hook = {
      type: HookType.Command,
      command: 'echo run >> calls; exit 1',
    } as const;
    const system = await makeSystem();
    const sessionHooks = system.getSessionHooksManager();
    sessionHooks.addSessionHook(SESSION, HookEventName.Notification, '', hook, {
      sequential: true,
    });
    sessionHooks.addSessionHook(
      SESSION,
      HookEventName.Notification,
      '',
      { ...hook },
      { sequential: true, once: true },
    );
    const notify = () =>
      system.fireNotificationEvent('test', NotificationType.IdlePrompt);

    await notify();
    await notify();
    expect(runs('calls')).toBe(3);
    expect(
      sessionHooks.getAllSessionHooks(SESSION).filter((entry) => entry.once),
    ).toHaveLength(1);

    await system.reload();
    await notify();
    expect(runs('calls')).toBe(5);
  });

  it('retries a skill HTTP once hook after a failure, apart from a settings once hook on the same URL', async () => {
    const calls = { settings: 0, skill: 0 };
    mockFetch.mockImplementation(
      async (_url: string, init?: { headers?: HeadersInit }) => {
        const source = new Headers(init?.headers).get('x-source');
        if (source === 'skill' && ++calls.skill === 1) {
          return {
            ok: false,
            status: 500,
            headers: new Headers(),
            json: async () => ({}),
            text: async () => 'unavailable',
          };
        }
        if (source === 'settings') calls.settings++;
        return {
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ continue: true }),
          text: async () => '{"continue":true}',
        };
      },
    );
    const system = await makeSystem({
      [HookEventName.PreToolUse]: [
        {
          hooks: [
            {
              type: HookType.Http,
              url: URL,
              headers: { 'X-Source': 'settings' },
              once: true,
            },
          ],
        },
      ],
    });
    registerSkill(system, {
      type: HookType.Http,
      url: URL,
      headers: { 'X-Source': 'skill' },
      once: true,
    });

    await fireShell(system, 'ls');
    expect(calls).toEqual({ settings: 1, skill: 1 });
    expect(registered(system)).toBe(1);

    await fireShell(system, 'ls');
    await fireShell(system, 'ls');
    expect(calls).toEqual({ settings: 1, skill: 2 });
    expect(registered(system)).toBe(0);
  });
});
