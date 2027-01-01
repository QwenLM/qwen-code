/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CreateSubSessionInfo } from '@qwen-code/acp-bridge/bridgeOptions';
import type { BridgeBackgroundNotification as Note } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  MANAGED_SUB_SESSION_WORKSPACE_PREFIX as PFX,
  parseManagedSubSessionWorkspace,
} from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { OutgoingReport } from './create-sub-session.js';
import {
  isRecord,
  asList,
  readString,
  readNumber,
  pickString,
  errorText,
  buildManagedIdempotencyKey,
  extractAssistantTextForTurn,
  findTerminalTurnOutcomeInTranscript,
  turnFailure,
  type ManagedLocalSubSessionClient as Client,
  type ManagedLocalSubSessionBridge,
} from './managed-local-sub-session-client.js';
export {
  createManagedLocalSubSessionClient,
  createManagedLocalSubSessionCoordinatorFromWebOptions,
  ManagedLocalSubSessionClientError,
  type ManagedLocalSubSessionBridge,
  type ManagedLocalSubSessionClient,
} from './managed-local-sub-session-client.js';
import {
  MAX_RESULT_CHARS,
  truncateUtf16,
  buildSentCompletionPair,
  sentMessageRecord,
  subSessionName,
  type ManagedCompletionMeta,
} from './sub-session-completion-notification.js';

const RANK = { default: 0, 'auto-edit': 1, auto: 2, yolo: 3 } as const;
type Mode = keyof typeof RANK;
type Term = 'completed' | 'cancelled' | 'failed';
type Rec = Record<string, unknown>;
type Report = Omit<OutgoingReport, 'signal' | 'registerSource' | 'dispatched'>;
type Turn = { sessionId: string; turnId: string; seq: number; out: string };
const noop = () => undefined;
function fail(message: string): never {
  throw new Error(message);
}
const rank = (m?: string, plan = false) =>
  plan && m === 'plan'
    ? 0
    : m && Object.hasOwn(RANK, m)
      ? RANK[m as Mode]
      : undefined;
export function resolveManagedDelegatedApprovalMode(
  caller?: string,
  target?: string,
  available: readonly string[] = [],
): { ok: true; approvalMode: Mode } | { ok: false; reason: string } {
  const c = rank(caller, true);
  const d = rank(target);
  if (c === undefined || d === undefined)
    return { ok: false, reason: `Unknown mode "${caller}"/"${target}".` };
  const cap = Math.min(c, d);
  const ok = available.filter((m): m is Mode => (rank(m) ?? 9) <= cap);
  const best = ok.sort((a, b) => RANK[b] - RANK[a])[0];
  if (best) return { ok: true, approvalMode: best };
  return { ok: false, reason: `No permitted mode for "${caller}".` };
}
export function isManagedFollowUpApprovalAllowed(c?: string, e?: string) {
  const cr = rank(c, true);
  const er = rank(e);
  return cr !== undefined && er !== undefined && er <= cr;
}
export const isManagedWorkspaceSelector = (ws: string) =>
  parseManagedSubSessionWorkspace(ws.trim()) !== undefined;
