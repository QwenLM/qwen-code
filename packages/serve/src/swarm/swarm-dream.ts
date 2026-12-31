/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import {
  renderAutoMemoryBody,
  type ManagedAutoMemoryEntry,
} from '@qwen-code/qwen-code-core/memory/entries.js';
import { rebuildTeamAutoMemoryIndex } from '@qwen-code/qwen-code-core/memory/indexer.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  TEAM_AUTO_MEMORY_DIRNAME,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import { validateStructuredAutoMemoryDocument } from '@qwen-code/qwen-code-core/memory/structured-scan.js';
import { getTeamMemoryShareabilityWarning } from '@qwen-code/qwen-code-core/memory/team-memory-git-status.js';
import { checkWorkspaceTeamMemorySecrets } from '@qwen-code/qwen-code-core/memory/team-memory-secret-guard.js';
import type {
  AutoMemoryTreeCategory,
  AutoMemoryType,
} from '@qwen-code/qwen-code-core/memory/types.js';
import {
  removeWorktreeNoExec,
  runWorktreeGitNoExec,
  runWorktreeStatusNoExec,
} from '@qwen-code/qwen-code-core/services/git-worktree-safe-git.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { atomicWriteFile } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { QWEN_DIR } from '@qwen-code/qwen-code-core/utils/paths.js';
import { readRuntimeWorktreeRootForRoute } from '../server/worktree-root.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type {
  SwarmBoardMessage,
  SwarmDreamConsolidationConfig,
  SwarmDreamConsolidationResult,
  SwarmMetadata,
  SwarmPlanDocument,
} from './types.js';

export const DEFAULT_SWARM_DREAM_MAX_ENTRIES = 20;
export const MIN_SWARM_DREAM_MAX_ENTRIES = 1;
export const MAX_SWARM_DREAM_MAX_ENTRIES = 50;

const TEAM_MEMORY_REL_PATH = `${QWEN_DIR}/${TEAM_AUTO_MEMORY_DIRNAME}`;
const SWARM_TEAM_MEMORY_SUBDIR = 'swarm';
const DEFAULT_DREAM_GIT_AUTHOR_NAME = 'Qwen Swarm Dream';
const DEFAULT_DREAM_GIT_AUTHOR_EMAIL = 'qwen-swarm-dream@users.noreply';

export interface ResolvedSwarmDreamConfig {
  readonly enabled: boolean;
  readonly maxEntries: number;
}

export interface SwarmDreamStopPolicy {
  readonly swarmEnabled: boolean;
  readonly teamMemoryEnabled: boolean;
  readonly dreamConfig?: SwarmDreamConsolidationConfig;
}

export interface SwarmDreamArtifacts {
  readonly swarmId: string;
  readonly meta: SwarmMetadata;
  readonly posts: readonly SwarmBoardMessage[];
  readonly plan: SwarmPlanDocument | null;
}

export interface SwarmDreamEntryCandidate {
  readonly relativePath: string;
  readonly content: string;
}

export type SwarmDreamDistiller = (
  artifacts: SwarmDreamArtifacts,
  options: { readonly maxEntries: number; readonly signal?: AbortSignal },
) => Promise<SwarmDreamEntryCandidate[]> | SwarmDreamEntryCandidate[];

export interface SwarmDreamRunOptions {
  readonly workspaceCwd: string;
  readonly artifacts: SwarmDreamArtifacts;
  readonly maxEntries?: number;
  readonly runtime?: WorkspaceRuntime;
  readonly worktreeRoot?: string;
  readonly distiller?: SwarmDreamDistiller;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export function normalizeSwarmDreamConfig(
  input?: SwarmDreamConsolidationConfig,
): ResolvedSwarmDreamConfig {
  const enabled = input?.enabled === true;
  let maxEntries = DEFAULT_SWARM_DREAM_MAX_ENTRIES;
  if (input?.maxEntries !== undefined) {
    if (
      typeof input.maxEntries !== 'number' ||
      !Number.isFinite(input.maxEntries) ||
      !Number.isInteger(input.maxEntries) ||
      input.maxEntries < MIN_SWARM_DREAM_MAX_ENTRIES ||
      input.maxEntries > MAX_SWARM_DREAM_MAX_ENTRIES
    ) {
      throw new Error(
        `\`dreamConsolidation.maxEntries\` must be an integer between ${MIN_SWARM_DREAM_MAX_ENTRIES} and ${MAX_SWARM_DREAM_MAX_ENTRIES}.`,
      );
    }
    maxEntries = input.maxEntries;
  }
  return { enabled, maxEntries };
}

function sanitizeInline(text: string, maxChars: number): string {
  const collapsed = text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (collapsed.length <= maxChars) return collapsed;
  const sliced = collapsed
    .slice(0, Math.max(1, maxChars - 1))
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  return `${sliced}…`;
}

function slugifySegment(text: string, maxChars = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxChars)
    .replace(/-+$/g, '');
  return slug || 'item';
}

