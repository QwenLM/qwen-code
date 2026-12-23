/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  INBOX_AGENT_PLAYBOOK_IDS,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import type { InboxReplayEpisode } from '../inbox/policy-replay.js';
import { tagListener } from '../local-control/listener-identity.js';
import { registerInboxAgentLearningReplayRoutes } from './inbox-agent-learning-replay.js';

function makeValidSettings(workspaceIds: string[] = ['ws-a']) {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'assist' as const,
    workspaceIds,
    modelServiceId: 'model-1',
    session: {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
    },
    policies: [
      {
        id: 'p-ci',
        name: 'Create a session for failing CI',
        enabled: true,
        workspaceIds,
        eventKinds: ['pr_attention' as const],
        prSignals: ['failingCi' as const],
        instructions: '',
        mode: 'assist' as const,
        allowedActions: ['create_session' as const],
        allowedPlaybooks: [],
      },
    ],
  };
}

describe('POST /daemon/inbox/agent/learning/replay', () => {
  it('enforces auth gates, strict validation, workspace authorization, no-store, and zero-side-effect replay', async ({
    onTestFinished,
  }) => {
    const app = express();
    app.use(express.json());

    const episodes: InboxReplayEpisode[] = [
      {
        id: 'ep-1',
        workspaceId: 'ws-a',
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        hadActiveWatch: false,
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
        recordedAt: 1_700_000_000_000,
      },
      {
        id: 'ep-2',
        workspaceId: 'ws-a',
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        hadActiveWatch: false,
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'cancelled',
        recordedAt: 1_700_000_010_000,
      },
      {
        id: 'ep-untrusted',
        workspaceId: 'ws-untrusted',
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        hadActiveWatch: false,
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
        recordedAt: 1_700_000_020_000,
      },
    ];

    const baselineSettings = {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist' as const,
      workspaceIds: ['ws-a'],
      modelServiceId: 'model-1',
      policies: [],
    };
    const episodesBefore = JSON.stringify(episodes);
    const baselineBefore = JSON.stringify(baselineSettings);

    const snapshot = vi.fn(() => ({
      workspaceIds: ['ws-a'],
      baselineSettings,
      episodes,
    }));

    registerInboxAgentLearningReplayRoutes(app, {
      runtimeToken: 'primary-secret',
      strictGate: (req, res, next) => {
        if (req.headers['x-strict'] === '1') next();
        else res.sendStatus(401);
      },
      snapshot,
      now: () => 1_700_000_050_000,
    });

    const server = app.listen(0, '127.0.0.1');
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    tagListener(server, { kind: 'primary' });
    await once(server, 'listening');

    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/daemon/inbox/agent/learning/replay`;
    const candidate = makeValidSettings(['ws-a']);
    const post = (body: unknown, token = 'primary-secret', strict = true) =>
      fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'x-strict': strict ? '1' : '0',
        },
        body: JSON.stringify(body),
      });

    // 401 strictGate failure still sets Cache-Control: no-store
    const r401 = await post({ settings: candidate }, 'primary-secret', false);
    expect(r401.status).toBe(401);
    expect(r401.headers.get('cache-control')).toBe('no-store');

    // 403 wrong credential
    const r403Cred = await post({ settings: candidate }, 'wrong-token');
    expect(r403Cred.status).toBe(403);
    expect(r403Cred.headers.get('cache-control')).toBe('no-store');

    // 400 unknown body field, bad sinceDays, duplicate/empty workspaceIds, invalid candidate settings
    expect((await post({ settings: candidate, extra: true })).status).toBe(400);
    expect((await post({ settings: candidate, sinceDays: 0 })).status).toBe(
      400,
    );
    expect((await post({ settings: candidate, sinceDays: 366 })).status).toBe(
      400,
    );
    expect((await post({ settings: candidate, workspaceIds: [] })).status).toBe(
      400,
    );
    expect(
      (await post({ settings: candidate, workspaceIds: ['ws-a', 'ws-a'] }))
        .status,
    ).toBe(400);
    expect(
      (await post({ settings: candidate, workspaceIds: ['   '] })).status,
    ).toBe(400);
    expect(
      (await post({ settings: candidate, workspaceIds: ['ws-a\n'] })).status,
    ).toBe(400);
    expect((await post({ settings: { mode: 'invalid' } })).status).toBe(400);
    expect(
      (await post({ settings: { ...candidate, extra: true } })).status,
    ).toBe(400);
    const dispatch = {
      ...candidate.policies[0]!,
      allowedActions: ['dispatch_playbook'],
    };
    const postPlaybook = (playbook: string) =>
      post({
        settings: {
          ...candidate,
          policies: [{ ...dispatch, allowedPlaybooks: [playbook] }],
        },
      });
    const invalid = await postPlaybook('unregistered');
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('cache-control')).toBe('no-store');
    expect(
      (
        await post({
          settings: {
            ...candidate,
            policies: [
              { ...candidate.policies[0]!, workspaceIds: ['ws-untrusted'] },
            ],
          },
        })
      ).status,
    ).toBe(400);
    expect(snapshot).not.toHaveBeenCalled();

    const diagnosisId = 'diagnose_pr_readonly';
    const playbookIds: readonly string[] = INBOX_AGENT_PLAYBOOK_IDS;
    const diagnosisRegistered = playbookIds.includes(diagnosisId);
    const diagnosis = await postPlaybook(diagnosisId);
    expect(diagnosis.status).toBe(diagnosisRegistered ? 200 : 400);
    expect(diagnosis.headers.get('cache-control')).toBe('no-store');
    expect(snapshot).toHaveBeenCalledTimes(diagnosisRegistered ? 1 : 0);

    // 403 unauthorized workspace in candidate settings or workspaceIds filter
    expect(
      (await post({ settings: makeValidSettings(['ws-untrusted']) })).status,
    ).toBe(403);
    expect(
      (await post({ settings: candidate, workspaceIds: ['ws-untrusted'] }))
        .status,
    ).toBe(403);

    // 200 valid replay: deterministic, excludes ws-untrusted, flags falsePositiveCount=1
    const r1 = await post({
      settings: candidate,
      workspaceIds: ['ws-a'],
      sinceDays: 7,
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    const report1 = await r1.json();

    const r2 = await post({
      settings: candidate,
      workspaceIds: ['ws-a'],
      sinceDays: 7,
    });
    expect(r2.status).toBe(200);
    const report2 = await r2.json();

    expect(report1).toEqual(report2);
    expect(report1.workspaceIds).toEqual(['ws-a']);
    expect(report1.sampleCount).toBe(2);
    expect(report1.matchedCount).toBe(2);
    expect(report1.eligibleCount).toBe(2);
    expect(report1.exactActionMatchCount).toBe(1);
    expect(report1.falsePositiveCount).toBe(1);
    expect(report1.samples).toMatchObject([
      { baselineAllowed: false, candidateAllowed: true, verdict: 'agree' },
      {
        baselineAllowed: false,
        candidateAllowed: true,
        verdict: 'false_positive',
      },
    ]);
    expect(report1.agreementRate).toBe(0.5);
    expect(report1.computedAt).toBe(1_700_000_050_000);
    expect(
      report1.samples.map((s: { episodeId: string }) => s.episodeId),
    ).toEqual(['ep-1', 'ep-2']);

    const restricted = await post({
      settings: {
        ...candidate,
        session: { ...candidate.session, useWorktree: true },
      },
    });
    expect(restricted.status).toBe(200);
    expect(await restricted.json()).toMatchObject({
      sampleCount: 2,
      eligibleCount: 0,
      exactActionMatchCount: 0,
      falsePositiveCount: 0,
    });

    const registered = await postPlaybook('investigate_pr_ci');
    expect(registered.status).toBe(200);
    expect(await registered.json()).toMatchObject({
      matchedCount: 2,
      eligibleCount: 0,
      falsePositiveCount: 0,
    });

    snapshot.mockReturnValueOnce({
      workspaceIds: [],
      baselineSettings,
      episodes,
    });
    expect((await post({ settings: candidate })).status).toBe(403);

    // Zero side effects on stored episodes or baseline settings
    expect(JSON.stringify(episodes)).toBe(episodesBefore);
    expect(JSON.stringify(baselineSettings)).toBe(baselineBefore);

    // 503 when snapshot dependency fails
    snapshot.mockImplementationOnce(() => {
      throw new Error('store unavailable');
    });
    const r503 = await post({ settings: candidate });
    expect(r503.status).toBe(503);
    expect(r503.headers.get('cache-control')).toBe('no-store');
  });

  it('rejects a non-primary listener even with a valid primary token', async ({
    onTestFinished,
  }) => {
    const app = express();
    app.use(express.json());
    const snapshot = vi.fn(() => ({
      workspaceIds: ['ws-a'],
      baselineSettings: DEFAULT_INBOX_AGENT_SETTINGS,
      episodes: [],
    }));
    registerInboxAgentLearningReplayRoutes(app, {
      runtimeToken: 'primary-secret',
      strictGate: (_req, _res, next) => next(),
      snapshot,
    });
    const server = app.listen(0, '127.0.0.1');
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    tagListener(server, { kind: 'local-control' });
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/daemon/inbox/agent/learning/replay`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer primary-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ settings: makeValidSettings() }),
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(snapshot).not.toHaveBeenCalled();
  });
});
