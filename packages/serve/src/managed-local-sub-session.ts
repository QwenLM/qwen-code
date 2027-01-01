/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CreateSubSessionInfo } from '@qwen-code/acp-bridge/bridgeOptions';
import type { BridgeBackgroundNotification as Note } from '@qwen-code/acp-bridge/bridgeTypes';
import {
  MANAGED_SUB_SESSION_WORKSPACE_PREFIX as PFX,
  parseManagedSubSessionWorkspace,
} from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { OutgoingReport } from './create-sub-session.js';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import {
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import { isManagedLocalWorkerManagementUrl } from './managed-local-worker-management.js';
import {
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
const obj = (v: unknown): v is Rec =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (x: unknown) => (typeof x === 'string' && x.trim()) || undefined;
const num = (x: unknown) => (Number.isFinite(x) ? (x as number) : undefined);
const pick = (r: Rec, ...k: string[]) => k.map((x) => str(r[x])).find(Boolean);
const sha = (ps: readonly string[]) =>
  createHash('sha256').update(ps.join('\0')).digest('hex').slice(0, 32);
const errStr = (e: unknown) => (e instanceof Error ? e.message : String(e));
function fail(m: string): never {
  throw new Error(m);
}
const tryJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return;
  }
};
const redact = (t: string, secs: readonly string[]) => {
  const s = secs.reduce((a, k) => (k ? a.split(k).join('[redacted]') : a), t);
  return s.length > 400 ? `${s.slice(0, 400)}...` : s;
};
export type ManagedLocalSubSessionClientOptions = Pick<
  ManagedLocalWebOptions,
  'javaUrl' | 'signingKey' | 'tenantId' | 'actorId' | 'agentId' | 'productScope'