function extractKeywords(
  baseKeywords: readonly string[],
  ...sources: Array<string | undefined>
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = sanitizeInline(raw, 48).toLowerCase();
    if (!cleaned || seen.has(cleaned) || result.length >= 6) return;
    seen.add(cleaned);
    result.push(cleaned);
  };
  for (const kw of baseKeywords) {
    push(kw);
  }
  for (const source of sources) {
    if (!source) continue;
    const tokens = source.match(/[a-zA-Z0-9][a-zA-Z0-9._/-]{2,31}/g) ?? [];
    for (const token of tokens) {
      if (result.length >= 6) break;
      push(token);
    }
  }
  if (result.length < 2) {
    push('swarm-finding');
  }
  return result.slice(0, 6);
}

function formatStructuredMemoryDocument(input: {
  name: string;
  description: string;
  type: AutoMemoryType;
  category: AutoMemoryTreeCategory;
  keywords: readonly string[];
  usageScenarios: readonly string[];
  entry: ManagedAutoMemoryEntry;
}): string {
  const frontmatter = stringifyYaml({
    name: sanitizeInline(input.name, 120),
    description: sanitizeInline(input.description, 240),
    type: input.type,
    category: input.category,
    keywords: input.keywords.slice(0, 6),
    usage_scenarios: input.usageScenarios
      .map((s) => sanitizeInline(s, 64))
      .filter(Boolean)
      .slice(0, 3),
  }).trimEnd();
  const body = renderAutoMemoryBody('# Memory', [input.entry]);
  return `---\n${frontmatter}\n---\n\n${body}\n`;
}

/**
 * Deterministically distill finalized Swarm artifacts (`board.jsonl`, `plan.json`)
 * into structured team-memory candidates:
 *   1. Resolved `FAIL` constraints paired with their resolving posts;
 *   2. Verified `FACT` posts carrying concrete evidence (`basis`);
 *   3. Plan work items with `status === "done"` and `verificationState === "passed"`.
 */
