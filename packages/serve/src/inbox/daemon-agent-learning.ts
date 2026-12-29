/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { IRouter, RequestHandler } from 'express';
import {
  fetchRemoteWebUrl,
  parsePullRequestViewUrlParts,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  DEFAULT_INBOX_AGENT_LEARNING,
  INBOX_AGENT_MODES,
  inboxAgentActionSchema,
  inboxAgentEventKindSchema,
  inboxAgentPlaybookSchema,
  inboxAgentPrSignalSchema,
  resolveInboxAgentLearningSettings,
  type InboxAgentEventKind,
  type InboxAgentMode,
  type InboxAgentPrSignal,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { readUserInboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import { z } from 'zod';
import { registerInboxAgentLearningEpisodeRoutes } from '../routes/inbox-agent-learning-episodes.js';
import { registerInboxAgentLearningExperienceRoutes } from '../routes/inbox-agent-learning-experience.js';
import { registerInboxAgentLearningProposalRoutes } from '../routes/inbox-agent-learning-proposals.js';
import { registerInboxAgentLearningReplayRoutes } from '../routes/inbox-agent-learning-replay.js';
import { registerInboxAgentLearningSkillsRoutes } from '../routes/inbox-agent-learning-skills.js';
import { registerInboxAgentManageRoutes } from '../routes/inbox-agent-manage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { getWorkspaceRuntimeCoordinatorIfSupported } from '../workspace-runtime-coordinator.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { InboxAgentSettingsService } from './agent-settings.js';
import type { caseChoice, InboxCase, InboxCaseStore } from './case-store.js';
import {
  inboxDecisionUsageSchema,
  sanitizeInboxDecisionUsage,
  type InboxDecisionUsageMetadata,
  type InboxModelRoute,
} from './conversation-model.js';
import { createInboxEpisodeBackfill } from './episode-backfill.js';
import {
  createInboxEpisodeRecorder,
  createInboxEpisodeStore,
  inboxEpisodeUndoCorrelationKey,
  resolveInboxEpisodesFilePath,
  type InboxEpisode,
  type InboxEpisodeSessionOwnership,
  type InboxEpisodeTargetKind,
} from './episode-store.js';
import type { InboxEvent } from './events.js';
import type { InboxAuditEntry } from './executor.js';
import {
  createInboxExperienceStore,
  type InboxExperienceEntry,
} from './experience-store.js';
import { createInboxKnowledgePreferenceStore } from './knowledge-preference-store.js';
import { createInboxManageAgent } from './manage-agent.js';
import {
  createInboxPolicyProposalService,
  resolveInboxProposalsFilePath,
} from './policy-proposals.js';
import { createInboxSkillDraftService } from './skill-draft-service.js';

type InboxCaseChoiceInput = z.infer<typeof caseChoice>;
export interface InboxCaseOutcomeCapture {
  inboxCase: InboxCase;
  outcome: 'completed' | 'readonly_diagnosis_ready';
  eventKind?: InboxEvent['kind'];
  prSignals?: readonly string[];
  proposedAction: string;
  proposedPlaybook?: string;
  proposedMode?: InboxAgentMode;
  summary?: string;
  policyIds: readonly string[];
  decisionId: string;
}

export interface DaemonInboxLearningDeps {
  app: IRouter;
  runtimeToken?: string;
  strictGate: RequestHandler;
  auditFilePath: string;
  caseFilePath: string;
  registry: Pick<WorkspaceRegistry, 'getByWorkspaceId' | 'listAllEntries'>;
  service: Pick<InboxAgentSettingsService, 'current' | 'update'>;
  caseStore: Pick<InboxCaseStore, 'list' | 'journal'>;
  inbox: { current(): readonly InboxEvent[] };
  gate: RequestHandler;
  models: () => InboxModelRoute[];
  readEffectiveSettings?: () => InboxAgentSettings;
  resolveDefaultModelId: () => string | undefined;
  onSettingsUpdated?: () => void;
  now?: () => number;
}

const observationSchema = z.object({
  workspaceId: z.string(),
  caseId: z.uuid(),
  caseRevision: z.int().nonnegative(),
  action: inboxAgentActionSchema,
  playbookId: inboxAgentPlaybookSchema.optional(),
  prSignals: z.array(inboxAgentPrSignalSchema),
  usage: inboxDecisionUsageSchema.optional(),
  recordedAt: z.int().nonnegative(),
});
type InboxObservation = z.infer<typeof observationSchema>;
export type InboxObservationInput = Omit<
  InboxObservation,
  'recordedAt' | 'prSignals' | 'usage'
> & {
  prSignals: readonly string[];
  usage?: InboxDecisionUsageMetadata;
};

export interface DaemonInboxLearningHandle {
  listVisibleEpisodes(workspaceId: string): InboxEpisode[];
  recordObservation(event: InboxObservationInput): void;
  listObservations(workspaceId: string): InboxObservation[];
  readPreferences?: ReturnType<
    typeof createInboxKnowledgePreferenceStore
  >['listForWorkspace'];
  readActiveExperience(workspaceId: string): InboxExperienceEntry[];
  recordDecision(
    beforeCase: InboxCase,
    choiceBody: InboxCaseChoiceInput,
    updatedCase: InboxCase,
    prSignals?: readonly string[],
  ): void;
  recordUndo(entry: InboxAuditEntry): void;
  recordOutcome(event: InboxCaseOutcomeCapture): void;
  reconcileScope(): void;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export const resolveInboxExperienceFilePath = (
  auditFilePath: string,
): string =>
  auditFilePath.endsWith('.audit.json')
    ? `${auditFilePath.slice(0, -'.audit.json'.length)}.experience.json`
    : `${auditFilePath}.experience.json`;

const parsePrSignals = (values?: readonly string[]): InboxAgentPrSignal[] => [
  ...new Set(
    (values ?? []).flatMap((v) => {
      const data = inboxAgentPrSignalSchema.safeParse(v).data;
      return data ? [data] : [];
    }),
  ),
];

function inferEventKind(
  events: readonly InboxEvent[],
  workspaceId: string,
  refs: InboxCase['eventRefs'],
  signals?: readonly string[],
): InboxAgentEventKind {
  for (const { id, version } of refs) {
    const event = events.find(
      (e) =>
        e.workspaceId === workspaceId && e.id === id && e.version === version,
    );
    const kind = inboxAgentEventKindSchema.safeParse(event?.kind).data;
    if (kind) return kind;
  }
  if (signals?.includes('merged')) return 'pr_merged_cleanup';
  if (signals?.includes('mergeReady')) return 'pr_ready_to_merge';
  return signals?.length ? 'pr_attention' : 'turn_completed';
}

function effectiveMode(
  cfg: InboxAgentSettings,
  workspaceId: string,
  policyIds: readonly string[],
) {
  const level = cfg.policies
    .filter(
      (p) =>
        p.enabled &&
        p.workspaceIds.includes(workspaceId) &&
        policyIds.includes(p.id),
    )
    .reduce(
      (min, p) => Math.min(min, INBOX_AGENT_MODES.indexOf(p.mode)),
      INBOX_AGENT_MODES.indexOf(cfg.mode),
    );
  return INBOX_AGENT_MODES[level];
}

function capturedProposedMode(
  cfg: InboxAgentSettings,
  workspaceId: string,
  policyIds: readonly string[],
  proposedMode?: InboxAgentMode,
): InboxAgentMode {
  const effective = effectiveMode(cfg, workspaceId, policyIds);
  const mode = proposedMode ?? effective;
  return INBOX_AGENT_MODES[
    Math.min(
      INBOX_AGENT_MODES.indexOf(mode),
      INBOX_AGENT_MODES.indexOf(effective),
    )
  ];
}

const isAgentPrivate = (
  journal: ReturnType<InboxCaseStore['journal']> | undefined,
  sessionId?: string,
): boolean =>
  Boolean(
    sessionId &&
      journal?.intents.some(
        (i) =>
          i.action === 'create_session' && i.receipt?.sessionId === sessionId,
      ),
  );

export function mountUnavailableLearningRoutes(
  app: IRouter,
  gate: RequestHandler,
) {
  for (const [path, error] of [
    ['/daemon/inbox/agent/learning', 'Inbox learning unavailable'],
    ['/daemon/inbox/agent/manage', 'Inbox management unavailable'],
  ] as const) {
    app.use(path, gate, (_req, res) => res.status(503).json({ error }));
  }
}

function resolveTargetKind(
  beforeCase: InboxCase,
  choiceBody: InboxCaseChoiceInput,
  ownership: InboxEpisodeSessionOwnership,
  runtime: WorkspaceRuntime | undefined,
  journal: ReturnType<InboxCaseStore['journal']> | undefined,
): InboxEpisodeTargetKind | undefined {
  if (choiceBody.choice === 'redirect' && choiceBody.sessionId) {
    const { sessionId } = choiceBody;
    if (isAgentPrivate(journal, sessionId)) return 'agent_private';
    const target = safe(
      () => runtime?.bridge.getSessionSummary(sessionId),
      undefined,
    );
    if (target?.sourceType === 'inbox-agent') return 'agent_private';
    if (
      !target ||
      target.sessionId !== sessionId ||
      target.workspaceCwd !== runtime?.workspaceCwd ||
      target.isArchived
    )
      return 'other';
    const matches = target.prs?.filter((pr) => {
      const parsed = parsePullRequestViewUrlParts(pr.url);
      if (!parsed || parsed.number !== pr.number) return false;
      const repo =
        `${parsed.host}/${parsed.owner}/${parsed.repo}`.toLowerCase();
      return (
        JSON.stringify([beforeCase.workspaceId, 'pr', repo, pr.number]) ===
        beforeCase.correlationKey
      );
    });
    return matches?.length &&
      matches.every(
        (pr) =>
          (pr.source === 'create' || pr.source === 'worktree') &&
          pr.role !== 'review' &&
          pr.role !== 'verify',
      )
      ? 'existing_developer'
      : 'other';
  }
  if (choiceBody.choice !== 'accept') return undefined;
  if (beforeCase.decision?.action === 'create_session') return 'new_session';
  if (ownership === 'agent_private') return 'agent_private';
  return ownership === 'developer' ? 'existing_developer' : undefined;
}

export function createDaemonInboxLearning(
  deps: DaemonInboxLearningDeps,
): DaemonInboxLearningHandle {
  const { app, runtimeToken, strictGate, auditFilePath, caseFilePath } = deps;
  const now = deps.now ?? Date.now;
  const gates = { runtimeToken, strictGate };
  const resolveLocal = (id: string) => {
    const rt = deps.registry.getByWorkspaceId(id);
    return rt?.workspaceId === id &&
      rt.trusted === true &&
      !isInternalWorkspaceRuntime(rt) &&
      !rt.routeFileSystemFactory?.sshWorkspace &&
      !rt.generationGuard?.closed
      ? rt
      : undefined;
  };
  let replaySnapshotContext:
    | {
        learning: ReturnType<typeof resolveInboxAgentLearningSettings>;
        authorized: Map<string, boolean>;
      }
    | undefined;
  const isAuthorized = (id: string) => {
    if (replaySnapshotContext)
      return replaySnapshotContext.authorized.get(id) === true;
    return (
      Boolean(resolveLocal(id)) &&
      safe(() => readUserInboxAgentSettings().workspaceIds.includes(id), false)
    );
  };
  const readLearning = () => {
    if (replaySnapshotContext) return replaySnapshotContext.learning;
    return safe(
      () => resolveInboxAgentLearningSettings(readUserInboxAgentSettings()),
      DEFAULT_INBOX_AGENT_LEARNING,
    );
  };

  let observations: InboxObservation[] = [];
  function reconcileObservations(input?: InboxObservationInput) {
    if (!input && !observations.length) return;
    try {
      const settings =
        deps.readEffectiveSettings?.() ?? readUserInboxAgentSettings();
      const learning = resolveInboxAgentLearningSettings(settings);
      if (!learning.enabled || settings.mode === 'off') {
        observations = [];
        return;
      }
      const recordedAt = now();
      const cutoff = recordedAt - learning.retentionDays * 86_400_000;
      const allowed = new Set(
        settings.workspaceIds.filter((id) => resolveLocal(id)),
      );
      observations = observations.filter(
        (row) => allowed.has(row.workspaceId) && row.recordedAt >= cutoff,
      );
      if (input && allowed.has(input.workspaceId)) {
        const { usage: rawUsage, ...rest } = input;
        const usage = sanitizeInboxDecisionUsage(rawUsage);
        const row = observationSchema.safeParse({
          ...rest,
          prSignals: parsePrSignals(input.prSignals),
          ...(usage ? { usage } : {}),
          recordedAt,
        }).data;
        if (row && (row.action === 'dispatch_playbook') === !!row.playbookId)
          observations.push(row);
      }
      if (observations.length > learning.maxEpisodes)
        observations = observations.slice(-learning.maxEpisodes);
    } catch {
      observations = [];
    }
  }

  const knowledgeStore = createInboxKnowledgePreferenceStore({
    file: `${auditFilePath}.knowledge.json`,
    canAccess: (id) => readLearning().enabled && isAuthorized(id),
  });
  let episodeStore: ReturnType<typeof createInboxEpisodeStore>;
  let experienceStore: ReturnType<typeof createInboxExperienceStore>;
  let proposalService: ReturnType<typeof createInboxPolicyProposalService>;

  try {
    episodeStore = createInboxEpisodeStore({
      file: resolveInboxEpisodesFilePath(auditFilePath),
      visible: isAuthorized,
      learning: readLearning,
      now,
    });
    experienceStore = createInboxExperienceStore({
      file: resolveInboxExperienceFilePath(auditFilePath),
      isWorkspaceAuthorized: isAuthorized,
      now,
    });
    const backfill = createInboxEpisodeBackfill({
      store: episodeStore,
      learning: readLearning,
      isWorkspaceAuthorized: isAuthorized,
      resolveTrustedRuntime: resolveLocal,
      // Hidden and inactive entries also count when proving directory uniqueness.
      listWorkspaceDirectories: () =>
        deps.registry
          .listAllEntries()
          .map(({ workspaceId, workspaceCwd, current }) => ({
            workspaceId,
            workspaceCwd,
            sessionRuntimeBaseDir: current?.runtime.sessionRuntimeBaseDir,
          })),
      resolveWorkspaceRepoUrl: async (runtime) => {
        const current = resolveLocal(runtime.workspaceId);
        if (current !== runtime || !runtime.workspaceCwd) return undefined;
        return fetchRemoteWebUrl(
          runtime.workspaceCwd,
          current.env?.effectiveEnv,
        ).catch(() => undefined);
      },
      auditFilePath,
      caseFilePath,
      now,
    });
    let settingsChanged = false;
    const settingsForMutations = {
      current: deps.service.current,
      update: (input: unknown) => {
        const view = deps.service.update(input);
        settingsChanged = true;
        return view;
      },
    };
    proposalService = createInboxPolicyProposalService({
      file: resolveInboxProposalsFilePath(auditFilePath),
      isWorkspaceVisible: isAuthorized,
      episodeStore,
      settingsService: settingsForMutations,
      experienceStore,
      now,
    });
    const withReconcile =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        try {
          return fn(...args);
        } finally {
          // Runner refresh is synchronous; wait for proposal commit or compensation.
          if (settingsChanged) {
            settingsChanged = false;
            safe(() => proposalService.reconcile(), undefined);
            safe(() => deps.onSettingsUpdated?.(), undefined);
          }
        }
      };
    const wrappedProposals: typeof proposalService = {
      ...proposalService,
      decide: withReconcile(proposalService.decide),
      rollback: withReconcile(proposalService.rollback),
    };
    const manageAgent = createInboxManageAgent({
      knowledgeStore,
      isWorkspaceVisible: isAuthorized,
      settingsService: settingsForMutations,
      caseStore: deps.caseStore,
      episodeStore,
      experienceStore,
      proposalService,
      resolveModelRoute: (id) => deps.models().find((r) => r.id === id),
      resolveDefaultModelId: deps.resolveDefaultModelId,
      now,
    });
    registerInboxAgentLearningEpisodeRoutes(app, {
      ...gates,
      store: {
        list: episodeStore.list,
        clear(workspaceId) {
          const result = episodeStore.clear(workspaceId);
          observations =
            workspaceId === undefined
              ? []
              : observations.filter((row) => row.workspaceId !== workspaceId);
          return result;
        },
      },
      backfill,
      isWorkspaceVisible: isAuthorized,
    });
    registerInboxAgentLearningExperienceRoutes(app, {
      ...gates,
      store: experienceStore,
    });
    const skillDraftService = createInboxSkillDraftService({
      experienceStore,
      isLearningEnabled: () => readLearning().enabled,
      resolveAuthorizedLocalWorkspace: (workspaceId) =>
        isAuthorized(workspaceId) ? resolveLocal(workspaceId) : undefined,
      notifyWorkspaceSkillsChanged: (runtime) => {
        safe(
          () => runtime.workspaceService?.invalidateWorkspaceSkillsStatus?.(),
          undefined,
        );
        safe(
          () =>
            getWorkspaceRuntimeCoordinatorIfSupported(
              runtime,
            )?.reconcileSkillsConfiguration(),
          undefined,
        );
      },
      now,
    });
    registerInboxAgentLearningSkillsRoutes(app, {
      ...gates,
      service: skillDraftService,
    });
    registerInboxAgentLearningReplayRoutes(app, {
      ...gates,
      now,
      snapshot: () => {
        // Replay needs no model and can still compare the remaining trusted workspaces.
        const baselineSettings =
          deps.readEffectiveSettings?.() ?? readUserInboxAgentSettings();
        const authorized = new Map<string, boolean>();
        const workspaceIds: string[] = [];
        for (const id of new Set(baselineSettings.workspaceIds)) {
          const allowed = Boolean(resolveLocal(id));
          authorized.set(id, allowed);
          if (allowed) workspaceIds.push(id);
        }
        const previous = replaySnapshotContext;
        replaySnapshotContext = {
          learning: resolveInboxAgentLearningSettings(baselineSettings),
          authorized,
        };
        try {
          return {
            workspaceIds,
            baselineSettings,
            episodes: episodeStore.listVisible(),
          };
        } finally {
          replaySnapshotContext = previous;
        }
      },
    });
    registerInboxAgentLearningProposalRoutes(app, {
      ...gates,
      service: wrappedProposals,
    });
    registerInboxAgentManageRoutes(app, {
      ...gates,
      service: {
        ...manageAgent,
        apply: withReconcile(manageAgent.apply),
      },
    });
  } catch {
    mountUnavailableLearningRoutes(app, deps.gate);
    const noop = () => undefined;
    return {
      listVisibleEpisodes: () => {
        throw new Error('Inbox learning unavailable');
      },
      readActiveExperience: () => [],
      recordDecision: noop,
      recordUndo: noop,
      recordObservation: noop,
      listObservations: () => [],
      recordOutcome: noop,
      reconcileScope: noop,
    };
  }

  const recorder = createInboxEpisodeRecorder({
    store: episodeStore,
    learning: readLearning,
    visible: isAuthorized,
    now,
  });
  const safeJournal = (id: string) =>
    safe(() => deps.caseStore.journal(id), undefined);
  const findCaseForUndo = (entry: InboxAuditEntry) =>
    safe(() => {
      const [item] = deps.caseStore.list({
        workspaceId: entry.workspaceId,
        decisionId: entry.actionId,
        limit: 1,
      }).items;
      if (
        item?.workspaceId !== entry.workspaceId ||
        item.decision?.id !== entry.actionId
      )
        return undefined;
      const journal = deps.caseStore.journal(item.id);
      const matches = journal.intents.some(
        (i) =>
          i.action === 'archive_session' &&
          i.decisionId === entry.actionId &&
          (!i.receipt || i.receipt.id === entry.executionId),
      );
      return matches ? { item, journal } : undefined;
    }, undefined);

  const capture = (fn: () => void) =>
    safe(
      () => {
        if (readLearning().enabled) fn();
      },
      void 0,
    );

  return {
    listVisibleEpisodes: (workspaceId) =>
      isAuthorized(workspaceId)
        ? episodeStore.list({ workspaceId, limit: 'all' }).items
        : [],
    readPreferences: knowledgeStore.listForWorkspace,
    readActiveExperience: (workspaceId) =>
      safe(
        () =>
          readLearning().enabled && isAuthorized(workspaceId)
            ? experienceStore
                .listForWorkspace(workspaceId)
                .filter((e) => e.status === 'active')
            : [],
        [],
      ),
    recordDecision: (beforeCase, choiceBody, updatedCase, prSignals) =>
      capture(() => {
        const decisionId = choiceBody.decisionId ?? beforeCase.decision?.id;
        if (
          choiceBody.choice === 'retry' ||
          !decisionId ||
          !isAuthorized(beforeCase.workspaceId)
        )
          return;
        const journal = safeJournal(beforeCase.id);
        const ownership: InboxEpisodeSessionOwnership = !beforeCase.sessionId
          ? 'none'
          : isAgentPrivate(journal, beforeCase.sessionId)
            ? 'agent_private'
            : 'developer';
        recorder.recordCaseDecision({
          workspaceId: beforeCase.workspaceId,
          correlationKey: beforeCase.correlationKey,
          eventKind: inferEventKind(
            deps.inbox.current(),
            beforeCase.workspaceId,
            beforeCase.eventRefs,
            prSignals,
          ),
          prSignals: parsePrSignals(prSignals),
          sessionOwnership: ownership,
          hadActiveWatch: false,
          proposedAction: inboxAgentActionSchema.safeParse(
            beforeCase.decision?.action,
          ).data,
          proposedPlaybook: inboxAgentPlaybookSchema.safeParse(
            beforeCase.decision?.playbookId,
          ).data,
          proposedMode: capturedProposedMode(
            deps.readEffectiveSettings?.() ?? readUserInboxAgentSettings(),
            beforeCase.workspaceId,
            beforeCase.policyIds,
            journal?.proposedMode,
          ),
          policyIds: beforeCase.policyIds,
          choice: choiceBody.choice,
          selectedTargetKind: resolveTargetKind(
            beforeCase,
            choiceBody,
            ownership,
            resolveLocal(beforeCase.workspaceId),
            journal,
          ),
          caseId: beforeCase.id,
          decisionId,
          summary: beforeCase.title || 'Inbox case decision',
        });
      }),
    recordUndo: (entry) =>
      capture(() => {
        if (!isAuthorized(entry.workspaceId)) return;
        const { item: matched, journal } = findCaseForUndo(entry) ?? {};
        recorder.recordExecutorAction({
          workspaceId: entry.workspaceId,
          correlationKey: inboxEpisodeUndoCorrelationKey(
            entry.workspaceId,
            entry.executionId,
          ),
          eventKind: inferEventKind(
            deps.inbox.current(),
            entry.workspaceId,
            [entry, ...(entry.mergedEvents ?? [])].map(
              ({ eventId, eventVersion }) => ({
                id: eventId,
                version: eventVersion,
              }),
            ),
            journal?.evidence?.signals,
          ),
          prSignals: parsePrSignals(journal?.evidence?.signals),
          sessionOwnership: isAgentPrivate(journal, entry.sessionId)
            ? 'agent_private'
            : 'developer',
          hadActiveWatch: false,
          kind: 'undo',
          proposedAction: 'archive_session',
          policyIds: matched?.policyIds ?? [],
          caseId: matched?.id,
          decisionId: matched ? entry.actionId : undefined,
          summary: entry.title || 'Undo archived session',
          recordedAt: entry.undoneAt ?? now(),
        });
      }),
    recordOutcome: (event) =>
      capture(() => {
        const { inboxCase: c, policyIds, prSignals } = event;
        if (!isAuthorized(c.workspaceId)) return;
        const journal = safeJournal(c.id);
        recorder.recordCaseOutcome({
          workspaceId: c.workspaceId,
          correlationKey: c.correlationKey,
          eventKind:
            inboxAgentEventKindSchema.safeParse(event.eventKind).data ??
            inferEventKind(
              deps.inbox.current(),
              c.workspaceId,
              c.eventRefs,
              prSignals,
            ),
          prSignals: parsePrSignals(prSignals),
          sessionOwnership: !c.sessionId
            ? 'none'
            : isAgentPrivate(journal, c.sessionId)
              ? 'agent_private'
              : 'developer',
          hadActiveWatch: false,
          proposedAction: inboxAgentActionSchema.safeParse(event.proposedAction)
            .data,
          proposedPlaybook: inboxAgentPlaybookSchema.safeParse(
            event.proposedPlaybook,
          ).data,
          proposedMode: capturedProposedMode(
            deps.readEffectiveSettings?.() ?? readUserInboxAgentSettings(),
            c.workspaceId,
            policyIds,
            event.proposedMode,
          ),
          policyIds,
          outcome: event.outcome,
          hasHumanDecision: journal?.feedback.some(
            (fb) =>
              fb.decisionId === event.decisionId && fb.feedback === 'accept',
          ),
          caseId: c.id,
          decisionId: event.decisionId,
          summary: event.summary ?? (c.title || 'Inbox Agent outcome'),
        });
      }),
    recordObservation: reconcileObservations,
    listObservations(workspaceId) {
      reconcileObservations();
      return structuredClone(
        observations.filter((row) => row.workspaceId === workspaceId),
      );
    },
    reconcileScope: () => {
      reconcileObservations();
      if (!proposalService.hasEntries()) return;
      safe(() => proposalService.reconcile(), void 0);
    },
  };
}
