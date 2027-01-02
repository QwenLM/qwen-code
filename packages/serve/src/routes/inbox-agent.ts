/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import {
  createInboxAutopilot,
  createInboxAutopilotTargetValidator,
  type InboxAutopilotConfig,
  type InboxAutopilotHandle,
} from '../inbox/autopilot.js';
import { dedupeInboxEvents } from '../inbox/cluster.js';
import { createInboxConversation } from '../inbox/conversation.js';
import {
  inboxRoutes,
  type InboxModelConfig,
  type InboxModelRoute,
} from '../inbox/conversation-model.js';
import type { InboxEvent } from '../inbox/events.js';
import {
  createInboxActionExecutor,
  InboxExecutionError,
  type InboxActionCandidate,
  type InboxExecutorDeps,
} from '../inbox/executor.js';
import { planInboxActions, renderPlaybookPrompt } from '../inbox/plan.js';
import {
  createInboxRuntimeInspector,
  resolveInboxFastModelId,
  type InboxRuntimeInspectorOptions,
} from '../inbox/runtime-adapter.js';
import { prWatchKey } from './session-pr-watches.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

type Message = { role: 'user' | 'assistant'; text: string };

export interface InboxAgentDeps {
  prTasks?: ReturnType<
    typeof import('../inbox/github-pr-query.js').createPrQuery
  >;
  disablePrSettings?: boolean;
  runtimeToken?: string;
  strictGate: RequestHandler;
  events: () => InboxEvent[];
  config: () => InboxModelConfig;
  registry: Pick<WorkspaceRegistry, 'list' | 'getByWorkspaceId'>;
  executorDeps?: InboxExecutorDeps<WorkspaceRuntime>;
  inspectorOptions?: InboxRuntimeInspectorOptions;
  autopilot?: {
    initialConfig?: Partial<InboxAutopilotConfig> | undefined;
    getConfig: () => Partial<InboxAutopilotConfig> | undefined;
    persistEnabled?: (enabled: boolean) => Promise<void>;
    isClosing?: () => boolean;
    now?: () => number;
    onLog?: (message: string) => void;
  };
}

export interface InboxAgentRoutesHandle {
  executor: ReturnType<typeof createInboxActionExecutor>;
  stop: () => Promise<void>;
  autopilot?: InboxAutopilotHandle;
}

const autopilotBody = z.strictObject({
  enabled: z.boolean(),
});

const analyzeBody = z.strictObject({
  modelServiceId: z.string().min(1).max(256),
  question: z.string().max(2000).optional(),
});

const executeBody = z.strictObject({
  actionIds: z.array(z.string().min(1).max(256)).min(1).max(100),
  confirmed: z.literal(true),
  modelServiceId: z
    .string()
    .max(512)
    .refine((value) => !/\p{Cc}/u.test(value))
    .transform((value) => value.trim())
    .pipe(z.string().min(1).max(256))
    .optional(),
});

const undoBody = z.strictObject({
  executionId: z.string().min(1).max(256),
});

function hashRoutes(routes: readonly InboxModelRoute[]): string {
  return createHash('sha256').update(JSON.stringify(routes)).digest('hex');
}

function hashEvidence(
  events: readonly InboxEvent[],
  routes: readonly InboxModelRoute[],
): string {
  // Persistence can publish a number after analysis has already started.
  const evidence = events.map(({ eventNumber: _eventNumber, ...rest }) => rest);
  return createHash('sha256')
    .update(JSON.stringify([evidence, routes]))
    .digest('hex');
}

function createFailClosedExecutorDeps(
  events: () => InboxEvent[],
): InboxExecutorDeps<WorkspaceRuntime> {
  const unavailable = async () => ({
    ok: false as const,
    reason: 'Inbox action executor unavailable',
  });
  return {
    getTrustedRuntime: () => undefined,
    isEventVersionCurrent: (eventId, eventVersion) =>
      events().some((e) => e.id === eventId && e.version === eventVersion),
    isSessionIdle: () => false,
    hasActivePrWatch: async () => undefined,
    archiveSession: unavailable,
    unarchiveSession: unavailable,
    dispatchPrompt: unavailable,
    setSessionModel: unavailable,
  };
}

