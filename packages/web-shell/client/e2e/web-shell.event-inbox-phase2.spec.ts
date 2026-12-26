/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/event-inbox-phase2-e2e/project';

function createBaseSessions() {
  return [
    {
      sessionId: 'idle-session',
      displayName: 'Baseline chat',
      hasActivePrompt: false,
      workspaceCwd,
      clientCount: 1,
      updatedAt: '2026-12-22T10:00:00.000Z',
      branch: { name: 'main', baseBranch: 'main' },
    },
  ];
}

const basePolicy = {
  id: 'p1',
  name: 'CI triage',
  enabled: true,
  workspaceIds: ['project'],
  eventKinds: ['pr_attention'],
  prSignals: ['failingCi'],
  instructions: 'Diagnose CI failures',
  mode: 'assist' as const,
  allowedActions: ['dispatch_playbook' as const],
  allowedPlaybooks: ['diagnose_pr_readonly'],
};

const baseSettings = {
  mode: 'assist' as const,
  modelServiceId: 'model1',
  workspaceIds: ['project'],
  instructions: 'Stay read-only on diagnosis',
  session: {
    strategy: 'prefer_existing' as const,
    allowCreate: false,
    useWorktree: false,
    archive: 'never' as const,
    archiveDelayMinutes: 30,
  },
  limits: {
    maxConcurrentTasks: 3,
    maxTasksPerWorkspace: 2,
    maxConcurrentDecisions: 2,
    maxModelCallsPerHour: 60,
    maxNewSessionsPerDay: 10,
    maxAttemptsPerCase: 2,
  },
  knowledge: [],
  policies: [basePolicy],
  learning: {
    enabled: true,
    maxEpisodes: 2000,
    retentionDays: 90,
    minPatternSupport: 5,
    minAgreementRate: 0.8,
  },
};

const sampleEpisode = {
  id: 'ep-1',
  source: 'live' as const,
  workspaceId: 'project',
  correlationKey: 'pr:42',
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  sessionOwnership: 'developer' as const,
  hadActiveWatch: true,
  proposedAction: 'dispatch_playbook' as const,
  proposedPlaybook: 'diagnose_pr_readonly',
  proposedMode: 'assist' as const,
  policyIds: ['p1'],
  humanAction: 'reject' as const,
  outcome: 'escalated' as const,
  caseId: 'case-1',
  decisionId: 'dec-1',
  summary: 'Operator rejected mirror flake diagnosis',
  recordedAt: 1730000000000,
};

const sampleReplayReport = {
  id: 'rep-1',
  corpusDigest: 'a'.repeat(64),
  workspaceIds: ['project'],
  sampleCount: 6,
  matchedCount: 5,
  eligibleCount: 4,
  agreementRate: 0.83,
  exactActionMatchCount: 4,
  falsePositiveCount: 2,
  conflictCount: 0,
  estimatedHumanDelta: -3,
  estimatedCallsSaved: 1,
  modeShiftCounts: {
    toOff: 0,
    toObserve: 2,
    toAssist: 1,
    toAutomatic: 0,
    unchanged: 3,
  },
  samples: [
    {
      episodeId: 'ep-1',
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      baselineMode: 'assist' as const,
      candidateMode: 'observe' as const,
      baselineAllowed: true,
      candidateAllowed: true,
      humanAction: 'reject' as const,
      verdict: 'false_positive' as const,
    },
  ],
  computedAt: 1730000005000,
};

const viewports = [
  { label: 'desktop', width: 1360, height: 900 },
  { label: 'mobile', width: 390, height: 844 },
] as const;

