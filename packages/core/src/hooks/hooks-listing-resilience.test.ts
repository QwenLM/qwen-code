/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync) };
});
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildHooksListing, type HooksListingConfig } from './hooks-listing.js';
import {
  getCircuitBreakerKey,
  HookCircuitBreaker,
} from './hook-circuit-breaker.js';
import { computeHookKey } from './hook-key.js';
import type { HookRegistryEntry } from './hookRegistry.js';
import { SessionHooksManager } from './sessionHooksManager.js';
import type { HookSystem } from './hookSystem.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  type CommandHookConfig,
} from './types.js';

const SESSION_ID = 'session-1';

let root: string | undefined;
function tmpRoot(): string {
  root ??= mkdtempSync(join(tmpdir(), 'hooks-listing-resilience-'));
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  if (root) {
    rmSync(root, { recursive: true, force: true });
    root = undefined;
  }
});

const hook: CommandHookConfig = {
  type: HookType.Command,
  command: 'echo ok',
  name: 'listed',
};

function entry(overrides: Partial<HookRegistryEntry> = {}): HookRegistryEntry {
  return {
    config: hook,
    source: HooksConfigSource.User,
    eventName: HookEventName.PreToolUse,
    enabled: true,
    ...overrides,
  };
}

function makeConfig(options: {
  entries?: HookRegistryEntry[];
  session?: SessionHooksManager;
  breaker?: HookCircuitBreaker;
  disableAll?: boolean;
  noSystem?: boolean;
  includeHealth?: (config: CommandHookConfig) => boolean;
  userHooks?: Record<string, unknown>;
}): HooksListingConfig {
  const session = options.session ?? new SessionHooksManager();
  const hookSystem = {
    getAllHooks: () => options.entries ?? [],
    getSessionHooksManager: () => session,
    ...(options.breaker
      ? { getHookCircuitBreaker: () => options.breaker }
      : {}),
  } as unknown as HookSystem;
  return {
    getHookSystem: () => (options.noSystem ? undefined : hookSystem),
    getDisableAllHooks: () => options.disableAll ?? false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getSessionId: () => SESSION_ID,
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    getSystemHooks: () => undefined,
    getUserHooks: () => options.userHooks,
    getProjectHooks: () => undefined,
    getTrustWithheldProjectHooks: () => undefined,
    getExtensions: () => [],
    includeHealth: options.includeHealth,
  } as unknown as HooksListingConfig;
}

