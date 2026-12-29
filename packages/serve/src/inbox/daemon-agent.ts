/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { IRouter, RequestHandler } from 'express';
import { isInboxHttpModelId } from '@qwen-code/qwen-code-core/utils/inbox-http-model-id.js';
import {
  inboxAgentSettingsSchema,
  type InboxAgentSettings,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import { readUserInboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-store.js';
import type { Settings } from '@qwen-code/settings/config/settings.js';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import type { ModelRouteHealthTracker } from '../model-route-health.js';
import { registerInboxAgentCaseRoutes } from '../routes/inbox-agent-cases.js';
import { registerInboxAgentPreviewRoutes } from '../routes/inbox-agent-preview.js';
import { registerInboxAgentSettingsRoutes } from '../routes/inbox-agent-settings.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  startInboxAgentRunner,
  type InboxRunnerOptions,
} from './agent-runner.js';
import {
  createInboxAgentSettingsService,
  resolveInboxAgentSettings,
} from './agent-settings.js';
import {
  createInboxCaseExecution,
  type InboxExecutionDeps,
} from './case-execution.js';
import {
  createInboxCaseStore,
  type InboxCase,
  type InboxCaseStore,
} from './case-store.js';
import {
  inboxRoutes,
  type InboxModelConfig,
  type InboxModelRoute,
} from './conversation-model.js';
import {
  createDaemonInboxLearning,
  mountUnavailableLearningRoutes,
} from './daemon-agent-learning.js';
import { resolveInboxFastModelId } from './runtime-adapter.js';
import type { InboxEvent } from './events.js';
import { inboxEpisodeUndoCorrelationKey } from './episode-store.js';
import type { DaemonInbox } from './collector.js';
import type { InboxFact } from './policy.js';
import { createInboxPrEvidence } from './pr-evidence.js';
import { inboxExpectedHeadCurrent } from './expected-head.js';
import { createInboxRestrictedAdmission } from './restricted-admission.js';
import {
  createInboxRestrictedRuntime,
  type InboxRestrictedRuntime,
  type InboxRestrictedRuntimeDeps,
} from './restricted-runtime.js';
import { createInboxRestrictedTurns } from './restricted-turn.js';

type Receipt = Parameters<InboxExecutionDeps['result']>[1];
export interface InboxAgentAdapters
  extends Partial<
    Pick<
      InboxExecutionDeps,
      | 'restricted'
      | 'targetCurrent'
      | 'snapshot'
      | 'result'
      | 'collectPrWatches'
    >
  > {
  resolvePr?(event: InboxEvent): { repository: string; pr: number } | undefined;
  preview?(event: InboxEvent): Omit<InboxFact, 'event'> | undefined;
  turnId?(event: InboxEvent): string | undefined;
  refresh?(
    c: InboxCase,
    receipt: Receipt | undefined,
    signal: AbortSignal,
  ): Promise<boolean>;
}

interface DaemonAgentDeps
  extends Pick<InboxExecutionDeps, 'registry' | 'executor'> {
  runtimeToken?: string;
  strictGate: RequestHandler;
  config(): InboxModelConfig;
  inbox: InboxRunnerOptions['inbox'] &
    Pick<DaemonInbox, 'prBinding' | 'lookup'>;
  auditFilePath: string;
  isClosing(): boolean;
  requestedSessionIdAdmission?: RequestedSessionIdAdmission;
  userSettings?: () => Settings;
  restrictedRuntimeOptions?: Pick<
    InboxRestrictedRuntimeDeps,
    | 'maxConcurrentThreads'
    | 'idleTimeoutMs'
    | 'findCliEntryPath'
    | 'isAotMode'
    | 'connect'
  >;
  adapters?: InboxAgentAdapters;
  modelRouteHealthTracker?: Pick<
    ModelRouteHealthTracker,
    'snapshot' | 'recordLocalEvent'
  >;
  onConfirmedPreferencesReady?: (
    readPreferences: NonNullable<InboxExecutionDeps['readPreferences']>,
  ) => void;
  boot?: {
    settings: InboxAgentSettings;
    routes: readonly InboxModelRoute[];
  };
}

export function startDaemonInboxAgent(app: IRouter, deps: DaemonAgentDeps) {
  const { registry, executor, inbox, auditFilePath } = deps;
  let boot = deps.boot;
  if (boot) {
    deps = { ...deps, boot: undefined };
    queueMicrotask(() => {
      boot = undefined;
    });
  }
  let adapters: InboxAgentAdapters = deps.adapters ?? {};
  const primary = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const gates = {
    runtimeToken: deps.runtimeToken,
    strictGate: deps.strictGate,
  };
  const parseEventNumber = (raw: string) => {
    const eventNumber = Number(raw);
    return /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(eventNumber)
      ? eventNumber
      : undefined;
  };
  const shutdown = new AbortController();
  const closing = () => shutdown.signal.aborted || deps.isClosing();
  const trusted = (id: string) => {
    const rt = registry.getByWorkspaceId(id);
    return (
      rt?.workspaceId === id &&
      rt.trusted === true &&
      !isInternalWorkspaceRuntime(rt) &&
      !rt.generationGuard?.closed
    );
  };
  const workspaces = () =>
    registry
      .list()
      .filter(
        (rt) =>
          trusted(rt.workspaceId) &&
          registry.getByWorkspaceId(rt.workspaceId) === rt,
      );
  const routesFor = (config: InboxModelConfig) =>
    boot ? [...boot.routes] : inboxRoutes(config);
  const models = () => routesFor(deps.config());
  const readEffectiveSettings = () =>
    resolveInboxAgentSettings(
      readUserInboxAgentSettings(),
      routesFor(deps.config()).map((route) => route.id),
    ).settings;
  let restrictedRuntime: InboxRestrictedRuntime | undefined;
  const reconcileRestrictedAuthorization = () => {
    const runtime = restrictedRuntime;
    if (!runtime) return;
    void runtime.reconcileAuthorization().catch(() => undefined);
  };
  const service = createInboxAgentSettingsService(() => {
    const config = boot ? undefined : deps.config();
    const routes = config ? routesFor(config) : [...boot!.routes];
    const active = workspaces();
    return {
      workspaceIds: active.map((r) => r.workspaceId),
      modelServiceIds: routes.map((r) => r.id),
      authorizationKey: createHash('sha256')
        .update(
          JSON.stringify([
            routes,
            active.map((r) => [r.workspaceId, r.generationGuard?.id]),
            config?.restrictedModelFingerprint ??
              (boot ? 'none' : restrictedRuntime?.modelFingerprint()) ??
              'none',
          ]),
        )
        .digest('hex'),
    };
  }, boot?.settings);
  let runner: ReturnType<typeof startInboxAgentRunner> | undefined;
  let failure: string | undefined;
  registerInboxAgentSettingsRoutes(app, {
    ...gates,
    service: {
      current: service.current,
      update(input) {
        const view = service.update(input);
        reconcileRestrictedAuthorization();
        if (runner) wake();
        return view;
      },
    },
  });
  registerInboxAgentPreviewRoutes(app, {
    ...gates,
    parseSettings: (draft) => inboxAgentSettingsSchema.safeParse(draft).data,
    snapshot(refs) {
      const selected = readUserInboxAgentSettings().workspaceIds;
      const workspaceIds = selected.filter(trusted);
      const requested = new Map(refs.map((r) => [r.id, r.version]));
      return {
        workspaceIds,
        facts: inbox
          .current()
          .filter((e) => e.workspaceId && workspaceIds.includes(e.workspaceId))
          .map((event) => ({
            ...(event.kind === 'pr_attention' &&
            requested.get(event.id) === event.version
              ? adapters.preview?.(event)
              : undefined),
            event,
          })),
      };
    },
  });
  const gate: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    deps.strictGate(req, res, (error) => {
      if (error) return next(error);
      if (!primary(req))
        return res
          .status(403)
          .json({ error: 'Primary daemon credential required' });
      next();
    });
  };
  app.get('/daemon/inbox/agent/status', gate, (_req, res) => {
    try {
      if (runner && !closing())
        return res.json({
          ...runner.status(),
          ...(failure ? { lastError: failure } : {}),
        });
    } catch {
      // Do not expose provider or storage errors.
    }
    return res.status(503).json({ error: 'Inbox Agent unavailable' });
  });

  const caseFilePath = `${auditFilePath}.cases`;
  let store: InboxCaseStore;
  try {
    store = createInboxCaseStore({
      file: caseFilePath,
      visible: (id) =>
        trusted(id) && readUserInboxAgentSettings().workspaceIds.includes(id),
      settingsRevision: () => service.current().revision,
      canRedirect(id, sessionId) {
        const owner = registry.resolveLiveSessionOwner(sessionId);
        return (
          owner.kind === 'found' &&
          owner.runtime === registry.getByWorkspaceId(id) &&
          trusted(id)
        );
      },
    });
  } catch {
    app.use('/daemon/inbox/agent/cases', gate, (_req, res) =>
      res.status(503).json({ error: 'Inbox cases unavailable' }),
    );
    app.get(
      '/daemon/inbox/agent/events/:eventNumber/trace',
      gate,
      (req, res) =>
        parseEventNumber(req.params['eventNumber']) === undefined
          ? res.status(400).json({ error: 'Invalid event number' })
          : res.status(503).json({ error: 'Inbox trace unavailable' }),
    );
    mountUnavailableLearningRoutes(app, gate);
    return { stop: async () => {} };
  }
  let invalidate: (() => void) | undefined;
  let clearCooldown: ((correlationKey: string) => void) | undefined;
  let retainRetry:
    | ((correlationKey: string, sessionId?: string) => void)
    | undefined;
  if (!deps.adapters) {
    const stateDir = dirname(auditFilePath);
    const turns = createInboxRestrictedTurns(registry, stateDir);
    const evidence = createInboxPrEvidence({
      registry,
      inbox,
      store,
      service,
      completedTurn: turns.completedTurn,
    });
    invalidate = evidence.invalidate;
    clearCooldown = evidence.clearCooldown;
    restrictedRuntime = createInboxRestrictedRuntime({
      registry,
      stateDir,
      requestedSessionIdAdmission: deps.requestedSessionIdAdmission,
      readAgentSettings: readEffectiveSettings,
      readUserSettings: deps.userSettings ?? (() => ({})),
      readEnv: () => deps.config().env,
      listModelRoutes: models,
      onModelRouteHealth: (event) =>
        deps.modelRouteHealthTracker?.recordLocalEvent(event),
      isClosing: closing,
      turns,
      ...deps.restrictedRuntimeOptions,
    });
    retainRetry = (correlationKey, sessionId) => {
      if (sessionId) restrictedRuntime?.retainLiveSession(sessionId);
      evidence.clearCooldown(correlationKey);
    };
    adapters = {
      resolvePr: evidence.source,
      preview: evidence.fact,
      snapshot: evidence.snapshot,
      result: evidence.result,
      targetCurrent: evidence.targetCurrent,
      refresh: evidence.refresh,
      restricted: createInboxRestrictedAdmission({
        registry,
        stateDir,
        supportsCreate: restrictedRuntime.canCreate,
        createThread: restrictedRuntime.createThread,
        supportsReadOnlyDispatch: restrictedRuntime.canRunReadOnly,
        dispatchReadOnly: restrictedRuntime.runReadOnlyTurn,
        lookupReadOnly: restrictedRuntime.lookupReadOnlyTurn,
        lookupReadOnlyFailure: restrictedRuntime.lookupReadOnlyFailure,
      }),
    };
  }
  const learning = createDaemonInboxLearning({
    app,
    ...gates,
    auditFilePath,
    caseFilePath,
    registry,
    service,
    caseStore: store,
    gate,
    inbox,
    models,
    readEffectiveSettings,
    resolveDefaultModelId: () => {
      const config = deps.config();
      const routes = routesFor(config);
      return config.fastModel
        ? resolveInboxFastModelId(routes, config.fastModel)
        : routes.find((route) => !isInboxHttpModelId(route.id))?.id;
    },
    onSettingsUpdated: () => {
      reconcileRestrictedAuthorization();
      if (runner) wake();
    },
  });
  app.get('/daemon/inbox/agent/events/:eventNumber/trace', gate, (req, res) => {
    const eventNumber = parseEventNumber(req.params['eventNumber']);
    if (eventNumber === undefined)
      return res.status(400).json({ error: 'Invalid event number' });
    try {
      const event = inbox.lookup(eventNumber);
      const workspaceId = event?.workspaceId;
      if (
        event?.eventNumber !== eventNumber ||
        !workspaceId ||
        !trusted(workspaceId) ||
        !readUserInboxAgentSettings().workspaceIds.includes(workspaceId)
      )
        return res.status(404).json({ error: 'Inbox event not found' });
      const cases = store.trace(workspaceId, event);
      const audit = executor
        .listAudit()
        .filter(
          (entry) =>
            entry.workspaceId === workspaceId &&
            [entry, ...(entry.mergedEvents ?? [])].some(
              (r) => r.eventId === event.id && r.eventVersion === event.version,
            ),
        )
        .map((a) => ({
          executionId: a.executionId,
          actionId: a.actionId,
          sessionId: a.sessionId,
          kind: a.kind,
          status: a.status,
          executedAt: a.executedAt,
          undoneAt: a.undoneAt,
        }));
      const undoKeys = new Set(
        audit.map((a) =>
          inboxEpisodeUndoCorrelationKey(workspaceId, a.executionId),
        ),
      );
      const episodes = learning
        .listVisibleEpisodes(workspaceId)
        .filter(
          (e) =>
            e.workspaceId === workspaceId &&
            (cases.some(
              (c) =>
                c.caseId === e.caseId &&
                c.decisions.some((d) => d.id === e.decisionId),
            ) ||
              (e.humanAction === 'undo' && undoKeys.has(e.correlationKey))),
        )
        .map(
          ({ id, caseId, decisionId, humanAction, outcome, recordedAt }) => ({
            id,
            caseId,
            decisionId,
            humanAction,
            outcome,
            recordedAt,
          }),
        );
      return res.json({
        eventNumber,
        workspaceId,
        sessionId: event.sessionId,
        cases,
        audit,
        episodes,
      });
    } catch {
      return res.status(503).json({ error: 'Inbox trace unavailable' });
    }
  });
  const unsubscribeUndo = executor.onUndo?.(learning.recordUndo);
  if (learning.readPreferences) {
    deps.onConfirmedPreferencesReady?.(learning.readPreferences);
  }
  registerInboxAgentCaseRoutes(app, {
    ...gates,
    store,
    isExpectedHeadCurrent: (caseId, expectedHead) =>
      inboxExpectedHeadCurrent(
        store,
        {
          livePrAttention: () =>
            inbox.livePrAttention
              ? inbox.livePrAttention()
              : inbox.current().flatMap((e) =>
                  e.kind === 'pr_attention'
                    ? [
                        {
                          id: e.id,
                          version: e.version,
                          headSha: inbox.prBinding(e)?.activity?.headSha,
                        },
                      ]
                    : [],
                ),
        },
        caseId,
        expectedHead,
      ),
    captureDecision: learning.recordDecision,
    onDecision(decision) {
      if (decision?.choice === 'retry') {
        retainRetry?.(decision.correlationKey, decision.sessionId);
      }
      wake();
    },
  });
  const execution = createInboxCaseExecution({
    registry,
    executor,
    store,
    service,
    model: (id) => models().find((route) => route.id === id),
    restricted:
      adapters.targetCurrent && adapters.result
        ? adapters.restricted
        : undefined,
    collectPrWatches: adapters.collectPrWatches,
    snapshot: (c) => adapters.snapshot?.(c),
    result: (id, receipt) => adapters.result?.(id, receipt),
    targetCurrent: (...args) =>
      !closing() && adapters.targetCurrent?.(...args) === true,
    readPreferences: learning.readPreferences,
    readActiveExperience: learning.readActiveExperience,
    listModelRoutes: models,
    getModelRouteHealthSnapshot: () => deps.modelRouteHealthTracker?.snapshot(),
    onObservation: learning.recordObservation,
    onCaseOutcome: learning.recordOutcome,
  });
  function accept(event: InboxEvent) {
    const { id, version, workspaceId, sessionId, summary } = event;
    if (!workspaceId || !sessionId || closing()) return false;
    const pr = event.kind.startsWith('pr_');
    const source = pr
      ? adapters.resolvePr?.(event)
      : {
          sessionId,
          turnId: adapters.turnId?.(event) ?? `notification:${version}`,
        };
    if (!source) return false;
    store.ingest(
      {
        workspaceId,
        source,
        event: { id, version },
        title: summary.slice(0, 512),
        summary,
      },
      !pr ? true : event.kind !== 'pr_attention' ? event.kind : false,
    );
    return true;
  }
  // Only the synchronous runner pass immediately after refresh may spend budget.
  let refreshed: { id: string; revision: number; settings: number } | undefined;
  let pending: Promise<void> | undefined;
  let dirty = false;
  async function reconcile() {
    const authorization = restrictedRuntime?.reconcileAuthorization();
    const { mode, revision } = execution.settings();
    if (authorization) await authorization.catch(() => undefined);
    if (!closing()) learning.reconcileScope();
    if (mode === 'off' || closing()) return;
    const resolvedPr = inbox.resolvedPrAttention?.();
    if (resolvedPr && resolvedPr.size > 0 && inbox.durable?.() !== false) {
      try {
        const liveIds = inbox.hasEventRow
          ? undefined
          : new Set(inbox.current().map((e) => e.id));
        const isLiveRow = (id: string) =>
          inbox.hasEventRow ? inbox.hasEventRow(id) : liveIds!.has(id);
        const confirmed = new Map<string, string>();
        for (const [id, version] of resolvedPr) {
          if (!isLiveRow(id)) confirmed.set(id, version);
        }
        const livePrKeys = new Set<string>();
        if (inbox.livePrAttention) {
          for (const p of inbox.livePrAttention()) {
            livePrKeys.add(p.correlationKey);
          }
        } else {
          for (const e of inbox.current()) {
            if (e.kind !== 'pr_attention' || !e.workspaceId) continue;
            const source = adapters.resolvePr?.(e);
            if (source && 'repository' in source) {
              livePrKeys.add(
                JSON.stringify([
                  e.workspaceId,
                  'pr',
                  source.repository.toLowerCase(),
                  source.pr,
                ]),
              );
            }
          }
        }
        const settled = store.resolveByEventRefs(
          confirmed,
          'pr_attention_resolved',
          livePrKeys,
        );
        for (const c of settled) clearCooldown?.(c.correlationKey);
        if (inbox.forgetResolvedPrAttention) {
          const referenced = store.openEventIds();
          const staleIds: string[] = [];
          for (const id of resolvedPr.keys()) {
            if (!isLiveRow(id) && !referenced.has(id)) staleIds.push(id);
          }
          if (staleIds.length > 0) inbox.forgetResolvedPrAttention(staleIds);
        }
      } catch {
        // Keep scheduling loop moving; the next wake re-checks remaining rows.
      }
    }
    const cases = new Map(
      [...store.scheduling(), ...store.reconciling()].map((c) => [c.id, c]),
    );
    for (const c of cases.values()) {
      if (closing() || service.current().revision !== revision) return;
      try {
        if (c.state === 'dispatching' || c.state === 'analyzing') {
          if (!runner?.active(c.id, c.workspaceId)) {
            store.recoverInterrupted(c.id);
            dirty = true;
          }
          continue;
        }
        if (store.get(c.id).case.revision !== c.revision) continue;
        const last = store.journal(c.id).intents.at(-1);
        const scheduling = c.state === 'pending' || c.state === 'ready';
        if (
          last &&
          ((!last.receipt && !last.failure) ||
            last.action === 'archive_session')
        ) {
          await execution.reconcile(c.id);
          if (closing() || service.current().revision !== revision) continue;
          let after;
          try {
            after = store.get(c.id).case;
          } catch {
            continue;
          }
          if (after.revision !== c.revision && after.state === 'running')
            dirty = true;
          if (
            !scheduling ||
            (!last.receipt && !last.failure) ||
            after.revision !== c.revision
          )
            continue;
        }
        if (scheduling && !adapters.refresh) continue;
        // Let the PR sweep enrich sidecars before spending the read budget.
        if (c.state === 'pending' && Date.now() < c.updatedAt + 5000) continue;
        if (c.state === 'ready' && c.decision?.settingsRevision !== revision) {
          store.retry(c.id, c.revision);
          continue;
        }
        if (
          adapters.refresh &&
          (await adapters.refresh(c, last?.receipt, shutdown.signal)) !== true
        ) {
          if (
            c.state === 'pending' &&
            !closing() &&
            service.current().revision === revision &&
            store.get(c.id).case.revision === c.revision &&
            store.journal(c.id).failureReviewHead
          ) {
            store.hold(c.id, c.revision, 'dispatch_failed');
            dirty = true;
          }
          continue;
        }
        if (closing() || service.current().revision !== revision) return;
        if (store.get(c.id).case.revision !== c.revision) continue;
        if (scheduling) {
          refreshed = { id: c.id, revision: c.revision, settings: revision };
          try {
            runner?.refresh();
          } finally {
            refreshed = undefined;
          }
        } else if (last) await execution.reconcile(c.id);
      } catch {
        failure = 'Inbox evidence or receipt unavailable';
      }
    }
    runner?.refresh();
  }
  function wake() {
    if (closing()) {
      void restrictedRuntime?.closeAll();
      return;
    }
    failure = undefined;
    runner?.refresh();
    if (pending) {
      dirty = true;
      return;
    }
    pending = reconcile()
      .catch(() => {
        failure = 'Inbox reconciliation unavailable';
      })
      .finally(() => {
        pending = undefined;
        if (dirty) {
          dirty = false;
          wake();
        }
      });
  }
  let evidenceRevision: number | undefined;
  runner = startInboxAgentRunner({
    ...execution,
    settings() {
      try {
        const settings = execution.settings();
        if (settings.revision !== evidenceRevision || settings.mode === 'off') {
          invalidate?.();
          reconcileRestrictedAuthorization();
          learning.reconcileScope();
        }
        evidenceRevision = settings.revision;
        return settings;
      } catch (error) {
        invalidate?.();
        reconcileRestrictedAuthorization();
        learning.reconcileScope();
        throw error;
      }
    },
    file: `${auditFilePath}.runner`,
    inbox: { ...inbox, subscribe: () => inbox.subscribe(wake) },
    trusted: (id) => !closing() && trusted(id),
    recoverRef: (from, to) =>
      store.recoverRef(from.id, from.version, to.version),
    accept(events) {
      const live = new Map(
        inbox.current().map((e) => [e.id, e.version] as const),
      );
      const blocked = new Set<string>();
      return events.filter((event) => {
        const ref = JSON.stringify([event.id, event.version]);
        const version = live.get(event.id);
        if (
          (event.kind.startsWith('pr_') &&
            version !== undefined &&
            version !== event.version) ||
          blocked.has(ref)
        )
          return false;
        try {
          if (accept(event)) return true;
        } catch {
          failure = 'Inbox admission unavailable';
        }
        blocked.add(ref);
        return false;
      });
    },
    available(row) {
      if (
        adapters.refresh &&
        (refreshed?.id !== row.key ||
          refreshed.revision !== row.revision ||
          refreshed.settings !== evidenceRevision)
      )
        return false;
      const c = store.get(row.key).case;
      return c.state !== 'analyzing' && !!adapters.snapshot?.(c);
    },
    decide: (row, revision, signal) =>
      execution.decide(
        row,
        revision,
        AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      ),
    execute: async (row, revision, signal, budget) => {
      await execution.execute(row, revision, signal, budget);
      if (closing()) return;
      try {
        if (store.get(row.key).case.state === 'running') wake();
      } catch {
        // Case may no longer be visible after authorization or workspace changes.
      }
    },
  });
  wake();
  const timer = setInterval(wake, 5000).unref();
  return {
    async stop() {
      clearInterval(timer);
      unsubscribeUndo?.();
      shutdown.abort();
      restrictedRuntime?.seal();
      invalidate?.();
      await Promise.all([
        pending,
        runner?.stop(),
        restrictedRuntime?.closeAll(),
      ]);
      runner = undefined;
    },
  };
}
