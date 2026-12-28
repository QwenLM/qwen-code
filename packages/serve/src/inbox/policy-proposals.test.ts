/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  INBOX_AGENT_PLAYBOOK_IDS,
  inboxAgentSettingsSchema,
  type InboxAgentLearningSettings,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InboxAgentSettingsError,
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
  InboxProposalError,
  assertDraftPolicyNoEscalation,
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
  type InboxProposalRationalePolisher,
} from './policy-proposals.js';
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
  summary: 'Dismiss completed turn',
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
    id: 'pol-ci',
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
  learningOverrides: Partial<InboxAgentLearningSettings> = {},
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
      ...learningOverrides,
    },
    ...overrides,
  };
}
function createHarness(options?: {
  initialSettings?: InboxAgentSettings;
  visibleWorkspaces?: string[];
  polishRationale?: InboxProposalRationalePolisher;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-proposals-'));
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
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'agent.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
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
  const makeService = (polisher = options?.polishRationale) =>
    createInboxPolicyProposalService({
      file,
      isWorkspaceVisible: isVisible,
      episodeStore,
      settingsService,
      experienceStore,
      polishRationale: polisher,
      now: () => state.nowMs,
    });
  const service = makeService();
  function addEpisodes(
    count: number,
    template: EpisodeTemplate,
    startOffsetMs = 1_000,
  ) {
    for (let i = 0; i < count; i++) {
      episodeStore.append({
        source: 'live',
        correlationKey: `c-${template.workspaceId}-${template.eventKind}-${startOffsetMs}-${i}`,
        recordedAt: state.nowMs - 60_000 + startOffsetMs + i * 1_000,
        ...template,
      });
    }
  }
  return {
    file,
    state,
    episodeStore,
    experienceStore,
    settingsService,
    service,
    makeService,
    addEpisodes,
  };
}
describe('resolveInboxProposalsFilePath & private 0600 storage security', () => {
  it('resolves sibling proposals file paths and enforces 0600 + reload round-trip', async () => {
    expect(
      resolveInboxProposalsFilePath('/var/lib/qwen/serve/inbox/p.audit.json'),
    ).toBe('/var/lib/qwen/serve/inbox/p.proposals.json');
    expect(resolveInboxProposalsFilePath('/var/lib/qwen/serve/inbox/a')).toBe(
      '/var/lib/qwen/serve/inbox/a.proposals.json',
    );
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(h.file).mode & 0o777).toBe(0o600);
    }
    expect(h.makeService().list().items).toEqual(mined.created);
    const proposal = mined.created[0]!;
    const { modeShiftCounts } = proposal.replaySummary;
    expect(modeShiftCounts.toOff).toBe(0);
    expect(proposal.replaySummary.samples).toHaveLength(
      proposal.replaySummary.sampleCount,
    );
    const reopened = h.makeService();
    expect(reopened.list().items).toStrictEqual(mined.created);
    reopened.decide(proposal.id, {
      choice: 'dismiss',
      settingsRevision: h.state.revision,
    });
    const restored = h.makeService().get(proposal.id);
    expect(restored.status).toBe('dismissed');
    expect(restored.replaySummary).toStrictEqual(proposal.replaySummary);
    expect(restored.replaySummary.modeShiftCounts.toOff).toBe(0);
    for (const invalid of [
      { toOff: undefined },
      { toOff: -1 },
      { toOff: 0.5 },
      { toOff: Number.MAX_SAFE_INTEGER + 1 },
      { toOff: '0' },
      { toOff: null },
      { toOff: false },
      { toFuture: 0 },
    ]) {
      const replaySummary = {
        ...proposal.replaySummary,
        modeShiftCounts: { ...modeShiftCounts, ...invalid },
      };
      const proposals = [{ ...proposal, replaySummary }];
      writeFileSync(h.file, JSON.stringify({ version: 1, proposals }));
      expect(() => h.makeService()).toThrowError(
        expect.objectContaining({ status: 503 }),
      );
    }
    const snoozed = { ...proposal, status: 'snoozed' };
    writeFileSync(h.file, JSON.stringify({ version: 1, proposals: [snoozed] }));
    expect(() => h.makeService()).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
  });
  it('fails closed with 503 on symlink, hardlink, permissive mode, empty, or corrupt store', () => {
    const dir = mkdtempSync(join(tmpdir(), 'inbox-prop-sec-'));
    tempDirs.push(dir);
    const h = createHarness();
    const open = (targetFile: string) =>
      createInboxPolicyProposalService({
        file: targetFile,
        isWorkspaceVisible: () => true,
        episodeStore: h.episodeStore,
        settingsService: h.settingsService,
        experienceStore: h.experienceStore,
      });
    const realFile = join(dir, 'real.json');
    const linkFile = join(dir, 'sym.proposals.json');
    writeFileSync(realFile, '{"version":1,"proposals":[]}', { mode: 0o600 });
    symlinkSync(realFile, linkFile);
    expect(() => open(linkFile)).toThrowError(InboxProposalError);
    expect(() => open(linkFile)).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
    const hardA = join(dir, 'hard-a.proposals.json');
    const hardB = join(dir, 'hard-b.proposals.json');
    writeFileSync(hardA, '{"version":1,"proposals":[]}', { mode: 0o600 });
    linkSync(hardA, hardB);
    expect(() => open(hardA)).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
    if (process.platform !== 'win32') {
      const worldFile = join(dir, 'world.proposals.json');
      writeFileSync(worldFile, '{"version":1,"proposals":[]}', { mode: 0o644 });
      chmodSync(worldFile, 0o644);
      expect(() => open(worldFile)).toThrowError(
        expect.objectContaining({ status: 503 }),
      );
    }
    const emptyFile = join(dir, 'empty.proposals.json');
    writeFileSync(emptyFile, '', { mode: 0o600 });
    expect(() => open(emptyFile)).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
    const badJson = join(dir, 'bad.proposals.json');
    writeFileSync(badJson, '{"version":2,"proposals":[]}', { mode: 0o600 });
    expect(() => open(badJson)).toThrowError(
      expect.objectContaining({ status: 503 }),
    );
  });
});
describe('mine(): fail-closed, correction priority, positive patterns, replay, polisher, dedup', () => {
  it('fails closed with 403 when learning is disabled or requested workspace is unauthorized', async () => {
    const disabled = createHarness({
      initialSettings: makeSettings({}, { enabled: false }),
    });
    await expect(disabled.service.mine()).rejects.toMatchObject({
      status: 403,
    });
    const enabled = createHarness({
      initialSettings: makeSettings({ workspaceIds: ['ws-a'] }),
      visibleWorkspaces: ['ws-a', 'ws-b'],
    });
    await expect(
      enabled.service.mine({ workspaceIds: ['ws-b'] }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      enabled.service.mine({ workspaceIds: ['ws-untrusted'] }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      enabled.service.mine({ workspaceIds: [] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(enabled.service.mine({ extra: true })).rejects.toMatchObject({
      status: 400,
    });
  });
  it('prioritizes correction-driven tighten_policy (narrow prSignals, drop action, downgrade mode) and deduplicates', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        mode: 'automatic',
        session: {
          ...DEFAULT_INBOX_AGENT_SETTINGS.session,
          allowCreate: true,
          useWorktree: false,
        },
        policies: [
          makePolicy({
            id: 'p-multi-sig',
            prSignals: ['failingCi', 'conflict'],
            mode: 'assist',
            allowedActions: ['create_session', 'defer', 'escalate_human'],
          }),
          makePolicy({
            id: 'p-multi-act',
            prSignals: ['changesRequested'],
            allowedActions: ['create_session', 'defer'],
          }),
          makePolicy({
            id: 'p-auto',
            eventKinds: ['turn_completed'],
            prSignals: undefined,
            mode: 'automatic',
            allowedActions: ['dismiss_event'],
            allowedPlaybooks: [],
          }),
        ],
      }),
    });
    h.addEpisodes(2, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'agent_private',
      proposedAction: 'escalate_human',
      policyIds: ['p-multi-sig'],
      humanAction: 'reject',
    });
    h.addEpisodes(
      6,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'agent_private',
        proposedAction: 'defer',
        policyIds: ['p-multi-sig'],
      },
      10_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['changesRequested'],
        sessionOwnership: 'none',
        proposedAction: 'create_session',
        policyIds: ['p-multi-act'],
        humanAction: 'reject',
      },
      20_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        policyIds: ['p-auto'],
        humanAction: 'undo',
        outcome: 'reverted',
      },
      30_000,
    );
    const first = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(first.skippedExisting).toBe(0);
    expect(first.created).toHaveLength(3);
    const byTarget = new Map(first.created.map((p) => [p.targetPolicyId, p]));
    const sigProp = byTarget.get('p-multi-sig')!;
    expect(sigProp.kind).toBe('tighten_policy');
    expect(sigProp.draftPolicy?.prSignals).toEqual(['conflict']);
    expect(sigProp.supportCount).toBe(2);
    expect(sigProp.contradictionCount).toBe(6);
    expect(sigProp.agreementRate).toBe(0.25);
    expect(sigProp.replaySummary.corpusDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(sigProp.replaySummary.workspaceIds).toEqual(['ws-a']);
    const { samples, sampleCount, modeShiftCounts } = sigProp.replaySummary;
    expect(samples).toHaveLength(sampleCount);
    const turnedOff = samples!.filter(
      (s) => s.baselineMode !== 'off' && s.candidateMode === 'off',
    );
    expect(turnedOff.length).toBeGreaterThan(0);
    expect(modeShiftCounts.toOff).toBe(turnedOff.length);
    expect(h.makeService().get(sigProp.id).replaySummary).toStrictEqual(
      sigProp.replaySummary,
    );
    const actProp = byTarget.get('p-multi-act')!;
    expect(actProp.draftPolicy?.allowedActions).toEqual(['defer']);
    expect(actProp.draftPolicy?.allowedPlaybooks).toEqual([]);
    const autoProp = byTarget.get('p-auto')!;
    expect(autoProp.draftPolicy?.mode).toBe('assist');
    expect(
      autoProp.replaySummary.modeShiftCounts.toAssist,
    ).toBeGreaterThanOrEqual(2);
    const second = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(second.created).toHaveLength(0);
    expect(second.skippedExisting).toBe(3);
  });
  it('emits experience_candidate for already-observe, shared multi-workspace, or unmatched corrections', async () => {
    const h = createHarness({
      initialSettings: makeSettings({
        policies: [
          makePolicy({
            id: 'p-obs',
            mode: 'observe',
            allowedActions: ['defer'],
            allowedPlaybooks: [],
          }),
          makePolicy(),
          makePolicy({
            id: 'p-shared',
            workspaceIds: ['ws-a', 'ws-b'],
            eventKinds: ['turn_errored'],
            prSignals: undefined,
            allowedActions: ['defer'],
            allowedPlaybooks: [],
          }),
        ],
      }),
    });
    h.addEpisodes(2, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      policyIds: ['p-obs'],
      humanAction: 'redirect',
    });
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'turn_errored',
        policyIds: ['p-shared'],
        humanAction: 'reject',
      },
      5_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'sub_session_failed',
        sessionOwnership: 'agent_private',
        policyIds: ['pol-ci'],
        humanAction: 'redirect',
      },
      10_000,
    );
    const mined = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(mined.created).toHaveLength(3);
    expect(mined.created.every((p) => p.kind === 'experience_candidate')).toBe(
      true,
    );
    for (const p of mined.created) {
      expect(p.draftExperience?.workspaceId).toBe('ws-a');
      expect(p.draftPolicy).toBeUndefined();
      expect(p.replaySummary.corpusDigest).toMatch(/^[0-9a-f]{64}$/);
    }
  });
  it('mines create_policy/update_policy, respects thresholds & capability filters, and isolates rationale polisher', async () => {
    const polisher = vi.fn<InboxProposalRationalePolisher>((input) => {
      if (input.draftPolicy) {
        (input.draftPolicy as InboxAgentPolicy).mode = 'automatic';
        (input.draftPolicy as InboxAgentPolicy).allowedActions.push(
          'resume_session',
        );
      }
      if (input.kind === 'update_policy') throw new Error('model offline');
      return 'Polished\nrationale Bearer supersecrettoken12345 \u0007\u202E';
    });
    const h = createHarness({
      initialSettings: makeSettings({
        mode: 'automatic',
        policies: [
          makePolicy({
            id: 'p-obs-ci',
            mode: 'observe',
          }),
          makePolicy({
            id: 'p-covered',
            eventKinds: ['sub_session_completed'],
            prSignals: undefined,
            mode: 'assist',
            allowedActions: ['dismiss_event'],
            allowedPlaybooks: [],
          }),
        ],
      }),
      polishRationale: polisher,
    });
    h.addEpisodes(3, { ...dismissTurn, summary: 'Dismiss turn' });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        eventKind: 'pr_attention',
        prSignals: ['failingCi'],
        sessionOwnership: 'agent_private',
        proposedAction: 'escalate_human',
      },
      10_000,
    );
    h.addEpisodes(
      4,
      {
        ...dismissTurn,
        eventKind: 'sub_session_completed',
        sessionOwnership: 'agent_private',
      },
      20_000,
    );
    h.addEpisodes(
      2,
      {
        ...dismissTurn,
        eventKind: 'pr_merged_cleanup',
        sessionOwnership: 'agent_private',
        humanAction: 'manual_archive',
      },
      30_000,
    );
    for (const [offset, extra] of [
      [
        40_000,
        {
          eventKind: 'pr_attention' as const,
          prSignals: ['conflict' as const],
          proposedAction: 'dispatch_playbook' as const,
          proposedPlaybook: 'resolve_pr_conflict' as const,
        },
      ],
      [
        50_000,
        {
          eventKind: 'turn_errored' as const,
          prSignals: [],
          proposedAction: 'resume_session' as const,
        },
      ],
      [
        60_000,
        {
          eventKind: 'pr_attention' as const,
          prSignals: ['unresolvedThreads' as const],
          proposedAction: 'create_session' as const,
        },
      ],
    ] as const) {
      h.addEpisodes(4, { ...dismissTurn, ...extra }, offset);
    }
    const mined = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(mined.created).toHaveLength(2);
    expect(polisher).toHaveBeenCalledTimes(2);
    const createProp = mined.created.find((p) => p.kind === 'create_policy')!;
    expect(createProp.draftPolicy?.mode).toBe('assist');
    expect(createProp.draftPolicy?.allowedActions).toEqual(['dismiss_event']);
    expect(createProp.rationale).toContain('Polished rationale');
    expect(createProp.rationale).toContain('[REDACTED]');
    expect(createProp.rationale).not.toContain('supersecrettoken');
    expect(createProp.rationale).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    const updateProp = mined.created.find((p) => p.kind === 'update_policy')!;
    expect(updateProp.targetPolicyId).toBe('p-obs-ci');
    expect(updateProp.draftPolicy?.mode).toBe('assist');
    expect(updateProp.rationale).toContain('Update policy');
  });
  it('does not round support up to the agreement threshold', async () => {
    const h = createHarness({
      initialSettings: makeSettings({}, { minAgreementRate: 0.71429 }),
    });
    const race = h.makeService(() => {
      h.settingsService.update({
        revision: h.state.revision,
        settings: makeSettings({}, { minPatternSupport: 6 }),
      });
      return undefined;
    });
    const sample = { ...dismissTurn, summary: 'Dismiss' };
    h.addEpisodes(5, sample);
    h.addEpisodes(2, { ...sample, humanAction: 'none' }, 10_000);
    expect((await h.service.mine()).created).toHaveLength(0);
    h.state.settings.learning!.minAgreementRate = 5 / 7;
    expect((await race.mine()).created).toHaveLength(0);
    expect(h.state.settings.learning?.minPatternSupport).toBe(6);
    h.state.settings = makeSettings({}, { minAgreementRate: 5 / 7 });
    expect((await h.service.mine()).created).toHaveLength(1);
  });
  it('deduplicates equivalent proposals across distinct sessionOwnership groups without inflating skippedExisting', async () => {
    const h = createHarness();
    h.addEpisodes(3, { ...dismissTurn, summary: 'Dev dismiss' });
    h.addEpisodes(
      3,
      {
        ...dismissTurn,
        sessionOwnership: 'agent_private',
        summary: 'Private dismiss',
      },
      10_000,
    );
    const first = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(first.created).toHaveLength(1);
    expect(first.skippedExisting).toBe(0);
    const second = await h.service.mine({ workspaceIds: ['ws-a'] });
    expect(second.created).toHaveLength(0);
    expect(second.skippedExisting).toBe(1);
  });
  it('does not regenerate a dismissed proposal on the next mine', async () => {
    const h = createHarness();
    h.addEpisodes(3, dismissTurn);
    const [proposal] = (await h.service.mine()).created;
    h.service.decide(proposal!.id, {
      choice: 'dismiss',
      settingsRevision: h.state.revision,
    });
    const next = await h.service.mine();
    expect(next.created).toHaveLength(0);
    expect(next.skippedExisting).toBe(1);
  });
});
describe('Edited acceptance replay', () => {
  it('replays the edited candidate policy and persists its report', async () => {
    const h = createHarness();
    const deferTurn: EpisodeTemplate = {
      ...dismissTurn,
      proposedAction: 'defer',
      proposedMode: 'assist',
    };
    h.addEpisodes(3, { ...deferTurn, humanAction: 'defer' });
    h.addEpisodes(
      1,
      { ...deferTurn, humanAction: 'reject', outcome: 'escalated' },
      10_000,
    );
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.kind).toBe('create_policy');
    expect(proposal!.replaySummary.falsePositiveCount).toBe(0);
    expect(proposal!.replaySummary.agreementRate).toBe(1);
    const editedPolicy = {
      ...proposal!.draftPolicy!,
      allowedActions: [
        ...proposal!.draftPolicy!.allowedActions,
        'dismiss_event' as const,
      ],
    };
    const editedReplay = replayInboxPolicies({
      baselineSettings: h.state.settings,
      candidateSettings: { ...h.state.settings, policies: [editedPolicy] },
      episodes: h.episodeStore.list({ workspaceId: 'ws-a', limit: 100 }).items,
      authorizedWorkspaceIds: ['ws-a'],
      workspaceIds: ['ws-a'],
      now: h.state.nowMs,
    });
    expect(() =>
      h.service.decide(proposal!.id, {
        choice: 'accept',
        settingsRevision: h.state.revision,
        editedPolicy,
        expectedReplayId: proposal!.replaySummary.id!,
      }),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(h.service.get(proposal!.id).status).toBe('pending');
    const accepted = h.service.decide(proposal!.id, {
      choice: 'accept',
      settingsRevision: h.state.revision,
      editedPolicy,
      expectedReplayId: editedReplay.id,
    });
    expect(accepted.proposal.replaySummary.falsePositiveCount).toBe(1);
    expect(accepted.proposal.replaySummary.agreementRate).toBe(0);
    expect(h.makeService().get(proposal!.id).replaySummary).toStrictEqual(
      accepted.proposal.replaySummary,
    );
  });
});
describe('Hard non-escalation invariants (403 enforcement)', () => {
  const disallowedPlaybooks = INBOX_AGENT_PLAYBOOK_IDS.filter(
    (id: string) => id !== 'diagnose_pr_readonly',
  );
  it.each(disallowedPlaybooks)(
    'rejects disallowed playbook %s with 403',
    (playbook) => {
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'create_policy',
          workspaceId: 'ws-a',
          draftPolicy: makePolicy({
            id: 'p-bad-pb',
            allowedActions: ['dispatch_playbook'],
            allowedPlaybooks: [playbook],
          }),
          currentSettings: makeSettings({ mode: 'assist' }),
          isWorkspaceVisible: () => true,
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
    },
  );
  it('never borrows automatic from another event, signal or a union of partial grants', async () => {
    const grant = makePolicy({ mode: 'automatic' });
    const h = createHarness({
      initialSettings: makeSettings({ mode: 'automatic', policies: [grant] }),
    });
    h.addEpisodes(3, {
      ...dismissTurn,
      eventKind: 'pr_attention',
      prSignals: ['conflict'],
      proposedAction: 'escalate_human',
      proposedMode: 'automatic',
      outcome: 'escalated',
      summary: 'Escalate conflict',
    });
    const [proposal] = (await h.service.mine()).created;
    expect(proposal!.draftPolicy?.mode).toBe('assist');
    const edits: Array<Partial<InboxAgentPolicy>> = [
      { prSignals: ['conflict'] },
      { prSignals: ['failingCi', 'conflict'] },
      { prSignals: undefined },
      { eventKinds: ['pr_attention', 'turn_errored'] },
      { eventKinds: ['turn_errored'], prSignals: undefined },
    ];
    const accept = (edit: Partial<InboxAgentPolicy>) =>
      h.service.decide(proposal!.id, {
        settingsRevision: h.state.revision,
        choice: 'accept',
        editedPolicy: { ...grant, id: 'learned', ...edit },
        expectedReplayId: proposal!.replaySummary.id!,
      });
    for (const edit of edits) {
      expect(() => accept(edit)).toThrowError(
        expect.objectContaining({ status: 403 }),
      );
    }
    h.state.settings.policies.push(
      makePolicy({
        id: 'other',
        mode: 'automatic',
        allowedActions: ['defer', 'escalate_human'],
      }),
    );
    expect(() =>
      accept({ allowedActions: ['defer', 'escalate_human'] }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    expect(h.service.get(proposal!.id).status).toBe('pending');
    expect(h.state.revision).toBe(10);
  });
  it('rejects wildcard drafts that disable signal-specific policy actions', () => {
    const pci = makePolicy({
      id: 'p-ci',
      prSignals: ['failingCi'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const wildcard = makePolicy({
      id: 'p-wild',
      prSignals: undefined,
      allowedActions: ['escalate_human'],
      allowedPlaybooks: [],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: wildcard,
        currentSettings: makeSettings({ policies: [pci] }),
        isWorkspaceVisible: () => true,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
  });
  it('rejects empty actions and ineffective update additions for enabled drafts', () => {
    const target = makePolicy({
      id: 'p-update',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const other = makePolicy({
      id: 'p-other',
      eventKinds: ['turn_completed'],
      prSignals: undefined,
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const settings = makeSettings({ policies: [target, other] });
    const drafts: InboxAgentPolicy[] = [
      makePolicy({
        id: 'p-empty',
        eventKinds: ['turn_completed'],
        prSignals: undefined,
        allowedActions: [],
        allowedPlaybooks: [],
      }),
      { ...target, allowedActions: [] },
      { ...target, allowedActions: ['defer', 'escalate_human'] },
    ];
    for (const draft of drafts) {
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: draft.id === target.id ? 'update_policy' : 'create_policy',
          workspaceId: 'ws-a',
          draftPolicy: draft,
          currentSettings: settings,
          isWorkspaceVisible: () => true,
          ...(draft.id === target.id ? { targetPolicy: target } : {}),
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
    }
  });
  it('rejects workspace/mode/action/tighten escalations with 403 and permits valid automatic & create_session grants', () => {
    const visible = (ws: string) => ws === 'ws-a' || ws === 'ws-b';
    const baseSettings = makeSettings({
      mode: 'assist',
      session: {
        ...DEFAULT_INBOX_AGENT_SETTINGS.session,
        allowCreate: true,
        useWorktree: true,
      },
    });
    for (const badWs of [['ws-a', 'ws-b'], ['ws-b'], ['ws-other']]) {
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'create_policy',
          workspaceId: 'ws-a',
          draftPolicy: makePolicy({ id: 'p-ws', workspaceIds: badWs }),
          currentSettings: baseSettings,
          isWorkspaceVisible: visible,
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
    }
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: makePolicy({ id: 'p-mode', mode: 'automatic' }),
        currentSettings: baseSettings,
        isWorkspaceVisible: visible,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    // automatic requires enabled automatic grant in SAME workspace
    const noGrantSettings = makeSettings({
      mode: 'automatic',
      policies: [
        makePolicy({
          id: 'p-auto-b',
          workspaceIds: ['ws-b'],
          mode: 'automatic',
          allowedActions: ['dismiss_event'],
          allowedPlaybooks: [],
        }),
        makePolicy({
          id: 'p-disabled-a',
          enabled: false,
          workspaceIds: ['ws-a'],
          mode: 'automatic',
          allowedActions: ['dismiss_event'],
          allowedPlaybooks: [],
        }),
      ],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: makePolicy({
          id: 'p-try',
          mode: 'automatic',
          allowedActions: ['dismiss_event'],
          allowedPlaybooks: [],
        }),
        currentSettings: noGrantSettings,
        isWorkspaceVisible: visible,
      }),
    ).toThrowError(expect.objectContaining({ status: 403 }));
    // Valid automatic grant in same workspace passes
    const grantedSettings = makeSettings({
      mode: 'automatic',
      policies: [
        makePolicy({
          id: 'p-auto-a',
          mode: 'automatic',
          allowedActions: ['escalate_human', 'defer'],
        }),
      ],
    });
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: makePolicy({ id: 'p-auto-ok', mode: 'automatic' }),
        currentSettings: grantedSettings,
        isWorkspaceVisible: visible,
      }),
    ).not.toThrow();
    // Disallowed actions & create_session gated on allowCreate && !useWorktree
    for (const act of [
      'dispatch_playbook',
      'resume_session',
      'complete_case',
      'create_session',
    ] as const) {
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'create_policy',
          workspaceId: 'ws-a',
          draftPolicy: makePolicy({
            id: `p-${act}`,
            allowedActions: [act],
            allowedPlaybooks: [],
          }),
          currentSettings: baseSettings,
          isWorkspaceVisible: visible,
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
    }
    expect(() =>
      assertDraftPolicyNoEscalation({
        kind: 'create_policy',
        workspaceId: 'ws-a',
        draftPolicy: makePolicy({
          id: 'p-create-ok',
          allowedActions: ['create_session'],
          allowedPlaybooks: [],
        }),
        currentSettings: makeSettings({
          session: {
            ...DEFAULT_INBOX_AGENT_SETTINGS.session,
            allowCreate: true,
            useWorktree: false,
          },
        }),
        isWorkspaceVisible: visible,
      }),
    ).not.toThrow();
    // tighten_policy cannot raise mode or expand actions/playbooks/eventKinds/prSignals
    const target = makePolicy({
      id: 'p-target',
      mode: 'assist',
      prSignals: ['failingCi'],
      allowedActions: ['defer'],
      allowedPlaybooks: [],
    });
    const tightenSettings = makeSettings({
      mode: 'automatic',
      policies: [
        target,
        makePolicy({
          id: 'p-grant',
          mode: 'automatic',
          allowedActions: ['defer', 'escalate_human'],
        }),
      ],
    });
    const patches: Array<Partial<InboxAgentPolicy>> = [
      { mode: 'automatic' },
      { allowedActions: ['defer', 'escalate_human'] },
      { allowedPlaybooks: ['investigate_pr_ci'] },
      { eventKinds: ['pr_attention', 'turn_completed'] },
      { prSignals: ['failingCi', 'conflict'] },
      { prSignals: undefined },
    ];
    for (const patch of patches) {
      expect(() =>
        assertDraftPolicyNoEscalation({
          kind: 'tighten_policy',
          workspaceId: 'ws-a',
          targetPolicy: target,
          draftPolicy: { ...target, ...patch },
          currentSettings: tightenSettings,
          isWorkspaceVisible: visible,
        }),
      ).toThrowError(expect.objectContaining({ status: 403 }));
    }
  });
});

describe('outcome milestone deduplication in mining', () => {
  it('counts one human choice when a matching outcome milestone shares case and decision', async () => {
    const h = createHarness({
      initialSettings: makeSettings({}, { minAgreementRate: 0.8 }),
    });
    for (let i = 0; i < 3; i++) {
      h.episodeStore.append({
        source: 'live',
        correlationKey: `c-${i}`,
        recordedAt: h.state.nowMs - 60_000 + i * 1000,
        ...dismissTurn,
        caseId: `case-${i}`,
        decisionId: `dec-${i}`,
      });
    }
    h.episodeStore.append({
      source: 'live',
      correlationKey: 'c-milestone',
      recordedAt: h.state.nowMs - 55_000,
      ...dismissTurn,
      humanAction: 'none',
      caseId: 'case-0',
      decisionId: 'dec-0',
      summary: 'Outcome milestone',
    });
    const mined = await h.service.mine();
    expect(mined.created).toHaveLength(1);
    expect(mined.created[0]?.supportCount).toBe(3);
  });
});
