/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  isMap,
  isNode,
  parseDocument,
  visit,
  type Document,
  type Node,
} from 'yaml';
import { deriveConfig, type Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { runForkedAgent } from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import { stringify as stringifyYaml } from '../utils/yaml-parser.js';
import {
  rebuildAutoMemoryIndexAtRoot,
  rebuildProjectMemoryIndexLocked,
  rebuildTeamAutoMemoryIndex,
  recoverProjectMemoryIndex,
} from './indexer.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getProjectAutoMemoryRoots,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  getMemoryRootTrustedAnchor,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryFile } from './trusted-memory-filesystem.js';
import {
  createCooperativeYielder,
  invalidateMemoryMetadataCorpusStatusCache,
  listTrustedMemoryMarkdownFilesCached,
  lookupCachedCorpusStatus,
  MAX_WITNESS_LEGACY_FILES,
  storeCachedCorpusStatus,
  type CorpusRootWatchEntry,
  type CorpusWitnessFileEntry,
  type DirectoryStatFingerprint,
} from './recall-scan-cache.js';
import {
  getCachedStructuredMemoryFile,
  setCachedStructuredMemoryFile,
  statPathFingerprint,
} from './memory-bootstrap-cache.js';
import {
  parseAutoMemoryTopicDocument,
  scanAutoMemorySnapshot,
  validateStructuredAutoMemoryDocument,
  type ScannedAutoMemoryDocument,
  type StructuredAutoMemoryValidation,
} from './structured-scan.js';
import {
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_TYPES,
  type AutoMemoryScope,
} from './types.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';
import { MEMORY_METADATA_ITEM_BOUNDS } from './prompt.js';
import {
  markProjectMemoryIndexPendingLocked,
  withProjectMemoryCommit,
} from './project-commit.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_MIGRATION');

const MAX_FILES_PER_RUN = 10;
const MAX_BODY_CHARS_PER_RUN = 40_000;

export type MetadataMigrationScope = AutoMemoryScope;

export interface MemoryMetadataMigrationCandidate {
  scope: AutoMemoryScope;
  root: string;
  filePath: string;
  relativePath: string;
  content: string;
  sourceHash: string;
  bodyChars: number;
}

export interface MemoryMetadataCorpusStatus {
  ready: boolean;
  revision: string;
  files: number;
  legacyFiles: number;
  legacyByScope: Record<AutoMemoryScope, number>;
}

export interface GeneratedMemoryMetadata {
  relativePath: string;
  sourceHash: string;
  name: string;
  description: string;
  type: string;
  category: string;
  keywords: string[];
  usage_scenarios: string[];
}

interface MemoryMetadataMigrationResult {
  filesScanned: number;
  legacyFiles: number;
  remainingLegacyFiles: number;
  attempted: number;
  committed: number;
  conflicts: number;
  failed: number;
  agentDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  indexRebuildError?: string;
}

