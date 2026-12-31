/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GlobalSettingsLayersSnapshot } from '@qwen-code/settings/config/settings.js';
import {
  resolvePersistedHistoryRuntimeBaseDir,
  resolveSessionRuntimeBaseDir,
} from './session-runtime-base-dir.js';

function layers(config: {
  system?: unknown;
  user?: unknown;
  systemDefaults?: unknown;
}): GlobalSettingsLayersSnapshot {
  const wrap = (dir: unknown) =>
    dir === undefined
      ? { settings: {} }
      : { settings: { advanced: { runtimeOutputDir: dir } } };
  return {
    system: wrap(config.system),
    user: wrap(config.user),
    systemDefaults: wrap(config.systemDefaults),
  } as unknown as GlobalSettingsLayersSnapshot;
}

describe('session runtime base dir resolution', () => {
  const workspace = path.resolve('/tmp/workspace-a');
  const home = os.homedir();

  it('resolves session runtime base dir precedence and fallbacks', () => {
    const cases: Array<[string | undefined, NodeJS.ProcessEnv, string]> = [
      [
        '/from-settings',
        { QWEN_RUNTIME_DIR: '~/env-runtime', QWEN_HOME: '/from-qwen-home' },
        path.resolve(path.join(home, 'env-runtime')),
      ],
      [
        'relative-runtime',
        { QWEN_HOME: '/from-qwen-home' },
        path.resolve(workspace, 'relative-runtime'),
      ],
      [
        undefined,
        { QWEN_HOME: '~/qwen-home' },
        path.resolve(path.join(home, 'qwen-home')),
      ],
      [undefined, {}, path.join(home || os.tmpdir(), '.qwen')],
    ];
    for (const [settingsDir, env, expected] of cases) {
      expect(resolveSessionRuntimeBaseDir(workspace, settingsDir, env)).toBe(
        expected,
      );
    }
  });

  it('expands ~, honors layer precedence, and rejects relative or non-string settings for history', () => {
    const cases: Array<
      [Parameters<typeof layers>[0], NodeJS.ProcessEnv, string | undefined]
    > = [
      [
        { system: '~/sys', user: '~/usr', systemDefaults: '~/def' },
        {},
        path.resolve(path.join(home, 'sys')),
      ],
      [{ user: '~', systemDefaults: '~/def' }, {}, path.resolve(home)],
      [{ systemDefaults: '~/def' }, {}, path.resolve(path.join(home, 'def'))],
      [{ user: 123 }, {}, undefined],
      [{ user: 'relative/dir' }, {}, undefined],
      [
        { user: 'relative/dir' },
        { QWEN_RUNTIME_DIR: '~/override' },
        path.resolve(path.join(home, 'override')),
      ],
    ];
    for (const [config, env, expected] of cases) {
      expect(
        resolvePersistedHistoryRuntimeBaseDir(workspace, layers(config), env),
      ).toBe(expected);
    }
  });

  it('qualifies Windows drive and forward-slash UNC roots for persisted history', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      for (const qualified of [
        '//server/share/qwen',
        '\\\\server\\share\\qwen',
        'C:\\qwen-runtime',
      ]) {
        expect(
          resolvePersistedHistoryRuntimeBaseDir(
            workspace,
            layers({ user: qualified }),
            {},
          ),
        ).toBeDefined();
      }
      for (const unqualified of ['\\qwen', '/qwen', 'C:qwen', '\\\\server']) {
        expect(
          resolvePersistedHistoryRuntimeBaseDir(
            workspace,
            layers({ user: unqualified }),
            {},
          ),
        ).toBeUndefined();
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});