export function distillSwarmArtifacts(
  artifacts: SwarmDreamArtifacts,
  options?: { readonly maxEntries?: number },
): SwarmDreamEntryCandidate[] {
  const maxEntries = Math.max(
    MIN_SWARM_DREAM_MAX_ENTRIES,
    Math.min(
      MAX_SWARM_DREAM_MAX_ENTRIES,
      options?.maxEntries ?? DEFAULT_SWARM_DREAM_MAX_ENTRIES,
    ),
  );
  const swarmDir = `${SWARM_TEAM_MEMORY_SUBDIR}/${slugifySegment(artifacts.swarmId, 64)}`;
  const swarmTitle = sanitizeInline(
    artifacts.plan?.goal || artifacts.meta.title || artifacts.swarmId,
    80,
  );
  const candidates: SwarmDreamEntryCandidate[] = [];

  const resolversByFailSeq = new Map<number, SwarmBoardMessage[]>();
  for (const post of artifacts.posts) {
    for (const resolvedSeq of post.resolvesFailSeqs ?? []) {
      const list = resolversByFailSeq.get(resolvedSeq) ?? [];
      list.push(post);
      resolversByFailSeq.set(resolvedSeq, list);
    }
  }

  for (const post of artifacts.posts) {
    if (candidates.length >= maxEntries) break;
    if (post.messageType !== 'fail') continue;
    const resolvers = resolversByFailSeq.get(post.seq);
    if (!resolvers || resolvers.length === 0) continue;

    const scopeLabel = post.scope
      ? sanitizeInline(post.scope, 64)
      : 'swarm-constraint';
    const failSummary = sanitizeInline(post.text, 200);
    if (!failSummary) continue;

    const resolutionText = resolvers
      .map((r) => {
        const snippet = sanitizeInline(r.text, 160);
        const basisPart = r.basis
          ? ` (basis: ${sanitizeInline(r.basis, 120)})`
          : '';
        return `#${r.seq} @${r.agent}: ${snippet}${basisPart}`;
      })
      .join('; ');
    const whyParts = [
      `Resolved FAIL #${post.seq} from Swarm ${artifacts.swarmId}`,
      ...(post.scope ? [`scope=${sanitizeInline(post.scope, 64)}`] : []),
      ...(post.basis ? [`basis=${sanitizeInline(post.basis, 180)}`] : []),
    ];

    const relativePath = `${swarmDir}/resolved-fail-${post.seq}-${slugifySegment(scopeLabel)}.md`;
    const content = formatStructuredMemoryDocument({
      name: `Resolved failure: ${post.scope ? scopeLabel : failSummary.slice(0, 60)}`,
      description: `Avoid regression in ${scopeLabel}: ${failSummary}`,
      type: 'feedback',
      category: 'common_pitfall',
      keywords: extractKeywords(
        ['swarm', 'resolved-fail'],
        post.scope,
        failSummary,
      ),
      usageScenarios: [
        post.scope
          ? `When modifying ${sanitizeInline(post.scope, 42)}`
          : `When working near ${sanitizeInline(swarmTitle, 42)}`,
      ],
      entry: {
        summary: failSummary,
        why: whyParts.join('; '),
        howToApply: resolutionText,
      },
    });
    candidates.push({ relativePath, content });
  }

  for (const post of artifacts.posts) {
    if (candidates.length >= maxEntries) break;
    if (post.messageType !== 'fact') continue;
    const basis = post.basis?.trim();
    const factSummary = sanitizeInline(post.text, 220);
    if (!basis || !factSummary) continue;

    const scopeLabel = post.scope
      ? sanitizeInline(post.scope, 64)
      : 'verified-fact';
    const relativePath = `${swarmDir}/fact-${post.seq}-${slugifySegment(scopeLabel)}.md`;
    const content = formatStructuredMemoryDocument({
      name: `Verified fact: ${post.scope ? scopeLabel : factSummary.slice(0, 60)}`,
      description: factSummary,
      type: 'project',
      category: 'important_decision',
      keywords: extractKeywords(
        ['swarm', 'verified-fact'],
        post.scope,
        factSummary,
      ),
      usageScenarios: [
        post.scope
          ? `When working on ${sanitizeInline(post.scope, 42)}`
          : `When referencing ${sanitizeInline(swarmTitle, 42)}`,
      ],
      entry: {
        summary: factSummary,
        why: `Verified FACT #${post.seq} by @${post.agent} (Swarm ${artifacts.swarmId}): ${sanitizeInline(basis, 200)}`,
      },
    });
    candidates.push({ relativePath, content });
  }

  const workItems = Object.values(artifacts.plan?.workItems ?? {}).sort(
    (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  for (const item of workItems) {
    if (candidates.length >= maxEntries) break;
    if (item.status !== 'done' || item.verificationState !== 'passed') continue;

    const title = sanitizeInline(item.title, 100);
    if (!title) continue;
    const summaryText = item.description
      ? `${title} — ${sanitizeInline(item.description, 180)}`
      : title;
    const owners =
      item.owners.length > 0
        ? item.owners.map((o) => `@${o}`).join(', ')
        : 'unassigned';
    const itemIdHash = createHash('sha256')
      .update(item.id)
      .digest('hex')
      .slice(0, 6);
    const relativePath = `${swarmDir}/verified-item-${slugifySegment(item.id, 24)}-${itemIdHash}-${slugifySegment(title, 28)}.md`;
    const content = formatStructuredMemoryDocument({
      name: `Verified outcome: ${title}`,
      description: summaryText,
      type: 'project',
      category: 'task_summary',
      keywords: extractKeywords(['swarm', 'verified-outcome'], item.id, title),
      usageScenarios: [`When extending ${sanitizeInline(swarmTitle, 44)}`],
      entry: {
        summary: summaryText,
        why: `Verified work item "${item.id}" (status=done, verificationState=passed, owners=${owners}) in Swarm ${artifacts.swarmId} (${swarmTitle}).`,
      },
    });
    candidates.push({ relativePath, content });
  }

  return candidates;
}

function normalizeCandidateRelativePath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.includes('\\') ||
    trimmed.startsWith('/') ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return null;
  }
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  const last = segments[segments.length - 1]!;
  if (
    !last.toLowerCase().endsWith('.md') ||
    last.toLowerCase() === AUTO_MEMORY_INDEX_FILENAME.toLowerCase()
  ) {
    return null;
  }
  return segments.join('/');
}

