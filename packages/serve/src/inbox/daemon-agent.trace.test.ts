/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import { createInboxCaseStore } from './case-store.js';
import { startDaemonInboxAgent } from './daemon-agent.js';
import {
  createInboxEpisodeStore,
  inboxEpisodeUndoCorrelationKey,
  resolveInboxEpisodesFilePath,
} from './episode-store.js';
import type { InboxAgentExecutor, InboxAuditEntry } from './executor.js';
import { listenForInboxTest } from './inbox-fixtures.test-helper.js';

it('traces only visible decisions, sessions, executions and episodes for the exact numbered version', async () => {
  const home = mkdtempSync(join(tmpdir(), 'inbox-trace-'));
  vi.stubEnv('QWEN_HOME', home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const settings = { ...DEFAULT_INBOX_AGENT_SETTINGS, workspaceIds: ['a'] };
  writeFileSync(
    join(home, 'settings.json'),
    JSON.stringify({ serve: { inboxAgent: settings } }),
  );
  const auditFilePath = join(home, 'audit');
  const store = createInboxCaseStore({
    file: `${auditFilePath}.cases`,
    visible: () => true,
    settingsRevision: () => 1,
    canRedirect: () => false,
  });
  const signal = {
    workspaceId: 'a',
    source: { repository: 'github.com/org/repo', pr: 7 },
    title: 'PR',
    summary: 'CI',
    event: { id: 'ci', version: '1' },
  };
  const c = store.ingest(signal).case;
  const plan = store.propose(
    c.id,
    store.analyze(c.id, c.revision).revision,
    {
      action: 'resume_session',
      targetSessionId: 'target',
      settingsRevision: 1,
      reason: 'fix',
      expectedOutcome: 'green',
    },
    [],
    'automatic',
  );
  const decisionId = plan.decision!.id;
  const { key } = store.reserve(c.id, plan.revision, decisionId);
  store.acknowledge(c.id, key, {
    id: 'ack',
    sessionId: 'target',
    turnId: 'turn',
  });
  store.ingest({ ...signal, event: { id: 'ci', version: '2' } });
  const episodes = createInboxEpisodeStore({
    file: resolveInboxEpisodesFilePath(auditFilePath),
    visible: () => true,
    learning: () => ({ ...DEFAULT_INBOX_AGENT_LEARNING, enabled: true }),
    now: Date.now,
  });
  const sample = {
    source: 'live',
    workspaceId: 'a',
    correlationKey: c.correlationKey,
    eventKind: 'pr_attention',
    prSignals: [],
    sessionOwnership: 'none',
    hadActiveWatch: false,
    humanAction: 'accept',
    outcome: 'completed',
    summary: 'private',
    recordedAt: Date.now(),
    caseId: c.id,
    decisionId,
  } as const;
  episodes.append(sample);
  episodes.append({ ...sample, decisionId: 'other' });
  episodes.append({ ...sample, caseId: 'other' });
  episodes.append({
    ...sample,
    caseId: undefined,
    decisionId: undefined,
    correlationKey: inboxEpisodeUndoCorrelationKey('a', 'exec'),
    humanAction: 'undo',
  });
  const audit: InboxAuditEntry = {
    actionId: 'archive',
    executionId: 'exec',
    kind: 'archive_session',
    workspaceId: 'a',
    sessionId: 'archived',
    eventId: 'other',
    eventVersion: '1',
    mergedEvents: [{ eventId: 'ci', eventVersion: '1' }],
    title: 'private',
    status: 'undone',
    executedAt: 1,
    canUndo: false,
  };
  const rt = {
    workspaceId: 'a',
    trusted: true,
    routeFileSystemFactory: { sshWorkspace: false },
  };
  const current = {
    id: 'ci',
    version: '2',
    workspaceId: 'a',
    sessionId: 'source',
    kind: 'pr_attention',
    summary: 'private',
    occurredAt: 1,
    eventNumber: 3,
  };
  const inbox = {
    current: () => [current],
    subscribe: () => () => {},
    prBinding: () => undefined,
    eventByNumber: (eventNumber: number) =>
      eventNumber <= 2
        ? {
            id: 'ci',
            version: String(eventNumber),
            eventNumber,
            workspaceId: 'a',
            sessionId: 'source',
            kind: 'pr_attention' as const,
            summary: 'private',
            occurredAt: 1,
          }
        : undefined,
  };
  const app = express();
  const agent = startDaemonInboxAgent(app, {
    auditFilePath,
    adapters: {},
    inbox,
    registry: {
      list: () => [rt],
      getByWorkspaceId: () => rt,
    } as unknown as WorkspaceRegistry,
    executor: {
      listAudit: () => [
        audit,
        { ...audit, workspaceId: 'b' },
        { ...audit, mergedEvents: undefined },
      ],
    } as unknown as InboxAgentExecutor,
    config: () => ({ env: {} }),
    isClosing: () => false,
    runtimeToken: 'test',
    strictGate(req, res, next) {
      if (req.header('Origin')) res.sendStatus(401);
      else next();
    },
  });
  onTestFinished(agent.stop);
  const api = request(await listenForInboxTest(app));
  const path = '/daemon/inbox/agent/events/1/trace';
  const get = (n: string) =>
    api
      .get(`/daemon/inbox/agent/events/${n}/trace`)
      .set('Authorization', 'Bearer test')
      .expect('Cache-Control', 'no-store');
  await api.get(path).set('Authorization', 'Bearer other').expect(403);
  await get('1').set('Origin', 'https://example.invalid').expect(401);
  for (const n of ['0', '-1', '01', '1.0', '9007199254740992'])
    await get(n).expect(400);
  await get('3').expect(404);
  const result = await get('1').expect(200);
  expect(result.body).toMatchObject({
    eventNumber: 1,
    sessionId: 'source',
    cases: [
      {
        caseId: c.id,
        decisions: [{ id: decisionId, action: 'resume_session' }],
        executions: [{ decisionId, sessionId: 'target', acknowledged: true }],
      },
    ],
    audit: [{ executionId: 'exec', sessionId: 'archived' }],
  });
  expect(result.body.episodes).toHaveLength(2);
  expect(result.body.episodes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ decisionId }),
      expect.objectContaining({ humanAction: 'undo' }),
    ]),
  );
  expect(result.text).not.toContain('private');
  expect(result.text).not.toContain(key);
  expect((await get('2').expect(200)).body).toMatchObject({
    cases: [{ caseId: c.id, decisions: [], executions: [] }],
    audit: [],
    episodes: [],
  });
  rt.routeFileSystemFactory.sshWorkspace = true;
  expect((await get('1').expect(200)).body.episodes).toEqual([]);
  rt.trusted = false;
  await get('1').expect(404);
  rt.trusted = true;
  Reflect.deleteProperty(inbox, 'eventByNumber');
  await get('3').expect(200);
  await get('1').expect(404);
  writeFileSync(join(home, 'settings.json'), '{}');
  await get('3').expect(404);
});
