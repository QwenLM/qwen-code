/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { rankPrivateIndex } from './index-ranking.js';
import { readMemoryUsage } from './usage-ledger.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import {
  AUTO_MEMORY_TREE_CATEGORIES,
  AUTO_MEMORY_TYPES,
  AUTO_MEMORY_UNCATEGORIZED,
  type AutoMemoryScope,
  type AutoMemoryTreeCategory,
  type AutoMemoryTreeCategoryKey,
  type AutoMemoryType,
} from './types.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  getAutoMemoryRoot,
  getProjectAutoMemoryRoots,
  getMemoryRootTrustedAnchor,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { resolveTrustedMemoryFile } from './trusted-memory-filesystem.js';
import {
  createCooperativeYielder,
  listTrustedMemoryMarkdownFilesCached,
  runWithConcurrency,
} from './recall-scan-cache.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_SCAN');

export const MAX_SCANNED_MEMORY_FILES = 200;
export const SCAN_FILE_CONCURRENCY = 32;
export const SCAN_PARSE_YIELD_BATCH = 32;
export const SCAN_STAT_YIELD_BATCH = 128;
export const MAX_MEMORY_TITLE_CHARS = 256;
export const MAX_MEMORY_DESCRIPTION_CHARS = 512;
const MAX_MEMORY_KEYWORDS = 8;
export const MAX_MEMORY_KEYWORD_CHARS = 64;
const MAX_MEMORY_KEYWORDS_TOTAL_CHARS = 512;
const MAX_USAGE_SCENARIOS = 3;
export const MAX_USAGE_SCENARIO_CHARS = 64;
const MIN_STRUCTURED_MEMORY_KEYWORDS = 2;
const MAX_STRUCTURED_MEMORY_KEYWORDS = 6;

export type AutoMemoryScanIncompleteReason =
  | 'root_read_failed'
  | 'file_read_failed'
  | 'dir_read_failed'
  | 'file_limit'
  | 'ref_collision';

export type AutoMemoryUnavailableScopeReason =
  | 'disabled'
  | 'untrusted'
  | 'not_configured';

export interface AutoMemoryIncompleteScope {
  scope: AutoMemoryScope;
  reason: AutoMemoryScanIncompleteReason;
  discovered?: number;
  returned: number;
}

export interface AutoMemoryUnavailableScope {
  scope: AutoMemoryScope;
  reason: AutoMemoryUnavailableScopeReason;
}

export interface MemorySourceStatus {
  requestedScopes: AutoMemoryScope[];
  searchedScopes: AutoMemoryScope[];
  unavailableScopes: AutoMemoryUnavailableScope[];
  complete: boolean;
  incompleteScopes: AutoMemoryIncompleteScope[];
}

export interface AutoMemoryScanSnapshot {
  docs: ScannedAutoMemoryDocument[];
  sourceStatus: MemorySourceStatus;
}

export interface AutoMemoryDocumentCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
  dev?: number;
  document: ScannedAutoMemoryDocument | null;
  skipIssue?: AutoMemoryTopicFrontmatterIssue;
}

export type AutoMemoryTopicFrontmatterIssue =
  | { kind: 'frontmatter-missing' }
  | { kind: 'frontmatter-malformed' }
  | { kind: 'type-missing' }
  | { kind: 'type-invalid'; rawType: string; isCategory: boolean };

export interface SkippedAutoMemoryDocument {
  relativePath: string;
  issue: AutoMemoryTopicFrontmatterIssue;
}

export type AutoMemoryDocumentCache = Map<string, AutoMemoryDocumentCacheEntry>;

export interface ScannedAutoMemoryDocument {
  scope: AutoMemoryScope;
  type: AutoMemoryType;
  filePath: string;
  relativePath: string;
  filename: string;
  title: string;
  description: string;
  category: AutoMemoryTreeCategoryKey;
  keywords: string[];
  usageScenarios: string[];
  body: string;
  mtimeMs: number;
  sourceHash?: string;
}

export interface StructuredAutoMemoryValidation {
  valid: boolean;
  missingOrInvalidFields: Array<
    | 'frontmatter-missing'
    | 'frontmatter-malformed'
    | 'name'
    | 'description'
    | 'type'
    | 'category'
    | 'keywords'
    | 'usage_scenarios'
  >;
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value.trim() || undefined;
  }
  // A bare scalar in a free-text field (`name: 10183`) parses as a
  // number/boolean; keep its text instead of dropping the field. Fixed
  // vocabularies stay closed: a coerced value still has to pass the
  // membership check at the call site.
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return undefined;
}

