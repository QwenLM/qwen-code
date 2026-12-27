/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createInboxExperienceStore } from '../inbox/experience-store.js';
import {
  INBOX_AGENT_LEARNING_EXPERIENCE_ROUTE_BASE,
  registerInboxAgentLearningExperienceRoutes,
} from './inbox-agent-learning-experience.js';

const base = INBOX_AGENT_LEARNING_EXPERIENCE_ROUTE_BASE;
const headers = { Authorization: 'Bearer primary-token', 'x-gate': 'ok' };

let dir: string | undefined;

afterEach(() => {
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function setup() {
  dir = mkdtempSync(join(tmpdir(), 'inbox-exp-http-'));
  const authorized = new Set(['ws-a', 'ws-b']);
  const state = { offline: false };
  let clock = 1_700_000_000_000;

  const store = createInboxExperienceStore({
    file: join(dir, 'experience.json'),
    isWorkspaceAuthorized: (ws) => {
      if (state.offline) throw new Error('storage offline');
      return authorized.has(ws);
    },
    now: () => {
      clock += 1000;
      return clock;
    },
  });

  const app = express();
  app.use(express.json());
  registerInboxAgentLearningExperienceRoutes(app, {
    runtimeToken: 'primary-token',
    strictGate: (req, res, next) => {
      if (req.get('x-gate') === 'ok') next();
      else res.sendStatus(401);
    },
    store,
  });

  return { app, http: request(app), authorized, state, store };
}

describe('registerInboxAgentLearningExperienceRoutes', () => {
  it('enforces strictGate, primary credential, and Cache-Control: no-store on every route', async () => {
    const { http } = setup();

    await http.get(base).expect(401).expect('Cache-Control', 'no-store');
    await http
      .get(base)
      .set('x-gate', 'ok')
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .post(base)
      .set('x-gate', 'ok')
      .set('Authorization', 'Bearer wrong')
      .send({})
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .delete(`${base}/nonexistent`)
      .set('x-gate', 'ok')
      .expect(403)
      .expect('Cache-Control', 'no-store');

    await http
      .get(base)
      .set(headers)
      .expect(200, { items: [] })
      .expect('Cache-Control', 'no-store');
  });

  it('supports create, update, filter, delete, and strict validation', async () => {
    const { http } = setup();

    const created = (
      await http
        .post(base)
        .set(headers)
        .send({
          workspaceId: 'ws-a',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          title: 'Shard flake',
          guidance: 'Inspect shard logs before retrying.',
          evidenceEpisodeIds: ['ep-1', 'ep-2'],
        })
        .expect(200)
        .expect('Cache-Control', 'no-store')
    ).body;

    expect(created).toMatchObject({
      workspaceId: 'ws-a',
      eventKinds: ['pr_attention'],
      prSignals: ['failingCi'],
      title: 'Shard flake',
      guidance: 'Inspect shard logs before retrying.',
      evidenceEpisodeIds: ['ep-1', 'ep-2'],
      status: 'active',
    });

    const updated = (
      await http
        .post(base)
        .set(headers)
        .send({
          id: created.id,
          workspaceId: 'ws-a',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi', 'conflict'],
          title: 'Shard flake updated',
          guidance: 'Check conflict first.',
          evidenceEpisodeIds: ['ep-1', 'ep-2', 'ep-3'],
          status: 'disabled',
        })
        .expect(200)
    ).body;

    expect(updated.id).toBe(created.id);
    expect(updated.status).toBe('disabled');
    expect(updated.createdAt).toBe(created.createdAt);
    expect(updated.updatedAt).toBeGreaterThan(created.updatedAt);

    const listed = (
      await http
        .get(`${base}?workspaceId=ws-a&status=disabled`)
        .set(headers)
        .expect(200)
    ).body;
    expect(listed.items).toEqual([updated]);

    expect(
      (await http.get(`${base}?status=active`).set(headers).expect(200)).body
        .items,
    ).toEqual([]);

    // Invalid filters and bodies return 400.
    for (const query of [
      'unknown=1',
      'status=invalid',
      'workspaceId=ws-a&workspaceId=ws-b',
      'workspaceId=',
    ]) {
      await http.get(`${base}?${query}`).set(headers).expect(400);
    }

    await http
      .post(base)
      .set(headers)
      .send({
        workspaceId: 'ws-a',
        eventKinds: ['pr_attention'],
        title: 'Bad',
        guidance: 'Extra field',
        evidenceEpisodeIds: ['ep-1'],
        unexpected: true,
      })
      .expect(400);

    await http.delete(`${base}/%20%20`).set(headers).expect(400);
    await http.delete(`${base}/bad%00id`).set(headers).expect(400);

    await http
      .delete(`${base}/${created.id}`)
      .set(headers)
      .expect(200, { deleted: true })
      .expect('Cache-Control', 'no-store');

    await http.delete(`${base}/${created.id}`).set(headers).expect(404);
  });

  it('rejects dot-segment and ill-formed Unicode ids before storing anything', async () => {
    const { http } = setup();
    const valid = (
      await http
        .post(base)
        .set(headers)
        .send({
          workspaceId: 'ws-a',
          eventKinds: ['turn_errored'],
          title: 'Valid entry',
          guidance: 'Remains listed.',
          evidenceEpisodeIds: ['ep-1'],
        })
        .expect(200)
    ).body;

    for (const id of ['.', '..', '\uD800', 'bad\uDC00id']) {
      await http
        .post(base)
        .set(headers)
        .send({
          id,
          workspaceId: 'ws-a',
          eventKinds: ['turn_errored'],
          title: 'Invalid id',
          guidance: 'Must be rejected.',
          evidenceEpisodeIds: ['ep-1'],
        })
        .expect(400)
        .expect('Cache-Control', 'no-store');
    }

    expect((await http.get(base).set(headers).expect(200)).body.items).toEqual([
      valid,
    ]);

    const emojiId = 'exp-\u{1F600}';
    const created = (
      await http
        .post(base)
        .set(headers)
        .send({
          id: emojiId,
          workspaceId: 'ws-a',
          eventKinds: ['turn_errored'],
          title: 'Well-formed id',
          guidance: 'Allowed and deletable.',
          evidenceEpisodeIds: ['ep-1'],
        })
        .expect(200)
    ).body;
    expect(created.id).toBe(emojiId);
    await http
      .delete(`${base}/${encodeURIComponent(emojiId)}`)
      .set(headers)
      .expect(200, { deleted: true });
  });

  it('rechecks live workspace authorization on every request and returns 503 when unavailable', async () => {
    const { http, authorized, state } = setup();

    const entryA = (
      await http
        .post(base)
        .set(headers)
        .send({
          workspaceId: 'ws-a',
          eventKinds: ['turn_errored'],
          title: 'WS A',
          guidance: 'Only visible when ws-a is authorized.',
          evidenceEpisodeIds: ['ep-a'],
        })
        .expect(200)
    ).body;

    const entryB = (
      await http
        .post(base)
        .set(headers)
        .send({
          workspaceId: 'ws-b',
          eventKinds: ['turn_errored'],
          title: 'WS B',
          guidance: 'Visible for ws-b.',
          evidenceEpisodeIds: ['ep-b'],
        })
        .expect(200)
    ).body;

    // Unauthorized workspace creation returns 403.
    await http
      .post(base)
      .set(headers)
      .send({
        workspaceId: 'ws-untrusted',
        eventKinds: ['turn_errored'],
        title: 'Untrusted',
        guidance: 'Rejected.',
        evidenceEpisodeIds: ['ep-x'],
      })
      .expect(403);

    // Revoke ws-a live.
    authorized.delete('ws-a');

    expect((await http.get(base).set(headers).expect(200)).body.items).toEqual([
      entryB,
    ]);
    await http.get(`${base}?workspaceId=ws-a`).set(headers).expect(403);
    await http
      .post(base)
      .set(headers)
      .send({
        workspaceId: 'ws-a',
        eventKinds: ['turn_errored'],
        title: 'Revoked',
        guidance: 'Rejected.',
        evidenceEpisodeIds: ['ep-a'],
      })
      .expect(403);
    await http.delete(`${base}/${entryA.id}`).set(headers).expect(404);

    // Re-granting trust restores both entries rather than losing ws-a's data.
    authorized.add('ws-a');
    expect((await http.get(base).set(headers).expect(200)).body.items).toEqual([
      entryB,
      entryA,
    ]);
    expect(
      (await http.get(`${base}?workspaceId=ws-a`).set(headers).expect(200)).body
        .items,
    ).toEqual([entryA]);

    // Dependency error maps to 503.
    state.offline = true;
    await http
      .get(base)
      .set(headers)
      .expect(503, { error: 'Inbox experience unavailable' })
      .expect('Cache-Control', 'no-store');
  });
});
