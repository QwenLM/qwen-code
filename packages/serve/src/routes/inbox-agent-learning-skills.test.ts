/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeLearningHarness,
  makeLearningSettings,
} from '../inbox/daemon-agent-learning.test-helper.js';
import { resolveInboxExperienceFilePath } from '../inbox/daemon-agent-learning.js';
import { createInboxExperienceStore } from '../inbox/experience-store.js';
import {
  createInboxSkillDraftService,
  INBOX_MANAGED_SKILL_FILE,
} from '../inbox/skill-draft-service.js';
import {
  INBOX_AGENT_LEARNING_SKILLS_ROUTE_BASE,
  registerInboxAgentLearningSkillsRoutes,
} from './inbox-agent-learning-skills.js';

const base = INBOX_AGENT_LEARNING_SKILLS_ROUTE_BASE;
const headers = { Authorization: 'Bearer primary-token', 'x-gate': 'ok' };

let dir: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'inbox-skills-http-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function setupStandalone() {
  const wsDir = join(dir!, 'ws-a');
  const state = { offline: false, authorized: new Set(['ws-a']) };
  const experienceStore = createInboxExperienceStore({
    file: join(dir!, 'experience.json'),
    isWorkspaceAuthorized: (id) => {
      if (state.offline) throw new Error('storage down');
      return state.authorized.has(id);
    },
  });
  const service = createInboxSkillDraftService({
    experienceStore,
    isLearningEnabled: () => true,
    resolveAuthorizedLocalWorkspace: (id) => {
      if (state.offline) throw new Error('registry down');
      return state.authorized.has(id)
        ? { workspaceId: id, workspaceCwd: wsDir }
        : undefined;
    },
  });
  const app = express();
  app.use(express.json());
  registerInboxAgentLearningSkillsRoutes(app, {
    runtimeToken: 'primary-token',
    strictGate: (req, res, next) => {
      if (req.get('x-gate') === 'ok') next();
      else res.sendStatus(401);
    },
    service,
  });
  return { app, http: request(app), experienceStore, state, wsDir };
}

describe('registerInboxAgentLearningSkillsRoutes', () => {
  it('enforces strictGate, primary credential, and Cache-Control: no-store on every route', async () => {
    const { http } = setupStandalone();

    await http
      .get(`${base}?workspaceId=ws-a`)
      .expect(401)
      .expect('Cache-Control', 'no-store');
    await http
      .get(`${base}?workspaceId=ws-a`)
      .set('x-gate', 'ok')
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .post(`${base}/install`)
      .set('x-gate', 'ok')
      .set('Authorization', 'Bearer wrong')
      .send({})
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .post(`${base}/uninstall`)
      .set('x-gate', 'ok')
      .send({})
      .expect(403)
      .expect('Cache-Control', 'no-store');
  });

  it('rejects malformed query parameters and maps unexpected errors to 503', async () => {
    const { http, state } = setupStandalone();

    for (const query of [
      '',
      '?unknown=1',
      '?workspaceId=ws-a&extra=1',
      '?workspaceId=ws-a&workspaceId=ws-b',
      '?workspaceId=',
    ]) {
      await http
        .get(`${base}${query}`)
        .set(headers)
        .expect(400)
        .expect('Cache-Control', 'no-store');
    }

    state.offline = true;
    await http
      .get(`${base}?workspaceId=ws-a`)
      .set(headers)
      .expect(503, { error: 'Inbox skills unavailable' })
      .expect('Cache-Control', 'no-store');
  });
});

