/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { signedManagedHeaders } from './managed-local-signed-headers.js';
import {
  parseManagedLocalJavaUrl,
  type ManagedLocalWebOptions,
} from './managed-local-web.js';
import { isManagedLocalWorkerManagementUrl } from './managed-local-worker-management.js';

type Rec = Record<string, unknown>;
export const isRecord = (v: unknown): v is Rec =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
export const readString = (x: unknown) =>
  (typeof x === 'string' && x.trim()) || undefined;
export const readNumber = (x: unknown) =>
  Number.isFinite(x) ? (x as number) : undefined;
export const pickString = (r: Rec, ...k: string[]) =>
  k.map((x) => readString(r[x])).find(Boolean);
const sha = (ps: readonly string[]) =>
  createHash('sha256').update(ps.join('\0')).digest('hex').slice(0, 32);
export const errorText = (e: unknown) =>
  e instanceof Error ? e.message : String(e);

const tryJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return;
  }
};
export type ManagedLocalSubSessionClientOptions = Pick<
  ManagedLocalWebOptions,
  'javaUrl' | 'signingKey' | 'tenantId' | 'actorId' | 'agentId' | 'productScope'
> & {
  workerManagement?: Pick<
    NonNullable<ManagedLocalWebOptions['workerManagement']>,
    'publicUrl' | 'managementToken' | 'tenantId' | 'actorId' | 'isAlive'
  >;
  redactedSecrets?: readonly string[];
  fetch?: typeof globalThis.fetch;
  mutationRetryDelayMs?: number;
  reconnectDelaysMs?: readonly number[];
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
  const tag = isRecord(p) ? pickString(p, 'code', 'type')?.toLowerCase() : '';
  if (
    ev === 'agent.session.resync_required' ||
    tag === 'agent.session.resync_required'
  )
    return { type: 'resync_required', data: {} as Rec };
  const type = isRecord(p) ? readString(p['type']) : undefined;
  if (!type || !isRecord(p)) return undefined;
  const d = isRecord(p['data']) ? p['data'] : {};
  const seq = readNumber(p['sequence']) ?? readNumber(p['sequenceId']);
  return { sequenceId: seq, turnId: readString(p['turnId']), type, data: d };
}
export function extractAssistantTextForTurn(tx: Rec, turnId: string) {
  const latest = asList(tx['items'])
    .filter(isRecord)
    .filter(
      (i) =>
        i['turnId'] === turnId &&
        i['role'] === 'assistant' &&
        (!i['type'] || i['type'] === 'message'),
    )
    .sort(
      (a, b) =>
        (readNumber(a['lastSequence']) ?? 0) -
        (readNumber(b['lastSequence']) ?? 0),
    )
    .at(-1);
  return asList(latest?.['content'])
    .filter(isRecord)
    .filter((p) => p['type'] === 'output_text' && typeof p['text'] === 'string')
    .sort(
      (a, b) =>
        (readNumber(a['lastSequence']) ?? 0) -
        (readNumber(b['lastSequence']) ?? 0),
    )
    .map((p) => p['text'])
    .join('\n');
}
export function turnFailure(data: Rec) {
  const message = pickString(data, 'message', 'error');
  const code = readString(data['code']);
  return code && message
    ? `${code}: ${message}`
    : (message ?? code ?? 'Turn failed.');
}
export function findTerminalTurnOutcomeInTranscript(tx: Rec, turnId: string) {
  for (const e of asList(tx['events']).slice().reverse()) {
    if (!isRecord(e) || e['turnId'] !== turnId) continue;
    if (e['type'] === 'turn.completed') return { status: 'completed' as const };
    if (e['type'] === 'turn.cancelled') return { status: 'cancelled' as const };
    if (e['type'] === 'turn.failed') {
      const d = isRecord(e['data']) ? e['data'] : {};
      const error = turnFailure(d);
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
  const redact = (value: string) =>
    secs.reduce((text, secret) => text.split(secret).join('[redacted]'), value);
  const diagnostic = (value: string) => {
    const text = redact(value);
    return text.length > 400 ? `${text.slice(0, 400)}...` : text;
  };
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
    const transportError = (e: unknown): never => {
      if (s?.aborted) throw e;
      const c = t?.aborted ? 'request_timeout' : 'control_plane_unreachable';
      const m = t?.aborted ? 'request timed out' : diagnostic(errorText(e));
      return ce(c, m, t?.aborted ? 504 : 503, true);
    };
    const res = await fetchFn(u, cfg).catch(transportError);
    const text = () => res.text().catch(transportError);
    if (res.ok) return { body: res.body, text };
    const raw = await text();
    const p = tryJson(raw);
    const e = isRecord(p) ? (isRecord(p['error']) ? p['error'] : p) : {};
    const code = diagnostic(readString(e['code']) ?? `http_${res.status}`);
    const m =
      readString(e['message']) ?? (isRecord(p) ? readString(p['error']) : '');
    const txt = diagnostic(m || raw.trim() || `HTTP ${res.status}`);
    return ce(code, txt, res.status, res.status >= 502 && res.status <= 504);
  }
  async function post(ep: string, data: Rec, s?: AbortSignal, key?: string) {
    for (let i = 0; ; i += 1) {
      try {
        const t = await (await postRaw(ep, data, s, key)).text();
        const p = t.trim() ? tryJson(t) : {};
        return isRecord(p) ? p : ce('invalid_response', `Invalid JSON: ${ep}`);
      } catch (e) {
        if (i || !key || !(e instanceof CE) || !e.retryable || s?.aborted)
          throw e;
        if (retryMs > 0) await delay(retryMs, undefined, { signal: s });
      }
    }
  }
  async function checkWorker(wsId: string, s?: AbortSignal) {
    if (!wsId.startsWith('pw_') || !wm || !gw) return undefined;
    if (wm.isAlive && !wm.isAlive()) {
      ce(
        'worker_gateway_unavailable',
        'Bundled Worker Gateway is not running.',
        503,
      );
    }
    const h: Record<string, string> = {
      Accept: 'application/json',
      'X-Qwen-Tenant-Id': wm.tenantId,
      'X-Qwen-Actor-Id': wm.actorId,
    };
    if (wm.managementToken) h['X-Qwen-Management-Token'] = wm.managementToken;
    const get = async (k: string) => {
      const u = new URL(`/v1/personal-workers/${k}`, gw);
      const p = tryJson(await (await send(u, { headers: h }, s)).text());
      if (!isRecord(p) || !Array.isArray(p[k])) throw new Error(`Invalid ${k}`);
      return p[k];
    };
    const reqs = Promise.all([get('workspaces'), get('nodes')]);
    const [wsList, nodes] = await reqs.catch((e: unknown): never => {
      if (s?.aborted) throw e;
      if (e instanceof CE && e.code === 'request_timeout') throw e;
      return ce('worker_gateway_unavailable', diagnostic(errorText(e)), 503);
    });
    const ws = wsList.find((e) => isRecord(e) && e['workspaceId'] === wsId);
    const nodeId = isRecord(ws) ? readString(ws['nodeId']) : undefined;
    if (!nodeId)
      ce('worker_workspace_unavailable', 'Worker unregistered.', 409);
    const node = nodes.find((e) => isRecord(e) && e['nodeId'] === nodeId);
    if (!isRecord(node))
      ce('worker_node_offline', `Node "${nodeId}" not found.`, 409);
    const st = readString(node['status']);
    const oSt = readString(node['onlineState']);
    const up = (node['online'] ?? oSt === 'ONLINE') === true;
    const name = readString(node['displayName']);
    let why = '';
    if (st?.toUpperCase() !== 'ACTIVE') why = `status ${st ?? 'unknown'}`;
    else if (node['draining'] === true) why = 'draining';
    else if (!up || oSt === 'OFFLINE') why = 'offline';
    if (why)
      ce('worker_node_offline', `Worker ${name ?? nodeId} is ${why}.`, 409);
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
    redact,
    agentId,
    active,
    reconnectDelaysMs: opts.reconnectDelaysMs ?? [500, 1500, 3000, 5000],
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