// A trailing ` #...` on a PLAIN scalar is structurally a YAML comment, but
// for free-text memory fields the writer meant it literally. Only a `#` on
// the scalar's OWN line is content: the parser also attaches an indented
// comment sitting on a following line to the scalar, and that one stays a
// comment. Rebuild the intended text from the parsed document's own nodes
// rather than scraping raw lines: the document model anchors each field at
// the top level, so a nested same-named key (or any other legal YAML shape)
// cannot be mistaken for the field being rescued.
function plainScalarTextWithComment(
  node: unknown,
  frontmatter: string,
): string | undefined {
  if (
    !isScalar(node) ||
    node.type !== 'PLAIN' ||
    typeof node.comment !== 'string' ||
    !node.range
  ) {
    return undefined;
  }
  const [, valueEnd, nodeEnd] = node.range;
  const tail = frontmatter.slice(valueEnd, nodeEnd);
  const hashIndex = tail.indexOf('#');
  if (hashIndex === -1 || tail.slice(0, hashIndex).includes('\n')) {
    return undefined;
  }
  // The comment text ends at the line break: an indented `# ...` continuation
  // line attached to the same scalar is a real comment, not content.
  const lineEnd = tail.indexOf('\n', hashIndex);
  const comment = tail.slice(hashIndex, lineEnd === -1 ? undefined : lineEnd);
  const value =
    typeof node.value === 'string'
      ? node.value
      : node.value == null
        ? ''
        : String(node.value);
  return value === '' ? comment : `${value} ${comment}`;
}

// Fixed-vocabulary fields keep plain YAML semantics (a trailing ` #...` is a
// comment). Every other frontmatter field is free text, where an unquoted `#`
// is content, not a comment — restore the raw text for those fields in one
// pass so a newly added free-text field is rescued by default instead of
// silently losing data until someone hand-writes its rescue.
const YAML_VOCABULARY_KEYS: ReadonlySet<string> = new Set(['type', 'category']);

function rescueUnquotedHashFields(
  frontmatter: string,
  parsed: Record<string, unknown>,
): Record<string, unknown> {
  // Every rescue below needs a YAML comment node, and a comment needs a `#`.
  // Skip the second CST parse for the overwhelmingly common frontmatter that
  // contains none — on the cold recall scan this runs once per file.
  if (!frontmatter.includes('#')) {
    return parsed;
  }
  const document = parseDocument(frontmatter, { schema: 'core' });
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return parsed;
  }
  const rescued: Record<string, unknown> = { ...parsed };
  for (const pair of document.contents.items) {
    const key = isScalar(pair.key) ? String(pair.key.value) : undefined;
    if (key === undefined || YAML_VOCABULARY_KEYS.has(key)) {
      continue;
    }
    const node = pair.value;
    if (!(key in rescued)) {
      // parseYaml drops null-valued keys — exactly the field whose entire
      // value YAML read as a comment (`name: #1 fix`). Rescue that text too;
      // an empty value with no comment stays missing.
      const text = plainScalarTextWithComment(node, frontmatter);
      if (text !== undefined) {
        rescued[key] = text;
      }
      continue;
    }
    const value = rescued[key];
    if (typeof value === 'string') {
      const text = plainScalarTextWithComment(node, frontmatter);
      if (text !== undefined) {
        rescued[key] = text;
      }
    } else if (Array.isArray(value) && isSeq(node)) {
      if (node.items.length !== value.length) continue;
      rescued[key] = value.map((item, index) =>
        typeof item === 'string'
          ? (plainScalarTextWithComment(node.items[index], frontmatter) ?? item)
          : item,
      );
    }
  }
  return rescued;
}

export function normalizeAutoMemoryKeyword(value: string): string {
  return sanitizeAutoMemoryPromptField(value, Number.MAX_SAFE_INTEGER);
}

export function sanitizeAutoMemoryPromptField(
  value: string,
  maxChars: number,
): string {
  return value
    .normalize('NFKC')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/, '');
}

function parseKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const keywords: string[] = [];
  const normalizedSeen = new Set<string>();
  let totalChars = 0;

  for (const valueItem of value) {
    if (
      keywords.length >= MAX_MEMORY_KEYWORDS ||
      typeof valueItem !== 'string'
    ) {
      continue;
    }
    const keyword = normalizeAutoMemoryKeyword(valueItem);
    const normalized = keyword.toLocaleLowerCase('en-US');
    if (
      keyword.length === 0 ||
      keyword.length > MAX_MEMORY_KEYWORD_CHARS ||
      normalizedSeen.has(normalized) ||
      totalChars + keyword.length > MAX_MEMORY_KEYWORDS_TOTAL_CHARS
    ) {
      continue;
    }
    normalizedSeen.add(normalized);
    keywords.push(keyword);
    totalChars += keyword.length;
  }

  return keywords;
}

function parseCategory(value: unknown): AutoMemoryTreeCategoryKey {
  const category = stringValue(value);
  if (
    category &&
    AUTO_MEMORY_TREE_CATEGORIES.includes(category as AutoMemoryTreeCategory)
  ) {
    return category as AutoMemoryTreeCategoryKey;
  }
  return AUTO_MEMORY_UNCATEGORIZED;
}