describe('createDaemonInboxLearning skills routes integration', () => {
  it('runs end-to-end preview, install, drift detection, rollback, and rejects SSH/unauthorized workspaces', async () => {
    const home = join(dir!, 'home');
    vi.stubEnv('QWEN_HOME', home);
    const auditFilePath = join(home, 'inbox.audit.json');
    const { app, runtime } = makeLearningHarness({
      home,
      auditFilePath,
      settings: makeLearningSettings({ workspaceIds: ['ws-a', 'ws-ssh'] }),
    });
    const http = request(app);
    const auth = { Authorization: 'Bearer primary-token' };

    // Create an active experience through the experience API.
    const created = (
      await http
        .post('/daemon/inbox/agent/learning/experience')
        .set(auth)
        .send({
          workspaceId: 'ws-a',
          eventKinds: ['pr_attention'],
          prSignals: ['failingCi'],
          title: 'Inspect flaky runner shard',
          guidance: 'Check shard logs before requesting rerun.',
          evidenceEpisodeIds: ['ep-42'],
        })
        .expect(200)
    ).body;

    // SSH and unauthorized workspaces are refused with 403 and no-store.
    await http
      .get(`${base}?workspaceId=ws-ssh`)
      .set(auth)
      .expect(403)
      .expect('Cache-Control', 'no-store');
    await http
      .get(`${base}?workspaceId=ws-b`)
      .set(auth)
      .expect(403)
      .expect('Cache-Control', 'no-store');

    // List drafts for authorized local workspace.
    const listed = (
      await http
        .get(`${base}?workspaceId=ws-a`)
        .set(auth)
        .expect(200)
        .expect('Cache-Control', 'no-store')
    ).body;
    expect(listed.learningEnabled).toBe(true);
    expect(listed.items).toEqual([]);
    expect(listed.drafts).toHaveLength(1);
    expect(listed.drafts[0].eligible).toBe(true);

    // Reject client-supplied content on install.
    await http
      .post(`${base}/install`)
      .set(auth)
      .send({
        workspaceId: 'ws-a',
        experienceId: created.id,
        confirmed: true,
        content: 'forged',
      })
      .expect(400);

    // Confirmed install writes SKILL.md inside workspace .qwen/skills/<slug>/.
    const installRes = (
      await http
        .post(`${base}/install`)
        .set(auth)
        .send({
          workspaceId: 'ws-a',
          experienceId: created.id,
          confirmed: true,
          expectedFingerprint: listed.drafts[0].fingerprint,
        })
        .expect(200)
        .expect('Cache-Control', 'no-store')
    ).body;
    expect(installRes.installed).toBe(true);
    const slug = installRes.skill.slug as string;
    const skillPath = join(
      runtime.workspaceCwd,
      '.qwen',
      'skills',
      slug,
      INBOX_MANAGED_SKILL_FILE,
    );
    expect(existsSync(skillPath)).toBe(true);
    expect(readFileSync(skillPath, 'utf8')).toContain(
      'Check shard logs before requesting rerun.',
    );

    // External modification triggers drift block on uninstall without force.
    writeFileSync(skillPath, 'edited externally\n');
    const drifted = (
      await http.get(`${base}?workspaceId=ws-a`).set(auth).expect(200)
    ).body;
    expect(drifted.items[0].driftStatus).toBe('modified');

    await http
      .post(`${base}/uninstall`)
      .set(auth)
      .send({
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
        expectedContentSha256: installRes.skill.contentSha256,
      })
      .expect(409)
      .expect(({ body }) => {
        expect(body.code).toBe('skill_drifted');
      });

    // Explicit force rollback succeeds cleanly.
    await http
      .post(`${base}/uninstall`)
      .set(auth)
      .send({
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
        expectedContentSha256: installRes.skill.contentSha256,
        expectedActualSha256: drifted.items[0].actualSha256,
        force: true,
      })
      .expect(200, { uninstalled: true, slug, workspaceId: 'ws-a' })
      .expect('Cache-Control', 'no-store');
    expect(
      existsSync(join(runtime.workspaceCwd, '.qwen', 'skills', slug)),
    ).toBe(false);
  });

  it('fails closed with 503 on /learning/skills when learning storage fails startup validation', async () => {
    const home = join(dir!, 'corrupt-home');
    vi.stubEnv('QWEN_HOME', home);
    const auditFilePath = join(home, 'inbox.audit.json');
    const expPath = resolveInboxExperienceFilePath(auditFilePath);
    // Create parent and corrupt experience store file before learning startup.
    const { mkdirSync } = await import('node:fs');
    mkdirSync(home, { recursive: true });
    writeFileSync(expPath, '{corrupt json');

    const { app } = makeLearningHarness({
      home,
      auditFilePath,
      settings: makeLearningSettings(),
    });
    await request(app)
      .get(`${base}?workspaceId=ws-a`)
      .set('Authorization', 'Bearer primary-token')
      .expect(503, { error: 'Inbox learning unavailable' });
    await request(app)
      .post(`${base}/install`)
      .set('Authorization', 'Bearer primary-token')
      .send({ workspaceId: 'ws-a', experienceId: 'exp-1', confirmed: true })
      .expect(503, { error: 'Inbox learning unavailable' });
    await request(app)
      .post(`${base}/uninstall`)
      .set('Authorization', 'Bearer primary-token')
      .send({
        workspaceId: 'ws-a',
        slug: 'inbox-pr-attention-0123456789ab',
        confirmed: true,
      })
      .expect(503, { error: 'Inbox learning unavailable' });
  });
});
