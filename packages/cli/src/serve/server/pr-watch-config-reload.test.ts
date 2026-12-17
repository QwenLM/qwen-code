/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdtempSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  InvalidSessionPrWatchConfigError,
  resolveSessionPrWatchConfig,
} from './pr-watch-config.js';
import { createSessionPrWatchConfigReloader } from './pr-watch-config-reload.js';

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
});
