/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  EXTENSION_WORKFLOWS_DIR,
  MAX_EXTENSION_WORKFLOW_SCRIPT_BYTES,
  parseExtensionWorkflowSource,
  type ExtensionWorkflowDefinition,
} from '../agents/runtime/workflow-extension.js';
import { isValidWorkflowExtensionName } from '../agents/runtime/workflow-saved.js';
import { Storage } from '../config/storage.js';
import { containsEnvReference } from '../config/workspace-env-references.js';
import type { HookDefinition, HookEventName } from '../hooks/types.js';
import { attachLazySkillBody } from '../skills/bundled-skills-manifest.js';
import { parseSkillContent } from '../skills/skill-load.js';
import type { SkillConfig } from '../skills/types.js';
import { parseExtensionSubagentFile } from '../subagents/subagent-manager.js';
import type { SubagentConfig, SubagentError } from '../subagents/types.js';
import { openSyncNoFollow } from '../utils/no-follow-open.js';
import { isPathWithin } from './agent-plugins-v1/paths.js';
import { getExtensionContextFileNames as ctxFiles } from './context-files.js';
import { filterExtensionMcpServers as filterMcp } from './extension-manager-helpers.js';
import { canonicalizeWorkspacePath } from './extension-store.js';
import type { Extension, ExtensionConfig } from './extensionManager.js';
import {
  resolveExtensionConfigLocale as resolveLoc,
  type RawExtensionConfig,
} from './i18n.js';
import { Override } from './override.js';
import { parseSkillStates } from './skill-states.js';
import {
  EXTENSIONS_CONFIG_FILENAME as MFT_FILE,
  substituteHookVariables as subHooks,
} from './variables.js';
import {
  cloneExtensionForSnapshot as cloneExt,
  getExtensionMutationEpoch as getEpoch,
  statExtensionWatchPath as statWatch,
  type ExtensionManagerCacheSnapshot as CacheSnap,
} from './workspace-extension-cache.js';
import { getWorkspaceExtensionsManifestPath as wsMftPath } from './workspace-extension-manifest.js';

const MIB = 1024 * 1024;
const REV_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NAME_RE = /^[A-Za-z0-9_-]{1,128}$/;
const VER_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const INSTALL_ARTIFACT_RE = /\.(?:backup|installing)-\d+-\d+$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const V = 'extensionPath|CLAUDE_PLUGIN_ROOT|QODER_PLUGIN_ROOT|/|pathSeparator';
const CAS_VARS = new Set(V.split('|'));
const VARS_RE = new RegExp(`\\$\\{(${V.replace('/', '\\/')})\\}`, 'g');
const E = {
  path: 'INVALID_INDEX_PATH',
  idxEsc: 'INDEX_CONTAINMENT_VIOLATION',
  idxRd: 'INDEX_READ_FAILED',
  schema: 'INVALID_SCHEMA',
  casEsc: 'CAS_CONTAINMENT_VIOLATION',
  casRd: 'CAS_READ_FAILED',
  dup: 'DUPLICATE_EXTENSION',
} as const;

export type CompiledExtensionCatalogErrorCode = (typeof E)[keyof typeof E];
type Code = CompiledExtensionCatalogErrorCode;
type HooksMap = { [K in HookEventName]?: HookDefinition[] };
type Rec = Record<string, unknown>;
type Hydrated = HydratedCompiledExtension;
type Snapshot = CompiledExtensionCatalogSnapshot;
type LoadOpts = LoadCompiledExtensionCatalogOptions;
type CacheParams = BuildCompiledExtensionCacheSnapshotParams;

export class CompiledExtensionCatalogError extends Error {
  override readonly name = 'CompiledExtensionCatalogError';
  readonly code: Code;
  constructor(code: Code, msg: string, opts?: ErrorOptions) {
    super(msg, opts);
    this.code = code;
  }
}
export interface CompiledExtensionPin {
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
}
export interface CompiledExtensionHookSummary {
  readonly event: string;
  readonly async: boolean;
}
export interface HydratedCompiledExtension extends CompiledExtensionPin {
  readonly casPath: string;
  readonly extension: Extension;
  readonly staticToolSchemasByServer: ReadonlyMap<string, readonly Rec[]>;
  readonly hookSummaries: readonly CompiledExtensionHookSummary[];
  readonly hasDynamicEnvOrWorkspaceVars: boolean;
}
export interface CompiledExtensionCatalogSnapshot {
  readonly schemaVersion: 1;
  readonly rev: string;
  readonly generatedAt: string;
  readonly locale: string;
  readonly indexPath: string;
  readonly resolvedIndexPath: string;
  readonly indexStamp: string;
  readonly extensions: readonly Hydrated[];
  readonly extensionsByLowerName: ReadonlyMap<string, Hydrated>;
}
export interface LoadCompiledExtensionCatalogOptions {
  readonly allowedIndexRoots?: readonly string[];
  readonly allowedCasRoots?: readonly string[];
  readonly locale?: string;
}
export interface BuildCompiledExtensionCacheSnapshotParams {
  readonly matched: readonly Hydrated[];
  readonly snapshot: Snapshot;
  readonly workspaceDir: string;
  readonly isWorkspaceTrusted: boolean;
  readonly locale?: string;
}

