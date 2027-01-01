/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, expectTypeOf, it } from 'vitest';
import {
  githubPrTaskKey,
  normalizeGitHubPrTask,
} from '@qwen-code/serve/inbox/events.js';
import {
  validateSettingValue,
  WORKSPACE_RESTRICTED_SETTINGS,
} from '@qwen-code/settings/config/settingsUtils.js';
import { getSettingsSchema, type Settings } from './settingsSchema.js';

it('restricts GitHub PR tasks to operator settings and bounds their options', () => {
  const tasks =
    getSettingsSchema().serve.properties.eventInbox.properties.githubPrTasks;
  const { enabled, maxConcurrentTasks, queuePolicy, actions, repositories } =
    tasks.properties;
  expect(WORKSPACE_RESTRICTED_SETTINGS).toContainEqual({
    section: 'serve',
    key: 'eventInbox',
  });
  const eventInbox = getSettingsSchema().serve.properties.eventInbox;
  expect(eventInbox.requiresRestart).toBe(true);
  expect(eventInbox.description).toContain(
    'user, system, and system-defaults settings only',
  );
  expect(tasks).toMatchObject({ requiresRestart: true, default: {} });
  expect(tasks.description).toContain(
    'user, system, and system-defaults settings only',
  );
  expect(actions.requiresRestart).toBe(true);
  expect(repositories.requiresRestart).toBe(true);
  expect(enabled.requiresRestart).toBe(true);
  expect(repositories.description).toContain('host/owner/repository');
  for (const action of ['review', 'verify-pr'] as const) {
    expect(actions.properties[action].requiresRestart).toBe(true);
  }
  expect(enabled.default).toBe(false);
  expect(maxConcurrentTasks.default).toBe(1);
  for (const n of [1, 16])
    expect(validateSettingValue(maxConcurrentTasks, n)).toBeUndefined();
  for (const n of [0, 17, 1.5, NaN, Infinity])
    expect(validateSettingValue(maxConcurrentTasks, n)).toBeDefined();
  expect(queuePolicy.default).toBe('latest-head-wins');
  expect(
    validateSettingValue(queuePolicy, queuePolicy.default),
  ).toBeUndefined();
  expect(validateSettingValue(queuePolicy, 'fifo')).toBeDefined();
  for (const action of ['review', 'verify-pr'] as const) {
    const fields = actions.properties[action].properties;
    expect(fields.enabled.default).toBe(false);
    expect(
      validateSettingValue(fields.modelServiceId, 'model'),
    ).toBeUndefined();
    expect(validateSettingValue(fields.modelServiceId, '')).toBeDefined();
  }
  const normalized = normalizeGitHubPrTask({
    kind: 'pr_push',
    deliveryId: 'delivery-1',
    repository: 'https://www.github.com/qwenlm/qwen-code.git/',
    prNumber: 42,
    headSha: 'abc123',
    workspaceId: 'ws',
    action: 'review',
  });
  expect(normalized.payload.repository).toBe('github.com/qwenlm/qwen-code');
  expect(githubPrTaskKey(normalized.payload.repository, 42, 'review')).toBe(
    normalized.taskKey,
  );
  expect(
    validateSettingValue(repositories, {
      [normalized.payload.repository]: 'ws',
    }),
  ).toBeUndefined();
  const repositoryKeyPattern = new RegExp(
    repositories.jsonSchemaOverride.propertyNames.pattern,
  );
  expect(normalized.payload.repository).toMatch(repositoryKeyPattern);
  for (const key of [
    'owner/repo',
    'github.com/QwenLM/qwen-code',
    'github.com/qwenlm/qwen-code.git',
    'www.github.com/qwenlm/qwen-code',
    'github.com/qwenlm/dépôt',
  ]) {
    expect(validateSettingValue(repositories, { [key]: 'ws' })).toBe(
      'Repository keys must use canonical host/owner/repository format',
    );
    expect(key).not.toMatch(repositoryKeyPattern);
  }
  for (const id of ['', 42])
    expect(
      validateSettingValue(repositories, {
        [normalized.payload.repository]: id,
      }),
    ).toBeDefined();
  type Tasks = NonNullable<
    NonNullable<NonNullable<Settings['serve']>['eventInbox']>['githubPrTasks']
  >;
  expectTypeOf<Tasks['maxConcurrentTasks']>().toEqualTypeOf<
    number | undefined
  >();
  expectTypeOf<Tasks['repositories']>().toEqualTypeOf<
    Record<string, string> | undefined
  >();
});
