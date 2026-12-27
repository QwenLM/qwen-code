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
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InboxAgentSettingsError,
  resolveInboxAgentSettings,
  type InboxAgentSettingsService,
  type SettingsView,
} from './agent-settings.js';
import {
  createInboxEpisodeStore,
  type InboxEpisodeInput,
} from './episode-store.js';
import { createInboxExperienceStore } from './experience-store.js';
import { replayInboxPolicies } from './policy-replay.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
} from './policy-proposals.js';

const dismissTurn: Omit<
  InboxEpisodeInput,
  'correlationKey' | 'recordedAt' | 'source'
> = {
  workspaceId: 'ws-a',
  eventKind: 'turn_completed',
  prSignals: [],
  sessionOwnership: 'developer',
  hadActiveWatch: false,
  proposedAction: 'dismiss_event',
  humanAction: 'accept',
  outcome: 'completed',
  summary: 'Dismiss turn',
};

const tempDirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeSettings(
  overrides: Partial<InboxAgentSettings> = {},
): InboxAgentSettings {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'assist',
    modelServiceId: 'model-1',
    workspaceIds: ['ws-a'],
    policies: [],
    learning: {
      ...DEFAULT_INBOX_AGENT_LEARNING,
      enabled: true,
      minPatternSupport: 3,
      minAgreementRate: 0.75,
    },
    ...overrides,
  };
}

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-proposal-revoc-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-22T12:00:00.000Z'),
    revision: 10,
    settings: makeSettings(),
    modelServiceIds: ['model-1'],
    visible: new Set(['ws-a']),
  };
  const isVisible = (ws: string) => state.visible.has(ws);
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'agent.episodes.json'),
    visible: isVisible,
    learning: () =>
      state.settings.learning ?? { ...DEFAULT_INBOX_AGENT_LEARNING },
    now: () => state.nowMs,
  });
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'agent.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current(): SettingsView {
        return structuredClone({
          revision: state.revision,
          ...resolveInboxAgentSettings(state.settings, state.modelServiceIds),
          workspaceIds: [...state.visible],
          modelServiceIds: [...state.modelServiceIds],
        });
      },
      update(input: unknown): SettingsView {
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success)
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        if (req.revision !== state.revision) {
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        }
        const settings = parsed.data;
        const models = new Set(state.modelServiceIds);
        if (
          settings.mode !== 'off' &&
          [
            settings.modelServiceId,
            settings.executionModelServiceId,
            ...(settings.modelPools ?? []).flatMap((pool) =>
              pool.members.map((member) => member.modelServiceId),
            ),
          ].some((id) => id !== undefined && !models.has(id))
        ) {
          throw new InboxAgentSettingsError(400, 'Model service unavailable');
        }
        state.settings = structuredClone(settings);
        state.revision++;
        return structuredClone({
          revision: state.revision,
          ...resolveInboxAgentSettings(state.settings, state.modelServiceIds),
          workspaceIds: [...state.visible],
          modelServiceIds: [...state.modelServiceIds],
        });
      },
    };
  const file = resolveInboxProposalsFilePath(join(dir, 'agent.audit.json'));
  const service = createInboxPolicyProposalService({
    file,
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    now: () => state.nowMs,
  });
  function addEpisodes(count: number, episode = dismissTurn) {
    for (let i = 0; i < count; i++) {
      episodeStore.append({
        source: 'live',
        correlationKey: `l-${i}`,
        recordedAt: state.nowMs - 60_000 + i * 1_000,
        ...episode,
      });
    }
  }
  return { file, state, episodeStore, settingsService, service, addEpisodes };
}