for (const vp of viewports) {
  test(`Inbox Agent Phase 2 ${vp.label} (${vp.width}x${vp.height}): learning proposals, S11 replay, experience, backfill, two-step manage, and 0px overflow`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await installMockDaemon(
      page,
      createWebShellDaemonScenario({
        workspaceCwd,
        sessionId: 'idle-session',
        sessions: createBaseSessions(),
        capabilities: {
          workspaces: [
            { id: 'project', cwd: workspaceCwd, trusted: true, primary: true },
          ],
        },
      }),
      { baseURL: String(testInfo.project.use.baseURL) },
    );

    let revision = 1;
    let proposalStatus: 'pending' | 'accepted' | 'rolled_back' = 'pending';
    let firstDecideConflict = true;
    const experiences: Array<{
      id: string;
      workspaceId: string;
      eventKinds: string[];
      prSignals?: string[];
      title: string;
      guidance: string;
      evidenceEpisodeIds: string[];
      status: 'active' | 'stale' | 'disabled';
      createdAt: number;
      updatedAt: number;
    }> = [
      {
        id: 'exp-1',
        workspaceId: 'project',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Ignore transient mirror errors',
        guidance: 'Wait for retry before escalating mirror CI flakes.',
        evidenceEpisodeIds: ['ep-1'],
        status: 'active',
        createdAt: 1730000001000,
        updatedAt: 1730000002000,
      },
    ];
    let episodes = [sampleEpisode];
    const decideBodies: unknown[] = [];
    const applyBodies: unknown[] = [];

    const currentSettingsView = () => ({
      revision,
      settings: baseSettings,
      workspaceIds: ['project'],
      modelServiceIds: ['model1'],
    });
    const currentProposal = () => ({
      id: 'prop-1',
      kind: 'tighten_policy' as const,
      workspaceId: 'project',
      status: proposalStatus,
      targetPolicyId: 'p1',
      draftPolicy: { ...basePolicy, mode: 'observe' as const },
      rationale: 'Repeated rejections on failingCi mirror flakes.',
      evidenceEpisodeIds: ['ep-1'],
      supportCount: 6,
      agreementRate: 0.83,
      contradictionCount: 1,
      replaySummary: {
        id: sampleReplayReport.id,
        corpusDigest: sampleReplayReport.corpusDigest,
        sampleCount: sampleReplayReport.sampleCount,
        matchedCount: sampleReplayReport.matchedCount,
        eligibleCount: sampleReplayReport.eligibleCount,
        agreementRate: sampleReplayReport.agreementRate,
        exactActionMatchCount: sampleReplayReport.exactActionMatchCount,
        falsePositiveCount: sampleReplayReport.falsePositiveCount,
        conflictCount: sampleReplayReport.conflictCount,
        estimatedHumanDelta: sampleReplayReport.estimatedHumanDelta,
        estimatedCallsSaved: sampleReplayReport.estimatedCallsSaved,
        modeShiftCounts: sampleReplayReport.modeShiftCounts,
        computedAt: sampleReplayReport.computedAt,
      },
      settingsRevision: revision,
      previousPolicy: basePolicy,
      createdAt: 1730000001000,
      updatedAt: 1730000002000,
    });

    await page.route('**/daemon/inbox/agent', (route) =>
      route.fulfill({
        json: { models: [{ id: 'model1', label: 'Model 1' }], messages: [] },
      }),
    );
    await page.route('**/daemon/inbox/agent/**', (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const sub = url.pathname.replace(/^.*\/daemon\/inbox\/agent/, '');
      const method = req.method();
      const reply = (json: unknown, status = 200) =>
        route.fulfill({ status, json });

      if (sub === '/settings' && method === 'GET') {
        return reply(currentSettingsView());
      }
      if (sub === '/status' && method === 'GET') {
        return reply({
          mode: 'assist',
          queued: 0,
          running: 0,
          callsLastHour: 2,
          createdLastDay: 0,
        });
      }
      if (sub === '/cases' && method === 'GET') {
        return reply({ items: [] });
      }
      if (sub === '/learning/proposals' && method === 'GET') {
        const statusFilter = url.searchParams.get('status');
        const p = currentProposal();
        return reply({
          items: !statusFilter || statusFilter === p.status ? [p] : [],
        });
      }
      if (sub === '/learning/proposals/prop-1/decide' && method === 'POST') {
        decideBodies.push(req.postDataJSON());
        if (firstDecideConflict) {
          firstDecideConflict = false;
          revision = 2;
          return reply({ error: 'stale revision' }, 409);
        }
        proposalStatus = 'accepted';
        revision += 1;
        return reply({
          proposal: currentProposal(),
          settingsView: currentSettingsView(),
        });
      }
      if (sub === '/learning/proposals/prop-1/rollback' && method === 'POST') {
        proposalStatus = 'rolled_back';
        revision += 1;
        return reply({
          proposal: currentProposal(),
          settingsView: currentSettingsView(),
        });
      }
      if (sub === '/learning/replay' && method === 'POST') {
        return reply(sampleReplayReport);
      }
      if (sub === '/learning/experience' && method === 'GET') {
        const st = url.searchParams.get('status');
        return reply({
          items: st ? experiences.filter((e) => e.status === st) : experiences,
        });
      }
      if (sub === '/learning/experience' && method === 'POST') {
        const body = req.postDataJSON() as {
          id?: string;
          workspaceId: string;
          eventKinds: string[];
          prSignals?: string[];
          title: string;
          guidance: string;
          evidenceEpisodeIds?: string[];
          status?: 'active' | 'stale' | 'disabled';
        };
        const existingIdx = body.id
          ? experiences.findIndex((e) => e.id === body.id)
          : -1;
        const saved = {
          id: body.id ?? `exp-${experiences.length + 1}`,
          workspaceId: body.workspaceId,
          eventKinds: body.eventKinds,
          ...(body.prSignals ? { prSignals: body.prSignals } : {}),
          title: body.title,
          guidance: body.guidance,
          evidenceEpisodeIds: body.evidenceEpisodeIds ?? [],
          status: body.status ?? 'active',
          createdAt: 1730000003000,
          updatedAt: 1730000004000,
        };
        if (existingIdx >= 0) experiences[existingIdx] = saved;
        else experiences.push(saved);
        return reply(saved);
      }
      if (sub.startsWith('/learning/experience/') && method === 'DELETE') {
        const id = decodeURIComponent(
          sub.slice('/learning/experience/'.length),
        );
        const idx = experiences.findIndex((e) => e.id === id);
        if (idx >= 0) experiences.splice(idx, 1);
        return reply({ deleted: true });
      }
      if (sub === '/learning/episodes' && method === 'GET') {
        return reply({ items: episodes });
      }
      if (sub === '/learning/backfill' && method === 'POST') {
        return reply({
          scannedSessions: 8,
          addedEpisodes: 3,
          skippedDuplicates: 5,
        });
      }
      if (sub === '/learning/episodes' && method === 'DELETE') {
        const deletedCount = episodes.length;
        episodes = [];
        return reply({ deletedCount });
      }
      if (sub === '/manage' && method === 'POST') {
        const body = req.postDataJSON() as { message: string };
        if (body.message.toLowerCase().includes('why')) {
          return reply({
            kind: 'answer',
            answer: 'Policy p1 matched case-1 due to failingCi.',
            citations: {
              caseIds: ['case-1'],
              episodeIds: ['ep-1'],
              policyIds: ['p1'],
            },
          });
        }
        return reply({
          kind: 'proposal',
          proposal: {
            id: 'mp-1',
            settingsRevision: 7,
            operation: 'upsert_policy',
            summary: 'Tighten p1 to observe mode',
            diffPreview: '- mode: assist\n+ mode: observe',
            replayReport: sampleReplayReport,
            expiresAt: Date.now() + 600_000,
          },
        });
      }
      if (sub === '/manage/apply' && method === 'POST') {
        applyBodies.push(req.postDataJSON());
        revision += 1;
        return reply({
          applied: true,
          settingsView: currentSettingsView(),
        });
      }
      return route.fulfill({ status: 404, json: {} });
    });

    const assertZeroOverflow = async () => {
      const regionOverflow = await page
        .getByRole('region', { name: 'Inbox Agent' })
        .evaluate((el) => el.scrollWidth - el.clientWidth);
      const docOverflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      );
      expect(regionOverflow).toBeLessThanOrEqual(1);
      expect(docOverflow).toBeLessThanOrEqual(1);
    };

    await page.goto('/event-inbox');
    const agent = page.getByRole('region', { name: 'Inbox Agent' });
    await expect(agent).toBeVisible();

    // Open Learning tab
    await agent.getByTestId('inbox-scheduler-tab-learning').click();
    const scope = {
      workspaceId: 'project',
      eventKind: 'pr_attention',
      prSignal: 'failingCi',
    };
    const item = { ...scope, routine: 'maintenance', preference: 'flash' };
    const input = { ...scope, source: 'user_preference', text: '维护用 Flash' };
    const token = 'a'.repeat(64);
    const version = 'bb0645b1-bd36-41aa-a366-c927093dbfb9';
    const writes: unknown[] = [];
    await page.route('**/daemon/inbox/agent/manage/knowledge/*', (route) => {
      const req = route.request();
      const body: unknown = req.postDataJSON();
      if (req.url().endsWith('/list')) {
        expect(body).toEqual({ workspaceId: 'project' });
        return route.fulfill({
          json: { revision: version, items: writes.length === 1 ? [item] : [] },
        });
      }
      if (req.url().endsWith('/preview')) {
        expect(body).toEqual(input);
        return route.fulfill({
          json: {
            token,
            drafts: [
              {
                ...item,
                source: input.source,
                status: 'draft',
                grantsAuthority: false,
                untrusted: true,
                supportCount: 0,
                evidenceFingerprints: [],
                fingerprint: 'b'.repeat(64),
                reviewReason: null,
                confidence: 'explicit',
              },
            ],
          },
        });
      }
      writes.push(body);
      return route.fulfill({
        json: req.url().endsWith('/save') ? { saved: true } : { revoked: true },
      });
    });
    const filter = agent.getByLabel('Filter by project');
    await filter.selectOption('project');
    await agent
      .locator('select')
      .filter({ hasText: 'Any PR signal' })
      .selectOption('failingCi');
    const preference = agent.getByRole('textbox', {
      name: 'PR model preferences',
    });
    await preference.fill(input.text);
    await agent.getByText('Preview preference', { exact: true }).click();
    await expect(
      agent.getByText('Maintenance · Flash', { exact: true }),
    ).toBeVisible();
    await expect(agent).not.toContainText(token);
    expect(writes).toEqual([]);
    await assertZeroOverflow();
    await agent.getByText('Confirm save', { exact: true }).click();
    await expect(preference).toHaveValue('');
    const savedPreference = agent.getByText('Failing CI · Maintenance · Flash');
    await expect(savedPreference).toBeVisible();
    await agent.getByText('Revoke', { exact: true }).click();
    expect(writes).toEqual([{ preview: input, token, confirmed: true }]);
    await assertZeroOverflow();
    await agent.getByText('Confirm revocation', { exact: true }).click();
    await expect(savedPreference).toHaveCount(0);
    await expect(preference).toBeEnabled();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual({ item, revision: version, confirmed: true });
    await filter.selectOption('');
    const proposalCard = agent.getByTestId('inbox-proposal-card-prop-1');
    await expect(proposalCard).toBeVisible();
    await expect(
      proposalCard.getByTestId('inbox-learning-fp-badge'),
    ).toContainText('2');

    // Run S11 live replay and inspect samples
    await proposalCard
      .getByRole('button', { name: 'Run S11 replay', exact: true })
      .click();
    await expect(
      proposalCard.getByTestId('inbox-learning-replay-samples'),
    ).toContainText('False positive');
    await assertZeroOverflow();

    // First Accept hits 409 conflict -> refreshes to revision 2 without replaying
    await proposalCard
      .getByRole('button', { name: 'Accept', exact: true })
      .click();
    await expect(agent.getByTestId('inbox-learning-notice')).toContainText(
      '409',
    );
    expect(decideBodies).toEqual([
      {
        settingsRevision: 1,
        choice: 'accept',
        expectedReplayId: 'rep-1',
      },
    ]);

    // Second Accept uses refreshed revision 2 and succeeds -> Rollback works
    await proposalCard
      .getByRole('button', { name: 'Accept', exact: true })
      .click();
    await expect(agent.getByTestId('inbox-learning-notice')).toContainText(
      'Proposal accepted',
    );
    expect(decideBodies[1]).toEqual({
      settingsRevision: 2,
      choice: 'accept',
      expectedReplayId: 'rep-1',
    });

    await agent.getByLabel('Proposal status').selectOption('accepted');
    await expect(proposalCard).toBeVisible();
    await proposalCard
      .getByRole('button', { name: 'Rollback', exact: true })
      .click();
    await expect(agent.getByTestId('inbox-learning-notice')).toContainText(
      'rolled back',
    );

    // Experience CRUD + Backfill + Clear
    const expCard = agent.getByTestId('inbox-experience-card-exp-1');
    await expect(expCard).toContainText('ep-1');
    await expCard.getByText('Preview SKILL.md draft').press('Enter');
    const download = expCard.getByRole('link', {
      name: 'Download draft (not installed)',
    });
    await expect(download).toBeVisible();
    await assertZeroOverflow();
    const downloaded = page.waitForEvent('download');
    await download.click();
    const file = await downloaded;
    expect(file.suggestedFilename()).toBe('SKILL.md');
    const draft = await readFile(await file.path(), 'utf8');
    expect(draft).toBe(await expCard.locator('pre').textContent());
    expect(draft).toContain(experiences[0]!.guidance);
    expect(draft).not.toContain('ep-1');
    await expCard.getByRole('button', { name: 'Stale', exact: true }).click();
    await expect(expCard).toContainText('Stale');
    await expect(download).toHaveCount(0);

    const backfill = agent.getByTestId('inbox-backfill-panel');
    await backfill
      .getByRole('button', { name: 'Backfill history', exact: true })
      .click();
    await expect(agent.getByTestId('inbox-backfill-result')).toContainText('8');
    await assertZeroOverflow();

    // Two-step conversational management via bottom Manage bar
    const manageBar = agent.getByTestId('inbox-manage-bar');
    const manageInput = manageBar.getByLabel('Manage policies and learning');
    await manageInput.fill('Why did p1 fire?');
    await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(manageBar.getByTestId('inbox-manage-answer')).toContainText(
      'Policy p1 matched case-1',
    );
    await expect(manageBar.getByTestId('inbox-manage-citations')).toContainText(
      'case:case-1',
    );
    expect(applyBodies).toHaveLength(0);

    await manageInput.fill('Tighten p1 to observe');
    await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
    const manageProposal = manageBar.getByTestId('inbox-manage-proposal');
    await expect(manageProposal).toContainText('Tighten p1 to observe');
    await expect(
      manageProposal.getByTestId('inbox-learning-fp-badge'),
    ).toContainText('2');
    expect(applyBodies).toHaveLength(0);
    await assertZeroOverflow();

    await manageProposal
      .getByRole('button', { name: 'Cancel', exact: true })
      .click();
    await expect(manageBar.getByTestId('inbox-manage-proposal')).toHaveCount(0);
    expect(applyBodies).toHaveLength(0);

    await manageInput.fill('Tighten p1 to observe');
    await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(manageBar.getByTestId('inbox-manage-proposal')).toContainText(
      'Tighten p1 to observe',
    );
    await manageProposal
      .getByRole('button', { name: 'Confirm & apply', exact: true })
      .click();
    await expect(manageBar.getByTestId('inbox-manage-notice')).toContainText(
      'Change applied',
    );
    expect(applyBodies).toEqual([{ proposalId: 'mp-1', settingsRevision: 7 }]);
    await assertZeroOverflow();
  });

  test(`Inbox Agent Phase 2 ${vp.label} (${vp.width}x${vp.height}): gracefully hides Learning & Manage when Phase 1 daemon returns 404`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await installMockDaemon(
      page,
      createWebShellDaemonScenario({
        workspaceCwd,
        sessionId: 'idle-session',
        sessions: createBaseSessions(),
        capabilities: {
          workspaces: [
            { id: 'project', cwd: workspaceCwd, trusted: true, primary: true },
          ],
        },
      }),
      { baseURL: String(testInfo.project.use.baseURL) },
    );
    await page.route('**/daemon/inbox/agent', (route) =>
      route.fulfill({
        json: { models: [{ id: 'model1', label: 'Model 1' }], messages: [] },
      }),
    );
    await page.route('**/daemon/inbox/agent/**', (route) => {
      const sub = new URL(route.request().url()).pathname.replace(
        /^.*\/daemon\/inbox\/agent/,
        '',
      );
      if (sub === '/settings') {
        const { learning: _omit, ...phase1Settings } = baseSettings;
        return route.fulfill({
          json: {
            revision: 1,
            settings: phase1Settings,
            workspaceIds: ['project'],
            modelServiceIds: ['model1'],
          },
        });
      }
      if (sub === '/status') {
        return route.fulfill({
          json: {
            mode: 'assist',
            queued: 0,
            running: 0,
            callsLastHour: 0,
            createdLastDay: 0,
          },
        });
      }
      if (sub === '/cases') return route.fulfill({ json: { items: [] } });
      return route.fulfill({ status: 404, json: {} });
    });

    await page.goto('/event-inbox');
    const agent = page.getByRole('region', { name: 'Inbox Agent' });
    await expect(agent).toBeVisible();
    await expect(
      agent.getByRole('button', { name: 'Needs my decision', exact: true }),
    ).toBeVisible();
    await expect(
      agent.getByRole('button', { name: 'Settings', exact: true }),
    ).toBeVisible();
    await expect(agent.getByTestId('inbox-scheduler-tab-learning')).toHaveCount(
      0,
    );
    await expect(agent.getByTestId('inbox-manage-bar')).toHaveCount(0);
  });
}