const rp = (p: string) => fs.realpathSync.native(p);
const errCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
const isMiss = (e: unknown) =>
  errCode(e) === 'ENOENT' || errCode(e) === 'ENOTDIR';
function fail(c: Code, m: string, cause?: unknown): never {
  throw new CompiledExtensionCatalogError(c, m, cause ? { cause } : undefined);
}
const tryOr = <T>(c: Code, m: string, fn: () => T): T => {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CompiledExtensionCatalogError) throw e;
    fail(c, m, e);
  }
};
const isRec = (v: unknown): v is Rec =>
  !!v &&
  typeof v === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(v));
const isRecArr = (v: unknown): v is Rec[] => Array.isArray(v) && v.every(isRec);
const isStr = (v: unknown): v is string => typeof v === 'string' && !!v;
const isStrArr = (v: unknown) =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');
const isProto = (k: string) => PROTO_KEYS.has(k.toLowerCase());
const isAbs = (v: unknown): v is string =>
  isStr(v) && !!v.trim() && !v.includes('\0') && path.isAbsolute(v);
const reqRe = (v: unknown, re: RegExp) =>
  typeof v === 'string' && re.test(v) ? v : fail(E.schema, 'field');
const reqArr = (v: unknown, max: number) =>
  Array.isArray(v) && v.length <= max ? v : fail(E.schema, 'array');
