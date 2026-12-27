/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import type { InboxExecutionDeps } from './case-execution.js';
import {
  inspectCaseResult,
  verifiedReviewReadyAllowed,
  type InboxPrSnapshot,
} from './case-result.js';
import type { InboxCase } from './case-store.js';
import type { InboxPrEvidence } from './cluster.js';
import type { DaemonInbox } from './collector.js';
import type { InboxEvent } from './events.js';
import type { InboxFact } from './policy.js';
import {
  readInboxPullRequest,
  readInboxPullRequestState,
} from './pr-evidence-github.js';
import { inspectPrSources } from './pr-evidence-runtime.js';
import { RESTRICTED_READONLY_PLAYBOOK_ID } from './readonly-diagnosis.js';
import { computePrEventId, inspectInboxPrRuntime } from './runtime-adapter.js';

type Dependencies = Pick<
  InboxExecutionDeps,
  'registry' | 'service' | 'store' | 'collectPrWatches'
> & {
  inbox: Pick<DaemonInbox, 'current' | 'prBinding'>;
  completedTurn?(
    workspaceId: string,
    key: string,
  ):
    | {
        workspaceId: string;
        key: string;
        caseId: string;
        decisionId: string;
        action: string;
        receiptId: string;
        sessionId: string;
        turnId: string;
        promptId: string;
        terminal: 'completed';
        ceiling?: 'deny-all-tools' | 'read-only-workspace';
      }
    | undefined;
};
type Receipt = Parameters<InboxExecutionDeps['result']>[1];
type Sample = {
  snapshot: InboxPrSnapshot;
  expires: number;
  phase: string;
  receipt?: Receipt;
  current: () => boolean;
  targetCurrent: InboxExecutionDeps['targetCurrent'];
};

function phase(c: InboxCase) {
  if (c.state === 'running' || c.state === 'verifying') return 'result';
  if (c.state === 'ready' || c.state === 'dispatching') return 'admit';
  return 'plan';
}