interface ManageScenarioOptions {
  experienceItems?: () => Record<string, unknown>[];
  experienceUpsertBodies?: unknown[];
  onExperienceUpsert?: (body: unknown) => void;
  proposal?: Record<string, unknown>;
  onApply?: (body: unknown) => void;
  failEpisodesOnCall?: number;
  failExperienceGet?: () => boolean;
}

async function installManageScenario(
  page: Page,
  baseURL: string,
  options: ManageScenarioOptions = {},
) {
  await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'idle-session',
      sessions: createBaseSessions(),
      capabilities: {
        workspaces: [
          { id: 'project', cwd: workspaceCwd, trusted: true, primary: true },
        ],
      },
    }),
    { baseURL },
  );
  const applyBodies: unknown[] = [];
  let episodesCalls = 0;
  const settingsView = (revision: number) => ({
    revision,
    settings: baseSettings,
    workspaceIds: ['project'],
    modelServiceIds: ['model1'],
  });
  await page.route('**/daemon/inbox/agent', (route) =>
    route.fulfill({
      json: { models: [{ id: 'model1', label: 'Model 1' }], messages: [] },
    }),
  );
  await page.route('**/daemon/inbox/agent/**', (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const sub = url.pathname.replace(/^.*\/daemon\/inbox\/agent/, '');
    const method = req.method();
    const reply = (json: unknown, status = 200) =>
      route.fulfill({ status, json });
    if (sub === '/settings' && method === 'GET') return reply(settingsView(4));
    if (sub === '/status' && method === 'GET') {
      return reply({
        mode: 'assist',
        queued: 0,
        running: 0,
        callsLastHour: 1,
        createdLastDay: 0,
      });
    }
    if (sub === '/cases' && method === 'GET') return reply({ items: [] });
    if (sub === '/learning/proposals' && method === 'GET') {
      return reply({ items: [] });
    }
    if (sub === '/learning/experience' && method === 'GET') {
      if (options.failExperienceGet?.()) {
        return reply({ error: 'boom' }, 500);
      }
      return reply({ items: options.experienceItems?.() ?? [] });
    }
    if (sub === '/learning/experience' && method === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>;
      options.experienceUpsertBodies?.push(body);
      options.onExperienceUpsert?.(body);
      return reply({
        ...(typeof body.id === 'string' ? { id: body.id } : { id: 'exp-new' }),
        workspaceId:
          typeof body.workspaceId === 'string' ? body.workspaceId : 'project',
        eventKinds: body.eventKinds ?? ['pr_attention'],
        ...(Array.isArray(body.prSignals) ? { prSignals: body.prSignals } : {}),
        title: body.title ?? '',
        guidance: body.guidance ?? '',
        evidenceEpisodeIds: Array.isArray(body.evidenceEpisodeIds)
          ? body.evidenceEpisodeIds
          : [],
        status: body.status ?? 'active',
        createdAt: 1730000001000,
        updatedAt: 1730000002000,
      });
    }
    if (sub === '/learning/episodes' && method === 'GET') {
      episodesCalls += 1;
      if (episodesCalls === options.failEpisodesOnCall) {
        return reply({ error: 'boom' }, 500);
      }
      return reply({ items: [] });
    }
    if (sub === '/manage' && method === 'POST') {
      return reply({
        kind: 'proposal',
        proposal: options.proposal ?? {
          id: 'mp-landscape',
          settingsRevision: 9,
          operation: 'upsert_policy',
          summary: 'Tighten p1 to observe mode',
          diffPreview: '- mode: assist\n+ mode: observe',
          replayReport: sampleReplayReport,
          expiresAt: Date.now() + 600_000,
        },
      });
    }
    if (sub === '/manage/apply' && method === 'POST') {
      const body = req.postDataJSON();
      applyBodies.push(body);
      options.onApply?.(body);
      return reply({ applied: true, settingsView: settingsView(5) });
    }
    return route.fulfill({ status: 404, json: {} });
  });
  return { applyBodies };
}