async function ensureSafeSubdirectoryChain(
  worktreeRoot: string,
  segments: readonly string[],
): Promise<string> {
  const realRoot = await fs.realpath(worktreeRoot);
  let current = realRoot;
  for (const segment of segments) {
    const next = path.join(current, segment);
    try {
      const stat = await fs.lstat(next);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing to write team memory through symlink component "${segment}".`,
        );
      }
      if (!stat.isDirectory()) {
        throw new Error(
          `Expected directory at "${segment}" while writing team memory.`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await fs.mkdir(next);
      } else {
        throw error;
      }
    }
    current = next;
  }
  const realResolved = await fs.realpath(current);
  const expectedBase = path.join(realRoot, QWEN_DIR, TEAM_AUTO_MEMORY_DIRNAME);
  const rel = path.relative(expectedBase, realResolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing to write team memory outside "${expectedBase}" (resolved "${realResolved}").`,
    );
  }
  return current;
}

async function readGitConfigValue(
  cwd: string,
  key: string,
): Promise<string | undefined> {
  try {
    const { stdout } = await runWorktreeStatusNoExec(cwd, [
      'config',
      '--get',
      key,
    ]);
    const trimmed = stdout.trim();
    return trimmed || undefined;
  } catch {
    return undefined;
  }
}

async function readCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runWorktreeStatusNoExec(cwd, [
      'symbolic-ref',
      '--quiet',
      '--short',
      'HEAD',
    ]);
    const branch = stdout.trim();
    return branch || null;
  } catch {
    return null;
  }
}

async function isTeamMemoryDirty(gitRoot: string): Promise<boolean> {
  const { stdout } = await runWorktreeStatusNoExec(gitRoot, [
    '--no-optional-locks',
    'status',
    '--porcelain',
    // `status.showUntrackedFiles` is user config, and a fresh consolidation is
    // entirely untracked files.
    '--untracked-files=all',
    '--',
    TEAM_MEMORY_REL_PATH,
  ]);
  return stdout.trim().length > 0;
}

function buildResult(
  swarmId: string,
  startedAt: number,
  now: () => number,
  fields: Omit<
    SwarmDreamConsolidationResult,
    'schemaVersion' | 'swarmId' | 'startedAt' | 'completedAt'
  >,
): SwarmDreamConsolidationResult {
  return {
    schemaVersion: 1,
    swarmId,
    ...fields,
    startedAt,
    completedAt: now(),
  };
}

/**
 * Consolidate finalized Swarm artifacts into Git team memory (`.qwen/team-memory/`)
 * strictly inside an isolated Git worktree, validating every entry (frontmatter
 * schema + secret scan) and merging back into the live checkout exclusively via
 * `git merge --ff-only`. On any validation failure, abort, dirty team memory, or
 * branch divergence, the live checkout and live team memory remain untouched.
 */