function parseUsageScenarios(value: unknown, description: string): string[] {
  const raw = Array.isArray(value) ? value : description ? [description] : [];
  const scenarios: string[] = [];
  const normalizedSeen = new Set<string>();

  for (const item of raw) {
    if (scenarios.length >= MAX_USAGE_SCENARIOS || typeof item !== 'string') {
      continue;
    }
    const scenario = sanitizeAutoMemoryPromptField(
      item,
      MAX_USAGE_SCENARIO_CHARS,
    );
    const normalized = scenario.toLocaleLowerCase('en-US');
    if (scenario.length === 0 || normalizedSeen.has(normalized)) {
      continue;
    }
    normalizedSeen.add(normalized);
    scenarios.push(scenario);
  }

  return scenarios;
}

export function validateStructuredAutoMemoryDocument(
  content: string,
): StructuredAutoMemoryValidation {
  const normalizedContent = content.replace(/\r\n/g, '\n');
  const frontmatterMatch = normalizedContent.match(
    /^---\n([\s\S]*?)\n---\n?[\s\S]*$/,
  );
  if (!frontmatterMatch) {
    const reason = /^[\s\uFEFF]*---[^\S\r\n]*(?:\r\n?|\n|$)/.test(
      normalizedContent,
    )
      ? 'frontmatter-malformed'
      : 'frontmatter-missing';
    return { valid: false, missingOrInvalidFields: [reason] };
  }
  const document = parseDocument(frontmatterMatch[1], { schema: 'core' });
  if (document.errors.length > 0 || !isMap(document.contents)) {
    return {
      valid: false,
      missingOrInvalidFields: ['frontmatter-malformed'],
    };
  }
  const parsed = rescueUnquotedHashFields(
    frontmatterMatch[1],
    parseYaml(frontmatterMatch[1]),
  );
  const invalid: StructuredAutoMemoryValidation['missingOrInvalidFields'] = [];
  const name = stringValue(parsed['name']);
  const description = stringValue(parsed['description']);
  const type = stringValue(parsed['type']);
  const category = stringValue(parsed['category']);
  const rawKeywords = parsed['keywords'];
  const rawScenarios = parsed['usage_scenarios'];

  if (!name) invalid.push('name');
  if (!description) invalid.push('description');
  if (!type || !AUTO_MEMORY_TYPES.includes(type as AutoMemoryType)) {
    invalid.push('type');
  }
  if (
    !category ||
    !AUTO_MEMORY_TREE_CATEGORIES.includes(category as AutoMemoryTreeCategory)
  ) {
    invalid.push('category');
  }
  if (
    !Array.isArray(rawKeywords) ||
    rawKeywords.length < MIN_STRUCTURED_MEMORY_KEYWORDS ||
    rawKeywords.length > MAX_STRUCTURED_MEMORY_KEYWORDS ||
    parseKeywords(rawKeywords).length !== rawKeywords.length
  ) {
    invalid.push('keywords');
  }
  if (
    !Array.isArray(rawScenarios) ||
    rawScenarios.length < 1 ||
    rawScenarios.length > MAX_USAGE_SCENARIOS ||
    parseUsageScenarios(rawScenarios, '').length !== rawScenarios.length
  ) {
    invalid.push('usage_scenarios');
  }
  return { valid: invalid.length === 0, missingOrInvalidFields: invalid };
}

const VALID_AUTO_MEMORY_TYPES_LIST = AUTO_MEMORY_TYPES.join(', ');

// Must not clip the longest category name the message tells callers to reuse.
const MAX_ERROR_TYPE_CHARS = 64;

export function diagnoseAutoMemoryTopicFrontmatter(
  content: string,
): AutoMemoryTopicFrontmatterIssue | null {
  const normalized = content.replace(/\r\n/g, '\n');
  const frontmatterMatch = normalized.match(
    /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/,
  );
  if (!frontmatterMatch) {
    return /^[\s\uFEFF]*---[^\S\r\n]*(?:\r\n?|\n|$)/.test(normalized)
      ? { kind: 'frontmatter-malformed' }
      : { kind: 'frontmatter-missing' };
  }

  const [, frontmatter] = frontmatterMatch;
  const parsedFrontmatter = rescueUnquotedHashFields(
    frontmatter,
    parseYaml(frontmatter),
  );
  const rawType = stringValue(parsedFrontmatter['type']);
  if (!rawType) {
    const document = parseDocument(frontmatter, { schema: 'core' });
    if (document.errors.length > 0 || !isMap(document.contents)) {
      return { kind: 'frontmatter-malformed' };
    }
    return { kind: 'type-missing' };
  }
  if (!AUTO_MEMORY_TYPES.includes(rawType as AutoMemoryType)) {
    return {
      kind: 'type-invalid',
      rawType,
      isCategory: AUTO_MEMORY_TREE_CATEGORIES.includes(
        rawType as AutoMemoryTreeCategory,
      ),
    };
  }
  return null;
}