export function createInboxPrEvidence(deps: Dependencies) {
  const { inbox, registry, store, service } = deps;
  const samples = new Map<string, Sample>();
  const flights = new Map<
    string,
    {
      workspaceId: string;
      controller: AbortController;
      promise: Promise<boolean>;
    }
  >();
  const nextRead = new Map<string, { until: number; correlationKey: string }>();
  const cooling = (key: string, now = Date.now()) =>
    (nextRead.get(key)?.until ?? 0) > now;
  function runtime(id: string) {
    const rt = registry.getByWorkspaceId(id);
    if (
      rt?.workspaceId === id &&
      rt.trusted &&
      !isInternalWorkspaceRuntime(rt) &&
      rt.sessionRuntimeBaseDir &&
      !rt.routeFileSystemFactory.sshWorkspace &&
      !rt.env.envFileReadFailed &&
      (rt.env.mode !== 'runtime-overlay' || rt.env.effectiveEnv)
    ) {
      rt.generationGuard?.assertOpen();
      return rt;
    }
    return undefined;
  }
  function archiveReviewAllowed(c: InboxCase) {
    let verified = false;
    try {
      verified = !!store.journal(c.id).verified;
    } catch {
      return false;
    }
    return verifiedReviewReadyAllowed(c, verified);
  }
  function prIdentity(c: InboxCase) {
    try {
      const parsed = JSON.parse(c.correlationKey) as unknown;
      if (!Array.isArray(parsed) || parsed.length !== 4) return;
      const [workspaceId, kind, repository, number] = parsed;
      if (
        workspaceId !== c.workspaceId ||
        kind !== 'pr' ||
        typeof repository !== 'string' ||
        !Number.isSafeInteger(number) ||
        number <= 0
      )
        return;
      return { repository, number: number as number };
    } catch {
      return;
    }
  }
  function observation(event: InboxEvent) {
    const { workspaceId, sessionId, id, version } = event;
    if (
      !['pr_attention', 'pr_ready_to_merge', 'pr_merged_cleanup'].includes(
        event.kind,
      ) ||
      !workspaceId ||
      !sessionId ||
      !runtime(workspaceId)
    )
      return;
    const pr = inbox.prBinding(event);
    if (
      !pr ||
      pr.state !== (event.kind === 'pr_merged_cleanup' ? 'merged' : 'open') ||
      !(pr.source === 'create' || pr.source === 'worktree') ||
      pr.role === 'verify' ||
      pr.role === 'review' ||
      !Number.isSafeInteger(pr.number) ||
      pr.number <= 0 ||
      computePrEventId(workspaceId, sessionId, pr.url) !== id
    )
      return;
    const match =
      /^https:\/\/(github\.com\/[a-z0-9-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(
        pr.url,
      );
    if (!match || Number(match[2]) !== pr.number) return;
    const repository = match[1]!.toLowerCase();
    const a = pr.activity;
    const signals: Array<NonNullable<InboxPrEvidence['signal']>> = [];
    if (a?.checks === 'failing') signals.push('failingCi');
    if (a?.mergeable === 'conflicting') signals.push('conflict');
    if (a?.mergeStateStatus === 'behind') signals.push('behind');
    if (a?.reviewDecision === 'changes_requested')
      signals.push('changesRequested');
    if (a?.unresolvedReviewThreads) signals.push('unresolvedThreads');
    const fact: InboxFact = {
      event,
      prSignals: signals,
      evidence: {
        workspaceId,
        sessionId,
        state: 'human',
        prs: [
          {
            eventId: id,
            version,
            number: pr.number,
            url: pr.url,
            role: 'create',
            status: 'human',
            signal: signals[0],
          },
        ],
      },
    };
    return { source: { repository, pr: pr.number }, fact, pr, sessionId };
  }
  function bindings(c: InboxCase) {
    const events = inbox.current();
    const refs = c.eventRefs;
    if (
      !refs.length ||
      refs.length > 24 ||
      new Set(refs.map((r) => r.id)).size !== refs.length
    )
      return;
    const rows = [];
    const resultPhase = c.state === 'running' || c.state === 'verifying';
    const allowReady = resultPhase || archiveReviewAllowed(c);
    for (const ref of refs) {
      const found = events.filter((e) => e.id === ref.id);
      const event = found[0];
      if (
        found.length !== 1 ||
        !event ||
        (event.kind !== 'pr_attention' &&
          !(allowReady && event.kind === 'pr_ready_to_merge') &&
          !(resultPhase && event.kind === 'pr_merged_cleanup')) ||
        event.workspaceId !== c.workspaceId ||
        event.version !== ref.version
      )
        return;
      const row = observation(event);
      if (
        !row ||
        JSON.stringify([
          c.workspaceId,
          'pr',
          row.source.repository,
          row.source.pr,
        ]) !== c.correlationKey ||
        (event.kind !== 'pr_merged_cleanup' && !row.pr.activity?.headSha) ||
        (event.kind === 'pr_attention' && !row.fact.prSignals?.length)
      )
        return;
      rows.push(row);
    }
    const first = rows[0]!;
    if (
      rows.some(
        (r) =>
          r.sessionId !== first.sessionId ||
          r.pr.activity?.headSha !== first.pr.activity?.headSha,
      )
    )
      return;
    return rows;
  }
  function valid(id: string) {
    const sample = samples.get(id);
    try {
      if (sample?.current()) return sample;
    } catch {
      /* Unavailable evidence revokes the sample. */
    }
    samples.delete(id);
    return undefined;
  }
  const snapshot: InboxExecutionDeps['snapshot'] = (c) => {
    const s = valid(c.id)?.snapshot;
    if (
      s &&
      samples.get(c.id)?.phase === phase(c) &&
      s.workspaceId === c.workspaceId &&
      JSON.stringify([s.workspaceId, 'pr', s.repository, s.number]) ===
        c.correlationKey &&
      JSON.stringify(s.coveredRefs) === JSON.stringify(c.eventRefs)
    )
      return structuredClone(s);
    return undefined;
  };
  const result: InboxExecutionDeps['result'] = (workspaceId, receipt) => {
    for (const [id, s] of samples) {
      if (
        s.snapshot.workspaceId === workspaceId &&
        s.receipt &&
        s.receipt.id === receipt.id &&
        s.receipt.sessionId === receipt.sessionId &&
        s.receipt.turnId === receipt.turnId &&
        valid(id)
      )
        return structuredClone(s.snapshot);
    }
    return undefined;
  };
  const targetCurrent: InboxExecutionDeps['targetCurrent'] = (
    request,
    action,
    target,
  ) => valid(request.caseId)?.targetCurrent(request, action, target) === true;
  async function collect(c: InboxCase, signal: AbortSignal) {
    const { workspaceId, id, sessionId } = c;
    const rt = runtime(workspaceId);
    const { revision, settings } = service.current();
    if (
      !rt ||
      settings.mode === 'off' ||
      !settings.workspaceIds.includes(workspaceId) ||
      store.get(id).case.revision !== c.revision
    )
      return false;
    const journal = store.journal(id);
    const last = journal.intents.at(-1);
    const resultPhase = c.state === 'running' || c.state === 'verifying';
    const tracking = resultPhase;
    const receipt = tracking ? last?.receipt : undefined;
    if (
      tracking &&
      (!receipt?.turnId ||
        receipt.sessionId !== sessionId ||
        receipt.sessionId !== last?.target)
    )
      return false;
    const completedPrompt = () => {
      if (
        !receipt ||
        !last ||
        !['dispatch_playbook', 'resume_session'].includes(last.action)
      )
        return;
      const proof = deps.completedTurn?.(workspaceId, last.key);
      if (
        proof?.workspaceId === workspaceId &&
        proof.key === last.key &&
        proof.caseId === id &&
        proof.decisionId === last.decisionId &&
        proof.action === last.action &&
        proof.receiptId === receipt.id &&
        proof.sessionId === sessionId &&
        proof.turnId === receipt.turnId &&
        proof.terminal === 'completed' &&
        proof.promptId.trim() &&
        (last.playbookId !== RESTRICTED_READONLY_PLAYBOOK_ID ||
          proof.ceiling === 'read-only-workspace')
      )
        return proof.promptId;
      return undefined;
    };
    const promptId = completedPrompt();
    if (tracking && !promptId) return false;
    const created =
      !!sessionId &&
      journal.intents.some(
        (i) =>
          i.action === 'create_session' && i.receipt?.sessionId === sessionId,
      );
    const targets = journal.intents.flatMap((i) => i.threads ?? []);
    const refs = c.eventRefs;
    const events = inbox.current();
    const refsGone =
      refs.length > 0 &&
      refs.every((ref) => !events.some((event) => event.id === ref.id));
    if (resultPhase && receipt && promptId && refsGone && last && sessionId) {
      const identity = prIdentity(c);
      if (!identity) return false;
      const stage = phase(c);
      const key = JSON.stringify([
        c.correlationKey,
        stage,
        true,
        receipt.turnId,
        refs.map((r) => [r.id, r.version]),
      ]);
      if (cooling(key)) return false;
      const start = Date.now();
      if (nextRead.size >= 60) return false;
      nextRead.set(key, {
        until: start + 300000,
        correlationKey: c.correlationKey,
      });
      const rejectRead = () => {
        if (signal.aborted) nextRead.delete(key);
        return false;
      };
      try {
        const remote = await readInboxPullRequestState(
          rt,
          identity.repository,
          identity.number,
          signal,
        );
        if (remote?.state !== 'CLOSED') return rejectRead();
        const turnId = receipt.turnId;
        if (!turnId) return rejectRead();
        const owner = await inspectInboxPrRuntime(
          deps.registry,
          [workspaceId],
          workspaceId,
          { url: remote.url, number: remote.number },
          undefined,
          deps.collectPrWatches,
        );
        if (!owner || owner.runtime !== rt || !owner.developer)
          return rejectRead();
        if (sessionId && !created && sessionId !== owner.developer)
          return rejectRead();
        const view = await inspectPrSources(
          deps,
          rt,
          { url: remote.url, number: remote.number },
          owner.developer,
          sessionId,
          { turnId, promptId },
        );
        if (!view || view.runtime !== rt) return rejectRead();
        const snapshot: InboxPrSnapshot = {
          workspaceId,
          repository: identity.repository,
          number: identity.number,
          head: remote.head,
          checksHead: remote.head,
          checks: 'pending',
          conflict: false,
          behind: false,
          changesRequested: false,
          threads: [...new Set(targets)].map((id) => ({
            id,
            resolved: false,
          })),
          complete: true,
          coveredRefs: c.eventRefs,
          facts: [],
          closed: true,
        };
        const refsJson = JSON.stringify(refs);
        const closedCurrent = () => {
          if (
            signal.aborted ||
            runtime(workspaceId) !== rt ||
            service.current().revision !== revision
          )
            return false;
          const live = store.get(id).case;
          if (
            phase(live) !== stage ||
            live.sessionId !== sessionId ||
            live.correlationKey !== c.correlationKey ||
            JSON.stringify(live.eventRefs) !== refsJson ||
            !['running', 'verifying'].includes(live.state) ||
            store.journal(id).intents.at(-1)?.receipt?.id !== receipt.id
          )
            return false;
          return completedPrompt() === promptId && view.current();
        };
        if (!closedCurrent()) return rejectRead();
        samples.set(id, {
          expires: start + 30000,
          phase: stage,
          snapshot,
          receipt,
          current: () =>
            Date.now() >= start &&
            Date.now() - start < 30000 &&
            closedCurrent(),
          targetCurrent: () => false,
        });
        return true;
      } catch (error) {
        rejectRead();
        throw error;
      }
    }
    const rows = bindings(c);
    if (!rows) return false;
    const {
      source: { repository, pr: number },
      sessionId: developer,
      pr,
    } = rows[0]!;
    const archiveReview = archiveReviewAllowed(c);
    const mergedMode =
      resultPhase &&
      rows.length > 0 &&
      rows.every((r) => r.fact.event.kind === 'pr_merged_cleanup');
    if (sessionId && !created && sessionId !== developer) return false;
    const stage = phase(c);
    const key = JSON.stringify([
      c.correlationKey,
      stage,
      created ? sessionId : undefined,
      receipt?.turnId,
      c.eventRefs.map((r) => [r.id, r.version]),
    ]);
    if (cooling(key)) return false;
    const view = await inspectPrSources(
      deps,
      rt,
      pr,
      developer,
      sessionId,
      receipt?.turnId && promptId
        ? { turnId: receipt.turnId, promptId }
        : undefined,
    );
    if (!view || view.runtime !== rt) return false;
    for (const row of rows) {
      const matches = view.bindings
        .get(developer)
        ?.filter((p) => p.url === row.pr.url && p.number === number);
      if (
        !matches?.length ||
        matches.some(
          (p) =>
            p.state === 'closed' ||
            (p.state === 'merged' && !mergedMode) ||
            (p.activity?.headSha &&
              row.pr.activity?.headSha &&
              p.activity.headSha !== row.pr.activity.headSha),
        )
      )
        return false;
    }
    const refsJson = JSON.stringify(c.eventRefs);
    const current = () => {
      if (
        signal.aborted ||
        runtime(workspaceId) !== rt ||
        service.current().revision !== revision
      )
        return false;
      const live = store.get(id).case;
      if (
        phase(live) !== stage ||
        live.sessionId !== sessionId ||
        live.correlationKey !== c.correlationKey ||
        JSON.stringify(live.eventRefs) !== refsJson
      )
        return false;
      if (
        receipt &&
        (completedPrompt() !== promptId ||
          !['running', 'verifying'].includes(live.state) ||
          store.journal(id).intents.at(-1)?.receipt?.id !== receipt.id)
      )
        return false;
      return !!bindings(c) && view.current();
    };
    if (!current() || store.get(id).case.revision !== c.revision) return false;
    const start = Date.now();
    if (nextRead.size >= 60 || cooling(key, start)) return false;
    nextRead.set(key, {
      until: start + 300000,
      correlationKey: c.correlationKey,
    });
    const mergedHead = mergedMode
      ? (rows[0]!.pr.activity?.headSha ?? last?.head ?? '')
      : undefined;
    const base = mergedMode
      ? {
          workspaceId,
          repository,
          number,
          head: mergedHead!,
          checksHead: mergedHead!,
          checks: 'pending' as const,
          conflict: false,
          behind: false,
          changesRequested: false,
          threads: [...new Set(targets)].map((id) => ({
            id,
            resolved: false,
          })),
          complete: true,
        }
      : await readInboxPullRequest(rt, repository, number, signal);
    if (
      !base ||
      (!mergedMode && base.head !== pr.activity?.headSha) ||
      !current()
    )
      return false;
    const facts = rows.map(({ fact }) => ({
      ...fact,
      evidence: { ...fact.evidence!, state: 'idle' as const, watching: false },
    }));
    const snapshot = {
      ...base,
      facts,
      coveredRefs: facts.map(({ event: { id, version } }) => ({ id, version })),
    };
    const inspected = inspectCaseResult(c, snapshot, targets, {
      allowReady: archiveReview,
    });
    if (!inspected?.current) return false;
    samples.set(id, {
      expires: start + 30000,
      phase: stage,
      snapshot,
      receipt,
      current: () =>
        Date.now() >= start && Date.now() - start < 30000 && current(),
      targetCurrent: (req, action, target) => {
        if (
          req.workspaceId !== workspaceId ||
          !req.workspaceIds.includes(workspaceId) ||
          req.pr.url !== inspected.pr.url ||
          req.pr.number !== number ||
          req.binding?.sessionId !== sessionId ||
          !!req.binding?.createdByAgent !== created
        )
          return false;
        const existing =
          sessionId ??
          (req.session.strategy === 'new_per_case' ? undefined : developer);
        if (action === 'create_session')
          return !target && !existing && req.session.allowCreate;
        if (!target || target !== existing) return false;
        const state = view.status(target);
        if (action === 'resume_session') return state === 'cold';
        if (action === 'archive_session')
          return (
            created &&
            state === 'idle' &&
            req.session.archive === 'on_completion' &&
            !view.bindings
              .get(target)
              ?.some((p) => p.state !== 'merged' && p.state !== 'closed')
          );
        return action === 'dispatch_playbook' && state === 'idle';
      },
    });
    return true;
  }
  function refresh(c: InboxCase) {
    const flight = flights.get(c.id);
    if (flight) return flight.promise;
    const now = Date.now();
    for (const [id, s] of samples) if (s.expires <= now) samples.delete(id);
    if (samples.get(c.id)?.phase === phase(c) && snapshot(c))
      return Promise.resolve(true);
    samples.delete(c.id);
    for (const [key, entry] of nextRead)
      if (entry.until <= now) nextRead.delete(key);
    if (flights.size >= 4 || nextRead.size >= 60) return Promise.resolve(false);
    const controller = new AbortController();
    const promise = collect(structuredClone(c), controller.signal)
      .catch(() => false)
      .finally(() => flights.delete(c.id));
    flights.set(c.id, { workspaceId: c.workspaceId, controller, promise });
    return promise;
  }
  function invalidate(workspaceId?: string) {
    for (const [id, s] of samples)
      if (!workspaceId || s.snapshot.workspaceId === workspaceId)
        samples.delete(id);
    for (const f of flights.values())
      if (!workspaceId || f.workspaceId === workspaceId) f.controller.abort();
  }
  function clearCooldown(correlationKey: string) {
    for (const [key, entry] of nextRead)
      if (entry.correlationKey === correlationKey) nextRead.delete(key);
  }
  return {
    source: (e: InboxEvent) => observation(e)?.source,
    fact: (e: InboxEvent) => {
      if (e.kind !== 'pr_attention') return;
      const row = observation(e);
      const a = row?.pr.activity;
      if (
        !a?.headSha ||
        !a.checks ||
        !a.mergeable ||
        a.mergeable === 'unknown' ||
        !a.mergeStateStatus ||
        a.mergeStateStatus === 'unknown' ||
        (a.unresolvedReviewThreads === undefined &&
          !(
            a.commentsObservedAt &&
            Date.parse(a.commentsObservedAt) >= Date.parse(a.observedAt)
          )) ||
        a.unresolvedReviewThreadsTruncated
      )
        return;
      return row?.fact;
    },
    refresh,
    snapshot,
    result,
    targetCurrent,
    invalidate,
    clearCooldown,
  };
}