test('Inbox Agent Phase 2 landscape (844x390): manage confirmation stays reachable without horizontal overflow', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 844, height: 390 });
  const { applyBodies } = await installManageScenario(
    page,
    String(testInfo.project.use.baseURL),
  );

  await page.goto('/event-inbox');
  const agent = page.getByRole('region', { name: 'Inbox Agent' });
  await expect(agent).toBeVisible();
  const manageBar = agent.getByTestId('inbox-manage-bar');
  await manageBar
    .getByLabel('Manage policies and learning')
    .fill('Tighten p1 to observe');
  await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
  const proposal = manageBar.getByTestId('inbox-manage-proposal');
  await expect(proposal).toBeVisible();
  const confirm = proposal.getByRole('button', {
    name: 'Confirm & apply',
    exact: true,
  });
  const cancel = proposal.getByRole('button', { name: 'Cancel', exact: true });
  await expect(confirm).toBeVisible();
  await expect(cancel).toBeVisible();
  for (const button of [confirm, cancel]) {
    const box = await button.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(390);
    expect(box!.x + box!.width).toBeLessThanOrEqual(844);
  }
  const docOverflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(docOverflow).toBeLessThanOrEqual(1);

  await confirm.click();
  await expect(manageBar.getByTestId('inbox-manage-notice')).toContainText(
    'Change applied',
  );
  expect(applyBodies).toEqual([
    { proposalId: 'mp-landscape', settingsRevision: 9 },
  ]);
});

