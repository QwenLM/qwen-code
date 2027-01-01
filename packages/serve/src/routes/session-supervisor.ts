/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { Application, RequestHandler } from 'express';
import { collectActivePrWatches } from './session-pr-watches.js';
import { admitSupervisorFollowUp } from '../supervisor/admit-follow-up.js';
import type { SessionPromptAdmissionDeps } from './session-prompt-admission.js';
import { followUpIntent, diagnostic, retryable } from '../supervisor/triage.js';
import type { SupervisorSnapshot } from '../supervisor/snapshot.js';
import { z } from 'zod';
import { createPrimaryRuntimeCredentialGate } from '../auth.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s.trim() === s);
const request = z
  .object({
    roundId: z.union([z.literal('new'), z.string().uuid()]).optional(),
    modelServiceId: id,
    registryRouteKey: z.string().min(1).max(512),
    sessionIds: z
      .array(id)
      .min(1)
      .max(24)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();
const identity = z.object({
  workspaceId: id,
  sessionId: id,
  version: z.string().min(1),
});
const result = z
  .array(
    identity
      .extend({
        category: z.enum([
          'decision',
          'followup',
          'waiting',
          'running',
          'completed',
          'unknown',
        ]),
        reason: z.string(),
        diagnostic: diagnostic.optional(),
        followUpIntent: followUpIntent.optional(),
      })
      .refine((row) => !row.diagnostic || row.category === 'unknown')
      .refine((row) => !row.followUpIntent || row.category === 'followup'),
  )
  .max(24);

type Selection = z.infer<typeof request> & { workspaceId: string };
type Evidence = z.infer<typeof identity>;
interface Scope {
  runtime: WorkspaceRuntime;
  modelRevision: string;
  registryRouteKey: string;
  sessions: readonly SupervisorSnapshot[];
}

function versions(selection: Selection, sessions: readonly Evidence[]) {
  const { workspaceId, sessionIds } = selection;
  if (sessions.length !== sessionIds.length) return;
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const ordered = sessionIds.map((key) => byId.get(key));
  if (ordered.every((s) => s?.workspaceId === workspaceId && s.version)) {
    return JSON.stringify(ordered.map((s) => s?.version));
  }
  return undefined;
}

export const SUPERVISOR_ROUTE_TIMEOUT_MS = 75_000;

export function registerSessionSupervisorRoutes<T extends Scope>(
  app: Application,
  deps: SessionPromptAdmissionDeps & {
    runtimeToken?: string;
    strictGate: RequestHandler;
    workspaceRegistry: Pick<
      WorkspaceRegistry,
      'getByWorkspaceId' | 'resolveLiveSessionOwner'
    >;
    readAuthorizedScope: (
      runtime: WorkspaceRuntime,
      selection: Selection,
      signal: AbortSignal,
    ) => Promise<T | undefined>;
    isLiveSessionActive: (sessionId: string) => boolean;
    triage: (
      scope: T,
      signal: AbortSignal,
    ) => Promise<{ items: readonly unknown[] }>;
  },
): void {
  const authorized = createPrimaryRuntimeCredentialGate(deps.runtimeToken);
  const busy = new Set<string>();
  interface Candidate {
    token: string;
    version: string;
    epoch: string;
    cursor: number;
  }
  interface Round {
    id?: string;
    expires: number;
    modelServiceId: string;
    registryRouteKey: string;
    modelRevision: string;
    outcomes: Map<string, 'retryable' | 'final'>;
    candidates: Map<string, Candidate>;
  }
  const rounds = new WeakMap<WorkspaceRuntime, Round>();
  const confirmation = z
    .object({
      sessionId: id,
      version: id,
      prompt: z.string().trim().min(1).max(4000),
      confirmed: z.literal(true),
    })
    .strict();
  app.post(
    '/workspaces/:workspaceId/session-supervisor/follow-up',
    deps.strictGate,
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!authorized(req)) {
        res.sendStatus(403);
        return;
      }
      const parsed = confirmation.safeParse(req.body);
      const { workspaceId } = req.params;
      if (!parsed.success) {
        res.sendStatus(400);
        return;
      }
      const { sessionId, version, prompt } = parsed.data;
      const runtime = deps.workspaceRegistry.getByWorkspaceId(workspaceId);
      const round = runtime && rounds.get(runtime);
      const candidate = round?.candidates.get(sessionId);
      if (
        !runtime ||
        !round ||
        candidate?.token !== version ||
        Date.now() >= round.expires
      ) {
        res.status(409).json({ status: 'stale' });
        return;
      }
      round.candidates.delete(sessionId);
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const signal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(60000),
      ]);
      try {
        const admission = await admitSupervisorFollowUp(
          {
            ...deps,
            authorized: (target) =>
              target === runtime &&
              rounds.get(target) === round &&
              Date.now() < round.expires &&
              !target.generationGuard?.closed &&
              authorized(req) &&
              !deps.isLiveSessionActive(sessionId) &&
              target.bridge.getSessionEventEpoch(sessionId) ===
                candidate.epoch &&
              target.bridge.getSessionLastEventId(sessionId) ===
                candidate.cursor,
            currentVersion: async (target) => {
              const latest = await deps.readAuthorizedScope(
                target,
                {
                  workspaceId,
                  modelServiceId: round.modelServiceId,
                  registryRouteKey: round.registryRouteKey,
                  sessionIds: [sessionId],
                },
                signal,
              );
              const session = latest?.sessions[0];
              if (
                latest?.runtime === target &&
                latest.modelRevision === round.modelRevision &&
                latest.registryRouteKey === round.registryRouteKey &&
                session?.sessionId === sessionId &&
                session.workspaceId === workspaceId &&
                session.state === 'idle' &&
                !session.incomplete &&
                !session.analysisOnly
              )
                return session.version;
              return undefined;
            },
          },
          {
            workspaceId,
            sessionId,
            version: candidate.version,
            text: prompt,
            confirmed: true,
          },
          signal,
        );
        if (res.destroyed) return;
        if (!admission || admission.deduplicated)
          res.status(409).json({ status: 'stale' });
        else res.json({ status: 'sent' });
      } catch (error) {
        deps.daemonLog?.warn('session supervisor follow-up failed', {
          workspaceId,
          sessionId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
        if (!res.destroyed) res.status(503).json({ status: 'unavailable' });
      }
    },
  );
  app.post(
    '/workspaces/:workspaceId/session-supervisor/triage',
    deps.strictGate,
    async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!authorized(req)) {
        res.status(403).json({ error: 'Primary daemon credential required' });
        return;
      }
      const parsed = request.safeParse(req.body);
      const { workspaceId } = req.params;
      if (
        !parsed.success ||
        !id.safeParse(workspaceId).success ||
        /[/\\]/.test(workspaceId)
      ) {
        res.status(400).json({ error: 'Invalid supervisor selection' });
        return;
      }
      if (busy.has(workspaceId)) {
        res.status(429).json({ error: 'Supervisor busy' });
        return;
      }
      busy.add(workspaceId);
      const selection = { workspaceId, ...parsed.data };
      const controller = new AbortController();
      const { signal } = controller;
      const cancel = () => controller.abort();
      res.once('close', cancel);
      let rateLimited = false;
      const rejectBatch = (status: number, error: string) => {
        res
          .status(status)
          .json({ error, ...(rateLimited && { diagnostic: 'rateLimited' }) });
      };
      const timer = setTimeout(() => {
        cancel();
        if (!res.destroyed) rejectBatch(504, 'Supervisor timeout');
      }, SUPERVISOR_ROUTE_TIMEOUT_MS);
      try {
        const lookup = () =>
          deps.workspaceRegistry.getByWorkspaceId(workspaceId);
        const selected = lookup();
        if (
          !selected?.trusted ||
          selected.workspaceId !== workspaceId ||
          selected.generationGuard?.closed
        ) {
          res.status(403).json({ error: 'Workspace unavailable' });
          return;
        }
        const { roundId, sessionIds, modelServiceId } = selection;
        let round: Round | undefined;
        if (roundId && roundId !== 'new') {
          round = rounds.get(selected);
          if (
            !round ||
            round.id !== roundId ||
            Date.now() >= round.expires ||
            round.modelServiceId !== modelServiceId ||
            round.registryRouteKey !== selection.registryRouteKey ||
            new Set([...round.outcomes.keys(), ...sessionIds]).size > 100 ||
            sessionIds.some((key) => round?.outcomes.get(key) === 'final')
          ) {
            res.status(409).json({ error: 'Invalid supervisor round' });
            return;
          }
        } else {
          rounds.delete(selected);
        }
        const current = () =>
          authorized(req) &&
          lookup() === selected &&
          selected.trusted &&
          !selected.generationGuard?.closed;
        const scope = await deps.readAuthorizedScope(
          selected,
          selection,
          signal,
        );
        if (signal.aborted) return;
        const expected = scope && versions(selection, scope.sessions);
        if (!scope || scope.runtime !== selected || !expected || !current()) {
          res.status(403).json({ error: 'Supervisor selection unavailable' });
          return;
        }
        const { runtime, modelRevision, registryRouteKey } = scope;
        if (
          registryRouteKey !== selection.registryRouteKey ||
          (round &&
            (round.modelRevision !== modelRevision ||
              Date.now() >= round.expires))
        ) {
          res.status(409).json({ error: 'Supervisor model changed' });
          return;
        }
        const response = await deps.triage(scope, signal);
        if (signal.aborted) return;
        const items = result.parse(response.items);
        rateLimited = items.some((item) => item.diagnostic === 'rateLimited');
        const watches =
          current() && items.some((item) => item.category === 'followup')
            ? await collectActivePrWatches(runtime.workspaceCwd)
            : undefined;
        const latest =
          current() && !signal.aborted
            ? await deps.readAuthorizedScope(selected, selection, signal)
            : undefined;
        if (signal.aborted) return;
        if (
          !current() ||
          !latest ||
          latest.runtime !== runtime ||
          latest.modelRevision !== modelRevision ||
          latest.registryRouteKey !== registryRouteKey ||
          (round && Date.now() >= round.expires) ||
          versions(selection, latest.sessions) !== expected ||
          versions(selection, items) !== expected
        ) {
          rejectBatch(409, 'Supervisor selection changed');
          return;
        }
        const batch = new Map<string, Candidate>();
        const results = items.map((item) => {
          const { sessionId, version } = item;
          const session = latest.sessions.find(
            (s) => s.sessionId === sessionId,
          );
          if (
            session?.analysisOnly &&
            session.state === 'idle' &&
            !session.incomplete
          )
            return { ...item, excerpted: true };
          if (
            item.category !== 'followup' ||
            session?.state !== 'idle' ||
            session.incomplete ||
            !watches ||
            watches.has(sessionId) ||
            deps.isLiveSessionActive(sessionId)
          )
            return item;
          const owner =
            deps.workspaceRegistry.resolveLiveSessionOwner(sessionId);
          if (owner.kind !== 'found' || owner.runtime !== runtime) return item;
          const token = randomUUID();
          batch.set(sessionId, {
            token,
            version,
            epoch: runtime.bridge.getSessionEventEpoch(sessionId),
            cursor: runtime.bridge.getSessionLastEventId(sessionId),
          });
          return { ...item, version: token, canFollowUp: true };
        });
        round ??= {
          id: roundId ? randomUUID() : undefined,
          expires: Date.now() + 15 * 60_000,
          modelServiceId,
          registryRouteKey,
          modelRevision,
          outcomes: new Map(),
          candidates: new Map(),
        };
        for (const item of items) {
          const failed = retryable.safeParse(item.diagnostic).success;
          if (failed) round.id ??= randomUUID();
          round.outcomes.set(item.sessionId, failed ? 'retryable' : 'final');
        }
        for (const [key, candidate] of batch)
          round.candidates.set(key, candidate);
        rounds.set(runtime, round);
        res.json({ items: results, roundId: round.id });
      } catch (error) {
        if (!signal.aborted) {
          deps.daemonLog?.warn('session supervisor triage failed', {
            workspaceId,
            errorName: error instanceof Error ? error.name : typeof error,
          });
          rejectBatch(502, 'Supervisor unavailable');
        }
      } finally {
        clearTimeout(timer);
        res.off('close', cancel);
        busy.delete(workspaceId);
      }
    },
  );
}
