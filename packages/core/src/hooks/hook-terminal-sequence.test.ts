/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { HookSystem } from './hookSystem.js';
import { setHookTerminalSequenceSink } from './hook-terminal-sequence.js';
import {
  HookEventName,
  HookType,
  NotificationType,
  type CommandHookConfig,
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

const TITLE = '\x1b]0;done\x07';
const BELL = '\x07';

// JSON.stringify writes the control characters as \u escapes.
const emits = (sequence: string): CommandHookConfig => ({
  type: HookType.Command,
  command: `printf '%s' '${JSON.stringify({ terminalSequence: sequence })}'`,
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hook-terminal-sequence-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function makeSystem(hooks: { [K in HookEventName]?: HookDefinition[] }) {
  const config = {
    getSessionId: () => 'session-1',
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
    getUserHooks: () => hooks,
    getProjectHooks: () => undefined,
    getExtensions: () => [],
    getUsageStatisticsEnabled: () => false,
  } as unknown as Config;
  const system = new HookSystem(config);
  await system.initialize({ skipFileWatching: true });
  return { config, system };
}

const on = (...hooks: HookConfig[]): HookDefinition[] => [
  { matcher: '', hooks },
];

describe.skipIf(process.platform === 'win32')('hook terminalSequence', () => {
  it('emits each hook output of a Stop event separately', async () => {
    const { config, system } = await makeSystem({
      [HookEventName.Stop]: on(emits(TITLE), emits(BELL)),
    });
    const sink = vi.fn();
    setHookTerminalSequenceSink(config, sink);

    await system.fireStopEvent();

    expect(sink.mock.calls.map(([sequence]) => sequence).sort()).toEqual(
      [TITLE, BELL].sort(),
    );
  });

  // StopFailure command hooks run detached and their stdout is not read, so
  // only an HTTP hook can return output there.
  it('emits for StopFailure, whose other output is discarded', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ terminalSequence: BELL }));
    const { config, system } = await makeSystem({
      [HookEventName.StopFailure]: on({
        type: HookType.Http,
        url: 'https://api.example.com/hook',
      }),
    });
    const sink = vi.fn();
    setHookTerminalSequenceSink(config, sink);

    const result = await system.fireStopFailureEvent('rate_limit');

    expect(result.finalOutput).toBeUndefined();
    expect(sink).toHaveBeenCalledExactlyOnceWith(BELL);
  });

  it('emits a Notification hook sequence once', async () => {
    const { config, system } = await makeSystem({
      [HookEventName.Notification]: on(emits(BELL)),
    });
    const sink = vi.fn();
    setHookTerminalSequenceSink(config, sink);

    await system.fireNotificationEvent('waiting', NotificationType.IdlePrompt);

    expect(sink).toHaveBeenCalledExactlyOnceWith(BELL);
  });

  it('does not emit for an async hook', async () => {
    const { config, system } = await makeSystem({
      [HookEventName.Stop]: on({ ...emits(BELL), async: true }),
    });
    const sink = vi.fn();
    setHookTerminalSequenceSink(config, sink);

    await system.fireStopEvent();

    expect(sink).not.toHaveBeenCalled();
  });

  it('drops sequences without a sink or after the sink is removed', async () => {
    const { config, system } = await makeSystem({
      [HookEventName.Stop]: on(emits(BELL)),
    });
    await expect(system.fireStopEvent()).resolves.toMatchObject({
      success: true,
    });

    const sink = vi.fn();
    const remove = setHookTerminalSequenceSink(config, sink);
    remove();
    await system.fireStopEvent();

    expect(sink).not.toHaveBeenCalled();
  });

  it('keeps the event result when the sink throws', async () => {
    const { config, system } = await makeSystem({
      [HookEventName.Stop]: on(emits(BELL)),
    });
    setHookTerminalSequenceSink(config, () => {
      throw new Error('closed');
    });

    const result = await system.fireStopEvent();

    expect(result.success).toBe(true);
    expect(result.finalOutput?.terminalSequence).toBe(BELL);
  });
});
