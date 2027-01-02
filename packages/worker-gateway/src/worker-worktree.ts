/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { newRequestId } from './crypto-utils.js';
import { GatewayError, isGatewayError } from './errors.js';
import {
  clampWorkerErrorStatus,
  isValidWorkerSuccessStatus,
} from './http-utils.js';
import type { JavaWorkspaceRegistrationClient } from './java-workspace-client.js';
import { hasControlChars, isValidCanonicalHostPath } from './path-mapping.js';
import type { RelayCoordinator } from './relay-coordinator.js';
import type { GatewayStore } from './store.js';
import type { PersonalWorkspaceRecord, WorkerNodeRecord } from './types.js';
import type { WorkerService } from './worker-service.js';

type Obj = Record<string, unknown>;
type Blk = { code: string; overridable: boolean; message: string };
type Ctx = {
  service: WorkerService;
  store: GatewayStore;
  relay: RelayCoordinator;
  java?: JavaWorkspaceRegistrationClient;
  timeout: number;
  online: (t: string, a: string, n: string) => WorkerNodeRecord;
};
export type WorktreeReq = {
  tenantId: string;
  actorId: string;
  workspaceId: string;
  body: Obj;
  rev?: string | null;
};

const CAP = 'workspace/worktree/1';
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const CNTS = ['dirtyCount', 'untrackedCount', 'unpushedCount', 'ignoredCount'];
const ZERO = {
  dirtyCount: 0,
  untrackedCount: 0,
  unpushedCount: 0,
  ignoredCount: 0,
  scanComplete: false,
};
const L_BLK = {
  code: 'worktree_active_lease',
  overridable: false,
  message: 'Active lease.',
};
const locksMap = new WeakMap<WorkerService, Set<string>>();