describe('buildHooksListing resilience fields', () => {
  it('keeps the stable hookKey without probing health by default', () => {
    const probe = vi.mocked(fs.existsSync);
    probe.mockClear();
    const listing = buildHooksListing(
      makeConfig({ entries: [entry({ matcher: 'Bash' })] }),
    );
    expect(listing.rows).toHaveLength(1);
    const row = listing.rows[0];
    expect(row.hookKey).toBe(
      computeHookKey(hook, HookEventName.PreToolUse, 'Bash'),
    );
    expect(row.health).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
    expect(row.enabled).toBe(true);
  });

  it('health reports a missing script without executing anything', () => {
    const missing = join(tmpRoot(), 'missing.sh');
    const broken: CommandHookConfig = {
      type: HookType.Command,
      command: `bash ${missing}`,
    };
    const listing = buildHooksListing(
      makeConfig({
        entries: [entry({ config: broken })],
        includeHealth: () => true,
      }),
    );
    expect(listing.rows[0].health?.status).toBe('broken');
    expect(listing.rows[0].health?.code).toBe('missing_script');
  });

  it('supports an opt-in health predicate for lazy per-row probes', () => {
    const missing = join(tmpRoot(), 'network-missing.sh');
    const broken: CommandHookConfig = {
      type: HookType.Command,
      command: `bash ${missing}`,
    };
    const off = buildHooksListing(
      makeConfig({
        entries: [entry({ config: broken })],
        includeHealth: () => false,
      }),
    );
    // Opted out: no health property and no need to evaluate the broken path.
    expect('health' in off.rows[0]).toBe(false);
    const on = buildHooksListing(
      makeConfig({
        entries: [entry({ config: broken })],
        includeHealth: (config) => config.command.includes(missing),
      }),
    );
    expect(on.rows[0].health?.code).toBe('missing_script');
  });

  it('an auto-muted entry is disabled with reason autoMuted and a message', () => {
    const breaker = new HookCircuitBreaker();
    const missingHook: CommandHookConfig = {
      type: HookType.Command,
      command: '/nonexistent/hook-pr1-listing.sh',
      name: 'listed',
    };
    breaker.recordFailure(
      getCircuitBreakerKey(missingHook, HookEventName.Notification),
      missingHook,
      {
        hookConfig: missingHook,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      },
    );
    const listing = buildHooksListing(
      makeConfig({
        entries: [
          entry({ config: missingHook, eventName: HookEventName.Notification }),
        ],
        breaker,
      }),
    );
    const row = listing.rows[0];
    expect(row.enabled).toBe(false);
    expect(row.disabledReason).toBe('autoMuted');
    expect(row.muteMessage).toContain('auto-muted');
  });

  it('distinguishes a persistent settings disable from an in-memory disable', () => {
    const listing = buildHooksListing(
      makeConfig({
        entries: [
          entry({ settingsDisabled: true }),
          entry({ config: { ...hook, name: 'manual-off' }, enabled: false }),
        ],
      }),
    );
    expect(listing.rows.map((row) => row.disabledReason)).toEqual([
      'settingsDisabled',
      'registryDisabled',
    ]);
  });

  it('the entry switch outranks the auto-mute reason', () => {
    const breaker = new HookCircuitBreaker();
    const missingHook: CommandHookConfig = {
      type: HookType.Command,
      command: '/nonexistent/hook-pr1-listing.sh',
      name: 'listed',
    };
    breaker.recordFailure(
      getCircuitBreakerKey(missingHook, HookEventName.Notification),
      missingHook,
      {
        hookConfig: missingHook,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      },
    );
    const listing = buildHooksListing(
      makeConfig({
        entries: [
          entry({
            config: missingHook,
            eventName: HookEventName.Notification,
            enabled: false,
          }),
        ],
        breaker,
      }),
    );
    expect(listing.rows[0].disabledReason).toBe('registryDisabled');
  });

  it('disableAllHooks outranks the auto-mute reason', () => {
    const breaker = new HookCircuitBreaker();
    const missingHook: CommandHookConfig = {
      type: HookType.Command,
      command: '/nonexistent/hook-pr1-listing.sh',
      name: 'listed',
    };
    breaker.recordFailure(
      getCircuitBreakerKey(missingHook, HookEventName.Notification),
      missingHook,
      {
        hookConfig: missingHook,
        eventName: HookEventName.Notification,
        success: false,
        outcome: 'non_blocking_error',
        exitCode: 127,
        duration: 1,
      },
    );
    const listing = buildHooksListing(
      makeConfig({
        entries: [
          entry({ config: missingHook, eventName: HookEventName.Notification }),
        ],
        breaker,
        disableAll: true,
      }),
    );
    expect(listing.rows[0].disabledReason).toBe('allHooksDisabled');
  });

  it('a session hook with enabled: false is listed as disabled', () => {
    const session = new SessionHooksManager();
    session.addSessionHook(SESSION_ID, HookEventName.PreToolUse, '*', {
      ...hook,
      enabled: false,
    });
    const listing = buildHooksListing(makeConfig({ session }));
    const row = listing.rows.find(
      (candidate) => candidate.origin === 'session',
    );
    expect(row?.enabled).toBe(false);
    expect(row?.disabledReason).toBe('settingsDisabled');
  });

  it('the settings-only path consumes hooks.disabled and per-hook enabled', () => {
    const disabledByKey = computeHookKey(
      hook,
      HookEventName.PreToolUse,
      undefined,
    );
    const listing = buildHooksListing(
      makeConfig({
        disableAll: true,
        noSystem: true,
        userHooks: {
          [HookEventName.PreToolUse]: [
            { hooks: [hook, { ...hook, name: 'off', enabled: false }] },
          ],
          disabled: [disabledByKey],
        },
      }),
    );
    expect(listing.rows).toHaveLength(2);
    // allDisabled outranks the entry switches, but both rows must be present
    // with their stable keys so a UI can offer per-hook re-enable.
    for (const row of listing.rows) {
      expect(row.disabledReason).toBe('allHooksDisabled');
      expect(row.hookKey).toMatch(/^v1:PreToolUse:\*:[0-9a-f]{16}$/);
    }
  });
});