for (const language of ['en', 'ru'] as const) {
  test(`Inbox Agent Phase 2 short landscape (568x320, ${language}): proposal details scroll and actions stay clickable`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 568, height: 320 });
    const { applyBodies } = await installManageScenario(
      page,
      String(testInfo.project.use.baseURL),
    );

    await page.goto(`/event-inbox?language=${language}`);
    const manageBar = page.getByTestId('inbox-manage-bar');
    await expect(manageBar).toBeVisible();
    await manageBar.locator('input[aria-label]').fill('Tighten p1 to observe');
    await manageBar.locator('button[type="submit"]').click();
    const proposal = manageBar.getByTestId('inbox-manage-proposal');
    await expect(proposal).toBeVisible();

    const body = proposal.getByTestId('inbox-manage-proposal-body');
    const bodyMetrics = await body.evaluate((el) => ({
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }));
    expect(bodyMetrics.clientHeight).toBeGreaterThanOrEqual(48);
    expect(bodyMetrics.scrollHeight).toBeGreaterThan(bodyMetrics.clientHeight);

    const warning = proposal.getByTestId('inbox-learning-fp-badge');
    await warning.scrollIntoViewIfNeeded();
    await expect(warning).toBeVisible();
    const warningBox = await warning.boundingBox();
    expect(warningBox).not.toBeNull();
    expect(warningBox!.y).toBeGreaterThanOrEqual(0);
    expect(warningBox!.y + warningBox!.height).toBeLessThanOrEqual(320);

    const confirm = proposal.getByTestId('inbox-manage-confirm');
    const cancel = proposal.getByTestId('inbox-manage-cancel');
    for (const button of [confirm, cancel]) {
      await button.scrollIntoViewIfNeeded();
      const hit = await button.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const target = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2,
        );
        return {
          hitSelf: target === el || el.contains(target),
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
        };
      });
      expect(hit.hitSelf).toBe(true);
      expect(hit.top).toBeGreaterThanOrEqual(0);
      expect(hit.bottom).toBeLessThanOrEqual(320);
      expect(hit.left).toBeGreaterThanOrEqual(0);
      expect(hit.right).toBeLessThanOrEqual(568);
    }

    const docOverflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(docOverflow).toBeLessThanOrEqual(1);

    await confirm.click();
    await expect(manageBar.getByTestId('inbox-manage-notice')).toBeVisible();
    expect(applyBodies).toEqual([
      { proposalId: 'mp-landscape', settingsRevision: 9 },
    ]);
  });
}