describe('Policy proposal model revocation boundaries', () => {
  it('keeps experience replay and acceptance at the effective mode during a temporary stop', async () => {
    const h = createHarness();
    h.state.visible.add('ws-b');
    const workspaceIds = [...h.state.visible];
    h.state.settings = makeSettings({
      workspaceIds,
      executionModelServiceId: 'removed',
      policies: [
        {
          id: 'shared',
          name: 'Shared policy',
          enabled: true,
          workspaceIds,
          eventKinds: ['turn_errored'],
          instructions: '',
          mode: 'assist',
          allowedActions: ['defer'],
          allowedPlaybooks: [],
        },
      ],
    });
    h.addEpisodes(2, {
      ...dismissTurn,
      eventKind: 'turn_errored',
      proposedAction: 'defer',
      humanAction: 'reject',
      policyIds: ['shared'],
    });
    const before = h.settingsService.current();
    expect(before.settings.mode).toBe('off');
    const [proposal] = (await h.service.mine()).created;
    expect(proposal).toMatchObject({
      kind: 'experience_candidate',
      replaySummary: {
        sampleCount: 2,
        modeShiftCounts: { unchanged: 2, toAssist: 0 },
        estimatedCallsSaved: 0,
        samples: [
          { baselineMode: 'off', candidateMode: 'off' },
          { baselineMode: 'off', candidateMode: 'off' },
        ],
      },
    });
    const result = h.service.decide(proposal!.id, {
      settingsRevision: before.revision,
      choice: 'accept',
      expectedReplayId: proposal!.replaySummary.id!,
    });
    expect(result.proposal.status).toBe('accepted');
    expect(h.settingsService.current()).toEqual(before);
  });

  it('keeps pending proposals across a temporary model stop and restores decisions when routes return', async () => {
    const h = createHarness();
    h.addEpisodes(3);
    const [proposal] = (await h.service.mine()).created;
    expect(proposal).toBeDefined();
    const before = readFileSync(h.file, 'utf8');
    const saved = h.settingsService.current();
    const savedModels = [...h.state.modelServiceIds];
    const stop = vi.spyOn(h.settingsService, 'current').mockReturnValue({
      ...saved,
      settings: {
        ...saved.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
      modelServiceIds: ['other-model'],
      unavailableModels: {
        mode: saved.settings.mode,
        modelServiceId: 'model-1',
      },
    });
    h.state.modelServiceIds = ['other-model'];
    expect(
      h.service.list().items.find((p) => p.id === proposal!.id)?.status,
    ).toBe('pending');
    expect(readFileSync(h.file, 'utf8')).toBe(before);
    await expect(h.service.mine()).resolves.toMatchObject({
      skippedExisting: 1,
    });
    expect(h.service.get(proposal!.id).status).toBe('pending');
    expect(readFileSync(h.file, 'utf8')).toBe(before);
    stop.mockRestore();
    h.state.modelServiceIds = savedModels;
    const decided = h.service.decide(proposal!.id, {
      settingsRevision: saved.revision,
      choice: 'accept',
      expectedReplayId: proposal!.replaySummary.id!,
    });
    expect(decided.proposal.status).toBe('accepted');
  });

  it('scores proposal confirmation against the effective replay baseline', async () => {
    const h = createHarness();
    h.addEpisodes(3);
    const [proposal] = (await h.service.mine()).created;
    expect(proposal).toBeDefined();
    const draft = proposal!.draftPolicy!;
    const savedView = h.settingsService.current();
    const effective = resolveInboxAgentSettings(savedView.settings, [
      'other-model',
    ]).settings;
    const candidate = {
      ...savedView.settings,
      policies:
        proposal!.kind === 'create_policy'
          ? [...savedView.settings.policies, structuredClone(draft)]
          : savedView.settings.policies.map((p) =>
              p.id === proposal!.targetPolicyId ? structuredClone(draft) : p,
            ),
    };
    const report = replayInboxPolicies({
      baselineSettings: effective,
      candidateSettings: candidate,
      episodes: h.episodeStore.list({
        workspaceId: proposal!.workspaceId,
        limit: 'all',
      }).items,
      authorizedWorkspaceIds: [proposal!.workspaceId],
      workspaceIds: [proposal!.workspaceId],
      now: h.state.nowMs,
    });
    expect(report.id).not.toBe(proposal!.replaySummary.id);
    const beforeProposals = readFileSync(h.file, 'utf8');
    const beforeSettings = structuredClone(h.state.settings);
    const beforeRevision = h.state.revision;
    const savedModels = [...h.state.modelServiceIds];
    const stop = vi.spyOn(h.settingsService, 'current').mockReturnValue({
      ...savedView,
      settings: {
        ...savedView.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
      modelServiceIds: ['other-model'],
      unavailableModels: { mode: 'assist', modelServiceId: 'model-1' },
    });
    h.state.modelServiceIds = ['other-model'];
    let failure: { status?: number; message?: string } | undefined;
    try {
      h.service.decide(proposal!.id, {
        settingsRevision: savedView.revision,
        choice: 'accept',
        expectedReplayId: report.id,
      });
    } catch (error) {
      failure = error as { status?: number; message?: string };
    }
    expect(failure?.status).toBe(400);
    expect(failure?.message).toContain('Model service unavailable');
    expect(h.service.get(proposal!.id).status).toBe('pending');
    expect(readFileSync(h.file, 'utf8')).toBe(beforeProposals);
    expect(h.state.settings).toEqual(beforeSettings);
    expect(h.state.revision).toBe(beforeRevision);
    stop.mockRestore();
    h.state.modelServiceIds = savedModels;
  });

  it('scores proposal mining against the effective replay baseline', async () => {
    const h = createHarness();
    h.addEpisodes(3);
    const savedView = h.settingsService.current();
    const effective = resolveInboxAgentSettings(savedView.settings, [
      'other-model',
    ]).settings;
    const savedModels = [...h.state.modelServiceIds];
    const stop = vi.spyOn(h.settingsService, 'current').mockReturnValue({
      ...savedView,
      settings: {
        ...savedView.settings,
        mode: 'off',
        modelServiceId: undefined,
      },
      modelServiceIds: ['other-model'],
      unavailableModels: { mode: 'assist', modelServiceId: 'model-1' },
    });
    h.state.modelServiceIds = ['other-model'];
    const [proposal] = (await h.service.mine()).created;
    expect(proposal).toBeDefined();
    const draft = proposal!.draftPolicy!;
    const candidate = {
      ...savedView.settings,
      policies:
        proposal!.kind === 'create_policy'
          ? [...savedView.settings.policies, structuredClone(draft)]
          : savedView.settings.policies.map((p) =>
              p.id === proposal!.targetPolicyId ? structuredClone(draft) : p,
            ),
    };
    const report = replayInboxPolicies({
      baselineSettings: effective,
      candidateSettings: candidate,
      episodes: h.episodeStore.list({
        workspaceId: proposal!.workspaceId,
        limit: 'all',
      }).items,
      authorizedWorkspaceIds: [proposal!.workspaceId],
      workspaceIds: [proposal!.workspaceId],
      now: h.state.nowMs,
    });
    expect(proposal!.replaySummary.id).toBe(report.id);
    const savedBaselineReport = replayInboxPolicies({
      baselineSettings: resolveInboxAgentSettings(
        savedView.settings,
        savedModels,
      ).settings,
      candidateSettings: candidate,
      episodes: h.episodeStore.list({
        workspaceId: proposal!.workspaceId,
        limit: 'all',
      }).items,
      authorizedWorkspaceIds: [proposal!.workspaceId],
      workspaceIds: [proposal!.workspaceId],
      now: h.state.nowMs,
    });
    expect(proposal!.replaySummary.id).not.toBe(savedBaselineReport.id);
    stop.mockRestore();
    h.state.modelServiceIds = savedModels;
  });
});