export function formatAutoMemoryTopicFrontmatterError(
  issue: AutoMemoryTopicFrontmatterIssue,
): string {
  if (issue.kind === 'frontmatter-missing') {
    return `Memory topic files must start with YAML frontmatter delimited by \`---\` containing a valid \`type\` (${VALID_AUTO_MEMORY_TYPES_LIST}), or they will not be indexed in MEMORY.md.`;
  }
  if (issue.kind === 'frontmatter-malformed') {
    // Names no single culprit: this kind covers an opener that is not on the
    // first line (a leading blank line, a BOM) as well as a missing closing
    // delimiter, and pointing at only one of them sends the repair astray.
    return `Memory topic frontmatter is malformed, so it will not be indexed in MEMORY.md. The file must open on its first line with \`---\`, close the block with \`---\`, and set \`type\` to one of: ${VALID_AUTO_MEMORY_TYPES_LIST}.`;
  }
  if (issue.kind === 'type-missing') {
    return `Memory topic frontmatter is missing required \`type\`, so it will not be indexed in MEMORY.md. Set \`type\` to one of: ${VALID_AUTO_MEMORY_TYPES_LIST}.`;
  }
  const displayType = sanitizeAutoMemoryPromptField(
    issue.rawType,
    MAX_ERROR_TYPE_CHARS,
  );
  return issue.isCategory
    ? `Invalid memory frontmatter \`type\`: "${displayType}" is a memory category, not a type, so this file will not be indexed in MEMORY.md. Set \`type\` to one of: ${VALID_AUTO_MEMORY_TYPES_LIST} (and set \`category: ${displayType}\`).`
    : `Invalid memory frontmatter \`type\`: "${displayType}" is not a valid memory type, so this file will not be indexed in MEMORY.md. Set \`type\` to one of: ${VALID_AUTO_MEMORY_TYPES_LIST}.`;
}

export function parseAutoMemoryTopicDocument(
  filePath: string,
  content: string,
  mtimeMs = 0,
  relativePath = path.basename(filePath),
  scope: AutoMemoryScope = 'project',
): ScannedAutoMemoryDocument | null {
  // Normalize CRLF → LF before matching: the delimiter regex anchors on
  // `^---\n`, so a Windows checkout (`---\r\n`) would fail to parse and the file
  // would silently vanish from the shared team index. Team files are read raw
  // (utf-8) and git may hand them back with CRLF on Windows.
  const normalized = content.replace(/\r\n/g, '\n');
  const frontmatterMatch = normalized.match(
    /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/,
  );
  if (!frontmatterMatch) {
    return null;
  }

  const [, frontmatter, bodyContent] = frontmatterMatch;
  const parsedFrontmatter = rescueUnquotedHashFields(
    frontmatter,
    parseYaml(frontmatter),
  );
  const rawType = stringValue(parsedFrontmatter['type']);
  if (!rawType || !AUTO_MEMORY_TYPES.includes(rawType as AutoMemoryType)) {
    return null;
  }
  const description = stringValue(parsedFrontmatter['description']) ?? '';

  return {
    scope,
    type: rawType as AutoMemoryType,
    filePath,
    relativePath,
    filename: path.basename(filePath),
    title:
      stringValue(parsedFrontmatter['name']) ??
      stringValue(parsedFrontmatter['title']) ??
      rawType,
    description,
    category: parseCategory(parsedFrontmatter['category']),
    keywords: parseKeywords(parsedFrontmatter['keywords']),
    usageScenarios: parseUsageScenarios(
      parsedFrontmatter['usage_scenarios'],
      description,
    ),
    body: bodyContent.trim(),
    mtimeMs,
    // 两个可写作用域都要比对原文，避免解析时丢失的手写字段被覆盖。
    ...(scope === 'project' || scope === 'user'
      ? { sourceHash: createHash('sha256').update(content).digest('hex') }
      : {}),
  };
}

async function listMarkdownFiles(
  root: string,
  scope: AutoMemoryScope,
  onUnreadableDir?: (relativeDir: string) => void,
  owner?: ProjectMemoryOwner,
) {
  const listed = await listTrustedMemoryMarkdownFilesCached(
    root,
    getMemoryRootTrustedAnchor(root, owner),
    AUTO_MEMORY_INDEX_FILENAME,
    // Only the user-owned root may itself be a symlink (dotfiles layout).
    // Project and team roots can live INSIDE the repository
    // (`<projectRoot>/.qwen/memory`, `<gitRoot>/.qwen/team-memory`), where a
    // committed symlink would redirect the scan — and every injected
    // project/team document — anywhere the user can read. The write side
    // already rejects that shape (TeamMemoryRootSecurityError).
    { followRootSymlink: scope === 'user', onUnreadableDir },
  );
  return listed.files;
}