test('Inbox Agent Phase 2: manage-bar disable is not reverted by an open experience edit form', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  let experienceStatus: 'active' | 'disabled' = 'active';
  const experienceUpsertBodies: unknown[] = [];
  await installManageScenario(page, String(testInfo.project.use.baseURL), {
    experienceItems: () => [
      {
        id: 'exp-1',
        workspaceId: 'project',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Ignore transient mirror errors',
        guidance: 'Wait for retry before escalating.',
        evidenceEpisodeIds: ['ep-1'],
        status: experienceStatus,
        createdAt: 1730000001000,
        updatedAt: 1730000002000,
      },
    ],
    experienceUpsertBodies,
    proposal: {
      id: 'mp-exp',
      settingsRevision: 9,
      operation: 'update_experience',
      summary: 'Disable exp-1',
      diffPreview: '- status: active\n+ status: disabled',
      expiresAt: Date.now() + 600_000,
    },
    onApply: () => {
      experienceStatus = 'disabled';
    },
  });

  await page.goto('/event-inbox?language=en');
  const agent = page.getByRole('region', { name: 'Inbox Agent' });
  await expect(agent).toBeVisible();
  await agent.getByTestId('inbox-scheduler-tab-learning').click();
  const expCard = agent.getByTestId('inbox-experience-card-exp-1');
  await expect(expCard).toBeVisible();
  await expect(expCard).toContainText('Active');
  await expCard.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = agent.getByTestId('inbox-experience-form');
  await expect(form).toBeVisible();
  await form.getByLabel('Title').fill('New title');

  const manageBar = agent.getByTestId('inbox-manage-bar');
  await manageBar
    .getByLabel('Manage policies and learning')
    .fill('Disable exp-1');
  await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
  const proposal = manageBar.getByTestId('inbox-manage-proposal');
  await expect(proposal).toBeVisible();
  await proposal.getByTestId('inbox-manage-confirm').click();
  await expect(expCard).toContainText('Disabled');

  await form
    .getByRole('button', { name: 'Save experience', exact: true })
    .click();
  await expect.poll(() => experienceUpsertBodies.length).toBe(1);
  expect(experienceUpsertBodies[0]).toMatchObject({
    id: 'exp-1',
    title: 'New title',
    status: 'disabled',
  });
  await expect(expCard).toContainText('Disabled');
});

