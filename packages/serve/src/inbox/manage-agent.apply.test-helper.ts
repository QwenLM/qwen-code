/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
  type InboxAgentPolicy,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import {
  InboxAgentSettingsError,
  type InboxAgentSettingsService,
  type SettingsView,
} from './agent-settings.js';
import { createInboxCaseStore } from './case-store.js';
import { createInboxEpisodeStore } from './episode-store.js';
import { createInboxExperienceStore } from './experience-store.js';
import {
  createInboxManageAgent,
  type InboxManagementProposal,
} from './manage-agent.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
} from './policy-proposals.js';

const tempDirs: string[] = [];

export function cleanupApplyHarnessDirs() {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
}

export const makePolicy = (
  overrides: Partial<InboxAgentPolicy> = {},
): InboxAgentPolicy => ({
  id: 'pol-existing',
  name: 'Existing Policy',
  enabled: true,
  workspaceIds: ['ws-a'],
  eventKinds: ['turn_completed'],
  instructions: 'Dismiss routine completions.',
  mode: 'assist',
  allowedActions: ['dismiss_event', 'defer'],
  allowedPlaybooks: [],
  ...overrides,
});

export function createApplyHarness(options?: {
  proposalTtlMs?: number;
  maxPendingProposals?: number;
  onModel?: () => void | Promise<void>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-manage-apply-'));
  tempDirs.push(dir);
  const state = {
    nowMs: Date.parse('2026-12-23T12:00:00.000Z'),
    revision: 10,
    visible: new Set(['ws-a', 'ws-b']),
    modelServiceIds: ['model-1'],
    failNextSettingsUpdate: false,
    settings: {
      ...DEFAULT_INBOX_AGENT_SETTINGS,
      mode: 'assist',
      modelServiceId: 'model-1',
      workspaceIds: ['ws-a', 'ws-b'],
      policies: [makePolicy()],
      learning: {
        ...DEFAULT_INBOX_AGENT_LEARNING,
        enabled: true,
        minPatternSupport: 3,
        minAgreementRate: 0.75,
      },
    } as InboxAgentSettings,
  };
  const isVisible = (ws: string) => state.visible.has(ws);
  const view = (): SettingsView =>
    structuredClone({
      revision: state.revision,
      settings: state.settings,
      workspaceIds: [...state.visible],
      modelServiceIds: [...state.modelServiceIds],
    });
  const settingsService: Pick<InboxAgentSettingsService, 'current' | 'update'> =
    {
      current: view,
      update(input: unknown): SettingsView {
        if (state.failNextSettingsUpdate) {
          state.failNextSettingsUpdate = false;
          throw new Error('disk EIO on /private/settings.json');
        }
        const req = input as { revision: number; settings: InboxAgentSettings };
        const parsed = inboxAgentSettingsSchema.safeParse(req.settings);
        if (!parsed.success)
          throw new InboxAgentSettingsError(400, 'Invalid settings');
        if (req.revision !== state.revision)
          throw new InboxAgentSettingsError(
            409,
            'Inbox Agent settings changed',
          );
        state.settings = structuredClone(parsed.data);
        state.revision++;
        return view();
      },
    };
  const caseStore = createInboxCaseStore({
    file: join(dir, 'inbox.cases.json'),
    visible: isVisible,
    settingsRevision: () => state.revision,
    canRedirect: () => true,
  });
  const episodeStore = createInboxEpisodeStore({
    file: join(dir, 'inbox.episodes.json'),
    visible: isVisible,
    learning: () => state.settings.learning!,
    now: () => state.nowMs,
  });
  for (let i = 0; i < 3; i++) {
    episodeStore.append({
      id: `ep-b-${i}`,
      source: 'live',
      workspaceId: 'ws-b',
      correlationKey: `corr-b-${i}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accepted dismiss on ws-b ${i}`,
      recordedAt: state.nowMs - 20_000 + i * 1_000,
    });
  }
  for (let i = 0; i < 2; i++) {
    episodeStore.append({
      id: `ep-a-rej-${i}`,
      source: 'live',
      workspaceId: 'ws-a',
      correlationKey: `corr-a-rej-${i}`,
      eventKind: 'pr_attention',
      prSignals: ['failingCi'],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      humanAction: 'reject',
      outcome: 'escalated',
      summary: `Rejected CI auto action ${i}`,
      recordedAt: state.nowMs - 15_000 + i * 1_000,
    });
  }
  const experienceStore = createInboxExperienceStore({
    file: join(dir, 'inbox.experience.json'),
    isWorkspaceAuthorized: isVisible,
    now: () => state.nowMs,
  });
  const proposalService = createInboxPolicyProposalService({
    file: resolveInboxProposalsFilePath(join(dir, 'inbox.audit.json')),
    isWorkspaceVisible: isVisible,
    episodeStore,
    settingsService,
    experienceStore,
    now: () => state.nowMs,
  });
  let reply = '';
  const agent = createInboxManageAgent({
    isWorkspaceVisible: isVisible,
    settingsService,
    caseStore,
    episodeStore,
    experienceStore,
    proposalService,
    completeModel: async () => {
      await options?.onModel?.();
      return reply;
    },
    proposalTtlMs: options?.proposalTtlMs,
    maxPendingProposals: options?.maxPendingProposals,
    now: () => state.nowMs,
  });
  return {
    state,
    agent,
    episodeStore,
    experienceStore,
    proposalService,
    async propose(payload: unknown, workspaceId?: string) {
      reply = typeof payload === 'string' ? payload : JSON.stringify(payload);
      const res = await agent.manage({
        message: 'Execute management change',
        ...(workspaceId ? { workspaceId } : {}),
      });
      if (res.kind !== 'proposal') throw new Error('Expected proposal');
      return res.proposal;
    },
    apply({ id: proposalId, settingsRevision }: InboxManagementProposal) {
      return agent.apply({ proposalId, settingsRevision });
    },
  };
}

export function appendAcceptedWsB(
  h: ReturnType<typeof createApplyHarness>,
  start: number,
  end: number,
) {
  for (let i = start; i < end; i++) {
    h.episodeStore.append({
      id: `ep-b-${i}`,
      source: 'live',
      workspaceId: 'ws-b',
      correlationKey: `corr-b-${i}`,
      eventKind: 'turn_completed',
      prSignals: [],
      sessionOwnership: 'developer',
      hadActiveWatch: false,
      proposedAction: 'dismiss_event',
      humanAction: 'accept',
      outcome: 'completed',
      summary: `Accepted dismiss on ws-b ${i}`,
      recordedAt: h.state.nowMs - 18_000 + i * 1_000,
    });
  }
}

export function appendRejectedWsB(h: ReturnType<typeof createApplyHarness>) {
  h.episodeStore.append({
    id: 'ep-b-reject',
    source: 'live',
    workspaceId: 'ws-b',
    correlationKey: 'corr-b-reject',
    eventKind: 'turn_completed',
    prSignals: [],
    sessionOwnership: 'developer',
    hadActiveWatch: false,
    proposedAction: 'dismiss_event',
    humanAction: 'reject',
    outcome: 'escalated',
    summary: 'Rejected auto dismiss on ws-b',
    recordedAt: h.state.nowMs - 5_000,
  });
}