/**
 * Imported memory is published under `imported/` and is demoted behind native
 * memory at both the scan cap and the index budget, so a large import cannot
 * evict documents the user wrote.
 */
export function isImportedMemoryDocument(
  doc: Pick<ScannedAutoMemoryDocument, 'relativePath'>,
): boolean {
  return doc.relativePath.startsWith('imported/');
}

/**
 * The ordering every resolution point that must agree with core's
 * recall/forget applies to scanned documents: native memory ahead of
 * imported, then newest mtime, then filename and relative path as
 * deterministic tiebreaks. `sortScannedDocuments` applies it to a whole
 * scan; callers that resolve the same relativePath against several roots
 * (e.g. the serve auto-memory listing) must order with it before
 * deduping, so the survivor is the document recall would inject.
 */
export function compareAutoMemoryDocuments(
  a: Pick<ScannedAutoMemoryDocument, 'relativePath' | 'mtimeMs' | 'filename'>,
  b: Pick<ScannedAutoMemoryDocument, 'relativePath' | 'mtimeMs' | 'filename'>,
): number {
  return (
    Number(isImportedMemoryDocument(a)) - Number(isImportedMemoryDocument(b)) ||
    b.mtimeMs - a.mtimeMs ||
    a.filename.localeCompare(b.filename) ||
    a.relativePath.localeCompare(b.relativePath)
  );
}

function sortScannedDocuments(
  docs: ScannedAutoMemoryDocument[],
  deterministic?: boolean,
): ScannedAutoMemoryDocument[] {
  return deterministic
    ? docs.sort((a, b) =>
        a.relativePath < b.relativePath
          ? -1
          : a.relativePath > b.relativePath
            ? 1
            : 0,
      )
    : docs.sort((a, b) => compareAutoMemoryDocuments(a, b));
}

async function scanAutoMemoryDocumentsFromRootWithStatus(
  root: string,
  opts: {
    scope: AutoMemoryScope;
    deterministic?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    projectMemoryOwner?: ProjectMemoryOwner;
  },
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  skipped: SkippedAutoMemoryDocument[];
  incompleteScopes: AutoMemoryIncompleteScope[];
  rootError?: unknown;
}> {
  let files: Awaited<ReturnType<typeof listMarkdownFiles>>;
  // The walk skips an unreadable (EACCES) subdirectory without failing, so
  // count them here: a partially scanned root must not report complete.
  let unreadableDirs = 0;
  try {
    files = await listMarkdownFiles(
      root,
      opts.scope,
      () => {
        unreadableDirs += 1;
      },
      opts.projectMemoryOwner,
    );
  } catch (error) {
    debugLogger.debug(`failed to list memory root ${root}`, error);
    return {
      docs: [],
      skipped: [],
      rootError: error,
      incompleteScopes: [
        {
          scope: opts.scope,
          reason: 'root_read_failed',
          returned: 0,
        },
      ],
    };
  }

  const docs: ScannedAutoMemoryDocument[] = [];
  const skipped: SkippedAutoMemoryDocument[] = [];
  let fileReadFailures = 0;
  const maybeYield = createCooperativeYielder(
    SCAN_PARSE_YIELD_BATCH,
    SCAN_STAT_YIELD_BATCH,
  );
  await runWithConcurrency(
    files,
    SCAN_FILE_CONCURRENCY,
    async ({ relativePath, resolvedPath: trustedFile }) => {
      const filePath = path.join(root, relativePath);
      try {
        const stats = await fs.stat(trustedFile);
        const cacheKey = `${opts.scope}\0${root}\0${relativePath}\0${trustedFile}`;
        const cached = opts.documentCache?.get(cacheKey);
        if (
          cached?.mtimeMs === stats.mtimeMs &&
          cached.ctimeMs === stats.ctimeMs &&
          cached.size === stats.size &&
          cached.ino === stats.ino &&
          (cached.dev === undefined || cached.dev === stats.dev)
        ) {
          if (cached.document) {
            docs.push(cached.document);
          } else if (cached.skipIssue) {
            skipped.push({ relativePath, issue: cached.skipIssue });
          }
          await maybeYield(false);
          return;
        }
        const content = await fs.readFile(trustedFile, 'utf-8');
        const parsed = parseAutoMemoryTopicDocument(
          filePath,
          content,
          stats.mtimeMs,
          relativePath,
          opts.scope,
        );
        const skipIssue = parsed
          ? undefined
          : (diagnoseAutoMemoryTopicFrontmatter(content) ?? {
              kind: 'frontmatter-malformed',
            });
        opts.documentCache?.set(cacheKey, {
          mtimeMs: stats.mtimeMs,
          ctimeMs: stats.ctimeMs,
          size: stats.size,
          ino: stats.ino,
          dev: stats.dev,
          document: parsed,
          skipIssue,
        });
        if (parsed) {
          docs.push(parsed);
        } else if (skipIssue) {
          skipped.push({ relativePath, issue: skipIssue });
        }
        await maybeYield(true);
      } catch (error) {
        fileReadFailures += 1;
        debugLogger.debug(
          `skipping unreadable memory file ${relativePath}`,
          error,
        );
      }
    },
  );

  const ordered = sortScannedDocuments(docs, opts.deterministic);
  skipped.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );
  const returnedDocs = opts.uncapped
    ? ordered
    : ordered.slice(0, MAX_SCANNED_MEMORY_FILES);
  const incompleteScopes: AutoMemoryIncompleteScope[] = [];
  if (fileReadFailures > 0) {
    incompleteScopes.push({
      scope: opts.scope,
      reason: 'file_read_failed',
      discovered: files.length,
      returned: returnedDocs.length,
    });
  }
  if (unreadableDirs > 0) {
    incompleteScopes.push({
      scope: opts.scope,
      reason: 'dir_read_failed',
      returned: returnedDocs.length,
    });
  }
  if (!opts.uncapped && ordered.length > MAX_SCANNED_MEMORY_FILES) {
    incompleteScopes.push({
      scope: opts.scope,
      reason: 'file_limit',
      discovered: ordered.length,
      returned: returnedDocs.length,
    });
  }

  return { docs: returnedDocs, skipped, incompleteScopes };
}

