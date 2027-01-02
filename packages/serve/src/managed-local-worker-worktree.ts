/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Response as ExpressResponse } from 'express';
import { z } from 'zod';

type Obj = Record<string, unknown>;
type StrMap = Record<string, string>;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const HEX = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const asO = (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null;
const okS = (v: unknown, n: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= n && !/\p{Cc}/u.test(v);
const str = (n: number) => z.string().refine((s) => okS(s, n));
const t = (n: number, nd = false) =>
  str(n).refine((s) => s.trim().length > 0 && (!nd || !s.startsWith('-')));
const host = str(4096).regex(/^(?:\/|[A-Za-z]:[\\/])/);
const code = z.string().regex(CODE);
const cnt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const b = z.boolean();
const oB = b.optional();
const blk = z.object({ code, overridable: b, message: str(512) });
const opt = <T>(s: z.ZodType<T>) => s.optional().catch(undefined);
const sArr = (n: number, l: number) =>
  z.unknown().transform((v) => {
    const ok = (x: unknown): x is string => okS(x, l);
    return Array.isArray(v) ? v.filter(ok).slice(0, n) : [];
  });
const t128 = t(128).transform((s) => s.trim());
const iso = z.enum(['session', 'workspace']).optional();

const c1 = { operation: z.literal('create'), branchName: t(256, true) };
const c2 = { baseRef: t(256, true).optional(), existingBranch: oB };
const c3 = { displayName: t128.optional(), parentPath: t(1024).optional() };
const c4 = { isolationClass: iso, idempotencyKey: t(128).optional() };
const rm1 = { operation: z.literal('remove'), force: oB, deleteBranch: oB };
const Payload = z
  .discriminatedUnion('operation', [
    z.object({ operation: z.enum(['inspect', 'preflightRemove']) }),
    z.object({ ...c1, ...c2, ...c3, ...c4 }),
    z.object({
      ...rm1,
      forceDeleteBranch: oB,
      expectedBranch: t(256, true).optional(),
    }),
  ])
  .refine(
    (p) =>
      p.operation !== 'remove' ||
      (p.deleteBranch === true) === (p.expectedBranch !== undefined),
  );
const p1 = { isLinkedWorktree: b, canonicalRoot: host, canRemove: b };
const p2 = {
  branch: t(256).nullable(),
  forceOverridable: b,
  supportsExpectedBranch: oB,
};
const blks = z.array(blk).max(32);
const p3 = { blockers: blks, alreadyRemoved: opt(z.literal(true)) };
const p4 = {
  dirtyCount: cnt,
  untrackedCount: cnt,
  unpushedCount: cnt,
  ignoredCount: cnt,
  scanComplete: oB,
};
const PreflightRes = z.object({ ...p1, ...p2, ...p3, ...p4 });
const i1 = { isGitRepo: b, isLinkedWorktree: b, canCreate: b };
const i2 = { mainRepoRoot: host.nullable(), currentBranch: t(256).nullable() };
const i3 = { defaultTargetParent: host.nullable(), parentDir: opt(host) };
const i4 = { branches: sArr(256, 256), suggestedParents: sArr(64, 1024) };
const i5 = { createBlocker: opt(code), hint: opt(str(1200)) };
const InspectRes = z.object({ ...i1, ...i2, ...i3, ...i4, ...i5 });

export const parseWt = (i?: Obj) => Payload.safeParse(i).data ?? null;

function safeError(raw: unknown, tok?: string) {
  const drop = (_: string, v: unknown) =>
    tok && typeof v === 'string' && v.includes(tok) ? undefined : v;
  const sc = raw && typeof raw === 'object' && tok;
  const s = sc ? JSON.parse(JSON.stringify(raw, drop)) : raw;
  const rec = asO(s) ?? {};
  const re = rec['error'];
  const e = asO(re) ?? (typeof re === 'string' ? { code: re } : rec);
  const c = code.catch('worker_gateway_request_failed').parse(e['code']);
  const fb = 'Worker Gateway request failed';
  const m = okS(e['message'], 512) ? e['message'] : fb;
  const d = asO(e['details']);
  if (!d) return { code: c, message: m };
  const det: Obj = {};
  const bs = Array.isArray(d['blockers'])
    ? d['blockers'].map((x) => blk.safeParse(x).data).filter(Boolean)
    : [];
  if (bs.length) det['blockers'] = bs.slice(0, 32);
  const sp = d['suggestedParents'];
  if (Array.isArray(sp))
    det['suggestedParents'] = sp.filter((x) => okS(x, 1024)).slice(0, 64);
  if (host.safeParse(d['parentDir']).success) det['parentDir'] = d['parentDir'];
  if (okS(d['hint'], 1200)) det['hint'] = d['hint'];
  if (d['workspaceBound'] === true) det['workspaceBound'] = true;
  if (typeof d['scanComplete'] === 'boolean')
    det['scanComplete'] = d['scanComplete'];
  for (const k of [
    'dirtyCount',
    'untrackedCount',
    'unpushedCount',
    'ignoredCount',
  ])
    if (cnt.safeParse(d[k]).success) det[k] = d[k];
  if (
    d['compensation'] === 'cleaned' ||
    d['compensation'] === 'failed' ||
    d['compensation'] === 'retained'
  ) {
    det['compensation'] = d['compensation'];
    if (host.safeParse(d['canonicalRoot']).success)
      det['canonicalRoot'] = d['canonicalRoot'];
    if (code.safeParse(d['compensationErrorCode']).success)
      det['compensationErrorCode'] = d['compensationErrorCode'];
  }
  const hasD = Object.keys(det).length > 0;
  return hasD ? { code: c, message: m, details: det } : { code: c, message: m };
}

type WtIo = {
  url: string;
  headers: StrMap;
  workspaceId: string;
  rev: number;
  token?: string;
  read: (r: Response, err?: boolean) => Promise<unknown>;
  removal: { workspaceUnbound?: true };
  javaRemove: () => Promise<void>;
  confirmCreate: (rawWs: unknown) => Promise<unknown>;
};
export async function handleWt(
  res: ExpressResponse,
  payload: {
    operation: string;
    force?: boolean;
    deleteBranch?: boolean;
    expectedBranch?: string;
  },
  body: string,
  io: WtIo,
): Promise<void> {
  const call = async (b: string, extra?: StrMap) => {
    const init = { method: 'POST', redirect: 'error' as const, body: b };
    const headers = { ...io.headers, ...extra };
    const signal = AbortSignal.timeout(60_000);
    const r = await fetch(io.url, { ...init, headers, signal });
    if (r.ok) return (await io.read(r)) as Obj;
    const raw = await io.read(r, true).catch(() => undefined);
    const st = r.status >= 400 ? r.status : 502;
    const error = safeError(raw, io.token);
    if (io.removal.workspaceUnbound) {
      error.details = { ...error.details, ...io.removal };
    }
    res.status(st).json({ error });
    return null;
  };
  if (payload.operation === 'remove') {
    const preRaw = await call(JSON.stringify({ operation: 'preflightRemove' }));
    if (!preRaw) return;
    const pre = PreflightRes.parse(preRaw);
    const hard =
      !pre.isLinkedWorktree || (!pre.canRemove && !pre.forceOverridable);
    const ov = !payload.force ? pre.blockers[0] : undefined;
    const hit = pre.blockers.find((b) => !b.overridable) ?? (hard ? null : ov);
    if (hit !== undefined || (!pre.canRemove && !payload.force)) {
      const fb = pre.isLinkedWorktree
        ? 'worktree_remove_blocked'
        : 'worktree_not_linked';
      const details = {
        blockers: pre.blockers,
        ...z.object(p4).parse(pre),
        ...io.removal,
      };
      const message = hit?.message ?? 'Worktree removal blocked.';
      const error = { code: hit?.code ?? fb, message, details };
      res.status(409).json({ error });
      return;
    }
    if (
      payload.deleteBranch &&
      (!pre.supportsExpectedBranch ||
        (!pre.alreadyRemoved && pre.branch !== payload.expectedBranch))
    ) {
      const code = pre.supportsExpectedBranch
        ? 'worktree_branch_changed'
        : 'worktree_branch_delete_unsupported';
      const error = {
        code,
        message: code.replaceAll('_', ' '),
        ...(io.removal.workspaceUnbound ? { details: io.removal } : {}),
      };
      res.status(pre.supportsExpectedBranch ? 409 : 501).json({ error });
      return;
    }
    if (!io.removal.workspaceUnbound) {
      await io.javaRemove();
      io.removal.workspaceUnbound = true;
    }
    const rm = await call(body, { 'X-Qwen-Workspace-Revision': `${io.rev}` });
    if (!rm) return;
    const bd = rm['branchDeleted'];
    const absent = rm['alreadyRemoved'] === true;
    if (
      rm['ok'] !== true ||
      typeof bd !== 'boolean' ||
      (absent ? bd : rm['worktreeRemoved'] !== true)
    )
      throw new Error('Invalid remove');
    const outcome = absent
      ? { alreadyRemoved: true }
      : { worktreeRemoved: true };
    const out: Obj = { ok: true, ...outcome, branchDeleted: bd, ...io.removal };
    const rsn = code.safeParse(rm['branchDeleteReason']).data;
    if (rsn) out['branchDeleteReason'] = rsn;
    res.json(out);
    return;
  }
  const j = await call(body);
  if (!j) return;
  const op = payload.operation;
  if (op === 'preflightRemove' || op === 'inspect') {
    const parsed = (op === 'inspect' ? InspectRes : PreflightRes).parse(j);
    res.json({ ...parsed, ...io.removal });
    return;
  }
  const { branch, baseCommit, sourceWorkspaceId } = j;
  const okB =
    t(256).safeParse(branch).success && typeof baseCommit === 'string';
  if (!okB || !HEX.test(baseCommit) || sourceWorkspaceId !== io.workspaceId)
    throw new Error('Invalid create');
  const workspace = await io.confirmCreate(j['workspace']);
  res.json({ workspace, branch, baseCommit, sourceWorkspaceId });
}
