/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadServeFastPathSettings,
  resetServeFastPathHomeEnvBootstrapForTesting,
} from '../fast-path-settings.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { AutofixCentralDriver } from './autofix-central-driver.js';
import {
  InvalidSessionPrWatchConfigError,
  resolveAutofixPrConfig,
  resolvePrWatchSubscription,
  resolveSessionPrWatchConfig,
} from './pr-watch-config.js';
import { createSessionPrWatchConfigReloader } from './pr-watch-config-reload.js';
import { createPrWatchDeps } from './pr-watch-deps.js';

describe('pr-watch-config hot reload', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function mkSettingsFile(initialContent: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'pr-watch-reload-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'settings.json');
    writeFileSync(filePath, initialContent, 'utf-8');
    return filePath;
  }

  function writeUpdated(
    filePath: string,
    content: string,
    mtimeOffsetSec: number,
  ): void {
    writeFileSync(filePath, content, 'utf-8');
    const ts = Math.floor(Date.now() / 1000) + mtimeOffsetSec;
    utimesSync(filePath, ts, ts);
  }

  it('still fails fast at boot for invalid serve.sessionPrWatch.actions', () => {
    expect(() =>
      resolveSessionPrWatchConfig(
        {
          events: ['review_changes_requested'],
          actions: { invalid_key: 'bad' },
        },
        {},
      ),
    ).toThrow(InvalidSessionPrWatchConfigError);
  });

  it('reloads events, actions, and wakeDormant when settings.json changes and skips work when mtime/size are unchanged', () => {
    const filePath = mkSettingsFile(
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['ci_failure'],
            wakeDormant: true,
          },
        },
      }),
    );
    const initial = resolveSessionPrWatchConfig(
      { events: ['ci_failure'], wakeDormant: true },
      {},
    );
    const logs: string[] = [];
    const reloader = createSessionPrWatchConfigReloader({
      initialConfig: initial,
      env: {},
      settingsPath: filePath,
      log: (msg) => logs.push(msg),
    });

    // Unchanged file returns cached config with changed=false.
    const unchanged = reloader.getCurrent();
    expect(unchanged.changed).toBe(false);
    expect([...unchanged.config.events]).toEqual(['ci_failure']);
    expect(unchanged.config.wakeDormant).toBe(true);
    expect(logs).toEqual([]);

    // Updating settings.json applies new events, actions, and wakeDormant.
    writeUpdated(
      filePath,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: [
              'review_changes_requested',
              'unresolved_review_threads',
              'new_comment',
            ],
            wakeDormant: false,
            actions: {
              'review:new_comment': 'Inspect %sender% on #%pr%',
            },
          },
        },
      }),
      5,
    );
    const updated = reloader.getCurrent();
    expect(updated.changed).toBe(true);
    expect([...updated.config.events].sort()).toEqual([
      'new_comment',
      'review_changes_requested',
      'unresolved_review_threads',
    ]);
    expect(updated.config.wakeDormant).toBe(false);
    expect(updated.config.actions?.get('review:new_comment')).toBe(
      'Inspect %sender% on #%pr%',
    );
    expect(updated.signature).not.toBe(unchanged.signature);

    // Subsequent poll with unchanged file stays quiet.
    expect(reloader.getCurrent().changed).toBe(false);
  });

  it('preserves the last valid configuration on malformed JSON or InvalidSessionPrWatchConfigError and recovers once fixed', () => {
    const filePath = mkSettingsFile(
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['ci_failure', 'new_comment'],
            wakeDormant: true,
          },
        },
      }),
    );
    const initial = resolveSessionPrWatchConfig(
      { events: ['ci_failure', 'new_comment'], wakeDormant: true },
      {},
    );
    const logs: string[] = [];
    const reloader = createSessionPrWatchConfigReloader({
      initialConfig: initial,
      env: {},
      settingsPath: filePath,
      log: (msg) => logs.push(msg),
    });

    // Mid-edit syntax error: log warning and keep previous valid config.
    writeUpdated(filePath, '{ "serve": { "sessionPrWatch": { ', 5);
    const afterBadJson = reloader.getCurrent();
    expect(afterBadJson.changed).toBe(false);
    expect([...afterBadJson.config.events].sort()).toEqual([
      'ci_failure',
      'new_comment',
    ]);
    expect(logs.some((line) => line.includes('invalid JSON'))).toBe(true);

    // Same broken file on next tick does not spam logs.
    const logCountAfterBadJson = logs.length;
    expect(reloader.getCurrent().changed).toBe(false);
    expect(logs.length).toBe(logCountAfterBadJson);

    // Semantically invalid actions template: keep previous valid config.
    writeUpdated(
      filePath,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['merge_conflict'],
            actions: { not_a_real_event: 'do something' },
          },
        },
      }),
      10,
    );
    const afterInvalidActions = reloader.getCurrent();
    expect(afterInvalidActions.changed).toBe(false);
    expect([...afterInvalidActions.config.events].sort()).toEqual([
      'ci_failure',
      'new_comment',
    ]);
    expect(
      logs.some((line) => line.includes('invalid serve.sessionPrWatch')),
    ).toBe(true);

    // Non-array events value must also preserve the previous valid config
    // instead of silently clearing subscriptions.
    writeUpdated(
      filePath,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: 'merge_conflict',
          },
        },
      }),
      12,
    );
    const afterInvalidEvents = reloader.getCurrent();
    expect(afterInvalidEvents.changed).toBe(false);
    expect([...afterInvalidEvents.config.events].sort()).toEqual([
      'ci_failure',
      'new_comment',
    ]);
    expect(
      logs.some((line) => line.includes('serve.sessionPrWatch.events')),
    ).toBe(true);

    // Fixing settings.json automatically recovers on the next check.
    writeUpdated(
      filePath,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['merge_conflict'],
            actions: { 'fix:merge_conflict': 'Rebase #%pr%' },
          },
        },
      }),
      15,
    );
    const recovered = reloader.getCurrent();
    expect(recovered.changed).toBe(true);
    expect([...recovered.config.events]).toEqual(['merge_conflict']);
    expect(recovered.config.actions?.get('fix:merge_conflict')).toBe(
      'Rebase #%pr%',
    );
  });

  it('reverts to default empty config when settings.json is deleted', () => {
    const filePath = mkSettingsFile(
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['new_comment'],
          },
        },
      }),
    );
    const initial = resolveSessionPrWatchConfig(
      { events: ['new_comment'] },
      {},
    );
    const reloader = createSessionPrWatchConfigReloader({
      initialConfig: initial,
      env: {},
      settingsPath: filePath,
    });

    unlinkSync(filePath);
    const afterDelete = reloader.getCurrent();
    expect(afterDelete.changed).toBe(true);
    expect([...afterDelete.config.events]).toEqual([]);
    expect(afterDelete.config.explicit).toBe(false);
  });

  it('merges operator scopes (system-defaults + user) by property and actions map without dropping earlier keys', () => {
    const sysDefaults = mkSettingsFile(
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            wakeDormant: false,
            actions: {
              default: 'System default %url%',
              ci_failure: 'System CI %url%',
            },
          },
        },
      }),
    );
    const userSettings = mkSettingsFile(
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['ci_failure'],
          },
        },
      }),
    );
    const initial = resolveSessionPrWatchConfig(undefined, {});
    const reloader = createSessionPrWatchConfigReloader({
      initialConfig: initial,
      env: {},
      systemDefaultsPath: sysDefaults,
      settingsPath: userSettings,
    });

    writeUpdated(
      userSettings,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['ci_failure', 'new_comment'],
            actions: {
              new_comment: 'User comment %url%',
            },
          },
        },
      }),
      5,
    );
    const snap = reloader.getCurrent();
    expect(snap.changed).toBe(true);
    expect([...snap.config.events].sort()).toEqual([
      'ci_failure',
      'new_comment',
    ]);
    expect(snap.config.wakeDormant).toBe(false);
    expect(snap.config.actions?.get('default')).toBe('System default %url%');
    expect(snap.config.actions?.get('ci_failure')).toBe('System CI %url%');
    expect(snap.config.actions?.get('new_comment')).toBe('User comment %url%');
  });

  it('matches loadServeFastPathSettings boot merge across scopes and home .env fallback resolution', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pr-watch-boot-parity-'));
    tempDirs.push(root);
    const qwenHome = path.join(root, 'qwen-home');
    const wsDir = path.join(root, 'workspace');
    mkdirSync(qwenHome, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    const sysDefaults = path.join(root, 'system-defaults.json');
    const sysSettings = path.join(root, 'system-settings.json');
    const userSettings = path.join(qwenHome, 'settings.json');

    writeFileSync(
      path.join(qwenHome, '.env'),
      'PR_WATCH_RELOAD_HOME_VAR=HelloFromHomeEnv\n',
      'utf-8',
    );
    writeFileSync(
      sysDefaults,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            wakeDormant: false,
            actions: {
              default: 'Sys default %url%',
              ci_failure: 'Use $PR_WATCH_RELOAD_HOME_VAR for %pr%',
            },
          },
        },
      }),
      'utf-8',
    );
    writeFileSync(
      userSettings,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            events: ['ci_failure'],
          },
        },
      }),
      'utf-8',
    );
    writeFileSync(
      sysSettings,
      JSON.stringify({
        serve: {
          sessionPrWatch: {
            actions: {
              default: 'System override %url%',
              head_change: 'System head %url%',
            },
          },
        },
      }),
      'utf-8',
    );

    const savedEnv = {
      QWEN_HOME: process.env['QWEN_HOME'],
      QWEN_CODE_SYSTEM_DEFAULTS_PATH:
        process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'],
      QWEN_CODE_SYSTEM_SETTINGS_PATH:
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'],
      PR_WATCH_RELOAD_HOME_VAR: process.env['PR_WATCH_RELOAD_HOME_VAR'],
    };
    try {
      process.env['QWEN_HOME'] = qwenHome;
      process.env['QWEN_CODE_SYSTEM_DEFAULTS_PATH'] = sysDefaults;
      process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = sysSettings;
      delete process.env['PR_WATCH_RELOAD_HOME_VAR'];
      resetServeFastPathHomeEnvBootstrapForTesting();

      const bootSettings = loadServeFastPathSettings(wsDir);
      const bootConfig = resolveSessionPrWatchConfig(
        bootSettings.serve?.sessionPrWatch,
        {},
      );
      expect(bootConfig.wakeDormant).toBe(false);
      expect(bootConfig.actions?.get('default')).toBe('System override %url%');
      expect(bootConfig.actions?.get('ci_failure')).toBe(
        'Use HelloFromHomeEnv for %pr%',
      );
      expect(bootConfig.actions?.get('head_change')).toBe('System head %url%');

      const reloader = createSessionPrWatchConfigReloader({
        initialConfig: bootConfig,
        env: {},
        systemDefaultsPath: sysDefaults,
        settingsPath: userSettings,
        systemSettingsPath: sysSettings,
      });
      expect(reloader.getCurrent().config.actions?.get('default')).toBe(
        'System override %url%',
      );
      expect(reloader.getCurrent().config.actions?.get('ci_failure')).toBe(
        'Use HelloFromHomeEnv for %pr%',
      );

      // Semantically neutral whitespace rewrite must NOT diverge from boot.
      writeUpdated(
        userSettings,
        JSON.stringify(
          { serve: { sessionPrWatch: { events: ['ci_failure'] } } },
          null,
          2,
        ),
        5,
      );
      const afterNeutral = reloader.getCurrent();
      expect(afterNeutral.changed).toBe(false);
      expect(afterNeutral.config.wakeDormant).toBe(false);
      expect(afterNeutral.config.actions?.get('ci_failure')).toBe(
        'Use HelloFromHomeEnv for %pr%',
      );

      // Adding a new action using home .env var resolves identically on hot reload.
      writeUpdated(
        userSettings,
        JSON.stringify({
          serve: {
            sessionPrWatch: {
              events: ['ci_failure', 'new_comment'],
              actions: {
                new_comment: 'Comment ${PR_WATCH_RELOAD_HOME_VAR} on %pr%',
              },
            },
          },
        }),
        10,
      );
      const afterEdit = reloader.getCurrent();
      expect(afterEdit.changed).toBe(true);
      expect(afterEdit.config.actions?.get('ci_failure')).toBe(
        'Use HelloFromHomeEnv for %pr%',
      );
      expect(afterEdit.config.actions?.get('new_comment')).toBe(
        'Comment HelloFromHomeEnv on %pr%',
      );

      // Editing only the system scope is detected by the stat cache and the
      // hot-reloaded config still matches a fresh boot merge.
      writeUpdated(
        sysSettings,
        JSON.stringify({
          serve: {
            sessionPrWatch: {
              actions: {
                default: 'System edited %url%',
                head_change: 'System edited head %url%',
              },
            },
          },
        }),
        5,
      );
      const afterSystemEdit = reloader.getCurrent();
      expect(afterSystemEdit.changed).toBe(true);
      expect(afterSystemEdit.config.actions?.get('default')).toBe(
        'System edited %url%',
      );
      expect(afterSystemEdit.config.actions?.get('head_change')).toBe(
        'System edited head %url%',
      );
      const rebooted = loadServeFastPathSettings(wsDir);
      const rebootedConfig = resolveSessionPrWatchConfig(
        rebooted.serve?.sessionPrWatch,
        {},
      );
      expect(rebootedConfig.actions?.get('default')).toBe(
        'System edited %url%',
      );
      expect(rebootedConfig.actions?.get('head_change')).toBe(
        'System edited head %url%',
      );
      expect(rebootedConfig.actions?.get('ci_failure')).toBe(
        'Use HelloFromHomeEnv for %pr%',
      );
    } finally {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetServeFastPathHomeEnvBootstrapForTesting();
    }
  });

  it('detects atomic file replacement even when byte size and mtimeMs are identical (inode/ctime change)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pr-watch-atomic-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'settings.json');
    const contentA = '{"serve":{"sessionPrWatch":{"events":["ci_failure"]}}}';
    const contentB = '{"serve":{"sessionPrWatch":{"events":["head_change"]}}}';
    // Pad to identical byte length so size alone cannot detect replacement.
    const paddedA = contentA.padEnd(80, ' ');
    const paddedB = contentB.padEnd(80, ' ');
    expect(Buffer.byteLength(paddedA)).toBe(Buffer.byteLength(paddedB));

    writeFileSync(filePath, paddedA, 'utf-8');
    const fixedTime = new Date('2026-12-17T12:00:00.000Z');
    utimesSync(filePath, fixedTime, fixedTime);
    const statBefore = statSync(filePath);

    const reloader = createSessionPrWatchConfigReloader({
      initialConfig: resolveSessionPrWatchConfig(
        { events: ['ci_failure'] },
        {},
      ),
      env: {},
      settingsPath: filePath,
    });

    const tmpFile = path.join(dir, 'settings.json.tmp');
    writeFileSync(tmpFile, paddedB, 'utf-8');
    utimesSync(tmpFile, fixedTime, fixedTime);
    renameSync(tmpFile, filePath);
    const statAfter = statSync(filePath);
    expect(statAfter.size).toBe(statBefore.size);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    expect(
      statAfter.ino !== statBefore.ino ||
        statAfter.ctimeMs !== statBefore.ctimeMs,
    ).toBe(true);

    const snap = reloader.getCurrent();
    expect(snap.changed).toBe(true);
    expect([...snap.config.events]).toEqual(['head_change']);
  });

  it('preserves previous valid config when serve.sessionPrWatch becomes a non-object value', () => {
    const filePath = mkSettingsFile(
      JSON.stringify({
        serve: { sessionPrWatch: { events: ['ci_failure'] } },
      }),
    );
    const logs: string[] = [];
    const reloader = createSessionPrWatchConfigReloader({
      initialConfig: resolveSessionPrWatchConfig(
        { events: ['ci_failure'] },
        {},
      ),
      env: {},
      settingsPath: filePath,
      log: (m) => logs.push(m),
    });

    writeUpdated(
      filePath,
      JSON.stringify({ serve: { sessionPrWatch: 'not-an-object' } }),
      5,
    );
    const afterString = reloader.getCurrent();
    expect(afterString.changed).toBe(false);
    expect([...afterString.config.events]).toEqual(['ci_failure']);
    expect(logs.some((line) => line.includes('expected an object'))).toBe(true);

    writeUpdated(
      filePath,
      JSON.stringify({ serve: { sessionPrWatch: ['ci_failure'] } }),
      10,
    );
    const afterArray = reloader.getCurrent();
    expect(afterArray.changed).toBe(false);
    expect([...afterArray.config.events]).toEqual(['ci_failure']);
  });

  it('propagates hot-reloaded wakeDormant to a preserved AutofixCentralDriver across createPrWatchDeps rebuilds', async () => {
    const wsDir = mkdtempSync(path.join(tmpdir(), 'pr-watch-wake-sync-'));
    tempDirs.push(wsDir);
    const runtime = {
      workspaceCwd: wsDir,
      trusted: true,
      primary: true,
      sessionRuntimeBaseDir: path.join(wsDir, '.qwen-runtime'),
      bridge: { listWorkspaceSessions: () => [] },
    };
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    const deliveries: string[] = [];
    const preservedDriver = new AutofixCentralDriver({
      config: resolveAutofixPrConfig({ centralDriver: true }),
      resolveWorkspaceRuntime: () => ({
        kind: 'ok',
        runtime: runtime as never,
      }),
      isSessionLive: () => false,
      wakeDormant: true,
      wakeSession: async () => ({ kind: 'restored', release: async () => {} }),
      deliverPrompt: async ({ idempotencyKey }) => {
        deliveries.push(idempotencyKey);
        return { deduplicated: false };
      },
    });

    const subscription = resolvePrWatchSubscription(
      resolveSessionPrWatchConfig({ events: ['ci_failure'] }, {}),
      [],
    );
    const rebuilt = createPrWatchDeps({
      workspaceRegistry: registry,
      subscription,
      wakeDormant: false,
      archiveCoordinator: () => undefined,
      restore: async () => ({ kind: 'unavailable' }) as never,
      hostedGithubChannels: () => [],
      autofixPr: resolveAutofixPrConfig({ centralDriver: true }),
      autofixCentralDriver: preservedDriver,
    });

    expect(rebuilt.autofixCentralDriver).toBe(preservedDriver);
    expect(rebuilt.drain.wakeDormant).toBe(false);

    // Preserved driver now respects wakeDormant=false and defers dormant delivery.
    const outcome = await preservedDriver.handlePrWatchState({
      state: {
        pr: { host: 'github.com', repo: 'acme/app', number: 77 },
        observedAt: '2026-12-17T12:00:00.000Z',
        state: 'open',
        headSha: 'abc123',
        checks: 'failing',
      },
      recipient: {
        sessionId: 'sess-dormant',
        workspaceCwd: wsDir,
        url: 'https://github.com/acme/app/pull/77',
      },
      pending: [
        {
          type: 'ci_failure',
          key: 'pr-state:acme/app#77:ci_failure:abc123',
          summary: 'CI failing',
          detectedAt: '2026-12-17T12:00:00.000Z',
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(
      outcome.deferredPendingKeys?.has(
        'pr-state:acme/app#77:ci_failure:abc123',
      ),
    ).toBe(true);
    expect(deliveries).toHaveLength(0);
    preservedDriver.dispose();
  });
});
