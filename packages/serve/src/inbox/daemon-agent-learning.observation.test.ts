/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { replaceUserInboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  resolveInboxObservationsFilePath,
  type DaemonInboxLearningDeps,
} from './daemon-agent-learning.js';
import {
  LEARNING_TEST_NOW,
  makeLearningHarness,
  makeLearningSettings,
  observationFixture,
} from './daemon-agent-learning.test-helper.js';
import { resolveInboxEpisodesFilePath } from './episode-store.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

const AUTH = { Authorization: 'Bearer primary-token' };

let home: string;
let auditFilePath: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'inbox-learning-observation-'));
  auditFilePath = join(home, 'inbox.audit.json');
  vi.stubEnv('QWEN_HOME', home);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function makeLearning(
  settings: InboxAgentSettings,
  caseStore?: DaemonInboxLearningDeps['caseStore'],
  readEffectiveSettings?: () => InboxAgentSettings,
  now = () => LEARNING_TEST_NOW,
) {
  return makeLearningHarness({
    home,
    auditFilePath,
    settings,
    caseStore,
    readEffectiveSettings,
    now,
  });
}

it('clears observations when model revocation makes the effective mode off', () => {
  const settings = makeLearningSettings({ mode: 'observe' });
  let effective = settings;
  const { handle } = makeLearning(settings, undefined, () => effective);
  handle.recordObservation(observationFixture);
  expect(handle.listObservations('ws-a')).toHaveLength(1);
  effective = { ...settings, mode: 'off' };
  handle.reconcileScope();
  handle.recordObservation(observationFixture);
  effective = settings;
  expect(handle.listObservations('ws-a')).toEqual([]);
});

it('bounds observations and drops revoked, disabled and expired data', () => {
  let time = LEARNING_TEST_NOW;
  const settings = makeLearningSettings({
    mode: 'observe',
    workspaceIds: ['ws-a', 'ws-b', 'ws-ssh'],
    learning: {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      maxEpisodes: 2,
      retentionDays: 1,
    },
  });
  const { handle, runtime } = makeLearning(
    settings,
    undefined,
    undefined,
    () => time,
  );
  const { recordObservation: add, listObservations: list } = handle;
  add({ ...observationFixture, workspaceId: 'ws-ssh' });
  expect(list('ws-ssh')).toEqual([]);
  add(observationFixture);
  add({ ...observationFixture, workspaceId: 'ws-b' });
  const extra = {
    ...observationFixture,
    caseRevision: 3,
    reason: 'SECRET',
    prSignals: ['failingCi', 'SECRET'],
    usage: {
      configuredModel: 'alias',
      responseModel: 'served-v2',
      inputTokens: 20,
      outputTokens: 7,
      cacheReadTokens: 8,
      cacheCreationTokens: 3,
      reason: 'SECRET',
      thinking: 'SECRET',
      cost: 0.99,
    },
  };
  add(extra);
  const rows = list('ws-a');
  const expectedUsage = {
    configuredModel: 'alias',
    responseModel: 'served-v2',
    inputTokens: 20,
    outputTokens: 7,
    cacheReadTokens: 8,
    cacheCreationTokens: 3,
  };
  expect(rows).toStrictEqual([
    {
      ...observationFixture,
      caseRevision: 3,
      usage: expectedUsage,
      recordedAt: LEARNING_TEST_NOW,
    },
  ]);
  rows[0]!.prSignals.length = 0;
  rows[0]!.usage!.outputTokens = 999;
  expect(list('ws-a')[0]).toMatchObject({
    prSignals: ['failingCi'],
    usage: expectedUsage,
  });
  runtime.trusted = false;
  handle.reconcileScope();
  add(observationFixture);
  runtime.trusted = true;
  expect(list('ws-a')).toEqual([]);
  expect(list('ws-b')).toHaveLength(1);
  time += 86_400_001;
  expect(list('ws-b')).toEqual([]);
  add({
    ...observationFixture,
    caseRevision: 4,
    usage: {
      responseModel: 'https://secret.example/v1',
      inputTokens: 10,
      cacheReadTokens: 8,
      cacheCreationTokens: 3,
    } as typeof expectedUsage,
  });
  expect(list('ws-a')).toStrictEqual([
    { ...observationFixture, caseRevision: 4, recordedAt: time },
  ]);
  expect(list('ws-a')[0]).not.toHaveProperty('usage');
  replaceUserInboxAgentSettings(
    { ...settings, learning: DEFAULT_INBOX_AGENT_LEARNING },
    () => {},
  );
  add(extra);
  replaceUserInboxAgentSettings(settings, () => {});
  expect(list('ws-a')).toEqual([]);
});