export class UnreadableProjectMemoryTopicError extends Error {}

async function scanAutoMemoryDocumentsFromRootDetailed(
  root: string,
  opts: {
    scope: AutoMemoryScope;
    deterministic?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    requireComplete?: boolean;
    projectMemoryOwner?: ProjectMemoryOwner;
  },
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  skipped: SkippedAutoMemoryDocument[];
}> {
  const result = await scanAutoMemoryDocumentsFromRootWithStatus(root, opts);
  for (const incomplete of result.incompleteScopes) {
    if (incomplete.reason === 'root_read_failed') {
      throw result.rootError;
    }
    if (incomplete.reason === 'dir_read_failed') {
      // A partially walked root must fail loudly here: the index rebuilds
      // persist the scan as the authoritative MEMORY.md, and forget deletes
      // on a "no entries matched" answer — a silently truncated scan would
      // turn one unreadable subdirectory into lost index entries.
      throw new Error(
        `memory scan of ${root} is incomplete: a subdirectory could not be read`,
      );
    }
    if (opts.requireComplete && incomplete.reason === 'file_read_failed') {
      throw new UnreadableProjectMemoryTopicError(
        `memory scan of ${root} is incomplete: a topic file could not be read`,
      );
    }
  }
  return { docs: result.docs, skipped: result.skipped };
}

async function scanAutoMemoryDocumentsFromRoot(
  root: string,
  opts: {
    scope: AutoMemoryScope;
    deterministic?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    requireComplete?: boolean;
    projectMemoryOwner?: ProjectMemoryOwner;
  },
): Promise<ScannedAutoMemoryDocument[]> {
  return (await scanAutoMemoryDocumentsFromRootDetailed(root, opts)).docs;
}