test('Inbox Agent Phase 2: episode-list failure after manage apply keeps fresh experience fields', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  let experienceStatus: 'active' | 'disabled' = 'active';
  let evidenceEpisodeIds = ['ep-1'];
  const experienceUpsertBodies: unknown[] = [];
  await installManageScenario(page, String(testInfo.project.use.baseURL), {
    experienceItems: () => [
      {
        id: 'exp-1',
        workspaceId: 'project',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Ignore transient mirror errors',
        guidance: 'Wait for retry before escalating.',
        evidenceEpisodeIds,
        status: experienceStatus,
        createdAt: 1730000001000,
        updatedAt: 1730000002000,
      },
    ],
    experienceUpsertBodies,
    proposal: {
      id: 'mp-ep-fail',
      settingsRevision: 9,
      operation: 'update_experience',
      summary: 'Disable exp-1',
      diffPreview: '- status: active\n+ status: disabled',
      expiresAt: Date.now() + 600_000,
    },
    onApply: () => {
      experienceStatus = 'disabled';
      evidenceEpisodeIds = ['ep-2'];
    },
    failEpisodesOnCall: 2,
  });

  await page.goto('/event-inbox?language=en');
  const agent = page.getByRole('region', { name: 'Inbox Agent' });
  await expect(agent).toBeVisible();
  await agent.getByTestId('inbox-scheduler-tab-learning').click();
  const expCard = agent.getByTestId('inbox-experience-card-exp-1');
  await expCard.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = agent.getByTestId('inbox-experience-form');
  await form.getByLabel('Title').fill('New title');
  const manageBar = agent.getByTestId('inbox-manage-bar');
  await manageBar
    .getByLabel('Manage policies and learning')
    .fill('Disable exp-1');
  await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
  const proposal = manageBar.getByTestId('inbox-manage-proposal');
  await proposal.getByTestId('inbox-manage-confirm').click();
  await expect(expCard).toContainText('Disabled');
  await expect(agent.getByTestId('inbox-learning-notice')).toBeVisible();
  await form
    .getByRole('button', { name: 'Save experience', exact: true })
    .click();
  await expect.poll(() => experienceUpsertBodies.length).toBe(1);
  expect(experienceUpsertBodies[0]).toMatchObject({
    id: 'exp-1',
    title: 'New title',
    status: 'disabled',
    evidenceEpisodeIds: ['ep-2'],
  });
});

