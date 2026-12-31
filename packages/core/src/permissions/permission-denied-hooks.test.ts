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
import { HookSystem } from '../hooks/hookSystem.js';
import {
  HookEventName,
  HookType,
  type CommandHookConfig,
  type HookConfig,
} from '../hooks/types.js';
import type { AutoModeDecision, AutoModeOutcome } from './autoMode.js';
import {
  PERMISSION_DENIED_RETRY_NOTE,
  runPermissionDeniedHooks,
} from './permission-denied-hooks.js';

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

const prints = (output: object): CommandHookConfig => ({
  type: HookType.Command,
  command: `printf '%s' '${JSON.stringify(output)}'`,
});
const RETRY = prints({
  hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: true },
});
const NO_RETRY = prints({
  hookSpecificOutput: { hookEventName: 'PermissionDenied', retry: false },
});

const DECISION: AutoModeDecision = {
  via: 'classifier',
  shouldBlock: true,
  reason: 'policy',
  unavailable: false,
  stage: 'fast',
  durationMs: 1,
};
const BLOCKED: AutoModeOutcome = {
  kind: 'blocked',
  errorMessage: 'Blocked by auto mode.',
  reason: 'classifier_blocked',
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'permission-denied-hooks-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(
  hooks: HookConfig[],
  outcome: AutoModeOutcome = BLOCKED,
): Promise<AutoModeOutcome> {
  const config = {
    getSessionId: () => 'session-1',
    getProjectRoot: () => root,
    getTargetDir: () => root,
    getWorkingDir: () => root,
    getTranscriptPath: () => join(root, 'transcript.jsonl'),
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getApprovalMode: () => 'auto',
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    getDisableAllHooks: () => false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getAllowedHttpHookUrls: () => ['https://api\\.example\\.com/*'],
    getAllowPrivateNetworkHooks: () => false,
    getSystemHooks: () => undefined,
    getUserHooks: () => ({
      [HookEventName.PermissionDenied]: [{ matcher: '', hooks }],
    }),
    getProjectHooks: () => undefined,
    getExtensions: () => [],
    getUsageStatisticsEnabled: () => false,
  } as unknown as Config;
  const system = new HookSystem(config);
  await system.initialize({ skipFileWatching: true });
  return runPermissionDeniedHooks(config, DECISION, outcome, 'call-1', (r) =>
    system.firePermissionDeniedEvent('write_file', {}, 'call-1', r),
  );
}

const withNote = `${BLOCKED.errorMessage}\n${PERMISSION_DENIED_RETRY_NOTE}`;

describe.skipIf(process.platform === 'win32')('PermissionDenied retry', () => {
  it('adds the retry note when a hook returns retry: true', async () => {
    await expect(run([RETRY])).resolves.toEqual({
      ...BLOCKED,
      errorMessage: withNote,
    });
  });

  it.each([
    ['before', [RETRY, NO_RETRY]],
    ['after', [NO_RETRY, RETRY]],
  ])('keeps a retry from a hook %s one without it', async (_, hooks) => {
    const outcome = await run(hooks);
    expect(outcome.kind === 'blocked' && outcome.errorMessage).toBe(withNote);
  });

  it('carries retry from an HTTP hook', async () => {
    mockFetch.mockResolvedValueOnce(
      Response.json({ hookSpecificOutput: { retry: true } }),
    );
    const outcome = await run([
      { type: HookType.Http, url: 'https://api.example.com/hook' },
    ]);
    expect(outcome.kind === 'blocked' && outcome.errorMessage).toBe(withNote);
  });

  it.each([
    ['retry: false', NO_RETRY],
    ['plain output', prints({ systemMessage: 'logged' })],
    ['a failing hook', { type: HookType.Command, command: 'exit 2' }],
  ] as Array<[string, HookConfig]>)(
    'leaves the denial unchanged for %s',
    async (_, hook) => {
      await expect(run([hook])).resolves.toBe(BLOCKED);
    },
  );

  it('ignores retry when the denial falls back to a manual dialog', async () => {
    const fallback: AutoModeOutcome = {
      kind: 'fallback',
      reason: 'consecutive_block',
    };
    await expect(run([RETRY], fallback)).resolves.toBe(fallback);
  });

  it('does not append the retry note when denial guidance says stop and wait', async () => {
    const stopAndWait: AutoModeOutcome = {
      ...BLOCKED,
      denialRecovery: {
        category: 'scope_or_authorization_block',
        nextAction: 'stop_and_wait_for_user',
        reason: 'classifier_blocked',
        allowExactRetry: false,
        repeatedBlock: true,
        guidance:
          'Denial category: scope_or_authorization_block (repeated block: 2 consecutive denials)',
      },
    };
    await expect(run([RETRY], stopAndWait)).resolves.toBe(stopAndWait);
  });

  it('keeps the retry note when denial guidance allows an exact manual retry', async () => {
    const retryExact: AutoModeOutcome = {
      ...BLOCKED,
      denialRecovery: {
        category: 'scope_or_authorization_block',
        nextAction: 'retry_exact_for_manual_approval',
        reason: 'classifier_blocked',
        allowExactRetry: true,
        repeatedBlock: false,
        guidance: 'Next action: retry_exact_for_manual_approval',
      },
    };
    await expect(run([RETRY], retryExact)).resolves.toEqual({
      ...retryExact,
      errorMessage: `${retryExact.errorMessage}\n${PERMISSION_DENIED_RETRY_NOTE}`,
    });
  });

  it('keeps the denial when the hook system throws', async () => {
    const config = { getDisableAllHooks: () => false } as unknown as Config;
    const outcome = await runPermissionDeniedHooks(
      config,
      DECISION,
      BLOCKED,
      'call-1',
      () => Promise.reject(new Error('boom')),
    );
    expect(outcome).toBe(BLOCKED);
  });
});