interface GeneratedMemoryMetadataWithUsage {
  metadata: GeneratedMemoryMetadata;
  durationMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

type GenerateMetadata = (
  config: Config,
  candidate: MemoryMetadataMigrationCandidate,
  vocabulary: string,
  abortSignal?: AbortSignal,
  /** Frontmatter fields whose previous generated values failed validation. */
  validationFeedback?: readonly string[],
) => Promise<GeneratedMemoryMetadata | GeneratedMemoryMetadataWithUsage>;

interface FrontmatterParts {
  frontmatter: string;
  suffix: string;
  lineEnding: '\n' | '\r\n';
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function splitFrontmatter(filePath: string, content: string): FrontmatterParts {
  const match = content.match(/^---(\r?\n)([\s\S]*?)(\r?\n---)([\s\S]*)$/);
  const document = match ? parseDocument(match[2], { schema: 'core' }) : null;
  if (
    match &&
    (parseAutoMemoryTopicDocument(filePath, content) !== null ||
      // The same predicate validateStructuredAutoMemoryDocument uses to
      // classify a head as splicable rather than frontmatter-malformed
      // (scan.ts): the two must agree exactly, or a candidate whose keys all
      // parse to null is spliced as if it had no frontmatter and the
      // original block lands inside the body.
      (document?.errors.length === 0 && isMap(document.contents)))
  ) {
    return {
      frontmatter: match[2],
      suffix: match[4],
      lineEnding: match[1] === '\r\n' ? '\r\n' : '\n',
    };
  }
  const lineEnding = content.includes('\r\n') ? '\r\n' : '\n';
  return {
    frontmatter: '',
    suffix: `${lineEnding}${content}`,
    lineEnding,
  };
}

function isPinnedMemoryPath(relativePath: string): boolean {
  return (
    relativePath.split('/')[0]?.toLowerCase() ===
    AUTO_MEMORY_PINNED_DIRNAME.toLowerCase()
  );
}

async function listMemoryFiles(
  root: string,
  onUnreadableDir?: (relativeDir: string) => void,
  owner?: ProjectMemoryOwner,
) {
  const listed = await listTrustedMemoryMarkdownFilesCached(
    root,
    getMemoryRootTrustedAnchor(root, owner),
    AUTO_MEMORY_INDEX_FILENAME,
    { onUnreadableDir },
  );
  return listed.files.filter(
    ({ relativePath }) => !isPinnedMemoryPath(relativePath),
  );
}

export async function scanMemoryMetadataMigrationCandidates(
  root: string,
  scope: AutoMemoryScope,
  abortSignal?: AbortSignal,
  owner?: ProjectMemoryOwner,
): Promise<MemoryMetadataMigrationCandidate[]> {
  const candidates: MemoryMetadataMigrationCandidate[] = [];
  for (const {
    relativePath,
    resolvedPath: trustedFile,
  } of await listMemoryFiles(root, undefined, owner)) {
    // The scan reads every file in the corpus; let a shutdown cancel it
    // instead of holding the exit window hostage.
    abortSignal?.throwIfAborted();
    const filePath = path.join(root, relativePath);
    let content: string;
    try {
      content = await fs.readFile(trustedFile, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const validation = validateStructuredAutoMemoryDocument(content);
    if (
      validation.valid ||
      validation.missingOrInvalidFields.includes('frontmatter-malformed')
    ) {
      continue;
    }
    const parts = splitFrontmatter(filePath, content);
    candidates.push({
      scope,
      root,
      filePath,
      relativePath,
      content,
      sourceHash: hash(content),
      bodyChars: parts.suffix.length,
    });
  }
  return candidates;
}

export function getProjectMetadataMigrationRoots(
  projectRoot: string,
  trustedProject = true,
  owner?: ProjectMemoryOwner,
): string[] {
  return getProjectAutoMemoryRoots(projectRoot, trustedProject, owner);
}

export async function scanMemoryMetadataCorpusStatus(params: {
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  teamMemoryEnabled: boolean;
  trustedProject: boolean;
}): Promise<MemoryMetadataCorpusStatus> {
  const roots: Array<{
    root: string;
    scope: AutoMemoryScope;
    trustedAnchor: string;
  }> = [
    ...getProjectMetadataMigrationRoots(
      params.projectRoot,
      params.trustedProject,
      params.projectMemoryOwner,
    ).map((root) => ({
      root,
      scope: 'project' as const,
      trustedAnchor: getMemoryRootTrustedAnchor(
        root,
        params.projectMemoryOwner,
      ),
    })),
    {
      root: getUserAutoMemoryRoot(),
      scope: 'user' as const,
      trustedAnchor: getMemoryRootTrustedAnchor(
        getUserAutoMemoryRoot(),
        params.projectMemoryOwner,
      ),
    },
  ];
  if (params.teamMemoryEnabled && params.trustedProject) {
    const teamRoot = getTeamAutoMemoryRoot(params.projectRoot);
    roots.push({
      root: teamRoot,
      scope: 'team',
      trustedAnchor: getMemoryRootTrustedAnchor(
        teamRoot,
        params.projectMemoryOwner,
      ),
    });
  }

  const corpusCacheKey = roots
    .map((entry) => `${entry.scope}\0${entry.root}\0${entry.trustedAnchor}`)
    .join('\n');
  const cachedStatus = await lookupCachedCorpusStatus(corpusCacheKey);
  if (cachedStatus) {
    return cachedStatus;
  }

  const scanStartedAtMs = Date.now();
  // An unreadable (EACCES) subdirectory is skipped by the walk, so its
  // legacy files are invisible here — the corpus must not report ready
  // (which would trigger the one-way legacy -> structured switch) while
  // part of it could not be scanned.
  let unreadableDirs = 0;
  const CORPUS_SCAN_CONCURRENCY = 32;
  const maybeYield = createCooperativeYielder(32, 128);
  const scannedRoots = await Promise.all(
    roots.map(async ({ root, scope, trustedAnchor }) => {
      const listed = await listTrustedMemoryMarkdownFilesCached(
        root,
        trustedAnchor,
        AUTO_MEMORY_INDEX_FILENAME,
        {
          onUnreadableDir: () => {
            unreadableDirs += 1;
          },
        },
      );
      const rootWatch: CorpusRootWatchEntry = {
        scope,
        root,
        trustedAnchor,
        exists: listed.exists,
        resolvedRoot: listed.resolvedRoot,
      };
      const entries = listed.files.filter(
        ({ relativePath }) => !isPinnedMemoryPath(relativePath),
      );
      const files: Array<{
        scope: AutoMemoryScope;
        root: string;
        sourceHash: string;
        legacy: boolean;
        witness?: CorpusWitnessFileEntry;
      }> = [];
      let nextIndex = 0;
      const workerCount = Math.min(CORPUS_SCAN_CONCURRENCY, entries.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < entries.length) {
          const entry = entries[nextIndex++]!;
          const { relativePath, resolvedPath } = entry;
          let statFp;
          try {
            statFp = await statPathFingerprint(resolvedPath);
          } catch {
            statFp = undefined;
          }
          if (statFp && !statFp.exists) {
            continue;
          }
          if (statFp && statFp.exists && !statFp.isDirectory) {
            const cached = getCachedStructuredMemoryFile(
              resolvedPath,
              relativePath,
              statFp,
            );
            if (cached) {
              files.push({
                scope,
                root,
                sourceHash: cached.sourceHash,
                legacy: cached.legacy,
                ...(cached.legacy
                  ? { witness: { resolvedPath, stat: statFp } }
                  : {}),
              });
              await maybeYield(false);
              continue;
            }
          }
          let content: string;
          try {
            content = await fs.readFile(resolvedPath, 'utf-8');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
          const validation = validateStructuredAutoMemoryDocument(content);
          const sourceHash = hash(`${relativePath}\0${content}`);
          // A frontmatter-malformed file is unmigratable (the candidate scan
          // excludes it) and invisible to recall either way; counting it as
          // legacy would pin the corpus to legacy mode forever.
          const legacy =
            !validation.valid &&
            !validation.missingOrInvalidFields.includes(
              'frontmatter-malformed',
            );
          if (statFp && statFp.exists && !statFp.isDirectory) {
            setCachedStructuredMemoryFile(resolvedPath, relativePath, statFp, {
              sourceHash,
              legacy,
            });
          }
          files.push({
            scope,
            root,
            sourceHash,
            legacy,
            ...(legacy && statFp && statFp.exists && !statFp.isDirectory
              ? { witness: { resolvedPath, stat: statFp } }
              : {}),
          });
          await maybeYield(true);
        }
      });
      await Promise.all(workers);
      return {
        files,
        rootWatch,
        directories: listed.exists ? listed.directories : [],
      };
    }),
  );
  const allRootsCacheable = scannedRoots.every(
    (scanned) => scanned.directories !== undefined,
  );
  const rootWatches = scannedRoots.map((scanned) => scanned.rootWatch);
  const watchedDirectories: DirectoryStatFingerprint[] = scannedRoots.flatMap(
    (scanned) => scanned.directories ?? [],
  );
  const allFiles = scannedRoots.flatMap((scanned) => scanned.files);
  const allCandidates = allFiles.filter((file) => file.legacy);
  const legacyByScope: Record<AutoMemoryScope, number> = {
    project: 0,
    user: 0,
    team: 0,
  };
  for (const candidate of allCandidates) {
    legacyByScope[candidate.scope] += 1;
  }
  const revision = hash(
    allFiles
      .map((file) => `${file.scope}\0${file.root}\0${file.sourceHash}`)
      .sort()
      .join('\0'),
  );
  const status: MemoryMetadataCorpusStatus = {
    ready: allCandidates.length === 0 && unreadableDirs === 0,
    revision,
    files: allFiles.length,
    legacyFiles: allCandidates.length,
    legacyByScope,
  };

  if (!status.ready && unreadableDirs === 0 && allRootsCacheable) {
    const witnesses: CorpusWitnessFileEntry[] = [];
    const seenPaths = new Set<string>();
    const seenScopes = new Set<AutoMemoryScope>();
    for (const candidate of allCandidates) {
      if (witnesses.length >= MAX_WITNESS_LEGACY_FILES) break;
      if (
        !candidate.witness ||
        seenScopes.has(candidate.scope) ||
        seenPaths.has(candidate.witness.resolvedPath)
      ) {
        continue;
      }
      seenScopes.add(candidate.scope);
      seenPaths.add(candidate.witness.resolvedPath);
      witnesses.push(candidate.witness);
    }
    for (const candidate of allCandidates) {
      if (witnesses.length >= MAX_WITNESS_LEGACY_FILES) break;
      if (!candidate.witness || seenPaths.has(candidate.witness.resolvedPath)) {
        continue;
      }
      seenPaths.add(candidate.witness.resolvedPath);
      witnesses.push(candidate.witness);
    }
    if (witnesses.length > 0) {
      storeCachedCorpusStatus(
        corpusCacheKey,
        {
          roots: rootWatches,
          directories: watchedDirectories,
          witnesses,
          status,
        },
        scanStartedAtMs,
      );
    }
  }

  return status;
}

const OWNED_FRONTMATTER_KEYS = [
  'name',
  'description',
  'type',
  'category',
  'keywords',
  'usage_scenarios',
] as const;

interface MergedMetadata {
  content: string;
  validation: StructuredAutoMemoryValidation;
}

function isAnchorReferenced(document: Document, node: Node): boolean {
  let referenced = false;
  visit(document, {
    Alias: (_key, alias) => {
      if (alias.resolve(document) === node) {
        referenced = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return referenced;
}

function mergeMetadata(
  candidate: MemoryMetadataMigrationCandidate,
  metadata: GeneratedMemoryMetadata,
): MergedMetadata | null {
  if (
    metadata.relativePath !== candidate.relativePath ||
    metadata.sourceHash !== candidate.sourceHash
  ) {
    return null;
  }
  const parts = splitFrontmatter(candidate.filePath, candidate.content);
  let renderedYaml: string | undefined;
  if (parts.frontmatter.trim()) {
    // Splice the owned keys through the YAML CST so hand-maintained comments,
    // anchors, quoting, key order, and unknown fields survive untouched;
    // a parse -> stringify round-trip would rewrite the whole document.
    const document = parseDocument(parts.frontmatter, { schema: 'core' });
    if (document.errors.length === 0) {
      try {
        const { missingOrInvalidFields } = validateStructuredAutoMemoryDocument(
          candidate.content,
        );
        for (const key of OWNED_FRONTMATTER_KEYS) {
          if (!missingOrInvalidFields.includes(key)) continue;
          const previous = document.get(key, true);
          if (
            isNode(previous) &&
            'anchor' in previous &&
            previous.anchor &&
            isAnchorReferenced(document, previous)
          ) {
            return null;
          }
          document.set(key, document.createNode(metadata[key]));
        }
        renderedYaml = document.toString();
      } catch {
        renderedYaml = undefined;
      }
    }
  }
  if (renderedYaml === undefined) {
    if (parts.frontmatter.trim()) {
      // Frontmatter only the lenient parser accepts (e.g. tab indentation):
      // rebuilding it from parseYaml's best-effort result would rewrite
      // comments, anchors, block scalars, and other non-owned fields into
      // wrong values. Refuse — the file stays byte-identical and is counted
      // as failed, never silently committed with rewritten user data.
      return null;
    }
    const frontmatter: Record<string, unknown> = {};
    for (const key of OWNED_FRONTMATTER_KEYS) {
      frontmatter[key] = metadata[key];
    }
    renderedYaml = stringifyYaml(frontmatter);
  }
  const normalizedYaml = renderedYaml
    .trimEnd()
    .replaceAll('\n', parts.lineEnding);
  const merged = `---${parts.lineEnding}${normalizedYaml}${parts.lineEnding}---${parts.suffix}`;
  return {
    content: merged,
    validation: validateStructuredAutoMemoryDocument(merged),
  };
}

class MigrationConflictError extends Error {}

export async function commitMigratedMemoryMetadata(
  candidate: MemoryMetadataMigrationCandidate,
  metadata: GeneratedMemoryMetadata,
  canCommit: () => boolean = () => true,
  owner?: ProjectMemoryOwner,
): Promise<'committed' | 'conflict' | 'invalid'> {
  const merged = mergeMetadata(candidate, metadata);
  if (!merged || !merged.validation.valid) return 'invalid';
  const commit = async (): Promise<'committed' | 'conflict'> => {
    if (!canCommit()) return 'conflict';
    const trustedFile = await resolveTrustedMemoryFile(
      candidate.root,
      getMemoryRootTrustedAnchor(candidate.root, owner),
      candidate.relativePath,
    );
    if (
      !trustedFile ||
      (await fs.realpath(candidate.filePath).catch(() => undefined)) !==
        trustedFile
    ) {
      return 'conflict';
    }
    const current = await fs.readFile(trustedFile, 'utf-8').catch(() => null);
    if (current === null || hash(current) !== candidate.sourceHash) {
      return 'conflict';
    }
    if (candidate.scope === 'project') {
      await markProjectMemoryIndexPendingLocked(candidate.root, owner);
    }
    try {
      await atomicWriteFile(trustedFile, merged.content, {
        encoding: 'utf-8',
        noFollow: true,
        assertCanCommit: () => {
          if (!canCommit()) throw new MigrationConflictError();
          let latest: string;
          try {
            latest = fsSync.readFileSync(trustedFile, 'utf-8');
          } catch {
            throw new MigrationConflictError();
          }
          if (hash(latest) !== candidate.sourceHash) {
            throw new MigrationConflictError();
          }
        },
      });
    } catch (error) {
      if (error instanceof MigrationConflictError) return 'conflict';
      throw error;
    }
    if (candidate.scope === 'project') {
      try {
        await rebuildProjectMemoryIndexLocked(candidate.root, owner);
      } catch (error) {
        debugLogger.warn(
          'Topic metadata was saved but index repair is pending:',
          error,
        );
      }
    }
    invalidateMemoryMetadataCorpusStatusCache();
    return 'committed';
  };
  return candidate.scope === 'project'
    ? withProjectMemoryCommit(candidate.root, commit, owner)
    : commit();
}

function parseAgentMetadata(text: string | undefined): GeneratedMemoryMetadata {
  const trimmed = text?.trim() ?? '';
  const json = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
    : trimmed;
  return JSON.parse(json) as GeneratedMemoryMetadata;
}

async function generateMemoryMetadataWithAgent(
  config: Config,
  candidate: MemoryMetadataMigrationCandidate,
  vocabulary: string,
  abortSignal?: AbortSignal,
  validationFeedback?: readonly string[],
): Promise<GeneratedMemoryMetadataWithUsage> {
  const startedAt = Date.now();
  const agentConfig = deriveConfig(config, {
    getAutoMemoryPrompt: () => '',
    getUserMemory: () => '',
  });
  const result = await runForkedAgent({
    name: 'managed-memory-metadata-migrator',
    config: agentConfig,
    systemPrompt: [
      'Generate complete retrieval metadata for exactly one managed memory file.',
      'Return one JSON object only. Do not call tools or rewrite the body.',
      'Keep existing valid metadata unchanged; fill only missing or invalid fields.',
      `type must be one of: ${AUTO_MEMORY_TYPES.join(', ')}`,
      `category must be one of: ${AUTO_MEMORY_TREE_CATEGORIES.join(', ')}`,
      'Use 2-6 discriminative keywords or short phrases and 1-3 usage_scenarios.',
      MEMORY_METADATA_ITEM_BOUNDS,
    ].join('\n'),
    taskPrompt: [
      `relativePath: ${candidate.relativePath}`,
      `sourceHash: ${candidate.sourceHash}`,
      '',
      vocabulary,
      '',
      ...(validationFeedback?.length
        ? [
            `The previous metadata was rejected; fix these fields: ${validationFeedback.join(', ')}. ${MEMORY_METADATA_ITEM_BOUNDS}`,
            '',
          ]
        : []),
      'Return: {"relativePath","sourceHash","name","description","type","category","keywords","usage_scenarios"}',
      '',
      '<memory-file>',
      candidate.content,
      '</memory-file>',
    ].join('\n'),
    maxTurns: 1,
    maxTimeMinutes: config.getMemoryAgentTimeoutMinutes() ?? 10,
    tools: [],
    abortSignal,
    suppressChatRecording: true,
  });
  if (result.status !== 'completed') {
    // No cancelled arm: the caller only rethrows this on an aborted
    // signal, and the manager then logs a cancelled event without the
    // message, so the text would never reach anyone.
    throw new Error(
      terminateReasonMessage(
        result.terminateReason,
        'Metadata migration agent failed',
      ),
    );
  }
  return {
    metadata: parseAgentMetadata(result.finalText),
    durationMs: Date.now() - startedAt,
    usage: result.usage ?? {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
  };
}

export async function runMemoryMetadataMigration(params: {
  config: Config;
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  root?: string;
  roots?: readonly string[];
  scope: MetadataMigrationScope;
  abortSignal?: AbortSignal;
  generateMetadata?: GenerateMetadata;
}): Promise<MemoryMetadataMigrationResult> {
  const owner =
    params.projectMemoryOwner ?? params.config.getProjectMemoryOwner?.();
  const generateMetadata =
    params.generateMetadata ?? generateMemoryMetadataWithAgent;
  const result: MemoryMetadataMigrationResult = {
    filesScanned: 0,
    legacyFiles: 0,
    remainingLegacyFiles: 0,
    attempted: 0,
    committed: 0,
    conflicts: 0,
    failed: 0,
    agentDurationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  };
  let bodyChars = 0;
  const roots = params.roots ?? (params.root ? [params.root] : []);
  await Promise.all(
    roots.map(async (root) => {
      const indexPath = path.join(root, AUTO_MEMORY_INDEX_FILENAME);
      const stats = await fs.lstat(indexPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          return undefined;
        throw error;
      });
      if (stats?.isSymbolicLink()) {
        throw new Error(
          `Refusing metadata migration while ${indexPath} is a symlink`,
        );
      }
    }),
  );
  result.filesScanned = (
    await Promise.all(
      roots.map((root) => listMemoryFiles(root, undefined, owner)),
    )
  ).reduce((count, files) => count + files.length, 0);
  const initialCandidates = (
    await Promise.all(
      roots.map((root) =>
        scanMemoryMetadataMigrationCandidates(
          root,
          params.scope,
          params.abortSignal,
          owner,
        ),
      ),
    )
  ).flat();
  result.legacyFiles = initialCandidates.length;
  result.remainingLegacyFiles = result.legacyFiles;
  const candidates = initialCandidates;
  // The vocabulary corpus is only rendered inside the candidate loop; a
  // no-op run (the steady state once a corpus is migrated) must not pay
  // for a full-corpus scan.
  const docs: ScannedAutoMemoryDocument[] =
    candidates.length === 0
      ? []
      : params.scope === 'project'
        ? (
            await scanAutoMemorySnapshot(params.projectRoot, {
              scopes: ['project'],
              projectMemoryOwner: owner,
              trustedProject: params.config.isTrustedFolder?.() ?? false,
              uncapped: true,
            })
          ).docs
        : params.scope === 'user'
          ? (
              await scanAutoMemorySnapshot(params.projectRoot, {
                scopes: ['user'],
                uncapped: true,
              })
            ).docs
          : (
              await scanAutoMemorySnapshot(params.projectRoot, {
                scopes: ['team'],
                teamMemoryEnabled: true,
                trustedProject: true,
                uncapped: true,
              })
            ).docs;
  const committedRoots = new Set<string>();
  const trustMustRemain =
    params.scope !== 'user' && (params.config.isTrustedFolder?.() ?? true);
  const canCommit = () =>
    !trustMustRemain || (params.config.isTrustedFolder?.() ?? true);
  const rebuildIndexes = async (
    indexRoots: readonly string[],
  ): Promise<void> => {
    if (!canCommit() || indexRoots.length === 0) return;
    if (params.scope === 'team') {
      await rebuildTeamAutoMemoryIndex(params.projectRoot);
    } else if (params.scope === 'project') {
      await Promise.all(
        indexRoots.map((root) => recoverProjectMemoryIndex(root, owner)),
      );
    } else {
      await Promise.all(
        indexRoots.map((root) =>
          rebuildAutoMemoryIndexAtRoot(root, params.scope),
        ),
      );
    }
  };

  for (const candidate of candidates) {
    if (result.attempted >= MAX_FILES_PER_RUN) break;
    if (params.abortSignal?.aborted) {
      await rebuildIndexes([...committedRoots]);
      throw new DOMException('Metadata migration aborted.', 'AbortError');
    }
    const parts = splitFrontmatter(candidate.filePath, candidate.content);
    if (parts.frontmatter.trim()) {
      const document = parseDocument(parts.frontmatter, { schema: 'core' });
      const { missingOrInvalidFields } = validateStructuredAutoMemoryDocument(
        candidate.content,
      );
      // These refusals cannot be repaired by generated metadata; do not spend
      // model calls or starve later candidates on them.
      if (
        document.errors.length ||
        OWNED_FRONTMATTER_KEYS.some((key) => {
          if (!missingOrInvalidFields.includes(key)) return false;
          const node = document.get(key, true);
          return (
            isNode(node) &&
            'anchor' in node &&
            !!node.anchor &&
            isAnchorReferenced(document, node)
          );
        })
      ) {
        result.failed += 1;
        continue;
      }
    }
    if (
      result.attempted > 0 &&
      bodyChars + candidate.bodyChars > MAX_BODY_CHARS_PER_RUN
    ) {
      continue;
    }
    result.attempted += 1;
    const remainingBodyChars = MAX_BODY_CHARS_PER_RUN - bodyChars;
    bodyChars += Math.min(candidate.bodyChars, remainingBodyChars);

    try {
      const vocabulary = renderWriterKeywordVocabularySnapshot(docs, {
        scopes: [params.scope],
      });
      const agentCandidate =
        candidate.bodyChars > remainingBodyChars
          ? {
              ...candidate,
              content: candidate.content.slice(0, remainingBodyChars),
              bodyChars: remainingBodyChars,
            }
          : candidate;
      const generate = async (
        validationFeedback?: readonly string[],
      ): Promise<GeneratedMemoryMetadata> => {
        const generated = await generateMetadata(
          params.config,
          agentCandidate,
          vocabulary,
          params.abortSignal,
          validationFeedback,
        );
        const generatedMetadata =
          'metadata' in generated ? generated.metadata : generated;
        if ('metadata' in generated) {
          result.agentDurationMs += generated.durationMs;
          result.inputTokens += generated.usage.inputTokens;
          result.outputTokens += generated.usage.outputTokens;
          result.totalTokens += generated.usage.totalTokens;
        }
        return generatedMetadata;
      };
      let metadata = await generate();
      const merged = mergeMetadata(candidate, metadata);
      if (merged && !merged.validation.valid) {
        // Tell the writer which fields failed instead of silently counting the
        // file as failed; one informed retry fixes bound violations the prompt
        // contract could not prevent.
        metadata = await generate(merged.validation.missingOrInvalidFields);
      }
      const status = await commitMigratedMemoryMetadata(
        candidate,
        metadata,
        canCommit,
        owner,
      );
      if (status === 'committed') {
        result.committed += 1;
        committedRoots.add(candidate.root);
        try {
          const content = await fs.readFile(candidate.filePath, 'utf-8');
          // The committed doc re-enters the vocabulary corpus: give it its
          // real mtime so the recency-sorted budget keeps the term it just
          // established instead of ranking the newest file as the oldest.
          const stats = await fs.stat(candidate.filePath);
          const migratedDoc = parseAutoMemoryTopicDocument(
            candidate.filePath,
            content,
            stats.mtimeMs,
            candidate.relativePath,
            params.scope,
          );
          if (migratedDoc) {
            const existingIndex = docs.findIndex(
              (doc) => doc.filePath === candidate.filePath,
            );
            if (existingIndex >= 0) {
              docs[existingIndex] = migratedDoc;
            } else {
              docs.push(migratedDoc);
            }
          }
        } catch (error) {
          // The commit already succeeded; a file deleted or replaced in the
          // instant before this re-read skips the vocabulary re-entry and
          // must not be double-counted as a failure.
          debugLogger.error('Post-commit vocabulary re-entry failed:', error);
        }
      } else if (status === 'conflict') {
        result.conflicts += 1;
      } else {
        result.failed += 1;
      }
    } catch (error) {
      if (params.abortSignal?.aborted) {
        await rebuildIndexes([...committedRoots]);
        throw error;
      }
      result.failed += 1;
    }
  }
  // A previous run may have committed metadata before its index write failed.
  try {
    await rebuildIndexes(roots);
  } catch (error) {
    debugLogger.error('Memory index rebuild failed:', error);
    result.indexRebuildError =
      error instanceof Error ? error.message : String(error);
  }
  result.remainingLegacyFiles = (
    await Promise.all(
      roots.map((root) =>
        scanMemoryMetadataMigrationCandidates(
          root,
          params.scope,
          undefined,
          owner,
        ),
      ),
    )
  ).reduce((count, candidates) => count + candidates.length, 0);
  return result;
}
