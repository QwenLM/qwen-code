/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, expect, it, vi } from 'vitest';
import { resolveEnvVarsInObjectWithHooks } from '@qwen-code/qwen-code-core/envVarResolver';
import { LoadedSettings, SettingScope, type SettingsFile } from './settings.js';
import { REPORTED_MIGRATIONS_ENV } from './shared-env-keys.js';
import { StartupDiagnostics } from './startup-diagnostics.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

function report(
  scope: SettingScope,
  value: object,
  path = '/a/settings.json',
  previous?: string,
) {
  const rawJson = JSON.stringify({ $version: 4, ...value });
  const originalSettings = JSON.parse(rawJson) as SettingsFile['settings'];
  const file = {
    originalSettings,
    settings: resolveEnvVarsInObjectWithHooks(originalSettings),
    rawJson,
    path,
  };
  const blank = { settings: {}, originalSettings: {}, path: '' };
  const layer = (key: SettingScope) => (scope === key ? file : blank);
  const loaded = new LoadedSettings(
    layer(SettingScope.System),
    layer(SettingScope.SystemDefaults),
    layer(SettingScope.User),
    layer(SettingScope.Workspace),
    true,
    new Set(),
  );
  const env = new StartupDiagnostics().reportSettings(
    loaded,
    new Set(previous?.split(',')),
  );
  const marker = env?.[REPORTED_MIGRATIONS_ENV];
  expect(marker).toBeTruthy();
  return marker;
}

function hook(timeout: string | number) {
  const command = { type: 'command', command: 'check', timeout };
  return { hooks: { PreToolUse: [{ hooks: [command] }] } };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

it('reports the resolved timeout locally without using it in the child marker', () => {
  const template = hook('${HOOK_TIMEOUT}');
  vi.stubEnv('HOOK_TIMEOUT', '1500');
  const first = report(SettingScope.Workspace, template);
  expect(writeStderrLine).toHaveBeenLastCalledWith(
    expect.stringContaining('1500 ms'),
  );
  vi.stubEnv('HOOK_TIMEOUT', '2500');
  const second = report(SettingScope.Workspace, template);
  expect(writeStderrLine).toHaveBeenLastCalledWith(
    expect.stringContaining('2500 ms'),
  );
  expect(second).toBe(first);
});

it.each(Object.values(SettingScope))(
  'matches a remounted %s file after sanitizing its path',
  (scope) => {
    const marker = report(scope, hook(1500), '/host/\u202ename/settings.json');
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('/host/name/settings.json'),
    );
    vi.mocked(writeStderrLine).mockClear();
    expect(report(scope, hook(1500), '/child/settings.json', marker)).toBe(
      marker,
    );
    expect(writeStderrLine).not.toHaveBeenCalled();
    report(scope, hook(2500), '/child/settings.json', marker);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('2500 ms'),
    );
  },
);

it('keeps the same literal in different settings scopes distinct', () => {
  const markers = Object.values(SettingScope).map((scope) =>
    report(scope, hook('1500')),
  );
  expect(new Set(markers).size).toBe(markers.length);
});

it('prints arbitrary unknown keys locally without including them in the marker', () => {
  const first = report(SettingScope.User, hook(1500));
  const second = report(SettingScope.User, {
    ...hook(1500),
    autofixPr: { privateAdditionalSetting: true },
  });
  expect(writeStderrLine).toHaveBeenCalledWith(
    expect.stringContaining('autofixPr.privateAdditionalSetting'),
  );
  expect(second).toBe(first);
});

it('keeps GitHub PR task warnings local while forwarding hook diagnostics', () => {
  const marker = report(SettingScope.User, hook(1500));
  vi.mocked(writeStderrLine).mockClear();

  const repositories = { 'owner/repo': 'ws' };
  const settings = {
    ...hook(1500),
    serve: { eventInbox: { githubPrTasks: { repositories } } },
  };
  const path = '/child/settings.json';
  expect(report(SettingScope.User, settings, path, marker)).toBe(marker);
  expect(writeStderrLine).toHaveBeenCalledTimes(1);
  expect(writeStderrLine).toHaveBeenCalledWith(
    expect.stringContaining(
      `Invalid 'serve.eventInbox.githubPrTasks.repositories' in ${path}`,
    ),
  );
});

it('keeps the resolved advisor limit out of the marker', () => {
  const file = { advisorMaxUses: '${ADVISOR_LIMIT}' };
  vi.stubEnv('ADVISOR_LIMIT', '-3');
  const first = report(SettingScope.User, file);
  vi.stubEnv('ADVISOR_LIMIT', '-4');
  expect(report(SettingScope.User, file)).toBe(first);
});
