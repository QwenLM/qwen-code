/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  type InboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInboxEpisodeBackfill,
  type BackfillTrustedRuntime,
} from '../inbox/episode-backfill.js';
import { createInboxEpisodeStore } from '../inbox/episode-store.js';
import { registerInboxAgentLearningEpisodeRoutes } from './inbox-agent-learning-episodes.js';
const base = '/daemon/inbox/agent/learning';
const headers = { Authorization: 'Bearer primary-token', 'x-gate': 'yes' };
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'episodes-http-'));
  tempDirs.push(dir);
  const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
  const learning: InboxAgentLearningSettings = {
    ...DEFAULT_INBOX_AGENT_LEARNING,
    enabled: true,
  };
  const state = {
    visible: new Set(['ws-a', 'ws-b']),
    offline: false,
  };
  const projectA = join(dir, 'proj-a');
  const runtimeBaseDir = join(dir, 'runtime');
  mkdirSync(projectA, { recursive: true });
  const runtimeA: BackfillTrustedRuntime = {
    workspaceId: 'ws-a',
    workspaceCwd: projectA,
    trusted: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
  };
  const serviceA = new SessionService(projectA, { runtimeBaseDir });
  const prPath = serviceA.getPrSessionPathForArchiveState(
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'active',
  );
  mkdirSync(dirname(prPath), { recursive: true });
  writeFileSync(
    prPath,
    JSON.stringify({
      prs: [
        {
          number: 77,
          url: 'https://github.com/org/repo-a/pull/77',
          createdAt: '2026-12-21T10:00:00.000Z',
          state: 'merged',
          source: 'create',
        },
      ],
    }),
    { mode: 0o600 },
  );
  const checkVisible = (ws: string) => {
    if (state.offline) throw new Error('storage unavailable');
    return state.visible.has(ws);
  };
  const store = createInboxEpisodeStore({
    file: join(dir, 'episodes.json'),
    visible: checkVisible,
    learning: () => learning,
    now: () => nowMs,
  });
  store.append({
    source: 'live',
    workspaceId: 'ws-a',
    correlationKey: 'k-a-1',
    eventKind: 'pr_attention',
    prSignals: ['failingCi'],
    sessionOwnership: 'developer',
    hadActiveWatch: false,
    policyIds: ['p1'],
    humanAction: 'accept',
    outcome: 'completed',
    summary: 'Episode A1',
    recordedAt: nowMs - 2000,
  });
  store.append({
    source: 'live',
    workspaceId: 'ws-b',
    correlationKey: 'k-b-1',
    eventKind: 'pr_merged_cleanup',
    prSignals: ['merged'],
    sessionOwnership: 'developer',
    hadActiveWatch: false,
    policyIds: [],
    humanAction: 'manual_archive',
    outcome: 'completed',
    summary: 'Episode B1',
    recordedAt: nowMs - 1000,
  });
  const backfill = createInboxEpisodeBackfill({
    store,
    learning: () => learning,
    isWorkspaceAuthorized: checkVisible,
    resolveTrustedRuntime: (ws) => (ws === 'ws-a' ? runtimeA : undefined),
    listWorkspaceDirectories: () => [runtimeA],
    now: () => nowMs,
  });
  const app = express();
  app.use(express.json());
  registerInboxAgentLearningEpisodeRoutes(app, {
    runtimeToken: 'primary-token',
    strictGate: (req, res, next) => {
      if (req.get('x-gate')) next();
      else res.sendStatus(401);
    },
    store,
    backfill,
    isWorkspaceVisible: checkVisible,
  });
  return { http: request(app), state, learning, store };
}
const ONE = counts(1, 1, 0);
function counts(
  scannedSessions: number,
  addedEpisodes: number,
  skippedDuplicates: number,
) {
  return { scannedSessions, addedEpisodes, skippedDuplicates };
}
describe('inbox-agent-learning-episodes routes', () => {
  it('enforces strictGate, primary credential, and Cache-Control: no-store on every route', async () => {
    const { http } = setup();
    await http
      .get(`${base}/episodes`)
      .expect(401)
      .expect('Cache-Control', 'no-store');
    await http
      .get(`${base}/episodes`)
      .set('x-gate', 'yes')
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .post(`${base}/backfill`)
      .set('x-gate', 'yes')
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 })
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .delete(`${base}/episodes`)
      .set('x-gate', 'yes')
      .expect(403)
      .expect('Cache-Control', 'no-store');
  });
  it('lists, paginates, filters, rechecks workspace visibility, and handles errors', async () => {
    const { http, state } = setup();
    const page1 = await http
      .get(`${base}/episodes?limit=1`)
      .set(headers)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].workspaceId).toBe('ws-b');
    expect(page1.body.nextCursor).toBeDefined();
    const page2 = await http
      .get(
        `${base}/episodes?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      )
      .set(headers)
      .expect(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].workspaceId).toBe('ws-a');
    expect(page2.body.nextCursor).toBeUndefined();
    const filtered = await http
      .get(`${base}/episodes?workspaceId=ws-a&eventKind=pr_attention`)
      .set(headers)
      .expect(200);
    expect(filtered.body.items).toHaveLength(1);
    for (const q of [
      'limit=0',
      'limit=101',
      'workspaceId=ws-a&limit=all',
      'eventKind=unknown',
      'cursor=invalid',
      'unknown=1',
    ]) {
      await http.get(`${base}/episodes?${q}`).set(headers).expect(400);
    }
    state.visible.delete('ws-b');
    const afterRevoke = await http
      .get(`${base}/episodes`)
      .set(headers)
      .expect(200);
    expect(afterRevoke.body.items).toHaveLength(1);
    expect(afterRevoke.body.items[0].workspaceId).toBe('ws-a');
    await http
      .get(`${base}/episodes?workspaceId=ws-b`)
      .set(headers)
      .expect(403);
    state.offline = true;
    await http
      .get(`${base}/episodes`)
      .set(headers)
      .expect(503, { error: 'Inbox learning episodes unavailable' });
  });
  it('handles explicit backfill and idempotency with 400/403/503 enforcement', async () => {
    const { http, learning, state } = setup();
    const res1 = await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 })
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(res1.body).toEqual(ONE);
    const res2 = await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 })
      .expect(200);
    expect(res2.body).toEqual(counts(1, 0, 1));
    await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-a'], sinceDays: 91, maxSessions: 10 })
      .expect(400);
    await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10, extra: 1 })
      .expect(400);
    await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-b'], sinceDays: 7, maxSessions: 10 })
      .expect(403);
    learning.enabled = false;
    await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 })
      .expect(403);
    learning.enabled = true;
    state.offline = true;
    await http
      .post(`${base}/backfill`)
      .set(headers)
      .send({ workspaceIds: ['ws-a'], sinceDays: 7, maxSessions: 10 })
      .expect(503);
  });
  it('clears episodes per-workspace or globally with strict validation', async () => {
    const { http, state } = setup();
    await http.delete(`${base}/episodes?extra=1`).set(headers).expect(400);
    await http
      .delete(`${base}/episodes`)
      .set(headers)
      .send({ unexpected: true })
      .expect(400);
    await http
      .delete(`${base}/episodes?workspaceId=ws-denied`)
      .set(headers)
      .expect(403);
    await http
      .delete(`${base}/episodes?workspaceId=ws-a`)
      .set(headers)
      .expect(200, { deletedCount: 1 })
      .expect('Cache-Control', 'no-store');
    const remaining = await http
      .get(`${base}/episodes`)
      .set(headers)
      .expect(200);
    expect(remaining.body.items).toHaveLength(1);
    expect(remaining.body.items[0].workspaceId).toBe('ws-b');
    await http
      .delete(`${base}/episodes`)
      .set(headers)
      .expect(200, { deletedCount: 1 });
    await http.get(`${base}/episodes`).set(headers).expect(200, { items: [] });
    state.offline = true;
    await http
      .delete(`${base}/episodes?workspaceId=ws-a`)
      .set(headers)
      .expect(503);
  });
  it('accepts pagination cursors for maximum-length UTF-8 ids', async () => {
    const { http, store } = setup();
    store.append({
      source: 'live',
      id: '测'.repeat(512),
      workspaceId: 'ws-a',
      correlationKey: 'k-long',
      eventKind: 'pr_attention',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      humanAction: 'none',
      outcome: 'completed',
      summary: 'Long id',
      recordedAt: Date.parse('2026-12-22T12:00:00.000Z') + 1,
    });
    const page = await http
      .get(`${base}/episodes?workspaceId=ws-a&limit=1`)
      .set(headers)
      .expect(200);
    expect(page.body.nextCursor.length).toBeGreaterThan(2048);
    await http
      .get(
        `${base}/episodes?workspaceId=ws-a&limit=1&cursor=${encodeURIComponent(page.body.nextCursor)}`,
      )
      .set(headers)
      .expect(200);
  });
});