export async function consolidateSwarmToTeamMemory(
  options: SwarmDreamRunOptions,
): Promise<SwarmDreamConsolidationResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const swarmId = options.artifacts.swarmId;
  const maxEntries = normalizeSwarmDreamConfig({
    enabled: true,
    maxEntries: options.maxEntries,
  }).maxEntries;

  let rejectedInvalidCount = 0;
  let rejectedSecretCount = 0;
  let skippedDuplicateCount = 0;

  if (options.signal?.aborted) {
    return buildResult(swarmId, startedAt, now, {
      status: 'skipped',
      reason: 'aborted',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount: 0,
      rejectedInvalidCount: 0,
      rejectedSecretCount: 0,
    });
  }

  let rawCandidates: SwarmDreamEntryCandidate[];
  try {
    const distiller = options.distiller ?? distillSwarmArtifacts;
    rawCandidates = await distiller(options.artifacts, {
      maxEntries,
      signal: options.signal,
    });
  } catch (error) {
    return buildResult(swarmId, startedAt, now, {
      status: 'failed',
      reason: 'distiller_failed',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount: 0,
      rejectedInvalidCount: 0,
      rejectedSecretCount: 0,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  if (options.signal?.aborted) {
    return buildResult(swarmId, startedAt, now, {
      status: 'skipped',
      reason: 'aborted',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount: 0,
      rejectedInvalidCount: 0,
      rejectedSecretCount: 0,
    });
  }

  if (rawCandidates.length === 0) {
    return buildResult(swarmId, startedAt, now, {
      status: 'noop',
      reason: 'no_verified_findings',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount: 0,
      rejectedInvalidCount: 0,
      rejectedSecretCount: 0,
    });
  }

  const validatedCandidates: SwarmDreamEntryCandidate[] = [];
  const seenPaths = new Set<string>();
  for (const candidate of rawCandidates.slice(0, maxEntries)) {
    const normalizedPath = normalizeCandidateRelativePath(
      candidate.relativePath,
    );
    if (!normalizedPath) {
      rejectedInvalidCount += 1;
      continue;
    }
    if (seenPaths.has(normalizedPath)) {
      skippedDuplicateCount += 1;
      continue;
    }
    const validation = validateStructuredAutoMemoryDocument(candidate.content);
    if (!validation.valid) {
      rejectedInvalidCount += 1;
      continue;
    }
    const virtualTarget = path.join(
      options.workspaceCwd,
      QWEN_DIR,
      TEAM_AUTO_MEMORY_DIRNAME,
      normalizedPath,
    );
    const secretError = checkWorkspaceTeamMemorySecrets(
      virtualTarget,
      candidate.content,
      options.workspaceCwd,
    );
    if (secretError) {
      rejectedSecretCount += 1;
      continue;
    }
    seenPaths.add(normalizedPath);
    validatedCandidates.push({
      relativePath: normalizedPath,
      content: candidate.content,
    });
  }

  if (validatedCandidates.length === 0) {
    return buildResult(swarmId, startedAt, now, {
      status:
        rejectedInvalidCount > 0 || rejectedSecretCount > 0
          ? 'skipped'
          : 'noop',
      reason:
        rejectedInvalidCount > 0 || rejectedSecretCount > 0
          ? 'all_candidates_rejected'
          : 'no_verified_findings',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount,
      rejectedInvalidCount,
      rejectedSecretCount,
    });
  }

  let gitRoot: string;
  try {
    const { stdout } = await runWorktreeStatusNoExec(options.workspaceCwd, [
      'rev-parse',
      '--show-toplevel',
    ]);
    gitRoot = stdout.trim();
    if (!gitRoot) {
      throw new Error('empty git root');
    }
  } catch {
    return buildResult(swarmId, startedAt, now, {
      status: 'skipped',
      reason: 'not_a_git_repo',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount,
      rejectedInvalidCount,
      rejectedSecretCount,
    });
  }

  let baseSha: string;
  try {
    const { stdout } = await runWorktreeStatusNoExec(gitRoot, [
      'rev-parse',
      '--verify',
      'HEAD',
    ]);
    baseSha = stdout.trim();
    if (!baseSha) throw new Error('empty HEAD');
  } catch {
    return buildResult(swarmId, startedAt, now, {
      status: 'skipped',
      reason: 'unborn_head',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount,
      rejectedInvalidCount,
      rejectedSecretCount,
    });
  }

  const targetBranch = await readCurrentBranch(gitRoot);
  if (!targetBranch) {
    return buildResult(swarmId, startedAt, now, {
      status: 'skipped',
      reason: 'detached_head',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount,
      rejectedInvalidCount,
      rejectedSecretCount,
    });
  }

  const key = createHash('sha256').update(swarmId).digest('hex').slice(0, 12);
  const nonce = randomUUID().slice(0, 8);
  const slug = `swarm-dream-${key}-${nonce}`;
  const branchName = `swarm-dream/${key}-${nonce}`;

  let git: GitWorktreeService | undefined;
  let worktreePath: string | undefined;
  let branchCreated = false;
  try {
    // Inside the guard so a rejecting probe reports `failed` instead of
    // rejecting past the documented result union.
    const shareabilityWarning = getTeamMemoryShareabilityWarning(gitRoot);
    if (shareabilityWarning && /git-ignored/i.test(shareabilityWarning)) {
      return buildResult(swarmId, startedAt, now, {
        status: 'skipped',
        reason: 'team_memory_git_ignored',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    if (await isTeamMemoryDirty(gitRoot)) {
      return buildResult(swarmId, startedAt, now, {
        status: 'conflict',
        reason: 'live_team_memory_dirty',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    const resolvedWorktreeRoot =
      options.worktreeRoot ??
      (options.runtime
        ? readRuntimeWorktreeRootForRoute(options.runtime).normalized
        : undefined);

    git = new GitWorktreeService(gitRoot, {
      ...(resolvedWorktreeRoot ? { worktreeRoot: resolvedWorktreeRoot } : {}),
    });
    const created = await git.createUserWorktree(slug, baseSha, {
      branchName,
      carryDirtyState: false,
      safeGitExecution: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!created.success || !created.worktree) {
      return buildResult(swarmId, startedAt, now, {
        status: 'failed',
        reason: 'worktree_create_failed',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
        error: created.error ?? 'Failed to create isolated Dream worktree.',
      });
    }
    worktreePath = created.worktree.path;
    branchCreated = true;

    if (options.signal?.aborted) {
      return buildResult(swarmId, startedAt, now, {
        status: 'skipped',
        reason: 'aborted',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    const writtenFiles: string[] = [];
    for (const candidate of validatedCandidates) {
      const segments = candidate.relativePath.split('/');
      const dirSegments = [
        QWEN_DIR,
        TEAM_AUTO_MEMORY_DIRNAME,
        ...segments.slice(0, -1),
      ];
      const safeDir = await ensureSafeSubdirectoryChain(
        worktreePath,
        dirSegments,
      );
      const targetPath = path.join(safeDir, segments[segments.length - 1]!);
      const targetStat = await fs.lstat(targetPath).catch((err) => {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      });
      if (targetStat?.isSymbolicLink()) {
        throw new Error(
          `Refusing to read or overwrite symlinked team memory file "${candidate.relativePath}".`,
        );
      }
      const existing = targetStat
        ? await fs.readFile(targetPath, 'utf8')
        : null;
      if (existing === candidate.content) {
        skippedDuplicateCount += 1;
        continue;
      }
      await atomicWriteFile(targetPath, candidate.content, {
        encoding: 'utf-8',
        noFollow: true,
      });
      writtenFiles.push(candidate.relativePath);
    }

    if (writtenFiles.length === 0) {
      return buildResult(swarmId, startedAt, now, {
        status: 'noop',
        reason: 'already_consolidated',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    await rebuildTeamAutoMemoryIndex(worktreePath);

    for (const rel of writtenFiles) {
      const writtenAbs = path.join(
        worktreePath,
        QWEN_DIR,
        TEAM_AUTO_MEMORY_DIRNAME,
        rel,
      );
      const persisted = await fs.readFile(writtenAbs, 'utf8');
      if (!validateStructuredAutoMemoryDocument(persisted).valid) {
        throw new Error(
          `Post-write validation failed for distilled team memory "${rel}".`,
        );
      }
      const secretErr = checkWorkspaceTeamMemorySecrets(
        writtenAbs,
        persisted,
        worktreePath,
      );
      if (secretErr) {
        throw new Error(secretErr);
      }
    }

    if (options.signal?.aborted) {
      return buildResult(swarmId, startedAt, now, {
        status: 'skipped',
        reason: 'aborted',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    const worktreeStatus = await runWorktreeStatusNoExec(worktreePath, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      // The entries just written are untracked here, and a user
      // `status.showUntrackedFiles=no` would otherwise report no diff.
      '--untracked-files=all',
      '--',
      TEAM_MEMORY_REL_PATH,
    ]);
    if (!worktreeStatus.stdout.trim()) {
      return buildResult(swarmId, startedAt, now, {
        status: 'noop',
        reason: 'no_diff',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    await runWorktreeGitNoExec(worktreePath, [
      'add',
      '--',
      TEAM_MEMORY_REL_PATH,
    ]);

    const [hasUserName, hasUserEmail] = await Promise.all([
      readGitConfigValue(worktreePath, 'user.name'),
      readGitConfigValue(worktreePath, 'user.email'),
    ]);
    const commitArgs: string[] = [];
    if (!hasUserName) {
      commitArgs.push('-c', `user.name=${DEFAULT_DREAM_GIT_AUTHOR_NAME}`);
    }
    if (!hasUserEmail) {
      commitArgs.push('-c', `user.email=${DEFAULT_DREAM_GIT_AUTHOR_EMAIL}`);
    }
    commitArgs.push(
      'commit',
      '--no-gpg-sign',
      '-m',
      `chore(team-memory): consolidate Swarm ${swarmId} findings`,
      '--',
      TEAM_MEMORY_REL_PATH,
    );
    await runWorktreeGitNoExec(worktreePath, commitArgs);

    const committedFilesOut = await runWorktreeStatusNoExec(worktreePath, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      'HEAD',
    ]);
    const committedFiles = committedFilesOut.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const unexpectedFile = committedFiles.find(
      (file) => !file.startsWith(`${TEAM_MEMORY_REL_PATH}/`),
    );
    if (unexpectedFile) {
      throw new Error(
        `Dream consolidation refused commit touching path outside ${TEAM_MEMORY_REL_PATH}: "${unexpectedFile}".`,
      );
    }
    // `git add` exits 0 while silently skipping paths matched by a nested
    // ignore rule, so the written entries must be checked against the commit.
    const committedSet = new Set(committedFiles);
    const uncommittedEntry = writtenFiles.find(
      (rel) => !committedSet.has(`${TEAM_MEMORY_REL_PATH}/${rel}`),
    );
    if (uncommittedEntry) {
      throw new Error(
        `Dream consolidation wrote "${uncommittedEntry}" but the commit does not contain it.`,
      );
    }

    if (options.signal?.aborted) {
      return buildResult(swarmId, startedAt, now, {
        status: 'skipped',
        reason: 'aborted',
        entryCount: 0,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    const currentBranchNow = await readCurrentBranch(gitRoot);
    if (currentBranchNow !== targetBranch) {
      return buildResult(swarmId, startedAt, now, {
        status: 'conflict',
        reason: 'branch_changed',
        entryCount: writtenFiles.length,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    if (await isTeamMemoryDirty(gitRoot)) {
      return buildResult(swarmId, startedAt, now, {
        status: 'conflict',
        reason: 'live_team_memory_dirty',
        entryCount: writtenFiles.length,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
      });
    }

    try {
      await runWorktreeGitNoExec(gitRoot, ['merge', '--ff-only', branchName]);
    } catch (mergeError) {
      return buildResult(swarmId, startedAt, now, {
        status: 'conflict',
        reason: 'ff_only_rejected',
        entryCount: writtenFiles.length,
        writtenFiles: [],
        skippedDuplicateCount,
        rejectedInvalidCount,
        rejectedSecretCount,
        error:
          mergeError instanceof Error ? mergeError.message : String(mergeError),
      });
    }

    const { stdout: mergedShaOut } = await runWorktreeStatusNoExec(gitRoot, [
      'rev-parse',
      'HEAD',
    ]);
    const mergedCommitSha = mergedShaOut.trim() || undefined;

    return buildResult(swarmId, startedAt, now, {
      status: 'merged',
      entryCount: writtenFiles.length,
      writtenFiles,
      skippedDuplicateCount,
      rejectedInvalidCount,
      rejectedSecretCount,
      ...(mergedCommitSha ? { mergedCommitSha } : {}),
    });
  } catch (error) {
    return buildResult(swarmId, startedAt, now, {
      status: 'failed',
      reason: 'consolidation_failed',
      entryCount: 0,
      writtenFiles: [],
      skippedDuplicateCount,
      rejectedInvalidCount,
      rejectedSecretCount,
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (worktreePath) {
      await removeWorktreeNoExec(gitRoot, worktreePath, true).catch(() => {});
      await git?.removeCustomWorktreeExcludeRule(slug).catch(() => {});
    }
    if (branchCreated) {
      await runWorktreeGitNoExec(gitRoot, ['branch', '-D', branchName]).catch(
        () => {},
      );
    }
  }
}
