/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
  type InboxAgentPolicy,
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
import { matchInboxPolicies } from './policy.js';
import { replayInboxPolicies } from './policy-replay.js';
import {
  assertDraftPolicyNoEscalation,
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  type InboxProposalRationalePolisher,
} from './policy-proposals.js';
const DAY_MS = 86_400_000;
type EpisodeTemplate = Omit<
  InboxEpisodeInput,
  'correlationKey' | 'recordedAt' | 'source'
>;
const dismissTurn: EpisodeTemplate = {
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
const rejectCi: EpisodeTemplate = {
  ...dismissTurn,
  eventKind: 'pr_attention',
  prSignals: ['failingCi'],
  proposedAction: 'escalate_human',
  humanAction: 'reject',
  outcome: 'escalated',
};
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});
function makePolicy(
  overrides: Partial<InboxAgentPolicy> = {},
): InboxAgentPolicy {
  return {
    id: 'p-ci',
    name: 'Escalate PR CI failures',
    enabled: true,
    workspaceIds: ['ws-a'],
    eventKinds: ['pr_attention'],
    prSignals: ['failingCi'],
    instructions: '',
    mode: 'assist',
    allowedActions: ['escalate_human'],
    allowedPlaybooks: [],
    ...overrides,
  };
}
function makeSettings(
  overrides: Partial<InboxAgentSettings> = {},
): InboxAgentSettings {
  return {
    ...DEFAULT_INBOX_AGENT_SETTINGS,
    mode: 'assist',
    modelServiceId: 'model-1',
    workspaceIds: ['ws-a', 'ws-b'],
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
function expectStatus(run: () => unknown, status: number) {
  expect(run).toThrowError(expect.objectContaining({ status }));
}
function harnessWith(policies: InboxAgentPolicy[]) {
  return createHarness({ initialSettings: makeSettings({ policies }) });
}
function createHarness(options?: {
  initialSettings?: InboxAgentSettings;
  visibleWorkspaces?: string[];
  polishRationale?: InboxProposalRationalePolisher;
  beforeExperienceUpsert?: () => void;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-proposals-life-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-22T12:00:00.000Z'),
    revision: 10,
    settings: structuredClone(options?.initialSettings ?? makeSettings()),
    visible: new Set(options?.visibleWorkspaces ?? ['ws-a', 'ws-b']),
  };
  const isVisible = (ws: string) => state.visible.has(ws);
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'agent.episodes.json'),
    visible: isVisible,
    learning: () =>
      state.settings.learning ?? { ...DEFAULT_INBOX_AGENT_LEARNING },
    now: () => state.nowMs,
  });
  const baseExperienceStore = createInboxExperienceStore({
    file: join(dir, 'agent.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const experienceStore = options?.beforeExperienceUpsert
    ? {
        ...baseExperienceStore,
        upsert(input: unknown) {
          options.beforeExperienceUpsert?.();
          return baseExperienceStore.upsert(input);
        },
      }
    : baseExperienceStore;
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current(): SettingsView {
        if (state.settings.workspaceIds.some((ws) => !state.visible.has(ws))) {
          throw new InboxAgentSettingsError(403, 'Workspace not authorized');
        }
        return structuredClone({
          revision: state.revision,
          settings: state.settings,
          workspaceIds: [...state.visible],
          modelServiceIds: ['model-1'],
        });
      },
      update(input: unknown): SettingsView {
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success) {
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        }
        if (req.revision !== state.revision) {
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        }
        state.settings = structuredClone(parsed.data);
        state.revision++;
        return structuredClone({
          revision: state.revision,
          settings: state.settings,
          workspaceIds: [...state.visible],
          modelServiceIds: ['model-1'],
        });
      },
    };
  const file = resolveInboxProposalsFilePath(join(dir, 'agent.audit.json'));
  const rawService = createInboxPolicyProposalService({
    file,
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    polishRationale: options?.polishRationale,
    now: () => state.nowMs,
  });
  const service: typeof rawService = {
    ...rawService,
    decide(id, request) {
      const raw = request as {
        choice?: unknown;
        editedPolicy?: InboxAgentPolicy;
        expectedReplayId?: string;
      } | null;
      if (raw?.choice !== 'accept' || raw.expectedReplayId !== undefined)
        return rawService.decide(id, request);
      const existing = rawService.get(id);
      const candidate = raw.editedPolicy ?? existing.draftPolicy!;
      const policies =
        existing.kind === 'create_policy'
          ? [...state.settings.policies, candidate]
          : state.settings.policies.map((p) =>
              p.id === existing.targetPolicyId ? candidate : p,
            );
      const reportId = raw.editedPolicy
        ? replayInboxPolicies({
            baselineSettings: state.settings,
            candidateSettings: { ...state.settings, policies },
            episodes: episodeStore.list({
              workspaceId: existing.workspaceId,
              limit: 100,
            }).items,
            authorizedWorkspaceIds: [existing.workspaceId],
            workspaceIds: [existing.workspaceId],
            now: state.nowMs,
          }).id
        : existing.replaySummary.id!;
      return rawService.decide(id, { ...raw!, expectedReplayId: reportId });
    },
  };
  function addEpisodes(
    count: number,
    template: EpisodeTemplate,
    startOffsetMs = 1_000,
  ) {
    for (let i = 0; i < count; i++) {
      episodeStore.append({
        source: 'live',
        correlationKey: `l-${template.workspaceId}-${template.eventKind}-${startOffsetMs}-${i}`,
        recordedAt: state.nowMs - 60_000 + startOffsetMs + i * 1_000,
        ...template,
      });
    }
  }
  return {
    dir,
    file,
    state,
    episodeStore,
    experienceStore,
    settingsService,
    service,
    addEpisodes,
  };
}
describe('Proposal lifecycle: snooze, CAS decide, concurrent-safe rollback, scope superseding, and races', () => {
  it('preserves a paused execution model when rolling back a policy', async () => {
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
    const [proposal] = (await h.service.mine()).created;
    h.service.decide(proposal!.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
    });
    const view = h.settingsService.current();
    vi.spyOn(h.settingsService, 'current').mockReturnValue({
      ...view,
      settings: { ...view.settings, mode: 'off' },
      unavailableModels: { mode: 'off', executionModelServiceId: 'removed' },
    });
    h.service.rollback(proposal!.id, { settingsRevision: view.revision });
    expect(h.state.settings).toEqual(
      makeSettings({
        mode: 'off',
        executionModelServiceId: 'removed',
      }),
    );
  });
  it('keeps pending proposals across a temporary model stop and restores decisions when routes return', async () => {
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
    const [proposal] = (await h.service.mine()).created;
    expect(proposal).toBeDefined();
    const before = readFileSync(h.file, 'utf8');
    const saved = h.settingsService.current();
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
    const decided = h.service.decide(proposal!.id, {
      settingsRevision: saved.revision,
      choice: 'accept',
    });
    expect(decided.proposal.status).toBe('accepted');
  });
  it('scores proposal confirmation against the effective replay baseline', async () => {
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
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
    const decided = h.service.decide(proposal!.id, {
      settingsRevision: savedView.revision,
      choice: 'accept',
      expectedReplayId: report.id,
    });
    expect(decided.proposal.status).toBe('accepted');
    stop.mockRestore();
  });
  it('supports snooze -> expiry auto-wake -> CAS accept (editedPolicy) -> rollback preserving concurrent edits', async () => {
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
    const [proposal] = (await h.service.mine()).created;
    expect(proposal).toBeDefined();
    expect(() =>
      h.service.decide(proposal!.id, {
        settingsRevision: h.state.revision,
        choice: 'snooze',
        snoozeDays: 0,
      }),
    ).toThrowError(expect.objectContaining({ status: 400 }));
    const snoozed = h.service.decide(proposal!.id, {
      settingsRevision: h.state.revision,
      choice: 'snooze',
      snoozeDays: 3,
    });
    expect(snoozed.proposal.status).toBe('snoozed');
    expect(snoozed.proposal.snoozeUntil).toBe(h.state.nowMs + 3 * DAY_MS);
    expect(snoozed.settingsView).toBeUndefined();
    // Unexpired snoozed proposal rejects decide (409) and deduplicates on re-mine
    expect(() =>
      h.service.decide(proposal!.id, {
        settingsRevision: h.state.revision,
        choice: 'accept',
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect((await h.service.mine()).skippedExisting).toBe(1);
    // Preview must see the wake-up without changing either the file or in-memory rows.
    const before = readFileSync(h.file, 'utf8');
    h.state.nowMs += 3 * DAY_MS;
    const projected = h.service.list({ status: 'pending' }, 'preview').items;
    expect(projected).toHaveLength(1);
    expect(h.service.get(proposal!.id, 'preview')).toEqual(projected[0]);
    expect(readFileSync(h.file, 'utf8')).toBe(before);
    h.state.nowMs--;
    expect(h.service.get(proposal!.id).status).toBe('snoozed');
    h.state.nowMs++;
    const woken = h.service.list({ status: 'pending' }).items;
    expect(woken).toHaveLength(1);
    expect(woken[0]!.snoozeUntil).toBeUndefined();
    // Stale settingsRevision -> 409 without changing proposal status
    expect(() =>
      h.service.decide(proposal!.id, {
        settingsRevision: h.state.revision - 1,
        choice: 'accept',
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(h.service.get(proposal!.id).status).toBe('pending');
    // Escalating editedPolicy -> 403 without changing proposal status
    expect(() =>
      h.service.decide(proposal!.id, {
        settingsRevision: h.state.revision,
        choice: 'accept',
        editedPolicy: {
          ...proposal!.draftPolicy!,
          allowedActions: ['resume_session'],
        },
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.service.get(proposal!.id).status).toBe('pending');
    // Accept with safe editedPolicy (including custom policy id) -> CAS commits, previousPolicy: null
    const edited: InboxAgentPolicy = {
      ...proposal!.draftPolicy!,
      id: 'custom-dismiss-policy',
      name: 'Edited dismiss policy',
      mode: 'observe',
    };
    const accepted = h.service.decide(proposal!.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
      editedPolicy: edited,
    });
    expect(accepted.proposal.status).toBe('accepted');
    expect(accepted.proposal.previousPolicy).toBeNull();
    expect(accepted.proposal.targetPolicyId).toBe('custom-dismiss-policy');
    expect(accepted.settingsView?.settings.policies).toContainEqual(edited);
    // Concurrent operator edit adds unrelated policy + updates instructions
    const concurrentPolicy = makePolicy({
      id: 'p-concurrent',
      workspaceIds: ['ws-b'],
    });
    const concurrentView = h.settingsService.update({
      revision: accepted.settingsView!.revision,
      settings: {
        ...accepted.settingsView!.settings,
        instructions: 'Concurrent preference',
        policies: [
          ...accepted.settingsView!.settings.policies,
          concurrentPolicy,
        ],
      },
    });
    // Stale rollback -> 409 & status stays accepted
    expect(() =>
      h.service.rollback(proposal!.id, {
        settingsRevision: accepted.settingsView!.revision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(h.service.get(proposal!.id).status).toBe('accepted');
    // Rollback with latest revision removes ONLY created policy and preserves concurrent edits
    const rolled = h.service.rollback(proposal!.id, {
      settingsRevision: concurrentView.revision,
    });
    expect(rolled.proposal.status).toBe('rolled_back');
    expect(rolled.settingsView.settings.instructions).toBe(
      'Concurrent preference',
    );
    expect(rolled.settingsView.settings.policies).toEqual([concurrentPolicy]);
    // Second rollback returns 409
    expect(() =>
      h.service.rollback(proposal!.id, {
        settingsRevision: rolled.settingsView.revision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
  });
  it('blocks direct rollback removal that broadens effective access', async () => {
    const h = createHarness({
      initialSettings: makeSettings({ policies: [] }),
    });
    h.addEpisodes(3, dismissTurn);
    const [created] = (await h.service.mine()).created;
    const accepted = h.service.decide(created!.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
    });
    const live = accepted.proposal.draftPolicy!;
    const wide = makePolicy({
      id: 'p-wide',
      workspaceIds: ['ws-a'],
      eventKinds: live.eventKinds,
      prSignals: undefined,
      mode: 'assist',
      allowedActions: ['dismiss_event', 'defer'],
    });
    const view = h.settingsService.update({
      revision: accepted.settingsView!.revision,
      settings: {
        ...accepted.settingsView!.settings,
        policies: [live, wide],
      },
    });
    expect(() =>
      h.service.rollback(created!.id, { settingsRevision: view.revision }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.settingsService.current().settings.policies).toContainEqual(live);
  });

  it('restores previousPolicy on tighten_policy rollback and writes experience_candidate on accept', async () => {
    const original = makePolicy({ prSignals: ['failingCi', 'conflict'] });
    const h = createHarness({
      initialSettings: makeSettings({ policies: [original] }),
    });
    h.addEpisodes(2, { ...rejectCi, policyIds: ['p-ci'] });
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'turn_errored',
        humanAction: 'redirect',
        outcome: 'escalated',
        summary: 'Redirect error',
      },
      5_000,
    );
    const mined = await h.service.mine({ workspaceIds: ['ws-a'] });
    const tighten = mined.created.find((p) => p.kind === 'tighten_policy')!;
    const expProp = mined.created.find(
      (p) => p.kind === 'experience_candidate',
    )!;
    const acceptedTighten = h.service.decide(tighten.id, {
      settingsRevision: h.state.revision,
      choice: 'accept',
    });
    expect(acceptedTighten.proposal.previousPolicy).toEqual(original);
    expect(
      acceptedTighten.settingsView!.settings.policies[0]!.prSignals,
    ).toEqual(['conflict']);
    const otherPolicy = makePolicy({ id: 'p-other', workspaceIds: ['ws-b'] });
    const afterOther = h.settingsService.update({
      revision: acceptedTighten.settingsView!.revision,
      settings: {
        ...acceptedTighten.settingsView!.settings,
        policies: [
          ...acceptedTighten.settingsView!.settings.policies,
          otherPolicy,
        ],
      },
    });
    const rolled = h.service.rollback(tighten.id, {
      settingsRevision: afterOther.revision,
    });
    expect(rolled.settingsView.settings.policies).toEqual([
      original,
      otherPolicy,
    ]);
    expect(() =>
      h.service.decide(expProp.id, {
        settingsRevision: rolled.settingsView.revision - 1,
        choice: 'accept',
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(h.experienceStore.list()).toHaveLength(0);
    if (process.platform !== 'win32') {
      const { upsert } = h.experienceStore;
      vi.spyOn(h.experienceStore, 'upsert').mockImplementationOnce((input) => {
        const saved = upsert(input);
        chmodSync(h.file, 0o644);
        return saved;
      });
      expect(() =>
        h.service.decide(expProp.id, {
          settingsRevision: rolled.settingsView.revision,
          choice: 'accept',
        }),
      ).toThrowError(expect.objectContaining({ status: 503 }));
      expect(h.experienceStore.list()).toHaveLength(0);
      chmodSync(h.file, 0o600);
    }
    const acceptedExp = h.service.decide(expProp.id, {
      settingsRevision: rolled.settingsView.revision,
      choice: 'accept',
    });
    expect(acceptedExp.proposal.status).toBe('accepted');
    expect(acceptedExp.settingsView).toBeUndefined();
    expect(h.experienceStore.list({ workspaceId: 'ws-a' })).toHaveLength(1);
    expect(() =>
      h.service.rollback(expProp.id, {
        settingsRevision: rolled.settingsView.revision,
      }),
    ).toThrowError(expect.objectContaining({ status: 400 }));
  });
  it.each(['create', 'tighten'])(
    'refuses rollback of a removed, changed or repurposed %s target even at the latest revision',
    async (kind) => {
      const original = makePolicy({ prSignals: ['failingCi', 'conflict'] });
      const h = createHarness({
        initialSettings: makeSettings({
          policies: kind === 'create' ? [] : [original],
        }),
      });
      h.addEpisodes(3, {
        ...rejectCi,
        policyIds: kind === 'create' ? [] : [original.id],
        humanAction: kind === 'create' ? 'accept' : 'reject',
        summary: 'Escalation',
      });
      const [proposal] = (await h.service.mine()).created;
      const { proposal: accepted } = h.service.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
      });
      expect(accepted.kind).toBe(`${kind}_policy`);
      const target = accepted.draftPolicy!;
      for (const policies of [
        [],
        [{ ...target, instructions: 'Edited independently' }],
        [{ ...target, workspaceIds: ['ws-b'] }],
      ]) {
        const latest = h.settingsService.update({
          revision: h.state.revision,
          settings: { ...h.state.settings, policies },
        });
        expect(() =>
          h.service.rollback(accepted.id, {
            settingsRevision: latest.revision,
          }),
        ).toThrowError(expect.objectContaining({ status: 409 }));
        expect(h.settingsService.current()).toEqual(latest);
        expect(h.service.get(accepted.id)).toEqual(accepted);
      }
    },
  );
  it('supersedes pending proposals on scope changes, isolates revoked workspaces, and fails closed on runtime store tamper or async polisher race', async () => {
    let triggerConcurrentChange = false;
    const h = createHarness({
      polishRationale: async (input) => {
        if (triggerConcurrentChange) {
          // Concurrent settings update lowers global mode below assist during async polishing!
          h.settingsService.update({
            revision: h.state.revision,
            settings: { ...h.state.settings, mode: 'observe' },
          });
        }
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(3, { ...dismissTurn, summary: 'WS A pattern' });
    // Async polisher race: global mode lowered from assist -> observe mid-mine blocks assist candidate!
    triggerConcurrentChange = true;
    const raced = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(raced.created).toHaveLength(0);
    triggerConcurrentChange = false;
    // Restore assist mode and mine for ws-a and ws-b
    h.settingsService.update({
      revision: h.state.revision,
      settings: { ...h.state.settings, mode: 'assist' },
    });
    h.addEpisodes(
      3,
      { ...dismissTurn, workspaceId: 'ws-b', summary: 'WS B pattern' },
      10_000,
    );
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(2);
    const propA = mined.created.find((p) => p.workspaceId === 'ws-a')!;
    const propB = mined.created.find((p) => p.workspaceId === 'ws-b')!;
    // Runtime file mode tampering before decide fails closed with 503 BEFORE mutating settings
    if (process.platform !== 'win32') {
      const revBefore = h.state.revision;
      chmodSync(h.file, 0o644);
      expect(() =>
        h.service.decide(propA.id, {
          settingsRevision: revBefore,
          choice: 'accept',
        }),
      ).toThrowError(expect.objectContaining({ status: 503 }));
      expect(h.state.revision).toBe(revBefore);
      chmodSync(h.file, 0o600);
    }
    // Global mode lowered to observe -> pending assist proposals become superseded
    h.settingsService.update({
      revision: h.state.revision,
      settings: { ...h.state.settings, mode: 'observe' },
    });
    expect(h.service.get(propB.id).status).toBe('superseded');
    expect(() =>
      h.service.decide(propB.id, {
        settingsRevision: h.state.revision,
        choice: 'accept',
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    // Revoke ws-a live -> hidden from list(), 403 on workspaceId filter, 404 on get/decide
    h.state.visible.delete('ws-a');
    expect(h.service.list().items.map((p) => p.id)).toEqual([propB.id]);
    expect(() => h.service.list({ workspaceId: 'ws-a' })).toThrowError(
      expect.objectContaining({ status: 403 }),
    );
    expect(() => h.service.get(propA.id)).toThrowError(
      expect.objectContaining({ status: 404 }),
    );
    expect(() =>
      h.service.decide(propA.id, {
        settingsRevision: h.state.revision,
        choice: 'dismiss',
      }),
    ).toThrowError(expect.objectContaining({ status: 404 }));
  });
  it('tightens policy whose mode exceeds lowered global mode down to global mode', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        mode: 'observe',
        policies: [makePolicy({ id: 'p-higher' })],
      }),
    });
    h.addEpisodes(2, { ...rejectCi, policyIds: ['p-higher'] });
    const mined = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(mined.created).toHaveLength(1);
    expect(mined.created[0]!.kind).toBe('tighten_policy');
    expect(mined.created[0]!.draftPolicy?.mode).toBe('observe');
  });
  it('rejects narrowing coverage that unlocks broader access through other policies', () => {
    const automatic = makePolicy({
      id: 'p-auto',
      prSignals: ['failingCi'],
      mode: 'automatic',
      allowedActions: ['create_session', 'escalate_human'],
    });
    const target = makePolicy({
      id: 'p-assist',
      prSignals: ['failingCi', 'conflict'],
      allowedActions: ['escalate_human'],
    });
    const settings = makeSettings({
      mode: 'automatic',
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: false,
      },
      policies: [automatic, target],
    });
    for (const draftPolicy of [
      { ...target, prSignals: ['conflict'] },
      { ...target, enabled: false },
    ] as InboxAgentPolicy[]) {
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'tighten_policy',
          workspaceId: 'ws-a',
          draftPolicy,
          currentSettings: settings,
          isWorkspaceVisible: () => true,
          targetPolicy: target,
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
    }
    const combo = makeSettings({
      mode: 'automatic',
      policies: [
        { ...target, mode: 'automatic', instructions: 'one' },
        { ...target, id: 'r', prSignals: ['behind'], instructions: 'two' },
        { ...target, id: 'e', prSignals: ['failingCi'] },
      ],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...combo.policies[0]!, prSignals: ['conflict'] },
        currentSettings: combo,
        isWorkspaceVisible: () => true,
        targetPolicy: combo.policies[0],
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
  });
  it('supersedes stale update proposals when another update changes the same target', async () => {
    const original = makePolicy({ prSignals: ['failingCi'] });
    const h = createHarness({
      initialSettings: makeSettings({ policies: [original] }),
    });
    const signals = ['changesRequested', 'conflict'] as const;
    for (const [i, prSignal] of signals.entries())
      h.addEpisodes(
        3,
        {
          ...rejectCi,
          prSignals: [prSignal],
          proposedMode: 'assist',
          humanAction: 'accept',
        },
        1_000 + i * 10_000,
      );
    const mined = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(mined.created).toHaveLength(2);
    expect(mined.created.every((p) => p.kind === 'update_policy')).toBe(true);
    const [first, second] = mined.created;
    const accepted = h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const updatedSignals =
      accepted.settingsView!.settings.policies[0]!.prSignals;
    expect(updatedSignals).toContain('failingCi');
    expect(() =>
      h.service.decide(second!.id, {
        choice: 'accept',
        settingsRevision: accepted.settingsView!.revision,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(h.service.get(second!.id).status).toBe('superseded');
    expect(h.service.get(first!.id).status).toBe('accepted');
    expect(h.state.settings.policies[0]!.prSignals).toEqual(updatedSignals);
  });
  it('tries later tightening levers when narrowing would unlock other policies', async () => {
    const a = makePolicy({ id: 'a', prSignals: ['failingCi', 'conflict'] });
    const b = makePolicy({
      id: 'b',
      prSignals: ['changesRequested'],
      allowedActions: ['defer'],
    });
    const h = harnessWith([a, b]);
    h.addEpisodes(2, { ...rejectCi, policyIds: ['a'] });
    const { created } = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(created).toHaveLength(1);
    expect(created[0]!.kind).toBe('tighten_policy');
    expect(created[0]!.draftPolicy?.mode).toBe('observe');
    expect(created[0]!.draftPolicy?.prSignals).toEqual([
      'failingCi',
      'conflict',
    ]);
  });
  it('rejects pending create_session acceptance when session strategy makes it unusable', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'prefer_existing',
        },
      }),
    });
    h.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'none',
      proposedAction: 'create_session',
      proposedMode: 'assist',
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('create_policy');
    expect(proposal!.replaySummary.exactActionMatchCount).toBe(3);
    const updated = h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'existing_only',
        },
      },
    });
    const accept = {
      choice: 'accept' as const,
      settingsRevision: updated.revision,
    };
    expectStatus(() => h.service.decide(proposal!.id, accept), 403);
    const refreshed = h.service.get(proposal!.id);
    expect(refreshed.status).toBe('pending');
    expect(refreshed.replaySummary.exactActionMatchCount).toBe(3);
  });
  it('requires re-confirmation when backfilled evidence changes a pending replay', async () => {
    const h = createHarness();
    h.addEpisodes(3, { ...dismissTurn, proposedAction: 'dismiss_event' });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.replaySummary.falsePositiveCount).toBe(0);
    h.addEpisodes(
      1,
      { ...dismissTurn, proposedAction: 'dismiss_event', humanAction: 'undo' },
      10_000,
    );
    const staleAccept = {
      choice: 'accept' as const,
      settingsRevision: h.state.revision,
      expectedReplayId: proposal!.replaySummary.id!,
    };
    expectStatus(() => h.service.decide(proposal!.id, staleAccept), 409);
    expect(h.service.get(proposal!.id).replaySummary.falsePositiveCount).toBe(
      1,
    );
    expectStatus(() => h.service.decide(proposal!.id, staleAccept), 409);
    const accepted = h.service.decide(proposal!.id, {
      ...staleAccept,
      expectedReplayId: h.service.get(proposal!.id).replaySummary.id!,
    });
    expect(accepted.proposal.replaySummary.falsePositiveCount).toBe(1);
  });
  it('preserves runtime playbook capabilities when tightening prSignals', async () => {
    const target = makePolicy({
      id: 'p-playbook',
      prSignals: ['failingCi', 'conflict'],
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: ['maintain_pr'],
    });
    const h = harnessWith([target]);
    h.addEpisodes(2, {
      ...rejectCi,
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'maintain_pr',
      policyIds: ['p-playbook'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal.kind).toBe('tighten_policy');
    expect(proposal.draftPolicy?.prSignals).toEqual(['conflict']);
    expect(proposal.draftPolicy?.allowedActions).toEqual(['dispatch_playbook']);
    expect(proposal.draftPolicy?.allowedPlaybooks).toEqual(['maintain_pr']);
    h.service.decide(proposal.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(h.state.settings.policies[0]?.allowedPlaybooks).toEqual([
      'maintain_pr',
    ]);
  });
  it('skips positive rules blocked by matching intersections and conflicting groups', async () => {
    const blocking = makePolicy({
      id: 'p-block',
      eventKinds: ['turn_completed', 'sub_session_completed'],
      prSignals: undefined,
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const blocked = harnessWith([blocking]);
    blocked.addEpisodes(3, dismissTurn);
    expect((await blocked.service.mine()).created).toHaveLength(0);
    const intersecting = harnessWith([
      makePolicy({
        id: 'p-dismiss',
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: ['dismiss_event'],
        allowedPlaybooks: [],
      }),
      makePolicy({
        id: 'q-defer',
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: ['defer'],
        allowedPlaybooks: [],
      }),
    ]);
    intersecting.addEpisodes(3, { ...dismissTurn, proposedAction: 'defer' });
    const repaired = (await intersecting.service.mine()).created;
    expect(repaired).toHaveLength(1);
    expect(repaired[0]!.kind).toBe('update_policy');
    expect(repaired[0]!.draftPolicy?.allowedActions).toContain('defer');
    const split = createHarness();
    split.addEpisodes(3, { ...dismissTurn, humanAction: 'defer' }, 1_000);
    split.addEpisodes(
      3,
      { ...dismissTurn, sessionOwnership: 'agent_private' },
      10_000,
    );
    const first = await split.service.mine();
    expect(first.created).toHaveLength(1);
    expect((await split.service.mine()).created).toHaveLength(0);
    split.service.decide(first.created[0]!.id, {
      choice: 'accept',
      settingsRevision: split.state.revision,
    });
    expect(
      (await split.service.mine()).created.every(
        (p) => p.kind !== 'create_policy',
      ),
    ).toBe(true);
    const signalLess = createHarness();
    signalLess.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: [],
      proposedAction: 'escalate_human',
      outcome: 'escalated',
    });
    expect((await signalLess.service.mine()).created).toHaveLength(0);
  });
  it('does not learn inapplicable archive actions from manual-archive history', async () => {
    const auto = makePolicy({
      id: 'p-auto',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      mode: 'automatic',
      allowedActions: ['dismiss_event'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([auto]);
    h.addEpisodes(3, { ...dismissTurn, humanAction: 'manual_archive' });
    expect((await h.service.mine()).created).toHaveLength(0);
    expect(h.state.settings.policies[0]!.mode).toBe('automatic');
    const ineligible = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          archive: 'on_completion',
        },
        policies: [auto],
      }),
    });
    ineligible.addEpisodes(3, {
      ...dismissTurn,
      humanAction: 'manual_archive',
      sessionOwnership: 'developer',
    });
    expect((await ineligible.service.mine()).created).toHaveLength(0);
    expect(ineligible.state.settings.policies[0]!.mode).toBe('automatic');
    const eligible = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          archive: 'on_completion',
        },
      }),
    });
    eligible.addEpisodes(3, {
      ...dismissTurn,
      humanAction: 'manual_archive',
      sessionOwnership: 'agent_private',
    });
    const learned = (await eligible.service.mine()).created;
    expect(learned).toHaveLength(1);
    expect(learned[0]!.draftPolicy?.allowedActions).toEqual([
      'archive_session',
    ]);
  });
  it('ignores consumed corrections but keeps new independent corrections', async () => {
    const p = makePolicy({
      id: 'p',
      allowedActions: ['dismiss_event', 'defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...rejectCi,
      proposedAction: 'dismiss_event',
      policyIds: ['p'],
    });
    const [tighten] = (await h.service.mine()).created;
    expect(tighten.kind).toBe('tighten_policy');
    expect(tighten.draftPolicy?.allowedActions).toEqual(['defer']);
    h.service.decide(tighten.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        proposedAction: 'defer',
        policyIds: ['p'],
      },
      10_000,
    );
    expect((await h.service.mine()).created).toHaveLength(0);
    h.addEpisodes(
      2,
      { ...rejectCi, proposedAction: 'defer', policyIds: ['p'] },
      20_000,
    );
    const next = await h.service.mine();
    expect(next.created).toHaveLength(1);
    expect(next.created[0]!.kind).toBe('tighten_policy');
    expect(next.created[0]!.evidenceEpisodeIds).not.toContain(
      tighten.evidenceEpisodeIds[0],
    );
    const multi = harnessWith([
      makePolicy({
        id: 'p1',
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: ['escalate_human'],
        allowedPlaybooks: [],
      }),
      makePolicy({
        id: 'p2',
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: ['defer'],
        allowedPlaybooks: [],
      }),
    ]);
    multi.addEpisodes(2, {
      ...dismissTurn,
      proposedAction: 'escalate_human',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p1', 'p2'],
    });
    const [multiTighten] = (await multi.service.mine()).created;
    expect(multiTighten!.targetPolicyId).toBe('p1');
    multi.service.decide(multiTighten!.id, {
      choice: 'accept',
      settingsRevision: multi.state.revision,
    });
    expect((await multi.service.mine()).created).toHaveLength(0);
  });
  it.each(['distinct', 'same', 'mixed', 'accepted', 'policy'])(
    'learns developer redirects only from independent consistent feedback: %s',
    async (scenario) => {
      const h =
        scenario === 'policy' ? harnessWith([makePolicy()]) : createHarness();
      const redirect = {
        ...rejectCi,
        policyIds: scenario === 'policy' ? ['p-ci'] : [],
        humanAction: 'redirect' as const,
        selectedTargetKind: 'existing_developer' as const,
        summary: 'private details',
      };
      h.addEpisodes(1, { ...redirect, caseId: 'first' });
      h.addEpisodes(
        1,
        {
          ...(scenario === 'mixed' ? rejectCi : redirect),
          caseId: scenario === 'same' ? 'first' : 'second',
        },
        2000,
      );
      if (scenario === 'accepted')
        h.addEpisodes(
          1,
          { ...rejectCi, humanAction: 'accept', outcome: 'completed' },
          3000,
        );
      const [proposal] = (await h.service.mine()).created;
      expect(proposal.kind).toBe('experience_candidate');
      const guidance = proposal.draftExperience!.guidance;
      expect(guidance.includes('existing developer sessions')).toBe(
        scenario === 'distinct' || scenario === 'policy',
      );
      expect(guidance).not.toContain('private details');
      expect(h.experienceStore.list()).toEqual([]);
    },
  );
  it('keeps adopted experience idempotent and reevaluates after new or deleted evidence', async () => {
    const h = createHarness();
    h.addEpisodes(2, { ...rejectCi, policyIds: [] });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal.kind).toBe('experience_candidate');
    h.service.decide(proposal.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const entries = h.experienceStore.listForWorkspace('ws-a');
    expect(entries).toHaveLength(1);
    expect((await h.service.mine()).created).toHaveLength(0);
    expect((await h.service.mine()).created).toHaveLength(0);
    h.experienceStore.delete(entries[0]!.id);
    const regenerated = (await h.service.mine()).created;
    expect(regenerated).toHaveLength(1);
    expect(regenerated[0]!.draftExperience?.evidenceEpisodeIds).toEqual(
      proposal.draftExperience?.evidenceEpisodeIds,
    );
    h.service.decide(regenerated[0]!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const regeneratedEntry = h.experienceStore.listForWorkspace('ws-a')[0]!;
    expect(h.experienceStore.listForWorkspace('ws-a')).toHaveLength(1);
    h.addEpisodes(1, { ...rejectCi, policyIds: [] }, 10_000);
    const expanded = (await h.service.mine()).created;
    expect(expanded).toHaveLength(1);
    expect(expanded[0]!.draftExperience?.guidance).toBe(
      regenerated[0]!.draftExperience?.guidance,
    );
    expect(expanded[0]!.draftExperience?.evidenceEpisodeIds).not.toEqual(
      proposal.draftExperience?.evidenceEpisodeIds,
    );
    h.service.decide(expanded[0]!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const updated = h.experienceStore.listForWorkspace('ws-a');
    expect(updated).toHaveLength(1);
    expect(updated[0]!.id).toBe(regeneratedEntry.id);
    expect(updated[0]!.evidenceEpisodeIds).toEqual(
      [...(expanded[0]!.draftExperience?.evidenceEpisodeIds ?? [])].sort(),
    );
  });
  it('discards candidates whose evidence disappears during async polishing', async () => {
    let started!: () => void;
    let release!: () => void;
    const polishing = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = createHarness({
      polishRationale: async () => {
        started();
        await gate;
        return 'polished';
      },
    });
    h.addEpisodes(2, { ...rejectCi, policyIds: [] });
    const pending = h.service.mine();
    await polishing;
    expect(h.episodeStore.clear('ws-a').deletedCount).toBe(2);
    release();
    expect((await pending).created).toHaveLength(0);
  });
  it('restores a disabled experience when proposal persistence fails after upsert', async () => {
    let arm = false;
    let swapped = false;
    let backup = '';
    const h = createHarness({
      beforeExperienceUpsert: () => {
        if (!arm || swapped) return;
        swapped = true;
        backup = join(h.dir, 'proposals.bak');
        renameSync(h.file, backup);
        mkdirSync(h.file);
      },
    });
    h.addEpisodes(2, rejectCi);
    const [first] = (await h.service.mine()).created;
    h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const [created] = h.experienceStore.listForWorkspace('ws-a');
    h.experienceStore.upsert({
      id: created!.id,
      workspaceId: created!.workspaceId,
      eventKinds: created!.eventKinds,
      ...(created!.prSignals ? { prSignals: created!.prSignals } : {}),
      title: created!.title,
      guidance: created!.guidance,
      evidenceEpisodeIds: created!.evidenceEpisodeIds,
      status: 'disabled',
    });
    const oldEvidence = [...created!.evidenceEpisodeIds];
    expect(h.episodeStore.clear('ws-a').deletedCount).toBe(2);
    h.addEpisodes(2, rejectCi, 10_000);
    const [replacement] = (await h.service.mine()).created;
    expect(replacement!.kind).toBe('experience_candidate');
    arm = true;
    expectStatus(
      () =>
        h.service.decide(replacement!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      503,
    );
    rmSync(h.file, { recursive: true, force: true });
    renameSync(backup, h.file);
    const persisted = JSON.parse(readFileSync(h.file, 'utf8')) as {
      proposals: Array<{ id: string; status: string }>;
    };
    expect(
      persisted.proposals.find((p) => p.id === replacement!.id)?.status,
    ).toBe('pending');
    const reloaded = createInboxExperienceStore({
      file: join(h.dir, 'agent.experience.json'),
      isWorkspaceAuthorized: (ws) => ws === 'ws-a',
      now: () => h.state.nowMs,
    });
    const [restored] = reloaded.listForWorkspace('ws-a');
    expect(restored!.id).toBe(created!.id);
    expect(restored!.status).toBe('disabled');
    expect(restored!.evidenceEpisodeIds).toEqual(oldEvidence);
  });
  it('blocks mixed-signal intersections and allows uncovered-scope capped automatic grants', async () => {
    const conflict = makePolicy({
      id: 'p-conflict',
      prSignals: ['conflict'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([conflict]);
    h.addEpisodes(3, {
      ...rejectCi,
      proposedAction: 'escalate_human',
      humanAction: 'accept',
    });
    expect((await h.service.mine()).created).toHaveLength(0);
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: makePolicy({
          id: 'learned',
          prSignals: ['failingCi'],
          allowedActions: ['escalate_human'],
          allowedPlaybooks: [],
        }),
        currentSettings: h.state.settings,
        isWorkspaceVisible: () => true,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    const sameBatch = createHarness();
    sameBatch.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['conflict'],
        proposedAction: 'defer',
        humanAction: 'accept',
      },
      1_000,
    );
    sameBatch.addEpisodes(
      3,
      {
        ...rejectCi,
        proposedAction: 'escalate_human',
        humanAction: 'accept',
      },
      10_000,
    );
    const mixed = (await sameBatch.service.mine()).created;
    expect(mixed).toHaveLength(1);
    expect(mixed[0]!.draftPolicy?.prSignals).toEqual(['conflict']);
    const grant = makePolicy({ mode: 'automatic' });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: makePolicy({
          id: 'learned-auto',
          mode: 'automatic',
          prSignals: ['failingCi'],
          allowedActions: ['escalate_human'],
          allowedPlaybooks: [],
        }),
        currentSettings: makeSettings({ mode: 'automatic', policies: [grant] }),
        isWorkspaceVisible: () => true,
      }),
    ).not.toThrow();
  });
  it('keeps non-rejected playbooks when a specific playbook is rejected', async () => {
    const target = makePolicy({
      id: 'p-pb',
      allowedActions: ['defer', 'dispatch_playbook'],
      allowedPlaybooks: ['investigate_pr_ci', 'maintain_pr'],
    });
    const h = harnessWith([target]);
    h.addEpisodes(2, {
      ...rejectCi,
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'investigate_pr_ci',
      humanAction: 'reject',
      policyIds: ['p-pb'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.allowedActions).toEqual([
      'defer',
      'dispatch_playbook',
    ]);
    expect(proposal!.draftPolicy?.allowedPlaybooks).toEqual(['maintain_pr']);
    h.service.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(h.state.settings.policies[0]!.allowedPlaybooks).toEqual([
      'maintain_pr',
    ]);
  });
  it('requires fresh post-tighten support before re-adding narrowed actions or signals', async () => {
    const target = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['defer', 'dismiss_event'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([target]);
    h.addEpisodes(
      8,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
      },
      1_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p'],
      },
      10_000,
    );
    const [tighten] = (await h.service.mine()).created;
    expect(tighten!.kind).toBe('tighten_policy');
    expect(tighten!.draftPolicy?.allowedActions).toEqual(['defer']);
    h.service.decide(tighten!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect((await h.service.mine()).created).toHaveLength(0);
    h.state.nowMs += 60_000;
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
      },
      1_000,
    );
    expect((await h.service.mine()).created).toHaveLength(0);
    h.addEpisodes(
      1,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
      },
      5_000,
    );
    const [restored] = (await h.service.mine()).created;
    expect(restored!.kind).toBe('update_policy');
    expect(restored!.draftPolicy?.allowedActions).toContain('dismiss_event');
    const signalTarget = makePolicy({
      id: 'p-sig',
      prSignals: ['failingCi', 'conflict'],
      allowedActions: ['escalate_human'],
      allowedPlaybooks: [],
    });
    const hs = harnessWith([signalTarget]);
    hs.addEpisodes(
      8,
      {
        ...rejectCi,
        proposedAction: 'escalate_human',
        humanAction: 'accept',
        policyIds: ['p-sig'],
      },
      1_000,
    );
    hs.addEpisodes(2, { ...rejectCi, policyIds: ['p-sig'] }, 10_000);
    const [signalTighten] = (await hs.service.mine()).created;
    expect(signalTighten!.kind).toBe('tighten_policy');
    expect(signalTighten!.draftPolicy?.prSignals).toEqual(['conflict']);
    hs.service.decide(signalTighten!.id, {
      choice: 'accept',
      settingsRevision: hs.state.revision,
    });
    expect((await hs.service.mine()).created).toHaveLength(0);
    hs.state.nowMs += 60_000;
    hs.addEpisodes(
      3,
      {
        ...rejectCi,
        proposedAction: 'escalate_human',
        humanAction: 'accept',
        policyIds: ['p-sig'],
      },
      1_000,
    );
    const [signalRestore] = (await hs.service.mine()).created;
    expect(signalRestore!.kind).toBe('update_policy');
    expect(signalRestore!.draftPolicy?.prSignals).toEqual([
      'conflict',
      'failingCi',
    ]);
  });
  it('consumes all policy correction evidence beyond the experience display cap', async () => {
    const auto = makePolicy({
      id: 'p-auto',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      mode: 'automatic',
      allowedActions: ['archive_session'],
      allowedPlaybooks: [],
    });
    const h = createHarness({
      initialSettings: makeSettings({
        mode: 'automatic',
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          archive: 'on_completion',
        },
        policies: [auto],
      }),
    });
    const correction = {
      ...dismissTurn,
      proposedAction: 'archive_session',
      humanAction: 'undo',
      sessionOwnership: 'agent_private',
      policyIds: ['p-auto'],
    } as const;
    h.addEpisodes(202, correction);
    const [first] = (await h.service.mine()).created;
    expect(first!.kind).toBe('tighten_policy');
    expect(first!.supportCount).toBe(202);
    expect(first!.evidenceEpisodeIds).toHaveLength(202);
    expect(first!.draftPolicy?.mode).toBe('assist');
    h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect((await h.service.mine()).created).toHaveLength(0);
    h.addEpisodes(2, correction, 300_000);
    const [next] = (await h.service.mine()).created;
    expect(next!.kind).toBe('tighten_policy');
    expect(next!.supportCount).toBe(2);
    expect(
      next!.evidenceEpisodeIds.some((id) =>
        first!.evidenceEpisodeIds.includes(id),
      ),
    ).toBe(false);
  });
  it('does not let dismissed candidates constrain later groups in the same batch', async () => {
    const h = createHarness();
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        sessionOwnership: 'agent_private',
        proposedAction: 'defer',
        humanAction: 'defer',
      },
      1_000,
    );
    const [first] = (await h.service.mine()).created;
    expect(first!.kind).toBe('create_policy');
    h.service.decide(first!.id, {
      choice: 'dismiss',
      settingsRevision: h.state.revision,
    });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        sessionOwnership: 'developer',
        proposedAction: 'dismiss_event',
        humanAction: 'accept',
      },
      10_000,
    );
    const result = await h.service.mine();
    expect(result.skippedExisting).toBe(1);
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.draftPolicy?.allowedActions).toEqual([
      'dismiss_event',
    ]);
  });
  it('ignores S11-ineligible active-watch and hard-blocker episodes for positive mining', async () => {
    const watched = createHarness();
    watched.addEpisodes(3, { ...dismissTurn, hadActiveWatch: true });
    expect((await watched.service.mine()).created).toHaveLength(0);
    const blocked = createHarness();
    blocked.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'permission_requested',
      proposedAction: 'defer',
      humanAction: 'defer',
    });
    expect((await blocked.service.mine()).created).toHaveLength(0);
  });
  it('distinguishes dismissed experiences by ownership and correction content', async () => {
    const h = createHarness();
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        sessionOwnership: 'agent_private',
        proposedAction: 'escalate_human',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: [],
      },
      1_000,
    );
    const [first] = (await h.service.mine()).created;
    expect(first!.kind).toBe('experience_candidate');
    h.service.decide(first!.id, {
      choice: 'dismiss',
      settingsRevision: h.state.revision,
    });
    expect(h.episodeStore.clear('ws-a').deletedCount).toBe(2);
    h.addEpisodes(
      2,
      {
        ...rejectCi,
        sessionOwnership: 'developer',
        proposedAction: 'escalate_human',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: [],
      },
      10_000,
    );
    const result = await h.service.mine();
    expect(result.skippedExisting).toBe(0);
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.draftExperience?.guidance).toContain(
      'developer session',
    );
  });
  it('rejects accepting an experience proposal after its evidence was cleared', async () => {
    const h = createHarness();
    h.addEpisodes(2, { ...rejectCi, policyIds: [] });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('experience_candidate');
    expect(h.episodeStore.clear('ws-a').deletedCount).toBe(2);
    expectStatus(
      () =>
        h.service.decide(proposal!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      409,
    );
    expect(h.experienceStore.listForWorkspace('ws-a')).toHaveLength(0);
  });
  it('preserves live experience status and rejects losing newer live evidence', async () => {
    const h = createHarness();
    h.addEpisodes(2, rejectCi);
    const [first] = (await h.service.mine()).created;
    h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const [entry] = h.experienceStore.listForWorkspace('ws-a');
    h.addEpisodes(1, rejectCi, 10_000);
    const [second] = (await h.service.mine()).created;
    h.experienceStore.upsert({
      id: entry!.id,
      workspaceId: entry!.workspaceId,
      eventKinds: entry!.eventKinds,
      ...(entry!.prSignals ? { prSignals: entry!.prSignals } : {}),
      title: entry!.title,
      guidance: entry!.guidance,
      evidenceEpisodeIds: entry!.evidenceEpisodeIds,
      status: 'disabled',
    });
    h.service.decide(second!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const after = h.experienceStore.listForWorkspace('ws-a');
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(entry!.id);
    expect(after[0]!.status).toBe('disabled');
    expect(after[0]!.evidenceEpisodeIds).toEqual(
      [...(second!.draftExperience?.evidenceEpisodeIds ?? [])].sort(),
    );
    const conflict = createHarness();
    conflict.addEpisodes(2, rejectCi);
    const [c1] = (await conflict.service.mine()).created;
    conflict.service.decide(c1!.id, {
      choice: 'accept',
      settingsRevision: conflict.state.revision,
    });
    const [liveEntry] = conflict.experienceStore.listForWorkspace('ws-a');
    conflict.addEpisodes(2, rejectCi, 10_000);
    const [c2] = (await conflict.service.mine()).created;
    const appended = conflict.episodeStore.append({
      ...rejectCi,
      source: 'live',
      correlationKey: 'extra-evidence',
      recordedAt: conflict.state.nowMs + 500,
    });
    const newerEvidence = [
      ...liveEntry!.evidenceEpisodeIds,
      appended.episode!.id,
    ];
    conflict.experienceStore.upsert({
      id: liveEntry!.id,
      workspaceId: liveEntry!.workspaceId,
      eventKinds: liveEntry!.eventKinds,
      ...(liveEntry!.prSignals ? { prSignals: liveEntry!.prSignals } : {}),
      title: liveEntry!.title,
      guidance: liveEntry!.guidance,
      evidenceEpisodeIds: newerEvidence,
      status: 'active',
    });
    expectStatus(
      () =>
        conflict.service.decide(c2!.id, {
          choice: 'accept',
          settingsRevision: conflict.state.revision,
        }),
      409,
    );
    expect(
      conflict.experienceStore.listForWorkspace('ws-a')[0]!.evidenceEpisodeIds,
    ).toEqual(newerEvidence);
  });
  it('supersedes stale experience proposals and ignores stale dismissed ones', async () => {
    const h = createHarness();
    h.addEpisodes(2, rejectCi);
    const [stale] = (await h.service.mine()).created;
    expect(stale!.kind).toBe('experience_candidate');
    expect(h.episodeStore.clear('ws-a').deletedCount).toBe(2);
    expectStatus(
      () =>
        h.service.decide(stale!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      409,
    );
    h.addEpisodes(3, rejectCi, 10_000);
    const reloaded = createInboxPolicyProposalService({
      file: h.file,
      isWorkspaceVisible: (ws) => h.state.visible.has(ws),
      episodeStore: h.episodeStore,
      settingsService: h.settingsService,
      experienceStore: h.experienceStore,
      now: () => h.state.nowMs,
    });
    const first = await reloaded.mine();
    expect(first.created).toHaveLength(1);
    expect(first.created[0]!.kind).toBe('experience_candidate');
    expect(reloaded.get(stale!.id).status).toBe('superseded');
    expect((await reloaded.mine()).created).toHaveLength(0);
    const dismissed = createHarness();
    dismissed.addEpisodes(2, rejectCi);
    const [ignored] = (await dismissed.service.mine()).created;
    expect(dismissed.episodeStore.clear('ws-a').deletedCount).toBe(2);
    dismissed.service.decide(ignored!.id, {
      choice: 'dismiss',
      settingsRevision: dismissed.state.revision,
    });
    dismissed.addEpisodes(3, rejectCi, 10_000);
    const next = await dismissed.service.mine();
    expect(next.skippedExisting).toBe(0);
    expect(next.created).toHaveLength(1);
  });
  it('rejects tightening drafts that zero out matched-policy action intersections', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'defer'],
      allowedPlaybooks: [],
    });
    const q = makePolicy({
      id: 'q',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p, q]);
    h.addEpisodes(2, {
      ...dismissTurn,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p'],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...p, allowedActions: ['defer'] },
        currentSettings: h.state.settings,
        isWorkspaceVisible: () => true,
        targetPolicy: p,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.allowedActions).toEqual([
      'defer',
      'dismiss_event',
    ]);
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    h.service.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const fact = {
      event: {
        workspaceId: 'ws-a',
        kind: 'turn_completed',
        id: 'e',
        version: 'v',
        sessionId: 's',
        summary: '',
        occurredAt: 1,
      },
    } as const;
    expect(
      matchInboxPolicies(h.state.settings, [fact])!.allows('dismiss_event'),
    ).toBe(true);
  });
  it('plans same-batch tightens against new rules in either group order', async () => {
    const session = {
      ...DEFAULT_INBOX_AGENT_SETTINGS.session,
      allowCreate: true,
      useWorktree: false,
    };
    const forward = createHarness({
      initialSettings: makeSettings({
        session,
        policies: [
          makePolicy({
            id: 'p-f',
            prSignals: ['conflict'],
            allowedActions: ['create_session', 'defer'],
            allowedPlaybooks: [],
          }),
        ],
      }),
    });
    forward.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['conflict'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p-f'],
      },
      1_000,
    );
    forward.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      10_000,
    );
    const createdForward = (await forward.service.mine()).created;
    expect(createdForward).toHaveLength(1);
    expect(createdForward[0]!.kind).toBe('tighten_policy');
    expect(createdForward[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    const reverse = createHarness({
      initialSettings: makeSettings({
        session,
        policies: [
          makePolicy({
            id: 'p-r',
            prSignals: ['unresolvedThreads'],
            allowedActions: ['create_session', 'defer'],
            allowedPlaybooks: [],
          }),
        ],
      }),
    });
    reverse.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        humanAction: 'accept',
        outcome: 'completed',
      },
      1_000,
    );
    reverse.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['unresolvedThreads'],
        proposedAction: 'create_session',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p-r'],
      },
      10_000,
    );
    const createdReverse = (await reverse.service.mine()).created;
    expect(createdReverse).toHaveLength(1);
    expect(createdReverse[0]!.kind).toBe('tighten_policy');
    expect(createdReverse[0]!.draftPolicy?.allowedActions).toEqual(['defer']);
    expect(createdReverse[0]!.draftPolicy?.mode).toBe('assist');
    const repeated = await reverse.service.mine();
    expect(repeated.created).toHaveLength(0);
    expect(repeated.skippedExisting).toBe(1);
    reverse.service.decide(createdReverse[0]!.id, {
      choice: 'accept',
      settingsRevision: reverse.state.revision,
    });
    expect(
      reverse.service
        .list({ workspaceId: 'ws-a', status: 'pending' })
        .items.filter((p) => p.kind === 'create_policy'),
    ).toHaveLength(0);
  });
  it('recomputes tighten mode caps from the narrowed signal scope', async () => {
    const p = makePolicy({
      id: 'p',
      prSignals: ['failingCi', 'conflict'],
      mode: 'automatic',
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const q = makePolicy({
      id: 'q',
      prSignals: ['failingCi'],
      mode: 'assist',
      allowedActions: ['create_session'],
      allowedPlaybooks: [],
    });
    const h = createHarness({
      initialSettings: makeSettings({
        mode: 'automatic',
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
        },
        policies: [p, q],
      }),
    });
    h.addEpisodes(2, {
      ...rejectCi,
      proposedAction: 'create_session',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p'],
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.prSignals).toEqual(['conflict']);
    expect(proposal!.draftPolicy?.mode).toBe('automatic');
    h.service.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(h.state.settings.policies[0]!.mode).toBe('automatic');
  });
  it('does not apply narrowing support cutoffs to unaffected signal groups', async () => {
    const p = makePolicy({
      id: 'p',
      prSignals: ['failingCi', 'conflict'],
      allowedActions: ['escalate_human'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, { ...rejectCi, policyIds: ['p'] }, 1_000);
    h.addEpisodes(
      3,
      {
        ...rejectCi,
        prSignals: ['conflict'],
        proposedAction: 'defer',
        humanAction: 'defer',
        outcome: 'completed',
      },
      10_000,
    );
    const [tighten] = (await h.service.mine()).created;
    expect(tighten!.kind).toBe('tighten_policy');
    expect(tighten!.draftPolicy?.prSignals).toEqual(['conflict']);
    h.service.decide(tighten!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    const [updated] = (await h.service.mine()).created;
    expect(updated!.kind).toBe('update_policy');
    expect(updated!.draftPolicy?.allowedActions).toContain('defer');
  });
  it('does not recreate a proposal dismissed while polishing is in flight', async () => {
    for (const experience of [false, true]) {
      let arm = false;
      let release!: () => void;
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = createHarness({
        polishRationale: async (input) => {
          if (arm) {
            started();
            await gate;
          }
          return input.deterministicRationale;
        },
      });
      if (experience) h.addEpisodes(2, { ...rejectCi, policyIds: [] });
      else h.addEpisodes(3, dismissTurn);
      const [first] = (await h.service.mine()).created;
      expect(first).toBeTruthy();
      arm = true;
      const pending = h.service.mine();
      await startedPromise;
      h.service.decide(first!.id, {
        choice: 'dismiss',
        settingsRevision: h.state.revision,
      });
      release();
      const result = await pending;
      expect(result.created).toHaveLength(0);
      expect(result.skippedExisting).toBe(1);
    }
  });
  it('replaces an obsolete pending experience proposal after live evidence advances', async () => {
    const h = createHarness();
    h.addEpisodes(2, rejectCi);
    const [first] = (await h.service.mine()).created;
    h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    h.addEpisodes(2, rejectCi, 10_000);
    const [stale] = (await h.service.mine()).created;
    expect(stale!.draftExperience?.evidenceEpisodeIds).toHaveLength(4);
    h.addEpisodes(1, rejectCi, 20_000);
    const allIds = (): string[] =>
      h.episodeStore
        .list({ workspaceId: 'ws-a', limit: 100 })
        .items.map((episode) => episode.id)
        .sort();
    const [entry] = h.experienceStore.listForWorkspace('ws-a');
    h.experienceStore.upsert({
      id: entry!.id,
      workspaceId: entry!.workspaceId,
      eventKinds: entry!.eventKinds,
      ...(entry!.prSignals ? { prSignals: entry!.prSignals } : {}),
      title: entry!.title,
      guidance: entry!.guidance,
      evidenceEpisodeIds: allIds(),
      status: 'active',
    });
    expectStatus(
      () =>
        h.service.decide(stale!.id, {
          choice: 'accept',
          settingsRevision: h.state.revision,
        }),
      409,
    );
    h.addEpisodes(1, rejectCi, 30_000);
    const result = await h.service.mine();
    expect(result.skippedExisting).toBe(0);
    expect(result.created).toHaveLength(1);
    expect(h.service.get(stale!.id).status).toBe('superseded');
    expect(result.created[0]!.draftExperience?.evidenceEpisodeIds).toEqual(
      allIds(),
    );
    h.service.decide(result.created[0]!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(
      h.experienceStore.listForWorkspace('ws-a')[0]!.evidenceEpisodeIds,
    ).toEqual(allIds());
  });
  it('preserves saved valid evidence at the 200-item experience cap', async () => {
    const h = createHarness();
    h.addEpisodes(200, rejectCi);
    const [first] = (await h.service.mine()).created;
    h.service.decide(first!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    expect(
      h.experienceStore.listForWorkspace('ws-a')[0]!.evidenceEpisodeIds,
    ).toHaveLength(200);
    h.addEpisodes(1, rejectCi, -100_000);
    const full = await h.service.mine();
    expect(full.created).toHaveLength(0);
    expect(full.skippedExisting).toBe(1);
    const control = createHarness();
    control.addEpisodes(199, rejectCi);
    const [firstControl] = (await control.service.mine()).created;
    control.service.decide(firstControl!.id, {
      choice: 'accept',
      settingsRevision: control.state.revision,
    });
    control.addEpisodes(1, rejectCi, -100_000);
    const grown = (await control.service.mine()).created;
    expect(grown).toHaveLength(1);
    expect(grown[0]!.draftExperience?.evidenceEpisodeIds).toHaveLength(200);
    control.service.decide(grown[0]!.id, {
      choice: 'accept',
      settingsRevision: control.state.revision,
    });
    expect(
      control.experienceStore.listForWorkspace('ws-a')[0]!.evidenceEpisodeIds,
    ).toHaveLength(200);
  });
  it('applies narrowing cutoffs before positive support thresholds', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event', 'defer'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...dismissTurn,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p'],
    });
    const [tighten] = (await h.service.mine()).created;
    expect(tighten!.kind).toBe('tighten_policy');
    h.service.decide(tighten!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
    });
    h.state.nowMs += 60_000;
    h.addEpisodes(3, {
      ...dismissTurn,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
    });
    const [restored] = (await h.service.mine()).created;
    expect(restored!.kind).toBe('update_policy');
    expect(restored!.supportCount).toBe(3);
    expect(restored!.agreementRate).toBe(1);
    expect(restored!.draftPolicy?.allowedActions).toContain('dismiss_event');
  });
  it('requires fresh support to restore a removed event kind but keeps retained history', async () => {
    const p = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed', 'sub_session_completed'],
      prSignals: undefined,
      allowedActions: ['dismiss_event'],
      allowedPlaybooks: [],
    });
    const h = harnessWith([p]);
    h.addEpisodes(8, dismissTurn, 1_000);
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        proposedAction: 'dismiss_event',
        humanAction: 'reject',
        outcome: 'escalated',
        policyIds: ['p'],
      },
      10_000,
    );
    const [tighten] = (await h.service.mine()).created;
    expect(tighten!.kind).toBe('tighten_policy');
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'sub_session_completed',
        proposedAction: 'defer',
        humanAction: 'accept',
      },
      20_000,
    );
    h.service.decide(tighten!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
      editedPolicy: { ...p, eventKinds: ['sub_session_completed'] },
    });
    const result = await h.service.mine();
    expect(result.created).toHaveLength(1);
    expect(result.created[0]!.kind).toBe('update_policy');
    expect(result.created[0]!.draftPolicy?.allowedActions).toContain('defer');
    expect(
      result.created.some(
        (proposal) =>
          proposal.kind === 'create_policy' &&
          proposal.draftPolicy?.eventKinds.includes('turn_completed'),
      ),
    ).toBe(false);
  });
  it('rejects tighten action removal that leaves only unusable actions for the scope', async () => {
    const p = makePolicy({
      id: 'p-all',
      prSignals: undefined,
      allowedActions: ['dispatch_playbook'],
      allowedPlaybooks: ['investigate_pr_ci', 'address_pr_review'],
    });
    const h = harnessWith([p]);
    h.addEpisodes(2, {
      ...rejectCi,
      proposedAction: 'dispatch_playbook',
      proposedPlaybook: 'investigate_pr_ci',
      humanAction: 'reject',
      policyIds: ['p-all'],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...p, allowedPlaybooks: ['address_pr_review'] },
        currentSettings: h.state.settings,
        isWorkspaceVisible: () => true,
        targetPolicy: p,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('tighten_policy');
    expect(proposal!.draftPolicy?.mode).toBe('observe');
    expect(proposal!.draftPolicy?.allowedPlaybooks).toEqual([
      'address_pr_review',
      'investigate_pr_ci',
    ]);
    const archive = makePolicy({
      id: 'p-arch',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['archive_session', 'dismiss_event'],
      allowedPlaybooks: [],
    });
    const ha = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          archive: 'never',
        },
        policies: [archive],
      }),
    });
    ha.addEpisodes(2, {
      ...dismissTurn,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'escalated',
      policyIds: ['p-arch'],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'tighten_policy',
        workspaceId: 'ws-a',
        draftPolicy: { ...archive, allowedActions: ['archive_session'] },
        currentSettings: ha.state.settings,
        isWorkspaceVisible: () => true,
        targetPolicy: archive,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    const [archiveProposal] = (await ha.service.mine()).created;
    expect(archiveProposal!.kind).toBe('experience_candidate');
  });

  it('does not supersede a pending policy when mining episode reads fail', async () => {
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
    const [proposal] = (await h.service.mine({ workspaceIds: ['ws-a'] }))
      .created;
    expect(proposal!.kind).toBe('create_policy');
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        policies: [structuredClone(proposal!.draftPolicy!)],
      },
    });
    const before = readFileSync(h.file, 'utf8');
    const spy = vi.spyOn(h.episodeStore, 'list').mockImplementationOnce(() => {
      throw new Error('episode read failed');
    });
    await expect(
      h.service.mine({ workspaceIds: ['ws-a'] }),
    ).rejects.toMatchObject({ status: 503 });
    spy.mockRestore();
    h.settingsService.update({
      revision: h.state.revision,
      settings: { ...h.state.settings, policies: [] },
    });
    expect(h.service.get(proposal!.id).status).toBe('pending');
    expect(readFileSync(h.file, 'utf8')).toBe(before);
  });

  it('does not persist stale cleanup when a post-polish episode read fails', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
          strategy: 'new_per_case',
        },
      }),
    });
    h.addEpisodes(4, {
      ...rejectCi,
      sessionOwnership: 'developer',
      proposedAction: 'create_session',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const [proposal] = (await h.service.mine({ workspaceIds: ['ws-a'] }))
      .created;
    expect(proposal!.kind).toBe('create_policy');
    h.settingsService.update({
      revision: h.state.revision,
      settings: {
        ...h.state.settings,
        session: {
          ...h.state.settings.session,
          strategy: 'existing_only',
        },
      },
    });
    const before = readFileSync(h.file, 'utf8');
    const originalList = h.episodeStore.list.bind(h.episodeStore);
    let calls = 0;
    const spy = vi.spyOn(h.episodeStore, 'list').mockImplementation((query) => {
      calls++;
      if (calls === 2) throw new Error('post-polish episode read failed');
      return originalList(query);
    });
    await expect(
      h.service.mine({ workspaceIds: ['ws-a'] }),
    ).rejects.toMatchObject({ status: 503 });
    spy.mockRestore();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(h.service.get(proposal!.id).status).toBe('pending');
    expect(readFileSync(h.file, 'utf8')).toBe(before);
  });

  it('preserves concurrent decisions when mining fails after polishing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let polishCalls = 0;
    const h = createHarness({
      polishRationale: async (input) => {
        polishCalls++;
        if (polishCalls === 2) {
          paused();
          await gate;
        }
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(3, dismissTurn);
    const [proposal] = (await h.service.mine({ workspaceIds: ['ws-a'] }))
      .created;
    expect(proposal!.kind).toBe('create_policy');
    h.service.decide(proposal!.id, {
      choice: 'snooze',
      settingsRevision: h.state.revision,
      snoozeDays: 1,
    });
    h.state.nowMs += 2 * DAY_MS;
    h.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['conflict'],
      proposedAction: 'defer',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const originalList = h.episodeStore.list.bind(h.episodeStore);
    let listCalls = 0;
    const spy = vi.spyOn(h.episodeStore, 'list').mockImplementation((query) => {
      listCalls++;
      if (listCalls === 2) throw new Error('post-polish episode read failed');
      return originalList(query);
    });
    const pendingMine = h.service.mine({ workspaceIds: ['ws-a'] });
    await pausedPromise;
    const dismissed = h.service.decide(proposal!.id, {
      choice: 'dismiss',
      settingsRevision: h.state.revision,
    });
    expect(dismissed.proposal.status).toBe('dismissed');
    release();
    await expect(pendingMine).rejects.toMatchObject({ status: 503 });
    spy.mockRestore();
    expect(h.service.get(proposal!.id).status).toBe('dismissed');
    expect(readFileSync(h.file, 'utf8')).toContain('dismissed');
  });

  it('rechecks stale policy cleanup when replanning sees new supporting episodes', async () => {
    let polishCalls = 0;
    const h = createHarness({
      polishRationale: async (input) => {
        polishCalls++;
        if (polishCalls === 2) {
          h.addEpisodes(3, dismissTurn);
        }
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(3, dismissTurn);
    const [old] = (await h.service.mine({ workspaceIds: ['ws-a'] })).created;
    expect(old!.kind).toBe('create_policy');
    expect(old!.draftPolicy?.eventKinds).toEqual(['turn_completed']);
    h.episodeStore.clear('ws-a');
    h.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['conflict'],
      proposedAction: 'defer',
      humanAction: 'accept',
      outcome: 'completed',
    });
    const result = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(h.service.get(old!.id).status).toBe('pending');
    expect(result.created.some((p) => p.id === old!.id)).toBe(false);
  });

  it('does not commit stale cleanup on a learning-change early return', async () => {
    let polishCalls = 0;
    const h = createHarness({
      polishRationale: async (input) => {
        polishCalls++;
        if (polishCalls === 2) {
          h.addEpisodes(3, dismissTurn);
          h.settingsService.update({
            revision: h.state.revision,
            settings: {
              ...h.state.settings,
              learning: {
                ...(h.state.settings.learning ?? DEFAULT_INBOX_AGENT_LEARNING),
                maxEpisodes: 2001,
              },
            },
          });
        }
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(3, dismissTurn);
    const [old] = (await h.service.mine({ workspaceIds: ['ws-a'] })).created;
    expect(old!.kind).toBe('create_policy');
    h.episodeStore.clear('ws-a');
    h.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['conflict'],
      proposedAction: 'defer',
      humanAction: 'accept',
      outcome: 'completed',
    });
    expect((await h.service.mine({ workspaceIds: ['ws-a'] })).created).toEqual(
      [],
    );
    expect(h.service.get(old!.id).status).toBe('pending');
  });

  it('sees a concurrently created and dismissed proposal during polishing', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let paused!: () => void;
    const pausedPromise = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let polishCalls = 0;
    const h = createHarness({
      polishRationale: async (input) => {
        polishCalls++;
        if (polishCalls === 1) {
          paused();
          await gate;
        }
        return input.deterministicRationale;
      },
    });
    h.addEpisodes(3, dismissTurn);
    const firstMine = h.service.mine({ workspaceIds: ['ws-a'] });
    await pausedPromise;
    const [second] = (await h.service.mine({ workspaceIds: ['ws-a'] })).created;
    expect(second).toBeDefined();
    h.service.decide(second!.id, {
      choice: 'dismiss',
      settingsRevision: h.state.revision,
    });
    release();
    const result = await firstMine;
    expect(result.created).toEqual([]);
    expect(h.service.get(second!.id).status).toBe('dismissed');
  });
  it('supersedes a persisted pending tighten when a new episode removes its last usable action', async () => {
    const { prSignals: _omit, ...p } = makePolicy({
      id: 'p',
      eventKinds: ['turn_completed'],
      allowedActions: ['complete_case', 'dismiss_event'],
      allowedPlaybooks: [],
    });
    const h = createHarness({
      initialSettings: makeSettings({
        policies: [p],
        session: {
          ...makeSettings().session,
          archive: 'on_completion',
        },
      }),
    });
    h.addEpisodes(2, {
      ...dismissTurn,
      proposedAction: 'dismiss_event',
      humanAction: 'reject',
      outcome: 'completed',
      policyIds: ['p'],
    });
    const [tighten] = (await h.service.mine()).created;
    expect(tighten!.kind).toBe('tighten_policy');
    expect(tighten!.draftPolicy?.allowedActions).toEqual(['complete_case']);
    const reopen = () =>
      createInboxPolicyProposalService({
        file: h.file,
        isWorkspaceVisible: (ws) => h.state.visible.has(ws),
        episodeStore: h.episodeStore,
        settingsService: h.settingsService,
        experienceStore: h.experienceStore,
        now: () => h.state.nowMs,
      });
    const before = reopen();
    await before.mine();
    expect(before.get(tighten!.id).status).toBe('pending');
    h.addEpisodes(
      1,
      {
        ...dismissTurn,
        sessionOwnership: 'none',
        proposedAction: 'defer',
        humanAction: 'accept',
        outcome: 'escalated',
        policyIds: [],
      },
      20_000,
    );
    const after = reopen();
    await after.mine();
    expect(after.get(tighten!.id).status).toBe('superseded');
    const persisted = JSON.parse(readFileSync(h.file, 'utf8')) as {
      proposals: Array<{ id: string; status: string }>;
    };
    expect(
      persisted.proposals.find((row) => row.id === tighten!.id)?.status,
    ).toBe('superseded');
    const liveIds = h.episodeStore
      .list({ workspaceId: 'ws-a', limit: 100 })
      .items.map((ep) => ep.id);
    expect(
      tighten!.evidenceEpisodeIds.every((id) => liveIds.includes(id)),
    ).toBe(true);
  });
});