// Process-global routes: primary daemon credential + strict CSRF/origin gate on
// every method. Individual workspace mutations inside execute/undo resolve
// strictly by trusted workspaceId and never fall back to the primary runtime.
export function registerInboxAgentRoutes(
  app: Application,
  deps: InboxAgentDeps,
): InboxAgentRoutesHandle {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const primary: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (authorized(req)) next();
    else res.status(403).json({ error: 'Primary daemon credential required' });
  };
  if (!deps.disablePrSettings) {
    const settingsPath = '/daemon/inbox/github-pr-settings';
    const settingsHandler: RequestHandler = async (req, res) => {
      try {
        const { prSettings } = await import('../inbox/github-pr-settings.js');
        const result = await prSettings(
          deps.registry,
          req.method === 'GET' ? undefined : (req.body ?? null),
          undefined,
          () => authorized(req),
        );
        if (!authorized(req)) res.sendStatus(403);
        else res.json(result);
      } catch {
        res.status(409).json({ error: 'PR settings unavailable or changed' });
      }
    };
    app.get(settingsPath, deps.strictGate, primary, settingsHandler);
    app.post(settingsPath, deps.strictGate, primary, settingsHandler);
  }
  const query = deps.prTasks;
  if (query) {
    const path = '/daemon/inbox/github-pr-tasks';
    const handler =
      (kind: 'list' | 'report' | 'usage'): RequestHandler =>
      async (req, res) => {
        const id = req.query['workspaceId'];
        if (typeof id !== 'string' || !id.trim()) {
          res.sendStatus(404);
          return;
        }
        try {
          const result =
            kind === 'list'
              ? query.list(id)
              : await query[kind](id, req.params['taskId']!);
          if (!result || !authorized(req)) res.sendStatus(404);
          else if (kind === 'list') res.json({ tasks: result });
          else if (kind === 'report') res.json({ report: result });
          else res.json(result);
        } catch {
          res.sendStatus(404);
        }
      };
    app.get(path, deps.strictGate, primary, handler('list'));
    app.get(
      `${path}/:taskId/report`,
      deps.strictGate,
      primary,
      handler('report'),
    );
    app.get(
      `${path}/:taskId/usage`,
      deps.strictGate,
      primary,
      handler('usage'),
    );
  }
  const trustedWorkspaceIds = () =>
    new Set(
      deps.registry
        .list()
        .filter((r) => r.trusted)
        .map((r) => r.workspaceId),
    );
  const baseExecutorDeps =
    deps.executorDeps ?? createFailClosedExecutorDeps(deps.events);
  const autopilotDeps = deps.autopilot;
  const validateAutopilotTarget = createInboxAutopilotTargetValidator({
    events: deps.events,
    trustedWorkspaceIds,
    inspect: (target) => {
      const freshEvents = dedupeInboxEvents(deps.events());
      const inspect = createInboxRuntimeInspector(
        deps.registry,
        () => freshEvents as readonly InboxEvent[],
        deps.inspectorOptions,
      );
      return inspect(target);
    },
    now: () => {
      const autopilotNow = autopilotDeps?.now;
      if (autopilotNow) return autopilotNow();
      const executorNow = deps.executorDeps?.now;
      if (executorNow) return executorNow();
      return Date.now();
    },
    ...(autopilotDeps ? { getConfig: () => autopilotDeps.getConfig() } : {}),
  });
  const executor = createInboxActionExecutor({
    ...baseExecutorDeps,
    revalidateAutopilotCandidate:
      baseExecutorDeps.revalidateAutopilotCandidate ?? validateAutopilotTarget,
  });
  const autopilot = deps.autopilot
    ? createInboxAutopilot({
        ...deps.autopilot,
        now: deps.autopilot.now ?? deps.executorDeps?.now,
        events: deps.events,
        trustedWorkspaceIds,
        createInspector: (tickEvents) =>
          createInboxRuntimeInspector(
            deps.registry,
            () => tickEvents as readonly InboxEvent[],
            deps.inspectorOptions,
          ),
        executor,
      })
    : undefined;
  autopilot?.start();
  let history:
    | {
        modelServiceId: string;
        evidence: string;
        messages: Message[];
        expires: number;
      }
    | undefined;
  let busy = false;

  function snapshot() {
    const events = dedupeInboxEvents(deps.events());
    const config = deps.config();
    const routes = inboxRoutes(config);
    const authKey = hashRoutes(routes);
    const evidence = hashEvidence(events, routes);
    if (
      history &&
      (history.evidence !== evidence || history.expires <= Date.now())
    ) {
      history = undefined;
    }
    return { events, routes, authKey, evidence, config };
  }

  app.get('/daemon/inbox/agent', deps.strictGate, primary, (_req, res) => {
    try {
      const { routes, config } = snapshot();
      const defaultModelId = resolveInboxFastModelId(routes, config.fastModel);
      const audit = executor.listAudit();
      res.json({
        models: routes.map(({ id, label }) => ({ id, label })),
        messages: history?.messages ?? [],
        ...(defaultModelId ? { defaultModelId } : {}),
        ...(audit.length > 0 ? { audit } : {}),
        ...(autopilot ? { autopilot: autopilot.status() } : {}),
      });
    } catch {
      history = undefined;
      res.status(503).json({ error: 'Inbox unavailable' });
    }
  });

  app.post(
    '/daemon/inbox/agent',
    deps.strictGate,
    primary,
    async (req, res) => {
      const parsed = analyzeBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid inbox request' });
        return;
      }
      if (busy) {
        res.status(429).json({ error: 'Inbox analysis in progress' });
        return;
      }
      busy = true;
      const startedAt = Date.now();
      const { modelServiceId, question } = parsed.data;
      const controller = new AbortController();
      const { signal } = controller;
      const cancel = () => controller.abort();
      res.once('close', cancel);
      const timer = setTimeout(() => {
        cancel();
        if (!res.destroyed)
          res.status(504).json({ error: 'Inbox analysis timed out' });
      }, 60000);
      try {
        const { events, routes, authKey, evidence } = snapshot();
        const route = routes.find((model) => model.id === modelServiceId);
        if (!route) {
          res.status(400).json({ error: 'Unknown inbox model' });
          return;
        }
        const startingHistory = history;
        const previous =
          history?.modelServiceId === modelServiceId ? history : undefined;
        const reset = previous === undefined;
        const messages = previous?.messages ?? [];
        const authCurrent = () => {
          try {
            return hashRoutes(inboxRoutes(deps.config())) === authKey;
          } catch {
            return false;
          }
        };
        const prMetaByEventKey = new Map<
          string,
          { number?: number; url?: string; signal?: string }
        >();
        const inspect = createInboxRuntimeInspector(
          deps.registry,
          () => events,
          {
            ...deps.inspectorOptions,
            onPrEvidence: (pr) => {
              prMetaByEventKey.set(`${pr.eventId}\0${pr.version}`, pr);
              deps.inspectorOptions?.onPrEvidence?.(pr);
            },
          },
        );
        const result = await planInboxActions({
          events,
          question,
          signal,
          trustedWorkspaceIds: new Set(
            deps.registry
              .list()
              .filter((r) => r.trusted)
              .map((r) => r.workspaceId),
          ),
          inspect,
          run: (prompt) =>
            createInboxConversation({
              messages,
              getConfig: () => deps.config(),
              getContextKey: () => (authCurrent() ? authKey : undefined),
            }).run({ modelServiceId, prompt, signal }),
        });
        if (signal.aborted) return;
        if (!authCurrent()) {
          history = undefined;
          res.status(409).json({
            error:
              'Inbox credentials or models changed; refresh before retrying',
          });
          return;
        }
        const issuedAt = Date.now();
        const candidates: InboxActionCandidate[] = [];
        for (const action of result.actions) {
          if (!action.executable || !action.workspaceId || !action.sessionId) {
            continue;
          }
          if (action.kind === 'archive_session') {
            candidates.push({
              actionId: action.actionId,
              kind: 'archive_session',
              workspaceId: action.workspaceId,
              sessionId: action.sessionId,
              eventId: action.eventId,
              eventVersion: action.eventVersion,
              title: action.title,
              reason: action.reason,
              issuedAt,
            });
          } else if (action.kind === 'dispatch_playbook' && action.playbookId) {
            const prMeta = prMetaByEventKey.get(
              `${action.eventId}\0${action.eventVersion}`,
            );
            const prNumber = prMeta?.number;
            const prSignals = [action, ...(action.mergedEvents ?? [])].flatMap(
              ({ eventId, eventVersion }) =>
                prMetaByEventKey.get(`${eventId}\0${eventVersion}`)?.signal ??
                [],
            );
            const isPrScopedPlaybook =
              action.playbookId === 'resolve_pr_conflict' ||
              action.playbookId === 'investigate_pr_ci' ||
              action.playbookId === 'address_pr_review';
            const mergedMultiPr =
              action.prNumbers !== undefined && action.prNumbers.length > 1;
            const watchKey =
              !mergedMultiPr &&
              isPrScopedPlaybook &&
              prMeta?.url !== undefined &&
              prNumber !== undefined
                ? prWatchKey(prMeta.url, prNumber)
                : undefined;
            candidates.push({
              actionId: action.actionId,
              kind: 'dispatch_playbook',
              workspaceId: action.workspaceId,
              sessionId: action.sessionId,
              eventId: action.eventId,
              eventVersion: action.eventVersion,
              ...(action.mergedEvents?.length
                ? { mergedEvents: action.mergedEvents }
                : {}),
              prSignals,
              playbookId: action.playbookId,
              promptText: renderPlaybookPrompt(
                action.playbookId,
                mergedMultiPr
                  ? { prNumbers: action.prNumbers }
                  : prNumber !== undefined
                    ? { prNumber }
                    : undefined,
              ),
              ...(watchKey !== undefined ? { watchKey } : {}),
              title: action.title,
              reason: action.reason,
              issuedAt,
            });
          }
        }
        if (candidates.length > 0) {
          executor.registerCandidates(candidates);
        }
        let currentEvidence: string | undefined;
        try {
          currentEvidence = hashEvidence(
            dedupeInboxEvents(deps.events()),
            inboxRoutes(deps.config()),
          );
        } catch {
          currentEvidence = undefined;
        }
        if (currentEvidence !== evidence) {
          history = undefined;
        } else if (events.length && !result.incomplete) {
          history = {
            modelServiceId,
            evidence,
            expires: previous?.expires ?? startedAt + 1800000,
            messages: [
              ...messages.slice(-10),
              { role: 'user', text: question || 'Analyze inbox' },
              { role: 'assistant', text: result.answer },
            ],
          };
        } else if (previous === undefined && startingHistory !== undefined) {
          history = undefined;
        }
        const responseActions = result.actions.map(
          ({ prNumbers: _prNumbers, mergedEvents: _mergedEvents, ...rest }) =>
            rest,
        );
        res.json({
          answer: result.answer,
          groups: result.groups,
          events,
          actions: responseActions,
          stats: result.stats,
          reset,
        });
      } catch {
        if (!signal.aborted)
          res.status(502).json({ error: 'Inbox analysis unavailable' });
      } finally {
        clearTimeout(timer);
        res.off('close', cancel);
        busy = false;
      }
    },
  );

  app.post(
    '/daemon/inbox/agent/execute',
    deps.strictGate,
    primary,
    async (req, res) => {
      const parsed = executeBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid inbox execute request' });
        return;
      }
      try {
        const results = await executor.execute(parsed.data);
        res.status(200).json({ results });
      } catch (err) {
        if (err instanceof InboxExecutionError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: 'Inbox execution failed' });
      }
    },
  );

  app.post(
    '/daemon/inbox/agent/undo',
    deps.strictGate,
    primary,
    async (req, res) => {
      const parsed = undoBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid inbox undo request' });
        return;
      }
      try {
        const entry = await executor.undo(parsed.data.executionId);
        res.status(200).json({ entry });
      } catch (err) {
        if (err instanceof InboxExecutionError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res.status(500).json({ error: 'Inbox undo failed' });
      }
    },
  );

  app.patch(
    '/daemon/inbox/agent/autopilot',
    deps.strictGate,
    primary,
    async (req, res) => {
      const parsed = autopilotBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid inbox autopilot request' });
        return;
      }
      if (!autopilot) {
        res.status(503).json({ error: 'Inbox autopilot unavailable' });
        return;
      }
      try {
        const nextStatus = await autopilot.setEnabled(parsed.data.enabled);
        res.status(200).json({ autopilot: nextStatus });
      } catch (err) {
        if (err instanceof InboxExecutionError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        res
          .status(500)
          .json({ error: 'Failed to update inbox autopilot setting' });
      }
    },
  );

  return {
    executor,
    stop: async () => {
      await autopilot?.stop();
    },
    ...(autopilot ? { autopilot } : {}),
  };
}
