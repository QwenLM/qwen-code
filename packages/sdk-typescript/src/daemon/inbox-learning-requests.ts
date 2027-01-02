/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonClient } from './DaemonClient.js';
import { DaemonHttpError } from './DaemonHttpError.js';
import {
  knowledgeListValidator,
  knowledgePreviewValidator,
  parseKnowledgeRequest,
  parseKnowledgeList,
  parseKnowledgeRevoke,
  parseKnowledgeRevoked,
  parseKnowledgeSave,
  parseKnowledgeSaved,
} from './inbox-knowledge-client.js';
import { inboxSkillValidators } from './inbox-learning-skills.js';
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
  type DaemonInboxObservationPage,
  type DaemonInboxObservationsQuery,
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
  const sendKnowledge: InboxSchedulerJsonRequest = async (
    path,
    label,
    options,
  ) => {
    try {
      return await send(path, label, options);
    } catch (error) {
      const message = 'Inbox knowledge request failed';
      if (error instanceof DaemonHttpError) {
        throw new DaemonHttpError(error.status, undefined, message);
      }
      if (
        options?.signal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw new DOMException('Inbox knowledge request aborted', 'AbortError');
      }
      throw new Error(message);
    }
  };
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

    listInboxObservations(
      { workspaceId, cursor, limit }: DaemonInboxObservationsQuery = {},
      signal?: AbortSignal,
    ): Promise<DaemonInboxObservationPage> {
      return sendInboxLearning(
        send,
        withQuery('learning/observations', {
          workspaceId,
          cursor,
          limit,
        }),
        learningValidators().observationPage(workspaceId),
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

    async listInboxSkills(query, signal) {
      const validators = inboxSkillValidators();
      const parsed = validators.parseQuery({ ...query });
      return sendInboxLearning(
        send,
        withQuery('learning/skills', { workspaceId: parsed.workspaceId }),
        validators.listResponse(parsed.workspaceId),
        signal,
      );
    },

    async installInboxSkill(request, signal) {
      const validators = inboxSkillValidators();
      const body = validators.parseInstallRequest({ ...request });
      return sendInboxLearning(
        send,
        'learning/skills/install',
        validators.installResponse(body),
        signal,
        'POST',
        body,
      );
    },

    async uninstallInboxSkill(request, signal) {
      const validators = inboxSkillValidators();
      const body = validators.parseUninstallRequest({ ...request });
      return sendInboxLearning(
        send,
        'learning/skills/uninstall',
        validators.uninstallResponse(body),
        signal,
        'POST',
        body,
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
        sendKnowledge,
        'manage/knowledge/preview',
        knowledgePreviewValidator(body),
        signal,
        'POST',
        body,
      );
    },

    async saveInboxKnowledge(request, signal) {
      const body = parseKnowledgeSave({
        ...request,
        preview: { ...request?.preview },
      });
      return sendInboxLearning(
        sendKnowledge,
        'manage/knowledge/save',
        parseKnowledgeSaved,
        signal,
        'POST',
        body,
      );
    },

    async listInboxKnowledge(request, signal) {
      const body = parseKnowledgeList({ ...request });
      return sendInboxLearning(
        sendKnowledge,
        'manage/knowledge/list',
        knowledgeListValidator(body.workspaceId),
        signal,
        'POST',
        body,
      );
    },

    async revokeInboxKnowledge(request, signal) {
      const body = parseKnowledgeRevoke({
        ...request,
        item: { ...request?.item },
      });
      return sendInboxLearning(
        sendKnowledge,
        'manage/knowledge/revoke',
        parseKnowledgeRevoked,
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