const FOLD = process.platform === 'win32' || process.platform === 'darwin';
const within = (c: string, r: string) => {
  const [a, b] = FOLD ? [c.toLowerCase(), r.toLowerCase()] : [c, r];
  return a !== b && isPathWithin(b, a);
};
const canon = (p: string) => {
  try {
    return rp(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
};
const getRoots = (r: readonly string[] | undefined, sub: string) =>
  (r ?? [path.join(Storage.getGlobalQwenDir(), sub)]).map(canon);
function readFd(file: string, max: number, isCas: boolean) {
  const [sym, rd] = isCas ? [E.casEsc, E.casRd] : [E.idxEsc, E.idxRd];
  let fd: number;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
  } catch (e) {
    fail(errCode(e) === 'ELOOP' ? sym : rd, file, e);
  }
  try {
    return tryOr(rd, file, () => {
      const s = fs.fstatSync(fd, { bigint: true });
      if (!s.isFile() || s.size > BigInt(max)) fail(rd, file);
      const b = fs.readFileSync(fd);
      if (b.byteLength > max) fail(rd, file);
      const stamp = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
      return { text: b.toString('utf8'), stamp };
    });
  } finally {
    fs.closeSync(fd);
  }
}
function resolveCas(root: string, rel: string, req: boolean) {
  if (!rel || /[\0\\]|^\/|^[A-Za-z]:/.test(rel)) fail(E.casEsc, rel);
  const segs = rel.split('/').filter((s) => s !== '.');
  if (!segs.length || segs.some((s) => !s || s === '..')) fail(E.casEsc, rel);
  let cur = root;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (!req && isMiss(e)) return undefined;
      fail(E.casRd, rel, e);
    }
    if (st.isSymbolicLink()) fail(E.casEsc, rel);
    const mid = i < segs.length - 1;
    if (mid ? !st.isDirectory() : !st.isFile())
      return mid && !req ? undefined : fail(E.casRd, rel);
  }
  const leaf = tryOr(E.casRd, rel, () => rp(cur));
  return within(leaf, root) ? leaf : fail(E.casEsc, rel);
}
const readCas = (root: string, rel: string, max: number, req: boolean) => {
  const filePath = resolveCas(root, rel, req);
  return filePath ? { filePath, text: readFd(filePath, max, true).text } : null;
};
function loadCasAgents(cas: string): {
  agents: SubagentConfig[];
  agentExecutorRefusals: Map<string, SubagentError>;
} {
  const agents: SubagentConfig[] = [];
  const agentExecutorRefusals = new Map<string, SubagentError>();
  const dir = path.join(cas, 'agents');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if (isMiss(e)) return { agents, agentExecutorRefusals };
    fail(E.casRd, 'agents', e);
  }
  if (st.isSymbolicLink()) fail(E.casEsc, 'agents');
  if (!st.isDirectory()) return { agents, agentExecutorRefusals };
  if (
    !within(
      tryOr(E.casRd, 'agents', () => rp(dir)),
      cas,
    )
  )
    fail(E.casEsc, 'agents');
  const files = tryOr(E.casRd, 'agents', () => fs.readdirSync(dir));
  if (files.length > 64) fail(E.schema, 'agents');
  for (const file of files.filter((f) => f.endsWith('.md')).sort()) {
    const f = readCas(cas, `agents/${file}`, MIB, false);
    if (!f) continue;
    const cfg = parseExtensionSubagentFile(
      f.text,
      f.filePath,
      agentExecutorRefusals,
    );
    if (cfg) agents.push(cfg);
  }
  return { agents, agentExecutorRefusals };
}
function loadCasWorkflowFile(
  cas: string,
  filePath: string,
  owner: { name: string; displayName?: string },
  found: Map<string, ExtensionWorkflowDefinition>,
): void {
  if (!filePath.endsWith('.js')) return;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (e) {
    if (isMiss(e)) return;
    fail(E.casRd, 'workflows', e);
  }
  if (st.isSymbolicLink()) fail(E.casEsc, 'workflows');
  if (!st.isFile()) return;
  const realFile = tryOr(E.casRd, 'workflows', () => rp(filePath));
  if (!within(realFile, cas)) fail(E.casEsc, 'workflows');
  let fd: number;
  try {
    fd = openSyncNoFollow(realFile, { nonBlocking: true });
  } catch (e) {
    fail(errCode(e) === 'ELOOP' ? E.casEsc : E.casRd, 'workflows', e);
  }
  let source: string | undefined;
  try {
    const fstat = tryOr(E.casRd, 'workflows', () =>
      fs.fstatSync(fd, { bigint: true }),
    );
    if (
      fstat.isFile() &&
      fstat.size <= BigInt(MAX_EXTENSION_WORKFLOW_SCRIPT_BYTES)
    ) {
      const buf = tryOr(E.casRd, 'workflows', () => fs.readFileSync(fd));
      if (buf.byteLength <= MAX_EXTENSION_WORKFLOW_SCRIPT_BYTES) {
        source = buf.toString('utf8');
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  if (source === undefined) return;
  const def = parseExtensionWorkflowSource(source, realFile, owner);
  if (def && !found.has(def.name)) found.set(def.name, def);
}
function resolveCasEntry(
  cas: string,
  raw: string,
  label: string,
): { path: string; stat: fs.Stats } | undefined {
  if (raw.includes('\0')) fail(E.casEsc, label);
  const casNorm = cas.replaceAll('\\', '/').replace(/\/+$/, '');
  const casPfx = `${casNorm}/`;
  const norm = raw.replaceAll('\\', '/');
  const rel =
    norm.replace(/\/+$/, '') === casNorm
      ? '.'
      : norm.startsWith(casPfx)
        ? norm.slice(casPfx.length)
        : norm;
  if (/^\/|^[A-Za-z]:/.test(rel) || path.isAbsolute(rel)) {
    fail(E.casEsc, label);
  }
  const segs = rel.split('/').filter((s) => s !== '' && s !== '.');
  if (segs.some((s) => s === '..')) fail(E.casEsc, label);
  let cur = cas;
  let leafStat: fs.Stats | undefined;
  for (let i = 0; i < segs.length; i++) {
    cur = path.join(cur, segs[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch (e) {
      if (isMiss(e)) return undefined;
      fail(E.casRd, label, e);
    }
    if (st.isSymbolicLink()) fail(E.casEsc, label);
    if (i < segs.length - 1 && !st.isDirectory()) return undefined;
    leafStat = st;
  }
  if (segs.length === 0) {
    leafStat = tryOr(E.casRd, label, () => fs.lstatSync(cas));
  }
  if (!leafStat) return undefined;
  const realCur = tryOr(E.casRd, label, () => rp(cur));
  if (realCur !== cas && !within(realCur, cas)) fail(E.casEsc, label);
  return { path: realCur, stat: leafStat };
}
function loadCasSkills(
  cas: string,
  extName: string,
): { skills: SkillConfig[]; skillsDiscoveryHasErrors: boolean } {
  const skills: SkillConfig[] = [];
  let skillsDiscoveryHasErrors = false;
  const resolved = resolveCasEntry(cas, 'skills', 'skills');
  if (!resolved || !resolved.stat.isDirectory()) {
    return { skills, skillsDiscoveryHasErrors };
  }
  const entries = tryOr(E.casRd, 'skills', () =>
    fs.readdirSync(resolved.path),
  ).sort();
  for (const entry of entries) {
    if (INSTALL_ARTIFACT_RE.test(entry)) continue;
    const childPath = path.join(resolved.path, entry);
    const childStat = tryOr(E.casRd, 'skills', () => fs.lstatSync(childPath));
    if (childStat.isSymbolicLink()) fail(E.casEsc, 'skills');
    if (!childStat.isDirectory()) continue;
    const filePath = path.join(childPath, 'SKILL.md');
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch (e) {
      if (isMiss(e)) continue;
      fail(E.casRd, 'skills', e);
    }
    if (st.isSymbolicLink()) fail(E.casEsc, 'skills');
    if (!st.isFile()) continue;
    const realFile = tryOr(E.casRd, 'skills', () => rp(filePath));
    if (!within(realFile, cas)) fail(E.casEsc, 'skills');
    if (skills.length >= 256) fail(E.schema, 'skills');
    const { text } = readFd(realFile, MIB, true);
    try {
      const sk = parseSkillContent(text, realFile);
      Object.assign(sk, {
        level: 'extension' as const,
        extensionName: extName,
      });
      attachLazySkillBody(sk, realFile);
      skills.push(sk);
    } catch {
      skillsDiscoveryHasErrors = true;
    }
  }
  return { skills, skillsDiscoveryHasErrors };
}
function deriveHookSummaries(
  hooks: HooksMap | undefined,
): CompiledExtensionHookSummary[] {
  if (!hooks) return [];
  const out: CompiledExtensionHookSummary[] = [];
  for (const [event, defs] of Object.entries(hooks)) {
    if (!Array.isArray(defs)) continue;
    for (const def of defs) {
      for (const h of def.hooks ?? []) {
        if (out.length >= 256) fail(E.schema, 'hooks');
        out.push({
          event,
          async:
            h.type === 'command' && (h as { async?: unknown }).async === true,
        });
      }
    }
  }
  return out;
}
function deriveMcpSchemas(
  mcpServers: Record<string, unknown> | undefined,
): Map<string, readonly Rec[]> {
  const schemas = new Map<string, readonly Rec[]>();
  if (!mcpServers) return schemas;
  const entries = Object.keys(mcpServers);
  if (entries.length > 64) fail(E.schema, 'mcp');
  for (const mn of entries) {
    if (!isStr(mn) || isProto(mn) || schemas.has(mn)) fail(E.schema, 'mcp');
    schemas.set(mn, []);
  }
  return schemas;
}
function loadCasWorkflows(
  cas: string,
  owner: { name: string; displayName?: string },
  declared: unknown,
): ExtensionWorkflowDefinition[] {
  if (!isValidWorkflowExtensionName(owner.name)) return [];
  const rawEntries: string[] =
    declared === undefined || declared === null
      ? [EXTENSION_WORKFLOWS_DIR]
      : typeof declared === 'string'
        ? declared.trim().length > 0
          ? [declared]
          : []
        : Array.isArray(declared)
          ? declared.filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0,
            )
          : [];
  const found = new Map<string, ExtensionWorkflowDefinition>();
  for (const raw of rawEntries) {
    const resolved = resolveCasEntry(cas, raw, 'workflows');
    if (!resolved) continue;
    if (resolved.stat.isDirectory()) {
      const files = tryOr(E.casRd, 'workflows', () =>
        fs.readdirSync(resolved.path),
      );
      if (files.length > 64) fail(E.schema, 'workflows');
      for (const file of files.filter((f) => f.endsWith('.js')).sort()) {
        loadCasWorkflowFile(cas, path.join(resolved.path, file), owner, found);
      }
    } else if (resolved.stat.isFile()) {
      loadCasWorkflowFile(cas, resolved.path, owner, found);
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
function expandVars(v: unknown, root: string): unknown {
  if (typeof v === 'string')
    return v.replace(VARS_RE, (_, k: string) =>
      k === '/' || k === 'pathSeparator' ? path.sep : root,
    );
  if (Array.isArray(v)) return v.map((x) => expandVars(x, root));
  if (!isRec(v)) return v;
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) =>
      PROTO_KEYS.has(k) ? fail(E.schema, 'key') : [k, expandVars(x, root)],
    ),
  );
}
const parseObj = (raw: string, label: string): Rec => {
  const v: unknown = tryOr(E.schema, label, () =>
    JSON.parse(raw.replace(/^\uFEFF/, '')),
  );
  return isRec(v) ? v : fail(E.schema, label);
};
function normHooks(v: unknown, cas: string): HooksMap | undefined {
  if (!isRec(v)) fail(E.schema, 'hooks');
  for (const [ev, defs] of Object.entries(v)) {
    if (isProto(ev) || !isRecArr(defs)) fail(E.schema, 'hooks');
    if (defs.some((d) => d['hooks'] !== undefined && !isRecArr(d['hooks'])))
      fail(E.schema, 'hooks');
  }
  return tryOr(E.schema, 'hooks', () => subHooks(v as HooksMap, cas));
}
function validMft(p: Rec): void {
  const opt = (x: unknown) => x === undefined || typeof x === 'string';
  const loc = (x: unknown) => opt(x) || isRec(x);
  const { displayName: dn, description: ds, version: v, hooks: h } = p;
  const { mcpServers: m, settings: s, contextFileName: cf } = p;
  if (!loc(dn) || !loc(ds) || !opt(v) || !loc(h)) fail(E.schema, 'mft');
  if (
    m !== undefined &&
    (!isRec(m) || Object.entries(m).some(([k, x]) => isProto(k) || !isRec(x)))
  )
    fail(E.schema, 'mcp');
  if (s !== undefined && !isRecArr(s)) fail(E.schema, 'settings');
  if (!opt(cf) && !isStrArr(cf)) fail(E.schema, 'ctx');
}
const FOLD_WS_CASE =
  process.platform === 'win32' || process.platform === 'darwin';
const normWsCmp = (p: string): string => (FOLD_WS_CASE ? p.toLowerCase() : p);
function normRulePath(p: string): string {
  let n = p.replace(/\\/g, '/');
  if (!n.startsWith('/')) n = `/${n}`;
  if (!n.endsWith('/')) n = `${n}/`;
  return n;
}
function ruleMatchesWorkspace(
  rule: string,
  candidates: readonly string[],
): boolean {
  const ov = Override.fromFileRule(rule);
  if (candidates.some((c) => ov.matchesPath(c))) return true;
  if (!FOLD_WS_CASE) return false;
  const lowerOv = Override.fromFileRule(rule.toLowerCase());
  return candidates.some((c) => lowerOv.matchesPath(c.toLowerCase()));
}
function matchesWorkspaceKey(
  key: string,
  wsDir: string,
  canonicalWs: string,
): boolean {
  const resolvedKey = normWsCmp(path.resolve(key));
  const canonicalKey = normWsCmp(canonicalizeWorkspacePath(key));
  const targetResolved = normWsCmp(wsDir);
  const targetCanonical = normWsCmp(canonicalWs);
  return (
    resolvedKey === targetResolved ||
    resolvedKey === targetCanonical ||
    canonicalKey === targetResolved ||
    canonicalKey === targetCanonical
  );
}
function enablementEntryConflicts(
  name: string,
  config: unknown,
  candidates: readonly string[],
  pinnedNames: ReadonlySet<string>,
): boolean {
  if (!isRec(config) || !isStrArr(config['overrides'])) return true;
  if (pinnedNames.has(name.toLowerCase())) return true;
  let enabled = true;
  for (const rule of config['overrides']) {
    if (ruleMatchesWorkspace(rule, candidates)) {
      enabled = !Override.fromFileRule(rule).isDisable;
    }
  }
  return enabled;
}
function policyConflictsWithWorkspace(
  policy: unknown,
  wsDir: string,
  canonicalWs: string,
  candidates: readonly string[],
  pinnedNames: ReadonlySet<string>,
  versioned: boolean,
): boolean {
  if (!isRec(policy)) return true;
  const name = policy['name'];
  const def = policy['defaultActivation'];
  const wsOverrides = policy['workspaceOverrides'];
  if (
    typeof name !== 'string' ||
    !name ||
    (def !== 'enabled' && def !== 'disabled') ||
    !isRec(wsOverrides)
  ) {
    return true;
  }
  if (
    versioned &&
    (typeof policy['versionSlot'] !== 'string' || !policy['versionSlot'])
  ) {
    return true;
  }
  for (const activation of Object.values(wsOverrides)) {
    if (
      activation !== 'enabled' &&
      activation !== 'disabled' &&
      activation !== 'inherit'
    ) {
      return true;
    }
  }
  const skillOverrides = policy['skillWorkspaceOverrides'];
  if (skillOverrides !== undefined && !isRec(skillOverrides)) return true;
  const legacyRules = policy['legacyPathRules'];
  if (legacyRules !== undefined && !isStrArr(legacyRules)) return true;
  if (def === 'enabled') return true;
  if (!versioned && pinnedNames.has(name.toLowerCase())) return true;
  if (
    Object.keys(wsOverrides).some((k) =>
      matchesWorkspaceKey(k, wsDir, canonicalWs),
    )
  ) {
    return true;
  }
  if (
    skillOverrides &&
    Object.keys(skillOverrides).some((k) =>
      matchesWorkspaceKey(k, wsDir, canonicalWs),
    )
  ) {
    return true;
  }
  if (legacyRules?.some((rule) => ruleMatchesWorkspace(rule, candidates))) {
    return true;
  }
  return false;
}
function watchEnablement(
  file: string,
  candidates: readonly string[],
  pinnedNames: ReadonlySet<string>,
): string | undefined {
  try {
    const { text, stamp } = readFd(file, MIB, false);
    const raw = parseObj(text, 'store');
    for (const [name, config] of Object.entries(raw)) {
      if (enablementEntryConflicts(name, config, candidates, pinnedNames)) {
        return undefined;
      }
    }
    return `f:${stamp}`;
  } catch (e) {
    return isMiss((e as { cause?: unknown })?.cause) ? 'missing' : undefined;
  }
}
function watchStateStore(
  file: string,
  wsDir: string,
  canonicalWs: string,
  candidates: readonly string[],
  pinnedNames: ReadonlySet<string>,
):
  | {
      stamp: string;
      ignoredPrimaryDirs: string[];
      ignoredVersionedSlots: string[];
    }
  | undefined {
  const ignoredPrimaryDirs: string[] = [];
  const ignoredVersionedSlots: string[] = [];
  try {
    const { text, stamp } = readFd(file, MIB, false);
    const raw = parseObj(text, 'store');
    if (raw['version'] !== undefined && raw['version'] !== 2) return undefined;
    const exts = raw['extensions'];
    if (!isRec(exts)) return undefined;
    for (const policy of Object.values(exts)) {
      if (
        policyConflictsWithWorkspace(
          policy,
          wsDir,
          canonicalWs,
          candidates,
          pinnedNames,
          false,
        )
      ) {
        return undefined;
      }
      const p = policy as Rec;
      const artDir = p['artifactDirectory'];
      if (artDir !== undefined && (typeof artDir !== 'string' || !artDir)) {
        return undefined;
      }
      ignoredPrimaryDirs.push(
        typeof artDir === 'string' ? artDir : (p['name'] as string),
      );
    }
    const verExts = raw['versionedExtensions'];
    if (verExts !== undefined) {
      if (!isRec(verExts)) return undefined;
      for (const policy of Object.values(verExts)) {
        if (
          policyConflictsWithWorkspace(
            policy,
            wsDir,
            canonicalWs,
            candidates,
            pinnedNames,
            true,
          )
        ) {
          return undefined;
        }
        const p = policy as Rec;
        ignoredVersionedSlots.push(
          `${p['name'] as string}/${p['versionSlot'] as string}`,
        );
      }
    }
    const remainder = raw['legacyProjectionRemainder'];
    if (remainder !== undefined) {
      if (!isRec(remainder)) return undefined;
      for (const [name, config] of Object.entries(remainder)) {
        if (enablementEntryConflicts(name, config, candidates, pinnedNames)) {
          return undefined;
        }
      }
    }
    return {
      stamp: `f:${stamp}`,
      ignoredPrimaryDirs,
      ignoredVersionedSlots,
    };
  } catch (e) {
    return isMiss((e as { cause?: unknown })?.cause)
      ? { stamp: 'missing', ignoredPrimaryDirs, ignoredVersionedSlots }
      : undefined;
  }
}
function hydrateExt(raw: unknown, casRoots: readonly string[], locale: string) {
  if (!isRec(raw)) fail(E.schema, 'extension');
  const name = reqRe(raw['name'], NAME_RE);
  if (isProto(name)) fail(E.schema, 'name');
  const version = reqRe(raw['version'], VER_RE);
  const sha256 = reqRe(raw['sha256'], SHA_RE);
  const casPath = raw['casPath'];
  if (!isAbs(casPath)) fail(E.casEsc, name);
  const cas = tryOr(E.casRd, name, () => {
    const p = rp(casPath);
    return fs.statSync(p).isDirectory() ? p : fail(E.casRd, name);
  });
  if (!casRoots.some((r) => within(cas, r)) || path.basename(cas) !== sha256)
    fail(E.casEsc, name);
  let config: ExtensionConfig = { name, version };
  let hooksRel: string | undefined;
  let hasDynamic = false;
  const mft = readCas(cas, MFT_FILE, MIB, false);
  if (mft) {
    const p = parseObj(mft.text, MFT_FILE);
    validMft(p);
    hasDynamic = containsEnvReference(p, CAS_VARS);
    const st = tryOr(E.schema, 'st', () => parseSkillStates(p['skillStates']));
    const exp = expandVars(p, cas) as Rec;
    if (typeof exp['hooks'] === 'string') {
      const h = exp['hooks'].replaceAll('\\', '/');
      const pfx = `${cas.replaceAll('\\', '/').replace(/\/+$/, '')}/`;
      if (!h.trim()) fail(E.schema, 'hooks');
      hooksRel = h.startsWith(pfx) ? h.slice(pfx.length) : exp['hooks'];
      if (path.isAbsolute(hooksRel)) fail(E.casEsc, 'hooks');
    }
    const loc = tryOr(E.schema, 'locale', () =>
      resolveLoc(exp as unknown as RawExtensionConfig, locale),
    );
    config = { ...loc, name, version: loc.version || version };
    if (st) config.skillStates = st;
  }
  let hooks: HooksMap | undefined;
  if (config.hooks && typeof config.hooks !== 'string') {
    hooks = normHooks(config.hooks, cas);
  } else {
    const rel = hooksRel ?? 'hooks/hooks.json';
    const hf = readCas(cas, rel, 2 * MIB, !!hooksRel);
    if (hf) {
      const p = parseObj(hf.text, 'hooks');
      const hObj = p['hooks'] === undefined ? p : p['hooks'];
      if (!isRec(hObj)) fail(E.schema, 'hooks');
      if (containsEnvReference(hObj, CAS_VARS)) hasDynamic = true;
      hooks = normHooks(expandVars(hObj, cas), cas);
    }
  }
  let skills: SkillConfig[];
  let skillsDiscoveryHasErrors = false;
  if (raw['skills'] != null) {
    skills = reqArr(raw['skills'], 256).map((s) => {
      if (!isRec(s) || !isStr(s['name']) || !isStr(s['relPath']))
        fail(E.schema, 's');
      if (typeof s['description'] !== 'string') fail(E.schema, 's');
      const { text, filePath: fp } = readCas(cas, s['relPath'], MIB, true)!;
      const sk = tryOr(E.schema, s['name'], () => parseSkillContent(text, fp));
      Object.assign(sk, { level: 'extension' as const, extensionName: name });
      attachLazySkillBody(sk, fp);
      return sk;
    });
  } else {
    const loaded = loadCasSkills(cas, name);
    skills = loaded.skills;
    skillsDiscoveryHasErrors = loaded.skillsDiscoveryHasErrors;
  }
  let schemas: Map<string, readonly Rec[]>;
  if (raw['mcpServers'] != null) {
    schemas = new Map<string, readonly Rec[]>();
    for (const m of reqArr(raw['mcpServers'], 64)) {
      const mn = isRec(m) ? m['name'] : null;
      if (!isStr(mn) || isProto(mn) || schemas.has(mn)) fail(E.schema, 'mcp');
      const rs = (m as Rec)['staticToolSchemas'];
      if (rs != null && !isRecArr(rs)) fail(E.schema, 'schemas');
      schemas.set(mn, rs ? rs.map((x) => structuredClone(x)) : []);
    }
  } else {
    schemas = deriveMcpSchemas(
      config.mcpServers as Record<string, unknown> | undefined,
    );
  }
  const hookSummaries =
    raw['hooks'] != null
      ? reqArr(raw['hooks'], 256).map((h) => {
          const ev = isRec(h) ? h['event'] : null;
          if (
            !isStr(ev) ||
            isProto(ev) ||
            typeof (h as Rec)['async'] !== 'boolean'
          )
            fail(E.schema, 'hook');
          return { event: ev, async: (h as Rec)['async'] as boolean };
        })
      : deriveHookSummaries(hooks);
  const contextFiles = ctxFiles({ config, format: 'qwen' })
    .map((c) => resolveCas(cas, c, false))
    .filter((p): p is string => p !== undefined);
  const { agents, agentExecutorRefusals } = loadCasAgents(cas);
  const workflows = loadCasWorkflows(
    cas,
    { name, displayName: config.displayName },
    config.workflows,
  );
  return {
    name,
    version,
    sha256,
    casPath: cas,
    staticToolSchemasByServer: schemas,
    hookSummaries,
    hasDynamicEnvOrWorkspaceVars: hasDynamic,
    extension: {
      id: createHash('sha256').update(name).digest('hex'),
      name,
      displayName: config.displayName,
      version,
      path: cas,
      installDir: cas,
      format: 'qwen' as const,
      isActive: true,
      config,
      settings: config.settings,
      mcpServers: tryOr(E.schema, 'mcp', () => filterMcp(config.mcpServers)),
      hooks,
      channels: config.channels,
      skills,
      ...(skillsDiscoveryHasErrors ? { skillsDiscoveryHasErrors: true } : {}),
      contextFiles,
      commands: [],
      agents,
      ...(agentExecutorRefusals.size > 0 ? { agentExecutorRefusals } : {}),
      workflows,
    },
  };
}

export class SharedCompiledExtensionCatalog {
  private current: Snapshot | undefined;
  private ext(name: string) {
    return this.current?.extensionsByLowerName.get(name.toLowerCase());
  }
  loadFromFile(indexPath: string, opts: LoadOpts = {}): Snapshot {
    if (!isAbs(indexPath)) fail(E.path, 'indexPath');
    const idxRoots = getRoots(opts.allowedIndexRoots, 'extension-store');
    const casRoots = getRoots(opts.allowedCasRoots, 'extensions-cas');
    const dir = canon(path.dirname(indexPath));
    const link = path.join(dir, path.basename(indexPath));
    if (!idxRoots.some((r) => within(link, r))) fail(E.idxEsc, indexPath);
    const real = tryOr(E.idxRd, indexPath, () => rp(indexPath));
    if (!idxRoots.some((r) => within(real, r))) fail(E.idxEsc, indexPath);
    const { text, stamp } = readFd(real, 4 * MIB, false);
    const parsed = parseObj(text, 'index');
    const rev = reqRe(parsed['rev'], REV_RE);
    const gen = parsed['generatedAt'];
    if (parsed['schemaVersion'] !== 1 || rev === 'current') fail(E.schema, 'h');
    if (!isStr(gen) || !gen.trim()) fail(E.schema, 'generatedAt');
    const locale = opts.locale ?? 'en';
    const byLower = new Map<string, Hydrated>();
    for (const raw of reqArr(parsed['extensions'], 64)) {
      const ext = hydrateExt(raw, casRoots, locale);
      const k = ext.name.toLowerCase();
      if (byLower.has(k)) fail(E.dup, ext.name);
      byLower.set(k, ext);
    }
    return {
      schemaVersion: 1,
      rev,
      generatedAt: gen,
      locale,
      indexPath: path.resolve(indexPath),
      resolvedIndexPath: real,
      indexStamp: stamp,
      extensions: [...byLower.values()],
      extensionsByLowerName: byLower,
    };
  }
  commitSnapshot(s: Snapshot): void {
    this.current = s;
  }
  restoreSnapshot(s: Snapshot | undefined): void {
    this.current = s;
  }
  reload(indexPath: string, opts?: LoadOpts) {
    return (this.current = this.loadFromFile(indexPath, opts));
  }
  getSnapshot(): Snapshot | undefined {
    return this.current;
  }
  matchPins(pins: readonly CompiledExtensionPin[]): readonly Hydrated[] | null {
    if (!this.current || !pins.length) return null;
    const seen = new Set<string>();
    const out: Hydrated[] = [];
    for (const { name: n, version: v, sha256: s } of pins) {
      const k = n?.toLowerCase();
      const e = k && !seen.has(k) ? this.ext(k) : null;
      if (!e || e.name !== n || e.version !== v || e.sha256 !== s) return null;
      seen.add(k);
      out.push(e);
    }
    return out;
  }
  getStaticToolSchemas(extName: string, serverName: string) {
    return this.ext(extName)?.staticToolSchemasByServer.get(serverName);
  }
  getHookSummaries(extName: string) {
    return this.ext(extName)?.hookSummaries;
  }
  buildExtensionCacheSnapshot(p: CacheParams): CacheSnap | null {
    const { matched, snapshot: s, isWorkspaceTrusted: trusted } = p;
    if (p.locale !== undefined && p.locale !== s.locale) return null;
    if (matched.some((e) => e.hasDynamicEnvOrWorkspaceVars)) return null;
    const { rev, resolvedIndexPath: rIdx, indexPath: iIdx } = s;
    const wsDir = path.resolve(p.workspaceDir);
    const cfgDir = path.resolve(Storage.getUserExtensionsDir());
    const st = `f:${s.indexStamp}`;
    const watched: Array<readonly [string, string]> = [[rIdx, st]];
    if (iIdx !== rIdx) watched.push([iIdx, st]);
    const qDir = Storage.getGlobalQwenDir();
    const enF = path.join(cfgDir, 'extension-enablement.json');
    const stF = path.resolve(qDir, 'extension-store', 'state.json');
    const canonicalWs = canonicalizeWorkspacePath(wsDir);
    const candidates = [normRulePath(wsDir), normRulePath(canonicalWs)];
    const pinnedNames = new Set(matched.map((e) => e.name.toLowerCase()));
    const [enW, stRes] = [
      watchEnablement(enF, candidates, pinnedNames),
      watchStateStore(stF, wsDir, canonicalWs, candidates, pinnedNames),
    ];
    if (!enW || !stRes) {
      return null;
    }
    watched.push([enF, enW], [stF, stRes.stamp]);
    const mft = trusted ? wsMftPath(wsDir) : null;
    if (mft && statWatch(mft) !== 'missing') return null;
    if (mft) watched.push([mft, 'missing']);
    const exts = matched.map(({ extension: { id, name } }) => [
      id,
      { name, defaultActivation: 'enabled' as const, workspaceOverrides: {} },
    ]);
    return {
      mutationEpoch: getEpoch(),
      workspaceDir: wsDir,
      configDir: cfgDir,
      isWorkspaceTrusted: trusted,
      locale: s.locale,
      enabledExtensionNamesOverride: [],
      lastSourceFingerprint: `compiled-catalog:${rev}`,
      watchedStamps: watched,
      extensions: matched.map(({ extension: e }) => cloneExt(e)),
      runtimeExtensionMcpServers: [],
      storeSnapshot: {
        version: 2,
        generation: 1,
        legacyProjectionHash: '',
        extensions: Object.fromEntries(exts),
      },
      workspaceManifest: null,
      compiledCatalog: {
        rev,
        ...(stRes.ignoredPrimaryDirs.length > 0
          ? { ignoredPrimaryDirs: stRes.ignoredPrimaryDirs }
          : {}),
        ...(stRes.ignoredVersionedSlots.length > 0
          ? { ignoredVersionedSlots: stRes.ignoredVersionedSlots }
          : {}),
      },
    };
  }
}