> & {
  workerManagement?: Pick<
    NonNullable<ManagedLocalWebOptions['workerManagement']>,
    'publicUrl' | 'managementToken' | 'tenantId' | 'actorId'
  >;
  redactedSecrets?: readonly string[];
  fetch?: typeof globalThis.fetch;
  mutationRetryDelayMs?: number;
  reconnectDelaysMs?: readonly number[];
  createAttemptToken?: () => string;
};
export class ManagedLocalSubSessionClientError extends Error {
  constructor(
    readonly code: string,
    msg: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(msg);
    this.name = 'ManagedLocalSubSessionClientError';
  }
}
const CE = ManagedLocalSubSessionClientError;
function ce(c: string, m: string, st?: number, rt = false): never {
  throw new CE(c, m, st, rt);
}
export function buildManagedIdempotencyKey(k: 'c' | 't' | 'x', ...p: string[]) {
  return `dw1:${k}:${sha(p)}`;
}
export function deriveManagedWorkspaceGeneration(
  s: string,
  t: string,
  w: string,
) {
  const h = sha(['managed-workspace-generation/1', s, t, w]);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function parseSse(raw: string) {
  let ev = '';
  let data = '';
  for (const l of raw.split(/\r?\n/)) {
    if (l.startsWith('event:')) ev = l.slice(6).trim().toLowerCase();
    else if (l.startsWith('data:')) data += `${l.slice(5).replace(/^ /, '')}\n`;
  }
  const p = tryJson(data);
  const tag = obj(p) ? pick(p, 'code', 'type')?.toLowerCase() : '';
  if (ev === 'resync_required' || tag === 'resync_required')
    return { type: 'resync_required', data: {} as Rec };
  const type = obj(p) ? str(p['type']) : undefined;
  if (!type || !obj(p)) return undefined;
  const d = obj(p['data']) ? p['data'] : {};
  const seq = num(p['sequence']) ?? num(p['sequenceId']);
  return { sequenceId: seq, turnId: str(p['turnId']), type, data: d };
}
export function extractAssistantTextForTurn(tx: Rec, turnId: string) {
  let out = '';
  for (const i of arr(tx['items']))
    if (obj(i) && i['turnId'] === turnId && i['role'] === 'assistant')
      for (const p of arr(i['content']))
        if (obj(p) && p['type'] === 'output_text')
          out += typeof p['text'] === 'string' ? p['text'] : '';
  return out;
}
export function findTerminalTurnOutcomeInTranscript(tx: Rec, turnId: string) {
  for (const e of arr(tx['events']).slice().reverse()) {
    if (!obj(e) || e['turnId'] !== turnId) continue;
    if (e['type'] === 'turn.completed') return { status: 'completed' as const };
    if (e['type'] === 'turn.cancelled') return { status: 'cancelled' as const };
    if (e['type'] === 'turn.failed') {
      const d = obj(e['data']) ? e['data'] : {};
      const error = pick(d, 'message', 'code', 'error') ?? 'Turn failed.';
      return { status: 'failed' as const, error };
    }
  }
  return undefined;
}
export function createManagedLocalSubSessionClient(
  opts: ManagedLocalSubSessionClientOptions,
) {
  const { signingKey, tenantId, actorId, agentId, productScope } = opts;
  const wm = opts.workerManagement;
  const base = parseManagedLocalJavaUrl(opts.javaUrl);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const retryMs = opts.mutationRetryDelayMs ?? 250;
  if (wm && !isManagedLocalWorkerManagementUrl(wm.publicUrl))
    ce('invalid_worker_gateway_url', 'Invalid worker gateway URL.');
  const gw = wm ? new URL(wm.publicUrl).origin : undefined;
  const secs = [signingKey, ...(opts.redactedSecrets ?? [])].filter(Boolean);
  if (wm?.managementToken) secs.push(wm.managementToken);
  const auth = { method: 'POST', signingKey, tenantId, actorId };
  const postRaw = (ep: string, data: Rec, s?: AbortSignal, key?: string) => {
    const path = `/api/agent/web-shell/v1${ep}`;
    const body = Buffer.from(JSON.stringify(data));
    const sse = ep === '/events/stream';
    const headers = {
      ...signedManagedHeaders({ ...auth, path, body, idempotencyKey: key }),
      'Content-Type': 'application/json',
      Accept: sse ? 'text/event-stream' : 'application/json',
    };
    const ms = sse ? 0 : 15_000;
    return send(new URL(path, base), { method: 'POST', headers, body }, s, ms);
  };
  async function send(u: URL, req: RequestInit, s?: AbortSignal, ms = 15_000) {
    const t = ms === 0 ? undefined : AbortSignal.timeout(ms);
    const signal = s && t ? AbortSignal.any([s, t]) : (s ?? t);
    const cfg: RequestInit = { ...req, redirect: 'error', signal };
    const res = await fetchFn(u, cfg).catch((e: unknown): never => {
      if (s?.aborted) throw e;
      const c = t?.aborted ? 'request_timeout' : 'control_plane_unreachable';
      const m = t?.aborted ? 'request timed out' : redact(errStr(e), secs);
      return ce(c, m, undefined, true);
    });
    if (res.ok) return res;
    const raw = await res.text();
    const p = tryJson(raw);
    const e = obj(p) ? (obj(p['error']) ? p['error'] : p) : {};
    const code = redact(str(e['code']) ?? `http_${res.status}`, secs);
    const m = str(e['message']) ?? (obj(p) ? str(p['error']) : '');
    const txt = redact(m || raw.trim() || `HTTP ${res.status}`, secs);
    return ce(code, txt, res.status, res.status >= 502 && res.status <= 504);
  }
  async function post(ep: string, data: Rec, s?: AbortSignal, key?: string) {
    for (let i = 0; ; i += 1) {
      try {
        const t = await (await postRaw(ep, data, s, key)).text();
        const p = t.trim() ? tryJson(t) : {};
        return obj(p) ? p : ce('invalid_response', `Invalid JSON: ${ep}`);
      } catch (e) {
        if (i || !key || !(e instanceof CE) || !e.retryable || s?.aborted)
          throw e;
        if (retryMs > 0) await delay(retryMs, undefined, { signal: s });
      }
    }
  }
  async function checkWorker(wsId: string, s?: AbortSignal) {
    if (!wsId.startsWith('pw_') || !wm || !gw) return undefined;
    const h: Record<string, string> = {
      Accept: 'application/json',
      'X-Qwen-Tenant-Id': wm.tenantId,
      'X-Qwen-Actor-Id': wm.actorId,
    };
    if (wm.managementToken) h['X-Qwen-Management-Token'] = wm.managementToken;
    const get = async (k: string) => {
      const u = new URL(`/v1/personal-workers/${k}`, gw);
      const p = tryJson(await (await send(u, { headers: h }, s)).text());
      return obj(p) && Array.isArray(p[k]) ? p[k] : fail(`Invalid ${k}`);
    };
    const reqs = Promise.all([get('workspaces'), get('nodes')]);
    const [wsList, nodes] = await reqs.catch((e: unknown): never => {
      if (s?.aborted) throw e;
      const st = e instanceof CE ? e.status : undefined;
      return ce('worker_gateway_unavailable', redact(errStr(e), secs), st);
    });
    const ws = wsList.find((e) => obj(e) && e['workspaceId'] === wsId);
    const nodeId = obj(ws) ? str(ws['nodeId']) : undefined;
    if (!nodeId) ce('worker_workspace_unavailable', 'Worker unregistered.');
    const node = nodes.find((e) => obj(e) && e['nodeId'] === nodeId);
    if (!obj(node)) ce('worker_node_offline', `Node "${nodeId}" not found.`);
    const st = str(node['status']);
    const oSt = str(node['onlineState']);
    const up = (node['online'] ?? oSt === 'ONLINE') === true;
    const name = str(node['displayName']);
    let why = '';
    if (st?.toUpperCase() !== 'ACTIVE') why = `status ${st ?? 'unknown'}`;
    else if (node['draining'] === true) why = 'draining';
    else if (!up || oSt === 'OFFLINE') why = 'offline';
    if (why) ce('worker_node_offline', `Worker ${name ?? nodeId} is ${why}.`);
    return { nodeId, nodeDisplayName: name };
  }
  async function* streamEvents(sid: string, seq: number, s?: AbortSignal) {
    const q = { sessionId: sid, afterSequence: seq };
    const res = await postRaw('/events/stream', q, s);
    if (!res.body) return;
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      if (buf.length > 1_048_576)
        ce('stream_buffer_overflow', 'SSE overflow.', undefined, true);
      const parts = buf.split(/\r?\n\r?\n/);
      buf = parts.pop() ?? '';
      for (const ev of parts.map(parseSse)) if (ev) yield ev;
    }
    const tail = parseSse(buf + dec.decode());
    if (tail) yield tail;
  }
  const active = new Map<string, { sessionId: string; turnId: string }>();
  return {
    available: true as const,
    agentId,
    active,
    reconnectDelaysMs: opts.reconnectDelaysMs ?? [500, 1500, 3000, 5000],
    createAttemptToken: opts.createAttemptToken ?? randomUUID,
    gen: (w: string) =>
      deriveManagedWorkspaceGeneration(productScope, tenantId, w),
    post,
    checkPersonalWorkerAvailability: checkWorker,
    streamEvents,
    hasActiveTask: (id: string) => active.has(id),
    async cancelTask(id: string, sig?: AbortSignal) {
      const e = active.get(id);
      if (!e) return false;
      const k = buildManagedIdempotencyKey('x', e.sessionId, e.turnId);
      const body = { requestId: randomUUID(), ...e, idempotencyKey: k };
      await post('/turns/cancel', body, sig, k);
      return true;
    },
  };
}
type Client = ReturnType<typeof createManagedLocalSubSessionClient>;
export type { Client as ManagedLocalSubSessionClient };
export type ManagedLocalSubSessionBridge =
  | Client
  | { readonly available: false; readonly reason: string };