export function pickManagedTaskFields(r: Partial<ManagedCompletionMeta>) {
  const o: Partial<ManagedCompletionMeta> = {};
  if (r.managedWorkspaceId) o.managedWorkspaceId = r.managedWorkspaceId;
  if (r.managedWorkspaceDisplayName)
    o.managedWorkspaceDisplayName = r.managedWorkspaceDisplayName;
  if (r.managedTurnId) o.managedTurnId = r.managedTurnId;
  return o;
}
async function observeTurn(
  c: Client,
  t: Turn,
  stop: AbortSignal,
  idleMs: number,
  rec?: Report,
) {
  const { post, streamEvents, reconnectDelaysMs: delays } = c;
  const { sessionId: sid, turnId } = t;
  const stalled = new AbortController();
  const sig = AbortSignal.any([stop, stalled.signal]);
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry = 0;
  let resyncs = 0;
  function progress() {
    retry = 0;
    resyncs = 0;
    rec?.tracking?.(undefined);
    clearTimeout(timer);
    if (pending.size || idleMs <= 0 || sig.aborted) return;
    timer = setTimeout(() => {
      rec?.tracking?.('no-progress');
      timer = setTimeout(() => stalled.abort(), idleMs);
      timer.unref?.();
    }, idleMs);
    timer.unref?.();
  }
  const end = (k: Term | 'lost-contact' | 'shutdown', err?: string) => {
    const lost = k === 'lost-contact' || k === 'shutdown';
    if (!lost) rec?.waiting(false);
    const status = lost ? ('interrupted' as const) : k;
    const sr = k === 'completed' ? 'end_turn' : k === 'failed' ? 'error' : k;
    const result =
      k === 'failed'
        ? [`[turn error] ${err ?? 'Turn failed.'}`, t.out]
            .filter(Boolean)
            .join('\n\n')
        : t.out;
    return {
      status,
      result: truncateUtf16(c.redact(result), MAX_RESULT_CHARS),
      stopReason: sr,
      lostContact: lost,
    };
  };
  const q = { sessionId: sid };
  const transcript = () => post('/transcript/query', { ...q, limit: 100 }, sig);
  // The message projection can lag the event log. Only its own coverage
  // permits advancing the replay cursor or replacing accumulated deltas.
  function applySnapshot(tx: Rec) {
    const covered =
      readNumber(tx['coveredSequence']) ?? readNumber(tx['lastSequence']);
    if (covered === undefined || covered < t.seq) return false;
    const text = extractAssistantTextForTurn(tx, turnId);
    if (text) t.out = truncateUtf16(text, MAX_RESULT_CHARS);
    if (covered > t.seq) {
      t.seq = covered;
      progress();
    }
    return true;
  }
  const resync = async () => {
    const [s, tx, act] = await Promise.all([
      post('/sessions/get', q, sig),
      transcript(),
      post('/actions/query', { ...q, limit: 50 }, sig).catch(() => undefined),
    ]);
    const current = applySnapshot(tx);
    if (act) {
      const waiting = pending.size > 0;
      pending.clear();
      for (const x of asList(act['data'] ?? act['actions'])) {
        if (!isRecord(x) || x['state'] !== 'requested') continue;
        const id = pickString(x, 'actionId', 'id');
        if (id && (readString(x['turnId']) ?? turnId) === turnId)
          pending.add(id);
      }
      const nowWaiting = pending.size > 0;
      if (waiting !== nowWaiting) {
        rec?.waiting(nowWaiting);
        progress();
      }
    }
    const term = findTerminalTurnOutcomeInTranscript(tx, turnId);
    if (term && current) return end(term.status, term.error);
    const a = isRecord(s['activeTurn']) ? s['activeTurn'] : undefined;
    const st =
      a?.['turnId'] === turnId ? readString(a['status'])?.toLowerCase() : '';
    if (
      current &&
      t.seq >= (readNumber(s['lastSequence']) ?? 0) &&
      (st === 'completed' || st === 'cancelled' || st === 'failed')
    )
      return end(st, readString(a!['errorCode']));
    return undefined;
  };

  progress();
  try {
    while (!sig.aborted) {
      let needResync = false;
      try {
        for await (const ev of streamEvents(sid, t.seq, sig)) {
          if (sig.aborted) break;
          if (ev.type === 'resync_required') {
            needResync = true;
            break;
          }
          if (ev.sequenceId === undefined || ev.sequenceId <= t.seq) continue;
          t.seq = ev.sequenceId;
          if (ev.turnId && ev.turnId !== turnId) continue;
          if (ev.type === 'item.output_text.delta') {
            const d = ev.data['text'] ?? ev.data['delta'];
            if (typeof d === 'string' && d && t.out.length < MAX_RESULT_CHARS)
              t.out = truncateUtf16(t.out + d, MAX_RESULT_CHARS);
          } else if (ev.type === 'action.updated') {
            const id = pickString(ev.data, 'actionId', 'id');
            const st = readString(ev.data['state']);
            if (id && st === 'requested') pending.add(id);
            else if (id && st) pending.delete(id);
            if (id && st) rec?.waiting(pending.size > 0);
          } else if (ev.type === 'turn.completed') {
            clearTimeout(timer);
            for (let attempt = 0; attempt < 2 && !sig.aborted; attempt++) {
              const tx = await transcript().catch(() => undefined);
              if (!tx || applySnapshot(tx)) break;
            }
            return end('completed');
          } else if (ev.type === 'turn.cancelled') return end('cancelled');
          else if (ev.type === 'turn.failed')
            return end('failed', turnFailure(ev.data));
          progress();
        }
      } catch {
        // A dropped stream can still be reconciled from the snapshot.
      }
      if (sig.aborted) break;
      if (needResync && ++resyncs > 8) return end('lost-contact');
      try {
        const hit = await resync();
        if (hit) return hit;
        if (needResync) continue;
        // A healthy control plane may close an idle stream periodically.
        retry = 0;
      } catch {
        if (sig.aborted) break;
        if (retry >= delays.length) return end('lost-contact');
        rec?.tracking?.('lost-contact');
        retry++;
      }
      const ms = delays[Math.max(0, retry - 1)] ?? 500;
      if (ms > 0) await delay(ms, 0, { signal: sig }).catch(noop);
    }
    return end(stop.aborted ? 'shutdown' : 'lost-contact');
  } finally {
    clearTimeout(timer);
  }
}
type Appr = {
  mode?: string;
  canAcceptBackgroundNotifications: boolean;
  assertCurrent(): void;
};
type Caller<B, C> = { bridge: B; caller: C; assertCallerCurrent(): void };
export interface ManagedSubSessionDelegateHost<B = unknown, C = unknown> {
  managedLocal: ManagedLocalSubSessionBridge | undefined;
  callerWorkspaceId: string;
  sentModeDrainTimeoutMs: number;
  hasOutgoing(callerId: string, taskId: string): boolean;
  firstTurnTimeoutMs: number;
  stopSignal: AbortSignal;
  checkCaller(id: string): Caller<B, C>;
  assertMayDelegate(b: B, c: C): Promise<void>;
  readApprovalMode(b: B, id: string): Promise<Appr>;
  takeConcurrencySlot(id: string): () => void;
  deliverCompletion(b: B, id: string, n: Note, c: () => void): Promise<void>;
  trackBackgroundWork(work: Promise<void>): void;
  logWarning?(msg: string): void;
}
export function createManagedSubSessionDelegate<B = unknown, C = unknown>(
  host: ManagedSubSessionDelegateHost<B, C>,
) {
  const sig = host.stopSignal;
  const parseTarget = (ws?: string, daemon?: string) => {
    const id = ws ? parseManagedSubSessionWorkspace(ws.trim()) : null;
    if (!id) fail(`Invalid managed workspace "${ws ?? ''}".`);
    if (daemon !== undefined) fail('Cannot combine "managed:" with `daemon`.');
    return id!;
  };
  const getClient = (): Client => {
    if (!host.managedLocal) fail('Requires `qwen serve --managed`.');
    if (!host.managedLocal!.available) fail(host.managedLocal!.reason);
    return host.managedLocal as Client;
  };
  const preflight = async (c: Client, wsId: string, create: boolean) => {
    const r = await c.post('/workspaces/get', { workspaceId: wsId }, sig);
    const id =
      readString(r['workspaceId']) ?? fail(`Workspace "${wsId}" not found.`);
    if (id !== wsId) fail('Managed workspace mismatch.');
    const st = readString(r['state']);
    if (st && st.toUpperCase() !== 'ACTIVE') fail(`Workspace "${wsId}" ${st}.`);
    const can = r['canCreateSession'] ?? r['canCreateSessions'];
    if (create && can === false) fail('No new sessions.');
    await c.checkPersonalWorkerAvailability(wsId, sig);
    return readString(r['displayName']) ?? id;
  };
  const negotiate = async (c: Client, wsId: string, m: string) => {
    const q = { agentId: c.agentId, workspaceId: wsId };
    const r = await c.post('/session-options/query', q, sig);
    const raw = asList(r['availableApprovalModes']);
    const ms = raw.filter((x): x is string => typeof x === 'string');
    const dm = readString(r['approvalMode']);
    const res = resolveManagedDelegatedApprovalMode(m, dm, ms);
    return res.ok ? res.approvalMode : fail(res.reason);
  };
  const followUp = async (c: Client, wsId: string, sid: string, m: string) => {
    const ex = await c.post('/sessions/get', { sessionId: sid }, sig);
    if (readString(ex['sessionId']) !== sid)
      fail(`Managed session "${sid}" not found.`);
    const w = (isRecord(ex['workspace']) ? ex['workspace'] : ex)['workspaceId'];
    if (readString(w) !== wsId)
      fail(`Session "${sid}" does not belong to "${wsId}".`);
    if (/^(archived|closed|deleted)$/i.test(readString(ex['status']) ?? ''))
      fail(`Session ${ex['status']}.`);
    const a = await c.post('/session-approval/query', { sessionId: sid }, sig);
    const em = readString(a['approvalMode']) ?? readString(ex['approvalMode']);
    if (!isManagedFollowUpApprovalAllowed(m, em)) fail(`Exceeds caller mode.`);
    return { seq: readNumber(ex['lastSequence']) ?? 0, mode: em };
  };
  async function resolve(
    callerId: string,
    wsArg: string,
    daemon?: string,
    sessionId?: string,
  ) {
    const wsId = parseTarget(wsArg, daemon);
    const c = host.checkCaller(callerId);
    await host.assertMayDelegate(c.bridge, c.caller);
    const client = getClient();
    const wsName = await preflight(client, wsId, !sessionId);
    const { mode } = await host.readApprovalMode(c.bridge, callerId);
    const am =
      mode &&
      (sessionId
        ? (await followUp(client, wsId, sessionId, mode)).mode
        : await negotiate(client, wsId, mode));
    c.assertCallerCurrent();
    return {
      workspaceId: wsId,
      workspaceCwd: `${PFX}${wsId}`,
      workspaceGeneration: client.gen(wsId),
      sameWorkspace: false,
      managedWorkspaceId: wsId,
      managedWorkspaceDisplayName: wsName,
      ...(am ? { managedApprovalMode: am } : {}),
    };
  }
  async function run(info: CreateSubSessionInfo, person: boolean, r: Report) {
    const { callerSessionId: callerId, sessionId: followId } = info;
    const wsId = parseTarget(info.workspace, info.daemon);
    const wt = info.isolation || info.baseRef || info.baseSessionId;
    if (wt || info.dependsOnSessionIds) fail('Worktree options unsupported.');
    if (info.sourceType === 'scheduled_task_run') fail('No scheduled.');
    if (info.approvedPlan !== undefined) fail('Plan execution unsupported.');
    const newOpt = info.model || info.name || info.reasoningEffort;
    if (followId && newOpt) fail('New-session options invalid with sessionId.');
    const c = host.checkCaller(callerId);
    if (!person) await host.assertMayDelegate(c.bridge, c.caller);
    const client = getClient();
    const appr = await host.readApprovalMode(c.bridge, callerId);
    const m = appr.mode;
    const badY = info.requiresYolo && m !== ApprovalMode.YOLO;
    const badA = info.requiresAutoMode && m !== ApprovalMode.AUTO;
    if (!person && (badY || badA)) fail('One-time approval required.');
    if (m === undefined) fail('Missing caller approval mode.');
    if (!person && m === ApprovalMode.PLAN) fail('Disallowed in Plan mode.');
    const sent = info.completion === 'sent';
    if (sent && !appr.canAcceptBackgroundNotifications)
      fail('Caller cannot receive background notifications.');
    const gen = client.gen(wsId);
    if (!person && info.workspaceGeneration !== gen) fail('Target changed.');
    const wsName = await preflight(client, wsId, !followId);
    const mode = followId ? undefined : await negotiate(client, wsId, m);
    const seq = followId ? (await followUp(client, wsId, followId, m)).seq : 0;
    const freeLaunch = host.takeConcurrencySlot(callerId);
    let freeListed: (() => void) | undefined;
    const freeAll = () => {
      freeLaunch();
      freeListed?.();
      freeListed = undefined;
    };
    const explicitName = info.name ? subSessionName(info.name) : '';
    const prompt = info.prompt.trim();
    const k = followId ? 't' : 'c';
    const hWs = host.callerWorkspaceId;
    const tok = info.idempotencyKey ?? randomUUID();
    const idem = buildManagedIdempotencyKey(
      k,
      hWs,
      callerId,
      person ? 'person' : 'tool',
      tok,
    );
    let tracking = false;
    try {
      freeListed = sent ? r.reserve() : r.reserveFirstTurn();
      c.assertCallerCurrent();
      appr.assertCurrent();
      const input = [{ type: 'input_text', text: prompt }];
      const id = randomUUID();
      const body: Rec = { requestId: id, idempotencyKey: idem, input };
      if (followId) body['sessionId'] = followId;
      else {
        body['agentId'] = client.agentId;
        body['workspace'] = { workspaceId: wsId };
        if (explicitName) body['title'] = explicitName;
        if (mode) body['approvalMode'] = mode;
        if (info.model) body['modelId'] = info.model;
        if (info.reasoningEffort && info.reasoningEffort !== 'default')
          body['reasoningEffort'] = info.reasoningEffort;
      }
      const ep = followId ? '/turns/submit' : '/sessions/create';
      const raw = await client.post(ep, body, sig, idem);
      const sId =
        readString(raw['sessionId']) ?? followId ?? fail('No sessionId.');
      const tId = readString(raw['turnId']) ?? fail('No turnId.');
      const replayed = raw['replayed'] === true;
      // A replayed follow-up may already have finished before sessions/get.
      const state: Turn = {
        sessionId: sId,
        turnId: tId,
        seq: replayed ? 0 : seq,
        out: '',
      };
      const { sessionId: sid, turnId } = state;
      const taskId = `${sid}:${turnId}`;
      const label = explicitName || subSessionName(prompt) || sid.slice(0, 8);
      const cwd = `${PFX}${wsId}`;
      const meta: ManagedCompletionMeta = {
        managedWorkspaceId: wsId,
        managedWorkspaceDisplayName: wsName,
        managedTurnId: turnId,
      };
      const task = {
        id: taskId,
        sessionId: sid,
        workspaceCwd: cwd,
        label,
        workspaceId: wsId,
        workspaceGeneration: gen,
        ...meta,
        byPerson: person,
        promptDerivedLabel: !explicitName,
      };
      const baseRes = { sessionId: sid, taskId, ...meta };
      const alreadyTracked = replayed && host.hasOutgoing(callerId, taskId);
      if (alreadyTracked && sent) return baseRes;
      const report = freeListed && !alreadyTracked ? r : undefined;
      report?.started(
        task,
        person ? sentMessageRecord(task, prompt) : undefined,
      );
      if (!alreadyTracked)
        client.active.set(taskId, { sessionId: sid, turnId });
      const settled = observeTurn(
        client,
        state,
        sig,
        host.sentModeDrainTimeoutMs,
        report,
      )
        .finally(() => {
          if (!alreadyTracked) client.active.delete(taskId);
        })
        .then(async (o) => {
          const pair =
            sent && !o.lostContact && !sig.aborted
              ? buildSentCompletionPair({
                  sessionId: sid,
                  label,
                  result: o.result,
                  stopReason: o.stopReason,
                  workspaceCwd: cwd,
                  taskId,
                  personMessage: person ? prompt : undefined,
                  managed: meta,
                  redactTitle: !person && !explicitName,
                })
              : undefined;
          report?.settled(
            o.status,
            o.result || undefined,
            o.lostContact,
            undefined,
            pair?.persisted,
          );
          if (pair) {
            try {
              await host.deliverCompletion(
                c.bridge,
                callerId,
                pair.live,
                c.assertCallerCurrent,
              );
              report?.notificationDelivered?.(pair.live);
            } catch (e) {
              host.logWarning?.(
                `managed ${taskId} notify: ${client.redact(errorText(e))}`,
              );
            }
          }
          return o;
        })
        .finally(freeAll);
      tracking = true;
      host.trackBackgroundWork(settled.then(noop, noop));
      if (sent) return baseRes;
      const ac = new AbortController();
      try {
        const waitOpts = { signal: AbortSignal.any([sig, ac.signal]) };
        const wait = delay(
          host.firstTurnTimeoutMs,
          'timeout' as const,
          waitOpts,
        );
        const o = await Promise.race([settled, wait]);
        const result =
          o === 'timeout'
            ? truncateUtf16(client.redact(state.out), MAX_RESULT_CHARS)
            : o.result;
        const stopReason = o === 'timeout' ? 'timeout' : o.stopReason;
        return { ...baseRes, stopReason, ...(result ? { result } : {}) };
      } catch (e) {
        if (sig.aborted) fail('Daemon stopped waiting for managed.');
        throw e;
      } finally {
        ac.abort();
        freeLaunch();
      }
    } finally {
      if (!tracking) freeAll();
    }
  }
  return { resolve, run };
}