export async function scanAllAutoMemoryTopicDocumentsFromRoot(
  root: string,
  scope: AutoMemoryScope,
  projectMemoryOwner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument[]> {
  return scanAutoMemoryDocumentsFromRoot(root, {
    scope,
    uncapped: true,
    projectMemoryOwner,
  });
}

export async function scanAutoMemoryIndexDocumentsFromRoot(
  root: string,
  scope: AutoMemoryScope,
  deterministic = scope === 'team',
  owner?: ProjectMemoryOwner,
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  omitted: ScannedAutoMemoryDocument[];
  skipped: SkippedAutoMemoryDocument[];
}> {
  const { docs, skipped } = await scanAutoMemoryDocumentsFromRootDetailed(
    root,
    {
      scope,
      deterministic,
      uncapped: true,
      requireComplete: scope === 'project',
      projectMemoryOwner: owner,
    },
  );
  const ranked =
    scope === 'team' || deterministic
      ? docs
      : rankPrivateIndex(
          docs,
          (await readMemoryUsage(root, owner, scope)).entries,
        );
  return {
    docs: ranked.slice(0, MAX_SCANNED_MEMORY_FILES),
    omitted: ranked.slice(MAX_SCANNED_MEMORY_FILES),
    skipped,
  };
}

function dedupeScannedDocuments(
  docs: ScannedAutoMemoryDocument[],
): ScannedAutoMemoryDocument[] {
  const seen = new Set<string>();
  const deduped: ScannedAutoMemoryDocument[] = [];
  for (const doc of docs) {
    const key = `${doc.scope}:${doc.relativePath}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(doc);
  }
  return deduped;
}

async function scanProjectAutoMemoryWithStatus(
  projectRoot: string,
  trustedProject: boolean,
  uncapped = false,
  documentCache?: AutoMemoryDocumentCache,
  owner?: ProjectMemoryOwner,
): Promise<{
  docs: ScannedAutoMemoryDocument[];
  incompleteScopes: AutoMemoryIncompleteScope[];
}> {
  const roots = getProjectAutoMemoryRoots(projectRoot, trustedProject, owner);
  const results = await Promise.all(
    roots.map((root) =>
      scanAutoMemoryDocumentsFromRootWithStatus(root, {
        scope: 'project',
        uncapped: true,
        documentCache,
        projectMemoryOwner: owner,
      }),
    ),
  );
  const sortedDocs = sortScannedDocuments(
    results.flatMap((result) => result.docs),
  );
  const allDocs = dedupeScannedDocuments(sortedDocs);
  const docs = uncapped ? allDocs : allDocs.slice(0, MAX_SCANNED_MEMORY_FILES);
  const incompleteScopes = results.flatMap((result) => result.incompleteScopes);
  if (allDocs.length < sortedDocs.length) {
    incompleteScopes.push({
      scope: 'project',
      reason: 'ref_collision',
      discovered: sortedDocs.length,
      returned: allDocs.length,
    });
  }
  if (!uncapped && allDocs.length > MAX_SCANNED_MEMORY_FILES) {
    incompleteScopes.push({
      scope: 'project',
      reason: 'file_limit',
      discovered: allDocs.length,
      returned: docs.length,
    });
  }
  return {
    docs,
    incompleteScopes,
  };
}

export async function scanAutoMemorySnapshot(
  projectRoot: string,
  options: {
    scopes?: readonly AutoMemoryScope[];
    teamMemoryEnabled?: boolean;
    trustedProject?: boolean;
    uncapped?: boolean;
    documentCache?: AutoMemoryDocumentCache;
    projectMemoryOwner?: ProjectMemoryOwner;
  } = {},
): Promise<AutoMemoryScanSnapshot> {
  const requestedScopes = [...(options.scopes ?? ['project', 'user'])];
  const searchedScopes: AutoMemoryScope[] = [];
  const unavailableScopes: AutoMemoryUnavailableScope[] = [];
  const scanTasks: Array<
    Promise<{
      docs: ScannedAutoMemoryDocument[];
      incompleteScopes: AutoMemoryIncompleteScope[];
    }>
  > = [];

  for (const scope of requestedScopes) {
    if (scope === 'project') {
      const projectRoots = getProjectAutoMemoryRoots(
        projectRoot,
        options.trustedProject !== false,
        options.projectMemoryOwner,
      );
      if (projectRoots.length === 0) {
        unavailableScopes.push({ scope, reason: 'untrusted' });
        continue;
      }
      searchedScopes.push(scope);
      scanTasks.push(
        scanProjectAutoMemoryWithStatus(
          projectRoot,
          options.trustedProject !== false,
          options.uncapped,
          options.documentCache,
          options.projectMemoryOwner,
        ),
      );
    } else if (scope === 'user') {
      searchedScopes.push(scope);
      scanTasks.push(
        scanAutoMemoryDocumentsFromRootWithStatus(getUserAutoMemoryRoot(), {
          scope,
          uncapped: options.uncapped,
          documentCache: options.documentCache,
        }),
      );
    } else if (options.teamMemoryEnabled !== true) {
      unavailableScopes.push({ scope, reason: 'disabled' });
    } else if (options.trustedProject === false) {
      unavailableScopes.push({ scope, reason: 'untrusted' });
    } else {
      searchedScopes.push(scope);
      scanTasks.push(
        scanAutoMemoryDocumentsFromRootWithStatus(
          getTeamAutoMemoryRoot(projectRoot),
          {
            scope,
            deterministic: true,
            uncapped: options.uncapped,
            documentCache: options.documentCache,
          },
        ),
      );
    }
  }

  const results = await Promise.all(scanTasks);
  const docs = results.flatMap((result) => result.docs);
  const incompleteScopes = results.flatMap((result) => result.incompleteScopes);

  return {
    docs,
    sourceStatus: {
      requestedScopes,
      searchedScopes,
      unavailableScopes,
      complete: incompleteScopes.length === 0,
      incompleteScopes,
    },
  };
}

export async function scanAutoMemoryTopicDocuments(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument[]> {
  return scanAutoMemoryDocumentsFromRoot(
    getAutoMemoryRoot(projectRoot, owner),
    {
      scope: 'project',
      projectMemoryOwner: owner,
    },
  );
}

export async function scanAllAutoMemoryTopicDocuments(
  projectRoot: string,
  documentCache?: AutoMemoryDocumentCache,
  trustedProject = true,
  bestEffort = false,
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument[]> {
  // ponytail: reuse the existing O(n) parsed scan; add a catalog only if
  // measured topic counts make recall scanning too slow.
  //
  // "Project scope" is the same root set scanAutoMemorySnapshot uses: the
  // configured runtime root plus, for a trusted project, the repo-local
  // `<projectRoot>/.qwen/memory` root. Forget enumerates its candidate
  // universe through this scan, so a narrower universe here leaves a
  // repo-local document injectable by recall yet impossible to forget.
  // Dedupe on the same scope:relativePath key the snapshot uses so two
  // files sharing one relative path collapse to a single candidate id.
  const roots = getProjectAutoMemoryRoots(projectRoot, trustedProject, owner);
  // An untrusted project in local-memory mode has no trusted root at all —
  // getProjectAutoMemoryRoots already excluded the repo-local root, and
  // falling back to it here would re-admit exactly what the gate removed,
  // leaving repo-authored memory injectable by the legacy recall path and
  // impossible to forget. Match scanAutoMemorySnapshot: scan nothing.
  if (roots.length === 0) return [];
  if (bestEffort) {
    // Recall-facing: per-root tolerant, like the structured snapshot path —
    // one unlistable root (e.g. a repo-shipped symlinked .qwen/memory) must
    // not discard the healthy roots' documents.
    const perRoot = await Promise.all(
      roots.map((root) =>
        scanAutoMemoryDocumentsFromRootWithStatus(root, {
          scope: 'project',
          uncapped: true,
          documentCache,
          projectMemoryOwner: owner,
        }),
      ),
    );
    return dedupeScannedDocuments(
      sortScannedDocuments(perRoot.flatMap((result) => result.docs)),
    );
  }
  const perRoot = await Promise.all(
    roots.map((root) =>
      scanAutoMemoryDocumentsFromRoot(root, {
        scope: 'project',
        uncapped: true,
        documentCache,
        projectMemoryOwner: owner,
      }),
    ),
  );
  return dedupeScannedDocuments(sortScannedDocuments(perRoot.flat()));
}

/**
 * Scan the user-level (cross-project) auto-memory dir. Returns an empty
 * array when the dir does not exist yet, so callers can union with
 * project-level docs unconditionally.
 */
export async function scanUserAutoMemoryTopicDocuments(): Promise<
  ScannedAutoMemoryDocument[]
> {
  return scanAutoMemoryDocumentsFromRoot(getUserAutoMemoryRoot(), {
    scope: 'user',
  });
}

export async function scanAllUserAutoMemoryTopicDocuments(
  documentCache?: AutoMemoryDocumentCache,
): Promise<ScannedAutoMemoryDocument[]> {
  return scanAutoMemoryDocumentsFromRoot(getUserAutoMemoryRoot(), {
    scope: 'user',
    uncapped: true,
    documentCache,
  });
}

/**
 * Scan the team (in-repo, git-tracked) auto-memory dir. Returns an empty
 * array when the dir does not exist yet.
 */
export async function scanTeamAutoMemoryTopicDocuments(
  projectRoot: string,
): Promise<ScannedAutoMemoryDocument[]> {
  // Deterministic cap: the team index is committed and shared, so the subset
  // that survives MAX_SCANNED_MEMORY_FILES must be machine-independent.
  return scanAutoMemoryDocumentsFromRoot(getTeamAutoMemoryRoot(projectRoot), {
    scope: 'team',
    deterministic: true,
  });
}

export async function rereadAutoMemoryDocument(
  doc: ScannedAutoMemoryDocument,
  owner?: ProjectMemoryOwner,
): Promise<ScannedAutoMemoryDocument | null> {
  try {
    const root = doc.relativePath
      .split('/')
      .reduce((current) => path.dirname(current), doc.filePath);
    const trustedFile = await resolveTrustedMemoryFile(
      root,
      getMemoryRootTrustedAnchor(root, owner),
      doc.relativePath,
      { followRootSymlink: doc.scope === 'user' },
    );
    if (!trustedFile) return null;
    const stats = await fs.stat(trustedFile);
    const content = await fs.readFile(trustedFile, 'utf-8');
    if ((await fs.stat(trustedFile)).mtimeMs !== stats.mtimeMs) {
      return null;
    }
    return parseAutoMemoryTopicDocument(
      doc.filePath,
      content,
      stats.mtimeMs,
      doc.relativePath,
      doc.scope,
    );
  } catch (error) {
    debugLogger.debug(
      `selected memory disappeared before prompt injection: ${doc.relativePath}`,
      error,
    );
    return null;
  }
}