export function createManagedLocalSubSessionCoordinatorFromWebOptions(
  web?: ManagedLocalWebOptions,
): ManagedLocalSubSessionBridge | undefined {
  if (!web) return undefined;
  const off = (reason: string) => ({ available: false as const, reason });
  if (web.managedOnly) return off('Disabled in --managed-only / --team.');
  if (!web.signingKey || !web.tenantId || !web.actorId)
    return off('Missing Managed credentials.');
  const op = web.workerManagement?.java?.operatorToken ?? '';
  const ht = web.localOps?.harnessToken ?? '';
  const redactedSecrets = [op, ht, ...(web.localOps?.redactedSecrets ?? [])];
  return createManagedLocalSubSessionClient({ ...web, redactedSecrets });
}
const rank = (m?: string, plan = false) =>
  plan && m === 'plan' ? 0 : m && m in RANK ? RANK[m as Mode] : undefined;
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
async function observeTurn(c: Client, t: Turn, sig: AbortSignal, rec?: Report) {
  const { post, streamEvents, reconnectDelaysMs: delays } = c;
  const { sessionId: sid, turnId } = t;
  let retry = 0;
  let resyncs = 0;
  const pending = new Set<string>();
  const end = (k: Term | 'lost-contact' | 'shutdown', err?: string) => {
    const lost = k === 'lost-contact' || k === 'shutdown';
    if (!lost) pending.clear();
    if (!lost) rec?.waiting(false);
    const status = lost ? ('interrupted' as const) : k;
    const sr = k === 'completed' ? 'end_turn' : k === 'failed' ? 'error' : k;
    const f = `${t.out ? `${t.out}\n\n` : ''}[turn error] ${err ?? 'Turn failed.'}`;
    const result = k === 'failed' ? f : t.out;
    return { status, result, stopReason: sr, lostContact: lost };
  };
  const setOut = (tx: Rec) => {
    t.out = (extractAssistantTextForTurn(tx, turnId) || t.out).slice(0, 16_000);
  };
  const resync = async () => {
    const q = { sessionId: sid };
    const [s, tx, act] = await Promise.all([
      post('/sessions/get', q, sig),
      post('/transcript/query', { ...q, limit: 100 }, sig),
      post('/actions/query', { ...q, limit: 50 }, sig).catch(() => ({}) as Rec),
    ]);
    const seqs = [tx['coveredSequence'], tx['lastSequence'], s['lastSequence']];
    t.seq = Math.max(t.seq, ...seqs.map((n) => num(n) ?? 0));
    setOut(tx);
    pending.clear();
    for (const x of arr(act['data'] ?? act['actions'])) {
      if (!obj(x) || x['state'] !== 'requested') continue;
      const id = pick(x, 'actionId', 'id');
      if (id && (str(x['turnId']) ?? turnId) === turnId) pending.add(id);
    }
    rec?.waiting(pending.size > 0);
    const term = findTerminalTurnOutcomeInTranscript(tx, turnId);
    if (term) return end(term.status, term.error);
    const a = obj(s['activeTurn']) ? s['activeTurn'] : undefined;
    const st = a?.['turnId'] === turnId ? str(a['status'])?.toLowerCase() : '';
    if (st === 'completed' || st === 'cancelled' || st === 'failed')
      return end(st, str(a!['errorCode']));
    return undefined;
  };
  while (!sig.aborted) {
    let needResync = false;
    let errored = false;
    try {
      for await (const ev of streamEvents(sid, t.seq, sig)) {
        if (ev.type === 'resync_required') {
          needResync = true;
          break;
        }
        if (ev.sequenceId !== undefined) t.seq = Math.max(t.seq, ev.sequenceId);
        retry = 0;
        rec?.tracking?.(undefined);
        if (ev.turnId && ev.turnId !== turnId) continue;
        if (ev.type === 'item.output_text.delta') {
          const d = ev.data['text'] ?? ev.data['delta'];
          if (typeof d === 'string' && d && t.out.length < 16_000)
            t.out = (t.out + d).slice(0, 16_000);
        } else if (ev.type === 'action.updated') {
          const id = pick(ev.data, 'actionId', 'id');
          const st = str(ev.data['state']);
          if (id && st === 'requested') pending.add(id);
          else if (id && st) pending.delete(id);
          if (id && st) rec?.waiting(pending.size > 0);
        } else if (ev.type === 'turn.completed') {
          const q = { sessionId: sid, limit: 100 };
          setOut(await post('/transcript/query', q, sig).catch(() => ({})));
          return end('completed');
        } else if (ev.type === 'turn.cancelled') return end('cancelled');
        else if (ev.type === 'turn.failed')
          return end('failed', pick(ev.data, 'message', 'code', 'error'));
      }
    } catch {
      errored = true;
    }
    if (sig.aborted) break;
    if (needResync && ++resyncs > 8) return end('lost-contact');
    try {
      const hit = await resync();
      if (hit) return hit;
      if (needResync) {
        rec?.tracking?.(undefined);
        continue;
      }
    } catch {
      errored = true;
    }
    if (sig.aborted) break;
    if (retry >= delays.length) return end('lost-contact');
    if (errored || retry > 0) rec?.tracking?.('lost-contact');
    const ms = delays[retry++] ?? 500;
    if (ms > 0) await delay(ms, 0, { signal: sig }).catch(noop);
  }
  return end('shutdown');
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
  notifySentCompletion: boolean;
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
    const id = str(r['workspaceId']) ?? fail(`Workspace "${wsId}" not found.`);
    const st = str(r['state']);
    if (st && st.toUpperCase() !== 'ACTIVE') fail(`Workspace "${wsId}" ${st}.`);
    const can = r['canCreateSession'] ?? r['canCreateSessions'];
    if (create && can === false) fail('No new sessions.');
    await c.checkPersonalWorkerAvailability(wsId, sig);
    return str(r['displayName']) ?? id;
  };
  const negotiate = async (c: Client, wsId: string, m: string) => {
    const q = { agentId: c.agentId, workspaceId: wsId };
    const r = await c.post('/session-options/query', q, sig);
    const raw = arr(r['availableApprovalModes']);
    const ms = raw.filter((x): x is string => typeof x === 'string');
    const dm = str(r['approvalMode']);
    const res = resolveManagedDelegatedApprovalMode(m, dm, ms);
    return res.ok ? res.approvalMode : fail(res.reason);
  };
  const followUp = async (c: Client, wsId: string, sid: string, m: string) => {
    const ex = await c.post('/sessions/get', { sessionId: sid }, sig);
    if (!str(ex['sessionId'])) fail(`Managed session "${sid}" not found.`);
    const w = (obj(ex['workspace']) ? ex['workspace'] : ex)['workspaceId'];
    if (str(w) !== wsId) fail(`Session "${sid}" does not belong to "${wsId}".`);
    if (/^(archived|closed|deleted)$/i.test(str(ex['status']) ?? ''))
      fail(`Session ${ex['status']}.`);
    const a = await c.post('/session-approval/query', { sessionId: sid }, sig);
    const em = str(a['approvalMode']) ?? str(ex['approvalMode']);
    if (!isManagedFollowUpApprovalAllowed(m, em)) fail(`Exceeds caller mode.`);
    return num(ex['lastSequence']) ?? 0;
  };
  async function resolve(callerId: string, wsArg: string, daemon?: string) {
    const wsId = parseTarget(wsArg, daemon);
    const c = host.checkCaller(callerId);
    await host.assertMayDelegate(c.bridge, c.caller);
    const client = getClient();
    const wsName = await preflight(client, wsId, true);
    const { mode } = await host.readApprovalMode(c.bridge, callerId);
    const am = mode ? await negotiate(client, wsId, mode) : undefined;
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
    const want = person || !!info.notifyOnCompletion;
    const notify = sent && (want || host.notifySentCompletion);
    if (notify && !appr.canAcceptBackgroundNotifications) fail('No notify.');
    const gen = client.gen(wsId);
    if (!person && info.workspaceGeneration !== gen) fail('Target changed.');
    const wsName = await preflight(client, wsId, !followId);
    const mode = followId ? undefined : await negotiate(client, wsId, m);
    const seq = followId ? await followUp(client, wsId, followId, m) : 0;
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
    const tok = client.createAttemptToken();
    const idem = buildManagedIdempotencyKey(k, hWs, callerId, tok);
    let state: Turn;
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
      const sId = str(raw['sessionId']) ?? followId ?? fail('No sessionId.');
      const tId = str(raw['turnId']) ?? fail('No turnId.');
      state = { sessionId: sId, turnId: tId, seq, out: '' };
    } catch (e) {
      freeAll();
      throw e;
    }
    const rec = freeListed ? r : undefined;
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
    rec?.started(task, person ? sentMessageRecord(task, prompt) : undefined);
    client.active.set(taskId, state);
    const settled = observeTurn(client, state, sig, rec)
      .then(async (o) => {
        client.active.delete(taskId);
        rec?.settled(o.status, o.result || undefined, o.lostContact);
        if (notify && !sig.aborted) {
          const pair = buildSentCompletionPair({
            sessionId: sid,
            label,
            result: o.result,
            stopReason: o.stopReason,
            workspaceCwd: cwd,
            taskId,
            personMessage: person ? prompt : undefined,
            managed: meta,
            redactTitle: !person && !explicitName,
          });
          rec?.pendingNotification?.(pair.persisted);
          try {
            const ok = c.assertCallerCurrent;
            await host.deliverCompletion(c.bridge, callerId, pair.live, ok);
            rec?.notificationDelivered?.(pair.live);
          } catch (e) {
            host.logWarning?.(`managed ${taskId} notify: ${errStr(e)}`);
          }
        }
        return o;
      })
      .finally(() => {
        client.active.delete(taskId);
        freeAll();
      });
    host.trackBackgroundWork(settled.then(noop, noop));
    const baseRes = { sessionId: sid, taskId, ...meta };
    if (sent) return baseRes;
    const ac = new AbortController();
    try {
      const waitOpts = { signal: AbortSignal.any([sig, ac.signal]) };
      const wait = delay(host.firstTurnTimeoutMs, 'timeout' as const, waitOpts);
      const o = await Promise.race([settled, wait]);
      const result = o === 'timeout' ? state.out : o.result;
      const stopReason = o === 'timeout' ? 'timeout' : o.stopReason;
      return { ...baseRes, stopReason, ...(result ? { result } : {}) };
    } catch (e) {
      if (sig.aborted) fail('Daemon stopped waiting for managed.');
      throw e;
    } finally {
      ac.abort();
      freeLaunch();
    }
  }
  return { resolve, run };
}