it('persists observations across restart and clears scoped and global observations without creating or counting episodes', async () => {
  const settings = makeLearningSettings({
    mode: 'observe',
    workspaceIds: ['ws-a', 'ws-b'],
  });
  const { app, handle } = makeLearning(settings);
  const http = request(await listenForInboxTest(app));
  const episodesPath = '/daemon/inbox/agent/learning/episodes';
  const observationsPath = '/daemon/inbox/agent/learning/observations';
  const obsFile = resolveInboxObservationsFilePath(auditFilePath);
  handle.recordObservation(observationFixture);
  handle.recordObservation({ ...observationFixture, workspaceId: 'ws-b' });
  expect(handle.listObservations('ws-a')).toHaveLength(1);
  expect(existsSync(obsFile)).toBe(true);
  if (process.platform !== 'win32') {
    expect(statSync(obsFile).mode & 0o777).toBe(0o600);
  }
  const restarted = makeLearning(settings);
  expect(restarted.handle.listObservations('ws-a')).toHaveLength(1);
  const restartedHttp = request(await listenForInboxTest(restarted.app));
  const queried = await restartedHttp
    .get(`${observationsPath}?workspaceId=ws-a`)
    .set(AUTH)
    .expect(200)
    .expect('Cache-Control', 'no-store');
  expect(queried.body.items).toHaveLength(1);
  expect(queried.body.summary.totalCount).toBe(1);
  expect(existsSync(resolveInboxEpisodesFilePath(auditFilePath))).toBe(false);
  await http
    .delete(`${episodesPath}?workspaceId=ws-a`)
    .set(AUTH)
    .expect(200, { deletedCount: 0 });
  expect(handle.listObservations('ws-a')).toEqual([]);
  expect(handle.listObservations('ws-b')).toHaveLength(1);
  await http.delete(episodesPath).set(AUTH).expect(200, { deletedCount: 0 });
  expect(handle.listObservations('ws-b')).toEqual([]);
  expect(existsSync(obsFile)).toBe(false);
  expect(existsSync(resolveInboxEpisodesFilePath(auditFilePath))).toBe(false);
});

it('does not swallow persisted observation clear failures during DELETE /episodes', async () => {
  const settings = makeLearningSettings({
    mode: 'observe',
    workspaceIds: ['ws-a'],
  });
  const { app, handle } = makeLearning(settings);
  const http = request(await listenForInboxTest(app));
  const obsFile = resolveInboxObservationsFilePath(auditFilePath);
  handle.recordObservation(observationFixture);
  expect(existsSync(obsFile)).toBe(true);

  const saved = `${obsFile}.saved`;
  renameSync(obsFile, saved);
  mkdirSync(obsFile);
  try {
    await http
      .delete('/daemon/inbox/agent/learning/episodes?workspaceId=ws-a')
      .set(AUTH)
      .expect(503);
    expect(handle.listObservations('ws-a')).toHaveLength(1);
  } finally {
    rmdirSync(obsFile);
    renameSync(saved, obsFile);
  }

  await http
    .delete('/daemon/inbox/agent/learning/episodes?workspaceId=ws-a')
    .set(AUTH)
    .expect(200, { deletedCount: 0 });
  expect(handle.listObservations('ws-a')).toEqual([]);
  expect(existsSync(obsFile)).toBe(false);
});

it('clears persisted observation file on restart when effective mode became off offline and fails closed on corrupt store', async () => {
  const settings = makeLearningSettings({
    mode: 'observe',
    workspaceIds: ['ws-a'],
  });
  const obsFile = resolveInboxObservationsFilePath(auditFilePath);
  const first = makeLearning(settings);
  first.handle.recordObservation(observationFixture);
  expect(existsSync(obsFile)).toBe(true);

  const offSettings = makeLearningSettings({
    mode: 'off',
    workspaceIds: ['ws-a'],
  });
  const restartedOff = makeLearning(offSettings, undefined, () => offSettings);
  expect(restartedOff.handle.listObservations('ws-a')).toEqual([]);
  expect(existsSync(obsFile)).toBe(false);

  writeFileSync(obsFile, '{corrupt', { mode: 0o600 });
  const broken = makeLearning(settings);
  const http = request(await listenForInboxTest(broken.app));
  await http
    .get('/daemon/inbox/agent/learning/observations')
    .set(AUTH)
    .expect(503, { error: 'Inbox learning unavailable' });
});

it('records playbook-less observations without inventing a playbook', () => {
  const settings = makeLearningSettings({ mode: 'observe' });
  const { handle } = makeLearning(settings);
  const { playbookId: _playbookId, ...withoutPlaybook } = observationFixture;
  handle.recordObservation({
    ...withoutPlaybook,
    action: 'defer',
  });
  expect(handle.listObservations('ws-a')).toStrictEqual([
    {
      ...withoutPlaybook,
      action: 'defer',
      recordedAt: LEARNING_TEST_NOW,
    },
  ]);
  expect(handle.listObservations('ws-a')[0]).not.toHaveProperty('playbookId');
  handle.recordObservation(withoutPlaybook);
  handle.recordObservation({ ...observationFixture, action: 'defer' });
  expect(handle.listObservations('ws-a')).toHaveLength(1);
});
