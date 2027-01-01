/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  type InboxAgentLearningSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInboxObservationStore } from '../inbox/observation-store.js';
import { registerInboxAgentLearningObservationRoutes } from './inbox-agent-learning-observations.js';

const endpoint = '/daemon/inbox/agent/learning/observations';
const headers = { Authorization: 'Bearer primary-token', 'x-gate': 'yes' };
const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'observations-http-'));
  tempDirs.push(dir);
  vi.stubEnv('QWEN_HOME', dir);
  let nowMs = Date.parse('2026-12-28T12:00:00.000Z');
  const learning: InboxAgentLearningSettings = {
    ...DEFAULT_INBOX_AGENT_LEARNING,
    enabled: true,
  };
  const state = {
    active: true,
    visible: new Set(['ws-a', 'ws-b']),
    offline: false,
  };
  const file = join(dir, 'inbox.observations.json');
  const store = createInboxObservationStore({
    file,
    readScope: () => {
      if (state.offline) throw new Error('storage unavailable');
      return {
        active: state.active && learning.enabled,
        learning,
        allowedWorkspaceIds: new Set(state.visible),
      };
    },
    now: () => nowMs,
  });

  store.record({
    workspaceId: 'ws-a',
    caseId: '40ad9f80-f74e-49e6-96b4-323860792837',
    caseRevision: 1,
    action: 'dispatch_playbook',
    playbookId: 'maintain_pr',
    prSignals: ['failingCi'],
    usage: {
      configuredModel: 'flash',
      responseModel: 'flash-v2',
      inputTokens: 100,
      outputTokens: 25,
      cacheReadTokens: 30,
    },
  });
  nowMs += 5_000;
  store.record({
    workspaceId: 'ws-b',
    caseId: '8b55a8f6-2f5c-44a4-94be-3d8cc3328e91',
    caseRevision: 2,
    action: 'defer',
    prSignals: ['conflict'],
    usage: {
      configuredModel: 'pro',
      inputTokens: 200,
      outputTokens: 50,
      cacheCreationTokens: 20,
    },
  });

  const app = express();
  registerInboxAgentLearningObservationRoutes(app, {
    runtimeToken: 'primary-token',
    strictGate: (req, res, next) => {
      if (req.get('x-gate')) next();
      else res.sendStatus(401);
    },
    store,
  });
  return { http: request(app), state, file };
}

describe('inbox-agent-learning-observations routes', () => {
  it('enforces strictGate, primary credential, and Cache-Control: no-store', async () => {
    const { http } = setup();
    await http.get(endpoint).expect(401).expect('Cache-Control', 'no-store');
    await http
      .get(endpoint)
      .set('x-gate', 'yes')
      .expect(403, { error: 'Primary daemon credential required' })
      .expect('Cache-Control', 'no-store');
  });

  it('lists, paginates, filters, summarizes, and rechecks workspace scope', async () => {
    const { http, state, file } = setup();

    const page1 = await http
      .get(`${endpoint}?limit=1`)
      .set(headers)
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].workspaceId).toBe('ws-b');
    expect(page1.body.nextCursor).toBeDefined();
    expect(page1.body.summary).toMatchObject({
      totalCount: 2,
      withUsageCount: 2,
      tokens: {
        inputTokens: 300,
        outputTokens: 75,
        cacheReadTokens: 30,
        cacheCreationTokens: 20,
      },
    });

    const page2 = await http
      .get(
        `${endpoint}?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      )
      .set(headers)
      .expect(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].workspaceId).toBe('ws-a');
    expect(page2.body.nextCursor).toBeUndefined();

    const filtered = await http
      .get(`${endpoint}?workspaceId=ws-a`)
      .set(headers)
      .expect(200);
    expect(filtered.body.items).toHaveLength(1);
    expect(filtered.body.summary.totalCount).toBe(1);
    expect(filtered.body.summary.byAction).toEqual({ dispatch_playbook: 1 });

    for (const q of [
      'limit=0',
      'limit=101',
      'limit=abc',
      'cursor=invalid',
      'unknown=1',
      'workspaceId=ws-a&workspaceId=ws-b',
      'workspaceId=%20',
      'workspaceId=%20ws-a',
    ]) {
      await http.get(`${endpoint}?${q}`).set(headers).expect(400);
    }

    state.visible.delete('ws-b');
    await http
      .get(`${endpoint}?workspaceId=ws-b`)
      .set(headers)
      .expect(403, { error: 'Workspace not authorized' });
    expect(readFileSync(file, 'utf8')).not.toContain('ws-b');
    state.visible.add('ws-b');
    const afterRevoke = await http.get(endpoint).set(headers).expect(200);
    expect(afterRevoke.body.items).toHaveLength(1);
    expect(afterRevoke.body.items[0].workspaceId).toBe('ws-a');

    state.active = false;
    const afterOff = await http.get(endpoint).set(headers).expect(200);
    expect(afterOff.body.items).toEqual([]);
    expect(afterOff.body.summary.totalCount).toBe(0);

    state.offline = true;
    await http.get(endpoint).set(headers).expect(503);
  });
});
