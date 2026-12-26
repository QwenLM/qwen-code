/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import {
  knowledgePreviewValidator,
  parseKnowledgeRequest,
} from './inbox-knowledge-client.js';
import type { InboxSchedulerJsonRequest } from './inbox-scheduler-requests.js';
import {
  learningItemPath,
  learningValidators,
  type DaemonInboxBackfillRequest,
  type DaemonInboxBackfillResult,
  type DaemonInboxClearEpisodesRequest,
  type DaemonInboxClearEpisodesResult,
  type DaemonInboxEpisodePage,
  type DaemonInboxEpisodesQuery,
  type DaemonInboxExperienceDeleteResult,
  type DaemonInboxExperienceEntry,
  type DaemonInboxExperienceList,
  type DaemonInboxExperienceQuery,
  type DaemonInboxExperienceUpsertRequest,
  type DaemonInboxLearningClient,
  type DaemonInboxManageApplyRequest,
  type DaemonInboxManageApplyResult,
  type DaemonInboxManageRequest,
  type DaemonInboxManageResponse,
  type DaemonInboxMineProposalsRequest,
  type DaemonInboxMineProposalsResult,
  type DaemonInboxProposalDecideRequest,
  type DaemonInboxProposalDecideResult,
  type DaemonInboxProposalList,
  type DaemonInboxProposalRollbackRequest,
  type DaemonInboxProposalRollbackResult,
  type DaemonInboxProposalsQuery,
  type DaemonInboxReplayReport,
  type DaemonInboxReplayRequest,
} from './inbox-learning.js';

async function sendInboxLearning<T>(
  send: InboxSchedulerJsonRequest,
  path: string,
  validate: (value: unknown) => T,
  signal?: AbortSignal,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const value = await send(
    `/daemon/inbox/agent/${path}`,
    `${method} /daemon/inbox/agent/${path.split('?')[0]}`,
    { mode: 'rest', method, body, signal },
  );
  return validate(value);
}

function withQuery(
  path: string,
  params: Record<string, string | number | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

export function makeInboxLearning(
  send: InboxSchedulerJsonRequest,
): DaemonInboxLearningClient {
  return {
    listInboxEpisodes(
      { workspaceId, eventKind, cursor, limit }: DaemonInboxEpisodesQuery = {},
      signal?: AbortSignal,
    ): Promise<DaemonInboxEpisodePage> {
      return sendInboxLearning(
        send,
        withQuery('learning/episodes', {
          workspaceId,
          eventKind,
          cursor,
          limit,
        }),
        learningValidators().episodePage,
        signal,
      );
    },

    backfillInboxEpisodes(
      request: DaemonInboxBackfillRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxBackfillResult> {
      return sendInboxLearning(
        send,
        'learning/backfill',
        learningValidators().backfillResult,
        signal,
        'POST',
        request,
      );
    },

    clearInboxEpisodes(
      { workspaceId }: DaemonInboxClearEpisodesRequest = {},
      signal?: AbortSignal,
    ): Promise<DaemonInboxClearEpisodesResult> {
      return sendInboxLearning(
        send,
        withQuery('learning/episodes', { workspaceId }),
        learningValidators().clearEpisodesResult,
        signal,
        'DELETE',
      );
    },

    listInboxExperience(
      { workspaceId, status }: DaemonInboxExperienceQuery = {},
      signal?: AbortSignal,
    ): Promise<DaemonInboxExperienceList> {
      return sendInboxLearning(
        send,
        withQuery('learning/experience', { workspaceId, status }),
        learningValidators().experienceList,
        signal,
      );
    },

    upsertInboxExperience(
      entry: DaemonInboxExperienceUpsertRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxExperienceEntry> {
      return sendInboxLearning(
        send,
        'learning/experience',
        learningValidators().experienceEntry,
        signal,
        'POST',
        entry,
      );
    },

    async deleteInboxExperience(
      id: string,
      signal?: AbortSignal,
    ): Promise<DaemonInboxExperienceDeleteResult> {
      return sendInboxLearning(
        send,
        learningItemPath('learning/experience', id, 'experience'),
        learningValidators().experienceDeleteResult,
        signal,
        'DELETE',
      );
    },

    listInboxProposals(
      { workspaceId, status }: DaemonInboxProposalsQuery = {},
      signal?: AbortSignal,
    ): Promise<DaemonInboxProposalList> {
      return sendInboxLearning(
        send,
        withQuery('learning/proposals', { workspaceId, status }),
        learningValidators().proposalList,
        signal,
      );
    },

    mineInboxProposals(
      request: DaemonInboxMineProposalsRequest = {},
      signal?: AbortSignal,
    ): Promise<DaemonInboxMineProposalsResult> {
      return sendInboxLearning(
        send,
        'learning/proposals/mine',
        learningValidators().mineProposalsResult,
        signal,
        'POST',
        request,
      );
    },

    async decideInboxProposal(
      id: string,
      request: DaemonInboxProposalDecideRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxProposalDecideResult> {
      return sendInboxLearning(
        send,
        `${learningItemPath('learning/proposals', id, 'proposal')}/decide`,
        learningValidators().decideResult(id),
        signal,
        'POST',
        request,
      );
    },

    async rollbackInboxProposal(
      id: string,
      request: DaemonInboxProposalRollbackRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxProposalRollbackResult> {
      return sendInboxLearning(
        send,
        `${learningItemPath('learning/proposals', id, 'proposal')}/rollback`,
        learningValidators().rollbackResult(id),
        signal,
        'POST',
        request,
      );
    },

    replayInboxPolicy(
      request: DaemonInboxReplayRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxReplayReport> {
      return sendInboxLearning(
        send,
        'learning/replay',
        learningValidators().replayReport,
        signal,
        'POST',
        request,
      );
    },

    async previewInboxKnowledge(request, signal) {
      const body = parseKnowledgeRequest({ ...request });
      return sendInboxLearning(
        send,
        'manage/knowledge/preview',
        knowledgePreviewValidator(body),
        signal,
        'POST',
        body,
      );
    },

    askInboxAgentManager(
      request: DaemonInboxManageRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxManageResponse> {
      return sendInboxLearning(
        send,
        'manage',
        learningValidators().manageResponse,
        signal,
        'POST',
        request,
      );
    },

    applyInboxAgentProposal(
      request: DaemonInboxManageApplyRequest,
      signal?: AbortSignal,
    ): Promise<DaemonInboxManageApplyResult> {
      return sendInboxLearning(
        send,
        'manage/apply',
        learningValidators().manageApplyResult,
        signal,
        'POST',
        request,
      );
    },
  };
}

export function createInboxLearningClient(
  client: Pick<DaemonClient, 'inboxLearning'>,
): DaemonInboxLearningClient {
  return client.inboxLearning;
}