test('Inbox Agent Phase 2: server-side guidance updates block stale experience saves until reopened', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  let experienceStatus: 'active' | 'disabled' = 'active';
  let guidance = 'Wait for retry before escalating.';
  let evidenceEpisodeIds = ['ep-1'];
  const experienceUpsertBodies: unknown[] = [];
  await installManageScenario(page, String(testInfo.project.use.baseURL), {
    experienceItems: () => [
      {
        id: 'exp-1',
        workspaceId: 'project',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title: 'Ignore transient mirror errors',
        guidance,
        evidenceEpisodeIds,
        status: experienceStatus,
        createdAt: 1730000001000,
        updatedAt: 1730000002000,
      },
    ],
    experienceUpsertBodies,
    proposal: {
      id: 'mp-guidance',
      settingsRevision: 9,
      operation: 'update_experience',
      summary: 'Disable exp-1 and update guidance',
      diffPreview: '- guidance: old\n+ guidance: new',
      expiresAt: Date.now() + 600_000,
    },
    onApply: () => {
      experienceStatus = 'disabled';
      guidance = 'Escalate immediately for this project.';
      evidenceEpisodeIds = ['ep-2'];
    },
  });

  await page.goto('/event-inbox?language=en');
  const agent = page.getByRole('region', { name: 'Inbox Agent' });
  await expect(agent).toBeVisible();
  await agent.getByTestId('inbox-scheduler-tab-learning').click();
  const expCard = agent.getByTestId('inbox-experience-card-exp-1');
  await expCard.getByRole('button', { name: 'Edit', exact: true }).click();
  let form = agent.getByTestId('inbox-experience-form');
  await form.getByLabel('Title').fill('Draft title');
  const manageBar = agent.getByTestId('inbox-manage-bar');
  await manageBar
    .getByLabel('Manage policies and learning')
    .fill('Update exp-1');
  await manageBar.getByRole('button', { name: 'Send', exact: true }).click();
  const proposal = manageBar.getByTestId('inbox-manage-proposal');
  await proposal.getByTestId('inbox-manage-confirm').click();
  await expect(expCard).toContainText('Escalate immediately for this project.');
  await expect(form.getByTestId('inbox-experience-conflict')).toBeVisible();
  await expect(
    form.getByRole('button', { name: 'Save experience', exact: true }),
  ).toBeDisabled();
  expect(experienceUpsertBodies).toHaveLength(0);

  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expCard.getByRole('button', { name: 'Edit', exact: true }).click();
  form = agent.getByTestId('inbox-experience-form');
  await expect(form.getByLabel('Guidance')).toHaveValue(
    'Escalate immediately for this project.',
  );
  await form.getByLabel('Title').fill('Re-edited title');
  await form
    .getByRole('button', { name: 'Save experience', exact: true })
    .click();
  await expect.poll(() => experienceUpsertBodies.length).toBe(1);
  expect(experienceUpsertBodies[0]).toMatchObject({
    id: 'exp-1',
    title: 'Re-edited title',
    guidance: 'Escalate immediately for this project.',
    status: 'disabled',
    evidenceEpisodeIds: ['ep-2'],
  });
  await expect(expCard).toContainText('Disabled');
});

test('Inbox Agent Phase 2: failed refresh after save keeps stale experience actions disabled until refreshed', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 900 });
  let title = 'Ignore transient mirror errors';
  let experienceStatus: 'active' | 'disabled' = 'active';
  let failNextExperienceGet = false;
  const experienceUpsertBodies: unknown[] = [];
  await installManageScenario(page, String(testInfo.project.use.baseURL), {
    experienceItems: () => [
      {
        id: 'exp-1',
        workspaceId: 'project',
        eventKinds: ['pr_attention'],
        prSignals: ['failingCi'],
        title,
        guidance: 'Wait for retry before escalating.',
        evidenceEpisodeIds: ['ep-1'],
        status: experienceStatus,
        createdAt: 1730000001000,
        updatedAt: 1730000002000,
      },
    ],
    experienceUpsertBodies,
    onExperienceUpsert: (raw) => {
      const body = raw as { title?: unknown; status?: unknown };
      if (typeof body.title === 'string') title = body.title;
      if (body.status === 'active' || body.status === 'disabled') {
        experienceStatus = body.status;
      }
      failNextExperienceGet = true;
    },
    failExperienceGet: () => {
      if (!failNextExperienceGet) return false;
      failNextExperienceGet = false;
      return true;
    },
  });

  await page.goto('/event-inbox?language=en');
  const agent = page.getByRole('region', { name: 'Inbox Agent' });
  await expect(agent).toBeVisible();
  await agent.getByTestId('inbox-scheduler-tab-learning').click();
  const expCard = agent.getByTestId('inbox-experience-card-exp-1');
  await expCard.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = agent.getByTestId('inbox-experience-form');
  await form.getByLabel('Title').fill('New title');
  await form
    .getByRole('button', { name: 'Save experience', exact: true })
    .click();
  await expect.poll(() => experienceUpsertBodies.length).toBe(1);
  expect(experienceUpsertBodies[0]).toMatchObject({
    id: 'exp-1',
    title: 'New title',
    status: 'active',
  });

  const refresh = agent.getByRole('button', { name: 'Refresh', exact: true });
  await expect(refresh).toBeEnabled();
  await expect(expCard).toContainText('Ignore transient mirror errors');
  const disable = expCard.getByRole('button', { name: 'Disable', exact: true });
  await expect(disable).toBeDisabled();
  expect(experienceUpsertBodies).toHaveLength(1);

  await refresh.click();
  await expect(expCard).toContainText('New title');
  await expect(disable).toBeEnabled();
  await disable.click();
  await expect.poll(() => experienceUpsertBodies.length).toBe(2);
  expect(experienceUpsertBodies[1]).toMatchObject({
    id: 'exp-1',
    title: 'New title',
    status: 'disabled',
  });
});