function fail(s: number, c: string, m?: string, d?: Obj): never {
  throw new GatewayError(s, c, m ?? c.replaceAll('_', ' '), d);
}
function bad(): never {
  fail(502, 'personal_worker_invalid_response');
}
const asO = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const isB = (v: unknown): v is boolean => typeof v === 'boolean';
const isS = (v: unknown, n: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= n && !hasControlChars(v);
const isT = (v: unknown, n: number, nd = false) =>
  isS(v, n) && v.trim().length > 0 && (!nd || !v.startsWith('-'));
const isCnt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isHost = (v: unknown): v is string =>
  typeof v === 'string' && isValidCanonicalHostPath(v);
const optC = (v: unknown) => (isS(v, 64) && CODE.test(v) ? v : undefined);
const list = (v: unknown, n: number, l: number) =>
  Array.isArray(v) ? v.filter((x): x is string => isS(x, l)).slice(0, n) : [];
const pick = (b: Obj, ks: string) =>
  Object.fromEntries(ks.split(' ').map((k) => [k, b[k]]));
const bools = (b: Obj, ks: string) => ks.split(' ').every((k) => isB(b[k]));
const snap = (w: PersonalWorkspaceRecord) =>
  `${w.actorId}\0${w.nodeId}\0${w.canonicalRoot}\0${w.markerId}\0${w.registrationRevision}`;

const OP_SPEC: Record<string, Record<string, (v: unknown) => boolean>> = {
  inspect: {},
  preflightRemove: {},
  remove: {
    force: isB,
    deleteBranch: isB,
    forceDeleteBranch: isB,
    expectedBranch: (v) => isT(v, 256, true),
  },
  create: {
    branchName: (v) => isT(v, 256, true),
    baseRef: (v) => isT(v, 256, true),
    displayName: (v) => isT(v, 128),
    parentPath: (v) => isT(v, 1024),
    idempotencyKey: (v) => isT(v, 128),
    existingBranch: isB,
    isolationClass: (v) => v === 'session' || v === 'workspace',
  },
};

function parseJson(raw: string | undefined, strict: boolean): Obj {
  try {
    const o = raw?.trim() ? asO(JSON.parse(raw)) : null;
    if (o) return o;
  } catch {
    return strict ? bad() : {};
  }
  return strict ? bad() : {};
}
function parseBlockers(raw: unknown, strict: boolean): Blk[] {
  if (!Array.isArray(raw) || (strict && raw.length > 32))
    return strict ? bad() : [];
  const out: Blk[] = [];
  for (const x of raw) {
    const o = asO(x);
    const c = optC(o?.['code']);
    const m = o && isS(o['message'], 512) ? o['message'] : '';
    if (c && isB(o?.['overridable']) && m)
      out.push({ code: c, overridable: o['overridable'], message: m });
    else if (strict) bad();
    if (!strict && out.length >= 32) break;
  }
  return out;
}
function parsePre(b: Obj) {
  const bks = 'isLinkedWorktree canRemove forceOverridable';
  const okBr = b['branch'] === null || isS(b['branch'], 256);
  if (!bools(b, bks) || !isHost(b['canonicalRoot']) || !okBr) bad();
  if (!CNTS.every((k) => isCnt(b[k]))) bad();
  const blockers = parseBlockers(b['blockers'], true);
  const ks = `${bks} canonicalRoot branch ${CNTS.join(' ')}`;
  const out: Obj = { ...pick(b, ks), blockers };
  if (isB(b['scanComplete'])) out['scanComplete'] = b['scanComplete'];
  if (b['alreadyRemoved'] === true) out['alreadyRemoved'] = true;
  if (b['supportsExpectedBranch'] === true)
    out['supportsExpectedBranch'] = true;
  const lk = b['isLinkedWorktree'] as boolean;
  const rm = b['canRemove'] as boolean;
  const ov = b['forceOverridable'] as boolean;
  return { out, blockers, lk, rm, ov };
}
function errDetails(b: Obj): Obj | undefined {
  const d: Obj = {};
  const bs = parseBlockers(b['blockers'], false);
  if (bs.length) d['blockers'] = bs;
  if (Array.isArray(b['suggestedParents']))
    d['suggestedParents'] = list(b['suggestedParents'], 64, 1024);
  if (isS(b['parentDir'], 1024)) d['parentDir'] = b['parentDir'];
  if (isS(b['hint'], 1200)) d['hint'] = b['hint'];
  if (isB(b['scanComplete'])) d['scanComplete'] = b['scanComplete'];
  for (const k of CNTS) if (isCnt(b[k])) d[k] = b[k];
  return Object.keys(d).length ? d : undefined;
}

export async function executeWorkspaceWorktree(
  ctx: Ctx,
  r0: WorktreeReq,
): Promise<Obj> {
  const { tenantId, actorId, workspaceId: wid, body: raw, rev = null } = r0;
  const op = typeof raw['operation'] === 'string' ? raw['operation'] : '';
  const spec = Object.hasOwn(OP_SPEC, op) ? OP_SPEC[op] : undefined;
  // Keyed through hasOwn for the same reason as the operation lookup above:
  // `__proto__`/`constructor` arrive as ordinary JSON keys and must be rejected
  // as unknown rather than read off the prototype.
  const badK = Object.keys(raw).some((k) => {
    if (k === 'operation') return false;
    if (!spec || !Object.hasOwn(spec, k)) return true;
    return !spec[k]!(raw[k]);
  });
  if (!spec || (op === 'create' && !('branchName' in raw)) || badK)
    fail(400, 'invalid_operation');

  const deleteBranch = raw['deleteBranch'] === true;
  const expectedBranch = raw['expectedBranch'];
  if (deleteBranch !== (expectedBranch !== undefined))
    fail(400, 'invalid_operation');

  const own = (id: string) =>
    ctx.service.requireOwnedWorkspace(tenantId, actorId, id);
  const hasLease = () => ctx.store.hasRunningLeaseForWorkspace(tenantId, wid);
  const load = () => {
    const ws = own(wid);
    const node = ctx.online(tenantId, actorId, ws.nodeId);
    if (!node.capabilities.includes(CAP) || !ws.markerId)
      fail(501, 'worktree_unsupported');
    const key = snap(ws);
    const { canonicalRoot: path, markerId: mid, nodeId } = ws;
    const h1 = { kind: 'WORKSPACE_WORKTREE' as const, method: 'POST' };
    const headers = { 'content-type': 'application/json' };
    // The worker spends up to 45s inside fixed git commands; the relay must
    // outlive that budget or every slow create loses its reply and the caller
    // never learns whether the worktree was made.
    const timeoutMs = Math.max(ctx.timeout, 55_000);
    const h2 = { path: '/workspace-worktree', headers, timeoutMs };
    const send = (b: Obj) => {
      const req = { ...h1, ...h2, body: JSON.stringify(b) };
      return ctx.relay.send(tenantId, nodeId, req);
    };
    const same = () => {
      const c = own(wid);
      const n = ctx.online(tenantId, actorId, c.nodeId);
      const eq = n.tokenGeneration === node.tokenGeneration && snap(c) === key;
      if (!n.capabilities.includes(CAP) || !eq) fail(409, 'workspace_changed');
    };
    const call = async (op2: string, extra?: Obj) => {
      const r = await send({ operation: op2, path, markerId: mid, ...extra });
      if (isValidWorkerSuccessStatus(r.status)) return parseJson(r.body, true);
      const p = parseJson(r.body, false);
      const c =
        optC(p['code']) ?? optC(r.errorCode) ?? 'worktree_operation_failed';
      const m = isS(p['error'], 512) ? p['error'] : undefined;
      fail(clampWorkerErrorStatus(r.status, 502), c, m, errDetails(p));
    };
    return { ws, key, path, nodeId, send, same, call };
  };

  if (op === 'inspect') {
    const { same, call } = load();
    const b = await call('inspect');
    same();
    const { mainRepoRoot: mr, defaultTargetParent: dp, currentBranch: cb } = b;
    const okB = bools(b, 'isGitRepo isLinkedWorktree canCreate');
    if (!okB || (mr !== null && !isHost(mr)) || (dp !== null && !isHost(dp)))
      bad();
    if (cb !== null && !isS(cb, 256)) bad();
    const ks =
      'isGitRepo isLinkedWorktree mainRepoRoot currentBranch defaultTargetParent canCreate';
    const out = pick(b, ks);
    out['branches'] = list(b['branches'], 256, 256);
    out['suggestedParents'] = list(b['suggestedParents'], 64, 1024);
    if (optC(b['createBlocker'])) out['createBlocker'] = b['createBlocker'];
    if (isS(b['parentDir'], 1024)) out['parentDir'] = b['parentDir'];
    if (isS(b['hint'], 1200)) out['hint'] = b['hint'];
    return out;
  }

  if (op === 'preflightRemove') {
    const { ws, path, same, call } = load();
    if (hasLease()) {
      const isLinkedWorktree = Boolean(ws.sourceWorkspaceId);
      const h = { isLinkedWorktree, canonicalRoot: path, branch: null };
      const f = { canRemove: false, forceOverridable: false };
      return { ...h, ...f, blockers: [L_BLK], ...ZERO };
    }
    const pre = parsePre(await call('preflightRemove'));
    same();
    return pre.out;
  }
  if (op === 'create') {
    const { ws, path: wsPath, nodeId, send, same, call } = load();
    const req: Obj = { branchName: raw['branchName'] };
    for (const k of ['baseRef', 'existingBranch', 'parentPath'])
      if (raw[k]) req[k] = raw[k];
    const b = await call('create', req);
    const { canonicalPath: p, markerId: m, branch: br } = b;
    const { baseCommit: sha, mainRepoRoot: mn } = b;
    if (!isHost(p) || !isS(m, 128) || !isS(br, 256) || !isHost(mn)) bad();
    if (typeof sha !== 'string' || !HEX.test(sha) || p === wsPath) bad();
    const registration = () =>
      ctx.store.findWorkspaceByCanonicalRoot(tenantId, actorId, nodeId, p);
    if (registration() || br !== raw['branchName']) bad();
    let bindingStarted = false;
    try {
      same();
      const dn = (raw['displayName'] as string | undefined)?.trim();
      const displayName = dn || `${ws.displayName} (${br})`;
      type Iso = 'session' | 'workspace';
      const isolationClass = (raw['isolationClass'] ?? 'session') as Iso;
      const idempotencyKey = raw['idempotencyKey'] as string | undefined;
      const a = { tenantId, actorId, nodeId, path: p, displayName };
      const workspace = await ctx.service.registerWorkspace({
        ...a,
        isolationClass,
        idempotencyKey,
        worktree: {
          sourceWorkspaceId: wid,
          markerId: m,
          onBindingStart: () => {
            bindingStarted = true;
          },
        },
      });
      if (workspace.workspaceId === wid) bad();
      return { workspace, branch: br, baseCommit: sha, sourceWorkspaceId: wid };
    } catch (e) {
      const current = registration();
      if (bindingStarted || current) {
        const confirmed =
          current?.markerId === m &&
          isGatewayError(e) &&
          e.code === 'capability_sync_failed';
        const details = confirmed
          ? { workspaceBound: true }
          : { compensation: 'retained', canonicalRoot: p };
        if (isGatewayError(e))
          fail(e.status, e.code, e.message, { ...e.details, ...details });
        fail(502, 'worktree_registration_failed', undefined, details);
      }
      if (isGatewayError(e) && e.code === 'workspace_changed') throw e;
      const del = raw['existingBranch'] !== true;
      const msg = {
        operation: del ? 'removeWithBranch' : 'remove',
        path: p,
        markerId: m,
        force: false,
        deleteBranch: del,
        forceDeleteBranch: false,
        expectedBranch: del ? br : undefined,
        sourceMainRepoRoot: mn,
      };
      const r = await send(msg).catch((ce) => ({
        status: 0,
        errorCode: isGatewayError(ce) ? ce.code : undefined,
      }));
      const result = parseJson('body' in r ? r.body : undefined, false);
      const cleaned =
        isValidWorkerSuccessStatus(r.status) &&
        result['ok'] === true &&
        result['worktreeRemoved'] === true &&
        !result['alreadyRemoved'] &&
        result['branchDeleted'] === del;
      const ec =
        optC(r.errorCode) ??
        optC(result['branchDeleteReason']) ??
        'compensation_remove_failed';
      const comp: Obj = cleaned
        ? { compensation: 'cleaned' }
        : {
            compensation: 'failed',
            compensationErrorCode: ec,
            canonicalRoot: p,
          };
      if (isGatewayError(e))
        fail(e.status, e.code, e.message, { ...e.details, ...comp });
      fail(502, 'worktree_registration_failed', undefined, comp);
    }
  }
  const locks = locksMap.get(ctx.service) ?? new Set<string>();
  locksMap.set(ctx.service, locks);
  let workspaceUnbound = false;
  const lockKey = `${tenantId}\0${wid}`;
  if (locks.has(lockKey)) fail(409, 'worktree_operation_in_progress');
  locks.add(lockKey);
  try {
    const { ws, key, nodeId, same, call } = load();
    if (rev !== null && rev !== String(ws.registrationRevision))
      fail(409, 'workspace_changed');
    if (hasLease()) fail(409, 'worktree_active_lease');
    const pre = parsePre(await call('preflightRemove'));
    same();
    const force = raw['force'] === true;
    const hard = !pre.lk || (!pre.rm && !pre.ov);
    const fb0 = !force ? pre.blockers[0] : undefined;
    const hit = pre.blockers.find((x) => !x.overridable) ?? (hard ? null : fb0);
    if (hit !== undefined || (!pre.rm && !force)) {
      const fb = pre.lk ? 'worktree_remove_blocked' : 'worktree_not_linked';
      const det = pick(pre.out, `blockers scanComplete ${CNTS.join(' ')}`);
      fail(409, hit?.code ?? fb, hit?.message, det);
    }
    if (deleteBranch) {
      if (!pre.out['supportsExpectedBranch'])
        fail(501, 'worktree_branch_delete_unsupported');
      if (!pre.out['alreadyRemoved'] && pre.out['branch'] !== expectedBranch)
        fail(409, 'worktree_branch_changed');
    }
    const j1 = { tenantId, workspaceId: wid, ownerActorId: actorId };
    const j2 = { operation: 'remove' as const, requestId: newRequestId() };
    if (ctx.java?.manageExternalWorkspace) {
      await ctx.java.manageExternalWorkspace({ ...j1, ...j2 });
      workspaceUnbound = true;
    }
    if (hasLease()) fail(409, 'worktree_active_lease');
    same();
    const sId = ws.sourceWorkspaceId;
    const src = sId ? ctx.store.findWorkspaceById(tenantId, sId) : null;
    const srcOpt =
      src?.nodeId === nodeId ? { sourceMainRepoRoot: src.canonicalRoot } : {};
    const forceDeleteBranch = raw['forceDeleteBranch'] === true;
    const rmb = {
      force,
      deleteBranch,
      expectedBranch,
      forceDeleteBranch,
      ...srcOpt,
    };
    // A reconnect may select an older Worker that silently strips unknown fields.
    const rm = await call(deleteBranch ? 'removeWithBranch' : 'remove', rmb);
    const bd = rm['branchDeleted'];
    const absent = rm['alreadyRemoved'] === true;
    if (
      rm['ok'] !== true ||
      !isB(bd) ||
      (absent ? bd : rm['worktreeRemoved'] !== true)
    )
      bad();
    ctx.store.runInTransaction(() => {
      const c = ctx.store.findWorkspaceById(tenantId, wid);
      if (c && snap(c) === key) ctx.store.removeWorkspace(c);
    });
    const outcome = absent
      ? { alreadyRemoved: true }
      : { worktreeRemoved: true };
    const out: Obj = { ok: true, ...outcome, branchDeleted: bd };
    if (optC(rm['branchDeleteReason']))
      out['branchDeleteReason'] = rm['branchDeleteReason'];
    return out;
  } catch (error) {
    if (!workspaceUnbound) throw error;
    if (isGatewayError(error)) {
      fail(error.status, error.code, error.message, {
        ...error.details,
        workspaceUnbound,
      });
    }
    fail(502, 'worktree_remove_failed', undefined, { workspaceUnbound });
  } finally {
    locks.delete(lockKey);
  }
}
